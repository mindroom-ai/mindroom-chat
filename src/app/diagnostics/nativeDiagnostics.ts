import {
  ACTIVITY_GAUGES,
  LEGACY_RESOURCE_GAUGES,
  RESOURCE_GAUGES,
  SAMPLE_REASONS,
  THREAD_MILESTONE_COUNT,
  getMindRoomDiagnosticsPlugin,
  isFiniteNonNegative,
  isNativeIOSDiagnosticsAvailable,
  isNonNegativeInteger,
  isResourceGaugeValue,
  isThreadMilestonePhase,
  type ResourceSample,
  type ThreadMilestone,
} from './nativeDiagnosticsBridge';

export const NATIVE_DIAGNOSTICS_SCHEMA_VERSION = 1;

const NATIVE_DIAGNOSTICS_MAX_EVENTS = 128;
const NATIVE_DIAGNOSTICS_MAX_BYTES = 64 * 1024;

const EVENT_NAMES = new Set([
  'app.launch',
  'memory.warning',
  'navigation.failed',
  'navigation.finished',
  'navigation.provisional_failed',
  'navigation.started',
  'scene.active',
  'scene.background',
  'scene.disconnected',
  'scene.foreground',
  'scene.inactive',
  'webview.terminated',
  'webview.termination_reason',
]);

const ERROR_DOMAINS = new Set(['url', 'webkit', 'cocoa', 'other']);
const TRUE_ONLY_DATA_KEYS = new Set(['gpuProcessExited', 'networkProcessExited', 'invalidMessage']);
const BOOLEAN_DATA_KEYS = new Set([
  ...TRUE_ONLY_DATA_KEYS,
  'attached',
  'emptyBounds',
  'hidden',
  'loading',
  'opaque',
  'transparent',
]);
const NUMBER_DATA_KEYS = new Set(['applicationState', 'errorCode', 'progress', 'sceneState']);
const NON_NEGATIVE_INTEGER_DATA_KEYS = new Set([
  'availableMemoryBytes',
  'msSinceMemoryWarning',
  'rbsInvalidationReason',
  'webContentExitCode',
  'webContentFootprintMb',
  'webContentJsHeapMb',
  'webContentFootprintAgeMs',
]);
const OS_LOG_STATUSES = ['pending', 'available', 'empty', 'unavailable'] as const;
const WEBKIT_TERMINATION_REASONS = [
  'exceeded_memory_limit',
  'exceeded_cpu_limit',
  'requested_by_client',
  'idle_exit',
  'unresponsive',
  'crash',
  'exceeded_process_count_limit',
  'navigation_swap',
  'requested_by_network_process',
  'requested_by_gpu_process',
  'requested_by_model_process',
  'invalid_message_to_ui_process',
  'gpu_process_crashed_too_many_times',
  'model_process_crashed_too_many_times',
  'non_main_frame_web_content_process_crash',
  'other',
] as const;
const TERMINATION_REASON =
  /^(memory|cpu|client|crash|shared_process_crash_limit|unknown\(-?\d{1,19}\))$/;

const WEB_CONTENT_EXIT_DOMAIN =
  /^(jetsam|signal|runningboard|guard|codesigning|dyld|libxpc|springboard|watchdog|none|other|unknown\(\d{1,19}\))$/;

const HOST_PRESSURE_LEVELS = ['normal', 'warning', 'critical'] as const;

type StampedResourceSample = ResourceSample & { ageMs: number };

type PreExitResources = {
  samples: StampedResourceSample[];
  hostPressure: Array<{ ageMs: number; level: (typeof HOST_PRESSURE_LEVELS)[number] }>;
};

type PreExitActivity = {
  samples: StampedResourceSample[];
  checkpoints: StampedResourceSample[];
  milestones: Array<ThreadMilestone & { ageMs: number }>;
};

const WEBKIT_MEMORY_SOURCES = [
  'current',
  'shrink',
  'postLoad',
  'relief',
  'performance',
  'pressure',
  'warning',
  'critical',
  'oom',
  'debug',
] as const;
const WEBKIT_MEMORY_METRICS = new Set([
  'phys_footprint_mb',
  'javascript_gc_heap_capacity_mb',
  'javascript_gc_heap_size_mb',
  'javascript_gc_heap_extra_memory_size_mb',
  'javascript_gc_object_count',
  'javascript_gc_protected_object_count',
  'javascript_gc_protected_global_object_count',
  'document_count',
  'compressed_mb',
  'res_swap_before_bytes',
  'res_swap_after_bytes',
  'post_load_bytes',
  'dirty_bmalloc_mb',
  'dirty_gigacage_mb',
  'dirty_isoheap_mb',
  'dirty_jsc_jit_mb',
  'dirty_iosurface_mb',
  'dirty_imageio_mb',
  'dirty_cg_image_mb',
  'dirty_cg_raster_mb',
  'dirty_coreanimation_mb',
  'dirty_malloc_large_mb',
]);
type WebContentMemory = {
  omittedCount: number;
  readings: Array<{
    ageMs: number;
    source: (typeof WEBKIT_MEMORY_SOURCES)[number];
    metrics: Record<string, number>;
  }>;
};

type NativeDiagnosticData = {
  applicationState?: number;
  sceneState?: number;
  loading?: boolean;
  progress?: number;
  attached?: boolean;
  hidden?: boolean;
  opaque?: boolean;
  transparent?: boolean;
  emptyBounds?: boolean;
  errorDomain?: 'url' | 'webkit' | 'cocoa' | 'other';
  errorCode?: number;
  terminationReason?: string;
  availableMemoryBytes?: number;
  msSinceMemoryWarning?: number;
  osLogStatus?: (typeof OS_LOG_STATUSES)[number];
  webkitTerminationReason?: (typeof WEBKIT_TERMINATION_REASONS)[number];
  gpuProcessExited?: true;
  gpuProcessExitReason?: (typeof WEBKIT_TERMINATION_REASONS)[number];
  gpuProcessExitDeltaMs?: number;
  networkProcessExited?: true;
  invalidMessage?: true;
  rbsInvalidationReason?: number;
  webContentExitDomain?: string;
  webContentExitCode?: number;
  webContentFootprintMb?: number;
  webContentJsHeapMb?: number;
  webContentFootprintAgeMs?: number;
  webContentMemory?: WebContentMemory;
  preExitResources?: PreExitResources;
  preExitActivity?: PreExitActivity;
};

export type NativeDiagnosticEvent = {
  at: number;
  monotonicMs: number;
  sequence: number;
  sessionId: string;
  name: string;
  data?: NativeDiagnosticData;
};

type NativePluginSnapshot = {
  schemaVersion: 1;
  status: 'available' | 'unavailable' | 'corrupt';
  currentSessionId: string;
  events: NativeDiagnosticEvent[];
  droppedEventCount: number;
};

export type NativeDiagnosticsSnapshot = Omit<
  NativePluginSnapshot,
  'status' | 'currentSessionId'
> & {
  status: NativePluginSnapshot['status'] | 'unsupported' | 'timeout' | 'invalid';
  currentSessionId: string | null;
};

export const createEmptyNativeDiagnosticsSnapshot = (
  status: Extract<
    NativeDiagnosticsSnapshot['status'],
    'unsupported' | 'timeout' | 'invalid' | 'unavailable'
  >
): NativeDiagnosticsSnapshot => ({
  schemaVersion: NATIVE_DIAGNOSTICS_SCHEMA_VERSION,
  status,
  currentSessionId: null,
  events: [],
  droppedEventCount: 0,
});

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const isUuid = (value: unknown): value is string =>
  typeof value === 'string' &&
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);

const hasValue = <T extends string>(values: readonly T[], value: unknown): value is T =>
  typeof value === 'string' && (values as readonly string[]).includes(value);

const normalizeTrail = <T>(
  value: unknown,
  limit: number,
  normalize: (row: Record<string, unknown>, ageMs: number) => T
): T[] => {
  if (!Array.isArray(value) || value.length > limit)
    throw new Error('invalid native resource trail');
  let previousAge = Number.MAX_SAFE_INTEGER;
  return Array.from(value, (row: unknown) => {
    if (!isRecord(row) || !isNonNegativeInteger(row.ageMs) || row.ageMs > previousAge) {
      throw new Error('invalid native resource age');
    }
    previousAge = row.ageMs;
    return normalize(row, row.ageMs);
  });
};

const normalizeResourceSamples = (value: unknown, limit: number, allowed: readonly string[]) =>
  normalizeTrail(value, limit, ({ reason, gauges }, ageMs): StampedResourceSample => {
    if (!hasValue(SAMPLE_REASONS, reason) || !isRecord(gauges)) {
      throw new Error('invalid native resource sample');
    }
    const entries = Object.entries(gauges);
    if (
      !entries.length ||
      !entries.every(([key, count]) => allowed.includes(key) && isResourceGaugeValue(count))
    ) {
      throw new Error('invalid native resource gauges');
    }
    return { ageMs, reason, gauges: Object.fromEntries(entries) };
  });

const normalizePreExitResources = (value: unknown): PreExitResources => {
  if (!isRecord(value)) throw new Error('invalid native resource history');
  const samples = normalizeResourceSamples(value.samples, 24, LEGACY_RESOURCE_GAUGES);
  const hostPressure = normalizeTrail(value.hostPressure, 16, ({ level }, ageMs) => {
    if (!hasValue(HOST_PRESSURE_LEVELS, level)) throw new Error('invalid host pressure level');
    return { ageMs, level };
  });
  if (!samples.length && !hostPressure.length) throw new Error('empty native resource history');
  return { samples, hostPressure };
};

const normalizePreExitActivity = (value: unknown): PreExitActivity => {
  if (!isRecord(value)) throw new Error('invalid native activity history');
  const samples = normalizeResourceSamples(value.samples, 24, ACTIVITY_GAUGES);
  const checkpoints = normalizeResourceSamples(value.checkpoints, 7, RESOURCE_GAUGES);
  const milestones = normalizeTrail(value.milestones, 32, ({ open, phase, count }, ageMs) => {
    if (
      !isNonNegativeInteger(open) ||
      open === 0 ||
      !isThreadMilestonePhase(phase) ||
      (count !== undefined && (!THREAD_MILESTONE_COUNT[phase] || !isResourceGaugeValue(count)))
    ) {
      throw new Error('invalid native thread milestone');
    }
    return { ageMs, open, phase, ...(count === undefined ? {} : { count }) };
  });
  if (!samples.length && !checkpoints.length && !milestones.length) {
    throw new Error('empty native activity history');
  }
  return { samples, checkpoints, milestones };
};

const normalizeWebContentMemory = (value: unknown): WebContentMemory => {
  if (!isRecord(value) || !isNonNegativeInteger(value.omittedCount)) {
    throw new Error('invalid WebContent memory history');
  }
  // The native cap is eight recent, five older, and ten minute-spaced debug readings.
  const readings = normalizeTrail(value.readings, 23, ({ source, metrics }, ageMs) => {
    if (ageMs > 600_000 || !hasValue(WEBKIT_MEMORY_SOURCES, source) || !isRecord(metrics)) {
      throw new Error('invalid WebContent memory reading');
    }
    const entries = Object.entries(metrics);
    if (
      !entries.length ||
      !entries.every(
        (entry): entry is [string, number] =>
          WEBKIT_MEMORY_METRICS.has(entry[0]) && isNonNegativeInteger(entry[1])
      ) ||
      (source === 'relief' &&
        (entries.length !== 2 ||
          !Object.hasOwn(metrics, 'res_swap_before_bytes') ||
          !Object.hasOwn(metrics, 'res_swap_after_bytes')))
    ) {
      throw new Error('invalid WebContent memory metrics');
    }
    return { ageMs, source, metrics: Object.fromEntries(entries) };
  });
  if (!readings.length && value.omittedCount) throw new Error('empty WebContent memory history');
  return { readings, omittedCount: value.omittedCount };
};

const normalizeData = (value: unknown, name: string): NativeDiagnosticData | undefined => {
  if (value === undefined) return undefined;
  if (!isRecord(value)) throw new Error('invalid native diagnostic data');

  const safeData: Record<
    string,
    number | boolean | string | PreExitResources | PreExitActivity | WebContentMemory
  > = {};
  Object.entries(value).forEach(([key, item]) => {
    if (key === 'preExitResources' && name === 'webview.terminated') {
      safeData[key] = normalizePreExitResources(item);
    } else if (key === 'preExitActivity' && name === 'webview.terminated') {
      safeData[key] = normalizePreExitActivity(item);
    } else if (key === 'webContentMemory' && name === 'webview.termination_reason') {
      safeData[key] = normalizeWebContentMemory(item);
    } else if (BOOLEAN_DATA_KEYS.has(key)) {
      if (typeof item !== 'boolean' || (TRUE_ONLY_DATA_KEYS.has(key) && !item)) {
        throw new Error('invalid native diagnostic boolean');
      }
      safeData[key] = item;
    } else if (NUMBER_DATA_KEYS.has(key)) {
      if (typeof item !== 'number' || !Number.isFinite(item)) {
        throw new Error('invalid native diagnostic number');
      }
      safeData[key] = item;
    } else if (NON_NEGATIVE_INTEGER_DATA_KEYS.has(key)) {
      if (!isNonNegativeInteger(item)) {
        throw new Error('invalid native diagnostic non-negative integer');
      }
      safeData[key] = item;
    } else if (key === 'errorDomain') {
      if (typeof item !== 'string' || !ERROR_DOMAINS.has(item)) {
        throw new Error('invalid native diagnostic error domain');
      }
      safeData[key] = item;
    } else if (
      key === 'osLogStatus' ||
      key === 'webkitTerminationReason' ||
      key === 'gpuProcessExitReason'
    ) {
      const allowed: readonly string[] =
        key === 'osLogStatus' ? OS_LOG_STATUSES : WEBKIT_TERMINATION_REASONS;
      if (typeof item !== 'string' || !allowed.includes(item)) {
        throw new Error('invalid native diagnostic WebKit log data');
      }
      safeData[key] = item;
    } else if (key === 'terminationReason' || key === 'webContentExitDomain') {
      const allowed = key === 'terminationReason' ? TERMINATION_REASON : WEB_CONTENT_EXIT_DOMAIN;
      if (typeof item !== 'string' || !allowed.test(item)) {
        throw new Error('invalid native diagnostic termination reason or exit domain');
      }
      safeData[key] = item;
    } else if (key === 'gpuProcessExitDeltaMs') {
      if (typeof item !== 'number' || !Number.isSafeInteger(item)) {
        throw new Error('invalid native diagnostic GPU exit delta');
      }
      safeData[key] = item;
    }
  });
  return Object.keys(safeData).length > 0 ? safeData : undefined;
};

const normalizeEvent = (value: unknown): NativeDiagnosticEvent => {
  if (!isRecord(value)) throw new Error('invalid native diagnostic event');
  const { at, monotonicMs, sequence, sessionId, name } = value;
  if (
    !isFiniteNonNegative(at) ||
    !isFiniteNonNegative(monotonicMs) ||
    !isNonNegativeInteger(sequence) ||
    !isUuid(sessionId) ||
    typeof name !== 'string' ||
    !EVENT_NAMES.has(name)
  ) {
    throw new Error('invalid native diagnostic event');
  }
  const data = normalizeData(value.data, name);
  return {
    at,
    monotonicMs,
    sequence,
    sessionId,
    name,
    ...(data ? { data } : {}),
  };
};

const byteLength = (value: unknown): number =>
  new TextEncoder().encode(JSON.stringify(value)).byteLength;

const normalizeSnapshot = (value: unknown): NativeDiagnosticsSnapshot => {
  if (!isRecord(value)) throw new Error('invalid native diagnostic snapshot');
  const { schemaVersion, status, currentSessionId, events, droppedEventCount } = value;
  if (
    schemaVersion !== NATIVE_DIAGNOSTICS_SCHEMA_VERSION ||
    (status !== 'available' && status !== 'unavailable' && status !== 'corrupt') ||
    !isUuid(currentSessionId) ||
    !Array.isArray(events) ||
    !isNonNegativeInteger(droppedEventCount)
  ) {
    throw new Error('invalid native diagnostic snapshot');
  }

  const countOverflow = Math.max(0, events.length - NATIVE_DIAGNOSTICS_MAX_EVENTS);
  const normalizedEvents = events.slice(countOverflow).map(normalizeEvent);
  let firstRetainedIndex = 0;
  while (
    firstRetainedIndex < normalizedEvents.length &&
    byteLength(normalizedEvents.slice(firstRetainedIndex)) > NATIVE_DIAGNOSTICS_MAX_BYTES
  ) {
    firstRetainedIndex += 1;
  }
  return {
    schemaVersion: NATIVE_DIAGNOSTICS_SCHEMA_VERSION,
    status,
    currentSessionId,
    events: normalizedEvents.slice(firstRetainedIndex),
    droppedEventCount: Math.min(
      Number.MAX_SAFE_INTEGER,
      droppedEventCount + countOverflow + firstRetainedIndex
    ),
  };
};

export const readNativeDiagnostics = async (): Promise<NativeDiagnosticsSnapshot> => {
  if (!isNativeIOSDiagnosticsAvailable()) {
    return createEmptyNativeDiagnosticsSnapshot('unsupported');
  }
  let value: unknown;
  try {
    value = await getMindRoomDiagnosticsPlugin().read();
  } catch {
    return createEmptyNativeDiagnosticsSnapshot('unavailable');
  }
  try {
    return normalizeSnapshot(value);
  } catch {
    return createEmptyNativeDiagnosticsSnapshot('invalid');
  }
};
