/** Transaction helpers for shared cache metadata, including durable redaction markers. */
import {
  openCacheStore,
  captureCacheStoreWriteLease,
  isCacheStoreWriteLeaseCurrent,
  type CacheStoreWriteLease,
} from './cacheStoreDb';
import { isCacheWritable, reportCacheWriteError } from '../cacheHealth';
import {
  buildMetaKey,
  buildRedactedRelationMetaKey,
  buildRedactedRelationMetaRange,
  META_STORE,
  type CachedMetaRecord,
  type RoomOfflineProgress,
} from './cacheStoreSchema';

export const loadKnownRedactedRelationEventIds = (
  metaStore: IDBObjectStore,
  roomId: string,
  candidates: ReadonlySet<string>,
  current: ReadonlySet<string>,
  onReady: (eventIds: Set<string>) => void,
  onError: (error: DOMException | null) => void
): void => {
  const known = new Set(current);
  const unresolved = [...candidates].filter((id) => !known.has(id));
  let pending = unresolved.length;
  if (!pending) onReady(known);
  for (const id of unresolved) {
    const request = metaStore.get(buildRedactedRelationMetaKey(roomId, id));
    request.onsuccess = () => {
      if (request.result) known.add(id);
      if (--pending === 0) onReady(known);
    };
    request.onerror = () => onError(request.error);
  }
};

/** The enclosing checkpoint transaction handles request errors and aborts. */
export const loadBatchRedactions = (
  store: IDBObjectStore,
  roomId: string,
  candidates: ReadonlySet<string>,
  current: ReadonlySet<string>,
  accept: (removed: ReadonlySet<string>) => void
) => {
  const byId = () =>
    loadKnownRedactedRelationEventIds(store, roomId, candidates, current, accept, () => {});
  if (candidates.size <= 1) return byId();
  const request = store.getAllKeys(buildRedactedRelationMetaRange(roomId), candidates.size);
  request.onsuccess = () => {
    // A full page can hide later matches, even if none of these keys are valid markers.
    if (request.result.length === candidates.size) return byId();
    if (!request.result.length) return accept(current);
    const keys = new Set(request.result);
    const removed = new Set(current);
    for (const id of candidates) {
      if (keys.has(buildRedactedRelationMetaKey(roomId, id))) removed.add(id);
    }
    accept(removed);
  };
};

const CACHE_STORE_UNAVAILABLE_MESSAGE = 'Cache store meta storage is unavailable.';

export class CacheStoreMetaUnavailableError extends Error {
  constructor() {
    super(CACHE_STORE_UNAVAILABLE_MESSAGE);
    this.name = 'CacheStoreMetaUnavailableError';
  }
}

/**
 * Run a mutating read-modify-write cycle over the meta row for (roomId,
 * scope). Throws `CacheStoreMetaUnavailableError` when IndexedDB is
 * unavailable and rejects on transaction failure.
 */
export const updateMetaRecord = async <T>(
  sessionId: string,
  roomId: string,
  scope: string,
  update: (existing: CachedMetaRecord | undefined, store: IDBObjectStore) => T,
  lease: CacheStoreWriteLease = captureCacheStoreWriteLease(sessionId, roomId)
): Promise<T> => {
  const db = await openCacheStore(sessionId);
  if (!db) throw new CacheStoreMetaUnavailableError();
  const metaKey = buildMetaKey(roomId, scope);
  let result: T;

  await new Promise<void>((resolve, reject) => {
    const transaction = db.transaction(META_STORE, 'readwrite');
    const store = transaction.objectStore(META_STORE);
    const request = store.get(metaKey);
    request.onsuccess = () => {
      if (!isCacheStoreWriteLeaseCurrent(lease)) {
        transaction.abort();
        return;
      }
      result = update(request.result as CachedMetaRecord | undefined, store);
    };
    request.onerror = () => reject(request.error);
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error);
    transaction.onabort = () => reject(transaction.error);
  });

  return result!;
};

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
  const metaKey = buildMetaKey(roomId, scope);

  return new Promise<CachedMetaRecord | undefined>((resolve, reject) => {
    const transaction = db.transaction(META_STORE, 'readonly');
    const request = transaction.objectStore(META_STORE).get(metaKey);
    request.onsuccess = () => resolve(request.result as CachedMetaRecord | undefined);
    request.onerror = () => reject(request.error);
  });
};

/**
 * Read the meta rows for `(roomId, scope)` across `roomIds` in one `readonly`
 * transaction. Throws `CacheStoreMetaUnavailableError` when IndexedDB is
 * unavailable and rejects on transaction failure.
 */
export const readMetaRecords = async (
  sessionId: string,
  roomIds: readonly string[],
  scope: string,
  visit?: (roomId: string, row: CachedMetaRecord, store: IDBObjectStore) => void
): Promise<Map<string, CachedMetaRecord>> => {
  const uniqueRoomIds = [...new Set(roomIds)];
  if (uniqueRoomIds.length === 0) return new Map();
  const db = await openCacheStore(sessionId);
  if (!db) throw new CacheStoreMetaUnavailableError();

  return new Promise<Map<string, CachedMetaRecord>>((resolve, reject) => {
    const records = new Map<string, CachedMetaRecord>();
    const transaction = db.transaction(META_STORE, 'readonly');
    const store = transaction.objectStore(META_STORE);
    for (const roomId of uniqueRoomIds) {
      const request = store.get(buildMetaKey(roomId, scope));
      request.onsuccess = () => {
        const record = request.result as CachedMetaRecord | undefined;
        if (!record) return;
        records.set(roomId, record);
        visit?.(roomId, record, store);
      };
      request.onerror = () => reject(request.error);
    }
    transaction.oncomplete = () => resolve(records);
    transaction.onerror = () => reject(transaction.error);
    transaction.onabort = () => reject(transaction.error);
  });
};

// Ordinary room/thread writers rebuild their metadata. Keep durable offline
// progress in its own scope, removed by the existing whole-room clear.
export const OFFLINE_SCOPE = '__offline';
export const readRoomOfflineProgress = async (
  sessionId: string,
  roomId: string
): Promise<RoomOfflineProgress> =>
  (await readMetaRecord(sessionId, roomId, OFFLINE_SCOPE))?.offline ?? {};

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
  if (!isCacheWritable() || !isCacheStoreWriteLeaseCurrent(lease)) return false;
  try {
    return await updateMetaRecord(
      sessionId,
      roomId,
      OFFLINE_SCOPE,
      (existing, store) => {
        if (!isCacheStoreWriteLeaseCurrent(lease)) return false;
        const { offline, changed } = applyRoomOfflineProgressPatch(existing?.offline, patch);
        if (!changed) return true;
        store.put({
          metaKey: buildMetaKey(roomId, OFFLINE_SCOPE),
          roomId,
          scope: OFFLINE_SCOPE,
          updatedAt: Date.now(),
          offline,
        } satisfies CachedMetaRecord);
        return true;
      },
      lease
    );
  } catch (error) {
    if (isCacheStoreWriteLeaseCurrent(lease)) reportCacheWriteError('offline.progress', error);
    return false;
  }
};
