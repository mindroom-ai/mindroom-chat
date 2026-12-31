import { clearKeywordRoomInTransaction, presentKeywordStores } from './cacheStoreKeywords';
import { notifyHistoryCacheChange } from '../historyCacheChanges';
import { recordDeepTraceEvent } from '../../../diagnostics/deepTrace';
import {
  captureCacheStoreWriteLease,
  isCacheStoreWriteLeaseCurrent,
  openCacheStore,
  revokeRoomCacheStoreWrites,
  revokeRoomCacheStoreWritesForEviction,
  type CacheStoreWriteLease,
} from './cacheStoreDb';
import {
  beginEvictionProof,
  getEvictionProof,
  isRoomInUse,
  noteEvictionAttachmentMutation,
  resetEvictionProofsForTests,
} from './cacheEvictionProof';
import {
  planEviction,
  readRoomEvictionOrder,
  readRoomProtection,
  reclaimOptionalMedia,
} from './cacheEvictionPlanner';
import {
  ATTACHMENTS_STORE,
  ATTACHMENT_REFERENCES_STORE,
  ATTACHMENT_REFERENCES_BY_ROOM_INDEX,
  ATTACHMENT_REFERENCES_BY_ATTACHMENT_INDEX,
  EMBEDDED_EVENTS_STORE,
  EVENTS_STORE,
  EVICTION_CHECK_MIN_INTERVAL_MS,
  EVICTION_PROTECTED_VERDICT_TTL_MS,
  EVICTION_TARGET_UTILIZATION,
  META_STORE,
  RECALL_ENCRYPTION_SCOPE,
  RECALL_VECTORS_STORE,
  ROOM_LEDGER_STORE,
  THREAD_SUMMARIES_BY_ROOM_INDEX,
  THREAD_SUMMARIES_STORE,
  getCacheStoreByteBudget,
  buildMetaKey,
  type CachedRoomLedgerRecord,
  type CachedAttachmentRecord,
  type CachedAttachmentReferenceRecord,
} from './cacheStoreSchema';
import { adjustAttachmentBytesSummary, readTotalCachedBytes } from './cacheStoreAttachmentBytes';
import { scaledPictureKey } from './cacheStoreScaledPictures';

const lastCheckAtBySession = new Map<string, number>();
const runningEvictions = new Map<
  string,
  { lease: CacheStoreWriteLease; promise: Promise<EvictionResult> }
>();
export const __resetEvictionForTests = (): void => {
  lastCheckAtBySession.clear();
  runningEvictions.clear();
  resetEvictionProofsForTests();
};

/**
 * Local storage cleanup; other active tabs may cache the room again. Resolves
 * with the text and unshared attachment bytes it removed from the budget.
 */
export const clearRoomCachedContent = async (
  sessionId: string,
  roomId: string
): Promise<number> => {
  revokeRoomCacheStoreWrites(sessionId, roomId);
  const db = await openCacheStore(sessionId);
  return db ? ((await clearRoom(db, sessionId, roomId)) ?? 0) : 0;
};

const clearRoom = (
  db: IDBDatabase,
  sessionId: string,
  roomId: string,
  current?: () => boolean
): Promise<number | undefined> =>
  new Promise((resolve, reject) => {
    const txn = db.transaction(
      [
        EVENTS_STORE,
        META_STORE,
        ROOM_LEDGER_STORE,
        THREAD_SUMMARIES_STORE,
        ATTACHMENTS_STORE,
        ATTACHMENT_REFERENCES_STORE,
        EMBEDDED_EVENTS_STORE,
        ...presentKeywordStores(db),
        ...(db.objectStoreNames.contains(RECALL_VECTORS_STORE) ? [RECALL_VECTORS_STORE] : []),
      ],
      'readwrite'
    );
    let cleared = false;
    let freedBytes = 0;
    const clear = () => {
      cleared = true;
      const eventsStore = txn.objectStore(EVENTS_STORE);
      const metaStore = txn.objectStore(META_STORE);
      const ledgerStore = txn.objectStore(ROOM_LEDGER_STORE);
      const summariesStore = txn.objectStore(THREAD_SUMMARIES_STORE);

      // Events: the primary key is `${roomId}|${scope}|${eventId}`, so one
      // key range removes every scope without reading each record; eviction
      // clears many rooms, and a cursor deserialized every event while this
      // transaction locked the stores. U+FFFF sorts above any scope or
      // event id character, and a room id cannot contain `|`.
      const roomKeyRange = IDBKeyRange.bound(`${roomId}|`, `${roomId}|￿`);
      eventsStore.delete(roomKeyRange);
      // Embedded owners and the room's listing marker all have the room ID as their first key part.
      txn.objectStore(EMBEDDED_EVENTS_STORE).delete(IDBKeyRange.bound([roomId], [roomId, []]));

      if (txn.objectStoreNames.contains(RECALL_VECTORS_STORE))
        txn.objectStore(RECALL_VECTORS_STORE).delete(IDBKeyRange.bound([roomId], [roomId, []]));
      clearKeywordRoomInTransaction(txn, roomId);
      const encrypted = metaStore.get(buildMetaKey(roomId, RECALL_ENCRYPTION_SCOPE));
      metaStore.delete(roomKeyRange);
      encrypted.onsuccess = () => {
        // A room's encryption cannot be undone by evicting its downloaded history.
        if (encrypted.result) metaStore.put(encrypted.result);
      };

      // Thread summaries: has by_room index.
      const summariesIndex = summariesStore.index(THREAD_SUMMARIES_BY_ROOM_INDEX);
      const summariesCursor = summariesIndex.openCursor(IDBKeyRange.only(roomId));
      summariesCursor.onsuccess = () => {
        const cursor = summariesCursor.result;
        if (!cursor) return;
        cursor.delete();
        cursor.continue();
      };
      summariesCursor.onerror = () => reject(summariesCursor.error);

      const references = txn.objectStore(ATTACHMENT_REFERENCES_STORE);
      const blobs = txn.objectStore(ATTACHMENTS_STORE);
      const roomReferences = references.index(ATTACHMENT_REFERENCES_BY_ROOM_INDEX).getAll(roomId);
      roomReferences.onsuccess = () => {
        const rows = roomReferences.result as CachedAttachmentReferenceRecord[];
        rows.forEach((row) => references.delete(row.referenceKey));
        // References carry the blob's size, so the blob is not read. A reference
        // marked missing can still describe a blob kept for another reason (too
        // large for its slot, an unvalidated revision).
        const blobBytes = new Map<string, number>();
        rows.forEach((row) => {
          if (row.mxcUri)
            blobBytes.set(row.mxcUri, Math.max(blobBytes.get(row.mxcUri) ?? 0, row.byteLength));
        });
        blobBytes.forEach((byteLength, mxcUri) => {
          const remaining = references
            .index(ATTACHMENT_REFERENCES_BY_ATTACHMENT_INDEX)
            .getAll(mxcUri);
          remaining.onsuccess = () => {
            const shared = remaining.result as CachedAttachmentReferenceRecord[];
            if (!shared.length) {
              const existing = blobs.count(mxcUri);
              existing.onsuccess = () => {
                if (existing.result > 0) {
                  blobs.delete(mxcUri);
                  freedBytes += byteLength;
                  adjustAttachmentBytesSummary(blobs, -byteLength, -1, mxcUri);
                }
              };
              existing.onerror = () => reject(existing.error);
              // The picture's scaled copy goes with its last reference.
              const scaledKey = scaledPictureKey(mxcUri);
              const scaled = blobs.get(scaledKey);
              scaled.onsuccess = () => {
                const record = scaled.result as CachedAttachmentRecord | undefined;
                if (!record) return;
                blobs.delete(scaledKey);
                freedBytes += record.byteLength;
                adjustAttachmentBytesSummary(blobs, -record.byteLength, -1, scaledKey);
              };
              scaled.onerror = () => reject(scaled.error);
            } else {
              const blob = blobs.get(mxcUri);
              blob.onsuccess = () => {
                if (blob.result)
                  blobs.put({ ...blob.result, essential: shared.some((row) => row.essential) });
              };
            }
          };
        });
      };
      // Ledger row: primary key. Its byte total is what the room's text cost.
      const ledgerRow = ledgerStore.get(roomId);
      ledgerRow.onsuccess = () => {
        freedBytes += (ledgerRow.result as CachedRoomLedgerRecord | undefined)?.approxBytes ?? 0;
      };
      ledgerStore.delete(roomId);
    };
    txn.oncomplete = () => {
      if (cleared) {
        noteEvictionAttachmentMutation(db, !current);
        notifyHistoryCacheChange(sessionId, { roomId, ids: null });
      }
      resolve(cleared ? freedBytes : undefined);
    };
    txn.onabort = () => reject(txn.error);
    if (!current) clear();
    else
      void readRoomProtection(txn, roomId)
        .then((protectedInStore) => {
          if (!current() || protectedInStore || isRoomInUse(sessionId, roomId)) return;
          // Pin, open and clear are serialized by the same transaction. Do not revoke until
          // both the stored and in-memory checks agree this room is still safe to clear.
          revokeRoomCacheStoreWritesForEviction(sessionId, roomId);
          clear();
        })
        .catch(reject);
  });

export type EvictionResult = {
  bytesBefore: number;
  bytesAfter: number;
  evictedMxcUris: string[];
  evictedRoomIds: string[];
  underPressure: boolean;
};

const emptyResult = (bytes = 0): EvictionResult => ({
  bytesBefore: bytes,
  bytesAfter: bytes,
  evictedMxcUris: [],
  evictedRoomIds: [],
  underPressure: false,
});

const evictUntilUnderBudget = async (lease: CacheStoreWriteLease) => {
  const { sessionId } = lease;
  const leaseCurrent = () => isCacheStoreWriteLeaseCurrent(lease);
  const db = await openCacheStore(sessionId);
  if (!db || !leaseCurrent()) return { result: emptyResult(), dirty: false };
  const proof = beginEvictionProof(sessionId, db);
  const budget = getCacheStoreByteBudget();
  const target = budget * EVICTION_TARGET_UTILIZATION;
  const budgetCurrent = () => budget === getCacheStoreByteBudget();
  // A dirty proof cannot be reused, but candidates are rechecked under the write lock.
  const passCurrent = () => leaseCurrent() && proof.connected() && budgetCurrent();
  try {
    const bytesBefore = await readTotalCachedBytes(db);
    if (!leaseCurrent()) return { result: emptyResult(), dirty: false };
    if (bytesBefore <= budget)
      return {
        result: emptyResult(bytesBefore),
        dirty: !proof.current() || !budgetCurrent(),
      };
    const plan = await planEviction(sessionId, db, proof.volatileOnlyRoomIds, passCurrent);
    const stillCurrent = passCurrent();
    const media =
      plan.bytes > budget && stillCurrent
        ? await reclaimOptionalMedia(sessionId, db, plan, budget, target, passCurrent)
        : {
            bytesAfter: stillCurrent ? plan.bytes : bytesBefore,
            evictedMxcUris: [],
            replan: false,
          };
    let { bytesAfter } = media;
    const evictedRoomIds: string[] = [];
    const roomPassCurrent = () => passCurrent() && proof.current();
    // If protected bytes alone exceed the budget, clearing other rooms cannot end pressure.
    if (
      bytesAfter > budget &&
      plan.totalProtectedBytes <= budget &&
      roomPassCurrent() &&
      !media.replan
    ) {
      let estimated = false;
      for (const roomId of await readRoomEvictionOrder(sessionId, db, plan, roomPassCurrent)) {
        if (!roomPassCurrent() || bytesAfter <= target) break;
        // eslint-disable-next-line no-await-in-loop
        const freed = await clearRoom(db, sessionId, roomId, roomPassCurrent);
        if (freed === undefined) continue;
        evictedRoomIds.push(roomId);
        bytesAfter -= freed;
        estimated = true;
        if (bytesAfter <= target) {
          // Confirm the ledger/reference estimate against the stores when it reaches the target.
          // eslint-disable-next-line no-await-in-loop
          bytesAfter = await readTotalCachedBytes(db);
          estimated = false;
        }
      }
      if (estimated) bytesAfter = await readTotalCachedBytes(db);
    }
    const result = {
      bytesBefore,
      bytesAfter,
      evictedMxcUris: media.evictedMxcUris,
      evictedRoomIds,
      underPressure: bytesAfter > budget,
    };
    const now = Date.now();
    const dirty =
      leaseCurrent() &&
      (!budgetCurrent() ||
        (result.underPressure && (!proof.current() || media.replan || plan.earliestExpiry <= now)));
    if (!dirty && result.underPressure && plan.totalProtectedBytes > budget)
      proof.install({
        budget,
        totalProtectedBytes: plan.totalProtectedBytes,
        expiresAt: Math.min(now + EVICTION_PROTECTED_VERDICT_TTL_MS, plan.earliestExpiry),
        result: { ...result, bytesBefore: bytesAfter, evictedMxcUris: [], evictedRoomIds: [] },
      });
    recordDeepTraceEvent('storage.cache.eviction', {
      budget_bytes: budget,
      bytes_before: bytesBefore,
      bytes_after: bytesAfter,
      protected_bytes: plan.totalProtectedBytes,
      evicted_media: result.evictedMxcUris.length,
      evicted_rooms: evictedRoomIds.length,
      under_pressure: result.underPressure,
    });
    return { result, dirty };
  } finally {
    proof.finish();
  }
};

/** Reclaim optional media, then whole unprotected rooms. Share a pass within its write lease. */
export const runCacheEvictionIfOverBudget = (sessionId: string): Promise<EvictionResult> => {
  const running = runningEvictions.get(sessionId);
  if (running && isCacheStoreWriteLeaseCurrent(running.lease)) return running.promise;
  const proof = getEvictionProof(sessionId);
  if (proof) return Promise.resolve(proof);
  const lease = captureCacheStoreWriteLease(sessionId);
  const eviction = (async () => {
    const { result, dirty } = await evictUntilUnderBudget(lease);
    // Coalesce mid-pass invalidations into one follow-up, not one per caller or mutation.
    if (!dirty || !isCacheStoreWriteLeaseCurrent(lease)) return result;
    const { result: next } = await evictUntilUnderBudget(lease);
    return {
      ...next,
      bytesBefore: result.bytesBefore,
      evictedMxcUris: [...result.evictedMxcUris, ...next.evictedMxcUris],
      evictedRoomIds: [...result.evictedRoomIds, ...next.evictedRoomIds],
    };
  })().finally(() => {
    if (runningEvictions.get(sessionId)?.promise === eviction) runningEvictions.delete(sessionId);
  });
  runningEvictions.set(sessionId, { lease, promise: eviction });
  return eviction;
};

export const maybeScheduleEvictionCheck = (sessionId: string): void => {
  const now = Date.now();
  if (now - (lastCheckAtBySession.get(sessionId) ?? 0) < EVICTION_CHECK_MIN_INTERVAL_MS) return;
  lastCheckAtBySession.set(sessionId, now);
  void runCacheEvictionIfOverBudget(sessionId).catch(() => undefined);
};
