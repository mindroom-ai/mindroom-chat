import { randomUuid } from '../../../lib/randomUuid';
import { getAttachmentRevision } from './cacheEvictionProof';
import { requestResult, scanIndexKeyPages, transactionComplete } from './cacheStorePages';
import {
  ATTACHMENTS_BY_ACCESS_BYTES_INDEX,
  ATTACHMENTS_STORE,
  ATTACHMENT_BYTES_STAMP_KEY,
  ATTACHMENT_BYTES_SUMMARY_KEY,
  ROOM_LEDGER_STORE,
  type CachedAttachmentBytesSummaryRecord,
  type CachedRoomLedgerRecord,
} from './cacheStoreSchema';

type TxnSummaryState = {
  stamp: string;
  byteDelta: number;
  countDelta: number;
  deletedKeys: Set<string>;
  base?: CachedAttachmentBytesSummaryRecord;
};

const summaryStateByTransaction = new WeakMap<IDBTransaction, TxnSummaryState>();

const isQuotaExceededError = (error: unknown): boolean =>
  typeof error === 'object' &&
  error !== null &&
  (error as { name?: unknown }).name === 'QuotaExceededError';

export const isCurrentAttachmentBytesSummary = (
  value: unknown,
  stamp: string | undefined
): value is CachedAttachmentBytesSummaryRecord => {
  if (stamp === undefined || typeof value !== 'object' || value === null) return false;
  const r = value as Partial<CachedAttachmentBytesSummaryRecord>;
  return (
    r.mxcUri === ATTACHMENT_BYTES_SUMMARY_KEY &&
    r.stamp === stamp &&
    typeof r.totalBytes === 'number' &&
    Number.isSafeInteger(r.totalBytes) &&
    r.totalBytes >= 0 &&
    typeof r.count === 'number' &&
    Number.isSafeInteger(r.count) &&
    r.count >= 0 &&
    (r.count !== 0 || r.totalBytes === 0)
  );
};

const tryDelete = (blobs: IDBObjectStore, key: string): void => {
  try {
    const req = blobs.delete(key);
    req.onerror = (event) => {
      event.preventDefault();
      event.stopPropagation();
    };
  } catch {
    /* Best-effort invalidation when storage is full or the transaction already aborted. */
  }
};

/** Drop stale accounting metadata if persisting it would abort the enclosing write. */
const putQuotaSafe = <T extends { mxcUri: string }>(
  blobs: IDBObjectStore,
  record: T,
  onQuotaError?: () => void
): void => {
  const handleQuota = () => {
    onQuotaError?.();
    tryDelete(blobs, record.mxcUri);
  };
  try {
    const request = blobs.put(record);
    request.onerror = (event) => {
      if (!isQuotaExceededError(request.error)) return;
      event.preventDefault();
      event.stopPropagation();
      handleQuota();
    };
  } catch (error) {
    if (!isQuotaExceededError(error)) throw error;
    handleQuota();
  }
};

export const writeAttachmentBytesStamp = (blobs: IDBObjectStore, stamp = randomUuid()): void => {
  putQuotaSafe(blobs, { mxcUri: ATTACHMENT_BYTES_STAMP_KEY, stamp });
};

const getStamp = (value: unknown): string | undefined => {
  const stamp = (value as { stamp?: unknown } | undefined)?.stamp;
  return typeof stamp === 'string' && stamp.length > 0 ? stamp : undefined;
};

export const readAttachmentBytesStamp = (blobs: IDBObjectStore): Promise<string | undefined> =>
  requestResult<unknown>(blobs.get(ATTACHMENT_BYTES_STAMP_KEY)).then(getStamp);

const putSummaryQuotaSafe = (
  blobs: IDBObjectStore,
  totalBytes: number,
  count: number,
  stamp: string,
  onInvalidated?: () => void
): void => {
  const record: CachedAttachmentBytesSummaryRecord = {
    mxcUri: ATTACHMENT_BYTES_SUMMARY_KEY,
    totalBytes,
    count,
    stamp,
  };
  if (isCurrentAttachmentBytesSummary(record, stamp)) putQuotaSafe(blobs, record, onInvalidated);
  else {
    onInvalidated?.();
    tryDelete(blobs, ATTACHMENT_BYTES_SUMMARY_KEY);
  }
};

const writeAdjustedSummary = (blobs: IDBObjectStore, state: TxnSummaryState): void => {
  if (!state.base) return;
  putSummaryQuotaSafe(
    blobs,
    state.base.totalBytes + state.byteDelta,
    state.base.count + state.countDelta,
    state.stamp,
    () => {
      delete state.base;
    }
  );
};

/**
 * Coalesces attachment byte/count deltas inside the caller's readwrite transaction on
 * `attachments`, rotating the witness even if a body only moves in the index.
 * Leaves an unverified summary for the next admission to seed lazily;
 * `deletedKey` prevents double-subtracting concurrent prunes of one shared key.
 */
export const adjustAttachmentBytesSummary = (
  blobs: IDBObjectStore,
  byteDelta: number,
  countDelta: number,
  deletedKey?: string
): void => {
  const existing = summaryStateByTransaction.get(blobs.transaction);
  if (existing) {
    if (deletedKey !== undefined && existing.deletedKeys.has(deletedKey)) return;
    if (deletedKey !== undefined) existing.deletedKeys.add(deletedKey);
    existing.byteDelta += byteDelta;
    existing.countDelta += countDelta;
    writeAdjustedSummary(blobs, existing);
    return;
  }
  const state: TxnSummaryState = {
    stamp: randomUuid(),
    byteDelta,
    countDelta,
    deletedKeys: deletedKey !== undefined ? new Set([deletedKey]) : new Set(),
  };
  summaryStateByTransaction.set(blobs.transaction, state);
  const summaryRequest = blobs.get(ATTACHMENT_BYTES_SUMMARY_KEY);
  const oldStamp = blobs.get(ATTACHMENT_BYTES_STAMP_KEY);
  // Read the previous stamp before rotating it, even when no summary can be adjusted.
  writeAttachmentBytesStamp(blobs, state.stamp);
  oldStamp.onsuccess = () => {
    const summary: unknown = summaryRequest.result;
    if (!isCurrentAttachmentBytesSummary(summary, getStamp(oldStamp.result))) return;
    state.base = summary;
    writeAdjustedSummary(blobs, state);
  };
};

export const readTotalBytesInTxn = async (ledgerStore: IDBObjectStore, blobs: IDBObjectStore) => {
  const [ledgerRows, summary, stamp] = await Promise.all([
    requestResult<CachedRoomLedgerRecord[]>(ledgerStore.getAll()),
    requestResult<unknown>(blobs.get(ATTACHMENT_BYTES_SUMMARY_KEY)),
    readAttachmentBytesStamp(blobs),
  ]);
  let attachmentBytes: number | undefined;
  if (isCurrentAttachmentBytesSummary(summary, stamp)) attachmentBytes = summary.totalBytes;
  else {
    // All access/size index keys are arrays, so one key at or above [] proves nonemptiness.
    const firstKey = await requestResult(
      blobs.index(ATTACHMENTS_BY_ACCESS_BYTES_INDEX).getKey(IDBKeyRange.lowerBound([]))
    );
    if (firstKey === undefined) attachmentBytes = 0;
  }
  return {
    ledgerRows,
    ledgerBytes: ledgerRows.reduce((sum, row) => sum + row.approxBytes, 0),
    attachmentBytes,
  };
};

type AttachmentTotals = { totalBytes: number; count: number };

/** A paged scan is advisory: never persist it over a concurrent attachment write. */
export const repairAttachmentBytesSummary = async (
  db: IDBDatabase,
  { totalBytes, count }: AttachmentTotals,
  revision: number | undefined,
  scannedStamp: string | undefined
): Promise<void> => {
  if (revision === undefined || getAttachmentRevision(db) !== revision) return;
  try {
    const txn = db.transaction(ATTACHMENTS_STORE, 'readwrite');
    const blobs = txn.objectStore(ATTACHMENTS_STORE);
    const summary = blobs.get(ATTACHMENT_BYTES_SUMMARY_KEY);
    const stamp = blobs.get(ATTACHMENT_BYTES_STAMP_KEY);
    const actualCount = blobs.index(ATTACHMENTS_BY_ACCESS_BYTES_INDEX).count();
    actualCount.onsuccess = () => {
      if (getAttachmentRevision(db) !== revision || actualCount.result !== count) return;
      const currentStamp = getStamp(stamp.result);
      if (currentStamp !== scannedStamp) return;
      if (scannedStamp === undefined) {
        // A quota failure may have dropped the stamp. Re-establish it, but don't trust
        // a scan with no witness: another tab could have written while it was absent.
        writeAttachmentBytesStamp(blobs);
      } else if (
        !isCurrentAttachmentBytesSummary(summary.result, scannedStamp) ||
        summary.result.totalBytes !== totalBytes ||
        summary.result.count !== count
      ) {
        putSummaryQuotaSafe(blobs, totalBytes, count, scannedStamp);
      }
    };
    await transactionComplete(txn);
  } catch (error) {
    // The caller can still use the scanned total if a full disk prevents persisting it.
    if (!isQuotaExceededError(error)) throw error;
  }
};

const seedAttachmentBytesSummary = async (db: IDBDatabase): Promise<number> => {
  const revision = getAttachmentRevision(db);
  const totals: AttachmentTotals = { totalBytes: 0, count: 0 };
  let stamp: string | undefined;
  await scanIndexKeyPages(
    db,
    [ATTACHMENTS_STORE],
    ATTACHMENTS_BY_ACCESS_BYTES_INDEX,
    async (txn, page) => {
      if (!totals.count) stamp = await readAttachmentBytesStamp(txn.objectStore(ATTACHMENTS_STORE));
      totals.count += page.length;
      for (const { key } of page) totals.totalBytes += (key as [number, number])[1];
    }
  );
  await repairAttachmentBytesSummary(db, totals, revision, stamp);
  return totals.totalBytes;
};

export type CachedByteBreakdown = {
  textBytes: number;
  mediaBytes: number;
  cachedRoomIds: Set<string>;
};

/**
 * Reads cached text and attachment bytes without scanning `attachments` when the
 * persisted summary matches the mutation stamp. Unseeded databases scan keys in short readonly
 * transactions on `attachments` only. Summary persistence is best effort under quota pressure.
 */
const readCachedBytes = async (db: IDBDatabase) => {
  const txn = db.transaction([ATTACHMENTS_STORE, ROOM_LEDGER_STORE], 'readonly');
  const [, { ledgerRows, ledgerBytes, attachmentBytes }] = await Promise.all([
    transactionComplete(txn),
    readTotalBytesInTxn(txn.objectStore(ROOM_LEDGER_STORE), txn.objectStore(ATTACHMENTS_STORE)),
  ]);
  const mediaBytes = attachmentBytes ?? (await seedAttachmentBytesSummary(db));
  return { ledgerRows, textBytes: ledgerBytes, mediaBytes };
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
