import { openDB, type DBSchema, type IDBPDatabase } from 'idb';
import { hasOpenOverlay } from '../lib/openOverlay';
import { hasBlockingPortalOverlay } from '../lib/portalOverlay';
import { APP_BUILD_VERSION } from '../config/appVersion';
import { isEventId, isRoomAlias, isRoomId } from '../lib/matrixIds';
import { LOAF_INVOKER_TYPES, startLongAnimationFrameCapture } from './deepTraceLoaf';
import { SCHEDULER_WAKEUP_REPLACED_EVENT } from './schedulerWakeup';
import { THREAD_TRACE_PHASES } from './threadTraceSchema';
import {
  getSafeLocalStorage,
  getStorageItemSafe,
  removeStorageItemSafe,
  setStorageItemSafe,
} from '../lib/safeLocalStorage';
import {
  classifyFlightRecorderAction,
  classifyFlightRecorderRoute,
  CONTROL_HIT_ROLES,
  DIAGNOSTIC_HIT_TAGS,
  readAbnormalFlightRecorderSession,
  setFlightRecorderLastAction,
} from './flightRecorder';

export const DEEP_TRACE_SCHEMA_VERSION = 1;
export const DEEP_TRACE_ENABLED_KEY = 'mindroom.diagnostics.deepTrace.enabled.v1';
export const DEEP_TRACE_FAILURE_KEY = 'mindroom.diagnostics.deepTrace.failure.v1';
export const DEEP_TRACE_DB_NAME = 'mindroom-diagnostics-deep-trace-v1';
export const DEEP_TRACE_MAX_EVENTS = 5_000;
export const DEEP_TRACE_MAX_BYTES = 2 * 1024 * 1024;
export const DEEP_TRACE_MAX_PENDING_EVENTS = 250;
export const DEEP_TRACE_MAX_PENDING_BYTES = 256 * 1024;
const PENDING_CLEAR_KEY = 'mindroom.diagnostics.deepTrace.pendingClear.v1';
const MEMORY_MAX_EVENTS = 1_000;
const MEMORY_MAX_BYTES = 256 * 1024;
// Keep the generic metadata allowance and fit each declared thread metric plus trace_id.
const MAX_DATA_FIELDS = Math.max(
  16,
  ...Object.values(THREAD_TRACE_PHASES).map(([, fields]) => fields.length + 1)
);

const DEEP_TRACE_DB_VERSION = 2;
const EVENT_STORE = 'events';
const META_STORE = 'meta';
const STATS_KEY = 'stats';
const ABNORMAL_EVENT_STORE = 'abnormal_events';
const ABNORMAL_META_STORE = 'abnormal_meta';
const ABNORMAL_SNAPSHOT_KEY = 'snapshot';
const ABNORMAL_WINDOW_PAD_MS = 5_000;
const DB_OPEN_TIMEOUT_MS = 1_000;
const FLUSH_INTERVAL_MS = 500;
const FLUSH_BATCH_SIZE = 50;
const FLUSH_RETRY_DELAY_MS = 1_000;
const EXPORT_FLUSH_TIMEOUT_MS = 1_000;
const MAX_FLUSH_RETRIES = 3;
const LOOP_INTERVAL_MS = 1_000;
const LOOP_STALL_THRESHOLD_MS = 250;
const SLOW_PHASE_THRESHOLD_MS = 16;

const DEEP_TRACE_PHASE_EVENTS = {
  'spaceThreads.collect': 'performance.phase.space_threads_collect',
  'spaceThreads.filterSort': 'performance.phase.space_threads_filter_sort',
  'roomOverview.threadIndex': 'performance.phase.room_overview_thread_index',
  'roomOverview.saveRoots': 'performance.phase.room_overview_save_roots',
  'compactBlocks.layout': 'performance.phase.compact_blocks_layout',
} as const;

export type DeepTracePhaseName = keyof typeof DEEP_TRACE_PHASE_EVENTS;

export type DeepTraceData = Record<string, number | boolean | string | null>;

export type DeepTraceEvent = {
  schemaVersion: typeof DEEP_TRACE_SCHEMA_VERSION;
  sessionId: string;
  sequence: number;
  at: number;
  monotonicMs: number;
  name: string;
  data?: DeepTraceData;
};

type StoredDeepTraceEvent = DeepTraceEvent & {
  bytes: number;
};
type NetworkCategory =
  | 'matrix.sync'
  | 'matrix.relations'
  | 'matrix.messages'
  | 'matrix.media'
  | 'matrix.client'
  | 'app'
  | 'external';

const MATRIX_ENDPOINTS = [
  ['media_preview', /^\/media\/preview_url\/?$/],
  ['media_download', /^\/media\/download\/[^/]+\/[^/]+(?:\/[^/]+)?\/?$/],
  ['media_thumbnail', /^\/media\/thumbnail\/[^/]+\/[^/]+\/?$/],
  ['event', /^\/rooms\/[^/]+\/(?:event|context)\/[^/]+\/?$/],
  ['room_state', /^\/rooms\/[^/]+\/state(?:\/[^/]+(?:\/[^/]*)?)?\/?$/],
  ['send', /^\/rooms\/[^/]+\/send\/[^/]+\/[^/]+\/?$/],
  ['messages', /^\/rooms\/[^/]+\/messages\/?$/],
  ['relations', /^\/rooms\/[^/]+\/relations(?:\/[^/]+){1,3}\/?$/],
  ['sync', /^\/sync\/?$/],
  ['keys', /^\/(?:keys|room_keys)\//],
  ['profile', /^\/profile\/[^/]+(?:\/[^/]+)?\/?$/],
] as const;
type MatrixEndpointKind = (typeof MATRIX_ENDPOINTS)[number][0] | 'other';
const ENDPOINT_KINDS = new Set<string>(['other', ...MATRIX_ENDPOINTS.map(([kind]) => kind)]);
// Finite even for a malicious server: a code-shaped value could still contain private text.
const MATRIX_ERROR_CODES = new Set(
  (
    'M_BAD_JSON M_FORBIDDEN M_INVALID_PARAM M_LIMIT_EXCEEDED M_MISSING_PARAM M_MISSING_TOKEN ' +
    'M_NOT_FOUND M_NOT_JSON M_RESOURCE_LIMIT_EXCEEDED M_TOO_LARGE M_UNAUTHORIZED M_UNKNOWN ' +
    'M_UNKNOWN_TOKEN M_UNRECOGNIZED M_URL_NOT_SET M_GUEST_ACCESS_FORBIDDEN M_USER_DEACTIVATED'
  ).split(' ')
);
const MAX_MATRIX_ERROR_BYTES = 4 * 1024;

const CACHE_TRANSACTION_OPERATIONS = [
  'save_room_events',
  'save_thread_events',
  'note_scopes_opened',
] as const;
export type CacheTransactionOperation = (typeof CACHE_TRANSACTION_OPERATIONS)[number];

export type DeepTraceStats = {
  eventCount: number;
  byteCount: number;
  droppedEventCount: number;
  oldestAt: number | null;
  newestAt: number | null;
};

export type DeepTraceSnapshot = {
  schemaVersion: typeof DEEP_TRACE_SCHEMA_VERSION;
  enabled: boolean;
  status: DeepTraceRuntimeStatus | 'timeout';
  stats: DeepTraceStats;
  events: DeepTraceEvent[];
};

type AbnormalTraceMeta = { abnormalSessionId: string; detectedAt: number; stats: DeepTraceStats };

type AbnormalDeepTraceSnapshot = AbnormalTraceMeta & {
  schemaVersion: typeof DEEP_TRACE_SCHEMA_VERSION;
  status: 'available';
  events: DeepTraceEvent[];
};

export type DeepTraceFailure = {
  at: number;
  stage: 'activation' | 'flush';
  errorName: string;
};

export type DeepTraceHealthSnapshot = {
  status: DeepTraceRuntimeStatus;
  pendingEventCount: number;
  pendingBytes: number;
  flushing: boolean;
  lastFailure: DeepTraceFailure | null;
};

interface DeepTraceDB extends DBSchema {
  events: {
    key: number;
    value: StoredDeepTraceEvent;
  };
  meta: {
    key: typeof STATS_KEY;
    value: DeepTraceStats;
  };
  abnormal_events: {
    key: number;
    value: StoredDeepTraceEvent;
  };
  abnormal_meta: {
    key: typeof ABNORMAL_SNAPSHOT_KEY;
    value: AbnormalTraceMeta;
  };
}

type Runtime = {
  storage?: Storage;
  enabled: boolean;
  unavailable: boolean;
  disposed: boolean;
  sessionId: string;
  sequence: number;
  queue: StoredDeepTraceEvent[];
  queueBytes: number;
  droppedQueueEvents: number;
  memory: Set<StoredDeepTraceEvent>;
  memoryBytes: number;
  droppedMemoryEvents: number;
  flushTimer?: number;
  flushPromise?: Promise<void>;
  flushFailures: number;
  pendingReads: number;
  preservationPromise?: Promise<void>;
  activationPromise?: Promise<boolean>;
  activationSequence: number;
  starting: boolean;
  loopTimer?: number;
  loafObserver?: PerformanceObserver;
  lastLoopTick: number;
  lastRoute?: string;
  lastFailure: DeepTraceFailure | null;
  removeListeners: () => void;
};

const EMPTY_STATS: DeepTraceStats = {
  eventCount: 0,
  byteCount: 0,
  droppedEventCount: 0,
  oldestAt: null,
  newestAt: null,
};

type DatabaseOpen = {
  ready: Promise<IDBPDatabase<DeepTraceDB>>;
  readable: Promise<IDBPDatabase<DeepTraceDB>>;
  delayed: boolean;
};

let databaseOpen: DatabaseOpen | undefined;
let pendingClearInMemory = false;
let clearPromise: Promise<void> | undefined;
let runtime: Runtime | undefined;
let requestSequence = 0;
const statusListeners = new Set<(status: DeepTraceRuntimeStatus) => void>();
const TRACED_FETCH = Symbol('mindroom.deepTrace.fetch');

type TracedFetch = typeof globalThis.fetch & {
  [TRACED_FETCH]?: boolean;
};

export type DeepTraceRuntimeStatus =
  'starting' | 'recording' | 'memory-only' | 'disabled' | 'unavailable';

const SAFE_FAILURE_NAMES = new Set([
  'AbortError',
  'ConstraintError',
  'DataCloneError',
  'DataError',
  'Error',
  'InvalidAccessError',
  'InvalidStateError',
  'NotAllowedError',
  'NotFoundError',
  'NotReadableError',
  'QuotaExceededError',
  'ReadOnlyError',
  'TransactionInactiveError',
  'TypeError',
  'UnknownError',
  'VersionError',
]);

const sanitizeFailureName = (value: unknown): string => {
  const name =
    value instanceof Error
      ? value.name
      : typeof value === 'object' && value !== null && 'name' in value
        ? (value as { name?: unknown }).name
        : undefined;
  return typeof name === 'string' && SAFE_FAILURE_NAMES.has(name) ? name : 'UnknownError';
};

const readPersistedFailure = (storage: Storage | undefined): DeepTraceFailure | null => {
  const stored = getStorageItemSafe(storage, DEEP_TRACE_FAILURE_KEY);
  if (!stored || stored.length > 256) return null;
  try {
    const parsed: unknown = JSON.parse(stored);
    if (!parsed || typeof parsed !== 'object') return null;
    const { at, stage, errorName } = parsed as Record<string, unknown>;
    if (
      typeof at !== 'number' ||
      !Number.isFinite(at) ||
      at < 0 ||
      (stage !== 'activation' && stage !== 'flush')
    ) {
      return null;
    }
    const sanitizedName = sanitizeFailureName({ name: errorName });
    return {
      at,
      stage,
      errorName: sanitizedName,
    };
  } catch {
    return null;
  }
};

const retainFailure = (target: Runtime, stage: DeepTraceFailure['stage'], error: unknown): void => {
  const failure: DeepTraceFailure = {
    at: Date.now(),
    stage,
    errorName: sanitizeFailureName(error),
  };
  target.lastFailure = failure;
  setStorageItemSafe(target.storage, DEEP_TRACE_FAILURE_KEY, JSON.stringify(failure));
};

const createSessionId = (): string =>
  globalThis.crypto?.randomUUID?.() ??
  `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 14)}`;

const nowMonotonic = (): number =>
  typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : 0;

const roundMetric = (value: number): number => Math.round(value * 10) / 10;

const STATIC_EVENT_NAMES = new Set([
  ...Object.values(THREAD_TRACE_PHASES).map(([name]) => name),
  'error.global',
  'error.unhandled_rejection',
  'lifecycle.hidden',
  'lifecycle.pagehide',
  'lifecycle.pageshow',
  'lifecycle.visible',
  'memory.media',
  'memory.sample',
  'network.offline',
  'network.online',
  ...Object.values(DEEP_TRACE_PHASE_EVENTS),
  'performance.event_loop_stall',
  'performance.long_animation_frame',
  'performance.scheduler_wakeup_replaced',
  'storage.cache.close',
  'storage.cache.eviction',
  'storage.cache.open_settled',
  'storage.cache.open_stalled',
  'storage.cache.transaction_settled',
  'storage.cache.transaction_stalled',
  'storage.indexeddb_loss_reload',
  'storage.sync_store.degraded',
  'storage.sync_store.failed',
  'storage.sync_store.stopped',
  'sync.saved_replay.failed',
  'trace.build.known',
  'trace.build.unknown',
  'trace.session.start',
  'trace.session.stop',
  'voice.capture.stop_timeout',
]);

// Exact values only: DOM attributes, including test IDs, can come from message or plugin HTML.
const SURFACE_HIT_TEST_IDS = new Set([
  ...['plugin', 'call', 'computer', 'transcript', 'subagents', 'canvas', 'members'].map(
    (panel) => `resizable-${panel}-panel`
  ),
  'resizable-page-nav',
  'second-thread-panel',
  'thread-column',
  'room-virtual-inner',
  'phone-members-sheet',
  'timeline-minimap',
  'call-panel',
  'call-window',
  'subagents-panel',
]);
const SURFACE_HIT_TEST_SELECTOR = Array.from(
  SURFACE_HIT_TEST_IDS,
  (id) => `[data-testid="${id}"]`
).join(',');
const liveElement = (selector: string): Element | null => document.querySelector(selector);

const SAFE_EVENT_PATTERNS = [
  /^calls\.ring\.join\.(none|ring|notification)$/,
  /^calls\.ring\.local_echo\.(encrypting|queued|sending|sent|not_sent|cancelled|unknown)$/,
  /^calls\.ring\.sent\.(ring|notification)$/,
  /^calls\.ring\.(membership_echo|missing_echo)$/,
  /^navigation\.phone_slide\.(forward|back)\.(start|end)$/,
  /^navigation\.interactive_swipe\.(lock|settle|commit|handoff_start|handoff_end|abort)$/,
  /^interaction\.pointer\.(button|checkbox|control|input|link|menuitem|other|radio|range|select|surface|switch|tab|textarea)\.(app|dialog|document|form|navigation|timeline)$/,
  /^navigation\.(auth|direct|home|other|space|threads)\.(overview|thread)$/,
  /^navigation\.space\.(threads|room)$/,
  /^network\.(app|external|matrix\.(client|media|messages|relations|sync))\.(delete|get|head|other|patch|post|put)\.(complete|error|http_error|start)$/,
];

const safeEventName = (value: string): string | undefined => {
  const normalized = value.trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9._-]{0,95}$/.test(normalized)) return undefined;
  if (STATIC_EVENT_NAMES.has(normalized)) return normalized;
  if (SAFE_EVENT_PATTERNS.some((pattern) => pattern.test(normalized))) return normalized;
  if (import.meta.env.MODE === 'test' && /^test\.[a-z0-9._-]+$/.test(normalized)) {
    return normalized;
  }
  return undefined;
};

const safeData = (name: string, value: DeepTraceData | undefined): DeepTraceData | undefined => {
  if (!value) return undefined;

  const entries = Object.entries(value)
    .filter(([key, item]) => {
      if (!/^[a-z][a-z0-9_]{0,39}$/.test(key)) return false;
      if (key === 'operation' && name.startsWith('storage.cache.transaction_')) {
        return CACHE_TRANSACTION_OPERATIONS.some((op) => op === item);
      }
      if (
        name.startsWith('interaction.pointer.control.') &&
        (key === 'hit_tag' || key === 'hit_role')
      ) {
        return (
          typeof item === 'string' &&
          (key === 'hit_tag' ? DIAGNOSTIC_HIT_TAGS : CONTROL_HIT_ROLES).has(item)
        );
      }
      if (typeof item === 'string') {
        if (name.startsWith('network.matrix.')) {
          return (
            (key === 'endpoint_kind' && ENDPOINT_KINDS.has(item)) ||
            (key === 'matrix_errcode' && MATRIX_ERROR_CODES.has(item))
          );
        }
        if (name.startsWith('interaction.pointer.surface.')) {
          return (
            (key === 'hit_tag' && DIAGNOSTIC_HIT_TAGS.has(item)) ||
            (key === 'hit_test_id' && SURFACE_HIT_TEST_IDS.has(item))
          );
        }
        return (
          name === 'performance.long_animation_frame' &&
          key === 'top_script_invoker_type' &&
          LOAF_INVOKER_TYPES.has(item)
        );
      }
      if (item === null || typeof item === 'boolean') return true;
      return typeof item === 'number' && Number.isFinite(item);
    })
    .slice(0, MAX_DATA_FIELDS);
  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
};

const openDatabase = (): DatabaseOpen => {
  if (!databaseOpen) {
    let rejectBlocked!: (error: DOMException) => void;
    const blocked = new Promise<never>((_resolve, reject) => {
      rejectBlocked = reject;
    });
    const request = openDB<DeepTraceDB>(DEEP_TRACE_DB_NAME, DEEP_TRACE_DB_VERSION, {
      upgrade(db, oldVersion) {
        if (!db.objectStoreNames.contains(EVENT_STORE)) {
          db.createObjectStore(EVENT_STORE, { autoIncrement: true });
        }
        if (!db.objectStoreNames.contains(META_STORE)) {
          db.createObjectStore(META_STORE);
        }
        if (oldVersion < 2) {
          db.createObjectStore(ABNORMAL_EVENT_STORE, { autoIncrement: true });
          db.createObjectStore(ABNORMAL_META_STORE);
        }
      },
      blocked() {
        attempt.delayed = true;
        rejectBlocked(
          new DOMException('Deep trace database upgrade is blocked', 'InvalidStateError')
        );
      },
    });
    const opening: Promise<IDBPDatabase<DeepTraceDB>> = request.then(
      (db) => {
        if (databaseOpen !== attempt) {
          db.close();
          throw new DOMException('Deep trace database open was superseded', 'InvalidStateError');
        }
        db.addEventListener('versionchange', () => {
          db.close();
          if (databaseOpen === attempt) databaseOpen = undefined;
        });
        attempt.ready = opening;
        attempt.readable = opening;
        if (attempt.delayed) {
          attempt.delayed = false;
          // Finish a deferred Clear even if recording is disabled.
          void resumeAfterOpen();
        }
        return db;
      },
      (error: unknown) => {
        if (databaseOpen === attempt) databaseOpen = undefined;
        throw error;
      }
    );
    // An explicit block fails both paths promptly. Exports tolerate a slow open:
    // their collectors already have their own deadline.
    const readable = Promise.race([opening, blocked]);
    let timer: ReturnType<typeof setTimeout>;
    const timeout = new Promise<never>((_resolve, reject) => {
      // Only the open at the head of the IndexedDB queue receives `blocked`.
      timer = setTimeout(() => {
        attempt.delayed = true;
        reject(new DOMException('Deep trace database open timed out', 'InvalidStateError'));
      }, DB_OPEN_TIMEOUT_MS);
    });
    const ready = Promise.race([readable, timeout]).finally(() => clearTimeout(timer));
    const attempt: DatabaseOpen = { ready, readable, delayed: false };
    // An export may be the only consumer of this open.
    void ready.catch(() => undefined);
    databaseOpen = attempt;
  }
  return databaseOpen;
};

const getDatabase = async (opening = openDatabase().ready): Promise<IDBPDatabase<DeepTraceDB>> => {
  const db = await opening;
  const clearing = applyPendingClear(db);
  if (clearing) await clearing;
  return db;
};

const resumeAfterOpen = async (): Promise<void> => {
  try {
    await getDatabase();
  } catch {
    // A failed wipe remains pending for the next storage access.
    return;
  }
  const target = runtime;
  if (
    target?.enabled &&
    target.unavailable &&
    !target.disposed &&
    getDeepTraceEnabled(target.storage)
  ) {
    void activate(target);
  }
};

const appendStoredEvents = async (
  events: StoredDeepTraceEvent[],
  droppedEventCount: number,
  isCurrent: () => boolean
): Promise<void> => {
  if (events.length === 0 && droppedEventCount === 0) return;

  const db = await getDatabase();
  if (!isCurrent()) return;
  const tx = db.transaction([EVENT_STORE, META_STORE], 'readwrite');
  // A failed request rejects where it is awaited below, and `done` rejects with it, which
  // nothing awaits then (here and in the other transactions of this file). WebKit fails the
  // write in flight each time it suspends the app.
  tx.done.catch(() => undefined);
  const eventStore = tx.objectStore(EVENT_STORE);
  const metaStore = tx.objectStore(META_STORE);
  const stats = { ...((await metaStore.get(STATS_KEY)) ?? EMPTY_STATS) };
  stats.droppedEventCount = (stats.droppedEventCount ?? 0) + droppedEventCount;

  await Promise.all(events.map((stored) => eventStore.add(stored)));
  for (const stored of events) {
    stats.eventCount += 1;
    stats.byteCount += stored.bytes;
    stats.oldestAt ??= stored.at;
    stats.newestAt = stored.at;
  }

  let cursor = await eventStore.openCursor();
  while (
    cursor &&
    (stats.eventCount > DEEP_TRACE_MAX_EVENTS || stats.byteCount > DEEP_TRACE_MAX_BYTES)
  ) {
    stats.eventCount -= 1;
    stats.byteCount = Math.max(0, stats.byteCount - cursor.value.bytes);
    await cursor.delete();
    cursor = await cursor.continue();
  }
  stats.oldestAt = cursor?.value.at ?? (stats.eventCount > 0 ? stats.newestAt : null);
  if (stats.eventCount === 0) stats.newestAt = null;

  await metaStore.put(stats, STATS_KEY);
  await tx.done;
};

const readStoredEvents = async (
  target: Runtime | undefined
): Promise<{
  stats: DeepTraceStats;
  events: DeepTraceEvent[];
}> => {
  const { ready, readable } = openDatabase();
  let paused = target;
  const resumeWrites = (): void => {
    if (!paused) return;
    const recorder = paused;
    paused = undefined;
    recorder.pendingReads -= 1;
    if (recorder.queue.length > 0 || recorder.droppedQueueEvents > 0) scheduleFlush(recorder);
  };
  if (target) {
    target.pendingReads += 1;
    // Do not keep a drain paused if the database open exceeds the write budget.
    void ready.catch(resumeWrites);
  }
  let reading;
  try {
    const db = await getDatabase(readable);
    const tx = db.transaction([EVENT_STORE, META_STORE], 'readonly');
    reading = Promise.all([
      tx.objectStore(EVENT_STORE).getAll(),
      tx.objectStore(META_STORE).get(STATS_KEY),
      tx.done,
    ]);
  } finally {
    // Once the read is queued, IndexedDB orders it before subsequent writes. Do not
    // keep writes paused while waiting for request completion, which may never arrive.
    resumeWrites();
  }
  const [stored, storedStats] = await reading;
  return {
    stats: { ...EMPTY_STATS, ...storedStats },
    events: stored.map(({ bytes: _bytes, ...event }) => event),
  };
};

const flush = async (target: Runtime, force = false): Promise<void> => {
  if (target.pendingReads > 0) return;
  if (target.flushTimer !== undefined) {
    window.clearTimeout(target.flushTimer);
    target.flushTimer = undefined;
  }
  while (target.flushPromise) {
    await target.flushPromise;
  }
  if (target.pendingReads > 0) return;
  if (target.flushFailures > 0 && target.flushTimer !== undefined) {
    // A write failed while this call waited and scheduled its retry; only an
    // export writes now instead.
    if (!force) return;
    window.clearTimeout(target.flushTimer);
    target.flushTimer = undefined;
  }
  if (
    (target.queue.length === 0 && target.droppedQueueEvents === 0) ||
    target.unavailable ||
    target.starting
  ) {
    return;
  }

  const flushSequence = target.activationSequence;
  let batch: StoredDeepTraceEvent[] = [];
  let batchBytes = 0;
  let droppedEventCount = 0;
  const isCurrent = (): boolean => target.flushPromise === drain;
  const drain = (async () => {
    while (
      (target.queue.length > 0 || target.droppedQueueEvents > 0) &&
      !target.unavailable &&
      target.pendingReads === 0 &&
      target.activationSequence === flushSequence
    ) {
      batch = target.queue.splice(0, FLUSH_BATCH_SIZE);
      batchBytes = batch.reduce((total, event) => total + event.bytes, 0);
      target.queueBytes = Math.max(0, target.queueBytes - batchBytes);
      droppedEventCount = target.droppedQueueEvents;
      target.droppedQueueEvents = 0;
      await appendStoredEvents(batch, droppedEventCount, isCurrent);
      if (!isCurrent()) return;
      target.flushFailures = 0;
    }
  })().catch((error: unknown) => {
    if (
      !isCurrent() ||
      runtime !== target ||
      target.disposed ||
      target.activationSequence !== flushSequence
    ) {
      return;
    }
    // A final stop-marker write may finish after opt-out. Release its broken
    // connection without reviving status/failure updates for stopped capture.
    if (!target.enabled) {
      releaseDatabase();
      return;
    }
    retainFailure(target, 'flush', error);
    target.flushFailures += 1;
    if (target.flushFailures > MAX_FLUSH_RETRIES) {
      markUnavailable(target);
      return;
    }
    // WebKit aborts writes in flight when it suspends the app, and closes every
    // connection for good when it loses its IndexedDB server. A failed write
    // stores nothing, so retry its batch on a new connection; the next recorded
    // event trims the queue back to its bounds, oldest events first.
    releaseDatabase();
    target.queue.unshift(...batch);
    target.queueBytes += batchBytes;
    target.droppedQueueEvents += droppedEventCount;
    if (target.flushTimer !== undefined) window.clearTimeout(target.flushTimer);
    target.flushTimer = undefined;
    scheduleFlush(target);
  });
  target.flushPromise = drain;
  await drain;
  if (target.flushPromise === drain) target.flushPromise = undefined;
};

const scheduleFlush = (target: Runtime, immediate = false): void => {
  if (target.unavailable || target.starting || target.pendingReads > 0) return;
  if (target.flushFailures === 0 && (immediate || target.queue.length >= FLUSH_BATCH_SIZE)) {
    void flush(target);
    return;
  }
  if (target.flushTimer !== undefined) return;
  target.flushTimer = window.setTimeout(
    () => {
      target.flushTimer = undefined;
      void flush(target);
    },
    // Each retry after a failed write waits twice as long as the previous one.
    target.flushFailures > 0
      ? FLUSH_RETRY_DELAY_MS * 2 ** (target.flushFailures - 1)
      : FLUSH_INTERVAL_MS
  );
};

export const recordDeepTraceEvent = (
  name: string,
  data?: DeepTraceData,
  options: { flush?: boolean } = {}
): void => {
  const target = runtime;
  const normalizedName = safeEventName(name);
  if (!target || !target.enabled || target.disposed || !normalizedName) {
    return;
  }

  target.sequence += 1;
  const normalizedData = safeData(normalizedName, data);
  const event: DeepTraceEvent = {
    schemaVersion: DEEP_TRACE_SCHEMA_VERSION,
    sessionId: target.sessionId,
    sequence: target.sequence,
    at: Date.now(),
    monotonicMs: roundMetric(nowMonotonic()),
    name: normalizedName,
    ...(normalizedData ? { data: normalizedData } : {}),
  };
  const eventBytes = JSON.stringify(event).length;
  const storedEvent: StoredDeepTraceEvent = { ...event, bytes: eventBytes };
  // Retain an independent tail before attempting I/O: even the failed batch
  // and events recorded while an IndexedDB operation hangs remain exportable.
  target.memory.add(storedEvent);
  target.memoryBytes += eventBytes;
  while (target.memory.size > MEMORY_MAX_EVENTS || target.memoryBytes > MEMORY_MAX_BYTES) {
    const oldest = target.memory.values().next().value!;
    target.memory.delete(oldest);
    target.memoryBytes -= oldest.bytes;
    target.droppedMemoryEvents += 1;
  }
  if (target.unavailable) return;
  while (
    target.queue.length > 0 &&
    (target.queue.length >= DEEP_TRACE_MAX_PENDING_EVENTS ||
      target.queueBytes + eventBytes > DEEP_TRACE_MAX_PENDING_BYTES)
  ) {
    const dropped = target.queue.shift();
    if (dropped) {
      target.queueBytes = Math.max(0, target.queueBytes - dropped.bytes);
      target.droppedQueueEvents += 1;
    }
  }
  if (
    target.queue.length >= DEEP_TRACE_MAX_PENDING_EVENTS ||
    target.queueBytes + eventBytes > DEEP_TRACE_MAX_PENDING_BYTES
  ) {
    target.droppedQueueEvents += 1;
  } else {
    target.queue.push(storedEvent);
    target.queueBytes += eventBytes;
  }
  scheduleFlush(target, options.flush);
};

/** Cheap check for callers that would otherwise prepare events nobody records. */
export const isDeepTraceRecording = (): boolean =>
  !!runtime && runtime.enabled && !runtime.disposed;

/** Measures a synchronous hot path when deep trace is active, recording passes >= 16 ms. */
export const measureDeepTracePhase = <T>(
  phase: DeepTracePhaseName,
  fn: () => T,
  details?: Readonly<Record<string, number>>
): T => {
  if (!isDeepTraceRecording()) return fn();
  const startedAt = nowMonotonic();
  try {
    return fn();
  } finally {
    const durationMs = nowMonotonic() - startedAt;
    if (durationMs >= SLOW_PHASE_THRESHOLD_MS) {
      const receiptMs = details?.receipt_ms;
      const presentationMs = details?.presentation_ms;
      recordDeepTraceEvent(DEEP_TRACE_PHASE_EVENTS[phase], {
        ...details,
        ...(receiptMs === undefined ? {} : { receipt_ms: roundMetric(receiptMs) }),
        ...(presentationMs === undefined ? {} : { presentation_ms: roundMetric(presentationMs) }),
        duration_ms: roundMetric(durationMs),
      });
    }
  }
};

export const getDeepTraceEnabled = (
  storage: Storage | undefined = getSafeLocalStorage()
): boolean => {
  try {
    return storage?.getItem(DEEP_TRACE_ENABLED_KEY) === '1';
  } catch {
    return false;
  }
};

export const classifyDeepTraceNetworkRequest = (
  input: RequestInfo | URL
): { category: NetworkCategory; endpointKind?: MatrixEndpointKind } => {
  try {
    const url = new URL(input instanceof Request ? input.url : String(input), document.baseURI);
    // Allow a homeserver base path, but never search for a second marker inside an endpoint.
    const marker = url.pathname.indexOf('/_matrix/');
    const matrix = /^\/_matrix\/(client|media)\/(.*)$/.exec(
      marker < 0 ? '' : url.pathname.slice(marker)
    );
    if (matrix) {
      const versioned =
        /^(?:v\d+|r0|unstable(?:\/org\.matrix\.(?:msc3916|(?:simplified_)?msc3575))?)(\/.*)$/;
      const path = versioned.exec(matrix[2] ?? '')?.[1] ?? '';
      const legacyMedia = matrix[1] === 'media';
      const route = legacyMedia ? `/media${path}` : path;
      const endpointKind =
        MATRIX_ENDPOINTS.find(([, pattern]) => pattern.test(route))?.[0] ?? 'other';
      if (legacyMedia || path.startsWith('/media/')) {
        return { category: 'matrix.media', endpointKind };
      }
      if (endpointKind === 'sync' || endpointKind === 'relations' || endpointKind === 'messages') {
        return { category: `matrix.${endpointKind}`, endpointKind };
      }
      return { category: 'matrix.client', endpointKind };
    }
    return { category: url.origin === window.location.origin ? 'app' : 'external' };
  } catch {
    return { category: 'external' };
  }
};

const getRequestMethod = (input: RequestInfo | URL, init?: RequestInit): string => {
  const value =
    init?.method ??
    (typeof Request === 'function' && input instanceof Request ? input.method : 'GET');
  const method = value.toUpperCase();
  return ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'HEAD'].includes(method)
    ? method.toLowerCase()
    : 'other';
};

const RESIZE_OBSERVER_LOOP_ERROR_CODE = 14;

const getErrorCode = (value: unknown): number => {
  // A DOMException is an Error in browsers, though not in every runtime.
  const isError =
    value instanceof Error || (typeof DOMException === 'function' && value instanceof DOMException);
  const name = isError ? (value as Error).name : typeof value;
  return (
    {
      AbortError: 1,
      AggregateError: 2,
      EvalError: 3,
      RangeError: 4,
      ReferenceError: 5,
      SyntaxError: 6,
      TypeError: 7,
      URIError: 8,
      object: 9,
      string: 10,
      InvalidStateError: 11,
      QuotaExceededError: 12,
      UnknownError: 13,
    }[name] ?? 0
  );
};

/**
 * What a failure did to the Matrix sync store's saved data. 'failed': a save failed, the data is
 * kept and the save is tried again (of the saves that fail in a row, only the first is recorded).
 * 'stopped': a sync batch could not be taken, the data is kept and nothing more is saved.
 * 'degraded': the data is deleted, because the saved sync could not be read, a clear of a
 * room's stored members failed, or the disk was full (code 12). `error_code` is `getErrorCode`'s.
 */
export const recordSyncStoreFailure = (
  outcome: 'failed' | 'stopped' | 'degraded',
  error: unknown
): void =>
  recordDeepTraceEvent(
    `storage.sync_store.${outcome}`,
    { error_code: getErrorCode(error) },
    { flush: true }
  );

/** The replay of the saved sync threw at start; the client went on with what it had replayed. */
export const recordSavedReplayFailure = (error: unknown): void =>
  recordDeepTraceEvent(
    'sync.saved_replay.failed',
    { error_code: getErrorCode(error) },
    { flush: true }
  );

const getSourceCode = (filename: string): number => {
  if (!filename) return 0;
  try {
    return new URL(filename, window.location.origin).origin === window.location.origin ? 1 : 2;
  } catch {
    return 3;
  }
};

const parseStackFrame = (frame: string): RegExpMatchArray | null =>
  frame.match(/^\s*at\s+.*\((.+):(\d+):(\d+)\)\s*$/) ??
  frame.match(/^\s*at\s+(?:async\s+)?(.+):(\d+):(\d+)\s*$/) ??
  frame.match(/^(?:[^@\s:]+|(?:global|module|eval) code)?@(.+):(\d+):(\d+)\s*$/);

const getStackLocation = (stack: string | undefined, skipFrames = 0): DeepTraceData => {
  if (!stack) return {};
  let framesToSkip = skipFrames;
  for (const frame of stack.split('\n')) {
    const match = parseStackFrame(frame);
    if (!match) continue;
    if (framesToSkip > 0) {
      framesToSkip -= 1;
      continue;
    }
    return {
      source_code: getSourceCode(match[1]!),
      line: Number(match[2]),
      column: Number(match[3]),
    };
  }
  return {};
};

const startGlobalCapture = (target: Runtime): void => {
  const removers: Array<() => void> = [];
  const listen = (
    source: EventTarget,
    type: string,
    listener: EventListener,
    options?: AddEventListenerOptions | boolean
  ) => {
    source.addEventListener(type, listener, options);
    removers.push(() => source.removeEventListener(type, listener, options));
  };
  const visibility = () => {
    const state = document.visibilityState === 'visible' ? 'visible' : 'hidden';
    target.lastLoopTick = nowMonotonic();
    recordDeepTraceEvent(`lifecycle.${state}`, undefined, { flush: state === 'hidden' });
  };
  const pageHide = () => recordDeepTraceEvent('lifecycle.pagehide', undefined, { flush: true });
  const pageShow = () => {
    target.lastLoopTick = nowMonotonic();
    recordDeepTraceEvent('lifecycle.pageshow', undefined, { flush: true });
  };
  const online = () => recordDeepTraceEvent('network.online');
  const offline = () => recordDeepTraceEvent('network.offline', undefined, { flush: true });
  const preferenceChanged = (event: StorageEvent) => {
    if (
      event.storageArea === target.storage &&
      (event.key === DEEP_TRACE_ENABLED_KEY || event.key === null) &&
      event.newValue !== '1'
    ) {
      stop(target, true);
    }
  };
  const error = (event: ErrorEvent) =>
    recordDeepTraceEvent(
      'error.global',
      {
        error_code:
          typeof event.message === 'string' && /^ResizeObserver loop\b/i.test(event.message)
            ? RESIZE_OBSERVER_LOOP_ERROR_CODE
            : getErrorCode(event.error),
        source_code: getSourceCode(event.filename),
        line: event.lineno || 0,
        column: event.colno || 0,
      },
      { flush: true }
    );
  const rejection = (event: PromiseRejectionEvent) =>
    recordDeepTraceEvent(
      'error.unhandled_rejection',
      {
        error_code: getErrorCode(event.reason),
        ...getStackLocation(event.reason instanceof Error ? event.reason.stack : undefined),
      },
      { flush: true }
    );
  // A MessagePort loss usually replaces near the 250 ms grace period; long
  // tasks, late timers, and suspension report longer delays.
  const schedulerWakeupReplaced = (event: Event) => {
    const elapsedMs = (event as CustomEvent<{ elapsedMs?: unknown }>).detail?.elapsedMs;
    recordDeepTraceEvent(
      'performance.scheduler_wakeup_replaced',
      typeof elapsedMs === 'number' && Number.isFinite(elapsedMs)
        ? { elapsed_ms: roundMetric(elapsedMs) }
        : undefined,
      { flush: true }
    );
  };
  const pointerDown = (event: PointerEvent) => {
    const action = classifyFlightRecorderAction(event.target);
    setFlightRecorderLastAction(action);
    // Live phone slides mount an explicit shield overlay above the stage to block double-taps.
    const slideActive = !!document.querySelector('[data-swipe-hold-shield]');
    const slideDetails =
      action.kind === 'surface' && action.surface === 'app' && slideActive
        ? {
            phone_slide_shield_hit:
              event.target instanceof Element &&
              event.target.hasAttribute('data-swipe-hold-shield'),
          }
        : undefined;
    const surface =
      action.kind === 'surface' && event.target instanceof Element ? event.target : undefined;
    const conversation = surface && liveElement('[data-conversation-behind-panel]');
    // Own-frame plugin panels have no shared DOM wrapper to sample.
    const panel = surface && liveElement('[data-testid="resizable-plugin-panel"]');
    const appRoot = surface && document.getElementById('root');
    recordDeepTraceEvent(`interaction.pointer.${action.kind}.${action.surface}`, {
      ...slideDetails,
      ...(action.kind === 'control'
        ? { hit_tag: action.hitTag ?? 'other', hit_role: action.hitRole ?? 'other' }
        : undefined),
      ...(surface
        ? {
            hit_tag: surface.localName,
            hit_test_id:
              surface.closest(SURFACE_HIT_TEST_SELECTOR)?.getAttribute('data-testid') ?? null,
            blocking_portal: hasBlockingPortalOverlay(),
            open_overlay: hasOpenOverlay(),
            hit_outside_app_root: appRoot ? !appRoot.contains(surface) : null,
            plugin_panel_open: !!liveElement('[data-plugin-panel-open]'),
            plugin_panel_inert: panel ? !!panel.closest('[inert]') : null,
            conversation_inert: conversation ? !!conversation.closest('[inert]') : null,
            conversation_behind_panel: conversation
              ? conversation.getAttribute('data-conversation-behind-panel') === 'true'
              : null,
          }
        : undefined),
      primary: event.isPrimary,
      pointer_count: event.pointerType === 'touch' ? 1 : 0,
    });
  };

  listen(document, 'visibilitychange', visibility);
  listen(window, 'pagehide', pageHide);
  listen(window, 'pageshow', pageShow);
  listen(window, 'online', online);
  listen(window, 'offline', offline);
  listen(window, 'storage', preferenceChanged as EventListener);
  listen(window, 'error', error as EventListener);
  listen(window, 'unhandledrejection', rejection as EventListener);
  listen(window, SCHEDULER_WAKEUP_REPLACED_EVENT, schedulerWakeupReplaced);
  listen(document, 'pointerdown', pointerDown as EventListener, { capture: true, passive: true });
  target.removeListeners = () => removers.forEach((remove) => remove());
};

export const traceDeepDiagnosticFetch = async (
  baseFetch: typeof globalThis.fetch,
  input: RequestInfo | URL,
  init?: RequestInit
): Promise<Response> => {
  if ((baseFetch as TracedFetch)[TRACED_FETCH]) {
    return baseFetch(input, init);
  }
  const target = runtime;
  if (!target?.enabled || target.disposed) {
    return baseFetch(input, init);
  }

  const { category, endpointKind } = classifyDeepTraceNetworkRequest(input);
  const method = getRequestMethod(input, init);
  requestSequence = (requestSequence + 1) % Number.MAX_SAFE_INTEGER;
  const fields = {
    operation_id: requestSequence,
    ...(endpointKind && { endpoint_kind: endpointKind }),
  };
  const name = `network.${category}.${method}`;
  const sessionId = target.sessionId;
  const startedAt = nowMonotonic();
  recordDeepTraceEvent(`${name}.start`, fields);
  try {
    const response = await baseFetch(input, init);
    if (!target.enabled || target.sessionId !== sessionId) return response;
    const contentLengthHeader = response.headers.get('content-length');
    const contentLength = contentLengthHeader === null ? null : Number(contentLengthHeader);
    recordDeepTraceEvent(`${name}.complete`, {
      ...fields,
      duration_ms: roundMetric(nowMonotonic() - startedAt),
      status: response.status,
      content_bytes:
        contentLength !== null && Number.isFinite(contentLength) ? contentLength : null,
    });
    if (
      endpointKind &&
      response.status >= 400 &&
      (contentLength === null || contentLength <= MAX_MATRIX_ERROR_BYTES) &&
      /^application\/json\s*(?:;|$)/i.test(response.headers.get('content-type') ?? '')
    ) {
      // Observe caller reads without cloning, which leaks tee streams in WebKit.
      let recorded = false;
      const record = (body: unknown): void => {
        if (recorded || typeof body !== 'object' || body === null) return;
        const code: unknown = Object.getOwnPropertyDescriptor(body, 'errcode')?.value;
        if (typeof code !== 'string' || !MATRIX_ERROR_CODES.has(code)) return;
        if (runtime?.sessionId !== sessionId) return;
        recordDeepTraceEvent(`${name}.http_error`, { ...fields, matrix_errcode: code });
        recorded = true;
      };
      const tap = <T>(read: (this: Response) => Promise<T>, onBody: (body: T) => void) =>
        function (this: Response): Promise<T> {
          const result = read.call(this);
          if (this === response) void result.then(onBody, () => undefined).catch(() => undefined);
          return result;
        };
      try {
        response.text = tap(response.text, (text) => {
          if (
            text.length <= MAX_MATRIX_ERROR_BYTES &&
            new TextEncoder().encode(text).byteLength <= MAX_MATRIX_ERROR_BYTES
          ) {
            record(JSON.parse(text));
          }
        });
        response.json = tap<unknown>(response.json, record);
      } catch {
        // Frozen responses remain usable.
      }
    }
    return response;
  } catch (requestError) {
    if (!target.enabled || target.sessionId !== sessionId) throw requestError;
    recordDeepTraceEvent(
      `${name}.error`,
      {
        ...fields,
        duration_ms: roundMetric(nowMonotonic() - startedAt),
      },
      { flush: true }
    );
    throw requestError;
  }
};

const installGlobalFetchCapture = (): void => {
  if (typeof window.fetch !== 'function') return;
  const currentFetch = window.fetch as TracedFetch;
  if (currentFetch[TRACED_FETCH]) return;

  const tracedFetch: TracedFetch = (input, init) =>
    traceDeepDiagnosticFetch(currentFetch, input, init);
  Object.defineProperty(tracedFetch, TRACED_FETCH, { value: true });
  window.fetch = tracedFetch;
};

const decodeRouteSegment = (value: string): string => {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
};

const isSpaceOrRoomSegment = (segment: string | undefined): boolean => {
  if (!segment) return false;
  const decoded = decodeRouteSegment(segment);
  return isRoomId(decoded) || isRoomAlias(decoded);
};

export const classifyDeepTraceRoute = (href: string = window.location.href): string => {
  const { route, hasThreadId } = classifyFlightRecorderRoute(href);
  const fallback = `${route}.${hasThreadId ? 'thread' : 'overview'}`;
  if (hasThreadId || route !== 'space') return fallback;
  const segments = new URL(href, window.location.origin).pathname.split('/').filter(Boolean);
  const [spaceSegment, subSegment, eventSegment] = segments;
  if (!isSpaceOrRoomSegment(spaceSegment)) return fallback;
  if (segments.length === 2 && subSegment?.toLowerCase() === 'threads') return 'space.threads';
  if (
    isSpaceOrRoomSegment(subSegment) &&
    (segments.length === 2 ||
      (segments.length === 3 && isEventId(decodeRouteSegment(eventSegment ?? ''))))
  ) {
    return 'space.room';
  }
  return fallback;
};

const startPerformanceCapture = (target: Runtime): void => {
  target.loafObserver = startLongAnimationFrameCapture((data) => {
    if (runtime !== target || !target.enabled || target.disposed) return;
    recordDeepTraceEvent('performance.long_animation_frame', data);
  });
  target.lastLoopTick = nowMonotonic();
  target.loopTimer = window.setInterval(() => {
    const tick = nowMonotonic();
    if (document.visibilityState === 'visible') {
      const delay = tick - target.lastLoopTick - LOOP_INTERVAL_MS;
      if (delay >= LOOP_STALL_THRESHOLD_MS) {
        recordDeepTraceEvent(
          'performance.event_loop_stall',
          {
            delay_ms: roundMetric(delay),
          },
          { flush: true }
        );
      }
      const routeKey = classifyDeepTraceRoute();
      if (routeKey !== target.lastRoute) {
        target.lastRoute = routeKey;
        recordDeepTraceEvent(`navigation.${routeKey}`, undefined, { flush: true });
      }
    }
    target.lastLoopTick = tick;
  }, LOOP_INTERVAL_MS);
};

const start = (target: Runtime): void => {
  if (target.enabled || target.disposed) return;
  target.enabled = true;
  target.sessionId = createSessionId();
  target.sequence = 0;
  target.lastRoute = undefined;
  startGlobalCapture(target);
  startPerformanceCapture(target);
  recordDeepTraceEvent('trace.session.start', undefined, { flush: true });
  recordDeepTraceEvent(`trace.build.${APP_BUILD_VERSION === 'unknown' ? 'unknown' : 'known'}`);
};

const getRuntimeStatus = (target: Runtime | undefined): DeepTraceRuntimeStatus => {
  if (target?.enabled && target.unavailable) return 'memory-only';
  if (target?.unavailable) return 'unavailable';
  if (target?.starting) return 'starting';
  if (target?.enabled) return 'recording';
  return 'disabled';
};

const notifyStatus = (target: Runtime): void => {
  if (runtime !== target) return;
  const status = getRuntimeStatus(target);
  statusListeners.forEach((listener) => {
    try {
      listener(status);
    } catch {
      // A settings subscriber must not disable diagnostic persistence.
    }
  });
};

export const getDeepTraceRuntimeStatus = (): DeepTraceRuntimeStatus => getRuntimeStatus(runtime);

export const getDeepTraceHealthSnapshot = (): DeepTraceHealthSnapshot => {
  const target = runtime;
  const storage = target?.storage ?? getSafeLocalStorage();
  return {
    status: getRuntimeStatus(target),
    pendingEventCount: target?.queue.length ?? 0,
    pendingBytes: target?.queueBytes ?? 0,
    flushing: target?.flushPromise !== undefined,
    lastFailure: target ? target.lastFailure : readPersistedFailure(storage),
  };
};

export const subscribeDeepTraceStatus = (
  listener: (status: DeepTraceRuntimeStatus) => void
): (() => void) => {
  statusListeners.add(listener);
  listener(getRuntimeStatus(runtime));
  return () => statusListeners.delete(listener);
};

const stopCapture = (target: Runtime): void => {
  target.enabled = false;
  target.starting = false;
  target.removeListeners();
  target.removeListeners = () => undefined;
  if (target.loopTimer !== undefined) window.clearInterval(target.loopTimer);
  target.loopTimer = undefined;
  target.loafObserver?.disconnect();
  target.loafObserver = undefined;
};

const releaseDatabase = (): void => {
  // A delayed open cannot be canceled. Reuse its rejection until it settles rather
  // than queue another open behind it on each export or Clear.
  if (databaseOpen?.delayed) return;
  const released = databaseOpen?.ready;
  databaseOpen = undefined;
  void released?.then((database) => database.close()).catch(() => undefined);
};

const stop = (target: Runtime, clearUnavailable = false): void => {
  const wasStarting = target.starting;
  target.activationSequence += 1;
  if (target.enabled) {
    recordDeepTraceEvent('trace.session.stop', undefined, { flush: true });
  }
  stopCapture(target);
  if (wasStarting) releaseDatabase();
  if (!target.unavailable) void flush(target);
  if (clearUnavailable) target.unavailable = false;
  notifyStatus(target);
};

const markUnavailable = (target: Runtime): void => {
  target.unavailable = true;
  target.starting = false;
  releaseDatabase();
  target.queue.length = 0;
  target.queueBytes = 0;
  target.droppedQueueEvents = 0;
  if (target.flushTimer !== undefined) window.clearTimeout(target.flushTimer);
  target.flushTimer = undefined;
  notifyStatus(target);
};

const verifyDatabaseWritable = async (): Promise<void> => {
  const db = await getDatabase();
  // Not `db.get`: it leaves `tx.done` unobserved, which an aborted read rejects.
  const tx = db.transaction(META_STORE, 'readonly');
  const [current = EMPTY_STATS] = await Promise.all([tx.store.get(STATS_KEY), tx.done]);
  await db.put(
    META_STORE,
    { ...current, droppedEventCount: current.droppedEventCount ?? 0 },
    STATS_KEY
  );
};

const ownsActivation = (target: Runtime, generation: number): boolean =>
  runtime === target && !target.disposed && target.activationSequence === generation;

const preserveAbnormalTraceIfNeeded = async (target: Runtime): Promise<void> => {
  const abnormal = readAbnormalFlightRecorderSession(target.storage);
  if (!abnormal) return;

  const start = Math.min(abnormal.startedAt, abnormal.lastBeatAt) - ABNORMAL_WINDOW_PAD_MS;
  const end = Math.max(abnormal.detectedAt, abnormal.lastBeatAt) + ABNORMAL_WINDOW_PAD_MS;
  const db = await getDatabase();
  // A clean restart with the same crash need not acquire a lock on the live ring.
  const lookup = db.transaction(ABNORMAL_META_STORE, 'readonly');
  const [existing] = await Promise.all([lookup.store.get(ABNORMAL_SNAPSHOT_KEY), lookup.done]);
  if (existing?.abnormalSessionId === abnormal.sessionId) return;

  const tx = db.transaction([EVENT_STORE, ABNORMAL_EVENT_STORE, ABNORMAL_META_STORE], 'readwrite');
  tx.done.catch(() => undefined);
  const meta = tx.objectStore(ABNORMAL_META_STORE);
  // Another tab may have preserved the same crash while this transaction waited.
  if ((await meta.get(ABNORMAL_SNAPSHOT_KEY))?.abnormalSessionId === abnormal.sessionId) {
    await tx.done;
    return;
  }

  // The recorders use independent session IDs. Select by the flight session's time window.
  const matching = (await tx.objectStore(EVENT_STORE).getAll()).filter(
    (event) => event.sessionId !== target.sessionId && event.at >= start && event.at <= end
  );
  let first = matching.length;
  let byteCount = 0;
  while (first > 0 && matching.length - first < DEEP_TRACE_MAX_EVENTS) {
    const { bytes } = matching[first - 1]!;
    if (byteCount + bytes > DEEP_TRACE_MAX_BYTES) break;
    first -= 1;
    byteCount += bytes;
  }
  const retained = matching.slice(first);
  const stats: DeepTraceStats = {
    eventCount: retained.length,
    byteCount,
    droppedEventCount: first,
    oldestAt: retained[0]?.at ?? null,
    newestAt: retained.at(-1)?.at ?? null,
  };
  const events = tx.objectStore(ABNORMAL_EVENT_STORE);
  await Promise.all([
    events.clear(),
    ...retained.map((event) => events.add(event)),
    meta.put(
      { abnormalSessionId: abnormal.sessionId, detectedAt: abnormal.detectedAt, stats },
      ABNORMAL_SNAPSHOT_KEY
    ),
    tx.done,
  ]);
};

const activate = (target: Runtime): Promise<boolean> => {
  if (target.activationPromise && target.starting) return target.activationPromise;
  if (target.enabled && !target.unavailable) return Promise.resolve(true);

  target.unavailable = false;
  target.flushFailures = 0;
  target.starting = true;
  const activationSequence = target.activationSequence + 1;
  target.activationSequence = activationSequence;
  start(target);

  if (typeof indexedDB === 'undefined') {
    notifyStatus(target);
    markUnavailable(target);
    return Promise.resolve(true);
  }

  const preservation = verifyDatabaseWritable()
    .then(() => {
      if (!ownsActivation(target, activationSequence) || !getDeepTraceEnabled(target.storage))
        return;
      return preserveAbnormalTraceIfNeeded(target);
    })
    .finally(() => {
      if (target.preservationPromise === preservation) target.preservationPromise = undefined;
    });
  target.preservationPromise = preservation;
  const activationPromise = (async () => {
    try {
      await preservation;
      if (!ownsActivation(target, activationSequence) || !getDeepTraceEnabled(target.storage)) {
        return false;
      }
      target.starting = false;
      await flush(target);
      if (
        !ownsActivation(target, activationSequence) ||
        !target.enabled ||
        !getDeepTraceEnabled(target.storage)
      ) {
        return false;
      }
      notifyStatus(target);
      return true;
    } catch (error: unknown) {
      if (!ownsActivation(target, activationSequence)) {
        return false;
      }
      retainFailure(target, 'activation', error);
      markUnavailable(target);
      return true;
    }
  })();
  target.activationPromise = activationPromise;
  void activationPromise.finally(() => {
    if (target.activationPromise === activationPromise) target.activationPromise = undefined;
  });
  notifyStatus(target);
  return activationPromise;
};

export const initializeDeepTraceRecorder = (
  storage: Storage | undefined = getSafeLocalStorage()
): (() => void) => {
  if (runtime && !runtime.disposed && runtime.storage === storage) {
    const existing = runtime;
    return () => {
      if (runtime !== existing || existing.disposed) return;
      stop(existing);
      existing.disposed = true;
    };
  }
  if (runtime) {
    stop(runtime);
    runtime.disposed = true;
  }

  const target: Runtime = {
    storage,
    enabled: false,
    unavailable: typeof indexedDB === 'undefined',
    starting: false,
    disposed: false,
    sessionId: createSessionId(),
    sequence: 0,
    queue: [],
    queueBytes: 0,
    droppedQueueEvents: 0,
    flushFailures: 0,
    pendingReads: 0,
    memory: new Set(),
    memoryBytes: 0,
    droppedMemoryEvents: 0,
    activationSequence: 0,
    lastLoopTick: 0,
    lastFailure: readPersistedFailure(storage),
    removeListeners: () => undefined,
  };
  runtime = target;
  installGlobalFetchCapture();
  if (getDeepTraceEnabled(storage)) void activate(target);

  return () => {
    if (runtime !== target || target.disposed) return;
    stop(target);
    target.disposed = true;
  };
};

export const setDeepTraceEnabled = async (
  enabled: boolean,
  storage: Storage | undefined = runtime?.storage ?? getSafeLocalStorage()
): Promise<boolean> => {
  if (!runtime || runtime.disposed) initializeDeepTraceRecorder(storage);
  const target = runtime;
  if (!target) return false;

  if (!enabled) {
    const persisted = removeStorageItemSafe(storage, DEEP_TRACE_ENABLED_KEY);
    stop(target, true);
    return persisted;
  }

  if (!setStorageItemSafe(storage, DEEP_TRACE_ENABLED_KEY, '1')) return false;
  return activate(target);
};

const clearStoredDeepTrace = async (
  db: IDBPDatabase<DeepTraceDB>,
  storage: Storage | undefined,
  target: Runtime | undefined
): Promise<void> => {
  const tx = db.transaction(
    [EVENT_STORE, META_STORE, ABNORMAL_EVENT_STORE, ABNORMAL_META_STORE],
    'readwrite'
  );
  const abnormal = readAbnormalFlightRecorderSession(storage);
  const abnormalMeta = tx.objectStore(ABNORMAL_META_STORE);
  // Mark the current crash handled without keeping its events. The flight recorder
  // still knows about it, but a clean reload must not associate new events with it.
  await Promise.all([
    tx.objectStore(EVENT_STORE).clear(),
    tx.objectStore(META_STORE).put({ ...EMPTY_STATS }, STATS_KEY),
    tx.objectStore(ABNORMAL_EVENT_STORE).clear(),
    abnormal
      ? abnormalMeta.put(
          {
            abnormalSessionId: abnormal.sessionId,
            detectedAt: abnormal.detectedAt,
            stats: EMPTY_STATS,
          },
          ABNORMAL_SNAPSHOT_KEY
        )
      : abnormalMeta.clear(),
    tx.done,
  ]);
  removeStorageItemSafe(storage, DEEP_TRACE_FAILURE_KEY);
  if (target) {
    target.lastFailure = null;
    target.flushFailures = 0;
  }
};

const applyPendingClear = (db: IDBPDatabase<DeepTraceDB>): Promise<void> | undefined => {
  if (clearPromise) return clearPromise;
  const target = runtime;
  const storage = target?.storage ?? getSafeLocalStorage();
  if (!pendingClearInMemory && getStorageItemSafe(storage, PENDING_CLEAR_KEY) !== '1') return;

  // Both collectors and new writes wait here until the deletion commits. Keep the
  // marker on failure so the next connection or page load can retry the wipe.
  clearPromise = clearStoredDeepTrace(db, storage, target)
    .then(() => {
      removeStorageItemSafe(storage, PENDING_CLEAR_KEY);
      pendingClearInMemory = false;
    })
    .catch((error: unknown) => {
      releaseDatabase();
      throw error;
    })
    .finally(() => {
      clearPromise = undefined;
    });
  return clearPromise;
};

export const clearDeepTrace = async (): Promise<void> => {
  const target = runtime;
  const storage = target?.storage ?? getSafeLocalStorage();
  pendingClearInMemory = true;
  setStorageItemSafe(storage, PENDING_CLEAR_KEY, '1');
  if (target) {
    // Clearing affects the memory tail at invocation. Events arriving while
    // persistent deletion waits are new evidence and must survive it.
    target.memory.clear();
    target.memoryBytes = 0;
    target.droppedMemoryEvents = 0;
    target.queue.length = 0;
    target.queueBytes = 0;
    target.droppedQueueEvents = 0;
    if (target.flushTimer !== undefined) window.clearTimeout(target.flushTimer);
    target.flushTimer = undefined;
    // Abandon the drain, even if its completion is lost. IndexedDB orders the wipe
    // after any already queued write transaction, and the abandoned batch cannot retry.
    target.flushPromise = undefined;
  }
  await getDatabase();
};

const waitBrieflyForExport = async (work: Promise<void>): Promise<void> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      work,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, EXPORT_FLUSH_TIMEOUT_MS);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
};

export const readDeepTraceSnapshot = async (): Promise<DeepTraceSnapshot> => {
  const target = runtime;
  if (target) await waitBrieflyForExport(flush(target, true));
  const { stats, events } = await readStoredEvents(target);
  return {
    schemaVersion: DEEP_TRACE_SCHEMA_VERSION,
    enabled: getDeepTraceEnabled(target?.storage),
    status: target?.unavailable ? 'unavailable' : target?.enabled ? 'recording' : 'disabled',
    stats,
    events,
  };
};

export const readAbnormalDeepTraceSnapshot =
  async (): Promise<AbnormalDeepTraceSnapshot | null> => {
    const preservation = runtime?.preservationPromise;
    if (preservation) await waitBrieflyForExport(preservation.catch(() => undefined));
    const db = await getDatabase(openDatabase().readable);
    // The live ring can be stalled in a readwrite transaction; neither of its stores is needed.
    const tx = db.transaction([ABNORMAL_EVENT_STORE, ABNORMAL_META_STORE], 'readonly');
    const [snapshot, stored] = await Promise.all([
      tx.objectStore(ABNORMAL_META_STORE).get(ABNORMAL_SNAPSHOT_KEY),
      tx.objectStore(ABNORMAL_EVENT_STORE).getAll(),
      tx.done,
    ]);
    if (!snapshot || stored.length === 0) return null;
    return {
      ...snapshot,
      schemaVersion: DEEP_TRACE_SCHEMA_VERSION,
      status: 'available',
      events: stored.map(({ bytes: _bytes, ...event }) => event),
    };
  };

/** No storage access: exports keep this tail even when either collector stalls. */
export const readDeepTraceMemorySnapshot = (): DeepTraceSnapshot & { storage: 'memory' } => {
  const target = runtime;
  const events = Array.from(target?.memory ?? [], ({ bytes: _bytes, ...event }) => ({
    ...event,
    ...(event.data ? { data: { ...event.data } } : {}),
  }));
  return {
    schemaVersion: DEEP_TRACE_SCHEMA_VERSION,
    storage: 'memory',
    enabled: getDeepTraceEnabled(target?.storage),
    status: getRuntimeStatus(target),
    stats: {
      eventCount: events.length,
      byteCount: target?.memoryBytes ?? 0,
      droppedEventCount: target?.droppedMemoryEvents ?? 0,
      oldestAt: events[0]?.at ?? null,
      newestAt: events.at(-1)?.at ?? null,
    },
    events,
  };
};
