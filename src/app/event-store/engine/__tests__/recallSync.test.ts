import { filterRecallObservations } from '../../cache/db/__tests__/recallObservations';
import 'fake-indexeddb/auto';
import {
  ClientEvent,
  createClient,
  KnownMembership,
  type MatrixClient,
  MatrixEvent,
  MemoryStore,
  Room,
  RoomEvent,
  RoomStateEvent,
  SyncState,
} from 'matrix-js-sdk';
import { expect, it, vi } from 'vitest';
import {
  bindRecallAccess,
  captureRecallObservation,
  recordRecallSync,
  RECALL_ACCESS_SCOPE,
} from '../../cache/db/cacheStoreRecallAccess';
import { readMetaRecord } from '../../cache/db/cacheStoreMeta';
import { putLegacyRows } from '../../cache/db/__tests__/legacyRows';
import { captureCacheStoreWriteLease } from '../../cache/db/cacheStoreDb';
import { saveRoomEventsToCacheCommitted } from '../../cache/db/cacheStoreSaves';
import {
  readRecallReplacementPages,
  readRecallVectorBlock,
  recallRawEvidence,
  writeRecallVectors,
} from '../../cache/recallRepository';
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
const replayed = {
  ...original,
  unsigned: {
    'm.relations': {
      'm.replace': {
        ...original,
        event_id: '$cached-edit',
        origin_server_ts: 3,
        content: {
          'm.relates_to': { rel_type: 'm.replace', event_id: original.event_id },
          'm.new_content': { msgtype: 'm.text', body: 'Old revision' },
        },
      },
    },
  },
};
const standalone = {
  ...original,
  event_id: '$standalone',
  origin_server_ts: 4,
  content: {
    'm.relates_to': { rel_type: 'm.replace', event_id: original.event_id },
    'm.new_content': { msgtype: 'm.text', body: 'Standalone revision' },
  },
};
const response = (events: (typeof original | typeof standalone)[]) => ({
  next_batch: 'position',
  rooms: {
    invite: {},
    leave: {},
    knock: {},
    join: {
      [roomId]: {
        summary: { 'm.heroes': [] },
        ephemeral: { events: [] },
        account_data: { events: [] },
        unread_notifications: {},
        state: {
          events: [
            {
              event_id: '$join',
              origin_server_ts: 1,
              type: 'm.room.member',
              state_key: reader,
              sender: reader,
              content: { membership: 'join' },
            },
          ],
        },
        timeline: { events, prev_batch: 'previous', limited: false },
      },
    },
  },
});

const joinedRoom = (mx: MatrixClient, eventId = '$join', ts = 1) => {
  const room = new Room(roomId, mx, reader);
  room.currentState.setStateEvents([
    new MatrixEvent({
      event_id: eventId,
      origin_server_ts: ts,
      room_id: roomId,
      type: 'm.room.member',
      state_key: reader,
      sender: reader,
      content: { membership: 'join' },
    }),
  ]);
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

it.each([false, true])(
  'rejects a stale join after leaving and then a ban or declined invite (declined: %s)',
  async (declined) => {
    const options = { baseUrl: `https://recall-leave-${declined}.example.test`, userId: reader };
    const mx = createClient({ ...options });
    const stale = createClient({ ...options });
    const room = joinedRoom(mx);
    const staleRoom = joinedRoom(stale);
    mx.reEmitter.reEmit(room, [RoomEvent.MyMembership]);
    const engine = createSyncEngine({ mx });
    const { sessionId } = engine;
    const access = async () =>
      (await readMetaRecord(sessionId, roomId, RECALL_ACCESS_SCOPE))?.recallAccess;
    const receipts = (generation: string | null) =>
      filterRecallObservations(sessionId, roomId, generation, [original.event_id]);
    engine.start();
    try {
      const observed = await captureRecallObservation(sessionId, mx, room);
      expect(typeof observed.generation).toBe('string');
      expect(await bindRecallAccess(sessionId, stale, staleRoom)).toBe(observed.generation);
      await recordRecallSync(sessionId, roomId, observed.forEvents([original]));
      expect(await receipts(observed.generation)).toEqual(new Set([original.event_id]));

      moveMembership(room);
      await vi.waitFor(async () => expect(await access()).toMatchObject({ memberId: null }));
      const revoked = await access();
      expect(revoked?.generation).not.toBe(observed.generation);
      expect(await receipts(observed.generation)).toEqual(new Set());

      if (declined) {
        moveMembership(room, KnownMembership.Invite, '@moderator:example.test');
        moveMembership(room);
      } else moveMembership(room, KnownMembership.Ban, '@moderator:example.test');
      expect(await bindRecallAccess(sessionId, stale, staleRoom)).toBeNull();
      expect(await access()).toEqual(revoked);

      mx.store.removeRoom(roomId);
      mx.emit(ClientEvent.DeleteRoom, roomId);
      expect(await access()).toEqual(revoked);
      expect(await bindRecallAccess(sessionId, stale, staleRoom)).toBeNull();
      expect(await access()).toEqual(revoked);

      const rejoined = joinedRoom(mx, '$rejoin', 5);
      const generation = await bindRecallAccess(sessionId, mx, rejoined);
      expect(typeof generation).toBe('string');
      expect(generation).not.toBe(revoked?.generation);
      expect(generation).not.toBe(observed.generation);
      expect(await receipts(generation)).toEqual(new Set());
      expect(await access()).not.toHaveProperty('endedMemberId');
    } finally {
      engine.stop();
    }
  }
);

it('allows the same membership to bind after the SDK replaces its Room', async () => {
  const mx = createClient({ baseUrl: 'https://recall-replacement.example.test', userId: reader });
  const room = joinedRoom(mx);
  const engine = createSyncEngine({ mx });
  const { sessionId } = engine;
  engine.start();
  try {
    const initial = await bindRecallAccess(sessionId, mx, room);
    expect(typeof initial).toBe('string');
    const replacement = joinedRoom(mx);
    mx.emit(ClientEvent.Room, replacement);
    await vi.waitFor(async () =>
      expect(await readMetaRecord(sessionId, roomId, RECALL_ACCESS_SCOPE)).toMatchObject({
        recallAccess: { memberId: null },
      })
    );
    const rebound = await bindRecallAccess(sessionId, mx, replacement);
    expect(typeof rebound).toBe('string');
    expect(rebound).not.toBe(initial);
  } finally {
    engine.stop();
  }
});

it.each([
  ['kick', KnownMembership.Leave],
  ['ban', KnownMembership.Ban],
] as const)('ends only the old join on a late %s after a rejoin', async (kind, membership) => {
  const options = { baseUrl: `https://recall-late-${kind}.example.test`, userId: reader };
  const fast = createClient({ ...options });
  const slow = createClient({ ...options });
  const originalRoom = joinedRoom(fast);
  const slowRoom = joinedRoom(slow);
  slow.reEmitter.reEmit(slowRoom, [RoomEvent.MyMembership]);
  const engine = createSyncEngine({ mx: slow });
  const { sessionId } = engine;
  const access = async () =>
    (await readMetaRecord(sessionId, roomId, RECALL_ACCESS_SCOPE))?.recallAccess;
  engine.start();
  try {
    const initial = await bindRecallAccess(sessionId, fast, originalRoom);
    expect(typeof initial).toBe('string');
    expect(await bindRecallAccess(sessionId, slow, slowRoom)).toBe(initial);
    const fasterRejoin = joinedRoom(fast, '$rejoin', 3);
    const rejoined = await bindRecallAccess(sessionId, fast, fasterRejoin);
    expect(typeof rejoined).toBe('string');
    expect(rejoined).not.toBe(initial);

    moveMembership(slowRoom, membership, '@moderator:example.test');
    await vi.waitFor(async () => expect(await access()).toMatchObject({ memberId: null }));
    const revoked = await access();
    const newest = await bindRecallAccess(sessionId, fast, fasterRejoin);
    expect(typeof newest).toBe('string');
    expect(revoked?.endedMemberId).toBe('$join');
    expect(await bindRecallAccess(sessionId, slow, joinedRoom(slow))).toBeNull();
  } finally {
    engine.stop();
  }
});

it('records the ended join when a Room replacement already revoked the grant', async () => {
  const options = { baseUrl: 'https://recall-replaced-then-left.example.test', userId: reader };
  const mx = createClient({ ...options });
  const stale = createClient({ ...options });
  const room = joinedRoom(mx);
  const staleRoom = joinedRoom(stale);
  const engine = createSyncEngine({ mx });
  const { sessionId } = engine;
  const access = async () =>
    (await readMetaRecord(sessionId, roomId, RECALL_ACCESS_SCOPE))?.recallAccess;
  engine.start();
  try {
    const initial = await bindRecallAccess(sessionId, mx, room);
    expect(typeof initial).toBe('string');
    const replacement = joinedRoom(mx);
    mx.reEmitter.reEmit(replacement, [RoomEvent.MyMembership]);
    mx.emit(ClientEvent.Room, replacement);
    await vi.waitFor(async () => expect(await access()).toMatchObject({ memberId: null }));
    const revoked = await access();
    expect(revoked?.generation).not.toBe(initial);
    expect(revoked?.endedMemberId).toBeUndefined();

    moveMembership(replacement);
    expect(await bindRecallAccess(sessionId, stale, staleRoom)).toBeNull();
    expect(await access()).toMatchObject({
      memberId: null,
      generation: revoked?.generation,
      endedMemberId: '$join',
    });
  } finally {
    engine.stop();
  }
});

it.each([false, true])(
  'records the raw server original, not a replayed edit (saved sync: %s)',
  async (saved) => {
    const store = new MemoryStore();
    if (saved)
      vi.spyOn(store, 'getSavedSync').mockResolvedValue({
        accountData: [],
        nextBatch: 'saved',
        roomsData: response([replayed, standalone]).rooms,
      });
    let deliver: ((value: Response) => void) | undefined;
    const mx = createClient({
      baseUrl: `https://${saved ? 'saved' : 'cold'}.example.test`,
      userId: reader,
      accessToken: 'fixture',
      store,
      timelineSupport: true,
      fetchFn: async (input) => {
        const path = new URL(String(input)).pathname;
        if (path.endsWith('/versions')) return Response.json({ versions: ['v1.11'] });
        if (path.endsWith('/pushrules/')) return Response.json({ global: {} });
        if (path.endsWith('/filter')) return Response.json({ filter_id: 'filter' });
        if (path.endsWith('/sync'))
          return new Promise<Response>((resolve) => {
            deliver ??= resolve;
          });
        return Response.json({});
      },
    });
    const engine = createSyncEngine({
      mx,
      writeThrough: { handleLiveEvent: vi.fn(), flush: vi.fn() },
    });
    await putLegacyRows(engine.sessionId, roomId, {
      events: [{ scope: '$thread', rawEvent: standalone }],
    });
    const replacementIds = async () => {
      const ids: string[] = [];
      for await (const page of readRecallReplacementPages(
        engine.sessionId,
        roomId,
        original.event_id
      ))
        ids.push(...page.map((key) => key[4]));
      return ids;
    };
    const observed = async () => {
      const room = mx.getRoom(roomId)!;
      const generation = await bindRecallAccess(engine.sessionId, mx, room);
      return filterRecallObservations(engine.sessionId, roomId, generation, [
        '$original',
        '$cached-edit',
        standalone.event_id,
      ]);
    };
    engine.start();
    try {
      await mx.startClient({ lazyLoadMembers: false });
      await vi.waitFor(() => expect(deliver).toBeDefined());
      if (saved) {
        await vi.waitFor(() => expect(mx.getSyncState()).toBe(SyncState.Prepared));
        expect(await observed()).toEqual(new Set());
        expect(await replacementIds()).toEqual([]);
      }
      deliver!(Response.json(response([original, standalone])));
      await vi.waitFor(async () =>
        expect(await observed()).toEqual(new Set(['$original', standalone.event_id]))
      );
      expect(await replacementIds()).toEqual([standalone.event_id]);
      if (saved)
        expect(mx.getRoom(roomId)?.findEventById('$original')?.getUnsigned()).toMatchObject(
          replayed.unsigned
        );
    } finally {
      engine.stop();
      mx.stopClient();
    }
  }
);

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
    const lease = captureCacheStoreWriteLease(session, roomId);
    const proof = new Map([[original.event_id, recallRawEvidence(original)!]]);
    expect(
      await writeRecallVectors(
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
        () => true
      )
    ).toBe(true);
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
