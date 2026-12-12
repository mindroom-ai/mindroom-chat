import { MatrixEvent, type MatrixClient, type Room } from 'matrix-js-sdk';
import { PAGE_SIZE, yieldMacrotask } from '../../event-store/cache/db/cacheStoreEvents';
import { waitForInteractionIdle } from '../../navigation/interactionIdle';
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
  {
    includeOffscreenSignals = true,
    searchRoomIds,
    signal,
  }: { includeOffscreenSignals?: boolean; searchRoomIds?: ReadonlySet<string>; signal?: AbortSignal } = {}
): Promise<Map<string, CheckpointEvents>> => {
  const restored = new Map<string, CheckpointEvents>();
  const visible = new Map<string, Set<string>>();
  for (const { roomId, rootId } of anchors) {
    const ids = visible.get(roomId) ?? new Set<string>();
    ids.add(rootId);
    visible.set(roomId, ids);
  }
  const read = async (roomId: string, room: Room, rows: AllThreadsFact[], previews: (id: string) => boolean) => {
      if (signal?.aborted || !rows.length) return;
      const lease = captureCacheStoreWriteLease(sessionId, roomId);
      const batch = await loadCachedEventsAcrossRoomScopes(
        sessionId,
        roomId,
        rows.flatMap(({ id, replyId, titleId, waitingIds }) => [
          id,
          ...(waitingIds ?? []),
          ...(previews(id) ? [replyId, titleId].filter((id): id is string => !!id) : []),
        ])
      );
      if (signal?.aborted || !isCacheStoreWriteLeaseCurrent(lease)) return;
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
      if (signal?.aborted || !isCacheStoreWriteLeaseCurrent(lease)) return;
      for (const { id, replyId, titleId, waitingIds } of rows) {
        if (isKnownRedactedEventId(room, id)) continue;
        const root = events.get(id);
        const related = (pointer?: string) => {
          if (!pointer || isKnownRedactedEventId(room, pointer)) return undefined;
          const event = events.get(pointer);
          return event?.threadRootId === id ? event : undefined;
        };
        const reply = previews(id) ? related(replyId) : undefined;
        const title = previews(id) ? related(titleId) : undefined;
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
  };
  await Promise.all([...rooms].map(([roomId, room]) => {
    const window = visible.get(roomId);
    if (!window?.size && !includeOffscreenSignals) return;
    const previews = (id: string) => window?.has(id) ?? false;
    return read(roomId, room, [...facts(roomId)].filter(
      ({ id, waitingIds }) => previews(id) || !!(includeOffscreenSignals && waitingIds?.length)), previews);
  }));
  // A committed search needs evidence beyond the viewport before its first filtered frame.
  // Use the cache reader's batch size and yield between batches; the matcher remains unchanged.
  if (searchRoomIds?.size && signal && mx.getCrypto()) {
    for (const roomId of searchRoomIds) {
      const room = rooms.get(roomId);
      if (!room?.hasEncryptionStateEvent()) continue;
      const rows = [...facts(roomId)].filter(({ id }) => !visible.get(roomId)?.has(id));
      for (let offset = 0; offset < rows.length; offset += PAGE_SIZE) {
        // eslint-disable-next-line no-await-in-loop
        await yieldMacrotask();
        // eslint-disable-next-line no-await-in-loop
        await waitForInteractionIdle(signal);
        if (signal.aborted) return restored;
        // eslint-disable-next-line no-await-in-loop
        await read(roomId, room, rows.slice(offset, offset + PAGE_SIZE), () => true);
      }
    }
  }
  return restored;
};
