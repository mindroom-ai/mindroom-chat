import { notifyHistoryCacheChange } from '../historyCacheChanges';
/** Transaction helpers for shared cache metadata. */
import {
  openCacheStore,
  captureCacheStoreWriteLease,
  isCacheStoreWriteLeaseCurrent,
  type CacheStoreWriteLease,
} from './cacheStoreDb';
import { requestResult, transactionComplete } from './cacheStorePages';
import { enqueueCacheWork } from './cacheScheduler';
import { isCacheWritable, reportCacheWriteError } from '../cacheHealth';
import {
  buildMetaKey,
  META_STORE,
  ROOM_SCOPE,
  type CachedMetaRecord,
  type RoomOfflineProgress,
} from './cacheStoreSchema';

const CACHE_STORE_UNAVAILABLE_MESSAGE = 'Cache store meta storage is unavailable.';

export class CacheStoreMetaUnavailableError extends Error {
  constructor() {
    super(CACHE_STORE_UNAVAILABLE_MESSAGE);
    this.name = 'CacheStoreMetaUnavailableError';
  }
}

const checkLease = (lease: CacheStoreWriteLease) => () => isCacheStoreWriteLeaseCurrent(lease);

/**
 * Run a mutating read-modify-write cycle over the meta row for (roomId,
 * scope). Throws `CacheStoreMetaUnavailableError` when IndexedDB is
 * unavailable and rejects on transaction failure.
 */
export const updateMetaRecord = <T>(
  sessionId: string,
  roomId: string,
  scope: string,
  update: (existing: CachedMetaRecord | undefined, store: IDBObjectStore) => T,
  writable = checkLease(captureCacheStoreWriteLease(sessionId, roomId))
): Promise<T> =>
  enqueueCacheWork(sessionId, 'background', async () => {
    if (!writable()) throw new CacheStoreMetaUnavailableError();
    const db = await openCacheStore(sessionId);
    if (!db || !writable()) throw new CacheStoreMetaUnavailableError();
    const transaction = db.transaction(META_STORE, 'readwrite');
    const store = transaction.objectStore(META_STORE);
    const request = store.get(buildMetaKey(roomId, scope));
    let result: T;
    request.onsuccess = () => {
      if (!writable()) {
        transaction.abort();
        return;
      }
      result = update(request.result as CachedMetaRecord | undefined, store);
      transaction.commit();
    };
    await transactionComplete(transaction);
    return result!;
  });

/**
 * Read the meta row for (roomId, scope). Throws
 * `CacheStoreMetaUnavailableError` when IndexedDB is unavailable and
 * rejects on transaction failure.
 */
export const readMetaRecord = async (
  sessionId: string,
  roomId: string,
  scope: string
): Promise<CachedMetaRecord | undefined> => {
  const db = await openCacheStore(sessionId);
  if (!db) throw new CacheStoreMetaUnavailableError();
  const transaction = db.transaction(META_STORE, 'readonly');
  const request = transaction.objectStore(META_STORE).get(buildMetaKey(roomId, scope));
  const done = transactionComplete(transaction);
  transaction.commit();
  await done;
  return request.result as CachedMetaRecord | undefined;
};

/**
 * Read the meta rows for `(roomId, scope)` across `roomIds` in one `readonly`
 * transaction. Throws `CacheStoreMetaUnavailableError` when IndexedDB is
 * unavailable and rejects on transaction failure.
 */
export const readMetaRecords = async (
  sessionId: string,
  roomIds: readonly string[],
  scope: string
): Promise<Map<string, CachedMetaRecord>> => {
  const uniqueRoomIds = [...new Set(roomIds)];
  if (uniqueRoomIds.length === 0) return new Map();
  const db = await openCacheStore(sessionId);
  if (!db) throw new CacheStoreMetaUnavailableError();

  const records = new Map<string, CachedMetaRecord>();
  const transaction = db.transaction(META_STORE, 'readonly');
  const store = transaction.objectStore(META_STORE);
  for (const roomId of uniqueRoomIds) {
    const request = store.get(buildMetaKey(roomId, scope));
    request.onsuccess = () => {
      const record = request.result as CachedMetaRecord | undefined;
      if (record) records.set(roomId, record);
    };
  }
  const done = transactionComplete(transaction);
  transaction.commit();
  await done;
  return records;
};

// Ordinary room/thread writers rebuild their metadata. Keep durable offline
// progress in its own scope, removed by the existing whole-room clear.
export const OFFLINE_SCOPE = '__offline';
export const readRoomOfflineProgress = async (
  sessionId: string,
  roomId: string
): Promise<RoomOfflineProgress> =>
  (await readMetaRecord(sessionId, roomId, OFFLINE_SCOPE))?.offline ?? {};

/** Read the same committed coverage for download status and history search. */
export async function readRoomHistoryCoverage(sessionId: string, roomId: string) {
  const db = await openCacheStore(sessionId, false);
  if (!db) throw new CacheStoreMetaUnavailableError();
  const meta = db.transaction(META_STORE).objectStore(META_STORE);
  const read = (scope: string) =>
    requestResult<CachedMetaRecord | undefined>(meta.get(buildMetaKey(roomId, scope)));
  const [room, offline] = await Promise.all([read(ROOM_SCOPE), read(OFFLINE_SCOPE)]);
  const progress = offline?.offline ?? {};
  const hasGap = !!room?.tailDiscontinuity;
  return { progress, hasGap, offlineComplete: progress.exhausted === true && !hasGap };
}

export type RoomOfflineProgressPatch =
  Partial<RoomOfflineProgress> | ((current: RoomOfflineProgress) => Partial<RoomOfflineProgress>);

export const applyRoomOfflineProgressPatch = (
  existing: RoomOfflineProgress | undefined,
  patch: RoomOfflineProgressPatch
): { offline: RoomOfflineProgress; changed: boolean } => {
  const current = existing ?? {};
  const offline = { ...current, ...(typeof patch === 'function' ? patch(current) : patch) };
  return { offline, changed: JSON.stringify(offline) !== JSON.stringify(current) };
};

export const updateRoomOfflineProgress = async (
  sessionId: string,
  roomId: string,
  patch: RoomOfflineProgressPatch,
  lease: CacheStoreWriteLease = captureCacheStoreWriteLease(sessionId, roomId)
): Promise<boolean> => {
  const writable = () => isCacheWritable() && isCacheStoreWriteLeaseCurrent(lease);
  if (!writable()) return false;
  try {
    let coverageChanged = false;
    const committed = await updateMetaRecord(
      sessionId,
      roomId,
      OFFLINE_SCOPE,
      (existing, store) => {
        const { offline, changed } = applyRoomOfflineProgressPatch(existing?.offline, patch);
        if (!changed) return true;
        coverageChanged = !!offline.exhausted !== !!existing?.offline?.exhausted;
        store.put({
          metaKey: buildMetaKey(roomId, OFFLINE_SCOPE),
          roomId,
          scope: OFFLINE_SCOPE,
          updatedAt: Date.now(),
          offline,
        } satisfies CachedMetaRecord);
        return true;
      },
      writable
    );
    if (committed && coverageChanged)
      notifyHistoryCacheChange(sessionId, { roomId, ids: [], coverageChanged });
    return committed;
  } catch (error) {
    if (writable()) reportCacheWriteError('offline.progress', error);
    return false;
  }
};
