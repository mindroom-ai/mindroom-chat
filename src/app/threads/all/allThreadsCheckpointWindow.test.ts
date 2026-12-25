import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import { createClient, MatrixEvent, Room, type IEvent } from 'matrix-js-sdk';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { enqueueCacheWork } from '../../event-store/cache/db/cacheScheduler';
import { deferred } from '../open/test-utils/deferred';
import { openCacheStore, resetCacheStoreForTesting } from '../../event-store/cache/db/cacheStoreDb';
import { loadCachedThreadRootsByIds } from '../../event-store/cache/db/cacheStoreThreadReads';
import { saveRoomEventsToCache } from '../../event-store/cache/db/cacheStoreSaves';
import * as eventRepository from '../../event-store/cache/eventRepository';
import { EVENTS_STORE, META_STORE } from '../../event-store/cache/db/cacheStoreSchema';
import { getCrossRoomThreadIndexKey } from '../cross-room/crossRoomThreadIndex';
import { readCheckpointWindow } from './allThreadsCheckpointWindow';

vi.mock('../../event-store/cache/db/cacheStoreLegacyWipe', () => ({
  performLegacyDbWipe: vi.fn(async () => undefined),
}));

const SESSION = 'orchard-session';
const ROOM = '!orchard:example.org';
const ME = '@tester:example.org';
const message = (
  id: string,
  body: string,
  relation?: Record<string, unknown>
): Partial<IEvent> => ({
  room_id: ROOM,
  event_id: id,
  sender: '@grower:example.org',
  origin_server_ts: 100,
  type: 'm.room.message',
  content: { msgtype: 'm.text', body, 'm.relates_to': relation },
});
const open = (roomIds = [ROOM], waitingRows = 0) => {
  const mx = createClient({ baseUrl: 'https://example.org', userId: ME });
  const rooms = new Map(roomIds.map((id) => [id, new Room(id, mx, ME)]));
  const read = (options?: Parameters<typeof readCheckpointWindow>[5]) =>
    readCheckpointWindow(
      mx,
      SESSION,
      rooms,
      roomIds.map((roomId) => ({ roomId, rootId: '$bench', offset: -8 })),
      () => [
        { id: '$bench', indexed: false, activity: 100, replyId: '$reply' },
        ...Array.from({ length: waitingRows }, (_, n) => ({
          id: `$bed${n}`,
          indexed: false,
          activity: 50,
          waitingIds: [`$question${n}`],
        })),
      ],
      options
    );
  return { mx, room: rooms.get(ROOM)!, read };
};
const enableEncryption = (room: Room) =>
  room.currentState.setStateEvents([
    new MatrixEvent({
      room_id: ROOM,
      event_id: '$encryption',
      sender: ME,
      origin_server_ts: 200,
      type: 'm.room.encryption',
      state_key: '',
      content: { algorithm: 'm.megolm.v1.aes-sha2' },
    }),
  ]);

beforeEach(() => vi.stubGlobal('indexedDB', new IDBFactory()));
afterEach(() => {
  vi.restoreAllMocks();
  resetCacheStoreForTesting();
  vi.unstubAllGlobals();
});

it('reads only viewport roots and related previews, without changing the SDK room', async () => {
  const { room, read } = open();
  await saveRoomEventsToCache(SESSION, ROOM, [
    message('$bench', 'Check the potting bench'),
    message('$reply', 'Set aside the lavender', { rel_type: 'm.thread', event_id: '$bench' }),
    message('$shed', 'Sort the garden shed'),
  ]);
  const { events: roots } = await read();
  expect([...roots.keys()]).toEqual([getCrossRoomThreadIndexKey(ROOM, '$bench')]);
  const events = [...roots.values()][0];
  expect(events?.root?.getContent().body).toBe('Check the potting bench');
  expect(events?.reply?.getContent().body).toBe('Set aside the lavender');
  expect(room.getThreads()).toEqual([]);
  expect(room.getLiveTimeline().getEvents()).toEqual([]);
});

it('never uses an old plaintext event for an encrypted viewport', async () => {
  const { room, read } = open();
  await saveRoomEventsToCache(SESSION, ROOM, [message('$bench', 'Old potting bench note')]);
  enableEncryption(room);
  expect((await read()).events.size).toBe(0);
});

it('restores the saved card before queued background reads drain', async () => {
  const { read } = open();
  await saveRoomEventsToCache(SESSION, ROOM, [message('$bench', 'Check the potting bench')]);
  let finished = 0;
  const scans = Array.from({ length: 12 }, (_, n) =>
    loadCachedThreadRootsByIds(SESSION, `!garden${n}:example.org`, ['$root']).then(() => {
      finished += 1;
    })
  );
  const { events } = await read();
  const finishedAtRestore = finished;
  await Promise.all(scans);
  expect(events.get(getCrossRoomThreadIndexKey(ROOM, '$bench'))?.root?.getContent().body).toBe(
    'Check the potting bench'
  );
  expect(finishedAtRestore).toBeLessThan(scans.length);
});

it('finds an offscreen root whose save still waited behind a scan when the search began', async () => {
  const { mx, room, read } = open([ROOM], 1);
  enableEncryption(room);
  vi.spyOn(mx, 'getCrypto').mockReturnValue({} as NonNullable<ReturnType<typeof mx.getCrypto>>);
  vi.spyOn(mx, 'decryptEventIfNeeded').mockImplementation(async (event) => {
    const { type, content } = message(event.getId()!, 'Weed the bed') as IEvent;
    event['setClearData']({ clearEvent: { type, content } });
  });
  const scan = deferred<void>();
  void enqueueCacheWork(SESSION, 'background', () => scan.promise);
  const saved = saveRoomEventsToCache(SESSION, ROOM, [
    { ...message('$bed0', ''), type: 'm.room.encrypted', content: {} },
  ]);
  const options = { searchRoomIds: new Set([ROOM]), signal: new AbortController().signal };
  const key = getCrossRoomThreadIndexKey(ROOM, '$bed0');
  const waiting = deferred<'waiting'>();
  const waitForSaves = eventRepository.waitForQueuedEventSaves;
  vi.spyOn(eventRepository, 'waitForQueuedEventSaves').mockImplementation((sessionId) => {
    const queued = waitForSaves(sessionId);
    waiting.resolve('waiting');
    return queued;
  });
  try {
    expect((await read(options)).events.has(key)).toBe(false);
    const catchUp = read({ ...options, catchUp: true });
    expect(await Promise.race([waiting.promise, catchUp])).toBe('waiting');
    scan.resolve();
    expect((await catchUp).events.get(key)?.root?.getContent().body).toBe('Weed the bed');
  } finally {
    scan.resolve();
    await saved;
  }
});

it('opens every chunk of every room before an overlapping writer finishes', async () => {
  const rooms = Array.from({ length: 6 }, (_, n) => `!meadow${n}:example.org`);
  // 42 distinct IDs per room: two chunks each, all within the 16-slot lane.
  const { read } = open(rooms, 20);
  await Promise.all(
    rooms.map((id) =>
      saveRoomEventsToCache(SESSION, id, [{ ...message('$bench', 'Check the bench'), room_id: id }])
    )
  );
  const db = (await openCacheStore(SESSION))!;
  const transactions = vi.spyOn(db, 'transaction');
  const writer = db.transaction([EVENTS_STORE, META_STORE], 'readwrite');
  writer.objectStore(META_STORE).delete('unused-key');
  const written = new Promise<void>((resolve) =>
    writer.addEventListener('complete', () => resolve())
  );
  const restored = read();
  await written;
  const readsAtWriteCompletion = transactions.mock.calls.filter(([, mode]) => mode === 'readonly');
  expect((await restored).events.size).toBe(rooms.length);
  expect(readsAtWriteCompletion).toHaveLength(rooms.length * 2);
});
