import 'fake-indexeddb/auto';
import { afterEach, expect, it, vi } from 'vitest';
import {
  deleteCacheStoreDb,
  loadCachedEventsAcrossRoomScopes,
  noteRoomOpened,
  openCacheStore,
  saveRoomEventsToCacheCommitted,
  META_STORE,
} from '../index';
import { PAGE_SIZE } from '../cacheStoreEvents';

const SESSION_ID = 'cache-scheduler-session';
const ROOM_ID = '!garden:example.org';
// More transactions than one session may have open for visible reads.
const CHUNKS = 40;

const rawEvent = (eventId: string) => ({
  event_id: eventId,
  origin_server_ts: 1,
  sender: '@grower:example.org',
  type: 'm.room.message',
  content: { msgtype: 'm.text', body: eventId },
});

// One saved event per chunk. The rest of each chunk is not in the cache.
const savedIds = Array.from({ length: CHUNKS }, (_, n) => `$saved${n}`);
const requestedIds = savedIds.flatMap((id) => [
  id,
  ...Array.from({ length: PAGE_SIZE - 1 }, (_, n) => `${id}-missing${n}`),
]);
const save = (ids: string[]) =>
  saveRoomEventsToCacheCommitted(SESSION_ID, ROOM_ID, ids.map(rawEvent));
const read = (ids: string[], priority: 'interactive' | 'background') =>
  loadCachedEventsAcrossRoomScopes(SESSION_ID, ROOM_ID, ids, priority);

const spyOnTransactions = async () => {
  const db = (await openCacheStore(SESSION_ID))!;
  const transactions = vi.spyOn(db, 'transaction');
  const count = (stores: string, mode: IDBTransactionMode) =>
    transactions.mock.calls.filter((call) => String(call[0]) === stores && call[1] === mode).length;
  return { db, transactions, count };
};

afterEach(async () => {
  vi.restoreAllMocks();
  await deleteCacheStoreDb(SESSION_ID);
});

it('commits a save while part of a large visible read has not opened', async () => {
  await save(savedIds);
  const { count } = await spyOnTransactions();
  const opened = () => count('events,meta', 'readonly');
  const loading = read(requestedIds, 'interactive');
  expect(await save(['$new'])).toBe(true);
  const openedAtCommit = opened();

  expect(new Set((await loading).keys())).toEqual(new Set(savedIds));
  expect(opened()).toBe(CHUNKS);
  expect(openedAtCommit).toBeGreaterThan(0);
  expect(openedAtCommit).toBeLessThan(CHUNKS);
});

it('finishes a background read before the visible reads that fill their lane', async () => {
  await save(savedIds);
  let visibleDone = false;
  const visible = read(requestedIds, 'interactive').then(() => {
    visibleDone = true;
  });

  expect((await read(['$saved0'], 'background')).size).toBe(1);
  expect(visibleDone).toBe(false);
  await visible;
});

it('keeps every lane going after its transactions abort', async () => {
  await save(savedIds);
  const { db, transactions } = await spyOnTransactions();
  const open = IDBDatabase.prototype.transaction.bind(db);
  transactions.mockImplementation((...args) => {
    const transaction = open(...args);
    queueMicrotask(() => transaction.abort());
    return transaction;
  });
  const aborted = await Promise.allSettled([
    read(requestedIds, 'interactive'),
    read(['$saved0'], 'background'),
    save(['$lost']),
  ]);
  expect(aborted).toMatchObject([
    { status: 'rejected' },
    { status: 'rejected' },
    { status: 'fulfilled', value: false },
  ]);
  transactions.mockRestore();

  expect(await save(['$new'])).toBe(true);
  expect((await read(['$new', ...requestedIds], 'interactive')).size).toBe(CHUNKS + 1);
  expect((await read(['$new', '$lost'], 'background')).size).toBe(1);
});

it('lets the caller of a finished write act before the next queued write starts', async () => {
  const { count } = await spyOnTransactions();
  const first = noteRoomOpened(SESSION_ID, ROOM_ID);
  await Promise.resolve(); // The first batch starts, so the next stamp needs a new one.
  const second = noteRoomOpened(SESSION_ID, '!orchard:example.org');

  await first;
  // The second batch still waits for its turn, so this stamp joins it.
  await Promise.all([second, noteRoomOpened(SESSION_ID, '!meadow:example.org')]);
  expect(count(META_STORE, 'readwrite')).toBe(2);
});
