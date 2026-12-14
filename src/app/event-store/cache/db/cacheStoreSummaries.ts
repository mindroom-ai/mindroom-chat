import type { ThreadSummaryInfo } from '../../../matrix/protocol/threadSummary';
import { isCacheWritable, reportCacheWriteError } from '../cacheHealth';
import {
  openCacheStore,
  captureCacheStoreWriteLease,
  isCacheStoreWriteLeaseCurrent,
} from './cacheStoreDb';
import { transactionComplete } from './cacheStorePages';
import { loadBatchRedactions } from './cacheStoreRedactions';
import {
  EMBEDDED_EVENTS_STORE,
  EMBED_OWNER_SUMMARY,
  META_STORE,
  THREAD_SUMMARIES_BY_ROOM_INDEX,
  THREAD_SUMMARIES_STORE,
  buildEmbeddedEventKey,
  buildSummaryCacheKey,
  type CachedThreadSummaryRecord,
} from './cacheStoreSchema';

const NO_REDACTIONS: ReadonlySet<string> = new Set();

const collectRevisionIds = (records: readonly CachedThreadSummaryRecord[]): Set<string> => {
  const ids = new Set<string>();
  for (const { eventId, replacingEventId } of records) {
    if (eventId) ids.add(eventId);
    if (replacingEventId) ids.add(replacingEventId);
  }
  return ids;
};

const isRedactedRecord = (
  { eventId, replacingEventId }: CachedThreadSummaryRecord,
  removed: ReadonlySet<string>
): boolean =>
  removed.size > 0 &&
  ((!!eventId && removed.has(eventId)) || (!!replacingEventId && removed.has(replacingEventId)));

// Plain-room titles are backwards compatible with records that lack revision IDs.
const toSummaryFields = (info: ThreadSummaryInfo & { summaryText: string }) => ({
  summaryText: info.summaryText,
  generatedTs: info.generatedTs,
  ...(info.eventTs !== undefined ? { eventTs: info.eventTs } : {}),
  ...(info.eventId ? { eventId: info.eventId } : {}),
  ...(info.replacingEventId ? { replacingEventId: info.replacingEventId } : {}),
  messageCount: info.messageCount,
  ...(info.isManual ? { isManual: true } : {}),
});

export const saveCachedThreadSummaries = async (
  sessionId: string,
  roomId: string,
  entries: ReadonlyMap<string, ThreadSummaryInfo>
): Promise<void> => {
  const lease = captureCacheStoreWriteLease(sessionId, roomId);
  // ISSUE-207 P2.3: cache health gate — same choke-point pattern as
  // saveRoomEventsToCache / saveThreadEventsToCache.
  if (!isCacheWritable()) return;

  // ISSUE-207 P2 review: the openCacheStore await must live inside the
  // reportCacheWriteError boundary — callers invoke us via `void save`
  // so a rejected open would escape as an unhandled rejection and
  // never trip the health gate.
  try {
    const db = await openCacheStore(sessionId);
    if (!db || !isCacheStoreWriteLeaseCurrent(lease)) return;
    const updatedAt = Date.now();
    const records: CachedThreadSummaryRecord[] = [];
    entries.forEach((info, threadRootId) => {
      if (!info.summaryText) return;
      records.push({
        cacheKey: buildSummaryCacheKey(roomId, threadRootId),
        roomId,
        threadRootId,
        ...toSummaryFields({ ...info, summaryText: info.summaryText }),
        updatedAt,
      });
    });
    if (!records.length) return;

    const candidates = collectRevisionIds(records);
    const stores = [THREAD_SUMMARIES_STORE];
    if (records.some(({ replacingEventId }) => replacingEventId))
      stores.push(EMBEDDED_EVENTS_STORE);
    if (candidates.size) stores.push(META_STORE);

    await new Promise<void>((resolve, reject) => {
      const transaction = db.transaction(stores, 'readwrite');
      const store = transaction.objectStore(THREAD_SUMMARIES_STORE);
      const write = (removed = NO_REDACTIONS) => {
        if (!isCacheStoreWriteLeaseCurrent(lease)) return;
        for (const record of records) {
          if (isRedactedRecord(record, removed)) continue;
          store.put(record);
          if (record.replacingEventId) {
            transaction
              .objectStore(EMBEDDED_EVENTS_STORE)
              .put(
                1,
                buildEmbeddedEventKey(
                  roomId,
                  record.replacingEventId,
                  EMBED_OWNER_SUMMARY,
                  record.cacheKey
                )
              );
          }
        }
      };

      // In both paths, wait for a request before checking the lease, so a queued clear can win.
      if (candidates.size) {
        loadBatchRedactions(
          transaction.objectStore(META_STORE),
          roomId,
          candidates,
          NO_REDACTIONS,
          (removed) => write(removed)
        );
      } else {
        const start = store.getKey(records[0]!.cacheKey);
        start.onsuccess = () => write();
      }

      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error);
      transaction.onabort = () => reject(transaction.error);
    });
  } catch (error) {
    if (isCacheStoreWriteLeaseCurrent(lease))
      reportCacheWriteError('threadSummaryCache.save', error);
  }
};

export const loadCachedThreadSummaries = async (
  sessionId: string,
  roomId: string
): Promise<Map<string, ThreadSummaryInfo>> => {
  const result = new Map<string, ThreadSummaryInfo>();
  const db = await openCacheStore(sessionId);
  if (!db) return result;

  const transaction = db.transaction([THREAD_SUMMARIES_STORE, META_STORE], 'readonly');
  const request = transaction
    .objectStore(THREAD_SUMMARIES_STORE)
    .index(THREAD_SUMMARIES_BY_ROOM_INDEX)
    .getAll(roomId);
  request.onsuccess = () => {
    const records = request.result as CachedThreadSummaryRecord[];
    const candidates = collectRevisionIds(records);
    const read = (removed: ReadonlySet<string>) => {
      for (const record of records) {
        if (!isRedactedRecord(record, removed))
          result.set(record.threadRootId, toSummaryFields(record));
      }
    };
    // A pre-fix writer may have restored a title after its durable redaction marker was written.
    if (candidates.size) {
      loadBatchRedactions(
        transaction.objectStore(META_STORE),
        roomId,
        candidates,
        NO_REDACTIONS,
        read
      );
    } else read(NO_REDACTIONS);
  };
  await transactionComplete(transaction);
  return result;
};
