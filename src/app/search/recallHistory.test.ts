// @vitest-environment jsdom
import { webcrypto } from 'node:crypto';
import {
  createClient,
  KnownMembership,
  MatrixEventEvent,
  type MatrixEvent,
  Room,
} from 'matrix-js-sdk';
import { afterEach, expect, it, vi } from 'vitest';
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
vi.mock('../event-store/threads/threadSummaryState', () => ({
  ensureThreadSummaryStateLoaded: vi.fn(async () => undefined),
  getThreadSummaryStateSnapshot: () => new Map<string, never>(),
  subscribeToThreadSummaryState: () => () => undefined,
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
  vi.spyOn(repository, 'readRecallVerification').mockResolvedValue(undefined);
  vi.spyOn(repository, 'readRoomOfflineProgress').mockResolvedValue({ exhausted: true });
  return { mx, rooms };
};

it('retries only the failed room scan without discarding other downloaded rooms', async () => {
  const a = '!a:example.test';
  const b = '!b:example.test';
  const { mx } = setup(a, b);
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
