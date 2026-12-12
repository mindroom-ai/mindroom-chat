import { MatrixEvent, type MatrixClient, type Room } from 'matrix-js-sdk';
import { hydrateCachedEvents } from '../../event-store/cache/eventCacheEditUtils';
import {
  captureCacheStoreWriteLease,
  isCacheStoreWriteLeaseCurrent,
  loadCachedThreadRootsByIds,
  type AllThreadsLocation,
} from '../../event-store/cache/eventRepository';
import { getSummaryLatestEvent } from '../../event-store/cache/cachedThreadSummary';
import { getThreadRootCandidate } from '../../event-store/threads/threadUtils';
import type { ScrollAnchorSnapshot } from '../../ui/scrollAnchorMemory';
import { getCrossRoomThreadIndexKey, parseCrossRoomThreadIndexKey } from '../cross-room/crossRoomThreadIndex';

export const checkpointLocation = ({ scrollTop, anchors }: ScrollAnchorSnapshot): AllThreadsLocation => ({
  scrollTop,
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

/** Cache-only, for the actual visible window. Detached objects cannot seed the shared live index. */
export const readCheckpointWindow = async (
  mx: MatrixClient, sessionId: string, rooms: ReadonlyMap<string, Room>,
  anchors: AllThreadsLocation['anchors'],
): Promise<Map<string, MatrixEvent>> => {
  const wanted = new Map<Room, string[]>();
  for (const { roomId, rootId } of anchors) {
    const room = rooms.get(roomId);
    if (!room || getThreadRootCandidate(room, rootId)) continue;
    const roots = wanted.get(room) ?? [];
    roots.push(rootId);
    wanted.set(room, roots);
  }
  const restored = new Map<string, MatrixEvent>();
  await Promise.all([...wanted].map(async ([room, ids]) => {
    const lease = captureCacheStoreWriteLease(sessionId, room.roomId);
    const roots = await loadCachedThreadRootsByIds(sessionId, room.roomId, ids).catch(() => []);
    if (!isCacheStoreWriteLeaseCurrent(lease)) return;
    await Promise.all(roots.map(async ({ rootEvent: raw }) => {
      const id = raw.event_id;
      if (!id || raw.unsigned?.redacted_because) return;
      const encrypted = room.hasEncryptionStateEvent();
      if (encrypted && raw.type !== 'm.room.encrypted') return;
      const event = new MatrixEvent({ ...raw, room_id: room.roomId });
      hydrateCachedEvents({ room, events: [event] });
      if (event.isEncrypted()) {
        if (!mx.getCrypto()) return;
        // The SDK's local crypto gets first refusal; never fetch room history for a card.
        await mx.decryptEventIfNeeded(event).catch(() => undefined);
        const edit = event.replacingEvent();
        if (edit?.isEncrypted()) await mx.decryptEventIfNeeded(edit).catch(() => undefined);
        const latest = getSummaryLatestEvent(event.event);
        if (latest?.type === 'm.room.encrypted') {
          const reply = new MatrixEvent({ ...latest, room_id: room.roomId });
          await mx.decryptEventIfNeeded(reply).catch(() => undefined);
        }
      }
      if (isCacheStoreWriteLeaseCurrent(lease)) restored.set(getCrossRoomThreadIndexKey(room.roomId, id), event);
    }));
  }));
  return restored;
};
