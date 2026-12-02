import type { ThreadSummaryInfo } from '../../../matrix/protocol/threadSummary';
import { isCacheWritable, reportCacheWriteError } from '../cacheHealth';
import {
  openCacheStore,
  captureCacheStoreWriteLease,
  isCacheStoreWriteLeaseCurrent,
} from './cacheStoreDb';
import {
  META_STORE,
  THREAD_SUMMARIES_BY_ROOM_INDEX,
  THREAD_SUMMARIES_STORE,
  buildRedactedRelationMetaKey,
  buildSummaryCacheKey,
  type CachedThreadSummaryRecord,
} from './cacheStoreSchema';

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
        summaryText: info.summaryText,
        generatedTs: info.generatedTs,
        ...(info.eventTs !== undefined ? { eventTs: info.eventTs } : {}),
        ...(info.eventId ? { eventId: info.eventId } : {}),
        ...(info.replacingEventId ? { replacingEventId: info.replacingEventId } : {}),
        messageCount: info.messageCount,
        ...(info.isManual ? { isManual: true } : {}),
        updatedAt,
      });
    });
    if (!records.length) return;

    await new Promise<void>((resolve, reject) => {
      const transaction = db.transaction(THREAD_SUMMARIES_STORE, 'readwrite');
      const store = transaction.objectStore(THREAD_SUMMARIES_STORE);
      records.forEach((record) => store.put(record));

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
  const meta = transaction.objectStore(META_STORE);
  const request = transaction
    .objectStore(THREAD_SUMMARIES_STORE)
    .index(THREAD_SUMMARIES_BY_ROOM_INDEX)
    .getAll(roomId);
  // Notice IDs are scrubbed by index. Look up edit tombstones in the same snapshot as the rows,
  // without a new index or a room-wide scan when a redaction arrives.
  const rows: Array<{ record: CachedThreadSummaryRecord; redacted?: IDBRequest<unknown> }> = [];
  request.onsuccess = () => {
    (request.result as CachedThreadSummaryRecord[]).forEach((record) => {
      const redacted = record.replacingEventId
        ? meta.get(buildRedactedRelationMetaKey(roomId, record.replacingEventId))
        : undefined;
      rows.push({ record, redacted });
    });
  };
  await new Promise<void>((resolve, reject) => {
    request.onerror = () => reject(request.error);
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error);
    transaction.onabort = () => reject(transaction.error);
  });
  rows.forEach(({ record, redacted }) => {
    if (redacted?.result) return;
    result.set(record.threadRootId, {
      summaryText: record.summaryText,
      generatedTs: record.generatedTs,
      ...(record.eventTs !== undefined ? { eventTs: record.eventTs } : {}),
      ...(record.eventId ? { eventId: record.eventId } : {}),
      ...(record.replacingEventId ? { replacingEventId: record.replacingEventId } : {}),
      messageCount: record.messageCount,
      ...(record.isManual ? { isManual: true } : {}),
    });
  });
  return result;
};
