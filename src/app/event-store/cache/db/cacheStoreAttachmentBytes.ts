import { getAttachmentRevision } from './cacheEvictionProof';
import { scanIndexKeyPages } from './cacheStorePages';
import { openCacheStore } from './cacheStoreDb';
import {
  ATTACHMENTS_BY_ACCESS_BYTES_INDEX,
  ATTACHMENTS_STORE,
  ATTACHMENT_BYTES_SUMMARY_KEY,
  ROOM_LEDGER_STORE,
  type CachedAttachmentBytesSummaryRecord,
  type CachedRoomLedgerRecord,
} from './cacheStoreSchema';

type TxnSummaryState = {
  byteDelta: number;
  countDelta: number;
  deletedKeys: Set<string>;
  // undefined = summary read in flight; null = absent or invalidated on quota failure.
  base: CachedAttachmentBytesSummaryRecord | null | undefined;
};

const summaryStateByTransaction = new WeakMap<IDBTransaction, TxnSummaryState>();

const isQuotaExceededError = (error: unknown): boolean =>
  typeof error === 'object' &&
  error !== null &&
  (error as { name?: unknown }).name === 'QuotaExceededError';

const isValidSummary = (value: unknown): value is CachedAttachmentBytesSummaryRecord => {
  if (typeof value !== 'object' || value === null) return false;
  const r = value as Partial<CachedAttachmentBytesSummaryRecord>;
  return (
    r.mxcUri === ATTACHMENT_BYTES_SUMMARY_KEY &&
    typeof r.totalBytes === 'number' &&
    Number.isFinite(r.totalBytes) &&
    r.totalBytes >= 0 &&
    typeof r.count === 'number' &&
    Number.isInteger(r.count) &&
    r.count >= 0
  );
};

const resolveSummaryBytes = (summary: unknown, indexCount: number): number | undefined => {
  if (indexCount === 0) return 0;
  return isValidSummary(summary) && summary.count === indexCount ? summary.totalBytes : undefined;
};

const tryDeleteSummary = (blobs: IDBObjectStore): void => {
  try {
    const req = blobs.delete(ATTACHMENT_BYTES_SUMMARY_KEY);
    req.onerror = (event) => {
      event.preventDefault();
      event.stopPropagation();
    };
  } catch {
    /* Best-effort invalidation when storage is full or the transaction already aborted. */
  }
};

/**
 * Persists the derived summary record without letting a QuotaExceededError abort the
 * enclosing write or deletion transaction; on quota failure it drops any stale summary.
 */
const putSummaryQuotaSafe = (
  blobs: IDBObjectStore,
  totalBytes: number,
  count: number,
  onQuotaError?: () => void
): CachedAttachmentBytesSummaryRecord | null => {
  const safeCount = Math.max(0, Math.trunc(count));
  const record: CachedAttachmentBytesSummaryRecord = {
    mxcUri: ATTACHMENT_BYTES_SUMMARY_KEY,
    totalBytes: safeCount === 0 ? 0 : Math.max(0, totalBytes),
    count: safeCount,
  };
  const handleQuota = () => {
    onQuotaError?.();
    tryDeleteSummary(blobs);
  };
  try {
    const request = blobs.put(record);
    request.onerror = (event) => {
      if (!isQuotaExceededError(request.error)) return;
      event.preventDefault();
      event.stopPropagation();
      handleQuota();
    };
    return record;
  } catch (error) {
    if (!isQuotaExceededError(error)) throw error;
    handleQuota();
    return null;
  }
};

/**
 * Coalesces attachment byte/count deltas inside the caller's readwrite transaction on
 * `attachments`. Leaves a missing summary absent so the first admission seeds it lazily;
 * `deletedKey` prevents double-subtracting concurrent prunes of one shared key.
 */
export const adjustAttachmentBytesSummary = (
  blobs: IDBObjectStore,
  byteDelta: number,
  countDelta: number,
  deletedKey?: string
): void => {
  if (byteDelta === 0 && countDelta === 0) return;
  const existing = summaryStateByTransaction.get(blobs.transaction);
  if (deletedKey !== undefined && existing?.deletedKeys.has(deletedKey)) return;
  if (existing) {
    if (deletedKey !== undefined) existing.deletedKeys.add(deletedKey);
    existing.byteDelta += byteDelta;
    existing.countDelta += countDelta;
    if (existing.base) {
      putSummaryQuotaSafe(
        blobs,
        existing.base.totalBytes + existing.byteDelta,
        existing.base.count + existing.countDelta,
        () => {
          existing.base = null;
        }
      );
    }
    return;
  }
  const state: TxnSummaryState = {
    byteDelta,
    countDelta,
    deletedKeys: deletedKey !== undefined ? new Set([deletedKey]) : new Set(),
    base: undefined,
  };
  summaryStateByTransaction.set(blobs.transaction, state);
  const summaryRequest = blobs.get(ATTACHMENT_BYTES_SUMMARY_KEY);
  summaryRequest.onsuccess = () => {
    const summary: unknown = summaryRequest.result;
    if (!isValidSummary(summary)) {
      state.base = null;
      return;
    }
    state.base = summary;
    putSummaryQuotaSafe(
      blobs,
      summary.totalBytes + state.byteDelta,
      summary.count + state.countDelta,
      () => {
        state.base = null;
      }
    );
  };
};

const sumLedgerBytes = (rows: readonly CachedRoomLedgerRecord[]): number =>
  rows.reduce((sum, row) => sum + row.approxBytes, 0);

export type AttachmentTotals = { totalBytes: number; count: number };

/** A paged scan is advisory: never persist it over a concurrent attachment write. */
export const repairAttachmentBytesSummary = async (
  db: IDBDatabase,
  { totalBytes, count }: AttachmentTotals,
  revision: number | undefined
): Promise<void> => {
  if (revision === undefined || getAttachmentRevision(db) !== revision) return;
  try {
    await new Promise<void>((resolve, reject) => {
      const txn = db.transaction(ATTACHMENTS_STORE, 'readwrite');
      const blobs = txn.objectStore(ATTACHMENTS_STORE);
      const summary = blobs.get(ATTACHMENT_BYTES_SUMMARY_KEY);
      const actualCount = blobs.index(ATTACHMENTS_BY_ACCESS_BYTES_INDEX).count();
      actualCount.onsuccess = () => {
        if (
          actualCount.result === count &&
          getAttachmentRevision(db) === revision &&
          (!isValidSummary(summary.result) ||
            summary.result.totalBytes !== totalBytes ||
            summary.result.count !== count)
        )
          putSummaryQuotaSafe(blobs, totalBytes, count);
      };
      txn.oncomplete = () => resolve();
      txn.onabort = () => reject(txn.error);
    });
  } catch (error) {
    // The caller can still use the scanned total if a full disk prevents persisting it.
    if (!isQuotaExceededError(error)) throw error;
  }
};

const seedAttachmentBytesSummary = async (db: IDBDatabase): Promise<number> => {
  const revision = getAttachmentRevision(db);
  const totals: AttachmentTotals = { totalBytes: 0, count: 0 };
  await scanIndexKeyPages(
    db,
    [ATTACHMENTS_STORE],
    ATTACHMENTS_BY_ACCESS_BYTES_INDEX,
    (_txn, page) => {
      totals.count += page.length;
      for (const { key } of page) totals.totalBytes += (key as [number, number])[1];
    }
  );
  await repairAttachmentBytesSummary(db, totals, revision);
  return totals.totalBytes;
};

export type CachedByteBreakdown = {
  textBytes: number;
  mediaBytes: number;
  cachedRoomIds: Set<string>;
};

/**
 * Reads cached text and attachment bytes without scanning `attachments` when the
 * persisted summary matches the index count. Unseeded databases scan keys in short readonly
 * transactions on `attachments` only. Summary persistence is best effort under quota pressure.
 */
const readCachedBytes = async (db: IDBDatabase) => {
  const { ledgerRows, attachmentBytes } = await new Promise<{
    ledgerRows: CachedRoomLedgerRecord[];
    attachmentBytes: number | undefined;
  }>((resolve, reject) => {
    const transaction = db.transaction([ATTACHMENTS_STORE, ROOM_LEDGER_STORE], 'readonly');
    const ledgerRequest = transaction.objectStore(ROOM_LEDGER_STORE).getAll();
    const blobs = transaction.objectStore(ATTACHMENTS_STORE);
    const summaryRequest = blobs.get(ATTACHMENT_BYTES_SUMMARY_KEY);
    const countRequest = blobs.index(ATTACHMENTS_BY_ACCESS_BYTES_INDEX).count();
    transaction.oncomplete = () =>
      resolve({
        ledgerRows: ledgerRequest.result as CachedRoomLedgerRecord[],
        attachmentBytes: resolveSummaryBytes(summaryRequest.result as unknown, countRequest.result),
      });
    transaction.onerror = () => reject(transaction.error);
    transaction.onabort = () => reject(transaction.error);
  });
  const mediaBytes = attachmentBytes ?? (await seedAttachmentBytesSummary(db));
  return { ledgerRows, textBytes: sumLedgerBytes(ledgerRows), mediaBytes };
};

export const readCachedByteBreakdown = async (db: IDBDatabase): Promise<CachedByteBreakdown> => {
  const { ledgerRows, textBytes, mediaBytes } = await readCachedBytes(db);
  const cachedRoomIds = new Set<string>();
  for (const row of ledgerRows) if (row.eventCount > 0) cachedRoomIds.add(row.roomId);
  return { textBytes, mediaBytes, cachedRoomIds };
};

export const readTotalCachedBytes = async (db: IDBDatabase): Promise<number> => {
  const { textBytes, mediaBytes } = await readCachedBytes(db);
  return textBytes + mediaBytes;
};

export const readSessionCachedByteBreakdown = async (
  sessionId: string
): Promise<CachedByteBreakdown | null> => {
  const db = await openCacheStore(sessionId);
  return db ? readCachedByteBreakdown(db) : null;
};

export const readSessionTotalCachedBytes = async (sessionId: string): Promise<number> => {
  const db = await openCacheStore(sessionId);
  return db ? readTotalCachedBytes(db) : 0;
};
