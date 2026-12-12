import { MatrixEvent, type MatrixClient, type Room } from 'matrix-js-sdk';
import { hydrateCachedEvents } from '../../event-store/cache/eventCacheEditUtils';
import {
  captureCacheStoreWriteLease,
  isCacheStoreWriteLeaseCurrent,
  loadCachedEventsAcrossRoomScopes,
  type AllThreadsFact,
  type AllThreadsLocation,
} from '../../event-store/cache/eventRepository';
import { isVisibleThreadReplyEvent } from '../../event-store/threads/threadUtils';
import type { ScrollAnchorSnapshot } from '../../ui/scrollAnchorMemory';
import { isUnreadableYet } from '../../matrix/decryptionWaits';
import {
  compareEventRevisions,
  describeMatrixEventRevision,
  isKnownRedactedEventId,
} from '../../matrix/eventRevision';
import {
  getThreadSummaryEventInfo,
  isThreadSummaryEvent,
} from '../../matrix/protocol/threadSummary';
import {
  getCrossRoomThreadIndexKey,
  parseCrossRoomThreadIndexKey,
} from '../cross-room/crossRoomThreadIndex';
import { MINDROOM_TOOL_APPROVAL_EVENT } from '../../matrix/protocol/toolApproval';
import type { LocalThreadSignalEvents } from '../cross-room/threadSignals';

export const checkpointLocation = ({
  scrollTop,
  anchors,
  columns,
}: ScrollAnchorSnapshot): AllThreadsLocation => ({
  scrollTop,
  ...(columns && { columns }),
  anchors: anchors.flatMap(({ key, offset }) => {
    const entry = parseCrossRoomThreadIndexKey(key);
    return entry && entry.threadRootId.startsWith('$')
      ? [{ roomId: entry.roomId, rootId: entry.threadRootId, offset }]
      : [];
  }),
});

export const scrollSnapshot = (
  location: AllThreadsLocation,
  rooms: ReadonlyMap<string, Room>
): ScrollAnchorSnapshot => ({
  scrollTop: location.scrollTop,
  anchors: location.anchors
    .filter(({ roomId }) => rooms.has(roomId))
    .map(({ roomId, rootId, offset }) => ({
      key: getCrossRoomThreadIndexKey(roomId, rootId),
      offset,
    })),
});

export type CheckpointEvents = LocalThreadSignalEvents & { title?: MatrixEvent };

/** Detached data may fill a hole or upgrade an older saved-sync copy, never a redaction. */
export const preferCheckpointEvent = (
  live: MatrixEvent | undefined,
  local: MatrixEvent | undefined
) =>
  local &&
  !isUnreadableYet(local) &&
  (!live ||
    (!live.isRedacted() &&
      (isUnreadableYet(live) ||
        compareEventRevisions(
          describeMatrixEventRevision(local),
          describeMatrixEventRevision(live)
        ) > 0)))
    ? local
    : live;

/** Cache-only: visible cards and the few events that may change workflow grouping offscreen. */
export const readCheckpointWindow = async (
  mx: MatrixClient,
  sessionId: string,
  rooms: ReadonlyMap<string, Room>,
  anchors: AllThreadsLocation['anchors'],
  facts: ReadonlyMap<string, ReadonlyMap<string, AllThreadsFact>>,
  includeOffscreenSignals = true
): Promise<Map<string, CheckpointEvents>> => {
  const wanted = new Map<Room, Map<string, boolean>>();
  const want = (roomId: string, id: string, visible: boolean) => {
    const room = rooms.get(roomId);
    if (!room) return;
    const roots = wanted.get(room) ?? new Map<string, boolean>();
    if (!roots.has(id)) roots.set(id, visible);
    wanted.set(room, roots);
  };
  anchors.forEach(({ roomId, rootId }) => want(roomId, rootId, true));
  if (includeOffscreenSignals)
    facts.forEach((facts, roomId) =>
      facts.forEach((fact) => {
        if (fact.waitingIds?.length) want(roomId, fact.id, false);
      })
    );
  const restored = new Map<string, CheckpointEvents>();
  await Promise.all(
    [...wanted].map(async ([room, ids]) => {
      const lease = captureCacheStoreWriteLease(sessionId, room.roomId);
      const pointers = [...ids].flatMap(([id, visible]) => {
        const fact = facts.get(room.roomId)?.get(id);
        return [
          id,
          ...(fact?.waitingIds ?? []),
          ...(visible ? [fact?.replyId, fact?.titleId] : []),
        ].filter((pointer): pointer is string => !!pointer);
      });
      const related = await loadCachedEventsAcrossRoomScopes(sessionId, room.roomId, pointers);
      if (!isCacheStoreWriteLeaseCurrent(lease)) return;
      const hydrate = async (raw: MatrixEvent['event'] | undefined) => {
        if (
          !raw?.event_id ||
          (raw.room_id && raw.room_id !== room.roomId) ||
          raw.unsigned?.redacted_because ||
          isKnownRedactedEventId(room, raw.event_id)
        )
          return undefined;
        if (room.hasEncryptionStateEvent() && raw.type !== 'm.room.encrypted') return undefined;
        const event = new MatrixEvent({ ...raw, room_id: room.roomId });
        hydrateCachedEvents({ room, events: [event] });
        if (event.isEncrypted() && mx.getCrypto()) {
          await mx.decryptEventIfNeeded(event).catch(() => undefined);
          const edit = event.replacingEvent();
          if (edit?.isEncrypted()) await mx.decryptEventIfNeeded(edit).catch(() => undefined);
        }
        return !isUnreadableYet(event) ? event : undefined;
      };
      await Promise.all(
        [...ids].map(async ([id, visible]) => {
          const fact = facts.get(room.roomId)?.get(id);
          const [root, localReply, localTitle, waiting] = await Promise.all([
            hydrate(related.get(id)),
            hydrate(visible && fact?.replyId ? related.get(fact.replyId) : undefined),
            hydrate(visible && fact?.titleId ? related.get(fact.titleId) : undefined),
            Promise.all((fact?.waitingIds ?? []).map((id) => hydrate(related.get(id)))),
          ]);
          if (!isCacheStoreWriteLeaseCurrent(lease) || isKnownRedactedEventId(room, id)) return;
          const belongs = (event: MatrixEvent | undefined): event is MatrixEvent =>
            event?.threadRootId === id &&
            !isUnreadableYet(event) &&
            !isKnownRedactedEventId(room, event.getId() ?? '');
          const reply =
            belongs(localReply) && isVisibleThreadReplyEvent(localReply, room)
              ? localReply
              : undefined;
          const title =
            belongs(localTitle) &&
            isThreadSummaryEvent(localTitle) &&
            getThreadSummaryEventInfo(localTitle)?.summaryText
              ? localTitle
              : undefined;
          const signals = waiting.filter(
            (event): event is MatrixEvent =>
              belongs(event) &&
              (isVisibleThreadReplyEvent(event, room) ||
                event.getType() === MINDROOM_TOOL_APPROVAL_EVENT)
          );
          if (root || reply || title || signals.length)
            restored.set(getCrossRoomThreadIndexKey(room.roomId, id), {
              root,
              reply,
              title,
              waiting: signals,
            });
        })
      );
    })
  );
  return restored;
};
