// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DeepTraceData, DeepTraceRuntimeStatus } from './deepTrace';
import {
  MEMORY_SAMPLE_INTERVAL_MS,
  registerMemoryGauge,
  registerMemoryGauges,
  sampleMemory,
  startMemorySampler,
} from './memorySampler';

const native = vi.hoisted(() => ({
  ios: false,
  recordResourceSample: vi.fn(),
  clearResourceSamples: vi.fn(),
}));
vi.mock('@capacitor/core', () => ({
  Capacitor: {
    isNativePlatform: () => native.ios,
    getPlatform: () => (native.ios ? 'ios' : 'web'),
    isPluginAvailable: () => native.ios,
  },
  registerPlugin: () => native,
}));

const trace = vi.hoisted(() => ({
  recording: false,
  listeners: new Set<(status: DeepTraceRuntimeStatus) => void>(),
  record: vi.fn(),
}));

vi.mock('./deepTrace', () => ({
  isDeepTraceRecording: () => trace.recording,
  recordDeepTraceEvent: trace.record,
  subscribeDeepTraceStatus: (listener: (status: DeepTraceRuntimeStatus) => void) => {
    trace.listeners.add(listener);
    listener(trace.recording ? 'recording' : 'disabled');
    return () => trace.listeners.delete(listener);
  },
}));

const setStatus = (status: DeepTraceRuntimeStatus) => {
  trace.recording = status !== 'disabled' && status !== 'unavailable';
  trace.listeners.forEach((listener) => listener(status));
};

const setVisibility = (state: DocumentVisibilityState) => {
  Object.defineProperty(document, 'visibilityState', { configurable: true, value: state });
  document.dispatchEvent(new Event('visibilitychange'));
};

const samples = (): DeepTraceData[] =>
  trace.record.mock.calls
    .filter(([name]) => name === 'memory.sample')
    .map(([, data]) => data as DeepTraceData);

describe('memory sampler', () => {
  const cleanups: Array<() => void> = [];

  beforeEach(() => {
    vi.useFakeTimers();
    trace.recording = false;
    trace.listeners.clear();
    trace.record.mockClear();
    native.ios = false;
    native.recordResourceSample.mockReset().mockResolvedValue(undefined);
    native.clearResourceSamples.mockReset().mockResolvedValue(undefined);
    setVisibility('visible');
  });

  afterEach(() => {
    cleanups.splice(0).forEach((cleanup) => cleanup());
    vi.useRealTimers();
  });

  it('records one sample with every gauge and the reason as a flag', () => {
    trace.recording = true;
    cleanups.push(registerMemoryGauge('rooms', () => 12));
    cleanups.push(registerMemoryGauge('threads', () => 40));

    sampleMemory('thread_open');

    // The media counters go in their own event, ahead of the sample: one event keeps few fields.
    expect(trace.record).toHaveBeenCalledTimes(2);
    expect(trace.record.mock.calls.map(([name]) => name)).toEqual([
      'memory.media',
      'memory.sample',
    ]);
    expect(trace.record).toHaveBeenCalledWith(
      'memory.media',
      expect.objectContaining({
        reason_thread_open: true,
        object_urls: expect.any(Number) as number,
        images: expect.any(Number) as number,
        canvases: expect.any(Number) as number,
      }),
      // Queued; the sample's flush right after writes it.
      { flush: false }
    );
    expect(trace.record).toHaveBeenCalledWith(
      'memory.sample',
      expect.objectContaining({
        reason_thread_open: true,
        rooms: 12,
        threads: 40,
        dom_nodes: expect.any(Number) as number,
        uptime_s: expect.any(Number) as number,
      }),
      // Written at once: the reload it diagnoses would lose a queued sample.
      { flush: true }
    );
    // The reason goes first, ahead of the trace's field limit.
    expect(Object.keys(samples()[0]!)[0]).toBe('reason_thread_open');
  });

  it('sends only allowed counters to iOS on the existing sample cadence, and clears the live trail on stop', () => {
    native.ios = true;
    cleanups.push(
      registerMemoryGauges('matrix', () => ({
        sdk_non_live_events: 12,
        sdk_pending_pagination: -1,
        other: 33,
      }))
    );
    cleanups.push(startMemorySampler());
    sampleMemory('hidden');
    expect(native.recordResourceSample).not.toHaveBeenCalled();
    expect(native.clearResourceSamples).not.toHaveBeenCalled();

    setStatus('recording');
    expect(native.recordResourceSample).toHaveBeenCalledOnce();
    const [sample] = native.recordResourceSample.mock.calls[0] as [
      { gauges: Record<string, number> },
    ];
    expect(sample).toMatchObject({
      reason: 'start',
      gauges: { sdk_non_live_events: 12, canvas_mb: 0 },
    });
    expect(sample.gauges).not.toHaveProperty('other');
    expect(sample.gauges).not.toHaveProperty('sdk_pending_pagination');
    setStatus('disabled');
    sampleMemory('thread_open');
    expect(native.recordResourceSample).toHaveBeenCalledOnce();
    expect(native.clearResourceSamples).toHaveBeenCalledExactlyOnceWith();
  });

  it('writes interval samples with the next batch, and reads a group of gauges in one call', () => {
    trace.recording = true;
    const group = vi.fn(() => ({ rooms: 2, threads: 9, missing: undefined }));
    cleanups.push(registerMemoryGauges('matrix', group));

    sampleMemory('interval');

    expect(group).toHaveBeenCalledOnce();
    expect(samples()[0]).toMatchObject({ rooms: 2, threads: 9 });
    expect(samples()[0]).not.toHaveProperty('missing');
    expect(trace.record).toHaveBeenLastCalledWith('memory.sample', expect.anything(), {
      flush: false,
    });
  });

  it('skips a group that throws and keeps the other gauges', () => {
    trace.recording = true;
    cleanups.push(
      registerMemoryGauges('broken', () => {
        throw new Error('gone');
      })
    );
    cleanups.push(registerMemoryGauge('rooms', () => 3));

    sampleMemory('interval');

    expect(samples()[0]).toMatchObject({ rooms: 3, dom_nodes: expect.any(Number) as number });
  });

  it('skips a gauge that throws or has no value and keeps the others', () => {
    trace.recording = true;
    cleanups.push(
      registerMemoryGauge('broken', () => {
        throw new Error('gone');
      })
    );
    cleanups.push(registerMemoryGauge('missing', () => undefined));
    cleanups.push(registerMemoryGauge('rooms', () => 3));

    sampleMemory('interval');

    const [sample] = samples();
    expect(sample).toMatchObject({ reason_interval: true, rooms: 3 });
    expect(sample).not.toHaveProperty('broken');
    expect(sample).not.toHaveProperty('missing');
  });

  it('watches WebAssembly and object URLs only while the deep trace records', async () => {
    const { createObjectURL } = URL;
    const { instantiate } = WebAssembly;
    // A module that exports one memory of 16 pages (1 MiB).
    const module = new Uint8Array([
      0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, 0x05, 0x03, 0x01, 0x00, 0x10, 0x07, 0x07,
      0x01, 0x03, 0x6d, 0x65, 0x6d, 0x02, 0x00,
    ]);
    const stop = startMemorySampler();
    cleanups.push(stop);
    expect(WebAssembly.instantiate).toBe(instantiate);
    expect(URL.createObjectURL).toBe(createObjectURL);

    setStatus('recording');
    await WebAssembly.instantiate(module);
    expect(samples().at(-1)).not.toHaveProperty('wasm_memory_mb');
    sampleMemory('interval');
    expect(samples().at(-1)).toMatchObject({ wasm_memory_mb: 1 });

    // Off puts the originals back and forgets the memory.
    setStatus('disabled');
    expect(WebAssembly.instantiate).toBe(instantiate);
    expect(URL.createObjectURL).toBe(createObjectURL);
    setStatus('recording');
    expect(samples().at(-1)).not.toHaveProperty('wasm_memory_mb');

    // So does stopping the sampler.
    stop();
    expect(WebAssembly.instantiate).toBe(instantiate);
  });

  it('reads no gauge while the deep trace is off', () => {
    const gauge = vi.fn(() => 1);
    cleanups.push(registerMemoryGauge('rooms', gauge));

    sampleMemory('interval');

    expect(gauge).not.toHaveBeenCalled();
    expect(trace.record).not.toHaveBeenCalled();
  });

  it('leaves an unregistered gauge out, and a newer gauge of the same name in', () => {
    trace.recording = true;
    const unregisterOld = registerMemoryGauge('rooms', () => 1);
    cleanups.push(registerMemoryGauge('rooms', () => 2));
    const unregisterThreads = registerMemoryGauge('threads', () => 5);
    unregisterOld();
    unregisterThreads();

    sampleMemory('interval');

    expect(samples()[0]).toMatchObject({ rooms: 2 });
    expect(samples()[0]).not.toHaveProperty('threads');
  });

  it('samples every minute while recording and visible, and once as the page hides', () => {
    cleanups.push(startMemorySampler());
    vi.advanceTimersByTime(MEMORY_SAMPLE_INTERVAL_MS * 2);
    expect(trace.record).not.toHaveBeenCalled();

    setStatus('recording');
    expect(samples()).toEqual([expect.objectContaining({ reason_start: true })]);
    vi.advanceTimersByTime(MEMORY_SAMPLE_INTERVAL_MS);
    expect(samples()).toHaveLength(2);
    expect(samples()[1]).toMatchObject({ reason_interval: true });

    setVisibility('hidden');
    expect(samples()).toHaveLength(3);
    expect(samples()[2]).toMatchObject({ reason_hidden: true });
    expect(trace.record).toHaveBeenLastCalledWith('memory.sample', expect.anything(), {
      flush: true,
    });
    // Hidden, the timer is stopped.
    vi.advanceTimersByTime(MEMORY_SAMPLE_INTERVAL_MS * 3);
    expect(samples()).toHaveLength(3);

    setVisibility('visible');
    vi.advanceTimersByTime(MEMORY_SAMPLE_INTERVAL_MS);
    expect(samples()).toHaveLength(4);
  });

  it('mirrors an iOS sample immediately on foreground, only while tracing', () => {
    native.ios = true;
    cleanups.push(startMemorySampler());
    setStatus('recording');
    setVisibility('hidden');
    vi.advanceTimersByTime(MEMORY_SAMPLE_INTERVAL_MS * 2);
    expect(native.recordResourceSample).toHaveBeenCalledTimes(2);

    setVisibility('visible');
    expect(native.recordResourceSample).toHaveBeenLastCalledWith(
      expect.objectContaining({ reason: 'interval' })
    );
    expect(native.recordResourceSample).toHaveBeenCalledTimes(3);

    setStatus('disabled');
    setVisibility('hidden');
    setVisibility('visible');
    vi.advanceTimersByTime(MEMORY_SAMPLE_INTERVAL_MS);
    expect(native.recordResourceSample).toHaveBeenCalledTimes(3);
  });

  it('stops with the deep trace, and starting twice runs one sampler', () => {
    const stop = startMemorySampler();
    expect(startMemorySampler()).toBe(stop);
    cleanups.push(stop);
    setStatus('recording');
    vi.advanceTimersByTime(MEMORY_SAMPLE_INTERVAL_MS);
    expect(samples()).toHaveLength(2);

    setStatus('disabled');
    trace.record.mockClear();
    vi.advanceTimersByTime(MEMORY_SAMPLE_INTERVAL_MS * 3);
    setVisibility('hidden');
    expect(trace.record).not.toHaveBeenCalled();
  });

  it('records nothing once stopped', () => {
    const stop = startMemorySampler();
    setStatus('recording');
    stop();
    trace.record.mockClear();

    vi.advanceTimersByTime(MEMORY_SAMPLE_INTERVAL_MS * 2);
    setVisibility('hidden');

    expect(trace.record).not.toHaveBeenCalled();
    expect(trace.listeners.size).toBe(0);
  });

  it('counts light DOM nodes, open shadow roots, and nested shadow DOM nodes', () => {
    trace.recording = true;
    sampleMemory('interval');
    expect(samples().at(-1)).toMatchObject({
      dom_nodes: document.getElementsByTagName('*').length,
      shadow_roots: 0,
      shadow_dom_nodes: 0,
    });

    const host = document.createElement('div');
    const closedHost = document.createElement('div');
    closedHost.attachShadow({ mode: 'closed' }).append(document.createElement('span'));
    const shadow = host.attachShadow({ mode: 'open' });
    const innerHost = document.createElement('section');
    shadow.append(document.createElement('p'), innerHost);
    document.body.append(host, closedHost);
    cleanups.push(() => {
      host.remove();
      closedHost.remove();
    });

    sampleMemory('interval');
    expect(samples().at(-1)).toMatchObject({
      dom_nodes: document.getElementsByTagName('*').length,
      shadow_roots: 1,
      shadow_dom_nodes: 2,
    });

    const nestedShadow = innerHost.attachShadow({ mode: 'open' });
    nestedShadow.append(document.createElement('span'), document.createElement('em'));

    sampleMemory('interval');
    expect(samples().at(-1)).toMatchObject({
      dom_nodes: document.getElementsByTagName('*').length,
      shadow_roots: 2,
      shadow_dom_nodes: 4,
    });
  });

  it.each(['plugin_panel_open', 'plugin_panel_close'] as const)(
    'records %s with its reason flag and flushes immediately',
    (reason) => {
      trace.recording = true;
      sampleMemory(reason);

      const reasonKey = `reason_${reason}`;
      expect(trace.record).toHaveBeenCalledWith(
        'memory.media',
        expect.objectContaining({ [reasonKey]: true }),
        { flush: false }
      );
      expect(trace.record).toHaveBeenLastCalledWith(
        'memory.sample',
        expect.objectContaining({ [reasonKey]: true }),
        { flush: true }
      );
    }
  );
});
