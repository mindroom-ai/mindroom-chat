import 'fake-indexeddb/auto';
import { ClientEvent, createClient, MatrixEvent, Room, RoomEvent, SyncState } from 'matrix-js-sdk';
import { expect, it, vi } from 'vitest';
import {
  deleteCacheStoreDb,
  loadLatestCachedRoomEvents,
  openCacheStore,
  resetCacheStoreForTesting,
  saveRoomEventsToCache,
} from '../../cache/db';
import { getRoomStandaloneRoots, loadRoomStandaloneRoots } from '../../threads/roomStandaloneRoots';
import { createSyncEngine } from '../syncEngine';

const roomId = '!room:example.org';
const author = '@writer:example.org';
const visitor = '@visitor:elsewhere.org';
const makeRoom = () => {
  const mx = createClient({ baseUrl: 'https://example.org', userId: author });
  const room = new Room(roomId, mx, author);
  mx.store.storeRoom(room);
  return { mx, room };
};
const text = (id: string, body: string, ts: number) => ({
  event_id: id,
  room_id: roomId,
  sender: author,
  type: 'm.room.message',
  origin_server_ts: ts,
  content: { msgtype: 'm.text', body },
});
const redaction = (id: string, target: string, sender: string, ts: number) =>
  new MatrixEvent({
    event_id: id,
    room_id: roomId,
    sender,
    type: 'm.room.redaction',
    origin_server_ts: ts,
    redacts: target,
    content: { redacts: target },
  });
const rootBodies = (room: Room) =>
  getRoomStandaloneRoots(room).map((root) => root.getContent<{ body?: string }>().body);

it.each(['ClientEvent.Event', 'RoomEvent.Timeline'])(
  '%s keeps an unauthorized detached root redaction out of the cache',
  async (route) => {
    const { mx, room } = makeRoom();
    const engine = createSyncEngine({
      mx,
      getPrefetchConfig: () => ({ scope: 'current-room-only' }),
    });
    const { sessionId } = engine;
    const loadRoots = (target: Room) =>
      loadRoomStandaloneRoots({ room: target, sessionId, signal: new AbortController().signal });
    try {
      await saveRoomEventsToCache(sessionId, roomId, [
        text('$keep', 'Keep this root', 100),
        text('$remove', 'Remove this root', 101),
      ]);
      await loadRoots(room);
      expect(rootBodies(room)).toEqual(['Remove this root', 'Keep this root']);
      expect(room.findEventById('$keep')).toBeUndefined();
      expect(room.findEventById('$remove')).toBeUndefined();

      room.currentState.setStateEvents([
        new MatrixEvent({
          event_id: '$member',
          room_id: roomId,
          sender: visitor,
          type: 'm.room.member',
          state_key: visitor,
          content: { membership: 'join' },
        }),
        new MatrixEvent({
          event_id: '$power',
          room_id: roomId,
          sender: author,
          type: 'm.room.power_levels',
          state_key: '',
          content: { redact: 50, users_default: 0 },
        }),
      ]);
      engine.start();
      mx.emit(ClientEvent.Sync, SyncState.Syncing, null, {});
      const denied = redaction('$denied', '$keep', visitor, 102);
      const allowed = redaction('$allowed', '$remove', author, 103);
      // The SDK keeps redactions of unknown targets off its timeline when threads are enabled.
      vi.spyOn(mx, 'supportsThreads').mockReturnValue(route === 'ClientEvent.Event');
      mx.reEmitter.reEmit(room, [RoomEvent.Timeline]);
      await room.addLiveEvents([denied, allowed], { addToState: false });
      if (route === 'ClientEvent.Event') {
        expect(room.findEventById('$denied')).toBeUndefined();
        expect(room.findEventById('$allowed')).toBeUndefined();
        mx.emit(ClientEvent.Event, denied);
        mx.emit(ClientEvent.Event, allowed);
      }
      const liveBodies = rootBodies(room);

      // The allowed write drains after the denied event would have been queued.
      await vi.waitFor(async () => {
        const { events } = await loadLatestCachedRoomEvents(sessionId, roomId, 10);
        expect(events.map((event) => event.event_id)).toContain('$allowed');
      });
      engine.stop();
      (await openCacheStore(sessionId))?.close();
      resetCacheStoreForTesting();
      const reloaded = makeRoom().room;
      await loadRoots(reloaded);
      expect(rootBodies(reloaded)).toEqual(['Keep this root']);
      expect(liveBodies).toEqual(['Keep this root']);
      expect(denied.getAssociatedId()).toBeUndefined();
      expect(denied.getContent().redacts).toBeUndefined();
    } finally {
      engine.stop();
      await deleteCacheStoreDb(sessionId);
    }
  }
);
