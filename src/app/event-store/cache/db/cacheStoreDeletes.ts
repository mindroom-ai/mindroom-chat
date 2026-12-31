import { invalidateRecallSources, recallMutationStores } from './cacheStoreRecall';
import { abortTransaction } from './cacheStoreEventRows';
import { countCacheProbe } from '../cacheProbe';
import { notifyHistoryCacheChange } from '../historyCacheChanges';
import { removeAllThreadsFactsForEvents } from './cacheStoreAllThreads';
import { enqueueCacheWork } from './cacheScheduler';
import {
  openCacheStore,
  captureCacheStoreWriteLease,
  isCacheStoreWriteLeaseCurrent,
  type CacheStoreWriteLease,
} from './cacheStoreDb';
import { createLedgerTracker } from './cacheStoreLedger';
import {
  EVENTS_BY_ROOM_EVENT_INDEX,
  EVENTS_STORE,
  META_STORE,
  ROOM_LEDGER_STORE,
  ROOM_SCOPE,
  buildEventCacheKey,
  type CachedEventRecord,
} from './cacheStoreSchema';

type RoomDelete =
  | { keys: string[]; removedIds?: string[]; settle: () => void }
  | { eventId: string; settle: (scopes: string[]) => void };

type QueuedRoomDelete = RoomDelete & { lease: CacheStoreWriteLease };

const pendingRoomDeletes = new Map<string, Map<string, QueuedRoomDelete[]>>();

// Queue one delete batch per session in the write lane, with one transaction per room.
const enqueueRoomDelete = (sessionId: string, roomId: string, entry: RoomDelete): void => {
  let rooms = pendingRoomDeletes.get(sessionId);
  if (!rooms) {
    const pending = new Map<string, QueuedRoomDelete[]>();
    pendingRoomDeletes.set(sessionId, pending);
    void enqueueCacheWork(sessionId, 'write', async () => {
      // Reserve the write slot now, but let same-turn deletes join before sealing the batch.
      await Promise.resolve();
      pendingRoomDeletes.delete(sessionId);
      await drainRoomDeletes(sessionId, pending);
    });
    rooms = pending;
  }
  const entries = rooms.get(roomId) ?? [];
  entries.push({ ...entry, lease: captureCacheStoreWriteLease(sessionId, roomId) });
  rooms.set(roomId, entries);
};

const settleRoomDelete = (entry: QueuedRoomDelete, scopes?: Map<string, Set<string>>): void => {
  if ('eventId' in entry) entry.settle(Array.from(scopes?.get(entry.eventId) ?? []));
  else entry.settle();
};

const liveRoomDeletes = (entries: QueuedRoomDelete[]) =>
  entries.filter((entry) => {
    if (isCacheStoreWriteLeaseCurrent(entry.lease)) return true;
    settleRoomDelete(entry);
    return false;
  });

const drainRoomDeletes = async (sessionId: string, rooms: Map<string, QueuedRoomDelete[]>) => {
  for (const [roomId, entries] of rooms) {
    let live = liveRoomDeletes(entries);
    if (!live.length) continue;
    let scopes: Map<string, Set<string>> | undefined;
    try {
      // Deletes still shrink the store if the cache health gate blocks saves.
      // eslint-disable-next-line no-await-in-loop
      const db = await openCacheStore(sessionId);
      live = liveRoomDeletes(live);
      if (db && live.length) {
        const scopedKeys = new Set<string>();
        const eventIds = new Set<string>();
        const removedIds = new Set<string>();
        for (const entry of live) {
          if ('eventId' in entry) {
            eventIds.add(entry.eventId);
            removedIds.add(entry.eventId);
          } else {
            entry.keys.forEach((key) => scopedKeys.add(key));
            entry.removedIds?.forEach((id) => removedIds.add(id));
          }
        }
        // eslint-disable-next-line no-await-in-loop
        scopes = await runRoomDeleteBatchTxn(
          db,
          sessionId,
          roomId,
          scopedKeys,
          eventIds,
          removedIds
        );
      }
    } catch {
      // Best-effort redaction cleanup: settle waiters and keep draining other rooms.
    }
    live.forEach((entry) => settleRoomDelete(entry, scopes));
  }
};

const runRoomDeleteBatchTxn = (
  db: IDBDatabase,
  sessionId: string,
  roomId: string,
  scopedKeys: Set<string>,
  byEventIds: ReadonlySet<string>,
  removedIds: ReadonlySet<string>
): Promise<Map<string, Set<string>>> =>
  new Promise((resolve, reject) => {
    const transaction = db.transaction(
      [EVENTS_STORE, ROOM_LEDGER_STORE, META_STORE, ...recallMutationStores(db)],
      'readwrite'
    );
    const eventStore = transaction.objectStore(EVENTS_STORE);
    const ledgerStore = transaction.objectStore(ROOM_LEDGER_STORE);
    const ledger = createLedgerTracker(roomId);
    removeAllThreadsFactsForEvents(
      transaction.objectStore(META_STORE),
      sessionId,
      roomId,
      removedIds,
      ledger
    );
    const scopesByEventId = new Map<string, Set<string>>();
    const historyChanges = new Set(removedIds);
    const finalize = () => {
      ledger.finalize(ledgerStore);
      void invalidateRecallSources(transaction, roomId, historyChanges, removedIds).catch(() =>
        abortTransaction(transaction)
      );
    };
    const deleteScopedKeys = () => {
      let pendingReads = scopedKeys.size;
      if (!pendingReads) {
        finalize();
        return;
      }
      countCacheProbe('eventDeletes', scopedKeys.size);
      scopedKeys.forEach((key) => {
        const request = eventStore.get(key);
        request.onsuccess = () => {
          const previous = request.result as CachedEventRecord | undefined;
          if (previous) {
            ledger.noteDelete(previous);
            historyChanges.add(previous.eventId);
            eventStore.delete(key);
          }
          if (--pendingReads === 0) finalize();
        };
      });
    };
    ledger.readBaseline(ledgerStore, eventStore, () => {
      // Find thread scopes before scoped deletes can remove their attribution evidence.
      let pendingCursors = byEventIds.size;
      if (!pendingCursors) deleteScopedKeys();
      byEventIds.forEach((eventId) => {
        const scopes = new Set<string>();
        scopesByEventId.set(eventId, scopes);
        const request = eventStore
          .index(EVENTS_BY_ROOM_EVENT_INDEX)
          .openCursor(IDBKeyRange.only([roomId, eventId]));
        request.onsuccess = () => {
          const cursor = request.result;
          if (!cursor) {
            if (--pendingCursors === 0) deleteScopedKeys();
            return;
          }
          const record = cursor.value as CachedEventRecord;
          if (record.scope !== ROOM_SCOPE) {
            scopes.add(record.scope);
            scopedKeys.delete(record.cacheKey);
            countCacheProbe('eventDeletes');
            ledger.noteDelete(record);
            cursor.delete();
          }
          cursor.continue();
        };
      });
    });
    transaction.oncomplete = () => {
      notifyHistoryCacheChange(sessionId, { roomId, ids: [...historyChanges] });
      resolve(scopesByEventId);
    };
    transaction.onerror = () => reject(transaction.error);
    transaction.onabort = () => reject(transaction.error);
  });

const deleteScopedEventsFromCache = (
  sessionId: string,
  roomId: string,
  scope: string,
  eventIds: string[],
  reason: 'remove' | 'compact'
): Promise<void> => {
  if (eventIds.length === 0) return Promise.resolve();
  const keys = eventIds.map((id) => buildEventCacheKey(roomId, scope, id));
  return new Promise((settle) =>
    enqueueRoomDelete(sessionId, roomId, {
      keys,
      removedIds: reason === 'remove' ? eventIds : undefined,
      settle,
    })
  );
};

export const deleteRoomEventsFromCache = (
  sessionId: string,
  roomId: string,
  eventIds: string[]
): Promise<void> => deleteScopedEventsFromCache(sessionId, roomId, ROOM_SCOPE, eventIds, 'remove');

/** Best-effort removal of confirmed obsolete Matrix events in this thread scope. */
export const deleteThreadEventsFromCache = (
  sessionId: string,
  roomId: string,
  threadId: string,
  eventIds: string[]
): Promise<void> => deleteScopedEventsFromCache(sessionId, roomId, threadId, eventIds, 'remove');

/** Drop redundant rows, not Matrix events: their targets already carry the bundled edits. */
export const compactThreadEventsInCache = (
  sessionId: string,
  roomId: string,
  threadId: string,
  eventIds: string[]
): Promise<void> => deleteScopedEventsFromCache(sessionId, roomId, threadId, eventIds, 'compact');

/**
 * Redaction fallback when the SDK has already dropped the event's thread hints. The deleted
 * thread scopes tell the engine where to persist tombstones. Room-scope deletes are separate.
 */
export const deleteThreadEventFromCacheByEventId = (
  sessionId: string,
  roomId: string,
  eventId: string
): Promise<string[]> =>
  new Promise((settle) => enqueueRoomDelete(sessionId, roomId, { eventId, settle }));
