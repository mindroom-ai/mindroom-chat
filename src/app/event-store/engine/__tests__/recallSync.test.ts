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
} from 'matrix-js-sdk';
import { expect, it, vi } from 'vitest';
import {
  captureCacheStoreWriteLease,
  isCacheStoreWriteLeaseCurrent,
} from '../../cache/db/cacheStoreDb';
import { RECALL_VECTORS_STORE } from '../../cache/db/cacheStoreSchema';
import { saveRoomEventsToCacheCommitted } from '../../cache/db/cacheStoreSaves';
import { readRecallVectorBlock, writeRecallVectors } from '../../cache/recallRepository';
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
  membership:
    KnownMembership.Leave | KnownMembership.Ban | KnownMembership.Invite = KnownMembership.Leave,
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
