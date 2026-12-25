import 'fake-indexeddb/auto';
import { afterEach, expect, it, vi } from 'vitest';
import { deleteCacheStoreDb, getCacheStoreDbName, openCacheStore } from '../cacheStoreDb';
import { readRoomHistoryCoverage } from '../cacheStoreRecallAccess';
import { CACHE_STORE_DB_VERSION, META_STORE, RECALL_VECTORS_STORE } from '../cacheStoreSchema';

const seed = async (session: string, stores = [META_STORE]) => {
  const name = getCacheStoreDbName(session);
  await new Promise<void>((resolve, reject) => {
    const request = indexedDB.open(name, CACHE_STORE_DB_VERSION);
    request.onupgradeneeded = () =>
      stores.forEach((store) => request.result.createObjectStore(store));
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      request.result.close();
      resolve();
    };
  });
  return name;
};

afterEach(() => {
  vi.restoreAllMocks();
});

it('lets explicit deletion win over a pending corrupt open without reopening for that caller', async () => {
  const session = 'delete-during-open';
  const name = await seed(session);
  const open = vi.spyOn(indexedDB, 'open');
  const pending = openCacheStore(session);
  await expect(Promise.all([pending, deleteCacheStoreDb(session)])).resolves.toEqual([
    undefined,
    undefined,
  ]);
  expect(open.mock.calls.filter(([key]) => key === name)).toHaveLength(1);
  expect(await indexedDB.databases()).not.toContainEqual(expect.objectContaining({ name }));
});

it('does not reopen for the old caller when explicit deletion arrives during recovery', async () => {
  const session = 'delete-during-recovery';
  const name = await seed(session);
  const open = vi.spyOn(indexedDB, 'open');
  const realDelete = indexedDB.deleteDatabase.bind(indexedDB);
  let deletion: Promise<void> | undefined;
  vi.spyOn(indexedDB, 'deleteDatabase').mockImplementation((key) => {
    const request = realDelete(key);
    if (key === name && !deletion) deletion = deleteCacheStoreDb(session);
    return request;
  });
  const pending = openCacheStore(session);
  await expect(pending).resolves.toBeUndefined();
  expect(deletion).toBeDefined();
  await deletion;
  expect(open.mock.calls.filter(([key]) => key === name)).toHaveLength(1);
  expect(await indexedDB.databases()).not.toContainEqual(expect.objectContaining({ name }));
  expect(await openCacheStore(session)).toBeDefined();
  await deleteCacheStoreDb(session);
});

it('shares a single recovery when ordinary offline reads join a non-recovering coverage open', async () => {
  const session = 'coverage-and-required-open';
  const name = await seed(session);
  const deleteDb = vi.spyOn(indexedDB, 'deleteDatabase');
  const open = vi.spyOn(indexedDB, 'open');
  const [, required, requiredAgain] = await Promise.all([
    readRoomHistoryCoverage(session, '!test:example.test'),
    openCacheStore(session),
    openCacheStore(session),
  ]);
  expect(required).toBeDefined();
  expect(required).toBe(requiredAgain);
  expect(open.mock.calls.filter(([key]) => key === name)).toHaveLength(2);
  expect(deleteDb.mock.calls.filter(([key]) => key === name)).toHaveLength(1);
  await deleteCacheStoreDb(session);
});

it('does not delete a corrupt cache for optional readers alone and allows a later required open', async () => {
  const session = 'coverage-only-open';
  const name = await seed(session, [META_STORE, RECALL_VECTORS_STORE]);
  const deleteDb = vi.spyOn(indexedDB, 'deleteDatabase');
  const pending = openCacheStore(session, false);
  await expect(readRoomHistoryCoverage(session, '!test:example.test')).rejects.toThrow();
  await expect(pending).resolves.toBeUndefined();
  expect(deleteDb).not.toHaveBeenCalled();
  expect(await indexedDB.databases()).toContainEqual(expect.objectContaining({ name }));
  await expect(openCacheStore(session)).resolves.toBeDefined();
  await deleteCacheStoreDb(session);
});

it('does not hand a soon-deleted connection to an older open or queue an optional reopen', async () => {
  const session = 'delete-during-valid-open';
  const name = getCacheStoreDbName(session);
  const pending = openCacheStore(session);
  const deleting = deleteCacheStoreDb(session);
  const optional = openCacheStore(session, false);
  await expect(Promise.all([pending, optional, deleting])).resolves.toEqual([
    undefined,
    undefined,
    undefined,
  ]);
  expect(await indexedDB.databases()).not.toContainEqual(expect.objectContaining({ name }));
  const [first, second] = await Promise.all([openCacheStore(session), openCacheStore(session)]);
  expect(first).toBeDefined();
  expect(second).toBe(first);
  await deleteCacheStoreDb(session);
});
