import { createKeywordStores } from './cacheStoreKeywords';
import { getSessionScopedStorageKey } from '../../../matrix/session/sessions';
import {
  forgetEvictionConnection,
  invalidateEvictionProof,
  registerEvictionConnection,
  resetEvictionProofsForTests,
  revokeAllEvictionSessions,
  revokeEvictionSession,
} from './cacheEvictionProof';
import {
  ATTACHMENT_REFERENCES_BY_ATTACHMENT_INDEX,
  ATTACHMENT_REFERENCES_BY_ROOM_INDEX,
  ATTACHMENT_REFERENCES_STORE,
  ATTACHMENTS_STORE,
  type CachedMetaRecord,
  ATTACHMENTS_BY_ACCESS_BYTES_INDEX,
  ATTACHMENT_REFERENCES_BY_OWNER_INDEX,
  CACHE_STORE_DB_VERSION,
  EMBEDDED_EVENTS_STORE,
  EVENTS_BY_SCOPE_TS_INDEX,
  EVENTS_BY_ROOM_EVENT_INDEX,
  EVENTS_STORE,
  META_BY_ROOM_OPENED_INDEX,
  META_THREAD_INDEX,
  META_STORE,
  MINDROOM_CACHE_DB_BASE_NAME,
  PRE_V7_ROWS_KEY,
  PRE_V10_ROWS_KEY,
  ROOM_LEDGER_STORE,
  RECALL_VECTORS_STORE,
  THREAD_SUMMARIES_BY_ROOM_EVENT_INDEX,
  THREAD_SUMMARIES_BY_ROOM_INDEX,
  THREAD_SUMMARIES_STORE,
} from './cacheStoreSchema';
import {
  readCachedByteBreakdown,
  readTotalCachedBytes,
  writeAttachmentBytesStamp,
  type CachedByteBreakdown,
} from './cacheStoreAttachmentBytes';
import { adjustRecallBytes, readRoomTextBytesInDb } from './cacheStoreLedger';
import { migrateThreadFacts } from './cacheStoreThreadFacts';
import { performLegacyDbWipe } from './cacheStoreLegacyWipe';
import {
  traceCacheStoreClose,
  traceCacheStoreOpen,
  traceCacheTransactions,
} from './cacheStoreTrace';

// The opener follows the corruption self-heal pattern from the legacy
// `threadEventCache`: if an open succeeds but any required store is missing
// (partial upgrade, prior interrupted create), delete the DB and recreate it
// exactly once when an ordinary cache caller requests recovery.
//
// The D8 legacy-wipe step (P2.1 commit 3) is invoked here between open
// success and resolving the memoized promise so the wipe runs exactly
// once per session.

const deletingByName = new Map<string, Promise<void>>();
type CacheOpen = { recover: boolean; create: boolean; promise: Promise<IDBDatabase | undefined> };
const opensByName = new Map<string, CacheOpen>();

export const getCacheStoreDbName = (sessionId: string): string =>
  getSessionScopedStorageKey(sessionId, MINDROOM_CACHE_DB_BASE_NAME);

const REQUIRED_STORES = [
  ATTACHMENTS_STORE,
  ATTACHMENT_REFERENCES_STORE,
  EMBEDDED_EVENTS_STORE,
  EVENTS_STORE,
  META_STORE,
  ROOM_LEDGER_STORE,
  THREAD_SUMMARIES_STORE,
] as const;

export class CacheStoreBlockedError extends Error {
  constructor(operation: 'open' | 'delete', dbName: string) {
    super(`IndexedDB ${operation} blocked for ${dbName}`);
    this.name = 'CacheStoreBlockedError';
  }
}

const hasRequiredCacheStoreStores = (db: Pick<IDBDatabase, 'objectStoreNames'>): boolean =>
  REQUIRED_STORES.every((store) => db.objectStoreNames.contains(store));

const deleteIndexedDb = async (dbName: string): Promise<void> => {
  if (typeof indexedDB === 'undefined') return;

  await new Promise<void>((resolve, reject) => {
    const request = indexedDB.deleteDatabase(dbName);
    request.onsuccess = () => resolve();
    request.onerror = () => reject(request.error);
    request.onblocked = () => reject(new CacheStoreBlockedError('delete', dbName));
  });
};

const removeLegacyRecallReceipts = (transaction: IDBTransaction) => {
  const meta = transaction.objectStore(META_STORE);
  const request = meta.openCursor();
  request.onsuccess = () => {
    const cursor = request.result;
    if (!cursor) return;
    const { roomId, scope, recallAccess } = cursor.value as CachedMetaRecord & {
      recallAccess?: { receiptBytes?: number };
    };
    let next: string | undefined;
    if (scope === '__recall_access') {
      adjustRecallBytes(transaction, roomId, -Math.max(0, recallAccess?.receiptBytes ?? 0));
      const key = String(cursor.primaryKey);
      next = `${key}}`;
      meta.delete(IDBKeyRange.bound(`${key}|`, next, false, true));
    }
    if (scope === '__recall_access' || scope?.startsWith('__recall_access|')) cursor.delete();
    cursor.continue(next);
  };
};

const applyUpgrade = (
  db: IDBDatabase,
  transaction: IDBTransaction,
  oldVersion: number,
  sessionId: string
): void => {
  if (!db.objectStoreNames.contains(EMBEDDED_EVENTS_STORE)) {
    // Creating it reads no row. Rows an earlier version wrote are listed room by room, by the
    // first redaction each room saves (`runScrubRedactedRelationsTxn`); listing them here, or an
    // index over the events, reads every cached event before the cache opens (seconds).
    const embedded = db.createObjectStore(EMBEDDED_EVENTS_STORE);
    if (oldVersion > 0) embedded.put(1, PRE_V7_ROWS_KEY);
  }
  if (oldVersion) transaction.objectStore(EMBEDDED_EVENTS_STORE).put(1, PRE_V10_ROWS_KEY);
  if (!db.objectStoreNames.contains(ATTACHMENTS_STORE)) {
    db.createObjectStore(ATTACHMENTS_STORE, { keyPath: 'mxcUri' });
  }
  if (!db.objectStoreNames.contains(ATTACHMENT_REFERENCES_STORE)) {
    const referencesStore = db.createObjectStore(ATTACHMENT_REFERENCES_STORE, {
      keyPath: 'referenceKey',
    });
    referencesStore.createIndex(ATTACHMENT_REFERENCES_BY_ROOM_INDEX, 'roomId', {
      unique: false,
    });
    referencesStore.createIndex(ATTACHMENT_REFERENCES_BY_ATTACHMENT_INDEX, 'mxcUri', {
      unique: false,
    });
  }
  const attachments = transaction.objectStore(ATTACHMENTS_STORE);
  if (!attachments.indexNames.contains(ATTACHMENTS_BY_ACCESS_BYTES_INDEX)) {
    attachments.createIndex(ATTACHMENTS_BY_ACCESS_BYTES_INDEX, ['lastAccessedAt', 'byteLength']);
  }
  if (oldVersion < 8) writeAttachmentBytesStamp(attachments);
  const references = transaction.objectStore(ATTACHMENT_REFERENCES_STORE);
  if (!references.indexNames.contains(ATTACHMENT_REFERENCES_BY_OWNER_INDEX)) {
    references.createIndex(ATTACHMENT_REFERENCES_BY_OWNER_INDEX, ['roomId', 'eventId']);
  }
  if (!db.objectStoreNames.contains(EVENTS_STORE)) {
    const eventsStore = db.createObjectStore(EVENTS_STORE, { keyPath: 'cacheKey' });
    eventsStore.createIndex(EVENTS_BY_SCOPE_TS_INDEX, ['roomId', 'scope', 'ts', 'eventId'], {
      unique: false,
    });
  }
  if (!db.objectStoreNames.contains(META_STORE)) {
    db.createObjectStore(META_STORE, { keyPath: 'metaKey' });
  }
  if (!db.objectStoreNames.contains(RECALL_VECTORS_STORE)) {
    const recall = db.createObjectStore(RECALL_VECTORS_STORE, { keyPath: ['roomId', 'key'] });
    recall.createIndex('sources', 'sources', { multiEntry: true });
  }
  createKeywordStores(db);
  const meta = transaction.objectStore(META_STORE);
  if (!meta.indexNames.contains(META_BY_ROOM_OPENED_INDEX)) {
    // The browser indexes existing open stamps; rows without a timestamp are excluded.
    meta.createIndex(META_BY_ROOM_OPENED_INDEX, ['roomId', 'lastOpenedTs']);
  }
  const events = transaction.objectStore(EVENTS_STORE);
  if (!events.indexNames.contains(EVENTS_BY_ROOM_EVENT_INDEX)) {
    events.createIndex(EVENTS_BY_ROOM_EVENT_INDEX, ['roomId', 'eventId'], { unique: false });
  }
  if (!db.objectStoreNames.contains(ROOM_LEDGER_STORE)) {
    // ISSUE-207 P2.2 preparation: created empty in v3. Filled by the
    // eviction ledger in the next step. Room id is the natural primary key.
    db.createObjectStore(ROOM_LEDGER_STORE, { keyPath: 'roomId' });
  }
  if (oldVersion === 10) removeLegacyRecallReceipts(transaction);
  if (!db.objectStoreNames.contains(THREAD_SUMMARIES_STORE)) {
    const summariesStore = db.createObjectStore(THREAD_SUMMARIES_STORE, {
      keyPath: 'cacheKey',
    });
    summariesStore.createIndex(THREAD_SUMMARIES_BY_ROOM_INDEX, 'roomId', { unique: false });
  }
  const summaries = transaction.objectStore(THREAD_SUMMARIES_STORE);
  if (!summaries.indexNames.contains(THREAD_SUMMARIES_BY_ROOM_EVENT_INDEX)) {
    // Over fields the rows already have, so the browser fills it from them.
    summaries.createIndex(THREAD_SUMMARIES_BY_ROOM_EVENT_INDEX, ['roomId', 'eventId']);
  }
  if (!meta.indexNames.contains(META_THREAD_INDEX)) {
    meta.createIndex(META_THREAD_INDEX, 'threadPaths', { multiEntry: true });
    if (oldVersion) migrateThreadFacts(meta, sessionId);
  }
};

// D8 legacy-wipe step: after a unified-cache open we delete the three legacy
// DB names once per session, writing an idempotency marker into the meta
// store so second opens are a cheap marker read. Tests mock the
// `cacheStoreLegacyWipe` module directly via `vi.mock`, so no runtime
// hook indirection is needed.

/** Stops each open connection's transaction trace (its memory sample count) as it closes. */
const stopTracingByConnection = new WeakMap<IDBDatabase, () => void>();

const closeCacheConnection = (db: IDBDatabase): void => {
  stopTracingByConnection.get(db)?.();
  forgetEvictionConnection(db);
  db.close();
};

export const openCacheStore = (
  sessionId: string,
  mode: boolean | 'existing' = true
): Promise<IDBDatabase | undefined> => {
  const allowRecovery = mode === true;
  if (typeof indexedDB === 'undefined') return Promise.resolve(undefined);
  const dbName = getCacheStoreDbName(sessionId);
  const deleting = deletingByName.get(dbName);
  if (deleting)
    return allowRecovery
      ? deleting.then(() => openCacheStore(sessionId))
      : Promise.resolve(undefined);
  const existing = opensByName.get(dbName);
  if (existing) {
    // Optional readers may start the physical open, but only ordinary callers can authorize repair.
    existing.recover ||= allowRecovery;
    existing.create ||= mode !== 'existing';
    return existing.promise;
  }

  const isCurrent = () => opensByName.get(dbName) === entry;
  const mayPublish = () => isCurrent() && !deletingByName.has(dbName);
  const forgetOpen = () => {
    if (isCurrent()) opensByName.delete(dbName);
  };
  const promise = new Promise<IDBDatabase | undefined>((resolve, reject) => {
    const open = (firstAttempt: boolean) => {
      const request = indexedDB.open(dbName, CACHE_STORE_DB_VERSION);
      let blocked = false;

      request.onupgradeneeded = (event) => {
        // A drain may invalidate existing derivatives, but must not recreate a cleared cache.
        if (event.oldVersion === 0 && !entry.create) {
          request.transaction!.abort();
          resolve(undefined);
          return;
        }
        applyUpgrade(request.result, request.transaction!, event.oldVersion, sessionId);
      };
      request.onsuccess = () => {
        const db = request.result;
        if (blocked || !mayPublish()) {
          db.close();
          resolve(undefined);
          return;
        }
        if (!hasRequiredCacheStoreStores(db)) {
          db.close();
          if (firstAttempt && entry.recover) {
            // Keep the same open owner across repair. An explicit delete can wait for
            // this attempt, so it must never retry through the public delete gate.
            void deleteIndexedDb(dbName)
              .then(() => {
                if (mayPublish()) open(false);
                else resolve(undefined);
              })
              .catch(reject);
          } else resolve(undefined);
          return;
        }

        registerEvictionConnection(sessionId, db);
        const stopTracing = traceCacheTransactions(db);
        stopTracingByConnection.set(db, stopTracing);
        const invalidateConnection = (versionChange: boolean) => {
          forgetEvictionConnection(db);
          stopTracing();
          traceCacheStoreClose(versionChange);
          forgetOpen();
          // Also settle an open interrupted during the legacy migration.
          reject(new DOMException('Cache database connection closed', 'InvalidStateError'));
        };
        db.onclose = () => invalidateConnection(false);
        db.onversionchange = () => {
          revokeCacheStoreWrites(sessionId);
          db.close();
          invalidateConnection(true);
        };
        // Finish the one-time legacy migration before handing out the connection.
        void performLegacyDbWipe(sessionId, db)
          .catch(() => undefined)
          .then(() => {
            if (mayPublish()) resolve(db);
            else {
              closeCacheConnection(db);
              resolve(undefined);
            }
          });
      };
      request.onerror = () => reject(request.error);
      request.onblocked = () => {
        blocked = true;
        reject(new CacheStoreBlockedError('open', dbName));
      };
    };
    open(true);
  });

  const entry = { recover: allowRecovery, create: mode !== 'existing', promise };
  opensByName.set(dbName, entry);
  // Neither an unavailable cache nor a transient open error poisons a later attempt.
  void promise.then((db) => {
    if (!db) forgetOpen();
  }, forgetOpen);
  traceCacheStoreOpen(promise);
  return promise;
};

export const readSessionCachedByteBreakdown = async (
  sessionId: string
): Promise<CachedByteBreakdown | null> => {
  const db = await openCacheStore(sessionId);
  return db ? readCachedByteBreakdown(db) : null;
};

export const readRoomTextBytes = async (sessionId: string, roomId: string) => {
  const db = await openCacheStore(sessionId);
  return db ? readRoomTextBytesInDb(db, roomId) : 0;
};

export const readSessionTotalCachedBytes = async (sessionId: string): Promise<number> => {
  const db = await openCacheStore(sessionId);
  return db ? readTotalCachedBytes(db) : 0;
};

export const deleteCacheStoreDb = (sessionId: string): Promise<void> => {
  if (typeof indexedDB === 'undefined') {
    revokeCacheStoreWrites(sessionId);
    return Promise.resolve();
  }
  const dbName = getCacheStoreDbName(sessionId);
  const existing = deletingByName.get(dbName);
  if (existing) return existing;
  const current = opensByName.get(dbName);
  const deleting = Promise.resolve()
    .then(async () => {
      const db = await current?.promise.catch(() => undefined);
      if (db) closeCacheConnection(db);
      if (opensByName.get(dbName) === current) opensByName.delete(dbName);
      await deleteIndexedDb(dbName);
    })
    .finally(() => deletingByName.delete(dbName));
  deletingByName.set(dbName, deleting);
  revokeCacheStoreWrites(sessionId);
  return deleting;
};

// Retirement cancels live writes, not confirmed removals already accepted by the cache.
const writeGenerationBySession = new Map<string, { engine: number; cache: number }>();

export type CacheStoreWriteLease = {
  readonly sessionId: string;
  readonly generation: number;
  readonly lifetime?: 'cache';
  readonly roomId?: string;
  readonly roomGeneration?: number;
  readonly signal?: AbortSignal;
};

const writeGenerationByRoom = new Map<string, number>();
type RevocationListener = (roomId?: string) => void;
const revocationVersions = new Map<string, number>();
export const getCacheStoreRevocationVersion = (sessionId: string) =>
  revocationVersions.get(sessionId) ?? 0;
const notifyRevocation = (sessionId: string, roomId?: string) => {
  revocationVersions.set(sessionId, getCacheStoreRevocationVersion(sessionId) + 1);
  revocationListeners.get(sessionId)?.forEach((listener) => listener(roomId));
};
const revocationListeners = new Map<string, Set<RevocationListener>>();

/** Synchronous notification after the affected write leases have been invalidated. */
export const subscribeCacheStoreRevocation = (sessionId: string, listener: RevocationListener) => {
  const listeners = revocationListeners.get(sessionId) ?? new Set<RevocationListener>();
  revocationListeners.set(sessionId, listeners);
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (!listeners.size && revocationListeners.get(sessionId) === listeners)
      revocationListeners.delete(sessionId);
  };
};
export const roomLeaseKey = (sessionId: string, roomId: string): string =>
  JSON.stringify([sessionId, roomId]);

export const captureCacheStoreWriteLease = (
  sessionId: string,
  roomId?: string,
  lifetime?: CacheStoreWriteLease['lifetime']
): CacheStoreWriteLease => {
  const generations = writeGenerationBySession.get(sessionId) ?? { engine: 0, cache: 0 };
  writeGenerationBySession.set(sessionId, generations);
  return {
    sessionId,
    generation: generations[lifetime ?? 'engine'],
    ...(lifetime && { lifetime }),
    roomId,
    roomGeneration: roomId
      ? (writeGenerationByRoom.get(roomLeaseKey(sessionId, roomId)) ?? 0)
      : undefined,
  };
};

export const isCacheStoreWriteLeaseCurrent = (lease: CacheStoreWriteLease): boolean =>
  !lease.signal?.aborted &&
  (writeGenerationBySession.get(lease.sessionId)?.[lease.lifetime ?? 'engine'] ?? 0) ===
    lease.generation &&
  (!lease.roomId ||
    (writeGenerationByRoom.get(roomLeaseKey(lease.sessionId, lease.roomId)) ?? 0) ===
      lease.roomGeneration);

/** An eviction pass already accounts for the room it clears; don't dirty its own plan. */
export const revokeRoomCacheStoreWritesForEviction = (sessionId: string, roomId: string): void => {
  const key = roomLeaseKey(sessionId, roomId);
  writeGenerationByRoom.set(key, (writeGenerationByRoom.get(key) ?? 0) + 1);
  notifyRevocation(sessionId, roomId);
};

export const revokeRoomCacheStoreWrites = (sessionId: string, roomId: string): void => {
  invalidateEvictionProof(sessionId);
  revokeRoomCacheStoreWritesForEviction(sessionId, roomId);
};

export const revokeCacheStoreWrites = (sessionId: string, reason?: 'engine-retired'): void => {
  revokeEvictionSession(sessionId);
  const { engine, cache } = writeGenerationBySession.get(sessionId) ?? { engine: 0, cache: 0 };
  writeGenerationBySession.set(sessionId, {
    engine: engine + 1,
    cache: reason === 'engine-retired' ? cache : cache + 1,
  });
  notifyRevocation(sessionId);
};

const revokeAllWriteLeases = (): void => {
  writeGenerationBySession.forEach((generations) => {
    generations.engine += 1;
    generations.cache += 1;
  });
  const sessions = new Set([
    ...writeGenerationBySession.keys(),
    ...revocationListeners.keys(),
    ...revocationVersions.keys(),
  ]);
  sessions.forEach((id) => notifyRevocation(id));
};

export const revokeAllCacheStoreWrites = (): void => {
  revokeAllEvictionSessions();
  revokeAllWriteLeases();
};

/**
 * Testing utility — drop all memoized open entries so the next
 * `openCacheStore` re-opens against a fresh `IDBFactory`.
 */
export const resetCacheStoreForTesting = (): void => {
  resetEvictionProofsForTests();
  revokeAllWriteLeases();
  revocationListeners.clear();
  revocationVersions.clear();
  opensByName.clear();
  // Do not let a retained lease alias a fresh cache after test reset.
  writeGenerationByRoom.clear();
};
