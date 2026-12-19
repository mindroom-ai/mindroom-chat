// @vitest-environment jsdom

import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ResourceSample } from './nativeDiagnosticsBridge';

const native = vi.hoisted(() => ({
  platform: 'ios',
  clearResourceSamples: vi.fn(),
  recordResourceSample: vi.fn<(sample: ResourceSample) => Promise<void>>(),
  recordThreadMilestone: vi.fn(),
}));
vi.mock('@capacitor/core', () => ({
  Capacitor: {
    isNativePlatform: () => native.platform !== 'web',
    getPlatform: () => native.platform,
    isPluginAvailable: () => true,
  },
  ExceptionCode: { Unimplemented: 'UNIMPLEMENTED' },
  registerPlugin: () => native,
}));

beforeEach(() => {
  vi.resetModules();
  vi.stubGlobal('indexedDB', new IDBFactory());
  window.localStorage.clear();
  native.platform = 'ios';
  native.clearResourceSamples.mockReset().mockResolvedValue({ archivedCleared: true });
  native.recordResourceSample.mockReset().mockResolvedValue(undefined);
  native.recordThreadMilestone.mockReset().mockResolvedValue(undefined);
});

afterEach(() => vi.unstubAllGlobals());

describe('explicit Deep trace clear on iOS', () => {
  const debugModeOff = 'Debug Mode off (default recorder clearing)';
  it.each(['no recorder', 'trace off', 'trace on', debugModeOff])(
    'requests the archive wipe with %s',
    async (mode) => {
      const trace = await import('./deepTrace');
      const dispose = mode === 'no recorder' ? undefined : trace.initializeDeepTraceRecorder();
      try {
        if (mode === 'trace on') await trace.setDeepTraceEnabled(true);
        if (mode === debugModeOff) {
          const { setDebugModeEnabled } = await import('./debugMode');
          await setDebugModeEnabled(false);
        } else {
          await trace.clearDeepTrace();
        }
        expect(native.clearResourceSamples).toHaveBeenCalledExactlyOnceWith({
          includeArchived: true,
        });
      } finally {
        dispose?.();
      }
    }
  );

  it('does not resample old seed sizes after Clear or stop, but keeps the cached events', async () => {
    const trace = await import('./deepTrace');
    const { sampleMemory, startMemorySampler } = await import('./memorySampler');
    const seeds = await import('../event-store/cache/threadOpenSeedCache');
    const { createClient, MatrixEvent, Room } = await import('matrix-js-sdk');
    const client = createClient({ baseUrl: 'https://example.test' });
    const room = new Room('!invented:example.test', client, '@user:example.test');
    const event = new MatrixEvent({ event_id: '$seed', content: { body: 'invented' } });
    const dispose = trace.initializeDeepTraceRecorder();
    const stop = startMemorySampler();
    const unregister = seeds.registerThreadSeedMemoryGauge(() => [room]);
    const save = () => seeds.saveThreadOpenSeedSnapshot(room, '$seed', [event]);
    const expectSize = (size: number | undefined) => {
      sampleMemory('interval');
      const sample = native.recordResourceSample.mock.lastCall?.[0];
      expect(sample?.gauges.thread_seed_events).toBe(1);
      expect(sample?.gauges.thread_seed_body_utf16).toBe(size);
    };
    try {
      await trace.setDeepTraceEnabled(true);
      save();
      expectSize(8);
      const clearing = trace.clearDeepTrace();
      expectSize(undefined);
      await clearing;
      expectSize(undefined);
      expect(seeds.getThreadOpenSeedSnapshot(room, '$seed')).toEqual([event]);
      save();
      expectSize(8);
      await trace.setDeepTraceEnabled(false);
      await trace.setDeepTraceEnabled(true);
      expectSize(undefined);
    } finally {
      unregister();
      stop();
      dispose();
    }
  });

  it('keeps safe native milestones when IDB fails, and discards old opens immediately on Clear', async () => {
    const trace = await import('./deepTrace');
    const { startMemorySampler } = await import('./memorySampler');
    const { createTimelineDebugTrace, logTimelineDebug } = await import('./timelineDebug');
    const factory = new IDBFactory();
    const openDatabase = vi.spyOn(factory, 'open').mockImplementation(() => {
      throw new DOMException('Invented storage failure', 'UnknownError');
    });
    vi.stubGlobal('indexedDB', factory);
    const dispose = trace.initializeDeepTraceRecorder();
    const stop = startMemorySampler();
    const open = (root: string) => {
      const id = createTimelineDebugTrace('thread-open', '!invented-room:example.test', root);
      logTimelineDebug(id, 'thread-open-start', undefined, { threadKey: root });
      return id;
    };
    try {
      open('$disabled');
      expect(native.recordThreadMilestone).not.toHaveBeenCalled();
      await trace.setDeepTraceEnabled(true);
      expect(trace.getDeepTraceRuntimeStatus()).toBe('memory-only');
      const first = open('$one');
      const second = open('$one');
      for (let i = 0; i < 8; i += 1) {
        logTimelineDebug(second, 'thread-sdk-bootstrap-ready', { sdkEventCount: 25, id: '$one' });
      }
      expect(native.recordThreadMilestone.mock.calls).toEqual([
        [{ open: 2, phase: 'thread.open.start' }],
        [{ open: 3, phase: 'thread.open.start' }],
        [{ open: 3, phase: 'thread.sdk.ready', count: 25 }],
      ]);
      expect(native.recordResourceSample).toHaveBeenLastCalledWith(
        expect.objectContaining({
          gauges: expect.objectContaining({ thread_opens: 2, distinct_threads_capped: 1 }),
        })
      );

      openDatabase.mockRestore();
      const clearing = trace.clearDeepTrace();
      logTimelineDebug(first, 'thread-open-settled');
      logTimelineDebug(second, 'thread-open-error');
      expect(native.recordThreadMilestone).toHaveBeenCalledTimes(3);
      await clearing;
      open('$two');
      const pending = document.createElement('img');
      pending.src = 'https://example.test/invented.png';
      document.body.append(pending);
      const { sampleMemory } = await import('./memorySampler');
      sampleMemory('plugin_panel_open');
      pending.remove();
      expect(native.recordResourceSample).toHaveBeenLastCalledWith(
        expect.objectContaining({
          gauges: expect.objectContaining({
            thread_opens: 1,
            distinct_threads_capped: 1,
            images_loading: 1,
            plugin_panel_opens: 1,
          }),
        })
      );
      await trace.setDeepTraceEnabled(false);
      open('$disabled-again');
      expect(native.recordThreadMilestone).toHaveBeenCalledTimes(4);
    } finally {
      stop();
      dispose();
    }
  });

  it('waits for native persistence, surfaces write failure, and can retry', async () => {
    const { clearDeepTrace } = await import('./deepTrace');
    let reject!: (error: Error) => void;
    const promise = new Promise<never>((_resolve, fail) => {
      reject = fail;
    });
    native.clearResourceSamples.mockReturnValueOnce(promise);
    const settled = vi.fn();
    const clearing = clearDeepTrace().then(settled, settled);
    await vi.waitFor(() => expect(native.clearResourceSamples).toHaveBeenCalledOnce());
    expect(settled).not.toHaveBeenCalled();
    const error = new Error('Could not clear archived resource samples');
    reject(error);
    await clearing;
    expect(settled).toHaveBeenCalledWith(error);

    await expect(clearDeepTrace()).resolves.toBeUndefined();
    expect(native.clearResourceSamples).toHaveBeenCalledTimes(2);
  });

  it('allows a shell that predates sample collection, not one that acknowledged only the live reset', async () => {
    const { clearDeepTrace } = await import('./deepTrace');
    native.clearResourceSamples.mockRejectedValueOnce({ code: 'UNIMPLEMENTED' });
    await expect(clearDeepTrace()).resolves.toBeUndefined();
    native.clearResourceSamples.mockResolvedValueOnce(undefined);
    await expect(clearDeepTrace()).rejects.toThrow();
  });

  it.each(['web', 'android'])('does not call the native plugin on %s', async (platform) => {
    native.platform = platform;
    const { clearDeepTrace } = await import('./deepTrace');
    await clearDeepTrace();
    expect(native.clearResourceSamples).not.toHaveBeenCalled();
  });
});
