import { MatrixEvent, type MatrixClient, type Room } from 'matrix-js-sdk';
import { hydrateCachedEvents } from '../../event-store/cache/eventCacheEditUtils';
import {
  captureCacheStoreWriteLease,
  isCacheStoreWriteLeaseCurrent,
  loadCachedEventsAcrossRoomScopes,
  type AllThreadsFact,
  type AllThreadsLocalEvents,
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
import { getThreadSummaryEventInfo } from '../../matrix/protocol/threadSummary';
import {
  getCrossRoomThreadIndexKey,
  parseCrossRoomThreadIndexKey,
} from '../cross-room/crossRoomThreadIndex';
import { MINDROOM_TOOL_APPROVAL_EVENT } from '../../matrix/protocol/toolApproval';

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

export type CheckpointEvents = AllThreadsLocalEvents;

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
  facts: (roomId: string) => Iterable<AllThreadsFact>,
  includeOffscreenSignals = true
): Promise<Map<string, CheckpointEvents>> => {
  const restored = new Map<string, CheckpointEvents>();
  const visible = new Map<string, Set<string>>();
  for (const { roomId, rootId } of anchors) {
    const ids = visible.get(roomId) ?? new Set<string>();
    ids.add(rootId);
    visible.set(roomId, ids);
  }
  await Promise.all(
    [...rooms].map(async ([roomId, room]) => {
      const window = visible.get(roomId) ?? new Set<string>();
      if (!window.size && !includeOffscreenSignals) return;
      const rows = Array.from(facts(roomId)).filter(
        ({ id, waitingIds }) => window.has(id) || (includeOffscreenSignals && waitingIds?.length)
      );
      if (!rows.length) return;
      const lease = captureCacheStoreWriteLease(sessionId, roomId);
      const batch = await loadCachedEventsAcrossRoomScopes(
        sessionId,
        roomId,
        rows.flatMap(({ id, replyId, titleId, waitingIds }) => [
          id,
          ...(waitingIds ?? []),
          ...(window.has(id) ? [replyId, titleId].filter((id): id is string => !!id) : []),
        ])
      );
      if (!isCacheStoreWriteLeaseCurrent(lease)) return;
      const encrypted = room.hasEncryptionStateEvent();
      const events = new Map<string, MatrixEvent>();
      const valid = [...batch].flatMap(([id, raw]) =>
        raw.event_id !== id ||
        (raw.room_id && raw.room_id !== roomId) ||
        raw.unsigned?.redacted_because ||
        (encrypted && raw.type !== 'm.room.encrypted') ||
        isKnownRedactedEventId(room, id)
          ? []
          : [new MatrixEvent({ ...raw, room_id: roomId })]
      );
      hydrateCachedEvents({ room, events: valid });
      await Promise.all(
        valid.map(async (event) => {
          if (event.isEncrypted() && mx.getCrypto()) {
            await mx.decryptEventIfNeeded(event).catch(() => undefined);
            const edit = event.replacingEvent();
            if (edit?.isEncrypted()) await mx.decryptEventIfNeeded(edit).catch(() => undefined);
          }
          if (!isUnreadableYet(event) && !event.isRedacted()) events.set(event.getId()!, event);
        })
      );
      if (!isCacheStoreWriteLeaseCurrent(lease)) return;
      for (const { id, replyId, titleId, waitingIds } of rows) {
        if (isKnownRedactedEventId(room, id)) continue;
        const root = events.get(id);
        const related = (pointer?: string) => {
          const event = pointer && events.get(pointer);
          return event && event.threadRootId === id && !isKnownRedactedEventId(room, pointer!)
            ? event
            : undefined;
        };
        const reply = window.has(id) ? related(replyId) : undefined;
        const title = window.has(id) ? related(titleId) : undefined;
        const waiting = (waitingIds ?? []).flatMap((pointer) => {
          const event = related(pointer);
          return event &&
            (isVisibleThreadReplyEvent(event, room) ||
              event.getType() === MINDROOM_TOOL_APPROVAL_EVENT)
            ? [event]
            : [];
        });
        if (root || reply || title || waiting.length)
          restored.set(getCrossRoomThreadIndexKey(roomId, id), {
            root,
            reply: reply && isVisibleThreadReplyEvent(reply, room) ? reply : undefined,
            title: title && getThreadSummaryEventInfo(title)?.summaryText ? title : undefined,
            waiting,
          });
      }
    })
  );
  return restored;
};
