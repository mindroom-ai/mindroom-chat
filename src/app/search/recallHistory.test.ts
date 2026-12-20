// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { BroadcastChannel } from 'node:worker_threads';
import { webcrypto } from 'node:crypto';
import {
  createClient,
  KnownMembership,
  MatrixEventEvent,
  MatrixEvent,
  Room,
  RoomEvent,
} from 'matrix-js-sdk';
import { afterEach, expect, it, vi } from 'vitest';
import { setKnownMindroomAgents } from '../matrix/protocol/agentTrustStore';
import { createSyncEngine } from '../event-store/engine/syncEngine';
import {
  __setCacheStoreByteBudgetForTests,
  runCacheEvictionIfOverBudget,
  clearRoomCachedContent,
  markRoomTailDiscontinuity,
  clearRoomTailDiscontinuity,
} from '../event-store/cache/db';
import { updateRoomOfflineProgress } from '../event-store/cache/db/cacheStoreMeta';
import {
  captureRecallObservation,
  revokeRecallAccess,
} from '../event-store/cache/db/cacheStoreRecallAccess';
import * as cacheChanges from '../event-store/cache/historyCacheChanges';
import * as repository from '../event-store/cache/eventRepository';
import { startRecallHistory } from './recallHistory';
import type { RecallWork } from './recall.worker';

vi.mock('./recallWorkerClient', () => ({
  createRecallWorker: () => ({
    stop: vi.fn(),
    send: async (work: RecallWork) =>
      work.action === 'update' ? { admitted: work.puts.map(({ key }) => key) } : undefined,
  }),
}));
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const viewer = '@reader:example.test';
const raw = (roomId: string, id: string, body: string) => ({
  event_id: id,
  room_id: roomId,
  sender: '@writer:example.test',
  origin_server_ts: 1,
  type: 'm.room.message',
  content: { msgtype: 'm.text', body },
});
const setup = (...roomIds: string[]) => {
  vi.stubGlobal('crypto', webcrypto);
  const mx = createClient({ baseUrl: 'https://example.test', userId: viewer });
  const rooms = roomIds.map((id) => {
    const room = new Room(id, mx, viewer);
    room.updateMyMembership(KnownMembership.Join);
    return room;
  });
  vi.spyOn(mx, 'getRoom').mockImplementation(
    (id) => rooms.find((room) => room.roomId === id) ?? null
  );
  vi.spyOn(mx, 'getRooms').mockReturnValue(rooms);
  vi.spyOn(repository, 'bindRecallAccess').mockResolvedValue('fixture-grant');
  vi.spyOn(repository, 'filterRecallObservations').mockImplementation(
    async (_session, _room, _generation, ids) => new Set(ids)
  );
  return { mx, rooms };
};

it('retries only the failed room scan without discarding other downloaded rooms', async () => {
  const a = '!a:example.test';
  const b = '!b:example.test';
  const { mx } = setup(a, b);
  vi.stubGlobal('crypto', { getRandomValues: webcrypto.getRandomValues.bind(webcrypto) });
  const read = vi
    .spyOn(repository, 'loadRoomOfflineEventBatch')
    .mockRejectedValueOnce(new Error('Transient IndexedDB read'))
    .mockImplementation(async (_session, id) => ({
      events: [raw(id, '$reply', id)],
      roomScopeIds: new Set(),
    }));
  const history = startRecallHistory(mx, 'fixture', vi.fn(), vi.fn(), vi.fn());
  try {
    await vi.waitFor(() =>
      expect(history.coverage()).toMatchObject({ limited: true, passages: 1 })
    );
    expect([...history.entries.values()].map(({ roomId }) => roomId)).toEqual([b]);
    await vi.waitFor(
      () => expect(history.coverage()).toMatchObject({ limited: false, passages: 2 }),
      { timeout: 3000 }
    );
    expect(read.mock.calls.map(([, id]) => id)).toEqual([a, b, a]);
  } finally {
    history.stop();
  }
});

it('reuses a detached event when its key arrives and removes its listener on teardown', async () => {
  const roomId = '!room:example.test';
  const {
    mx,
    rooms: [room],
  } = setup(roomId);
  vi.spyOn(room!, 'hasEncryptionStateEvent').mockReturnValue(true);
  const first = { ...raw(roomId, '$first', ''), type: 'm.room.encrypted', content: {} };
  const second = { ...first, event_id: '$second' };
  vi.spyOn(repository, 'loadRoomOfflineEventBatch').mockResolvedValue({
    events: [first, second],
    roomScopeIds: new Set(),
  });
  vi.spyOn(repository, 'loadCachedEventsAcrossRoomScopes').mockImplementation(
    async (_session, _room, ids) =>
      new Map(
        [first, second]
          .filter(({ event_id }) => ids.includes(event_id))
          .map((event) => [event.event_id, event])
      )
  );
  const decrypt = vi.spyOn(repository, 'decryptDetachedEvents').mockResolvedValue(undefined);
  const upload = vi.fn();
  const history = startRecallHistory(mx, 'fixture', vi.fn(), upload, vi.fn());
  try {
    await vi.waitFor(() =>
      expect(history.coverage()).toMatchObject({ warming: false, missingKeys: true })
    );
    const [decrypted] = decrypt.mock.calls[0]![1];
    const [stillPending] = decrypt.mock.calls[1]![1];
    vi.spyOn(decrypted!, 'getType').mockReturnValue('m.room.message');
    vi.spyOn(decrypted!, 'getClearContent').mockReturnValue({
      msgtype: 'm.text',
      body: 'Decrypted reply',
    });
    vi.spyOn(decrypted!, 'getOriginalContent').mockReturnValue({
      msgtype: 'm.text',
      body: 'Decrypted reply',
    });
    vi.spyOn(decrypted!, 'getContent').mockReturnValue({
      msgtype: 'm.text',
      body: 'Decrypted reply',
    });
    decrypted!.emit(MatrixEventEvent.Decrypted, decrypted!);
    await vi.waitFor(() =>
      expect([...history.entries.values()]).toEqual([
        expect.objectContaining({ text: 'Decrypted reply', encrypted: true }),
      ])
    );
    expect(upload).not.toHaveBeenCalled();
    expect(stillPending!.listenerCount(MatrixEventEvent.Decrypted)).toBe(1);
    history.stop();
    expect(stillPending!.listenerCount(MatrixEventEvent.Decrypted)).toBe(0);
  } finally {
    history.stop();
  }
});

it('reprojects a cached reply when its root receives a key after the reply', async () => {
  const roomId = '!room:example.test';
  const { mx } = setup(roomId);
  const root = { ...raw(roomId, '$root', ''), type: 'm.room.encrypted', content: {} };
  const reply = { ...root, event_id: '$reply' };
  const events = [root, reply];
  vi.spyOn(repository, 'loadRoomOfflineEventBatch').mockResolvedValue({
    events,
    roomScopeIds: new Set(),
  });
  vi.spyOn(repository, 'loadCachedEventsAcrossRoomScopes').mockImplementation(
    async (_session, _room, ids) =>
      new Map(
        events
          .filter(({ event_id }) => ids.includes(event_id))
          .map((event) => [event.event_id, event])
      )
  );
  const keys = new Set<string>();
  const copies = new Map<string, MatrixEvent>();
  const applyKey = (event: MatrixEvent) => {
    const isReply = event.getId() === '$reply';
    const relation = isReply ? { rel_type: 'm.thread', event_id: '$root' } : null;
    const content = {
      msgtype: 'm.text',
      body: isReply ? 'Recovered reply' : 'Recovered root',
      ...(relation ? { 'm.relates_to': relation } : {}),
    };
    vi.spyOn(event, 'getType').mockReturnValue('m.room.message');
    vi.spyOn(event, 'getClearContent').mockReturnValue(content);
    vi.spyOn(event, 'getOriginalContent').mockReturnValue(content);
    vi.spyOn(event, 'getContent').mockReturnValue(content);
    vi.spyOn(event, 'getRelation').mockReturnValue(relation);
  };
  vi.spyOn(repository, 'decryptDetachedEvents').mockImplementation(async (_client, detached) => {
    for (const event of detached) {
      copies.set(event.getId()!, event);
      if (keys.has(event.getId()!)) applyKey(event);
    }
  });
  const release = (id: string) => {
    keys.add(id);
    const event = copies.get(id)!;
    applyKey(event);
    event.emit(MatrixEventEvent.Decrypted, event);
  };
  const changed = vi.fn();
  const send = vi.fn();
  const history = startRecallHistory(mx, 'fixture', changed, send, vi.fn());
  try {
    await vi.waitFor(() =>
      expect(history.coverage()).toMatchObject({ warming: false, missingKeys: true })
    );
    changed.mockClear();
    release('$reply');
    await vi.waitFor(() => expect(changed.mock.calls.length).toBeGreaterThan(1));
    expect(history.entries.size).toBe(0);
    release('$root');
    await vi.waitFor(() =>
      expect([...history.entries.values()]).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            text: 'Recovered reply',
            threadRootId: '$root',
            encrypted: true,
          }),
        ])
      )
    );
    expect(send).not.toHaveBeenCalled();
  } finally {
    history.stop();
  }
});

it('rescans retained downloads after replacing the engine but not after rejoin or a cache clear', async () => {
  const roomId = '!retained:example.test';
  const mx = createClient({ baseUrl: 'https://replacement.example.test', userId: viewer });
  const room = new Room(roomId, mx, viewer);
  const join = (id: string, ts: number) => {
    room.currentState.setStateEvents([
      new MatrixEvent({
        room_id: roomId,
        sender: viewer,
        state_key: viewer,
        type: 'm.room.member',
        event_id: id,
        origin_server_ts: ts,
        content: { membership: 'join' },
      }),
    ]);
    room.updateMyMembership(KnownMembership.Join);
    mx.emit(RoomEvent.MyMembership, room, KnownMembership.Join);
  };
  join('$joined', 1);
  vi.spyOn(mx, 'getRoom').mockReturnValue(room);
  vi.spyOn(mx, 'getRooms').mockReturnValue([room]);
  let engine = createSyncEngine({ mx });
  engine.start();
  const { sessionId } = engine;
  const old = raw(roomId, '$old', 'Retained download');
  const save = async () => {
    const observation = await captureRecallObservation(sessionId, mx, room);
    await repository.persistRoomChunkWithPreferLive({
      mx,
      sessionId,
      room,
      chunk: [old],
      recallObservation: observation.forEvents([old]),
    });
  };
  const history = startRecallHistory(mx, sessionId, vi.fn(), vi.fn(), vi.fn());
  const expectPassages = (passages: number) =>
    vi.waitFor(() => expect(history.coverage()).toMatchObject({ warming: false, passages }), {
      timeout: 4_000,
    });
  try {
    await save();
    await expectPassages(1);
    engine = createSyncEngine({ mx });
    engine.start();
    await expectPassages(1);

    await revokeRecallAccess(sessionId, roomId);
    join('$rejoined', 2);
    await expectPassages(0);
    await save();
    await expectPassages(1);

    await clearRoomCachedContent(sessionId, roomId);
    await expectPassages(0);
    expect(history.entries.size).toBe(0);
    await save();
    await expectPassages(1);
    __setCacheStoreByteBudgetForTests(1);
    expect((await runCacheEvictionIfOverBudget(sessionId)).evictedRoomIds).toContain(roomId);
    await expectPassages(0);
  } finally {
    __setCacheStoreByteBudgetForTests(undefined);
    history.stop();
    engine.stop();
  }
});

it('projects partial coverage until the durable gap closes even after ordinary exhaustion', async () => {
  const roomId = '!coverage:example.test';
  const session = 'recall-coverage';
  vi.stubGlobal('BroadcastChannel', BroadcastChannel);
  const otherTab = new BroadcastChannel('mindroom-cache-history');
  const { mx } = setup(roomId);
  vi.spyOn(repository, 'loadRoomOfflineEventBatch').mockResolvedValue({
    events: [],
    roomScopeIds: new Set(),
  });
  // Establish a real access record; the ordinary cursor was downloaded under this grant.
  vi.mocked(repository.bindRecallAccess).mockRestore();
  const room = mx.getRoom(roomId)!;
  room.currentState.setStateEvents([
    new MatrixEvent({
      room_id: roomId,
      sender: viewer,
      state_key: viewer,
      type: 'm.room.member',
      event_id: '$joined',
      origin_server_ts: 1,
      content: { membership: 'join' },
    }),
  ]);
  await repository.bindRecallAccess(session, mx, room);
  await updateRoomOfflineProgress(session, roomId, { exhausted: true });
  const history = startRecallHistory(mx, session, vi.fn(), vi.fn(), vi.fn());
  try {
    await vi.waitFor(() =>
      expect(history.coverage()).toMatchObject({ warming: false, partial: false })
    );
    await markRoomTailDiscontinuity(session, roomId, { markedAt: 1, prevBatch: 'gap' });
    await vi.waitFor(() => expect(history.coverage().partial).toBe(true));
    // The other tab commits using the same writer but only signals through the channel.
    vi.spyOn(cacheChanges, 'notifyHistoryCacheChange').mockImplementation((sessionId, change) => {
      otherTab.postMessage({ sessionId, ...change });
    });
    await clearRoomTailDiscontinuity(session, roomId);
    await vi.waitFor(() => expect(history.coverage().partial).toBe(false));
  } finally {
    otherTab.close();
    history.stop();
  }
});

it('invalidates projections synchronously and strips tool markers when agent trust arrives', async () => {
  const id = '!trust:example.test';
  const sender = '@service:example.test';
  const { mx } = setup(id);
  const event = {
    ...raw(id, '$tools', '🔧 read_file [1] Useful answer.'),
    sender,
    content: {
      msgtype: 'm.text',
      body: '🔧 read_file [1] Useful answer.',
      format: 'org.matrix.custom.html',
      formatted_body: '<p>🔧 <code>read_file</code> [1]<br>Useful answer.</p>',
    },
  };
  vi.spyOn(repository, 'loadRoomOfflineEventBatch').mockResolvedValue({
    events: [event],
    roomScopeIds: new Set(),
  });
  vi.spyOn(repository, 'loadCachedEventsAcrossRoomScopes').mockResolvedValue(
    new Map([['$tools', event]])
  );
  const history = startRecallHistory(mx, 'recall-trust', vi.fn(), vi.fn(), vi.fn());
  const text = () => [...history.entries.values()].map((entry) => entry.text);
  try {
    await vi.waitFor(() => expect(text()).toEqual(['🔧 read_file [1] Useful answer.']));
    const original = [...history.entries.values()][0]!;
    setKnownMindroomAgents(viewer, new Set([sender]));
    expect(history.current(original)).toBe(false);
    await vi.waitFor(() => expect(text()).toEqual(['Useful answer.']));
    setKnownMindroomAgents(viewer, new Set());
    await vi.waitFor(() => expect(text()).toEqual(['🔧 read_file [1] Useful answer.']));
  } finally {
    history.stop();
    setKnownMindroomAgents(viewer, new Set());
  }
});
