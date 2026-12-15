import { Capacitor, registerPlugin } from '@capacitor/core';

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

type MindRoomDiagnosticsPlugin = {
  read(): Promise<unknown>;
};

let mindRoomDiagnosticsPlugin: MindRoomDiagnosticsPlugin | undefined;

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

const isFiniteNonNegative = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0;

const isNonNegativeInteger = (value: unknown): value is number =>
  isFiniteNonNegative(value) && Number.isSafeInteger(value);

const isUuid = (value: unknown): value is string =>
  typeof value === 'string' &&
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);

const normalizeData = (value: unknown): NativeDiagnosticData | undefined => {
  if (value === undefined) return undefined;
  if (!isRecord(value)) throw new Error('invalid native diagnostic data');

  const safeData: Record<string, number | boolean | string> = {};
  Object.entries(value).forEach(([key, item]) => {
    if (BOOLEAN_DATA_KEYS.has(key)) {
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
  const data = normalizeData(value.data);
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

const isNativeIOSDiagnosticsAvailable = (): boolean =>
  Capacitor.isNativePlatform() &&
  Capacitor.getPlatform() === 'ios' &&
  Capacitor.isPluginAvailable('MindRoomDiagnostics');

const getMindRoomDiagnosticsPlugin = (): MindRoomDiagnosticsPlugin => {
  if (!mindRoomDiagnosticsPlugin) {
    mindRoomDiagnosticsPlugin = registerPlugin<MindRoomDiagnosticsPlugin>('MindRoomDiagnostics');
  }
  return mindRoomDiagnosticsPlugin;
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
