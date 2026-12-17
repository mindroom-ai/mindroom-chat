import { Capacitor, ExceptionCode, registerPlugin } from '@capacitor/core';

// The sampler uses this bridge at startup; snapshot validation stays in the export path.
export const RESOURCE_GAUGES = [
  'room_live_events',
  'thread_events',
  'sdk_non_live_timelines',
  'sdk_non_live_events',
  'sdk_pending_pagination',
  'thread_seed_events',
  'cache_open_transactions',
  'avatar_cache_entries',
  'dom_nodes',
  'shadow_dom_nodes',
  'wasm_memory_mb',
  'object_url_mb',
  'image_decoded_mb',
  'canvas_mb',
] as const;
export const SAMPLE_REASONS = [
  'start',
  'interval',
  'hidden',
  'thread_open',
  'plugin_panel_open',
  'plugin_panel_close',
] as const;

export type MemorySampleReason = (typeof SAMPLE_REASONS)[number];
type ResourceGauges = Partial<Record<(typeof RESOURCE_GAUGES)[number], number>>;
export type ResourceSample = { reason: MemorySampleReason; gauges: ResourceGauges };

type MindRoomDiagnosticsPlugin = {
  read(): Promise<unknown>;
  recordResourceSample(sample: ResourceSample): Promise<void>;
  clearResourceSamples(options?: {
    includeArchived: true;
  }): Promise<{ archivedCleared: true } | undefined>;
};

let mindRoomDiagnosticsPlugin: MindRoomDiagnosticsPlugin | undefined;

export const isFiniteNonNegative = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0;

export const isNonNegativeInteger = (value: unknown): value is number =>
  isFiniteNonNegative(value) && Number.isSafeInteger(value);

export const isResourceGaugeValue = (value: unknown): value is number =>
  isNonNegativeInteger(value) && value <= 1_000_000_000;

export const isNativeIOSDiagnosticsAvailable = (): boolean =>
  Capacitor.isNativePlatform() &&
  Capacitor.getPlatform() === 'ios' &&
  Capacitor.isPluginAvailable('MindRoomDiagnostics');

export const getMindRoomDiagnosticsPlugin = (): MindRoomDiagnosticsPlugin => {
  if (!mindRoomDiagnosticsPlugin) {
    mindRoomDiagnosticsPlugin = registerPlugin<MindRoomDiagnosticsPlugin>('MindRoomDiagnostics');
  }
  return mindRoomDiagnosticsPlugin;
};

// The page does not send its own timestamp or identity. Native stamps the receipt before any reload.
export const recordNativeResourceSample = (
  reason: MemorySampleReason,
  sample: Readonly<Record<string, unknown>>,
  media?: Readonly<Record<string, number>>
): void => {
  if (!isNativeIOSDiagnosticsAvailable()) return;
  const gauges: ResourceGauges = {};
  for (const key of RESOURCE_GAUGES) {
    const value = media?.[key] ?? sample[key];
    const count = isFiniteNonNegative(value) ? Math.round(value) : undefined;
    if (isResourceGaugeValue(count)) gauges[key] = count;
  }
  if (Object.keys(gauges).length === 0) return;
  // An older iOS shell can have the read plugin but not the sample methods.
  void getMindRoomDiagnosticsPlugin()
    .recordResourceSample({ reason, gauges })
    .catch(() => undefined);
};

export const clearNativeResourceSamples = (): void => {
  if (!isNativeIOSDiagnosticsAvailable()) return;
  void getMindRoomDiagnosticsPlugin()
    .clearResourceSamples()
    .catch(() => undefined);
};

export const clearNativeDeepTraceSamples = async (): Promise<void> => {
  if (!isNativeIOSDiagnosticsAvailable()) return;
  try {
    const result = await getMindRoomDiagnosticsPlugin().clearResourceSamples({
      includeArchived: true,
    });
    // A live-reset-only shell can accept the call without honoring the archive option.
    if (result?.archivedCleared !== true)
      throw new Error('Native resource archive was not cleared');
  } catch (error) {
    // Shells without this method predate native JS sample collection.
    if (
      typeof error === 'object' &&
      error !== null &&
      'code' in error &&
      error.code === ExceptionCode.Unimplemented
    ) {
      return;
    }
    throw error;
  }
};
