import { MatrixEvent, type MatrixClient, type Room } from 'matrix-js-sdk';
import { hydrateCachedEvents } from '../../event-store/cache/eventCacheEditUtils';
import {
  captureCacheStoreWriteLease,
  isCacheStoreWriteLeaseCurrent,
  loadCachedThreadRootsByIds,
  loadCachedEventsAcrossRoomScopes,
  type AllThreadsFact,
  type AllThreadsLocation,
} from '../../event-store/cache/eventRepository';
import { getThreadRootCandidate, isVisibleThreadReplyEvent } from '../../event-store/threads/threadUtils';
import type { ScrollAnchorSnapshot } from '../../ui/scrollAnchorMemory';
import { isKnownRedactedEventId } from '../../matrix/eventRevision';
import { getThreadSummaryEventInfo, isThreadSummaryEvent } from '../../matrix/protocol/threadSummary';
import { getCrossRoomThreadIndexKey, parseCrossRoomThreadIndexKey } from '../cross-room/crossRoomThreadIndex';

export const checkpointLocation = ({ scrollTop, anchors, columns }: ScrollAnchorSnapshot): AllThreadsLocation => ({
  scrollTop,
  ...(columns && { columns }),
  anchors: anchors.flatMap(({ key, offset }) => {
    const entry = parseCrossRoomThreadIndexKey(key);
    return entry && entry.threadRootId.startsWith('$') ? [{ roomId: entry.roomId, rootId: entry.threadRootId, offset }] : [];
  }),
});

export const scrollSnapshot = (location: AllThreadsLocation, rooms: ReadonlyMap<string, Room>): ScrollAnchorSnapshot => ({
  scrollTop: location.scrollTop,
  anchors: location.anchors.filter(({ roomId }) => rooms.has(roomId)).map(({ roomId, rootId, offset }) => ({
    key: getCrossRoomThreadIndexKey(roomId, rootId), offset,
  })),
});

export type CheckpointEvents = { root: MatrixEvent; reply?: MatrixEvent; title?: MatrixEvent };

/** Cache-only, for the actual visible window. Detached objects cannot seed the shared live index. */
export const readCheckpointWindow = async (
  mx: MatrixClient, sessionId: string, rooms: ReadonlyMap<string, Room>,
  anchors: AllThreadsLocation['anchors'],
  factFor: (roomId: string, rootId: string) => AllThreadsFact | undefined,
): Promise<Map<string, CheckpointEvents>> => {
  const wanted = new Map<Room, string[]>();
  for (const { roomId, rootId } of anchors) {
    const room = rooms.get(roomId);
    if (!room || getThreadRootCandidate(room, rootId)) continue;
    const roots = wanted.get(room) ?? [];
    roots.push(rootId);
    wanted.set(room, roots);
  }
  const restored = new Map<string, CheckpointEvents>();
  await Promise.all([...wanted].map(async ([room, ids]) => {
    const lease = captureCacheStoreWriteLease(sessionId, room.roomId);
    const pointers = ids.flatMap((id) => {
      const fact = factFor(room.roomId, id);
      return [fact?.replyId, fact?.titleId].filter((id): id is string => !!id);
    });
    const [roots, related] = await Promise.all([
      loadCachedThreadRootsByIds(sessionId, room.roomId, ids).catch(() => []),
      loadCachedEventsAcrossRoomScopes(sessionId, room.roomId, pointers).catch(() => undefined),
    ]);
    if (!isCacheStoreWriteLeaseCurrent(lease)) return;
    const hydrate = async (raw: MatrixEvent['event'] | undefined) => {
      if (!raw?.event_id || raw.unsigned?.redacted_because || isKnownRedactedEventId(room, raw.event_id)) return undefined;
      if (room.hasEncryptionStateEvent() && raw.type !== 'm.room.encrypted') return undefined;
      const event = new MatrixEvent({ ...raw, room_id: room.roomId });
      hydrateCachedEvents({ room, events: [event] });
      if (event.isEncrypted() && mx.getCrypto()) {
        await mx.decryptEventIfNeeded(event).catch(() => undefined);
        const edit = event.replacingEvent();
        if (edit?.isEncrypted()) await mx.decryptEventIfNeeded(edit).catch(() => undefined);
      }
      return event;
    };
    await Promise.all(roots.map(async ({ rootEvent: raw, latestReply }) => {
      const id = raw.event_id;
      if (!id) return;
      const fact = factFor(room.roomId, id);
      const [root, localReply, localTitle] = await Promise.all([
        hydrate(raw),
        hydrate((fact?.replyId && related?.get(fact.replyId)) || latestReply),
        hydrate(fact?.titleId ? related?.get(fact.titleId) : undefined),
      ]);
      if (!root || !isCacheStoreWriteLeaseCurrent(lease)) return;
      const reply = localReply?.threadRootId === id && isVisibleThreadReplyEvent(localReply, room) ? localReply : undefined;
      const title = localTitle?.threadRootId === id && isThreadSummaryEvent(localTitle) && getThreadSummaryEventInfo(localTitle)?.summaryText ? localTitle : undefined;
      restored.set(getCrossRoomThreadIndexKey(room.roomId, id), { root, reply, title });
    }));
  }));
  return restored;
};
