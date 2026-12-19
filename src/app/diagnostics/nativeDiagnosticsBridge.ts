import { Capacitor, ExceptionCode, registerPlugin } from '@capacitor/core';

// The sampler uses this bridge at startup; snapshot validation stays in the export path.
export const LEGACY_RESOURCE_GAUGES = [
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
export const ACTIVITY_GAUGES = [
  'threads',
  'thread_seed_body_utf16',
  'thread_opens',
  'distinct_threads_capped',
  'images_loading',
  'media_elements',
  'plugin_panel_opens',
  'plugin_panel_closes',
] as const;
export const RESOURCE_GAUGES = [...LEGACY_RESOURCE_GAUGES, ...ACTIVITY_GAUGES] as const;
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

// Only mirror milestones, not render snapshots or reconciliation chunks on every update.
export const THREAD_MILESTONE_COUNT = {
  'thread.open.start': undefined,
  'thread.cache.applied': 'applied_count',
  'thread.sdk.ready': 'sdk_event_count',
  'thread.render': 'event_count',
  'thread.viewport.reveal': 'row_count',
  'thread.open.complete': undefined,
  'thread.open.settled': undefined,
  'thread.open.close': undefined,
  'thread.open.error': undefined,
  'thread.reconcile.settled': 'fetched_count',
} as const;
type ThreadMilestonePhase = keyof typeof THREAD_MILESTONE_COUNT;
export type ThreadMilestone = { open: number; phase: ThreadMilestonePhase; count?: number };
export const isThreadMilestonePhase = (phase: unknown): phase is ThreadMilestonePhase =>
  typeof phase === 'string' && Object.hasOwn(THREAD_MILESTONE_COUNT, phase);

type MindRoomDiagnosticsPlugin = {
  read(): Promise<unknown>;
  recordResourceSample(sample: ResourceSample): Promise<void>;
  recordThreadMilestone(step: ThreadMilestone): Promise<void>;
  clearResourceSamples(options?: {
    includeArchived: true;
  }): Promise<{ archivedCleared: true } | undefined>;
};

let mindRoomDiagnosticsPlugin: MindRoomDiagnosticsPlugin | undefined;
const MAX_RESOURCE_GAUGE = 1_000_000_000;

export const isFiniteNonNegative = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0;

export const isNonNegativeInteger = (value: unknown): value is number =>
  isFiniteNonNegative(value) && Number.isSafeInteger(value);

export const isResourceGaugeValue = (value: unknown): value is number =>
  isNonNegativeInteger(value) && value <= MAX_RESOURCE_GAUGE;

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

const DISTINCT_THREAD_LIMIT = 512;
const recentOpens = new Map<number, Set<ThreadMilestonePhase>>();
const openedThreads = new Set<string>();
let threadOpens = 0;
let panelOpens = 0;
let panelCloses = 0;
let resourceCapture = Symbol();

// Save-time resource observations are only valid until the next live or archive reset.
export const getNativeResourceCapture = (): symbol => resourceCapture;

const resetCounters = (): void => {
  recentOpens.clear();
  openedThreads.clear();
  threadOpens = panelOpens = panelCloses = 0;
};

export const recordNativeThreadMilestone = (
  open: number,
  phase: string,
  data: Readonly<Record<string, unknown>>,
  threadKey?: string
): void => {
  if (!isThreadMilestonePhase(phase) || !isNativeIOSDiagnosticsAvailable()) return;
  if (phase === 'thread.open.start') {
    if (recentOpens.has(open)) return;
    if (recentOpens.size === 4) recentOpens.delete(recentOpens.keys().next().value!);
    recentOpens.set(open, new Set());
    threadOpens += 1;
    if (threadKey && openedThreads.size < DISTINCT_THREAD_LIMIT) openedThreads.add(threadKey);
  }
  const seen = recentOpens.get(open);
  if (!seen || seen.has(phase)) return;
  seen.add(phase);
  const key = THREAD_MILESTONE_COUNT[phase];
  const count = key === undefined ? undefined : data[key];
  void getMindRoomDiagnosticsPlugin()
    .recordThreadMilestone({ open, phase, ...(isResourceGaugeValue(count) ? { count } : {}) })
    .catch(() => undefined);
};

// The page does not send its own timestamp or identity. Native stamps the receipt before any reload.
export const recordNativeResourceSample = (
  reason: MemorySampleReason,
  sample: Readonly<Record<string, unknown>>,
  media?: Readonly<Record<string, number>>
): void => {
  if (!isNativeIOSDiagnosticsAvailable()) return;
  if (reason === 'start') resetCounters();
  if (reason === 'plugin_panel_open') panelOpens += 1;
  if (reason === 'plugin_panel_close') panelCloses += 1;
  const gauges: ResourceGauges = {};
  for (const key of RESOURCE_GAUGES) {
    const value = media?.[key] ?? sample[key];
    const count = isFiniteNonNegative(value) ? Math.round(value) : undefined;
    if (isResourceGaugeValue(count)) gauges[key] = count;
  }
  gauges.thread_opens = Math.min(threadOpens, MAX_RESOURCE_GAUGE);
  gauges.distinct_threads_capped = openedThreads.size;
  gauges.plugin_panel_opens = Math.min(panelOpens, MAX_RESOURCE_GAUGE);
  gauges.plugin_panel_closes = Math.min(panelCloses, MAX_RESOURCE_GAUGE);
  // An older iOS shell can have the read plugin but not the sample methods.
  void getMindRoomDiagnosticsPlugin()
    .recordResourceSample({ reason, gauges })
    .catch(() => undefined);
};

const resetResourceCapture = (): void => {
  resourceCapture = Symbol();
  resetCounters();
};

export const clearNativeResourceSamples = (): void => {
  resetResourceCapture();
  if (!isNativeIOSDiagnosticsAvailable()) return;
  void getMindRoomDiagnosticsPlugin()
    .clearResourceSamples()
    .catch(() => undefined);
};

export const clearNativeDeepTraceSamples = async (): Promise<void> => {
  resetResourceCapture();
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
