import {
  getAttachmentRevision,
  isRoomInUse,
  noteEvictionAttachmentMutation,
} from './cacheEvictionProof';
import { ALL_THREADS_CHECKPOINT_SCOPE } from './cacheStoreAllThreads';
import {
  adjustAttachmentBytesSummary,
  readAttachmentBytesStamp,
  readTotalBytesInTxn,
  repairAttachmentBytesSummary,
} from './cacheStoreAttachmentBytes';
import {
  readStoreRows,
  requestResult,
  scanIndexKeyPages,
  transactionComplete,
  yieldMacrotask,
} from './cacheStorePages';
import { attachmentOwnerUri, isScaledPictureKey } from './cacheStoreScaledPictures';
import {
  ATTACHMENT_BYTES_SUMMARY_KEY,
  ATTACHMENTS_BY_ACCESS_BYTES_INDEX,
  ATTACHMENTS_STORE,
  ATTACHMENT_REFERENCES_BY_ATTACHMENT_INDEX,
  ATTACHMENT_REFERENCES_BY_ROOM_INDEX,
  ATTACHMENT_REFERENCES_STORE,
  EVICTION_RECENT_OPEN_WINDOW_MS,
  META_BY_ROOM_OPENED_INDEX,
  META_STORE,
  ROOM_LEDGER_STORE,
  buildMetaKey,
  type CachedAttachmentBytesSummaryRecord,
  type CachedAttachmentRecord,
  type CachedAttachmentReferenceRecord,
  type CachedRoomLedgerRecord,
} from './cacheStoreSchema';

const MEDIA_STORES = [ATTACHMENTS_STORE, ATTACHMENT_REFERENCES_STORE];
const EVICTION_BATCH_SIZE = 16;
type Candidate = Pick<CachedAttachmentRecord, 'mxcUri' | 'lastAccessedAt' | 'byteLength'>;
const recencyExpiry = (openedAt: number): number => openedAt + EVICTION_RECENT_OPEN_WINDOW_MS;

/** Re-read durable protection inside the transaction that can delete the data. */
export const readRoomProtection = async (txn: IDBTransaction, roomId: string): Promise<boolean> => {
  // One key is enough, even if the room has thousands of thread snapshots.
  const recent = IDBKeyRange.bound(
    [roomId, Date.now() - EVICTION_RECENT_OPEN_WINDOW_MS],
    [roomId, Infinity],
    true
  );
  const [ledger, openedScope] = await Promise.all([
    requestResult<CachedRoomLedgerRecord | undefined>(
      txn.objectStore(ROOM_LEDGER_STORE).get(roomId)
    ),
    requestResult(txn.objectStore(META_STORE).index(META_BY_ROOM_OPENED_INDEX).getKey(recent)),
  ]);
  return ledger?.pinned === true || openedScope !== undefined;
};

/** Plan against bounded readonly snapshots. Every candidate is advisory until rechecked. */
export const planEviction = async (
  sessionId: string,
  db: IDBDatabase,
  volatileOnlyRoomIds: Set<string>,
  passCurrent: () => boolean
) => {
  const revision = getAttachmentRevision(db);
  const ledger = await readStoreRows<CachedRoomLedgerRecord>(
    db,
    ROOM_LEDGER_STORE,
    (row) => row.roomId,
    passCurrent
  );
  const lastOpened = new Map<string, number>();
  const checkpointRooms = new Set<string>();
  await scanIndexKeyPages(
    db,
    [META_STORE],
    META_BY_ROOM_OPENED_INDEX,
    (_txn, page) => {
      for (const { key, primaryKey } of page) {
        const [roomId, lastOpenedTs] = key as [string, number];
        if (lastOpenedTs === 0 && primaryKey === buildMetaKey(roomId, ALL_THREADS_CHECKPOINT_SCOPE))
          checkpointRooms.add(roomId);
        if (lastOpenedTs > (lastOpened.get(roomId) ?? 0)) lastOpened.set(roomId, lastOpenedTs);
      }
    },
    true,
    passCurrent
  );
  const now = Date.now();
  const durable = new Set(ledger.filter(({ pinned }) => pinned).map(({ roomId }) => roomId));
  let earliestExpiry = Infinity;
  for (const [roomId, ts] of lastOpened) {
    if (durable.has(roomId) || recencyExpiry(ts) <= now) continue;
    durable.add(roomId);
    earliestExpiry = Math.min(earliestExpiry, recencyExpiry(ts));
  }

  let totalProtectedBytes = 0;
  const protect = (roomIds: readonly string[], bytes: number): boolean => {
    if (!roomIds.some((id) => durable.has(id))) {
      const active = roomIds.filter((id) => isRoomInUse(sessionId, id));
      if (!active.length) return false;
      active.forEach((id) => volatileOnlyRoomIds.add(id));
    }
    totalProtectedBytes += bytes;
    return true;
  };
  let textBytes = 0;
  for (const { roomId, approxBytes } of ledger) {
    textBytes += approxBytes;
    if (approxBytes > 0) protect([roomId], approxBytes);
  }

  const candidates: Candidate[] = [];
  const totals = { totalBytes: 0, count: 0 };
  let persisted: CachedAttachmentBytesSummaryRecord | undefined;
  let stamp: string | undefined;
  await scanIndexKeyPages(
    db,
    MEDIA_STORES,
    ATTACHMENTS_BY_ACCESS_BYTES_INDEX,
    async (txn, page) => {
      const blobs = txn.objectStore(ATTACHMENTS_STORE);
      const refs = txn
        .objectStore(ATTACHMENT_REFERENCES_STORE)
        .index(ATTACHMENT_REFERENCES_BY_ATTACHMENT_INDEX);
      const firstPage = totals.count === 0;
      const summary = firstPage
        ? requestResult<CachedAttachmentBytesSummaryRecord | undefined>(
            blobs.get(ATTACHMENT_BYTES_SUMMARY_KEY)
          )
        : persisted;
      const owners = new Map(
        [...new Set(page.map(({ primaryKey }) => attachmentOwnerUri(primaryKey as string)))].map(
          (uri) => [uri, requestResult<CachedAttachmentReferenceRecord[]>(refs.getAll(uri))]
        )
      );
      const stampRead = firstPage ? readAttachmentBytesStamp(blobs) : stamp;
      const [scannedSummary, scannedStamp, planned] = await Promise.all([
        summary,
        stampRead,
        Promise.all(
          page.map(async ({ key, primaryKey }) => {
            const mxcUri = primaryKey as string;
            const [lastAccessedAt, byteLength] = key as [number, number];
            totals.totalBytes += byteLength;
            totals.count += 1;
            const rows = await owners.get(attachmentOwnerUri(mxcUri))!;
            if (
              protect(
                rows.map(({ roomId }) => roomId),
                byteLength
              ) ||
              rows.some(({ essential }) => essential)
            )
              return undefined;
            // Unowned essential bodies have no reference that could screen them out.
            if (
              !rows.length &&
              (await requestResult<CachedAttachmentRecord | undefined>(blobs.get(mxcUri)))
                ?.essential
            )
              return undefined;
            return { mxcUri, lastAccessedAt, byteLength };
          })
        ),
      ]);
      persisted = scannedSummary;
      stamp = scannedStamp;
      for (const candidate of planned) if (candidate) candidates.push(candidate);
    },
    false,
    passCurrent
  );
  if (
    passCurrent() &&
    (persisted || totals.count) &&
    (stamp === undefined ||
      persisted?.totalBytes !== totals.totalBytes ||
      persisted.count !== totals.count)
  )
    await repairAttachmentBytesSummary(db, totals, revision, stamp);
  return {
    candidates,
    bytes: textBytes + totals.totalBytes,
    attachmentBytes: totals.totalBytes,
    ledger,
    lastOpened,
    checkpointRooms,
    durable,
    earliestExpiry,
    totalProtectedBytes,
  };
};

type Plan = Awaited<ReturnType<typeof planEviction>>;

export const readRoomEvictionOrder = async (
  sessionId: string,
  db: IDBDatabase,
  plan: Plan,
  passCurrent: () => boolean
): Promise<string[]> => {
  const activity = new Map(plan.ledger.map((row) => [row.roomId, row.lastActivityTs]));
  // A room whose last event was deleted can still own attachments or a checkpoint.
  for (const roomId of plan.checkpointRooms) if (!activity.has(roomId)) activity.set(roomId, 0);
  await scanIndexKeyPages(
    db,
    [ATTACHMENT_REFERENCES_STORE],
    ATTACHMENT_REFERENCES_BY_ROOM_INDEX,
    (_txn, page) => {
      for (const { key } of page) if (!activity.has(key as string)) activity.set(key as string, 0);
    },
    true,
    passCurrent
  );
  return [...activity.keys()]
    .filter((id) => !plan.durable.has(id) && !isRoomInUse(sessionId, id))
    .sort(
      (a, b) =>
        (plan.lastOpened.get(a) ?? 0) - (plan.lastOpened.get(b) ?? 0) ||
        (activity.get(a) ?? 0) - (activity.get(b) ?? 0)
    );
};

/** Short commits recheck current blobs and owners, including the owners of scaled copies. */
export const reclaimOptionalMedia = async (
  sessionId: string,
  db: IDBDatabase,
  plan: Plan,
  budget: number,
  target: number,
  passCurrent: () => boolean
) => {
  let bytesAfter = plan.bytes;
  let totalFreed = 0;
  const evictedMxcUris: string[] = [];
  let replan = false;
  for (
    let offset = 0;
    offset < plan.candidates.length && bytesAfter > target;
    offset += EVICTION_BATCH_SIZE
  ) {
    if (!passCurrent()) break;
    const evictedBefore = evictedMxcUris.length;
    const txn = db.transaction([...MEDIA_STORES, ROOM_LEDGER_STORE, META_STORE], 'readwrite');
    const done = transactionComplete(txn);
    const blobs = txn.objectStore(ATTACHMENTS_STORE);
    const refs = txn.objectStore(ATTACHMENT_REFERENCES_STORE);
    const byAttachment = refs.index(ATTACHMENT_REFERENCES_BY_ATTACHMENT_INDEX);
    const protectedRooms = new Map<string, Promise<boolean>>();
    const durableProtection = (roomId: string) => {
      let protection = protectedRooms.get(roomId);
      if (!protection) {
        protection = readRoomProtection(txn, roomId);
        protectedRooms.set(roomId, protection);
      }
      return protection;
    };
    const write = async () => {
      // Read live totals under the write lock. If quota prevented summary persistence,
      // keep using the scanned attachment total, but still use the live ledger.
      const { ledgerBytes, attachmentBytes } = await readTotalBytesInTxn(
        txn.objectStore(ROOM_LEDGER_STORE),
        blobs
      );
      bytesAfter =
        ledgerBytes + (attachmentBytes ?? Math.max(0, plan.attachmentBytes - totalFreed));
      if ((evictedMxcUris.length === 0 && bytesAfter <= budget) || bytesAfter <= target) return;
      let freed = 0;
      for (const { mxcUri, lastAccessedAt, byteLength } of plan.candidates.slice(
        offset,
        offset + EVICTION_BATCH_SIZE
      )) {
        if (bytesAfter - freed <= target || !passCurrent()) break;
        // eslint-disable-next-line no-await-in-loop
        const [cached, owners] = await Promise.all([
          requestResult<CachedAttachmentRecord | undefined>(blobs.get(mxcUri)),
          requestResult<CachedAttachmentReferenceRecord[]>(
            byAttachment.getAll(attachmentOwnerUri(mxcUri))
          ),
        ]);
        if (!cached || cached.essential || owners.some((row) => row.essential)) continue;
        // A candidate identifies a key and its eviction order, not a specific body revision.
        if (cached.lastAccessedAt !== lastAccessedAt || cached.byteLength !== byteLength) {
          replan = true;
          continue;
        }
        const roomIds = [...new Set(owners.map((row) => row.roomId))];
        // eslint-disable-next-line no-await-in-loop
        const durable = (await Promise.all(roomIds.map(durableProtection))).some(Boolean);
        if (durable || roomIds.some((id) => isRoomInUse(sessionId, id))) {
          replan = true;
          continue;
        }
        // The lease, connection or budget can change while requests are in flight.
        if (!passCurrent()) break;
        blobs.delete(mxcUri);
        if (!isScaledPictureKey(mxcUri))
          owners.forEach((row) => refs.put({ ...row, byteLength: 0, status: 'missing' }));
        freed += cached.byteLength;
        evictedMxcUris.push(mxcUri);
      }
      adjustAttachmentBytesSummary(blobs, -freed, -(evictedMxcUris.length - evictedBefore));
      return freed;
    };
    const guardedWrite = write().catch((error: unknown) => {
      try {
        txn.abort();
      } catch {
        /* A failed request may already have aborted it. */
      }
      throw error;
    });
    // eslint-disable-next-line no-await-in-loop
    const [, freed] = await Promise.all([done, guardedWrite]);
    if (freed === undefined) break;
    bytesAfter -= freed;
    totalFreed += freed;
    if (evictedMxcUris.length > evictedBefore) noteEvictionAttachmentMutation(db, false);
    if (offset + EVICTION_BATCH_SIZE < plan.candidates.length && bytesAfter > target) {
      // eslint-disable-next-line no-await-in-loop
      await yieldMacrotask();
    }
  }
  return { bytesAfter, evictedMxcUris, replan };
};
