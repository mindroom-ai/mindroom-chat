import { recallRawEvidence } from '../../cache/recallEvidence';
import 'fake-indexeddb/auto';
import {
  ClientEvent,
  createClient,
  KnownMembership,
  type MatrixClient,
  MatrixEvent,
  Room,
  RoomEvent,
  RoomStateEvent,
  SyncState,
} from 'matrix-js-sdk';
import { expect, it, vi } from 'vitest';
import {
  captureCacheStoreWriteLease,
  isCacheStoreWriteLeaseCurrent,
} from '../../cache/db/cacheStoreDb';
import { RECALL_VECTORS_STORE } from '../../cache/db/cacheStoreSchema';
import { saveRoomEventsToCacheCommitted } from '../../cache/db/cacheStoreSaves';
import { readRecallVectorBlock, writeRecallVectors } from '../../cache/recallRepository';
import { deferred } from '../../../threads/open/test-utils/deferred';
import { clearRoomCachedContent } from '../../cache/db/cacheEviction';
import { createSyncEngine } from '../syncEngine';

const reader = '@reader:example.test';
const roomId = '!room:example.test';
const original = {
  event_id: '$original',
  sender: reader,
  type: 'm.room.message',
  origin_server_ts: 2,
  content: { msgtype: 'm.text', body: 'Original prose' },
};
const roomWithMembership = (mx: MatrixClient, membership: KnownMembership) => {
  const room = new Room(roomId, mx, reader);
  room.currentState.setStateEvents([
    new MatrixEvent({
      event_id: `$${membership}`,
      origin_server_ts: 1,
      room_id: roomId,
      type: 'm.room.member',
      state_key: reader,
      sender: reader,
      content: { membership },
    }),
  ]);
  return room;
};

const joinedRoom = (mx: MatrixClient) => {
  const room = roomWithMembership(mx, KnownMembership.Join);
  room.recalculate();
  mx.store.storeRoom(room);
  return room;
};

const moveMembership = (
  room: Room,
  membership: KnownMembership = KnownMembership.Leave,
  sender = reader
) => {
  const previous = room.getMember(reader)!.events.member!;
  const ts = previous.getTs() + 1;
  room.currentState.setStateEvents([
    new MatrixEvent({
      ...previous.event,
      event_id: `$${membership}-${ts}`,
      origin_server_ts: ts,
      sender,
      content: { membership },
      unsigned: {
        replaces_state: previous.getId(),
        prev_content: { membership: previous.getContent().membership },
      },
    }),
  ]);
  room.recalculate();
  expect(room.getMyMembership()).toBe(membership);
};

const seedVector = (session: string, authorize = () => true) => {
  const lease = captureCacheStoreWriteLease(session, roomId);
  const proof = new Map([[original.event_id, recallRawEvidence(original)!]]);
  return writeRecallVectors(
    session,
    roomId,
    lease,
    proof,
    [
      {
        roomId,
        key: 'key',
        sourceIds: [original.event_id],
        signature: 'model',
        revision: 'digest',
        scale: 1 / 127,
        vector: Int8Array.of(127, 0),
      },
    ],
    authorize
  );
};

it.each(['leave', 'leave-before-store', 'ban', 'delete', 'replace'] as const)(
  'purges durable vectors without mounting search on room %s',
  async (change) => {
    const mx = createClient({ baseUrl: `https://loss-${change}.example.test`, userId: reader });
    const room =
      change === 'leave-before-store'
        ? roomWithMembership(mx, KnownMembership.Leave)
        : joinedRoom(mx);
    mx.reEmitter.reEmit(room, [RoomEvent.MyMembership]);
    const engine = createSyncEngine({ mx });
    const session = engine.sessionId;
    await saveRoomEventsToCacheCommitted(session, roomId, [original]);
    expect(await seedVector(session)).toBe(true);
    engine.start();
    try {
      if (change === 'leave-before-store') {
        expect(mx.getRoom(roomId)).toBeNull();
        room.recalculate();
        expect(room.getMyMembership()).toBe(KnownMembership.Leave);
        mx.store.storeRoom(room);
        mx.emit(ClientEvent.Room, room);
      } else if (change === 'leave') moveMembership(room);
      else if (change === 'ban') moveMembership(room, KnownMembership.Ban);
      else if (change === 'replace') mx.emit(ClientEvent.Room, joinedRoom(mx));
      else {
        mx.store.removeRoom(roomId);
        mx.emit(ClientEvent.DeleteRoom, roomId);
      }
      await vi.waitFor(async () =>
        expect((await readRecallVectorBlock(session, roomId)).rows).toEqual([])
      );
      expect(await seedVector(session)).toBe(change === 'replace');
    } finally {
      engine.stop();
    }
  }
);

it('rejects a vector write if the room is left during its transaction', async () => {
  const mx = createClient({ baseUrl: 'https://vector-race.example.test', userId: reader });
  const room = joinedRoom(mx);
  mx.reEmitter.reEmit(room, [RoomEvent.MyMembership]);
  const engine = createSyncEngine({ mx });
  const session = engine.sessionId;
  await saveRoomEventsToCacheCommitted(session, roomId, [original]);
  const lease = captureCacheStoreWriteLease(session, roomId);
  const get = IDBObjectStore.prototype.get;
  const readVector = vi.spyOn(IDBObjectStore.prototype, 'get').mockImplementation(function (
    this: IDBObjectStore,
    key
  ) {
    if (this.name === RECALL_VECTORS_STORE) moveMembership(room);
    return get.call(this, key);
  });
  engine.start();
  try {
    const authorized = () => mx.getRoom(roomId) === room && room.getMyMembership() === 'join';
    expect(authorized()).toBe(true);
    expect(await seedVector(session, authorized)).toBe(false);
    expect(authorized()).toBe(false);
    expect(isCacheStoreWriteLeaseCurrent(lease)).toBe(true);
    expect((await readRecallVectorBlock(session, roomId)).rows).toEqual([]);
  } finally {
    readVector.mockRestore();
    engine.stop();
  }
});

it.each([false, true])(
  'purges durable vectors without mounting search (already encrypted: %s)',
  async (alreadyEncrypted) => {
    const mx = createClient({
      baseUrl: `https://encrypted-${alreadyEncrypted}.example.test`,
      userId: reader,
    });
    const room = new Room(roomId, mx, reader);
    mx.store.storeRoom(room);
    const engine = createSyncEngine({ mx });
    const session = engine.sessionId;
    await saveRoomEventsToCacheCommitted(session, roomId, [original]);
    expect(await seedVector(session)).toBe(true);
    const encrypt = () => {
      const event = new MatrixEvent({
        room_id: roomId,
        event_id: '$encrypted',
        type: 'm.room.encryption',
        state_key: '',
        content: { algorithm: 'm.megolm.v1.aes-sha2' },
      });
      room.currentState.setStateEvents([event]);
      mx.emit(RoomStateEvent.Events, event, room.currentState, null);
    };
    if (alreadyEncrypted) encrypt();
    engine.start();
    try {
      if (!alreadyEncrypted) encrypt();
      expect(room.hasEncryptionStateEvent()).toBe(true);
      await vi.waitFor(async () =>
        expect((await readRecallVectorBlock(session, roomId)).rows).toEqual([])
      );
    } finally {
      engine.stop();
    }
  }
);

it('requires a new server proof after a newer membership loss during the prior proof', async () => {
  const mx = createClient({ baseUrl: 'https://ordered-rejoin.example.test', userId: reader });
  const room = joinedRoom(mx);
  mx.reEmitter.reEmit(room, [RoomEvent.MyMembership]);
  const state = vi.spyOn(mx, 'getSyncState').mockReturnValue(SyncState.Syncing);
  const earlier = deferred<{ joined_rooms: string[] }>();
  const later = deferred<{ joined_rooms: string[] }>();
  const joined = vi
    .spyOn(mx, 'getJoinedRooms')
    .mockReturnValueOnce(earlier.promise)
    .mockReturnValueOnce(later.promise);
  const engine = createSyncEngine({ mx });
  const session = engine.sessionId;
  await saveRoomEventsToCacheCommitted(session, roomId, [original]);
  engine.start();
  try {
    expect(await seedVector(session)).toBe(true);
    expect(joined).not.toHaveBeenCalled();
    moveMembership(room);
    expect(await seedVector(session)).toBe(false);
    moveMembership(room, KnownMembership.Join);
    await vi.waitFor(() => expect(joined).toHaveBeenCalledTimes(1));
    moveMembership(room);
    expect(await seedVector(session)).toBe(false);
    await clearRoomCachedContent(session, roomId);
    await saveRoomEventsToCacheCommitted(session, roomId, [original]);
    expect(await seedVector(session)).toBe(false);
    moveMembership(room, KnownMembership.Join);
    earlier.resolve({ joined_rooms: [roomId] });
    await vi.waitFor(() => expect(joined).toHaveBeenCalledTimes(2));
    expect(await seedVector(session)).toBe(false);
    later.resolve({ joined_rooms: [roomId] });
    await vi.waitFor(async () => expect(await seedVector(session)).toBe(true));
  } finally {
    engine.stop();
    state.mockRestore();
  }
});

it.each([false, true])(
  'can reopen a missed membership loss at real sync or warm start (warm: %s)',
  async (warm) => {
    const url = `https://warm-rejoin-${warm}.example.test`;
    const owner = createClient({ baseUrl: url, userId: reader });
    const room = joinedRoom(owner);
    owner.reEmitter.reEmit(room, [RoomEvent.MyMembership]);
    const writer = createSyncEngine({ mx: owner });
    const session = writer.sessionId;
    await saveRoomEventsToCacheCommitted(session, roomId, [original]);
    writer.start();
    moveMembership(room);
    expect(await seedVector(session)).toBe(false);
    writer.stop();

    const peer = createClient({ baseUrl: url, userId: reader });
    joinedRoom(peer);
    const state = vi
      .spyOn(peer, 'getSyncState')
      .mockReturnValue(warm ? SyncState.Syncing : SyncState.Prepared);
    const joined = vi.spyOn(peer, 'getJoinedRooms');
    if (warm) joined.mockRejectedValueOnce(new Error('temporarily unavailable'));
    joined
      .mockResolvedValueOnce({ joined_rooms: [] })
      .mockResolvedValueOnce({ joined_rooms: [roomId] });
    const engine = createSyncEngine({ mx: peer });
    engine.start();
    try {
      if (!warm) {
        peer.emit(ClientEvent.Sync, SyncState.Prepared, null, { nextSyncToken: 'cached' });
        expect(await seedVector(session)).toBe(false);
        expect(joined).not.toHaveBeenCalled();
        state.mockReturnValue(SyncState.Syncing);
        peer.emit(ClientEvent.Sync, SyncState.Syncing, SyncState.Prepared, {
          nextSyncToken: 'real',
        });
      }
      await vi.waitFor(() => expect(joined).toHaveBeenCalledTimes(1));
      expect(await seedVector(session)).toBe(false);
      peer.emit(ClientEvent.Sync, SyncState.Syncing, SyncState.Syncing, { nextSyncToken: 'next' });
      expect(await seedVector(session)).toBe(false);
      if (warm) await vi.waitFor(() => expect(joined).toHaveBeenCalledTimes(2));
      else expect(joined).toHaveBeenCalledTimes(1);
      if (warm) peer.emit(ClientEvent.Room, joinedRoom(peer));
      else
        peer.emit(ClientEvent.Sync, SyncState.Syncing, SyncState.Reconnecting, {
          nextSyncToken: 'reconnect',
        });
      await vi.waitFor(async () => expect(await seedVector(session)).toBe(true));
      expect(joined).toHaveBeenCalledTimes(warm ? 3 : 2);
    } finally {
      engine.stop();
    }
  }
);
