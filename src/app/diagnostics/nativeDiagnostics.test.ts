import { Capacitor, registerPlugin } from '@capacitor/core';
import { readFileSync } from 'node:fs';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ACTIVITY_GAUGES,
  LEGACY_RESOURCE_GAUGES,
  RESOURCE_GAUGES,
} from './nativeDiagnosticsBridge';

const nativePlugin = vi.hoisted(() => ({
  read: vi.fn(),
}));

vi.mock('@capacitor/core', () => ({
  Capacitor: {
    getPlatform: vi.fn(() => 'web'),
    isNativePlatform: vi.fn(() => false),
    isPluginAvailable: vi.fn(() => false),
  },
  registerPlugin: vi.fn(() => nativePlugin),
}));

const sessionId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

const readSwiftEventNames = (): string[] => {
  const source = readFileSync(
    new URL('../../../ios/App/App/MindRoomDiagnosticsStore.swift', import.meta.url),
    'utf8'
  );
  const enumBody = source.match(
    /enum MindRoomDiagnosticEventName: String, Codable \{([\s\S]*?)\n\}/
  )?.[1];
  if (!enumBody) throw new Error('MindRoomDiagnosticEventName enum was not found');

  const declarations = [...enumBody.matchAll(/^\s*case\s+\w+(?:\s*=\s*"([^"]+)")?\s*$/gm)];
  if (declarations.length === 0 || declarations.some((declaration) => !declaration[1])) {
    throw new Error('MindRoomDiagnosticEventName must use fixed string raw values');
  }
  return declarations.map((declaration) => declaration[1] as string);
};

const readDiagnostics = async () => {
  const diagnostics = await import('./nativeDiagnostics');
  return diagnostics.readNativeDiagnostics();
};

const enableNativeDiagnostics = (): void => {
  vi.mocked(Capacitor.getPlatform).mockReturnValue('ios');
  vi.mocked(Capacitor.isNativePlatform).mockReturnValue(true);
  vi.mocked(Capacitor.isPluginAvailable).mockReturnValue(true);
};

describe('native diagnostics reader', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(Capacitor.getPlatform).mockReturnValue('web');
    vi.mocked(Capacitor.isNativePlatform).mockReturnValue(false);
    vi.mocked(Capacitor.isPluginAvailable).mockReturnValue(false);
  });

  it('reports unsupported without registering or invoking a plugin on web', async () => {
    await expect(readDiagnostics()).resolves.toEqual({
      schemaVersion: 1,
      status: 'unsupported',
      currentSessionId: null,
      events: [],
      droppedEventCount: 0,
    });

    expect(registerPlugin).not.toHaveBeenCalled();
    expect(nativePlugin.read).not.toHaveBeenCalled();
  });

  it('reports unsupported on an old native build without the plugin', async () => {
    vi.mocked(Capacitor.getPlatform).mockReturnValue('ios');
    vi.mocked(Capacitor.isNativePlatform).mockReturnValue(true);

    await expect(readDiagnostics()).resolves.toMatchObject({ status: 'unsupported', events: [] });

    expect(registerPlugin).not.toHaveBeenCalled();
    expect(nativePlugin.read).not.toHaveBeenCalled();
  });

  it('sanitizes a valid native snapshot at the JavaScript boundary', async () => {
    enableNativeDiagnostics();
    nativePlugin.read.mockResolvedValue({
      schemaVersion: 1,
      status: 'available',
      currentSessionId: sessionId,
      events: [
        {
          at: 100,
          monotonicMs: 12.5,
          sequence: 2,
          sessionId,
          name: 'navigation.failed',
          url: 'https://secret.example/room/abc',
          data: {
            loading: false,
            progress: 0.5,
            errorDomain: 'webkit',
            errorCode: 102,
            description: 'secret query=token',
          },
        },
      ],
      droppedEventCount: 3,
      storagePath: '/private/secret',
    });

    await expect(readDiagnostics()).resolves.toEqual({
      schemaVersion: 1,
      status: 'available',
      currentSessionId: sessionId,
      events: [
        {
          at: 100,
          monotonicMs: 12.5,
          sequence: 2,
          sessionId,
          name: 'navigation.failed',
          data: {
            loading: false,
            progress: 0.5,
            errorDomain: 'webkit',
            errorCode: 102,
          },
        },
      ],
      droppedEventCount: 3,
    });
  });

  it('passes valid WebContent termination reasons and memory headroom through', async () => {
    enableNativeDiagnostics();
    const event = (sequence: number, terminationReason: string) => ({
      at: sequence,
      monotonicMs: sequence,
      sequence,
      sessionId,
      name: 'webview.termination_reason',
      data: { terminationReason, availableMemoryBytes: 1024, msSinceMemoryWarning: 50 },
    });
    const validEvents = [
      event(1, 'memory'),
      event(2, 'unknown(7)'),
      event(3, 'unknown(-1)'),
      event(4, 'unknown(9223372036854775807)'),
    ];
    nativePlugin.read.mockResolvedValue({
      schemaVersion: 1,
      status: 'available',
      currentSessionId: sessionId,
      events: validEvents,
      droppedEventCount: 0,
    });

    await expect(readDiagnostics()).resolves.toMatchObject({
      status: 'available',
      events: validEvents,
    });
  });

  const mockTerminationDetails = (
    data: Record<string, unknown>,
    name = 'webview.termination_reason'
  ) => {
    enableNativeDiagnostics();
    nativePlugin.read.mockResolvedValue({
      schemaVersion: 1,
      status: 'available',
      currentSessionId: sessionId,
      events: [{ at: 1, monotonicMs: 1, sequence: 1, sessionId, name, data }],
      droppedEventCount: 0,
    });
  };

  it.each(['secret free text', 'unknown(12345678901234567890)'])(
    'rejects invalid WebContent termination reason %s',
    async (terminationReason) => {
      mockTerminationDetails({
        terminationReason,
        availableMemoryBytes: 1024,
        msSinceMemoryWarning: 50,
      });

      await expect(readDiagnostics()).resolves.toMatchObject({ status: 'invalid' });
    }
  );

  it.each([
    { availableMemoryBytes: -1 },
    { availableMemoryBytes: 1.5 },
    { msSinceMemoryWarning: -1 },
    { msSinceMemoryWarning: 1.5 },
  ])('rejects invalid memory headroom data %o', async (invalidField) => {
    mockTerminationDetails({
      terminationReason: 'memory',
      availableMemoryBytes: 1024,
      msSinceMemoryWarning: 50,
      ...invalidField,
    });

    await expect(readDiagnostics()).resolves.toMatchObject({ status: 'invalid' });
  });

  it('accepts a pending OSLog scan on the original termination event', async () => {
    const data = { terminationReason: 'crash', osLogStatus: 'pending' };
    mockTerminationDetails(data);

    await expect(readDiagnostics()).resolves.toMatchObject({
      status: 'available',
      events: [{ name: 'webview.termination_reason', data }],
    });
  });

  it('preserves only allowlisted WebKit termination details', async () => {
    const data = {
      osLogStatus: 'available',
      webkitTerminationReason: 'invalid_message_to_ui_process',
      gpuProcessExited: true,
      gpuProcessExitReason: 'crash',
      gpuProcessExitDeltaMs: -Number.MAX_SAFE_INTEGER,
      networkProcessExited: true,
      invalidMessage: true,
      rbsInvalidationReason: Number.MAX_SAFE_INTEGER,
      webContentExitDomain: 'signal',
      webContentExitCode: Number.MAX_SAFE_INTEGER,
      webContentFootprintMb: 42,
      webContentJsHeapMb: 12,
      webContentFootprintAgeMs: 0,
    };
    mockTerminationDetails({ ...data, composedMessage: 'synthetic room token', sourcePid: 123 });

    const snapshot = await readDiagnostics();
    expect(snapshot.status).toBe('available');
    expect(snapshot.events[0]?.name).toBe('webview.termination_reason');
    expect(snapshot.events[0]?.data).toEqual(data);
  });

  it('preserves a benign GPU exit without an abnormal flag and an unknown numeric exit domain', async () => {
    const data = {
      gpuProcessExitReason: 'idle_exit',
      gpuProcessExitDeltaMs: 1200,
      webContentExitDomain: 'unknown(1234567890123456789)',
      webContentExitCode: 0,
    };
    mockTerminationDetails(data);

    const snapshot = await readDiagnostics();
    expect(snapshot.status).toBe('available');
    expect(snapshot.events[0]?.data).toEqual(data);
  });

  it.each([
    { osLogStatus: 'corrupt' },
    { webkitTerminationReason: 'ExceededCPULimit' },
    { gpuProcessExited: false },
    { gpuProcessExitReason: 'IdleExit' },
    { gpuProcessExitDeltaMs: 0.5 },
    { gpuProcessExitDeltaMs: Number.MAX_SAFE_INTEGER + 1 },
    { gpuProcessExitDeltaMs: -Number.MAX_SAFE_INTEGER - 1 },
    { networkProcessExited: 1 },
    { invalidMessage: 'true' },
    { rbsInvalidationReason: -1 },
    { webContentExitDomain: 'signal(2)' },
    { webContentExitDomain: 'unknown(-1)' },
    { webContentExitDomain: 'unknown(12345678901234567890)' },
    { webContentExitDomain: 'signal\n' },
    { webContentExitCode: -1 },
    { webContentExitCode: 1.5 },
    { webContentExitCode: Number.MAX_SAFE_INTEGER + 1 },
    { webContentFootprintMb: 2.5 },
    { webContentJsHeapMb: Number.MAX_SAFE_INTEGER + 1 },
    { webContentFootprintAgeMs: -1 },
  ])('rejects invalid WebKit termination details %o', async (invalidField) => {
    mockTerminationDetails({ osLogStatus: 'available', ...invalidField });

    await expect(readDiagnostics()).resolves.toMatchObject({ status: 'invalid', events: [] });
  });

  it('exports allowlisted memory trends with the existing exit evidence', async () => {
    const readings = [
      ...Array.from({ length: 10 }, (_, index) => ({
        ageMs: 600_000 - index * 50_000,
        source: 'debug',
        metrics: { javascript_gc_heap_size_mb: 40, dirty_bmalloc_mb: 70, document_count: 2 },
      })),
      ...Array.from({ length: 10 }, (_, index) => ({
        ageMs: 140_000 - index * 1_000,
        source: 'current',
        metrics: { phys_footprint_mb: 100 },
      })),
      { ageMs: 120_000, source: 'performance', metrics: { javascript_gc_heap_capacity_mb: 20 } },
      { ageMs: 2_000, source: 'warning', metrics: { compressed_mb: 12, dirty_iosurface_mb: 0 } },
      {
        ageMs: 1,
        source: 'relief',
        metrics: { res_swap_before_bytes: 2, res_swap_after_bytes: 1 },
      },
    ];
    const webContentMemory = { readings, omittedCount: 52 };
    mockTerminationDetails({
      webContentMemory: {
        ...webContentMemory,
        readings: readings.map((row) => ({ ...row, pid: 123 })),
      },
      webContentFootprintMb: 0,
    });
    const snapshot = await readDiagnostics();
    expect(snapshot.status).toBe('available');
    expect(snapshot.events[0]?.data).toEqual({ webContentMemory, webContentFootprintMb: 0 });
  });

  it.each([
    [{ ageMs: 0, source: 'arbitrary', metrics: { compressed_mb: 1 } }],
    [{ ageMs: 600_001, source: 'performance', metrics: { compressed_mb: 1 } }],
    [{ ageMs: 0, source: 'performance', metrics: { arbitrary: 1 } }],
    [{ ageMs: 0, source: 'relief', metrics: { res_swap_after_bytes: 1 } }],
  ])('rejects untrusted memory readings %o', (reading) => {
    mockTerminationDetails({ webContentMemory: { readings: [reading], omittedCount: 0 } });
    return expect(readDiagnostics()).resolves.toMatchObject({ status: 'invalid', events: [] });
  });

  it('keeps all three crash pairs with full debug breakdowns', async () => {
    enableNativeDiagnostics();
    const samples = (names: readonly string[], length: number) =>
      Array.from({ length }, () => ({
        ageMs: 600_000,
        reason: 'plugin_panel_close',
        gauges: Object.fromEntries(names.map((name) => [name, 1_234] as const)),
      }));
    const preExitResources = {
      samples: samples(LEGACY_RESOURCE_GAUGES, 20),
      hostPressure: Array.from({ length: 16 }, () => ({ ageMs: 600_000, level: 'critical' })),
    };
    const preExitActivity = {
      samples: samples(ACTIVITY_GAUGES, 18),
      checkpoints: samples(RESOURCE_GAUGES, 5),
      milestones: Array.from({ length: 20 }, () => ({
        ageMs: 600_000,
        phase: 'thread.reconcile.settled',
        open: 50,
        count: 1_234,
      })),
    };
    const metrics = {
      phys_footprint_mb: 1_600,
      javascript_gc_heap_size_mb: 510,
      javascript_gc_heap_capacity_mb: 680,
      javascript_gc_object_count: 1_200_000,
      javascript_gc_protected_object_count: 700,
      javascript_gc_protected_global_object_count: 5,
      document_count: 12,
      compressed_mb: 30,
      dirty_bmalloc_mb: 800,
      dirty_gigacage_mb: 50,
      dirty_isoheap_mb: 18,
      dirty_jsc_jit_mb: 2,
    };
    const readings = [
      ...Array.from({ length: 13 }, (_, i) => ({
        ageMs: 600_000 - i * 40_000,
        source: i < 3 ? 'warning' : 'current',
        metrics: i < 3 ? metrics : { phys_footprint_mb: 1_600 },
      })),
      ...Array.from({ length: 10 }, (_, i) => ({
        ageMs: 590_000 - i * 60_000,
        source: 'debug',
        metrics,
      })),
    ].sort((a, b) => b.ageMs - a.ageMs);
    const events = Array.from({ length: 3 }, (_, crash) => {
      const stamp = { at: 90_000 + crash, monotonicMs: 80_000 + crash, sessionId };
      return [
        {
          ...stamp,
          sequence: crash * 2 + 1,
          name: 'webview.termination_reason',
          data: { osLogStatus: 'available', webContentMemory: { readings, omittedCount: 0 } },
        },
        {
          ...stamp,
          sequence: crash * 2 + 2,
          name: 'webview.terminated',
          data: { preExitResources, preExitActivity },
        },
      ];
    }).flat();
    nativePlugin.read.mockResolvedValue({
      schemaVersion: 1,
      status: 'available',
      currentSessionId: sessionId,
      droppedEventCount: 0,
      events,
    });
    const snapshot = await readDiagnostics();
    expect(snapshot.droppedEventCount).toBe(0);
    expect(snapshot.events).toEqual(events);
  });

  it('round-trips a frozen pre-exit trail into the Attach app logs JSON', async () => {
    enableNativeDiagnostics();
    const preExitResources = {
      samples: [
        { ageMs: 61_054, reason: 'interval', gauges: { sdk_non_live_events: 3 } },
        { ageMs: 54, reason: 'thread_open', gauges: { sdk_non_live_events: 42 } },
      ],
      hostPressure: [{ ageMs: 29, level: 'critical' }],
    };
    const preExitActivity = {
      samples: [{ ageMs: 54, reason: 'thread_open', gauges: { threads: 8 } }],
      checkpoints: [{ ageMs: 300_000, reason: 'start', gauges: { threads: 8 } }],
      milestones: [
        { ageMs: 3_000, open: 2, phase: 'thread.open.start' },
        { ageMs: 300, open: 2, phase: 'thread.viewport.reveal', count: 21 },
      ],
    };
    const event = {
      at: 90_000,
      monotonicMs: 80_000,
      sequence: 2,
      sessionId,
      name: 'webview.terminated',
    };
    const osExit = {
      ...event,
      sequence: 1,
      name: 'webview.termination_reason',
      data: {
        webContentMemory: {
          omittedCount: 0,
          readings: [{ ageMs: 34, source: 'oom', metrics: { phys_footprint_mb: 424 } }],
        },
      },
    };
    nativePlugin.read.mockResolvedValue({
      schemaVersion: 1,
      status: 'available',
      currentSessionId: sessionId,
      droppedEventCount: 0,
      events: [
        osExit,
        {
          ...event,
          data: { preExitResources, preExitActivity: { ...preExitActivity, extra: 'synthetic' } },
        },
      ],
    });

    const { buildDiagnosticsExport } = await import('./diagnosticsExport');
    const { blob } = await buildDiagnosticsExport();
    expect(JSON.parse(await blob.text())).toMatchObject({
      nativeDiagnostics: {
        status: 'available',
        events: [osExit, { ...event, data: { preExitResources, preExitActivity } }],
      },
    });
    expect(await blob.text()).not.toContain('synthetic');
  });

  it.each([
    { samples: [{ ageMs: 0, reason: 'interval', gauges: { arbitrary: 1 } }] },
    { samples: [{ ageMs: 0, reason: 'interval', gauges: { dom_nodes: Infinity } }] },
    { samples: [{ ageMs: -1, reason: 'interval', gauges: { dom_nodes: 1 } }] },
    { samples: [{ ageMs: 0, reason: 'unknown', gauges: { dom_nodes: 1 } }] },
    {
      samples: Array.from({ length: 25 }, () => ({
        ageMs: 0,
        reason: 'hidden',
        gauges: { dom_nodes: 1 },
      })),
    },
    { hostPressure: [{ ageMs: 1, level: 'uiKitWarning' }] },
    { samples: [{ ageMs: 0, reason: 'start', gauges: { threads: 1 } }] },
  ])('rejects untrusted resource history %o', async (invalidHistory) => {
    mockTerminationDetails(
      { preExitResources: { samples: [], hostPressure: [], ...invalidHistory } },
      'webview.terminated'
    );
    await expect(readDiagnostics()).resolves.toMatchObject({ status: 'invalid', events: [] });
  });

  it('exports a milestone-only exit without an empty legacy resource object', async () => {
    const preExitActivity = {
      samples: [],
      checkpoints: [],
      milestones: [{ ageMs: 0, open: 1, phase: 'thread.open.start' }],
    };
    mockTerminationDetails({ preExitActivity }, 'webview.terminated');
    await expect(readDiagnostics()).resolves.toMatchObject({
      status: 'available',
      events: [{ data: { preExitActivity } }],
    });
  });

  it.each([
    { samples: [{ ageMs: 0, reason: 'start', gauges: { dom_nodes: 1 } }] },
    { checkpoints: [{ ageMs: 0, reason: 'start', gauges: { threads: -1 } }] },
    { milestones: [{ ageMs: 0, open: 0, phase: 'thread.open.start' }] },
    { milestones: [{ ageMs: 0, open: 1, phase: 'thread.open.error', count: 17 }] },
    { milestones: [{ ageMs: 0, open: 1, phase: 'thread.arbitrary' }] },
  ])('rejects untrusted activity history %o', async (invalidHistory) => {
    mockTerminationDetails(
      { preExitActivity: { samples: [], checkpoints: [], milestones: [], ...invalidHistory } },
      'webview.terminated'
    );
    await expect(readDiagnostics()).resolves.toMatchObject({ status: 'invalid', events: [] });
  });

  it('keeps the Swift and TypeScript v1 event vocabulary rollback-safe', async () => {
    enableNativeDiagnostics();
    const swiftEventNames = readSwiftEventNames();
    expect(swiftEventNames).toEqual([
      'app.launch',
      'scene.foreground',
      'scene.active',
      'scene.inactive',
      'scene.background',
      'scene.disconnected',
      'memory.warning',
      'navigation.started',
      'navigation.finished',
      'navigation.failed',
      'navigation.provisional_failed',
      'webview.terminated',
      'webview.termination_reason',
    ]);
    nativePlugin.read.mockResolvedValue({
      schemaVersion: 1,
      status: 'available',
      currentSessionId: sessionId,
      events: swiftEventNames.map((name, sequence) => ({
        at: sequence,
        monotonicMs: sequence,
        sequence,
        sessionId,
        name,
      })),
      droppedEventCount: 0,
    });

    const snapshot = await readDiagnostics();

    expect(snapshot.status).toBe('available');
    expect(snapshot.events.map((event) => event.name)).toEqual(swiftEventNames);
  });

  it('reports invalid for malformed native output', async () => {
    enableNativeDiagnostics();
    nativePlugin.read.mockResolvedValue({
      schemaVersion: 1,
      status: 'available',
      currentSessionId: 'not-a-uuid',
      events: [],
      droppedEventCount: 0,
    });

    await expect(readDiagnostics()).resolves.toMatchObject({
      status: 'invalid',
      currentSessionId: null,
      events: [],
    });
  });

  it('reports unavailable when the native call rejects', async () => {
    enableNativeDiagnostics();
    nativePlugin.read.mockRejectedValue(new Error('native secret'));

    await expect(readDiagnostics()).resolves.toMatchObject({
      status: 'unavailable',
      currentSessionId: null,
      events: [],
    });
  });

  it('keeps the newest 128 safe events and accounts for JavaScript-side drops', async () => {
    enableNativeDiagnostics();
    nativePlugin.read.mockResolvedValue({
      schemaVersion: 1,
      status: 'corrupt',
      currentSessionId: sessionId,
      events: Array.from({ length: 130 }, (_, index) => ({
        at: index,
        monotonicMs: index,
        sequence: index,
        sessionId,
        name: 'scene.active',
      })),
      droppedEventCount: 1,
    });

    const snapshot = await readDiagnostics();

    expect(snapshot.status).toBe('corrupt');
    expect(snapshot.events).toHaveLength(128);
    expect(snapshot.events[0]?.sequence).toBe(2);
    expect(snapshot.events[127]?.sequence).toBe(129);
    expect(snapshot.droppedEventCount).toBe(3);
  });
});
