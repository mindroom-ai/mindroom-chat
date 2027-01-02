import { openDB, type DBSchema, type IDBPDatabase, type IDBPTransaction } from 'idb';
import { hasOpenOverlay } from '../lib/openOverlay';
import { hasBlockingPortalOverlay } from '../lib/portalOverlay';
import { APP_BUILD_VERSION } from '../config/appVersion';
import { isEventId, isRoomAlias, isRoomId } from '../lib/matrixIds';
import { isTextEditor } from '../lib/textEditor';
import {
  FINISHED_WORK_CONTACT_EVENT,
  readFinishedWorkContact,
  sanitizeFinishedWorkContact,
} from './deepTraceFinishedWork';
import { LOAF_INVOKER_TYPES, startLongAnimationFrameCapture } from './deepTraceLoaf';
import { REACT_DEPTH_EVENT, startReactDepthCapture } from './deepTraceReact';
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
import { clearNativeDeepTraceSamples } from './nativeDiagnosticsBridge';

export const DEEP_TRACE_SCHEMA_VERSION = 1;
export const DEEP_TRACE_ENABLED_KEY = 'mindroom.diagnostics.deepTrace.enabled.v1';
export const DEEP_TRACE_FAILURE_KEY = 'mindroom.diagnostics.deepTrace.failure.v1';
export const DEEP_TRACE_DB_NAME = 'mindroom-diagnostics-deep-trace-v1';
export const DEEP_TRACE_ABNORMAL_DB_NAME = 'mindroom-diagnostics-deep-trace-abnormal-v1';
export const DEEP_TRACE_MAX_EVENTS = 5_000;
export const DEEP_TRACE_MAX_BYTES = 2 * 1024 * 1024;
export const DEEP_TRACE_MAX_PENDING_EVENTS = 250;
export const DEEP_TRACE_MAX_PENDING_BYTES = 256 * 1024;
const MEMORY_MAX_EVENTS = 1_000;
const MEMORY_MAX_BYTES = 256 * 1024;
const MAX_GLOBAL_ERROR_FRAMES = 6;
const MAX_GLOBAL_ERROR_STACK_CHARS = 16 * 1024;
// Keep the generic metadata allowance and fit each declared thread metric plus trace_id.
const MAX_DATA_FIELDS = Math.max(
  16,
  ...Object.values(THREAD_TRACE_PHASES).map(([, fields]) => fields.length + 1)
);

const DEEP_TRACE_DB_VERSION = 1;
const DEEP_TRACE_ABNORMAL_DB_VERSION = 1;
const EVENT_STORE = 'events';
const META_STORE = 'meta';
const STATS_KEY = 'stats';
const ABNORMAL_SNAPSHOT_KEY = 'snapshot';
const FLUSH_INTERVAL_MS = 500;
const FLUSH_BATCH_SIZE = 50;
const FLUSH_RETRY_DELAY_MS = 1_000;
const EXPORT_FLUSH_TIMEOUT_MS = 1_000;
const ABNORMAL_CLEAR_TIMEOUT_MS = 5_000;
const IDB_OPERATION_TIMEOUT_MS = ABNORMAL_CLEAR_TIMEOUT_MS * 2;
const MAX_FLUSH_RETRIES = 3;
const LOOP_INTERVAL_MS = 1_000;
const LOOP_STALL_THRESHOLD_MS = 250;
const SLOW_PHASE_THRESHOLD_MS = 16;

const DEEP_TRACE_PHASE_EVENTS = {
  'allThreads.restore': 'performance.phase.all_threads_restore',
  'allThreads.search': 'performance.phase.all_threads_search',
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
  ['send_to_device', /^\/sendToDevice\/[^/]+\/[^/]+\/?$/],
  ['messages', /^\/rooms\/[^/]+\/messages\/?$/],
  ['threads', /^\/rooms\/[^/]+\/threads\/?$/],
  ['members', /^\/rooms\/[^/]+\/(?:members|joined_members)\/?$/],
  ['typing', /^\/rooms\/[^/]+\/typing\/[^/]+\/?$/],
  ['account_data', /^\/user\/[^/]+(?:\/rooms\/[^/]+)?\/account_data\/[^/]+\/?$/],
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
}

interface AbnormalDeepTraceDB extends DBSchema {
  events: DeepTraceDB['events'];
  meta: {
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
  preservationPromise?: Promise<void>;
  activationPromise?: Promise<boolean>;
  activationSequence: number;
  starting: boolean;
  loopTimer?: number;
  loafObserver?: PerformanceObserver;
  reactDepth?: ReturnType<typeof startReactDepthCapture>;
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

type DatabaseOpening = {
  promise: Promise<IDBPDatabase<DeepTraceDB>>;
  close: () => void;
  beforeClose: Set<(db: IDBPDatabase<DeepTraceDB>) => Promise<void>>;
  pendingReads: number;
};
type AbnormalDatabasePromise = Promise<IDBPDatabase<AbnormalDeepTraceDB>>;

let databaseOpening: DatabaseOpening | undefined;
let liveWriteSequence = 0;
let syncSaveTraceEpoch = 0;
let abnormalDatabasePromise: AbnormalDatabasePromise | undefined;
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
  'TimeoutError',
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

const KEYBOARD_TRACE_EVENTS = {
  keyboardWillShow: 'keyboard.will_show',
  keyboardDidShow: 'keyboard.did_show',
  keyboardWillHide: 'keyboard.will_hide',
  keyboardDidHide: 'keyboard.did_hide',
} as const;

export const readKeyboardTraceSnapshot = (doc: Document) => ({
  layout_height: doc.defaultView?.innerHeight ?? doc.documentElement.clientHeight,
  editor_focused: isTextEditor(doc.activeElement),
});

// Keep the synchronous V8 probe out of web and mobile bundles.
const TRACE_REACT =
  import.meta.env?.VITE_MINDROOM_DESKTOP === '1' || import.meta.env?.MODE === 'test';
const STATIC_EVENT_NAMES = new Set([
  'all_threads.rows_corrected',
  'calls.agent_camera.interrupted',
  'calls.agent_camera.recovered',
  'calls.meeting.manual_verification_failed',
  ...Object.values(THREAD_TRACE_PHASES).map(([name]) => name),
  'dictation.start.browser.mic_settled',
  'dictation.start.browser.mic_start',
  'dictation.start.browser.setup',
  'dictation.start.browser.worklet_settled',
  'dictation.start.browser.worklet_start',
  'dictation.start.capture_request',
  'dictation.start.click',
  'dictation.start.failed',
  'dictation.start.first_pcm_frame',
  'dictation.start.native.bridge_ready',
  'dictation.start.native.bridge_start',
  'dictation.start.recording_ready',
  'error.global',
  'error.unhandled_rejection',
  FINISHED_WORK_CONTACT_EVENT,
  ...Object.values(KEYBOARD_TRACE_EVENTS),
  'lifecycle.hidden',
  'lifecycle.pagehide',
  'lifecycle.pageshow',
  'lifecycle.visible',
  'memory.media',
  'memory.sample',
  'navigation.phone_slide.back.handoff_start',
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
  'storage.sync_store.saved',
  'storage.sync_store.stopped',
  'sync.saved_replay.failed',
  'trace.build.known',
  'trace.build.unknown',
  'trace.session.start',
  'trace.session.stop',
  'voice.capture.stop_timeout',
]);
if (TRACE_REACT) STATIC_EVENT_NAMES.add(REACT_DEPTH_EVENT);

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
  /^calls\.agent_camera\.stopped\.(binding_or_publication|hidden|input_error|peer_refusal|permission|stop|timeout)$/,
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
  if (name === FINISHED_WORK_CONTACT_EVENT) return sanitizeFinishedWorkContact(value);

  if (TRACE_REACT && name === REACT_DEPTH_EVENT) {
    // Only the depth, build discriminator and twelve script/line/column triples.
    const fields = Object.entries(value).filter(
      ([key, item]) =>
        /^(depth|build|(script|line|column)_([0-9]|1[01]))$/.test(key) && Number.isSafeInteger(item)
    );
    return fields.length ? Object.fromEntries(fields) : undefined;
  }
  const entries = Object.entries(value)
    .filter(([key, item]) => {
      if (!/^[a-z][a-z0-9_]{0,39}$/.test(key)) return false;
      if (key === 'layout_height') return typeof item === 'number' && Number.isFinite(item);
      if (key === 'editor_focused') return typeof item === 'boolean';
      if (name.startsWith('keyboard.')) return false;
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
    // The retained SDK/cache gauges share the existing sample event.
    .slice(0, name === 'memory.sample' ? Math.max(18, MAX_DATA_FIELDS) : MAX_DATA_FIELDS);
  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
};

const createDeepTraceStores = (
  db: IDBPDatabase<DeepTraceDB> | IDBPDatabase<AbnormalDeepTraceDB>
) => {
  if (!db.objectStoreNames.contains(EVENT_STORE)) {
    db.createObjectStore(EVENT_STORE, { autoIncrement: true });
  }
  if (!db.objectStoreNames.contains(META_STORE)) db.createObjectStore(META_STORE);
};

type AbortableTransaction = { abort?: () => void };

const abortTransaction = (tx?: AbortableTransaction): boolean => {
  if (!tx) return true;
  try {
    if (!tx.abort) return false;
    tx.abort();
    return true;
  } catch {
    // The transaction might have already committed.
    return false;
  }
};

const isErrorName = (error: unknown, name: string): boolean =>
  (error instanceof DOMException || error instanceof Error) && error.name === name;

const timeoutError = (label: string): DOMException =>
  new DOMException(`Deep trace ${label} timed out`, 'TimeoutError');

const withIdbTimeout = <T>(work: Promise<T>, label: string, onTimeout: () => void): Promise<T> =>
  new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      try {
        onTimeout();
      } finally {
        reject(timeoutError(label));
      }
    }, IDB_OPERATION_TIMEOUT_MS);
    void work.then(resolve, reject).finally(() => clearTimeout(timer));
  });

const openDatabase = (): DatabaseOpening => {
  const rawPromise = openDB<DeepTraceDB>(DEEP_TRACE_DB_NAME, DEEP_TRACE_DB_VERSION, {
    upgrade: createDeepTraceStores,
    blocking: () => releaseDatabase(opening),
  });
  const promise = withIdbTimeout(
    rawPromise.catch((error: unknown) => {
      releaseDatabase(opening);
      throw error;
    }),
    'database open',
    () => releaseDatabase(opening)
  );
  const opening: DatabaseOpening = {
    promise,
    pendingReads: 0,
    beforeClose: new Set(),
    close: () => {
      void rawPromise
        .then(async (db) => {
          try {
            for (const work of opening.beforeClose) await work(db).catch(() => undefined);
          } finally {
            db.close();
          }
        })
        .catch(() => undefined);
    },
  };
  void promise.catch(() => undefined);
  return opening;
};

const getDatabase = (): DatabaseOpening => (databaseOpening ??= openDatabase());

const hasPendingReads = (): boolean => (databaseOpening?.pendingReads ?? 0) > 0;

const getAbnormalDatabase = (): AbnormalDatabasePromise => {
  if (abnormalDatabasePromise) return abnormalDatabasePromise;
  // Background archive writes and wipes still need to finish after an export stops waiting.
  const promise = openDB<AbnormalDeepTraceDB>(
    DEEP_TRACE_ABNORMAL_DB_NAME,
    DEEP_TRACE_ABNORMAL_DB_VERSION,
    {
      upgrade: createDeepTraceStores,
      blocking: () => releaseAbnormalDatabase(promise),
    }
  );
  abnormalDatabasePromise = promise;
  void promise.catch(() => {
    if (abnormalDatabasePromise === promise) abnormalDatabasePromise = undefined;
  });
  return promise;
};

const assertCurrentOpening = (opening: object, current: object | undefined): void => {
  if (opening !== current)
    throw new DOMException('Deep trace database was released', 'InvalidStateError');
};

const TRACE_STORES = [EVENT_STORE, META_STORE] as const;
const hasQueuedEvents = (target: Runtime): boolean =>
  target.queue.length > 0 || target.droppedQueueEvents > 0;

const appendStoredEvents = (
  opening: DatabaseOpening,
  events: StoredDeepTraceEvent[],
  droppedEventCount: number,
  isCurrent: () => boolean,
  onUncertainCommit: () => void
): Promise<void> => {
  let tx: IDBPTransaction<DeepTraceDB, typeof TRACE_STORES, 'readwrite'> | undefined;
  let timedOut = false;
  const isActive = () => !timedOut && isCurrent();
  const work = async () => {
    try {
      const db = await opening.promise;
      if (!isActive()) return;
      assertCurrentOpening(opening, databaseOpening);
      liveWriteSequence += 1;
      tx = db.transaction(TRACE_STORES, 'readwrite');
      // A failed request can skip the await below, but done still rejects with it.
      void tx.done.catch(() => undefined);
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
    } finally {
      if (!timedOut && !isCurrent()) abortTransaction(tx);
    }
  };
  return withIdbTimeout(work(), 'flush', () => {
    timedOut = true;
    if (!abortTransaction(tx)) onUncertainCommit();
    releaseDatabase(opening);
  });
};

const readStoredEvents = async () => {
  for (let attempt = 0; ; attempt += 1) {
    const allowRetry = attempt === 0;
    const reusedOpening = databaseOpening !== undefined;
    const opening = getDatabase();
    opening.pendingReads += 1;
    let reading;
    let tx;
    let retrying = false;
    try {
      const db = await opening.promise;
      assertCurrentOpening(opening, databaseOpening);
      tx = db.transaction(TRACE_STORES, 'readonly');
      void tx.done.catch(() => undefined);
      reading = Promise.all([
        tx.objectStore(EVENT_STORE).getAll(),
        tx.objectStore(META_STORE).get(STATS_KEY),
        tx.done,
      ]);
    } catch (error) {
      releaseDatabase(opening);
      retrying =
        allowRetry &&
        (isErrorName(error, 'InvalidStateError') ||
          (reusedOpening && isErrorName(error, 'TimeoutError')));
      if (!retrying) throw error;
      continue;
    } finally {
      // Once the read is queued, IndexedDB orders it before subsequent writes.
      opening.pendingReads -= 1;
      const target = runtime;
      if (!retrying && target && hasQueuedEvents(target)) scheduleFlush(target);
    }
    try {
      const [stored, storedStats] = await withIdbTimeout(reading, 'read', () => {
        abortTransaction(tx);
        releaseDatabase(opening);
      });
      return {
        stats: { ...EMPTY_STATS, ...storedStats },
        events: stored.map(({ bytes: _bytes, ...event }) => event),
      };
    } catch (error) {
      releaseDatabase(opening);
      if (!allowRetry || !isErrorName(error, 'InvalidStateError')) throw error;
    }
  }
};

const flush = async (target: Runtime, force = () => false): Promise<void> => {
  if (hasPendingReads()) return;
  const waitedForDrain = target.flushPromise !== undefined;
  while (target.flushPromise) {
    await target.flushPromise;
  }
  if (hasPendingReads()) return;
  if (target.flushTimer !== undefined) {
    // Only an export still waiting can skip a retry scheduled by the drain it joined.
    if (waitedForDrain && target.flushFailures > 0 && !force()) return;
    window.clearTimeout(target.flushTimer);
    target.flushTimer = undefined;
  }
  if (!hasQueuedEvents(target) || target.unavailable || target.starting) return;

  const flushSequence = target.activationSequence;
  let opening: DatabaseOpening | undefined;
  let retry = false;
  let batch: StoredDeepTraceEvent[] = [];
  let batchRolledBack = true;
  let batchBytes = 0;
  let droppedEventCount = 0;
  const isCurrent = (): boolean => target.flushPromise === drain;
  const drain = (async () => {
    while (
      hasQueuedEvents(target) &&
      !target.unavailable &&
      !hasPendingReads() &&
      target.activationSequence === flushSequence
    ) {
      batch = target.queue.splice(0, FLUSH_BATCH_SIZE);
      batchBytes = batch.reduce((total, event) => total + event.bytes, 0);
      target.queueBytes = Math.max(0, target.queueBytes - batchBytes);
      droppedEventCount = target.droppedQueueEvents;
      target.droppedQueueEvents = 0;
      batchRolledBack = true;
      opening = getDatabase();
      await appendStoredEvents(opening, batch, droppedEventCount, isCurrent, () => {
        batchRolledBack = false;
      });
      if (!isCurrent()) return;
      target.flushFailures = 0;
    }
  })().catch((error: unknown) => {
    if (!isCurrent()) return;
    if (runtime !== target || target.disposed || target.activationSequence !== flushSequence) {
      return;
    }
    if (opening) releaseDatabase(opening);
    // A final stop-marker write can fail after opt-out; don't revive failure updates.
    if (!target.enabled) return;
    retainFailure(target, 'flush', error);
    target.flushFailures += 1;
    if (target.flushFailures > MAX_FLUSH_RETRIES) {
      markUnavailable(target);
      return;
    }
    // A timed-out transaction that could not be aborted may already have committed.
    // Leave that batch in the memory tail and retry only work that is safe to replay.
    if (batchRolledBack) {
      target.queue.unshift(...batch);
      target.queueBytes += batchBytes;
      target.droppedQueueEvents += droppedEventCount;
    }
    retry = hasQueuedEvents(target);
  });
  target.flushPromise = drain;
  await drain;
  if (!isCurrent()) return;
  target.flushPromise = undefined;
  if (retry || (target.flushFailures === 0 && hasQueuedEvents(target))) scheduleFlush(target);
};

const scheduleFlush = (target: Runtime, immediate = false): void => {
  if (target.unavailable || target.starting || target.flushPromise || hasPendingReads()) return;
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

const captureEvent = (
  target: Runtime | undefined,
  name: string,
  data?: DeepTraceData,
  immediate?: boolean
): StoredDeepTraceEvent | undefined => {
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
  if (target.unavailable) return storedEvent;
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
  scheduleFlush(target, immediate);
  return storedEvent;
};

export const recordDeepTraceEvent = (
  name: string,
  data?: DeepTraceData,
  options: { flush?: boolean } = {}
): void => {
  captureEvent(runtime, name, data, options.flush);
};

/** Cheap check for callers that would otherwise prepare events nobody records. */
export const isDeepTraceRecording = (): boolean =>
  !!runtime && runtime.enabled && !runtime.disposed;

/** Starts a possibly async phase; undefined when not recording. Finishing records passes >= 16 ms. */
export const startDeepTracePhase = (phase: DeepTracePhaseName) => {
  if (!isDeepTraceRecording()) return undefined;
  const startedAt = nowMonotonic();
  return (details?: Readonly<Record<string, number>>) => {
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
  };
};

/** Measures a synchronous hot path when deep trace is active, recording passes >= 16 ms. */
export const measureDeepTracePhase = <T>(
  phase: DeepTracePhaseName,
  fn: () => T,
  details?: Readonly<Record<string, number>>
): T => {
  const finish = startDeepTracePhase(phase);
  if (!finish) return fn();
  try {
    return fn();
  } finally {
    finish(details);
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
      const msc3856Route = /^unstable\/org\.matrix\.msc3856(\/.*)$/.exec(matrix[2] ?? '')?.[1];
      const endpointKind =
        MATRIX_ENDPOINTS.find(([kind, pattern]) =>
          pattern.test(kind === 'threads' && !legacyMedia ? (msc3856Route ?? route) : route)
        )?.[0] ?? 'other';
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

/** Capture only commits begun in this trace, with settlement measured after synchronous enqueue. */
export const startSyncStoreSaveTrace = () => {
  if (!isDeepTraceRecording()) return undefined;
  const epoch = syncSaveTraceEpoch;
  return (constructionMs: number, enqueueMs: number, settlementMs: number, joinedRooms: number) => {
    if (epoch !== syncSaveTraceEpoch) return;
    recordDeepTraceEvent('storage.sync_store.saved', {
      construction_ms: roundMetric(constructionMs),
      enqueue_ms: roundMetric(enqueueMs),
      settlement_ms: roundMetric(settlementMs),
      joined_rooms: joinedRooms,
    });
  };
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

const JSC_STACK_FRAME =
  /^(?:[^@\s:]+|(?:global|module|eval) code)?@(?:(\S+):(\d+):(\d+)|\[native code\])$/;

const getGlobalErrorCallSites = (event: ErrorEvent, error: unknown): DeepTraceData => {
  if (!(event instanceof ErrorEvent) || !event.isTrusted || !(error instanceof Error)) return {};
  try {
    // Check a fresh stack first: V8 includes the error message, which can imitate frames.
    const probe = new Error('Deep trace stack probe').stack;
    if (typeof probe !== 'string' || probe.length > MAX_GLOBAL_ERROR_STACK_CHARS) return {};
    if (JSC_STACK_FRAME.exec(probe.split('\n', 1)[0] ?? '')?.[1] !== import.meta.url) return {};

    const stack: unknown = error.stack;
    if (typeof stack !== 'string' || stack.length > MAX_GLOBAL_ERROR_STACK_CHARS) return {};
    const data: DeepTraceData = {};
    let index = 0;
    for (const frame of stack.split('\n')) {
      const match = JSC_STACK_FRAME.exec(frame);
      if (!match) return {};
      const [, url, lineText, columnText] = match;
      if (!url) continue; // Native frame.
      const line = Number(lineText);
      const column = Number(columnText);
      if (!Number.isSafeInteger(line) || line < 1 || !Number.isSafeInteger(column) || column < 1) {
        return {};
      }
      // Validate the full stack even after collecting six pairs for the recorder's module.
      if (url !== import.meta.url || index === MAX_GLOBAL_ERROR_FRAMES) continue;
      index += 1;
      data[`frame_${index}_line`] = line;
      data[`frame_${index}_column`] = column;
    }
    return data;
  } catch {
    // Leave the original error fields intact if stack access fails.
    return {};
  }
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
  let awaitingForeground = document.visibilityState !== 'visible';
  const lifecycle = (state: 'visible' | 'hidden' | 'pagehide' | 'pageshow') => {
    if (state !== 'pagehide') target.lastLoopTick = nowMonotonic();
    const event = captureEvent(target, `lifecycle.${state}`, undefined, state !== 'visible');
    if (state === 'pagehide' || document.visibilityState !== 'visible') {
      awaitingForeground = true;
    } else if (awaitingForeground) {
      awaitingForeground = false;
      if (event) recoverPersistence(target, event);
    }
  };
  const visibility = () => lifecycle(document.visibilityState === 'visible' ? 'visible' : 'hidden');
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
  const error = (event: ErrorEvent) => {
    if (!isDeepTraceRecording()) return;
    const thrown: unknown = event.error;
    recordDeepTraceEvent(
      'error.global',
      {
        error_code:
          typeof event.message === 'string' && /^ResizeObserver loop\b/i.test(event.message)
            ? RESIZE_OBSERVER_LOOP_ERROR_CODE
            : getErrorCode(thrown),
        source_code: getSourceCode(event.filename),
        line: event.lineno || 0,
        column: event.colno || 0,
        ...getGlobalErrorCallSites(event, thrown),
      },
      { flush: true }
    );
  };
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
      ...readKeyboardTraceSnapshot(document),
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
    if (action.surface === 'timeline' && event.target instanceof Element) {
      const contact = readFinishedWorkContact(event.target);
      if (contact) recordDeepTraceEvent(FINISHED_WORK_CONTACT_EVENT, contact);
    }
  };

  for (const [type, name] of Object.entries(KEYBOARD_TRACE_EVENTS)) {
    // Capacitor dispatches these on window. Do not read the native event payload.
    listen(window, type, () => recordDeepTraceEvent(name, readKeyboardTraceSnapshot(document)));
  }
  listen(document, 'visibilitychange', visibility);
  listen(window, 'pagehide', () => lifecycle('pagehide'));
  listen(window, 'pageshow', () => lifecycle('pageshow'));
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
  if (TRACE_REACT) {
    target.reactDepth = startReactDepthCapture((data, flush) => {
      captureEvent(target, REACT_DEPTH_EVENT, data, flush);
    });
  }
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
  if (TRACE_REACT) {
    target.reactDepth?.stop();
    target.reactDepth = undefined;
  }
};

const releaseDatabase = (opening = databaseOpening): void => {
  if (databaseOpening !== opening) return;
  databaseOpening = undefined;
  opening?.close();
};

const releaseAbnormalDatabase = (opening = abnormalDatabasePromise): void => {
  if (abnormalDatabasePromise !== opening) return;
  abnormalDatabasePromise = undefined;
  void opening?.then((db) => db.close()).catch(() => undefined);
};

const withAbnormalDatabase = async <T>(
  operation: (db: IDBPDatabase<AbnormalDeepTraceDB>) => Promise<T>,
  {
    canRetry = () => true,
    getOpening = getAbnormalDatabase,
  }: { canRetry?: () => boolean; getOpening?: () => AbnormalDatabasePromise } = {}
): Promise<T> => {
  for (let attempt = 0; ; attempt += 1) {
    const opening = getOpening();
    try {
      const db = await opening;
      assertCurrentOpening(opening, abnormalDatabasePromise);
      return await operation(db);
    } catch (error) {
      releaseAbnormalDatabase(opening);
      if (attempt !== 0 || !isErrorName(error, 'InvalidStateError') || !canRetry()) throw error;
    }
  }
};

const stop = (target: Runtime, clearUnavailable = false): void => {
  const wasStarting = target.starting;
  target.activationSequence += 1;
  syncSaveTraceEpoch += 1;
  if (target.enabled) {
    recordDeepTraceEvent('trace.session.stop', undefined, { flush: true });
  }
  stopCapture(target);
  if (wasStarting) {
    releaseDatabase();
    releaseAbnormalDatabase();
  }
  if (!target.unavailable) void flush(target);
  else if (target.flushPromise) {
    target.flushPromise = undefined;
    releaseDatabase();
  }
  if (clearUnavailable) target.unavailable = false;
  notifyStatus(target);
};

const markUnavailable = (target: Runtime): void => {
  target.unavailable = true;
  target.starting = false;
  target.queue.length = 0;
  target.queueBytes = 0;
  target.droppedQueueEvents = 0;
  if (target.flushTimer !== undefined) window.clearTimeout(target.flushTimer);
  target.flushTimer = undefined;
  notifyStatus(target);
};

const verifyDatabaseWritable = async () => {
  for (let attempt = 0; ; attempt += 1) {
    const reusedOpening = databaseOpening !== undefined;
    const opening = getDatabase();
    try {
      const db = await opening.promise;
      assertCurrentOpening(opening, databaseOpening);
      // Clear must order before or after this whole probe, not between the read and put.
      const tx = db.transaction(META_STORE, 'readwrite');
      void tx.done.catch(() => undefined);
      const normalizeStats = async () => {
        const current = (await tx.store.get(STATS_KEY)) ?? EMPTY_STATS;
        const stats = { ...current, droppedEventCount: current.droppedEventCount ?? 0 };
        await Promise.all([tx.store.put(stats, STATS_KEY), tx.done]);
      };
      await withIdbTimeout(normalizeStats(), 'activation', () => {
        abortTransaction(tx);
        releaseDatabase(opening);
      });
      assertCurrentOpening(opening, databaseOpening);
      return { db, opening };
    } catch (error) {
      releaseDatabase(opening);
      if (
        attempt !== 0 ||
        !reusedOpening ||
        !(isErrorName(error, 'InvalidStateError') || isErrorName(error, 'TimeoutError'))
      ) {
        throw error;
      }
    }
  }
};

const ownsActivation = (target: Runtime, generation: number): boolean =>
  runtime === target && !target.disposed && target.activationSequence === generation;

const recoverPersistence = (target: Runtime, event: StoredDeepTraceEvent): void => {
  if (!target.unavailable || target.flushFailures <= MAX_FLUSH_RETRIES || target.flushPromise)
    return;
  // Stop and Clear both abandon the flush slot, even if the transaction has not settled.
  const isCurrent = (): boolean => target.flushPromise === recovery;
  const canProbe = (): boolean => isCurrent() && getDeepTraceEnabled(target.storage);
  const recovery = Promise.resolve()
    .then(async () => {
      if (!canProbe()) return;
      let opening: DatabaseOpening | undefined;
      let tx: IDBPTransaction<DeepTraceDB, typeof TRACE_STORES, 'readwrite'> | undefined;
      let timedOut = false;
      const probe = async (opening: DatabaseOpening): Promise<boolean> => {
        const db = await opening.promise;
        // Let reads that joined the same pending open queue first.
        if (opening.pendingReads > 0) await Promise.resolve();
        if (timedOut || !canProbe()) return false;
        assertCurrentOpening(opening, databaseOpening);
        // Exercise both live stores without leaving a row or changing stats.
        tx = db.transaction(TRACE_STORES, 'readwrite');
        void tx.done.catch(() => undefined);
        const events = tx.objectStore(EVENT_STORE);
        const meta = tx.objectStore(META_STORE);
        const stats = await meta.get(STATS_KEY);
        const key = await events.add(event);
        await meta.put(stats === undefined ? EMPTY_STATS : stats, STATS_KEY);
        await events.delete(key);
        if (stats === undefined) await meta.delete(STATS_KEY);
        await tx.done;
        return true;
      };
      try {
        const reusedOpening = databaseOpening !== undefined;
        opening = getDatabase();
        const work = probe(opening).catch((error: unknown) => {
          // Retry a stale cached handle once, before any transaction has started.
          if (!reusedOpening || tx || !isErrorName(error, 'InvalidStateError')) throw error;
          if (timedOut || !canProbe()) return false;
          releaseDatabase(opening);
          opening = getDatabase();
          return probe(opening);
        });
        const committed = await withIdbTimeout(work, 'flush', () => {
          timedOut = true;
        });
        if (!committed || !canProbe()) return;
      } catch (error: unknown) {
        // A synchronous request failure does not auto-abort earlier writes.
        abortTransaction(tx);
        if (!isCurrent()) return;
        if (opening) releaseDatabase(opening);
        if (getDeepTraceEnabled(target.storage)) retainFailure(target, 'flush', error);
        return;
      }
      target.unavailable = false;
      target.flushFailures = 0;
      target.flushPromise = undefined;
      notifyStatus(target);
    })
    .finally(() => {
      if (target.flushPromise === recovery) target.flushPromise = undefined;
    });
  target.flushPromise = recovery;
};

const replaceAbnormalTrace = async (
  tx: IDBPTransaction<AbnormalDeepTraceDB, typeof TRACE_STORES, 'readwrite'>,
  snapshot?: AbnormalTraceMeta,
  retained: StoredDeepTraceEvent[] = []
): Promise<void> => {
  const events = tx.objectStore(EVENT_STORE);
  const meta = tx.objectStore(META_STORE);
  await Promise.all([
    events.clear(),
    ...retained.map((event) => events.add(event)),
    snapshot ? meta.put(snapshot, ABNORMAL_SNAPSHOT_KEY) : meta.clear(),
    tx.done,
  ]);
};

const readLiveArchiveEvents = async (
  target: Runtime,
  activationSequence: number,
  firstOpening: DatabaseOpening,
  liveDb: IDBPDatabase<DeepTraceDB>
): Promise<StoredDeepTraceEvent[] | undefined> => {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const opening = attempt === 0 ? firstOpening : getDatabase();
    try {
      const db = attempt === 0 ? liveDb : await opening.promise;
      if (!ownsActivation(target, activationSequence)) return undefined;
      assertCurrentOpening(opening, databaseOpening);
      const read = db.transaction(EVENT_STORE, 'readonly');
      void read.done.catch(() => undefined);
      const reading = Promise.all([read.store.getAll(), read.done]);
      const [stored] = await withIdbTimeout(reading, 'archive-read', () => {
        abortTransaction(read);
        releaseDatabase(opening);
      });
      return stored;
    } catch (error) {
      releaseDatabase(opening);
      if (
        attempt !== 0 ||
        !ownsActivation(target, activationSequence) ||
        !(isErrorName(error, 'TimeoutError') || isErrorName(error, 'InvalidStateError'))
      ) {
        throw error;
      }
    }
  }
  return undefined;
};

const writeAbnormalTrace = async (
  target: Runtime,
  activationSequence: number,
  abnormal: NonNullable<ReturnType<typeof readAbnormalFlightRecorderSession>>,
  stored: StoredDeepTraceEvent[]
): Promise<void> => {
  const { sessionId: abnormalSessionId, startedAt, detectedAt } = abnormal;
  // v1 uses independent session IDs. Use only the interval from session start to reload.
  const matching = stored.filter(
    (event) =>
      event.sessionId !== target.sessionId && event.at >= startedAt && event.at < detectedAt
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
  await withAbnormalDatabase(
    async (abnormalDb) => {
      if (!ownsActivation(target, activationSequence)) return;

      const tx = abnormalDb.transaction(TRACE_STORES, 'readwrite');
      void tx.done.catch(() => undefined);
      const meta = tx.objectStore(META_STORE);
      const current = await meta.get(ABNORMAL_SNAPSHOT_KEY);
      // A concurrent Clear or another tab may already have handled or replaced this crash.
      if (current?.abnormalSessionId === abnormalSessionId) return tx.done;
      if (!ownsActivation(target, activationSequence)) return tx.done;
      if (readAbnormalFlightRecorderSession(target.storage)?.sessionId !== abnormalSessionId) {
        return tx.done;
      }
      await replaceAbnormalTrace(tx, { abnormalSessionId, detectedAt, stats }, retained);
    },
    { canRetry: () => ownsActivation(target, activationSequence) }
  );
};

const activate = (target: Runtime): Promise<boolean> => {
  if (target.activationPromise && target.starting) return target.activationPromise;
  if (target.enabled) return Promise.resolve(true);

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

  const onPreservationError = (error: unknown) => {
    if (ownsActivation(target, activationSequence)) retainFailure(target, 'activation', error);
  };
  const ready = verifyDatabaseWritable().then(async ({ db, opening }) => {
    if (!ownsActivation(target, activationSequence) || !getDeepTraceEnabled(target.storage)) {
      return undefined;
    }
    try {
      const abnormal = readAbnormalFlightRecorderSession(target.storage);
      if (!abnormal) return undefined;
      // Startup writes must not evict crash events before the bounded live read (or its retry).
      const stored = await readLiveArchiveEvents(target, activationSequence, opening, db);
      return stored ? { abnormal, stored } : undefined;
    } catch (error) {
      onPreservationError(error);
      return undefined;
    }
  });
  const activationPromise = (async () => {
    try {
      await ready;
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
  // Activation's continuation releases the startup gate before this independent archive write.
  const copying = ready.then(
    (snapshot) => {
      if (
        !snapshot ||
        !ownsActivation(target, activationSequence) ||
        !getDeepTraceEnabled(target.storage)
      ) {
        return;
      }
      return writeAbnormalTrace(target, activationSequence, snapshot.abnormal, snapshot.stored);
    },
    () => undefined
  );
  const preservation = copying.catch(onPreservationError).finally(() => {
    if (target.preservationPromise === preservation) target.preservationPromise = undefined;
  });
  target.preservationPromise = preservation;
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

const wipeLiveDatabase = async (db: IDBPDatabase<DeepTraceDB>): Promise<void> => {
  const tx = db.transaction(TRACE_STORES, 'readwrite');
  void tx.done.catch(() => undefined);
  await Promise.all([
    tx.objectStore(EVENT_STORE).clear(),
    tx.objectStore(META_STORE).put(EMPTY_STATS, STATS_KEY),
    tx.done,
  ]);
};

const clearLiveStore = async (): Promise<void> => {
  const writeSeq = liveWriteSequence;
  // The abandoned flush cannot recover a closed connection, so retry the wipe once.
  for (const retryOnClose of [true, false]) {
    const opening = getDatabase();
    let shouldWipeOnLateOpen = true;
    const lateWipe = async (db: IDBPDatabase<DeepTraceDB>) => {
      // An ordinary release can see the raw open settle before the bounded open.
      // Let the normal clear path disarm this callback if the open did not time out.
      await opening.promise.catch(() => undefined);
      if (shouldWipeOnLateOpen && liveWriteSequence === writeSeq) await wipeLiveDatabase(db);
    };
    const disarmLateWipe = () => {
      shouldWipeOnLateOpen = false;
      opening.beforeClose.delete(lateWipe);
    };
    opening.beforeClose.add(lateWipe);
    try {
      const db = await opening.promise;
      disarmLateWipe();
      assertCurrentOpening(opening, databaseOpening);
      // Closing evicts this connection without cancelling the queued wipe.
      await withIdbTimeout(wipeLiveDatabase(db), 'clear', () => releaseDatabase(opening));
      return;
    } catch (error) {
      if (!isErrorName(error, 'TimeoutError')) disarmLateWipe();
      releaseDatabase(opening);
      if (!retryOnClose || !isErrorName(error, 'InvalidStateError')) throw error;
    }
  }
};

const clearAbnormalStore = async (storage: Storage | undefined): Promise<void> => {
  const clearing = withAbnormalDatabase((db) => {
    const abnormal = readAbnormalFlightRecorderSession(storage);
    const tx = db.transaction(TRACE_STORES, 'readwrite');
    void tx.done.catch(() => undefined);
    // Do not let a clean reload attach new events to a crash the user already cleared.
    if (!abnormal) return replaceAbnormalTrace(tx);
    const { sessionId: abnormalSessionId, detectedAt } = abnormal;
    return replaceAbnormalTrace(tx, { abnormalSessionId, detectedAt, stats: EMPTY_STATS });
  });
  void clearing.catch(() => undefined);

  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    // Report incomplete cleanup without abandoning the wipe if IndexedDB recovers.
    await Promise.race([
      clearing,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new DOMException('Abnormal trace clear timed out', 'TimeoutError')),
          ABNORMAL_CLEAR_TIMEOUT_MS
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
};

export const clearDeepTrace = async (): Promise<void> => {
  syncSaveTraceEpoch += 1;
  const target = runtime;
  const storage = target?.storage ?? getSafeLocalStorage();
  if (target) {
    // Clearing affects the memory tail at invocation. Events arriving while
    // persistent deletion waits are new evidence and must survive it.
    if (TRACE_REACT) target.reactDepth?.clear();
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
  await Promise.all([clearNativeDeepTraceSamples(), clearLiveStore(), clearAbnormalStore(storage)]);
  removeStorageItemSafe(storage, DEEP_TRACE_FAILURE_KEY);
  if (target) {
    target.lastFailure = null;
    // An exhausted live writer can still recover on the next foreground return.
    if (!target.unavailable) target.flushFailures = 0;
    notifyStatus(target);
  }
};

const waitBrieflyForExport = async (work: Promise<void>): Promise<void> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, EXPORT_FLUSH_TIMEOUT_MS);
  });
  try {
    await Promise.race([work, deadline]);
  } finally {
    clearTimeout(timer);
  }
};

export const readDeepTraceSnapshot = async (): Promise<DeepTraceSnapshot> => {
  const target = runtime;
  if (target) {
    let exportWaiting = true;
    await waitBrieflyForExport(flush(target, () => exportWaiting)).finally(() => {
      exportWaiting = false;
    });
  }
  const { stats, events } = await readStoredEvents();
  return {
    schemaVersion: DEEP_TRACE_SCHEMA_VERSION,
    enabled: getDeepTraceEnabled(target?.storage),
    status: target?.unavailable ? 'unavailable' : target?.enabled ? 'recording' : 'disabled',
    stats,
    events,
  };
};

export const readAbnormalDeepTraceSnapshot = async () => {
  const preservation = runtime?.preservationPromise;
  if (preservation) await waitBrieflyForExport(preservation.catch(() => undefined));
  let opening: AbnormalDatabasePromise | undefined;
  let tx: IDBPTransaction<AbnormalDeepTraceDB, typeof TRACE_STORES, 'readonly'> | undefined;
  let timedOut = false;
  const reading = withAbnormalDatabase(
    async (db) => {
      tx = db.transaction(TRACE_STORES, 'readonly');
      void tx.done.catch(() => undefined);
      const [snapshot, stored] = await Promise.all([
        tx.objectStore(META_STORE).get(ABNORMAL_SNAPSHOT_KEY),
        tx.objectStore(EVENT_STORE).getAll(),
        tx.done,
      ]);
      if (!snapshot || stored.length === 0) return null;
      return {
        ...snapshot,
        schemaVersion: DEEP_TRACE_SCHEMA_VERSION,
        status: 'available' as const,
        events: stored.map(({ bytes: _bytes, ...event }) => event),
      };
    },
    {
      canRetry: () => !timedOut,
      getOpening: () => (opening = getAbnormalDatabase()),
    }
  );
  return withIdbTimeout(reading, 'archive-snapshot', () => {
    timedOut = true;
    abortTransaction(tx);
    if (opening) releaseAbnormalDatabase(opening);
  });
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
