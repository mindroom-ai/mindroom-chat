import { APP_BUILD_VERSION } from '../config/appVersion';
import { readStartupTimeline } from '../lib/startupTimeline';
import {
  buildFlightRecorderPayload,
  FLIGHT_RECORDER_SCHEMA_VERSION,
  normalizeFlightRecorderBuildVersion,
} from './flightRecorder';
import {
  DEEP_TRACE_SCHEMA_VERSION,
  getDeepTraceEnabled,
  getDeepTraceHealthSnapshot,
  readAbnormalDeepTraceSnapshot,
  readDeepTraceSnapshot,
  readDeepTraceMemorySnapshot,
  type DeepTraceSnapshot,
} from './deepTrace';
import {
  createEmptyNativeDiagnosticsSnapshot,
  NATIVE_DIAGNOSTICS_SCHEMA_VERSION,
  readNativeDiagnostics,
} from './nativeDiagnostics';

export const DIAGNOSTICS_EXPORT_SCHEMA_VERSION = 4;

const COLLECTOR_TIMEOUT_MS = 5_000;

const emptyDeepTraceSnapshot = (
  status: Extract<DeepTraceSnapshot['status'], 'unavailable' | 'timeout'>
): DeepTraceSnapshot => ({
  schemaVersion: DEEP_TRACE_SCHEMA_VERSION,
  enabled: getDeepTraceEnabled(),
  status,
  stats: {
    eventCount: 0,
    byteCount: 0,
    droppedEventCount: 0,
    oldestAt: null,
    newestAt: null,
  },
  events: [],
});

const withDeadline = async <T>(collector: Promise<T>, timeoutValue: T): Promise<T> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      collector,
      new Promise<T>((resolve) => {
        timer = setTimeout(() => resolve(timeoutValue), COLLECTOR_TIMEOUT_MS);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
};

const collectDeepTrace = (): Promise<DeepTraceSnapshot> =>
  withDeadline(
    readDeepTraceSnapshot().catch(() => emptyDeepTraceSnapshot('unavailable')),
    emptyDeepTraceSnapshot('timeout')
  );

const emptyAbnormal = (status: 'unavailable' | 'timeout') => ({
  schemaVersion: DEEP_TRACE_SCHEMA_VERSION,
  status,
  events: [],
});

const collectAbnormalDeepTrace = (sessionId: string) =>
  withDeadline(
    readAbnormalDeepTraceSnapshot()
      // A failed or delayed copy can leave the previous crash in the abnormal store.
      .then((trace) => (trace?.abnormalSessionId === sessionId ? trace : null))
      .catch(() => emptyAbnormal('unavailable')),
    emptyAbnormal('timeout')
  );

const collectNativeDiagnostics = () =>
  withDeadline(
    readNativeDiagnostics().catch(() => createEmptyNativeDiagnosticsSnapshot('unavailable')),
    createEmptyNativeDiagnosticsSnapshot('timeout')
  );

export const buildDiagnosticsPayload = async (exportedAt: number) => {
  let flightRecorderPayload: ReturnType<typeof buildFlightRecorderPayload>;
  let flightRecorderStatus: 'available' | 'unavailable' = 'available';

  try {
    flightRecorderPayload = buildFlightRecorderPayload();
  } catch {
    flightRecorderStatus = 'unavailable';
    flightRecorderPayload = {
      metadata: {
        exportSchemaVersion: FLIGHT_RECORDER_SCHEMA_VERSION,
        flightRecorderSchemaVersion: FLIGHT_RECORDER_SCHEMA_VERSION,
        buildVersion: normalizeFlightRecorderBuildVersion(APP_BUILD_VERSION),
        exportedAt,
      },
      abnormalSession: null,
      currentOrPreservedSession: null,
    };
  }

  // Freeze the incident tail before a slow collector can let newer activity
  // evict it. This collector does not touch persistent storage.
  const deepTraceMemory = readDeepTraceMemorySnapshot();
  const startupTimeline = readStartupTimeline();
  const abnormalSessionId = flightRecorderPayload.abnormalSession?.sessionId;
  const [deepTrace, deepTraceAbnormal, nativeDiagnostics] = await Promise.all([
    collectDeepTrace(),
    abnormalSessionId ? collectAbnormalDeepTrace(abnormalSessionId) : null,
    collectNativeDiagnostics(),
  ]);
  const deepTraceHealth = getDeepTraceHealthSnapshot();

  return {
    ...flightRecorderPayload,
    flightRecorderStatus,
    metadata: {
      ...flightRecorderPayload.metadata,
      exportSchemaVersion: DIAGNOSTICS_EXPORT_SCHEMA_VERSION,
      flightRecorderSchemaVersion: FLIGHT_RECORDER_SCHEMA_VERSION,
      deepTraceSchemaVersion: DEEP_TRACE_SCHEMA_VERSION,
      nativeDiagnosticsSchemaVersion: NATIVE_DIAGNOSTICS_SCHEMA_VERSION,
      exportedAt,
    },
    deepTrace,
    deepTraceAbnormal,
    deepTraceMemory,
    deepTraceHealth,
    nativeDiagnostics,
    startupTimeline,
  };
};

export type DiagnosticsPayload = Awaited<ReturnType<typeof buildDiagnosticsPayload>>;

export const buildDiagnosticsExport = async (): Promise<{ fileName: string; blob: Blob }> => {
  const exportedAt = Date.now();
  const payload = await buildDiagnosticsPayload(exportedAt);
  const timestamp = new Date(exportedAt).toISOString().replace(/[:.]/g, '-');
  return {
    fileName: `mindroom-diagnostics-${timestamp}.json`,
    blob: new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' }),
  };
};
