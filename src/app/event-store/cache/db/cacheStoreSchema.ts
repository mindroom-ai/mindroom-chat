import type { AllThreadsFact, AllThreadsLocation } from './cacheStoreThreadFacts';
import type { IEvent } from 'matrix-js-sdk';
import { isEventId } from '../../../lib/matrixIds';
import type { CachedPaginationTokenMap } from '../eventCacheTokenUtils';

// The unified CacheStore originated at schema v3 with event, metadata,
// ledger, and summary stores. Schema v4 adds raw attachment payloads and
// per-room references without replacing any v3 data. Schema v7 adds the
// `embedded_events` lookup store and the summaries' `by_room_event` index,
// which let a redaction find the rows it changes without reading the room.
// Schema v8 adds a key-only lookup for room and thread opens and an attachment-byte
// mutation stamp for cross-connection summary repair and optional media eviction.
//
// per-domain caches (`roomEventCache`, `threadEventCache`,
// `threadSummaryCache`) collapse into one IDB database with three data
// stores plus a per-room ledger store prepared for P2.2 eviction.
//
// The base DB name is unsuffixed here; session scoping is applied by
// `getCacheStoreDbName` in `cacheStoreDb.ts` via `getSessionScopedStorageKey`.

export const MINDROOM_CACHE_DB_BASE_NAME = 'mindroom-cache';
// Schema v10 adds optional history-search vectors without rewriting existing cache stores.
// Schema v11 removes obsolete history-search receipts.
// Schema v12 adds optional keyword projections without rewriting source rows.
export const CACHE_STORE_DB_VERSION = 12;
export const META_THREAD_INDEX = 'by_thread';
export const EVENTS_BY_ROOM_EVENT_INDEX = 'by_room_event';

export const ATTACHMENTS_BY_ACCESS_BYTES_INDEX = 'by_access_bytes';
export const ATTACHMENT_REFERENCES_BY_OWNER_INDEX = 'by_owner';
export const ATTACHMENTS_STORE = 'attachments';
export const ATTACHMENT_REFERENCES_STORE = 'attachment_references';
export const EVENTS_STORE = 'events';
export const RECALL_VECTORS_STORE = 'recall_vectors';
export const KEYWORD_STATE = 'keyword_room_state';
export const KEYWORD_SHARDS = 'keyword_shard_meta';
export const KEYWORD_DOCS = 'keyword_docs';
export const KEYWORD_POST = 'keyword_post';
export const KEYWORD_POS = 'keyword_pos';
export const KEYWORD_DIRTY = 'keyword_dirty';
export const KEYWORD_LINKS = 'keyword_links';
export const KEYWORD_STORES = [
  KEYWORD_STATE,
  KEYWORD_SHARDS,
  KEYWORD_DOCS,
  KEYWORD_POST,
  KEYWORD_POS,
  KEYWORD_DIRTY,
  KEYWORD_LINKS,
] as const;
export const META_STORE = 'meta';
export const META_BY_ROOM_OPENED_INDEX = 'by_room_opened';
export const ROOM_LEDGER_STORE = 'room_ledger';
export const THREAD_SUMMARIES_STORE = 'thread_summaries';

// Index over the events store: [roomId, scope, ts, eventId]. `scope` is
// the empty string for room-timeline records and the thread id for thread
// records. This mirrors the two legacy `by_room_ts` / `by_thread_ts`
// indexes with a single shared shape so both cursors reuse the same core.
export const EVENTS_BY_SCOPE_TS_INDEX = 'by_scope_ts';
export const THREAD_SUMMARIES_BY_ROOM_INDEX = 'by_room';
// [roomId, eventId] of the notice a summary came from; a row without one is not indexed.
export const THREAD_SUMMARIES_BY_ROOM_EVENT_INDEX = 'by_room_event';

// Which cached rows hold a copy of an event or text from its edit: a bundled edit, the latest
// reply or previews in a thread summary, or a cached title. A redaction finds its rows here
// instead of reading every row of the room. The store has no values worth reading, only keys:
// - `[roomId, embeddedEventId, ownerKind, ownerKey]`: the event row (`EMBED_OWNER_EVENT`, its
//   `cacheKey`), meta row (`EMBED_OWNER_META`, its `metaKey`), or plain-room summary row
//   (`EMBED_OWNER_SUMMARY`, its `cacheKey`) that uses the event. A meta row is also listed under
//   its root's ID. A key may outlive its row or the copy in it: readers check the row.
// - `[roomId, targetId, EMBED_REPLACEMENT, ts, editId]`: a standalone replacement lookup.
// - `[roomId]`: every row of the room is listed (`buildRoomEmbedsListedKey`).
// - `PRE_V7_ROWS_KEY`: the database held rows before this store existed, so only the rooms with
//   a `[roomId]` key are fully listed. A database created at v7 or later lists every row.
// - `PRE_V10_ROWS_KEY` marks upgraded caches; `[roomId, '__replacements']` marks a completed room fill.
export const EMBEDDED_EVENTS_STORE = 'embedded_events';
export const EMBED_OWNER_EVENT = 0;
export const EMBED_OWNER_META = 1;
export const EMBED_OWNER_SUMMARY = 2;
export const EMBED_REPLACEMENT = 3;
export const PRE_V7_ROWS_KEY: IDBValidKey = ['__pre-v7'];
export const PRE_V10_ROWS_KEY: IDBValidKey = ['__pre-v10'];
export const ATTACHMENT_REFERENCES_BY_ROOM_INDEX = 'by_room';
export const ATTACHMENT_REFERENCES_BY_ATTACHMENT_INDEX = 'by_attachment';

// Scope constant used by the room timeline (empty string sorts before any
// thread id). Callers pass a threadId (which starts with `$` in Matrix
// event ids) for thread records.
export const ROOM_SCOPE = '';

export const MAX_EVENT_TS = Number.MAX_SAFE_INTEGER;
export const MAX_EVENT_ID = '￿';

// Meta key reserved for internal state (currently: the D8 legacy-wipe
// marker). Uses a `__cacheStore` prefix that no real roomId can collide
// with (roomIds start with `!`).
export const INTERNAL_META_ROOM_ID = '__cacheStore';
export const LEGACY_WIPE_MARKER_META_KEY = '__cacheStore|migration';
// Reserved primary key in `attachments` for the persisted byte/count summary.
// Real MXC URIs start with `mxc://`, and this record omits `lastAccessedAt`
// and `byteLength` so IndexedDB excludes it from `by_access_bytes`.
export const ATTACHMENT_BYTES_SUMMARY_KEY = '__cacheStore|attachmentBytes';
// Also unindexed. Kept separate so quota failure writing a summary doesn't lose the stamp.
export const ATTACHMENT_BYTES_STAMP_KEY = '__cacheStore|attachmentBytesStamp';

// ISSUE-207 P2.2 preparation: the eviction ledger enforces a per-session
// storage budget of 1 GB (decision D9). This constant lives here so the
// P2.2 ledger + a synthetic overfill test can override it via a mockable
// accessor (see `getCacheStoreByteBudget`) the same way
// `THREAD_EDIT_COMPACTION_DEBOUNCE_MS` is mocked in P1.4.
export const CACHE_BYTE_BUDGET_BYTES = 1_073_741_824;

export const CACHE_BYTE_BUDGET_PRESETS = [
  512 * 1024 * 1024,
  1_073_741_824,
  2 * 1_073_741_824,
  4 * 1_073_741_824,
  8 * 1_073_741_824,
  16 * 1_073_741_824,
] as const;
export type CacheByteBudgetPreset = (typeof CACHE_BYTE_BUDGET_PRESETS)[number];

export const sanitizeCacheStoreByteBudget = (value: unknown): CacheByteBudgetPreset =>
  CACHE_BYTE_BUDGET_PRESETS.find((preset) => preset === value) ?? CACHE_BYTE_BUDGET_BYTES;

// ISSUE-207 P2.2 commit 3 (D9/AC7): eviction tunables.
//
// - `EVICTION_TARGET_UTILIZATION` — the eviction pass runs until
//   `sum(approxBytes) <= budget * this`. 0.9 gives a 10% headroom
//   so save-time bursts don't immediately re-trigger eviction.
// - `EVICTION_RECENT_OPEN_WINDOW_MS` — rooms with any meta row whose
//   `lastOpenedTs` is inside this window are protected from
//   eviction (D9's "never evict recently opened threads" — v1
//   interpretation: whole-room granularity, any thread scope
//   counting).
// - `EVICTION_CHECK_MIN_INTERVAL_MS` — the save-time auto-trigger
//   dedupes back-to-back checks; a check is scheduled at most this
//   often per session.
// - `EVICTION_PROTECTED_VERDICT_TTL_MS`: how long a pass whose protected
//   bytes alone exceed the budget skips repeat passes.
export const EVICTION_TARGET_UTILIZATION = 0.9;
export const EVICTION_RECENT_OPEN_WINDOW_MS = 24 * 60 * 60 * 1000;
export const EVICTION_CHECK_MIN_INTERVAL_MS = 60_000;
export const EVICTION_PROTECTED_VERDICT_TTL_MS = 10 * 60_000;

let configuredCacheByteBudget: CacheByteBudgetPreset | undefined;
let cacheByteBudgetOverride: number | undefined;
export const getCacheStoreByteBudget = (): number =>
  cacheByteBudgetOverride ?? configuredCacheByteBudget ?? CACHE_BYTE_BUDGET_BYTES;
export const setConfiguredCacheStoreByteBudget = (
  bytes: CacheByteBudgetPreset | undefined
): void => {
  configuredCacheByteBudget = bytes;
};
export const __setCacheStoreByteBudgetForTests = (bytes: number | undefined): void => {
  cacheByteBudgetOverride = bytes;
};

// --- Record types ---

export type CachedEventRecord = {
  // `${roomId}|${scope}|${eventId}` — matches the legacy per-domain
  // key shapes minus the two-store split.
  cacheKey: string;
  roomId: string;
  scope: string;
  eventId: string;
  ts: number;
  rawEvent: Partial<IEvent>;
  // ISSUE-207 P2.2 preparation: approximate serialized size in bytes,
  // computed once at write time. Used by the eviction ledger in P2.2.
  approxBytes: number;
};

export type CachedMetaRecord = {
  offline?: RoomOfflineProgress;
  // `${roomId}|${scope}` — one meta row per (room, scope). Room-timeline
  // rows use scope=='' and thread rows use scope==threadId.
  metaKey: string;
  roomId: string;
  scope: string;
  beforeTokens?: CachedPaginationTokenMap;
  rootEvent?: Partial<IEvent>;
  expectedReplyCount?: number;
  snapshotComplete?: boolean;
  relationSnapshotComplete?: boolean;
  tailLoaded?: boolean;
  updatedAt: number;
  // Last user open of this scope. Any recent scope protects the whole room from eviction.
  lastOpenedTs?: number;
  // The D8 wipe marker record carries this field; regular records leave
  // it undefined.
  legacyWipeCompletedAt?: number;
  // ISSUE-207 P3.2: marks a room whose latest sync came back
  // `limited: true`, meaning events between our last sync token and
  // the server's current state may have been dropped. The engine
  // records this on the room-timeline meta row (scope=='') alongside
  // the SDK's live-timeline pagination token at the moment of the
  // reset; the Phase 4 backfill scheduler consumes it via the
  // gap-fill executor. Optional additive field — no schema bump
  // needed because IndexedDB records are JSON blobs and older
  // readers ignore unknown fields.
  tailDiscontinuity?: {
    markedAt: number;
    prevBatch?: string | null;
    generation?: string;
    nextToken?: string | null;
    /** Event ids from the cached room tail before this gap-fill began. */
    overlapEventIds?: string[];
  };
  /** Durable cursor for a bounded multi-page thread reconciliation. */
  threadReconcileContinuation?: {
    generation: string;
    startedAt: number;
    nextToken?: string;
    /** True after a resumed older scan; the head must be scanned again. */
    validatingHead?: boolean;
    /** Event ids from the cache before the first partial page was stored. */
    overlapEventIds: string[];
  };
  /** Event id of a cached encrypted summary notice; keeps plaintext titles off disk. */
  summaryEventId?: string;
  allThreads?: { v: 2; location?: AllThreadsLocation };
  fact?: AllThreadsFact;
  threadPaths?: IDBValidKey[];
};

export type RoomOfflineProgress = {
  opened?: boolean;
  nextToken?: string | null;
  exhausted?: boolean;
  savedEvents?: number;
  recentTokens?: string[];
  retryAfterEventId?: string | null;
  undecryptedEventIds?: string[];
  unresolvedRelations?: Record<string, string>;
};

// ISSUE-207 P2.2: per-room byte + activity ledger used by the eviction
// job (decision D9). Maintained transactionally with event puts/deletes in
// `cacheStoreSaveTransaction`, `cacheStoreRedactionScrub` and
// `cacheStoreDeletes`; whole-DB deletes drop the store implicitly.
//
// `approxBytes` and `eventCount` are the sum across ALL scopes for the
// room (room-timeline + every thread scope), because eviction is
// whole-room granularity. `lastActivityTs` tracks the newest event
// timestamp seen; the meta store's `lastOpenedTs` is the separate
// user-opened signal read by the eviction "never evict recently opened
// threads" guard.
//
// `federated` is optional: rows older builds wrote may carry it. Nothing
// writes or reads it now.
export type CachedRoomLedgerRecord = {
  roomId: string;
  approxBytes: number;
  /** Portion of approxBytes attributable to indexed facts, not event history. */
  threadBytes?: number;
  recallBytes?: number;
  eventCount: number;
  lastActivityTs: number;
  federated?: boolean;
  pinned?: boolean;
};

export type CachedThreadSummaryRecord = {
  eventTs?: number;
  eventId?: string;
  replacingEventId?: string;
  isManual?: boolean;
  cacheKey: string;
  roomId: string;
  threadRootId: string;
  summaryText: string;
  generatedTs?: number;
  messageCount?: number;
  updatedAt: number;
};

export type CachedAttachmentRecord = {
  mxcUri: string;
  bytes: ArrayBuffer;
  mimeType: string;
  byteLength: number;
  essential: boolean;
  storedAt: number;
  lastAccessedAt: number;
};

export type CachedAttachmentBytesSummaryRecord = {
  mxcUri: typeof ATTACHMENT_BYTES_SUMMARY_KEY;
  totalBytes: number;
  count: number;
  stamp: string;
};

export type CachedAttachmentReferenceRecord = {
  referenceKey: string;
  mxcUri: string;
  roomId: string;
  byteLength: number;
  essential: boolean;
  eventId?: string;
  revisionTs?: number;
  revisionId?: string;
  redacted?: boolean;
  maxBytes?: number;
  status: 'cached' | 'missing';
  updatedAt: number;
};

// --- Key builders ---

export const buildEventCacheKey = (roomId: string, scope: string, eventId: string): string =>
  `${roomId}|${scope}|${eventId}`;

export const buildMetaKey = (roomId: string, scope: string): string => `${roomId}|${scope}`;

// Account admission keys survive clearing a room's downloaded data.
export const recallMembershipKey = (roomId: string) => buildMetaKey('__recall_membership', roomId);
export const recallEncryptionKey = (roomId: string) => buildMetaKey('__recall_encrypted', roomId);

export const buildEmbeddedEventKey = (
  roomId: string,
  embeddedEventId: string,
  ownerKind: typeof EMBED_OWNER_EVENT | typeof EMBED_OWNER_META | typeof EMBED_OWNER_SUMMARY,
  ownerKey: string
): IDBValidKey => [roomId, embeddedEventId, ownerKind, ownerKey];

/** Discovery only, from serialized wire content, never from a decrypted event. */
export const standaloneReplacementKey = (roomId: string, raw: Partial<IEvent>) => {
  const { event_id: id, origin_server_ts: ts, type, content } = raw;
  const relation = content?.['m.relates_to'];
  const target = relation?.event_id;
  if (
    relation?.rel_type === 'm.replace' &&
    isEventId(target) &&
    isEventId(id) &&
    target !== id &&
    typeof ts === 'number' &&
    Number.isFinite(ts) &&
    ts > 0 &&
    (type === 'm.room.message' || type === 'm.room.encrypted') &&
    (raw.room_id === undefined || raw.room_id === roomId) &&
    raw.state_key === undefined &&
    !raw.unsigned?.redacted_because
  )
    return [roomId, target, EMBED_REPLACEMENT, ts, id];
  return undefined;
};

/** Every owner of `embeddedEventId`, excluding standalone replacement lookups. */
export const buildEmbeddedEventOwnersRange = (
  roomId: string,
  embeddedEventId: string
): IDBKeyRange =>
  IDBKeyRange.bound(
    [roomId, embeddedEventId],
    [roomId, embeddedEventId, EMBED_REPLACEMENT],
    false,
    true
  );

export const buildEmbeddedSummaryOwnersRange = (
  roomId: string,
  embeddedEventId: string
): IDBKeyRange =>
  IDBKeyRange.bound(
    [roomId, embeddedEventId, EMBED_OWNER_SUMMARY],
    [roomId, embeddedEventId, EMBED_OWNER_SUMMARY, []]
  );

export const roomPrefixRange = (roomId: string, after?: string) =>
  IDBKeyRange.bound(
    after === undefined ? [roomId] : [roomId, after],
    [roomId, []],
    after !== undefined
  );

export const buildRoomEmbedsListedKey = (roomId: string): IDBValidKey => [roomId];

export const buildSummaryCacheKey = (roomId: string, threadRootId: string): string =>
  `${roomId}|${threadRootId}`;

export const buildAttachmentReferenceKey = (
  roomId: string,
  mxcUri: string,
  eventId?: string
): string => JSON.stringify(eventId ? [roomId, mxcUri, eventId] : [roomId, mxcUri]);

// Approximate size of an event's on-disk footprint. Uses JSON serialization
// length as a fast, deterministic proxy; the ledger's job in P2.2 is
// eviction ordering, not byte-perfect accounting.
export const estimateRawEventBytes = (rawEvent: Partial<IEvent>): number => {
  try {
    return JSON.stringify(rawEvent).length;
  } catch {
    // Circular or otherwise unserializable — conservative fallback.
    return 0;
  }
};

/** Durable event-redaction evidence shared by canonical events and attachment ownership. */
export const redactedRelationScope = (eventId: string) =>
  `__redactedRelation:${encodeURIComponent(eventId)}`;

export const buildRedactedRelationMetaKey = (roomId: string, eventId: string): string =>
  buildMetaKey(roomId, redactedRelationScope(eventId));

export const buildRedactedRelationMetaRange = (roomId: string): IDBKeyRange => {
  const prefix = buildRedactedRelationMetaKey(roomId, '');
  // The prefix ends in ':', so its exclusive upper bound ends in ';'.
  return IDBKeyRange.bound(prefix, `${prefix.slice(0, -1)};`, false, true);
};

export const ENCRYPTED_THREAD_SUMMARY_META_PREFIX = '__threadSummary:';
