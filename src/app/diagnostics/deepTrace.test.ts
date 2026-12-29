// @vitest-environment jsdom

import 'fake-indexeddb/auto';
import type { JSDOM } from 'jsdom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { holdModalSheet } from '../lib/portalOverlay';
import { classifyFlightRecorderAction } from './flightRecorder';
import { logTimelineDebug } from './timelineDebug';
import { registerMemoryGauge, sampleMemory } from './memorySampler';
import { SCHEDULER_WAKEUP_REPLACED_EVENT } from './schedulerWakeup';
import { THREAD_TRACE_PHASES } from './threadTraceSchema';
import {
  classifyDeepTraceNetworkRequest,
  classifyDeepTraceRoute,
  clearDeepTrace,
  DEEP_TRACE_DB_NAME,
  DEEP_TRACE_ENABLED_KEY,
  DEEP_TRACE_MAX_EVENTS,
  DEEP_TRACE_MAX_PENDING_EVENTS,
  getDeepTraceEnabled,
  getDeepTraceHealthSnapshot,
  initializeDeepTraceRecorder,
  isDeepTraceRecording,
  measureDeepTracePhase,
  readDeepTraceMemorySnapshot,
  readDeepTraceSnapshot,
  recordDeepTraceEvent,
  recordSavedReplayFailure,
  recordSyncStoreFailure,
  setDeepTraceEnabled,
  traceDeepDiagnosticFetch,
} from './deepTrace';

declare const jsdom: JSDOM;

class MemoryStorage implements Storage {
  readonly values = new Map<string, string>();

  get length() {
    return this.values.size;
  }

  clear() {
    this.values.clear();
  }

  getItem(key: string) {
    return this.values.get(key) ?? null;
  }

  key(index: number) {
    return Array.from(this.values.keys())[index] ?? null;
  }

  removeItem(key: string) {
    this.values.delete(key);
  }

  setItem(key: string, value: string) {
    this.values.set(key, value);
  }
}

describe('opt-in deep diagnostic trace', () => {
  let storage: MemoryStorage;
  let dispose: (() => void) | undefined;

  beforeEach(async () => {
    // The recorder's one-second loop timer records a navigation event on its first tick and a
    // stall event on a late one. A test that runs past a second on a busy machine found them
    // after its own events, so the timer only ticks when a test advances it.
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    storage = new MemoryStorage();
    dispose = initializeDeepTraceRecorder(storage);
    await clearDeepTrace();
  });

  afterEach(async () => {
    await setDeepTraceEnabled(false, storage);
    dispose?.();
    dispose = undefined;
    await clearDeepTrace();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('records nothing until the device-local preference is enabled', async () => {
    recordDeepTraceEvent('test.before_enable', { count: 1 });

    expect(getDeepTraceEnabled(storage)).toBe(false);
    expect((await readDeepTraceSnapshot()).events).toEqual([]);

    expect(await setDeepTraceEnabled(true, storage)).toBe(true);
    recordDeepTraceEvent('test.after_enable', { count: 2, ready: true });

    const snapshot = await readDeepTraceSnapshot();
    expect(storage.getItem(DEEP_TRACE_ENABLED_KEY)).toBe('1');
    expect(snapshot.status).toBe('recording');
    expect(snapshot.events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: 'trace.session.start' }),
        expect.objectContaining({
          name: 'test.after_enable',
          data: { count: 2, ready: true },
        }),
      ])
    );
    expect(snapshot.events).not.toEqual(
      expect.arrayContaining([expect.objectContaining({ name: 'test.before_enable' })])
    );
  });

  it('retains only allowlisted agent camera events and no error strings', async () => {
    await setDeepTraceEnabled(true, storage);
    const names = [
      'calls.agent_camera.interrupted',
      'calls.agent_camera.recovered',
      ...[
        'binding_or_publication',
        'hidden',
        'input_error',
        'peer_refusal',
        'permission',
        'stop',
        'timeout',
      ].map((reason) => `calls.agent_camera.stopped.${reason}`),
    ];
    for (const name of names) recordDeepTraceEvent(name, { error: 'synthetic input error' });
    recordDeepTraceEvent('calls.agent_camera.stopped.unknown');
    const events = (await readDeepTraceSnapshot()).events.filter(({ name }) =>
      name.startsWith('calls.agent_camera.')
    );
    expect(events.map(({ name, data }) => [name, data])).toEqual(
      names.map((name) => [name, undefined])
    );
  });

  it('stops capture immediately while retaining the bounded trace for export', async () => {
    await setDeepTraceEnabled(true, storage);
    recordDeepTraceEvent('test.before_disable');
    await setDeepTraceEnabled(false, storage);
    recordDeepTraceEvent('test.after_disable');

    const snapshot = await readDeepTraceSnapshot();
    expect(snapshot.status).toBe('disabled');
    expect(snapshot.events.map((event) => event.name)).toContain('test.before_disable');
    expect(snapshot.events.map((event) => event.name)).toContain('trace.session.stop');
    expect(snapshot.events.map((event) => event.name)).not.toContain('test.after_disable');
  });

  it('persists a clean stop marker when the recorder is disposed', async () => {
    await setDeepTraceEnabled(true, storage);

    dispose?.();
    dispose = undefined;

    expect((await readDeepTraceSnapshot()).events.map((event) => event.name)).toContain(
      'trace.session.stop'
    );
  });

  it('keeps dynamic metadata numeric and rejects unsafe event names', async () => {
    await setDeepTraceEnabled(true, storage);
    recordDeepTraceEvent('test.safe', {
      count: 3,
      finite: Number.POSITIVE_INFINITY,
      // Runtime validation protects the export even if an unchecked caller bypasses TypeScript.
      private_text: 'secret message' as never,
    });
    recordDeepTraceEvent('secret room/id');
    recordDeepTraceEvent('interaction.open.private-room');

    const json = JSON.stringify(await readDeepTraceSnapshot());
    expect(json).not.toContain('secret message');
    expect(json).not.toContain('secret room');
    expect(json).not.toContain('private-room');
    expect(json).not.toContain('finite');
    expect(json).toContain('"count":3');
  });

  it('exports all interactive swipe phases with only numeric and boolean fields', async () => {
    await setDeepTraceEnabled(true, storage);
    const phases = ['lock', 'settle', 'commit', 'handoff_start', 'handoff_end', 'abort'];
    for (const phase of [...phases, 'unknown']) {
      recordDeepTraceEvent(`navigation.interactive_swipe.${phase}`, {
        body_start: false,
        progress: 0.25,
        route: '/example',
        nonfinite: Number.POSITIVE_INFINITY,
      });
    }

    const { events } = await readDeepTraceSnapshot();
    expect(
      events
        .filter(({ name }) => name.startsWith('navigation.interactive_swipe.'))
        .map(({ name, data }) => ({ name, data }))
    ).toEqual(
      phases.map((phase) => ({
        name: `navigation.interactive_swipe.${phase}`,
        data: { body_start: false, progress: 0.25 },
      }))
    );
  });

  it('retains every metric declared by the thread trace schema', async () => {
    await setDeepTraceEnabled(true, storage);
    for (const [phase, [, fields]] of Object.entries(THREAD_TRACE_PHASES)) {
      const payload = Object.fromEntries(fields.map((field, index) => [field, index + 100]));
      logTimelineDebug('thread-open#7#synthetic', phase, payload);
    }
    const snapshot = await readDeepTraceSnapshot();
    for (const [name, fields] of Object.values(THREAD_TRACE_PHASES)) {
      const event = snapshot.events.find((entry) => entry.name === name);
      expect(event?.data?.trace_id).toBe(7);
      expect(Object.values(event?.data ?? {}).sort((a, b) => Number(a) - Number(b))).toEqual([
        7,
        ...fields.map((_, index) => index + 100),
      ]);
    }
  });

  it('exports only the page-local counter and allowlisted viewport metrics', async () => {
    await setDeepTraceEnabled(true, storage);
    const getItem = vi.spyOn(Storage.prototype, 'getItem');
    logTimelineDebug(
      'thread-open#7#private-room#private-thread',
      'thread-viewport-contact',
      {
        scrollTop: 0,
        scrollHeight: 2100,
        openingActive: false,
        clientHeight: -1,
        rowCount: 2,
        privateId: 42,
      },
      { deepTraceOnly: true }
    );
    expect(getItem).not.toHaveBeenCalled();
    const { events } = await readDeepTraceSnapshot();
    expect(events.find(({ name }) => name === 'thread.viewport.contact')?.data).toEqual({
      trace_id: 7,
      scroll_top: 0,
      scroll_height: 2100,
      opening_active: false,
    });
  });

  it('exports attempted and committed thread state without identifiers or message text', async () => {
    await setDeepTraceEnabled(true, storage);
    logTimelineDebug('thread-open#7#private-room#private-thread', 'thread-render-snapshot', {
      eventCount: 0,
      modelEventCount: 3,
      modelReplyCount: 2,
      loadedReplyCount: 0,
      renderableReplyCount: 0,
      mountedReplyCount: 0,
      expectedReplyCount: 2,
      rootMounted: false,
      virtualItemCount: 0,
      cacheHydrated: false,
      sdkReady: false,
      loading: false,
      loadError: false,
      renderAttemptCount: 3,
      commitCount: 1,
      attemptedEventCount: 3,
      attemptedSdkReady: true,
      attemptedCacheHydrated: true,
      body: 'private message',
    });
    const snapshot = await readDeepTraceSnapshot();
    const event = snapshot.events.find((entry) => entry.name === 'thread.render');
    expect(event?.data).toMatchObject({
      trace_id: 7,
      event_count: 0,
      render_attempt_count: 3,
      commit_count: 1,
      attempted_event_count: 3,
      attempted_sdk_ready: true,
      attempted_cache_hydrated: true,
    });
    expect(JSON.stringify(event)).not.toContain('private');
    logTimelineDebug('thread-open#7#private-room', 'thread-render-scheduler', {
      source: 3,
      delayMs: 50,
      visible: true,
    });
    expect((await readDeepTraceSnapshot()).events).toContainEqual(
      expect.objectContaining({
        name: 'thread.scheduler',
        data: { trace_id: 7, source: 3, delay_ms: 50, visible: true },
      })
    );
  });

  it('records React Scheduler wakeup replacements with only their delay', async () => {
    await setDeepTraceEnabled(true, storage);

    window.dispatchEvent(
      new CustomEvent(SCHEDULER_WAKEUP_REPLACED_EVENT, { detail: { elapsedMs: 251.37 } })
    );
    window.dispatchEvent(
      new CustomEvent(SCHEDULER_WAKEUP_REPLACED_EVENT, { detail: { elapsedMs: 'private' } })
    );

    const snapshot = await readDeepTraceSnapshot();
    const replacements = snapshot.events.filter(
      (event) => event.name === 'performance.scheduler_wakeup_replaced'
    );
    expect(replacements.map((event) => event.data)).toEqual([{ elapsed_ms: 251.4 }, undefined]);
    expect(JSON.stringify(snapshot)).not.toContain('private');
  });

  it('records an IndexedDB loss recovery reload with its age', async () => {
    await setDeepTraceEnabled(true, storage);

    recordDeepTraceEvent('storage.indexeddb_loss_reload', { reload_ms_ago: 1_500 });

    const snapshot = await readDeepTraceSnapshot();
    expect(snapshot.events).toContainEqual(
      expect.objectContaining({
        name: 'storage.indexeddb_loss_reload',
        data: { reload_ms_ago: 1_500 },
      })
    );
  });

  it('records a sync store failure with the code of its error', async () => {
    await setDeepTraceEnabled(true, storage);

    recordSyncStoreFailure('failed', new DOMException('private detail', 'UnknownError'));
    recordSyncStoreFailure('stopped', new TypeError('private detail'));
    recordSyncStoreFailure('degraded', new DOMException('private detail', 'QuotaExceededError'));

    const snapshot = await readDeepTraceSnapshot();
    expect(snapshot.events).toContainEqual(
      expect.objectContaining({ name: 'storage.sync_store.failed', data: { error_code: 13 } })
    );
    expect(snapshot.events).toContainEqual(
      expect.objectContaining({ name: 'storage.sync_store.stopped', data: { error_code: 7 } })
    );
    expect(snapshot.events).toContainEqual(
      expect.objectContaining({ name: 'storage.sync_store.degraded', data: { error_code: 12 } })
    );
    expect(JSON.stringify(snapshot)).not.toContain('private');
  });

  it('records a failed replay of the saved sync with the code of its error', async () => {
    await setDeepTraceEnabled(true, storage);

    recordSavedReplayFailure(new TypeError('private detail'));

    const snapshot = await readDeepTraceSnapshot();
    expect(snapshot.events).toContainEqual(
      expect.objectContaining({ name: 'sync.saved_replay.failed', data: { error_code: 7 } })
    );
    expect(JSON.stringify(snapshot)).not.toContain('private');
  });

  it('records call ring trace events with numeric and boolean fields only', async () => {
    await setDeepTraceEnabled(true, storage);

    recordDeepTraceEvent('calls.ring.join.ring', {
      encrypted: true,
      people_in_call: 0,
      direct: false,
      joined_members: 3,
      room_id: '!secret:example.org',
    });
    recordDeepTraceEvent('calls.ring.membership_echo', {
      has_event_id: true,
      old_member_count: 0,
      member_count: 1,
    });
    recordDeepTraceEvent('calls.ring.local_echo.not_sent', {
      encrypted: false,
      http_status: 500,
      has_error: true,
    });
    recordDeepTraceEvent('calls.ring.sent.ring', { has_event_id: true });
    recordDeepTraceEvent('calls.ring.missing_echo', {
      has_membership_event_id: false,
      member_count: 1,
      timeout_ms: 3000,
    });

    const snapshot = await readDeepTraceSnapshot();
    const names = snapshot.events.map((event) => event.name);
    expect(names).toEqual(
      expect.arrayContaining([
        'calls.ring.join.ring',
        'calls.ring.membership_echo',
        'calls.ring.local_echo.not_sent',
        'calls.ring.sent.ring',
        'calls.ring.missing_echo',
      ])
    );
    expect(snapshot.events).toContainEqual(
      expect.objectContaining({
        name: 'calls.ring.join.ring',
        data: { encrypted: true, people_in_call: 0, direct: false, joined_members: 3 },
      })
    );
    expect(JSON.stringify(snapshot)).not.toContain('secret');
  });

  it('keeps memory samples with their reason flag and numeric gauges', async () => {
    await setDeepTraceEnabled(true, storage);
    const unregister = registerMemoryGauge('room_live_events', () => 1_234);

    sampleMemory('interval');
    unregister();

    const snapshot = await readDeepTraceSnapshot();
    const sample = snapshot.events.find((event) => event.name === 'memory.sample');
    expect(sample?.data).toMatchObject({
      reason_interval: true,
      dom_nodes: expect.any(Number) as number,
      shadow_roots: expect.any(Number) as number,
      shadow_dom_nodes: expect.any(Number) as number,
      uptime_s: expect.any(Number) as number,
      room_live_events: 1_234,
    });
  });

  it('keeps every media counter beside the sample, within the field limit', async () => {
    await setDeepTraceEnabled(true, storage);

    sampleMemory('interval');

    const snapshot = await readDeepTraceSnapshot();
    const media = snapshot.events.find((event) => event.name === 'memory.media');
    expect(Object.keys(media?.data ?? {}).sort()).toEqual([
      'canvas_mb',
      'canvases',
      'image_decoded_mb',
      'images',
      'media_elements',
      'object_url_mb',
      'object_urls',
      'reason_interval',
    ]);
  });

  it('samples memory as a thread opens', async () => {
    await setDeepTraceEnabled(true, storage);

    logTimelineDebug('thread-open#7#room', 'thread-open-start', {
      shouldScrollToLatestOnOpen: true,
    });

    const snapshot = await readDeepTraceSnapshot();
    const names = snapshot.events.map((event) => event.name);
    expect(names).toContain('thread.open.start');
    expect(names.indexOf('memory.sample')).toBeGreaterThan(names.indexOf('thread.open.start'));
    expect(snapshot.events.find((event) => event.name === 'memory.sample')?.data).toMatchObject({
      reason_thread_open: true,
    });
  });

  it('records cache database stalls', async () => {
    expect(isDeepTraceRecording()).toBe(false);
    await setDeepTraceEnabled(true, storage);
    expect(isDeepTraceRecording()).toBe(true);
    const names = [
      'storage.cache.close',
      'storage.cache.eviction',
      'storage.cache.open_settled',
      'storage.cache.open_stalled',
      'storage.cache.transaction_settled',
      'storage.cache.transaction_stalled',
    ];
    names.forEach((name) => recordDeepTraceEvent(name, { readwrite: true, events: true }));

    const snapshot = await readDeepTraceSnapshot();
    expect(snapshot.events.filter((event) => names.includes(event.name))).toHaveLength(6);
  });

  it('captures JavaScriptCore stack locations without retaining stack text', async () => {
    await setDeepTraceEnabled(true, storage);
    const reason = new TypeError('private rejection message');
    reason.stack =
      'loadThreads@https://cdn.private.test/app.js:42:7\n' +
      `global code@${window.location.origin}/index.js:8:3`;
    const rejection = new Event('unhandledrejection') as PromiseRejectionEvent;
    Object.defineProperty(rejection, 'reason', { value: reason });

    window.dispatchEvent(rejection);

    const snapshot = await readDeepTraceSnapshot();
    expect(snapshot.events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          name: 'error.unhandled_rejection',
          data: expect.objectContaining({
            error_code: 7,
            source_code: 2,
            line: 42,
            column: 7,
          }),
        }),
      ])
    );
    expect(JSON.stringify(snapshot)).not.toContain('private rejection message');
    expect(JSON.stringify(snapshot)).not.toContain('cdn.private.test');
  });

  it('ignores coordinate-like error text and classifies a bare async V8 frame', async () => {
    await setDeepTraceEnabled(true, storage);
    const reason = new TypeError(
      'contact user@private.test:77:2 (https://private.test/fake.js:99:4)'
    );
    reason.stack = `${reason.name}: ${reason.message}\n    at async https://cdn.private.test/app.js:12:5`;
    const rejection = new Event('unhandledrejection') as PromiseRejectionEvent;
    Object.defineProperty(rejection, 'reason', { value: reason });

    window.dispatchEvent(rejection);

    const snapshot = await readDeepTraceSnapshot();
    expect(snapshot.events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          name: 'error.unhandled_rejection',
          data: expect.objectContaining({
            source_code: 2,
            line: 12,
            column: 5,
          }),
        }),
      ])
    );
    expect(JSON.stringify(snapshot)).not.toContain('private.test');
    expect(JSON.stringify(snapshot)).not.toContain('fake.js');
  });

  it('records ResizeObserver loop errors as code 14 without storing or suppressing the message', async () => {
    await setDeepTraceEnabled(true, storage);
    const example = new ErrorEvent('error', {
      cancelable: true,
      message: 'ResizeObserver loop completed with undelivered notifications. Example fixture',
    });
    expect(window.dispatchEvent(example)).toBe(true);
    window.dispatchEvent(new ErrorEvent('error', { error: new TypeError('Example script error') }));
    const { events } = await readDeepTraceSnapshot();
    const errors = events.filter(({ name }) => name === 'error.global');
    expect(errors.map(({ data }) => data?.error_code)).toEqual([14, 7]);
    expect(JSON.stringify(errors)).not.toContain('Example');
  });

  it.each(['named', 'bare', 'async'] as const)('uses the last %s V8 anchor', async (form) => {
    await setDeepTraceEnabled(true, storage);
    const origin = window.location.origin;
    const initial = `${origin}/assets/initial-Canary01.js`;
    const lazy = `${origin}/assets/route-Canary02.js?example-query#example-fragment`;
    const location = `${initial}:101:201`;
    const thrown = new TypeError(
      `example message\nfake@${initial}:801:802\n    at ${location}\n    at ${initial}:803:804`
    );
    const anchor = { named: `guard (${location})`, bare: location, async: `async ${location}` };
    const stack = [
      `${thrown.name}: ${thrown.message}`,
      `    at ${anchor[form]}`,
      `    at https://external.example/assets/initial-Canary01.js:805:806`,
      `    at external (https://external.example/example.js?from=(${initial}:816:817)`,
      `    at chrome-extension://example/assets/initial-Canary01.js:807:808`,
      `    at ${origin}/off-app/assets/initial-Canary01.js:809:810`,
      `    at ${origin}/assets/not-built.js:811:812`,
      `    at ${initial}:0:813`,
      `    at ${initial}:814:9007199254740992`,
      `    at ${initial}:815`,
      `    at exampleFramework (${initial}:102:202)`,
      `    at exampleFramework (${initial}:103:203)`,
      `    at async ${lazy}:104:204`,
      ...Array.from({ length: 7 }, (_, i) => `    at ${initial}:${105 + i}:${205 + i}`),
    ].join('\n');
    const readStack = vi.fn(() => stack);
    Object.defineProperty(thrown, 'stack', { get: readStack });
    thrown.message = 'example message';

    const event = new ErrorEvent('error', {
      error: thrown,
      message: thrown.message,
      filename: initial,
      lineno: 101,
      colno: 201,
      cancelable: true,
    });
    expect(window.dispatchEvent(event)).toBe(true);
    expect(getDeepTraceHealthSnapshot().flushing).toBe(true);

    const expected: Record<string, number> = {
      error_code: 7,
      source_code: 1,
      line: 101,
      column: 201,
    };
    for (let frame = 1; frame <= 10; frame += 1) {
      expected[`frame_${frame}_line`] = 100 + frame;
      expected[`frame_${frame}_column`] = 200 + frame;
      expected[`frame_${frame}_script`] = frame === 4 ? 0 : 1;
    }
    for (const snapshot of [readDeepTraceMemorySnapshot(), await readDeepTraceSnapshot()]) {
      const errors = snapshot.events.filter(({ name }) => name === 'error.global');
      expect(errors.map(({ data }) => data)).toEqual([expected]);
      expect(JSON.stringify(errors)).not.toMatch(/example|Canary|\/assets\//);
    }
    expect(readStack).toHaveBeenCalledOnce();
  });

  it.each([
    ['https://app.example', '/team/chat', '/'],
    ['https://app.example', '/team/chat', '/team/chat/'],
    ['capacitor://localhost', '/', '/'],
  ])(
    'keeps JavaScriptCore call sites on %s with router base %s and build base %s',
    async (origin, base, buildBase) => {
      const previousUrl = window.location.href;
      jsdom.reconfigure({ url: `${origin}${base}` });
      vi.stubGlobal('__APP_BASE_PATH__', base);
      vi.stubEnv('BASE_URL', buildBase);
      try {
        await setDeepTraceEnabled(true, storage);
        const assets = `${origin}${buildBase}assets`;
        const thrown = new RangeError('example message');
        thrown.stack = [
          'nativeJob@[native code]',
          `guard@${assets}/initial-Canary01.js:40:2`,
          `unrelated@${assets.replace('://', '://other.')}/initial-Canary01.js:99:9`,
          `wrongProtocol@${assets.replace(/^\w+:/, 'http:')}/initial-Canary01.js:98:9`,
          `@${assets}/initial-Canary01.js:41:3`,
          `global code@${assets}/index-Canary02.js:42:4`,
        ].join('\n');
        window.dispatchEvent(new ErrorEvent('error', { error: thrown, lineno: 9, colno: 1 }));
        expect(
          readDeepTraceMemorySnapshot().events.find(({ name }) => name === 'error.global')?.data
        ).toEqual({
          error_code: 4,
          source_code: 0,
          line: 9,
          column: 1,
          frame_1_line: 40,
          frame_1_column: 2,
          frame_1_script: 1,
          frame_2_line: 41,
          frame_2_column: 3,
          frame_2_script: 1,
          frame_3_line: 42,
          frame_3_column: 4,
          frame_3_script: 0,
        });
      } finally {
        vi.unstubAllEnvs();
        vi.unstubAllGlobals();
        jsdom.reconfigure({ url: previousUrl });
      }
    }
  );

  it.each([false, true])(
    'omits call sites when the cached V8 header is stale (oversize: %s)',
    async (oversize) => {
      await setDeepTraceEnabled(true, storage);
      const filename = `${window.location.origin}/assets/initial-Canary01.js`;
      const fakeFrame = oversize
        ? `fake@${filename}:803:804`
        : `    at fake (${filename}:803:804)`;
      const padding = oversize ? `\n${'x'.repeat(16 * 1024)}` : '';
      const thrown = new TypeError(`example before rethrow\n${fakeFrame}${padding}`);
      expect(thrown.stack).toContain(fakeFrame);
      thrown.message = oversize ? 'example after rethrow' : 'example before rethrow';

      window.dispatchEvent(
        new ErrorEvent('error', { error: thrown, filename, lineno: 9, colno: 1 })
      );
      expect(
        (await readDeepTraceSnapshot()).events.find(({ name }) => name === 'error.global')?.data
      ).toEqual({ error_code: 7, source_code: 1, line: 9, column: 1 });
    }
  );

  it('keeps only the event location for nonmatching, mixed, or oversize stacks', async () => {
    await setDeepTraceEnabled(true, storage);
    const filename = `${window.location.origin}/assets/initial-Canary01.js`;
    const location = `${filename}:9:1`;
    for (const stack of [
      `TypeError\n    at https://external.example/?from=${location}\n    at ${filename}:20:30`,
      `    at ${location}\n@${filename}:20:30`,
      `TypeError\n    at ${location}\n    at ${'x'.repeat(16 * 1024)}`,
    ]) {
      const thrown = new TypeError();
      thrown.stack = stack;
      window.dispatchEvent(
        new ErrorEvent('error', { error: thrown, filename, lineno: 9, colno: 1 })
      );
    }
    const { events } = readDeepTraceMemorySnapshot();
    const fallback = { error_code: 7, source_code: 1, line: 9, column: 1 };
    expect(events.filter(({ name }) => name === 'error.global').map(({ data }) => data)).toEqual([
      fallback,
      fallback,
      fallback,
    ]);
  });

  it('does not read stacks off or from non-Errors, and still records errors with unusable stacks', async () => {
    const readStack = vi.fn(() => {
      throw new Error('example getter failure');
    });
    const thrown = Object.defineProperty(new TypeError(), 'stack', { get: readStack });
    // Keep Vitest from forwarding synthetic window errors as uncaught test failures.
    const ignore = () => undefined;
    window.addEventListener('error', ignore);
    const emit = (error: unknown) => window.dispatchEvent(new ErrorEvent('error', { error }));
    try {
      emit(thrown);
    } finally {
      window.removeEventListener('error', ignore);
    }
    expect(readStack).not.toHaveBeenCalled();
    expect(readDeepTraceMemorySnapshot().events).toEqual([]);

    await setDeepTraceEnabled(true, storage);
    emit(thrown);
    emit({
      get stack() {
        return readStack();
      },
    });
    emit(Object.defineProperty(new TypeError(), 'stack', { value: 123 }));
    emit(Object.defineProperty(new TypeError(), 'stack', { value: undefined }));
    const farFrame = new TypeError(`example ${'x'.repeat(64 * 1024)}`);
    farFrame.stack = `${farFrame.name}: ${farFrame.message}\n    at ${window.location.origin}/assets/initial-Canary01.js:20:30`;
    emit(farFrame);
    expect(readStack).toHaveBeenCalledOnce();
    const { events } = readDeepTraceMemorySnapshot();
    expect(events.filter(({ name }) => name === 'error.global').map(({ data }) => data)).toEqual(
      [7, 9, 7, 7, 7].map((error_code) => ({ error_code, source_code: 0, line: 0, column: 0 }))
    );
  });

  it('captures allowlisted keyboard evidence exactly once per event while enabled', async () => {
    const editor = document.body.appendChild(document.createElement('textarea'));
    editor.value = 'fixture editor text';
    const emit = (type: string) =>
      window.dispatchEvent(new CustomEvent(type, { detail: { keyboardHeight: 300, id: 42 } }));
    const evidence = async () =>
      (await readDeepTraceSnapshot()).events.filter(({ name }) => name.startsWith('keyboard.'));
    try {
      emit('keyboardWillShow');
      expect(await evidence()).toEqual([]);
      await setDeepTraceEnabled(true, storage);

      editor.focus();
      emit('keyboardWillShow');
      emit('keyboardDidShow');
      editor.blur();
      emit('keyboardWillHide');
      emit('keyboardDidHide');
      recordDeepTraceEvent('keyboard.did_hide', {
        layout_height: Infinity,
        editor_focused: 'fixture',
        id: 42,
      });

      await setDeepTraceEnabled(false, storage);
      emit('keyboardDidShow');
      await setDeepTraceEnabled(true, storage);
      emit('keyboardDidHide');

      const snapshot = (editorFocused: boolean) => ({
        editor_focused: editorFocused,
        layout_height: window.innerHeight,
      });
      expect((await evidence()).map(({ name, data }) => [name, data])).toEqual([
        ['keyboard.will_show', snapshot(true)],
        ['keyboard.did_show', snapshot(true)],
        ['keyboard.will_hide', snapshot(false)],
        ['keyboard.did_hide', snapshot(false)],
        ['keyboard.did_hide', undefined],
        ['keyboard.did_hide', snapshot(false)],
      ]);
    } finally {
      editor.remove();
    }
  });

  it('records focus and layout height alongside phone slide shield hits', async () => {
    await setDeepTraceEnabled(true, storage);
    const stage = document.createElement('div');
    stage.setAttribute('data-swipe-thread-stage', '');
    const shield = document.createElement('div');
    shield.setAttribute('data-swipe-hold-shield', '');
    const child = stage.appendChild(document.createElement('div'));
    const editor = stage.appendChild(document.createElement('textarea'));
    stage.append(shield);
    document.body.append(stage);
    try {
      editor.focus();
      shield.dispatchEvent(new Event('pointerdown', { bubbles: true }));
      child.dispatchEvent(new Event('pointerdown', { bubbles: true }));
      shield.remove();
      editor.blur();
      child.dispatchEvent(new Event('pointerdown', { bubbles: true }));
      const { events } = await readDeepTraceSnapshot();
      const taps = events.filter(({ name }) => name === 'interaction.pointer.surface.app');
      expect(taps.map(({ data }) => data?.phone_slide_shield_hit)).toEqual([
        true,
        false,
        undefined,
      ]);
      expect(taps.map(({ data }) => data?.editor_focused)).toEqual([true, true, false]);
      for (const { data } of taps) expect(data?.layout_height).toBe(window.innerHeight);
    } finally {
      stage.remove();
    }
  });

  it('records only allowlisted surface hit strings and reports blockers', async () => {
    await setDeepTraceEnabled(true, storage);
    const panel = document.createElement('section');
    panel.dataset.testid = 'resizable-plugin-panel';
    panel.setAttribute('data-plugin-panel-open', '');
    const wrapper = document.createElement('div');
    wrapper.append(panel);
    const conversation = document.createElement('div');
    conversation.dataset.conversationBehindPanel = 'true';
    conversation.setAttribute('inert', '');
    const hit = panel.appendChild(document.createElement('figcaption'));
    hit.textContent = 'invented private message';
    const release = holdModalSheet();
    document.body.append(wrapper, conversation);
    try {
      hit.dataset.testid = 'unknown-private-id';
      hit.dispatchEvent(new Event('pointerdown', { bubbles: true }));
      wrapper.setAttribute('inert', '');
      // The browser cannot target the now-inert panel. Tap outside it to sample its state.
      document.body.dispatchEvent(new Event('pointerdown', { bubbles: true }));
      wrapper.removeAttribute('inert');
      const button = panel.appendChild(document.createElement('button'));
      button.dispatchEvent(new Event('pointerdown', { bubbles: true }));
      const { events } = await readDeepTraceSnapshot();
      const surfaces = events.filter(({ name }) => name === 'interaction.pointer.surface.app');
      expect(surfaces[0]?.data).toMatchObject({
        hit_tag: 'figcaption',
        hit_test_id: 'resizable-plugin-panel',
        plugin_panel_inert: false,
        conversation_inert: true,
        conversation_behind_panel: true,
        blocking_portal: true,
        plugin_panel_open: true,
      });
      expect(surfaces[1]?.data).toMatchObject({ hit_test_id: null, plugin_panel_inert: true });
      expect(
        events.find(({ name }) => name === 'interaction.pointer.button.app')?.data
      ).not.toHaveProperty('hit_tag');
      expect(JSON.stringify(events)).not.toMatch(/invented private message|unknown-private-id/);
    } finally {
      release();
      wrapper.remove();
      conversation.remove();
    }
  });

  it('records normalized control hit metadata without exporting unknown tags or roles', async () => {
    await setDeepTraceEnabled(true, storage);
    const control = document.body.appendChild(document.createElement('div'));
    control.setAttribute('role', '  REGION ');
    const hit = control.appendChild(document.createElement('caption'));
    const unknownHit = control.appendChild(document.createElement('fixture-custom-widget'));
    const button = control.appendChild(document.createElement('button'));
    try {
      hit.dispatchEvent(new Event('pointerdown', { bubbles: true }));
      control.setAttribute('role', 'fixture-unknown-role');
      unknownHit.dispatchEvent(new Event('pointerdown', { bubbles: true }));
      expect(classifyFlightRecorderAction(button)).toEqual({
        kind: 'button',
        surface: 'app',
        hitTag: 'button',
      });
      recordDeepTraceEvent('interaction.pointer.control.app', {
        hit_tag: 'fixture-custom-widget',
        hit_role: 7,
        pointer_count: 1,
      });
      const { events } = await readDeepTraceSnapshot();
      const controls = events.filter(({ name }) => name === 'interaction.pointer.control.app');
      const snapshot = { layout_height: window.innerHeight, editor_focused: false };
      expect(controls.map(({ data }) => data)).toEqual([
        { ...snapshot, hit_tag: 'caption', hit_role: 'region', pointer_count: 0 },
        { ...snapshot, hit_tag: 'other', hit_role: 'other', pointer_count: 0 },
        { pointer_count: 1 },
      ]);
    } finally {
      control.remove();
    }
  });

  it('distinguishes a body-portaled menu backdrop from an app surface', async () => {
    await setDeepTraceEnabled(true, storage);
    const root = document.createElement('div');
    root.id = 'root';
    const layer = document.createElement('div');
    const backdrop = layer.appendChild(document.createElement('div'));
    const menu = layer.appendChild(document.createElement('div'));
    menu.setAttribute('role', 'menu');
    document.body.append(root, layer);
    try {
      backdrop.dispatchEvent(new Event('pointerdown', { bubbles: true }));
      layer.remove();
      root.dispatchEvent(new Event('pointerdown', { bubbles: true }));
      const { events } = await readDeepTraceSnapshot();
      expect(events.filter(({ name }) => name === 'interaction.pointer.surface.app')).toMatchObject(
        [
          { data: { blocking_portal: false, open_overlay: true, hit_outside_app_root: true } },
          {
            data: {
              blocking_portal: false,
              open_overlay: false,
              hit_outside_app_root: false,
              conversation_behind_panel: null,
            },
          },
        ]
      );
    } finally {
      layer.remove();
      root.remove();
    }
  });

  it('captures range-control interactions through the categorical allowlist', async () => {
    await setDeepTraceEnabled(true, storage);
    const range = document.createElement('input');
    range.type = 'range';
    document.body.append(range);

    range.dispatchEvent(new Event('pointerdown', { bubbles: true }));

    expect((await readDeepTraceSnapshot()).events.map((event) => event.name)).toContain(
      'interaction.pointer.range.app'
    );
    range.remove();
  });

  it('classifies only Matrix endpoint positions, ignoring identifiers and query values', () => {
    const cases = [
      ['/client/v3/sync?since=fixture', 'matrix.sync', 'sync'],
      ['/client/v1/rooms/fixture/relations/$sample', 'matrix.relations', 'relations'],
      ['/client/v3/rooms/fixture/messages', 'matrix.messages', 'messages'],
      ['/client/v3/rooms/fixture/event/messages', 'matrix.client', 'event'],
      ['/client/v3/rooms/fixture/state/m.room.topic/', 'matrix.client', 'room_state'],
      ['/client/v1/rooms/%21fixture%3Atest/threads?from=members', 'matrix.client', 'threads'],
      ['/client/unstable/org.matrix.msc3856/rooms/fixture/threads', 'matrix.client', 'threads'],
      ['/client/v3/rooms/fixture/members', 'matrix.client', 'members'],
      ['/client/v3/rooms/fixture/joined_members', 'matrix.client', 'members'],
      ['/client/v3/rooms/fixture/typing/%40user%3Atest', 'matrix.client', 'typing'],
      ['/client/v3/sendToDevice/m.room.encrypted/fixture', 'matrix.client', 'send_to_device'],
      ['/client/v3/user/fixture/account_data/threads', 'matrix.client', 'account_data'],
      ['/client/v3/user/fixture/rooms/fixture/account_data/m.tag', 'matrix.client', 'account_data'],
      ['/client/v3/rooms/threads/unknown?route=/rooms/fixture/threads', 'matrix.client', 'other'],
      ['/client/v3/rooms/fixture%2Fthreads', 'matrix.client', 'other'],
      ['/client/v3/rooms/fixture/threads/members', 'matrix.client', 'other'],
      ['/client/v3/sendToDevice/m.room.encrypted', 'matrix.client', 'other'],
      ['/client/v3/rooms/fixture/typing', 'matrix.client', 'other'],
      ['/client/v3/user/fixture/rooms/fixture/account_data', 'matrix.client', 'other'],
      ['/client/unstable/org.matrix.msc3856/sync', 'matrix.client', 'other'],
      ['/client/v3/org.matrix.msc3856/rooms/fixture/threads', 'matrix.client', 'other'],
      ['/client/v3/rooms/relations/send/sync', 'matrix.client', 'other'],
      ['/client/v3/other/_matrix/media/r0/preview_url', 'matrix.client', 'other'],
      ['/client/v3/keys/query', 'matrix.client', 'keys'],
      ['/client/v3/profile/fixture', 'matrix.client', 'profile'],
      ['/media/r0/download/example.test/fixture', 'matrix.media', 'media_download'],
      ['/client/v1/media/thumbnail/example.test/fixture', 'matrix.media', 'media_thumbnail'],
      ['/client/v1/media/preview_url?url=fixture', 'matrix.media', 'media_preview'],
      ['/media/v3/preview_url?url=fixture', 'matrix.media', 'media_preview'],
    ] as const;

    for (const [path, category, endpointKind] of cases) {
      expect(
        classifyDeepTraceNetworkRequest(`https://matrix.example.test/base/_matrix${path}`),
        path
      ).toEqual({ category, endpointKind });
    }
    expect(classifyDeepTraceNetworkRequest('/config.json?url=/_matrix/client/v3/sync')).toEqual({
      category: 'app',
    });
    expect(classifyDeepTraceNetworkRequest('https://other.example.test/')).toEqual({
      category: 'external',
    });
  });

  it.each([
    ['PUT', '/rooms/!private-fixture-room:test/send/m.reaction/private-fixture-txn', 'send'],
    ['PUT', '/rooms/!private-fixture-room:test/send/m.room.message/txn2/?fixture=1', 'send'],
    ['GET', '/rooms/%21private-fixture-room%3Atest/threads?from=private-fixture-page', 'threads'],
    ['PUT', '/sendToDevice/private-fixture-type/private-fixture-txn', 'send_to_device'],
  ])('persists %s %s as %s without request details', async (method, route, endpointKind) => {
    await setDeepTraceEnabled(true, storage);
    const request = new Request(`https://matrix.example.org/_matrix/client/v3${route}`, {
      method,
      body: method === 'PUT' ? '{"fixture":"private-fixture-payload"}' : undefined,
    });
    const baseFetch = vi.fn().mockResolvedValue(new Response('{}'));
    await traceDeepDiagnosticFetch(baseFetch, request);

    const snapshot = await readDeepTraceSnapshot();
    const completed = snapshot.events.filter(
      ({ name }) => name === `network.matrix.client.${method.toLowerCase()}.complete`
    );
    expect(completed).toMatchObject([{ data: { endpoint_kind: endpointKind, status: 200 } }]);
    expect(JSON.stringify(snapshot)).not.toContain('private-fixture');
  });

  it('allowlists Matrix and cache operation strings in persisted diagnostics', async () => {
    await setDeepTraceEnabled(true, storage);
    recordDeepTraceEvent('network.matrix.client.get.complete', {
      endpoint_kind: 'fixture endpoint',
      matrix_errcode: 'M_FIXTURE_SECRET',
      response_text: 'M_NOT_FOUND',
    });
    recordDeepTraceEvent('storage.cache.transaction_stalled', { operation: 'fixture operation' });
    recordDeepTraceEvent('storage.cache.transaction_settled', { operation: 'save_room_events' });

    const { events } = await readDeepTraceSnapshot();
    const dataByName = new Map(events.map(({ name, data }) => [name, data]));
    expect(dataByName.get('network.matrix.client.get.complete')).toBeUndefined();
    expect(dataByName.get('storage.cache.transaction_stalled')).toBeUndefined();
    expect(dataByName.get('storage.cache.transaction_settled')).toEqual({
      operation: 'save_room_events',
    });
  });

  it('traces through a captured Matrix fetch delegate only while enabled', async () => {
    const baseFetch = vi
      .fn()
      .mockResolvedValue(new Response('{}', { status: 200, headers: { 'content-length': '2' } }));
    const capturedFetch = (input: RequestInfo | URL, init?: RequestInit) =>
      traceDeepDiagnosticFetch(baseFetch, input, init);
    const syncUrl = 'https://matrix.example.test/_matrix/client/v3/sync?since=private';

    await capturedFetch(syncUrl);
    await setDeepTraceEnabled(true, storage);
    await capturedFetch(syncUrl);
    await setDeepTraceEnabled(false, storage);
    await capturedFetch(syncUrl);

    expect(baseFetch).toHaveBeenCalledTimes(3);
    const events = (await readDeepTraceSnapshot()).events;
    expect(events.filter((event) => event.name === 'network.matrix.sync.get.start')).toHaveLength(
      1
    );
    expect(
      events.filter((event) => event.name === 'network.matrix.sync.get.complete')
    ).toHaveLength(1);
  });

  const readStoredNames = () =>
    new Promise<string[]>((resolve, reject) => {
      const request = indexedDB.open(DEEP_TRACE_DB_NAME);
      request.onerror = () => reject(request.error);
      request.onsuccess = () => {
        const database = request.result;
        const all = database.transaction('events', 'readonly').objectStore('events').getAll();
        all.onerror = () => reject(all.error);
        all.onsuccess = () => {
          database.close();
          resolve(all.result.map((event) => String(event.name)));
        };
      };
    });

  it('batches Matrix request starts on the flush timer instead of flushing immediately', async () => {
    let resolveFetch: ((response: Response) => void) | undefined;
    const baseFetch = vi.fn(
      () =>
        new Promise<Response>((resolve) => {
          resolveFetch = resolve;
        })
    );
    await setDeepTraceEnabled(true, storage);
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'] });

    const pending = traceDeepDiagnosticFetch(
      baseFetch,
      'https://matrix.example.test/_matrix/client/v3/sync'
    );

    expect(baseFetch).toHaveBeenCalledOnce();
    expect(getDeepTraceHealthSnapshot()).toMatchObject({ pendingEventCount: 1, flushing: false });
    await vi.advanceTimersByTimeAsync(499);
    expect(getDeepTraceHealthSnapshot()).toMatchObject({ pendingEventCount: 1, flushing: false });
    expect(await readStoredNames()).not.toContain('network.matrix.sync.get.start');

    await vi.advanceTimersByTimeAsync(1);
    await vi.waitFor(
      () =>
        expect(getDeepTraceHealthSnapshot()).toMatchObject({
          pendingEventCount: 0,
          flushing: false,
        }),
      { interval: 1 }
    );
    expect(await readStoredNames()).toContain('network.matrix.sync.get.start');

    resolveFetch?.(new Response('{}', { status: 200 }));
    await pending;
    expect(getDeepTraceHealthSnapshot()).toMatchObject({ pendingEventCount: 1, flushing: false });
    expect(await readStoredNames()).not.toContain('network.matrix.sync.get.complete');
  });

  it('flushes a Matrix request error immediately without waiting for the batch timer', async () => {
    const baseFetch = vi.fn().mockRejectedValue(new TypeError('network down'));
    await setDeepTraceEnabled(true, storage);
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'] });

    await expect(
      traceDeepDiagnosticFetch(baseFetch, 'https://matrix.example.test/_matrix/client/v3/sync')
    ).rejects.toThrow('network down');

    expect(getDeepTraceHealthSnapshot().pendingEventCount).toBe(0);
    await vi.waitFor(() => expect(getDeepTraceHealthSnapshot().flushing).toBe(false), {
      interval: 1,
      timeout: 100,
    });
    expect(await readStoredNames()).toEqual(
      expect.arrayContaining(['network.matrix.sync.get.start', 'network.matrix.sync.get.error'])
    );
  });

  it('serializes each recorded event once across queuing and persistence', async () => {
    await setDeepTraceEnabled(true, storage);
    await clearDeepTrace();
    const stringifySpy = vi.spyOn(JSON, 'stringify');

    recordDeepTraceEvent('test.single_serialize', { count: 1 });
    const snapshot = await readDeepTraceSnapshot();

    expect(stringifySpy).toHaveBeenCalledTimes(1);
    stringifySpy.mockRestore();
    expect(snapshot.events).toHaveLength(1);
    expect(snapshot.stats.byteCount).toBe(JSON.stringify(snapshot.events[0]).length);
  });

  it('distinguishes an unknown response size from a zero-byte response', async () => {
    const baseFetch = vi.fn().mockResolvedValue(new Response('{}', { status: 200 }));
    await setDeepTraceEnabled(true, storage);

    await traceDeepDiagnosticFetch(baseFetch, `${window.location.origin}/config.json`);

    const completion = (await readDeepTraceSnapshot()).events.find(
      (event) => event.name === 'network.app.get.complete'
    );
    expect(completion?.data?.content_bytes).toBeNull();
  });

  // Writes 5,005 events through fake-indexeddb: about a second alone, more than the default
  // 5 s on a busy machine, and a timed-out run kept writing into the next tests.
  it('caps the persisted ring by event count and keeps the newest evidence', async () => {
    await setDeepTraceEnabled(true, storage);
    for (let start = 0; start < DEEP_TRACE_MAX_EVENTS + 5; start += 200) {
      const end = Math.min(start + 200, DEEP_TRACE_MAX_EVENTS + 5);
      for (let index = start; index < end; index += 1) {
        recordDeepTraceEvent('test.ring', { index });
      }
      await readDeepTraceSnapshot();
    }

    const snapshot = await readDeepTraceSnapshot();
    expect(snapshot.events).toHaveLength(DEEP_TRACE_MAX_EVENTS);
    expect(snapshot.stats.eventCount).toBe(DEEP_TRACE_MAX_EVENTS);
    expect(snapshot.events.at(-1)).toMatchObject({
      name: 'test.ring',
      data: { index: DEEP_TRACE_MAX_EVENTS + 4 },
    });
    expect(snapshot.events.find((event) => event.data?.index === 0)).toBeUndefined();
  }, 30_000);

  it('exports the pre-crash tail after the reloaded session rolls the live ring', async () => {
    const flightStorage = window.localStorage;
    flightStorage.clear();
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
    const now = vi.spyOn(Date, 'now').mockReturnValue(20_000);
    const openPage = async () => {
      vi.resetModules();
      const flight = await import('./flightRecorder');
      const trace = await import('./deepTrace');
      return {
        trace,
        flight,
        stopFlight: flight.installFlightRecorder(flightStorage),
        stopTrace: trace.initializeDeepTraceRecorder(flightStorage),
      };
    };
    let page = await openPage();
    try {
      await page.trace.setDeepTraceEnabled(true);
      now.mockReturnValue(14_999);
      page.trace.recordDeepTraceEvent('test.outside_window');
      now.mockReturnValue(28_000);
      page.trace.recordDeepTraceEvent('test.pre_crash');
      const preCrash = (await page.trace.readDeepTraceSnapshot()).events.find(
        ({ name }) => name === 'test.pre_crash'
      );
      expect(preCrash).toBeDefined();
      const crash = page.flight.buildFlightRecorderPayload().currentOrPreservedSession;
      // Dispose without pagehide so the flight session looks like a crash on reload.
      page.stopFlight();
      page.stopTrace();
      await page.trace.readDeepTraceSnapshot();
      now.mockReturnValue(30_000);
      page = await openPage();
      const { buildDiagnosticsPayload } = await import('./diagnosticsExport');
      expect((await buildDiagnosticsPayload(30_000)).deepTraceAbnormal).toMatchObject({
        abnormalSessionId: crash?.sessionId,
        events: expect.arrayContaining([preCrash]),
      });

      for (let i = 0; i < DEEP_TRACE_MAX_EVENTS + 5; i += 1) {
        page.trace.recordDeepTraceEvent('test.after_reload', { i });
        if (i % 200 === 199) await page.trace.readDeepTraceSnapshot();
      }
      const payload = await buildDiagnosticsPayload(30_000);
      expect(payload.deepTrace.events).toHaveLength(DEEP_TRACE_MAX_EVENTS);
      expect(payload.deepTrace.events).not.toContainEqual(preCrash);
      expect(payload.deepTraceAbnormal).toMatchObject({
        abnormalSessionId: crash?.sessionId,
        events: expect.arrayContaining([preCrash]),
      });
      expect(payload.deepTraceAbnormal?.events).not.toContainEqual(
        expect.objectContaining({ name: 'test.outside_window' })
      );
    } finally {
      page.stopFlight();
      await page.trace.setDeepTraceEnabled(false);
      page.stopTrace();
      await page.trace.clearDeepTrace();
      flightStorage.clear();
    }
  }, 30_000);

  it('clears retained events without changing the opt-in preference', async () => {
    await setDeepTraceEnabled(true, storage);
    recordDeepTraceEvent('test.to_clear');
    await readDeepTraceSnapshot();

    await clearDeepTrace();

    const snapshot = await readDeepTraceSnapshot();
    expect(snapshot.events).toEqual([]);
    expect(snapshot.stats.eventCount).toBe(0);
    expect(getDeepTraceEnabled(storage)).toBe(true);
  });

  it('bounds a burst while storage is busy and reports dropped pending evidence', async () => {
    await setDeepTraceEnabled(true, storage);
    for (let index = 0; index < DEEP_TRACE_MAX_PENDING_EVENTS * 4; index += 1) {
      recordDeepTraceEvent('test.burst', { index });
    }

    const snapshot = await readDeepTraceSnapshot();
    expect(snapshot.stats.droppedEventCount).toBeGreaterThan(0);
    expect(snapshot.events.at(-1)).toMatchObject({
      name: 'test.burst',
      data: { index: DEEP_TRACE_MAX_PENDING_EVENTS * 4 - 1 },
    });
  });

  it('stops capture even when the disabled preference cannot be removed', async () => {
    await setDeepTraceEnabled(true, storage);
    const removeItem = storage.removeItem.bind(storage);
    vi.spyOn(storage, 'removeItem').mockImplementation((key) => {
      if (key === DEEP_TRACE_ENABLED_KEY) throw new Error('localStorage blocked');
      removeItem(key);
    });

    expect(await setDeepTraceEnabled(false, storage)).toBe(false);
    recordDeepTraceEvent('test.after_failed_disable');

    const snapshot = await readDeepTraceSnapshot();
    expect(snapshot.status).toBe('disabled');
    expect(snapshot.events.map((event) => event.name)).not.toContain('test.after_failed_disable');
    expect(storage.getItem(DEEP_TRACE_ENABLED_KEY)).toBe('1');
  });

  it('honors a new enable after an in-flight activation is disabled', async () => {
    const firstEnable = setDeepTraceEnabled(true, storage);
    const disable = setDeepTraceEnabled(false, storage);
    const secondEnable = setDeepTraceEnabled(true, storage);

    expect(await firstEnable).toBe(false);
    expect(await disable).toBe(true);
    expect(await secondEnable).toBe(true);
    expect((await readDeepTraceSnapshot()).status).toBe('recording');
    expect(storage.getItem(DEEP_TRACE_ENABLED_KEY)).toBe('1');
  });

  it('observes long-animation-frame entries only while recording and omits script URLs and function names', async () => {
    let observerCallback: ((list: { getEntries: () => unknown[] }) => void) | undefined;
    const observe = vi.fn();
    const disconnect = vi.fn();
    class FakePerformanceObserver {
      static supportedEntryTypes = ['long-animation-frame'];
      constructor(cb: (list: { getEntries: () => unknown[] }) => void) {
        observerCallback = cb;
      }
      observe = observe;
      disconnect = disconnect;
    }
    vi.stubGlobal('PerformanceObserver', FakePerformanceObserver);
    try {
      expect(observe).not.toHaveBeenCalled();

      await setDeepTraceEnabled(true, storage);
      expect(observe).toHaveBeenCalledWith({ type: 'long-animation-frame', buffered: false });

      observerCallback?.({
        getEntries: () => [
          // Below threshold and non-blocking: ignored.
          { startTime: 10, duration: 49.9, blockingDuration: 0, scripts: [] },
          // Long frame with multiple scripts: keeps longest script's numeric timings & invoker enum only.
          {
            startTime: 1000,
            duration: 120.46,
            blockingDuration: 70.44,
            renderStart: 1085.2,
            styleAndLayoutStart: 1100.1,
            scripts: [
              { duration: 12, invokerType: 'user-callback', sourceURL: 'https://chat.test/a.js' },
              {
                duration: 64.26,
                invokerType: 'event-listener',
                sourceURL: 'file:///Users/alice/Scripts/alice.js',
                sourceFunctionName: '$abc123',
                sourceCharPosition: 4210,
              },
            ],
          },
          // Blocking frame with unknown invoker type & zero render/style timestamps.
          {
            startTime: 2000,
            duration: 42,
            blockingDuration: 5.2,
            renderStart: 0,
            styleAndLayoutStart: 0,
            scripts: [
              {
                duration: 30,
                invokerType: 'custom-secret',
                sourceURL: 'https://secret.example.test/assets/index-AbCd1234.js?token=syt_secret',
                sourceFunctionName: 'collectSpaceThreadEntries',
                sourceCharPosition: -1,
              },
            ],
          },
          // Long frame with no scripts.
          { startTime: 3000, duration: 80, blockingDuration: 30, scripts: [] },
        ],
      });

      // Defense in depth: safeData strips script file/fn strings and non-allowlisted invoker types.
      recordDeepTraceEvent('performance.long_animation_frame', {
        duration_ms: 90,
        top_script_file: 'alice.js',
        top_script_fn: '$abc123',
        top_script_invoker_type: 'secret-type',
      });

      await setDeepTraceEnabled(false, storage);
      expect(disconnect).toHaveBeenCalledOnce();
      observerCallback?.({
        getEntries: () => [{ startTime: 4000, duration: 99, blockingDuration: 49, scripts: [] }],
      });

      const snapshot = await readDeepTraceSnapshot();
      const loafs = snapshot.events.filter((e) => e.name === 'performance.long_animation_frame');
      expect(loafs).toHaveLength(4);
      expect(loafs[0]?.data).toEqual({
        duration_ms: 120.5,
        blocking_ms: 70.4,
        render_delay_ms: 85.2,
        style_layout_ms: 20.4,
        script_count: 2,
        top_script_ms: 64.3,
        top_script_invoker_type: 'event-listener',
        top_script_pos: 4210,
      });
      expect(loafs[1]?.data).toEqual({
        duration_ms: 42,
        blocking_ms: 5.2,
        script_count: 1,
        top_script_ms: 30,
        top_script_invoker_type: 'other',
        top_script_pos: null,
      });
      expect(loafs[2]?.data).toEqual({ duration_ms: 80, blocking_ms: 30, script_count: 0 });
      expect(loafs[3]?.data).toEqual({ duration_ms: 90 });
      expect(JSON.stringify(snapshot)).not.toMatch(
        /alice|abc123|secret|index-AbCd1234|collectSpaceThreadEntries/
      );
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('skips LoAF capture cleanly when PerformanceObserver does not support long-animation-frame', async () => {
    const observe = vi.fn();
    class UnsupportedObserver {
      static supportedEntryTypes = ['mark', 'measure'];
      observe = observe;
      disconnect = vi.fn();
    }
    vi.stubGlobal('PerformanceObserver', UnsupportedObserver);
    try {
      await setDeepTraceEnabled(true, storage);
      expect(observe).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('splits validated Space routes into threads, room, overview, and thread without misclassifying non-space pages', async () => {
    expect(classifyDeepTraceRoute('https://chat.test/!space:example.org/threads/')).toBe(
      'space.threads'
    );
    expect(classifyDeepTraceRoute('https://chat.test/%21space%3Aexample.org/threads/')).toBe(
      'space.threads'
    );
    expect(classifyDeepTraceRoute('https://chat.test/!space:example.org/!room:example.org/')).toBe(
      'space.room'
    );
    expect(
      classifyDeepTraceRoute('https://chat.test/%21space%3Aexample.org/%21room%3Aexample.org/')
    ).toBe('space.room');
    expect(
      classifyDeepTraceRoute(
        'https://chat.test/%23space-alias%3Aexample.org/%23room-alias%3Aexample.org/'
      )
    ).toBe('space.room');
    expect(
      classifyDeepTraceRoute('https://chat.test/!space:example.org/!room:example.org/%24ev1/')
    ).toBe('space.room');
    expect(classifyDeepTraceRoute('https://chat.test/%21space%3Aexample.org/')).toBe(
      'space.overview'
    );
    expect(classifyDeepTraceRoute('https://chat.test/%21space%3Aexample.org/lobby/')).toBe(
      'space.overview'
    );
    expect(classifyDeepTraceRoute('https://chat.test/%21space%3Aexample.org/search/')).toBe(
      'space.overview'
    );
    // Non-space pages (plugins, settings, etc.) must keep the coarse fallback, never space.room/threads.
    expect(classifyDeepTraceRoute('https://chat.test/p/example/')).toBe('space.overview');
    expect(classifyDeepTraceRoute('https://chat.test/p/threads/')).toBe('space.overview');
    expect(classifyDeepTraceRoute('https://chat.test/p/!room:example.org/')).toBe('space.overview');
    expect(classifyDeepTraceRoute('https://chat.test/settings/about/')).toBe('space.overview');
    expect(classifyDeepTraceRoute('https://chat.test/!space:example.org/not-a-room/')).toBe(
      'space.overview'
    );
    expect(
      classifyDeepTraceRoute('https://chat.test/%21space%3Atest/%21room%3Atest/?threadId=%24t1')
    ).toBe('space.thread');
    expect(classifyDeepTraceRoute('https://chat.test/home/')).toBe('home.overview');

    const originalUrl = window.location.href;
    await setDeepTraceEnabled(true, storage);
    try {
      for (const nextPath of [
        '/p/example/',
        '/%21secret-space%3Atest/threads/',
        '/%21secret-space%3Atest/%21secret-room%3Atest/',
        '/%21secret-space%3Atest/lobby/',
        '/%21secret-space%3Atest/%21secret-room%3Atest/?threadId=%24secret-thread',
      ]) {
        window.history.replaceState(null, '', nextPath);
        vi.advanceTimersByTime(1_000);
      }
      const snapshot = await readDeepTraceSnapshot();
      expect(
        snapshot.events.filter((e) => e.name.startsWith('navigation.')).map((e) => e.name)
      ).toEqual([
        'navigation.space.overview',
        'navigation.space.threads',
        'navigation.space.room',
        'navigation.space.overview',
        'navigation.space.thread',
      ]);
      expect(JSON.stringify(snapshot)).not.toContain('secret');
    } finally {
      window.history.replaceState(null, '', originalUrl);
    }
  });

  it('measures slow overview phases only while recording and skips passes under 16 ms', async () => {
    const nowSpy = vi.spyOn(performance, 'now');

    expect(measureDeepTracePhase('spaceThreads.collect', () => 'off-result')).toBe('off-result');
    expect(nowSpy).not.toHaveBeenCalled();

    await setDeepTraceEnabled(true, storage);
    nowSpy.mockClear();

    nowSpy.mockReturnValueOnce(100).mockReturnValueOnce(115.9);
    expect(measureDeepTracePhase('spaceThreads.collect', () => 42)).toBe(42);

    nowSpy.mockReturnValueOnce(200).mockReturnValueOnce(218.46);
    expect(
      measureDeepTracePhase('roomOverview.threadIndex', () => 'indexed', {
        receipt_ms: 2.34,
        presentation_ms: 5.67,
        receipt_lookups: 4,
      })
    ).toBe('indexed');

    nowSpy.mockReturnValueOnce(300).mockReturnValueOnce(325.1);
    expect(() =>
      measureDeepTracePhase('compactBlocks.layout', () => {
        throw new Error('layout boom');
      })
    ).toThrow('layout boom');

    const snapshot = await readDeepTraceSnapshot();
    const phases = snapshot.events.filter((e) => e.name.startsWith('performance.phase.'));
    expect(phases).toEqual([
      expect.objectContaining({
        name: 'performance.phase.room_overview_thread_index',
        data: { duration_ms: 18.5, receipt_ms: 2.3, presentation_ms: 5.7, receipt_lookups: 4 },
      }),
      expect.objectContaining({
        name: 'performance.phase.compact_blocks_layout',
        data: { duration_ms: 25.1 },
      }),
    ]);
  });
});
