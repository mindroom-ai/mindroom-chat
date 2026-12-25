import { resetCacheStoreForTesting as resetDbForTesting } from './cacheStoreDb';
import { resetThreadRootReadsForTesting } from './cacheStoreThreadReads';

export const resetCacheStoreForTesting = (): void => {
  resetDbForTesting();
  resetThreadRootReadsForTesting();
};

export {
  ATTACHMENTS_STORE,
  ATTACHMENT_REFERENCES_STORE,
  ATTACHMENT_REFERENCES_BY_ROOM_INDEX,
  ATTACHMENT_REFERENCES_BY_ATTACHMENT_INDEX,
  MINDROOM_CACHE_DB_BASE_NAME,
  CACHE_STORE_DB_VERSION,
  CACHE_BYTE_BUDGET_BYTES,
  CACHE_BYTE_BUDGET_PRESETS,
  type CacheByteBudgetPreset,
  sanitizeCacheStoreByteBudget,
  getCacheStoreByteBudget,
  setConfiguredCacheStoreByteBudget,
  __setCacheStoreByteBudgetForTests,
  buildEventCacheKey,
  buildMetaKey,
  estimateRawEventBytes,
  EVENTS_STORE,
  META_STORE,
  ROOM_LEDGER_STORE,
  THREAD_SUMMARIES_STORE,
  EVENTS_BY_SCOPE_TS_INDEX,
  THREAD_SUMMARIES_BY_ROOM_INDEX,
  LEGACY_WIPE_MARKER_META_KEY,
  type CachedEventRecord,
  type CachedAttachmentRecord,
  type CachedAttachmentReferenceRecord,
  type CachedMetaRecord,
  type CachedRoomLedgerRecord,
} from './cacheStoreSchema';

export {
  captureCacheStoreWriteLease,
  getCacheStoreDbName,
  deleteCacheStoreDb,
  openCacheStore,
  revokeAllCacheStoreWrites,
  revokeCacheStoreWrites,
  revokeRoomCacheStoreWrites,
  subscribeCacheStoreRevocation,
  isCacheStoreWriteLeaseCurrent,
  readSessionCachedByteBreakdown,
  readRoomTextBytes,
  readSessionTotalCachedBytes,
  type CacheStoreWriteLease,
} from './cacheStoreDb';

export {
  getCachedAttachmentMetadata,
  loadCachedAttachment,
  putCachedAttachment,
  readRoomAttachmentStorage,
  setRoomAttachmentPinned,
  type CacheAttachmentWriteOptions,
  type CacheAttachmentWriteStatus,
  type CachedAttachmentMetadata,
} from './cacheStoreAttachments';

export {
  filterPageableCachedThreadEvents,
  getRoomCursorAnchor,
  getThreadCursorAnchor,
  mergeThreadCacheFlag,
  normalizeCachedRoomEvents,
  normalizeCachedThreadEvents,
  type CachedRoomEvent,
  type CachedThreadEvent,
} from './cacheStoreNormalize';

export {
  compactThreadEventsInCache,
  deleteRoomEventsFromCache,
  deleteThreadEventFromCacheByEventId,
  deleteThreadEventsFromCache,
} from './cacheStoreDeletes';
export {
  loadCachedRoomEvent,
  loadCachedEventsAcrossRoomScopes,
  loadCachedRoomEventsBefore,
  loadCachedRoomPaginationToken,
  loadLatestCachedRoomEvents,
  type CachedRoomEventPage,
} from './cacheStoreEvents';
export {
  loadCachedThreadEvent,
  loadCachedThreadRootsByIds,
  loadCachedThreadRootsForRoom,
  type CachedThreadRoot,
  loadCachedThreadEventsBefore,
  readCachedThreadSnapshot,
  loadLatestCachedThreadEvents,
  loadLatestCachedThreadEventsBatch,
  type CachedThreadEventPage,
} from './cacheStoreThreadReads';
export { noteRoomOpened, noteThreadOpened } from './cacheStoreOpenStamps';
export {
  saveRoomEventsToCache,
  saveRoomEventsToCacheCommitted,
  saveRoomChunkToCacheCommitted,
  saveThreadEventsToCache,
  saveThreadEventsToCacheCommitted,
} from './cacheStoreSaves';

export { readLedgerSnapshot } from './cacheStoreLedger';
export {
  runCacheEvictionIfOverBudget,
  clearRoomCachedContent,
  maybeScheduleEvictionCheck,
  __resetEvictionForTests,
} from './cacheEviction';
export {
  setEvictionProtectedRoomIds,
  getEvictionProtectedRoomIds,
  setEvictionDownloadingRoomIds,
} from './cacheEvictionProof';

export { EVICTION_TARGET_UTILIZATION, EVICTION_RECENT_OPEN_WINDOW_MS } from './cacheStoreSchema';

export {
  loadCachedThreadSummaries,
  saveCachedThreadSummaries,
  saveCachedThreadSummary,
} from './cacheStoreEncryptedRooms';

export {
  cachedHistoryJoinsBefore,
  hasUnsavedRoomCacheGap,
  holdUnsavedRoomCacheGap,
  loadRoomCacheGap,
  whenRoomCacheGapsSaved,
  type RoomCacheGap,
} from './cacheStoreGap';

export {
  markRoomTailDiscontinuity,
  checkpointRoomTailDiscontinuity,
  clearRoomTailDiscontinuity,
  getTailDiscontinuityGeneration,
  loadRoomTailDiscontinuities,
  loadRoomTailDiscontinuity,
} from './cacheStoreDiscontinuity';

export {
  beginThreadReconcileContinuation,
  checkpointThreadReconcileContinuation,
  clearThreadReconcileContinuation,
  loadThreadReconcileContinuation,
  restartThreadReconcileContinuationFromHead,
  type ThreadReconcileContinuation,
} from './cacheStoreReconcileContinuation';

export {
  LEGACY_MINDROOM_ROOM_EVENT_CACHE_DB_NAME,
  LEGACY_MINDROOM_THREAD_EVENT_CACHE_DB_NAME,
  LEGACY_MINDROOM_THREAD_SUMMARY_CACHE_DB_NAME,
  getLegacyRoomEventCacheDbName,
  getLegacyThreadEventCacheDbName,
  getLegacyThreadSummaryCacheDbName,
  getLegacySessionScopedCacheDbNames,
} from './legacyCacheDbNames';
