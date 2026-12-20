import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MatrixHttpDiscoveryError, MindroomServerError } from '../../lib/mindroomRequestError';
import { createMeetingSpool } from './meetingSpool';
import { startExternalCall, type ExternalCall, type ExternalCallHttp } from './externalCall';

const { loadVad } = vi.hoisted(() => ({
  loadVad: vi.fn<typeof import('../../lib/sileroVad').loadSileroVad>(),
}));
vi.mock('../../lib/sileroVad', () => ({ loadSileroVad: loadVad }));
const vadWith = (score: (frame: Float32Array) => Promise<number>) => ({
  score,
  reset: vi.fn(),
  release: vi.fn(async () => {}),
});

vi.mock('./encodeSpeechOgg', () => ({
  encodeSpeechOgg: async () => ({
    blob: new Blob(['Ogg'], { type: 'audio/ogg' }),
    playableSamples: 24_000,
  }),
}));

const session = {
  offerId: 'synthetic-offer',
  sessionId: 'capture-1',
  appName: 'Example Calls',
  bundleId: 'org.example.calls',
  pid: 42,
  destinationId: '!private:example.org',
  startedAtMs: 1_000,
  paused: false,
};
const base = '/api/call-transcripts/v1';
const join = `${base}/rooms/${encodeURIComponent(session.destinationId)}/call`;
const callPath = `${base}/calls/call-1`;
const snapshot = (overrides: object = {}) => ({
  call: {
    id: 'call-1',
    source: 'external',
    roomId: session.destinationId,
    rowEventId: null,
    endedAt: null,
    pausedBy: null,
    ...overrides,
  },
});
const stretch = (index: number, source: 'self' | 'remote' = 'self') => ({
  type: 'audio-stretch' as const,
  sessionId: session.sessionId,
  source,
  startedAtMs: session.startedAtMs + index,
  durationMs: 500,
  wav: new Uint8Array([index]),
});
const pcmStretch = (index: number, source: 'self' | 'remote', durationMs = 500) => {
  const bytes = durationMs * 32;
  const wav = new Uint8Array(44 + bytes);
  const header = new DataView(wav.buffer);
  const ascii = new TextEncoder();
  wav.set(ascii.encode('RIFF'), 0);
  wav.set(ascii.encode('WAVEfmt '), 8);
  wav.set(ascii.encode('data'), 36);
  header.setUint32(4, bytes + 36, true);
  header.setUint32(16, 16, true);
  header.setUint16(20, 1, true);
  header.setUint16(22, 1, true);
  header.setUint32(24, 16_000, true);
  header.setUint32(28, 32_000, true);
  header.setUint16(32, 2, true);
  header.setUint16(34, 16, true);
  header.setUint32(40, bytes, true);
  for (let offset = 0; offset < bytes; offset += 2)
    header.setInt16(44 + offset, (index + offset) * 17, true);
  return { ...stretch(index, source), durationMs, wav };
};
const refusal = (status: number, code: string) =>
  Response.json({ code }, { status, headers: { 'Retry-After': '2' } });
const flush = (ms = 0) => vi.advanceTimersByTimeAsync(ms);
const deferred = <T>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((accept) => {
    resolve = accept;
  });
  return { promise, resolve };
};

let calls: ExternalCall[];
let browser: EventTarget;
let network: { onLine: boolean };
const online = (value: boolean) => {
  network.onLine = value;
  browser.dispatchEvent(new Event(value ? 'online' : 'offline'));
};
beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(session.startedAtMs);
  loadVad.mockReset().mockImplementation(async () => vadWith(async () => 0.7));
  calls = [];
  browser = new EventTarget();
  network = { onLine: true };
  vi.stubGlobal('navigator', network);
  vi.stubGlobal('addEventListener', browser.addEventListener.bind(browser));
  vi.stubGlobal('removeEventListener', browser.removeEventListener.bind(browser));
});
afterEach(() => {
  calls.forEach((call) => call.dispose());
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function start({
  personalOnly = false,
  resumeAfter,
  control = (path: string, init?: RequestInit): Promise<unknown> => {
    if (path === `${callPath}/pause`) {
      const body = JSON.parse(String(init?.body)) as { paused: boolean };
      return Promise.resolve(snapshot({ pausedBy: body.paused ? '@recorder:example.org' : null }));
    }
    return Promise.resolve(path === join ? snapshot() : {});
  },
  renew = () => Promise.resolve(Response.json(snapshot())),
  upload = (): Promise<Response> => Promise.resolve(Response.json({ line: null })),
}: {
  personalOnly?: boolean;
  resumeAfter?: number;
  control?: (path: string, init?: RequestInit) => Promise<unknown>;
  upload?: ExternalCallHttp['send'];
  renew?: ExternalCallHttp['send'];
} = {}) {
  const request = vi.fn(control);
  const send = vi.fn(upload);
  const heartbeat = vi.fn(renew);
  const onFailure = vi.fn();
  const onGap = vi.fn();
  const onReady = vi.fn();
  const http: ExternalCallHttp = {
    request: async <T>(path: string, init?: RequestInit) => (await request(path, init)) as T,
    send: (path, init) => (path === join ? heartbeat(path, init) : send(path, init)),
  };
  const call = startExternalCall({
    session,
    http,
    personalOnly,
    resumeAfter,
    onFailure,
    onGap,
    onReady,
    spool: createMeetingSpool(session, onGap),
    authorize: () => true,
  });
  calls.push(call);
  return { call, request, send, heartbeat, onFailure, onGap, onReady };
}

function ids(send: ReturnType<typeof start>['send']) {
  return send.mock.calls.map(([, init]) => {
    const form = init?.body as FormData;
    return `${String(form.get('source'))}:${Date.parse(String(form.get('startedAt'))) - session.startedAtMs}`;
  });
}

const untilAbort = (signal: AbortSignal | null | undefined) =>
  new Promise<never>((_, reject) => {
    signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
  });

describe('external call transport', () => {
  it('joins only the fixed destination, runs bounded independent FIFOs and drains before leaving', async () => {
    const firstSelf = deferred<Response>();
    const { call, request, send, onGap } = start({
      upload: (_path, init) => {
        const form = init?.body as FormData;
        return form.get('source') === 'self' &&
          form.get('startedAt') === new Date(1_000).toISOString()
          ? firstSelf.promise
          : Promise.resolve(Response.json({ line: null }));
      },
    });
    call.push(stretch(0));
    await flush();
    expect(request.mock.calls[0]).toEqual([
      join,
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ source: 'external', appName: session.appName }),
      }),
    ]);
    for (let i = 1; i <= 10; i += 1) call.push(stretch(i));
    call.push(stretch(11, 'remote'));
    call.push({ ...stretch(12, 'remote'), sessionId: 'stale' });
    const finished = call.finish();
    expect(call.finish()).toBe(finished);
    call.push(stretch(13, 'remote'));
    await flush();
    expect(ids(send)).toEqual(['self:0', 'remote:11']);
    expect(send.mock.calls[0]?.[1]?.signal?.aborted).toBe(false);
    expect(onGap).not.toHaveBeenCalled();
    expect(request).toHaveBeenCalledTimes(1);
    const [path, init] = send.mock.calls[1]!;
    expect(path).toBe(`${callPath}/speech`);
    expect(new Headers(init?.headers).has('Content-Type')).toBe(false);
    const wav = (init?.body as FormData).get('audio') as File;
    expect(wav.type).toBe('audio/wav');
    expect(new Uint8Array(await wav.arrayBuffer())).toEqual(new Uint8Array([11]));
    firstSelf.resolve(Response.json({ line: null }));
    await expect(finished).resolves.toBe('empty');
    expect(ids(send)).toEqual([
      'self:0',
      'remote:11',
      ...Array.from({ length: 10 }, (_, i) => `self:${i + 1}`),
    ]);
    expect(request.mock.calls.at(-1)).toEqual([
      `${callPath}/leave`,
      expect.objectContaining({ method: 'POST' }),
    ]);
  });

  it('filters live silence on both lanes without a POST or receipt, preserving a real consent gap', async () => {
    loadVad.mockImplementation(async () => vadWith(async () => 0.01));
    const { call, send, onGap, request } = start({ resumeAfter: 1_020 });
    call.push(pcmStretch(21, 'remote'));
    call.push(pcmStretch(0, 'self'));
    await flush();
    expect(loadVad).toHaveBeenCalledTimes(2);
    expect(onGap).toHaveBeenCalledOnce();
    await expect(call.finish()).resolves.toBe('empty');
    expect(send).not.toHaveBeenCalled();
    expect(request.mock.lastCall?.[0]).toBe(`${callPath}/leave`);
    expect(onGap).toHaveBeenCalledOnce();
  });

  it('releases an aborted score and cannot upload the stale head after resume', async () => {
    const score = deferred<number>();
    const vad = vadWith(vi.fn(() => score.promise));
    loadVad.mockResolvedValueOnce(vad);
    const { call, send, onFailure } = start();
    call.push(pcmStretch(0, 'self'));
    await flush();
    expect(vad.score).toHaveBeenCalledOnce();
    call.pause(true);
    call.pause(false);
    await flush();
    score.resolve(0.99);
    call.push(pcmStretch(1, 'self'));
    await flush();
    await expect(call.finish()).resolves.toBe('empty');
    expect(ids(send)).toEqual(['self:1']);
    expect(loadVad).toHaveBeenCalledTimes(2);
    expect(vad.release).toHaveBeenCalledOnce();
    expect(onFailure).not.toHaveBeenCalled();
  });

  it('drops both paused lanes, serializes server pause and resume, and drops untrimmable stale stretches', async () => {
    const pausing = deferred<unknown>();
    const resuming = deferred<unknown>();
    let pauseCalls = 0;
    const { call, request, send, onGap } = start({
      control: (path) =>
        path === `${callPath}/pause`
          ? ++pauseCalls === 1
            ? pausing.promise
            : resuming.promise
          : Promise.resolve(path === join ? snapshot() : {}),
      upload: (_path, init) =>
        (init?.body as FormData).get('source') === 'self'
          ? untilAbort(init?.signal)
          : Promise.resolve(Response.json({ line: null })),
    });
    call.push(stretch(0));
    await flush();
    call.push(stretch(1));
    call.pause(true);
    expect(onGap).toHaveBeenCalledOnce();
    call.push(stretch(2, 'remote'));
    call.pause(false);
    call.push(stretch(3, 'remote'));
    await flush(10);
    expect(request.mock.calls.slice(1).map(([, init]) => init?.body)).toEqual(['{"paused":true}']);
    expect(send.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
    pausing.resolve(snapshot({ pausedBy: '@recorder:example.org' }));
    await flush();
    expect(ids(send)).toEqual(['self:0']);
    expect(request.mock.calls.at(-1)?.[1]?.body).toBe('{"paused":false}');
    resuming.resolve(snapshot());
    await flush();
    call.push(stretch(9, 'remote'));
    call.push(stretch(12, 'remote'));
    await expect(call.finish()).resolves.toEqual({ callId: 'call-1', rowEventId: null });
    expect(ids(send)).toEqual(['self:0', 'remote:12']);
  });

  it('reports a gap for queued audio discarded before admission, without treating it as an upload', async () => {
    const { call, onGap, send } = start();
    call.push(stretch(0));
    call.pause(true);
    expect(onGap).toHaveBeenCalledOnce();
    await expect(call.finish()).resolves.toBe('empty');
    expect(send).not.toHaveBeenCalled();
  });

  it.each(['resumed', 'still paused'] as const)(
    'applies only the current pause state when admission succeeds (%s)',
    async (state) => {
      const admission = deferred<unknown>();
      const pausePath = `${callPath}/pause`;
      const { call, request, send, onGap } = start({
        control: (path, init) =>
          path === join
            ? admission.promise
            : Promise.resolve(
                snapshot({
                  pausedBy: init?.body === '{"paused":true}' ? '@recorder:example.org' : null,
                })
              ),
      });
      await flush();
      call.pause(true);
      await flush(100);
      if (state === 'resumed') call.pause(false);
      await flush(500);
      call.push(pcmStretch(100, 'self'));
      await flush(100);
      expect(request.mock.calls.map(([path]) => path)).toEqual([join]);
      expect(send).not.toHaveBeenCalled();

      admission.resolve(snapshot());
      await flush();
      expect(request.mock.calls.map(([path]) => path)).toEqual(
        state === 'resumed' ? [join] : [join, pausePath]
      );
      expect(ids(send)).toEqual(state === 'resumed' ? ['self:100'] : []);
      expect(onGap).not.toHaveBeenCalled();
    }
  );

  it('keeps only the post-acknowledgment PCM tail when a stretch straddles resume', async () => {
    const resume = deferred<unknown>();
    const { call, send, onGap } = start({
      control: (path, init) => {
        if (path === `${callPath}/pause`)
          return init?.body === '{"paused":false}'
            ? resume.promise
            : Promise.resolve(snapshot({ pausedBy: '@recorder:example.org' }));
        return Promise.resolve(path === join ? snapshot() : {});
      },
    });
    await flush();
    call.pause(true);
    call.push(pcmStretch(680, 'self')); // Discarded by the host pause gate even if its clock looks new.
    call.pause(false);
    await flush(700);
    const self = pcmStretch(296, 'self'); // Only one Silero frame (96 ms) survives trimming.
    const remote = pcmStretch(690, 'remote');
    const fresh = pcmStretch(710, 'remote');
    call.push(pcmStretch(200, 'self')); // Ends exactly at the cutoff; no retained samples.
    call.push(self); // Enqueued before the resume acknowledgment.
    expect(send).not.toHaveBeenCalled();
    expect(onGap).not.toHaveBeenCalled();
    resume.resolve(snapshot());
    await flush();
    expect(onGap).toHaveBeenCalledTimes(2); // The whole first self stretch and the second one's prefix.
    expect(ids(send)).toEqual(['self:700']);
    expect(loadVad).not.toHaveBeenCalled();
    const invalid = pcmStretch(699, 'remote');
    invalid.wav[36] = 0; // Not canonical data framing; it must not be rewritten.
    call.push(invalid);
    call.push(pcmStretch(-1, 'remote', 2_000)); // Predates this session even though it overlaps the cutoff.
    call.push({ ...remote, sessionId: 'stale' });
    call.push(pcmStretch(200, 'remote')); // Fully stale, but arrives after resume.
    call.push(remote); // Received after the acknowledgment, but its first samples predate it.
    call.push(fresh);
    await call.finish();
    expect(ids(send)).toEqual(['self:700', 'remote:700', 'remote:710']);
    expect(onGap).toHaveBeenCalledTimes(5); // Two per lane plus the malformed crossing WAV.
    for (const [i, event] of [self, remote, fresh].entries()) {
      const form = send.mock.calls[i]?.[1]?.body as FormData;
      const audio = form.get('audio') as File;
      expect(audio.type).toBe('audio/wav');
      const bytes = await audio.arrayBuffer();
      const data = new DataView(bytes);
      const skipped = Math.max(0, 1_700 - event.startedAtMs) * 32;
      expect(data.getUint32(4, true)).toBe(bytes.byteLength - 8);
      expect(data.getUint32(40, true)).toBe(event.durationMs * 32 - skipped);
      expect(new Uint8Array(bytes, 44)).toEqual(event.wav.subarray(44 + skipped));
      expect(new DataView(event.wav.buffer).getUint32(40, true)).toBe(event.durationMs * 32);
    }
  });

  it('holds a lane through safe retries, honors hint floors even on wake, and advances past quarantine', async () => {
    const drops = [
      () =>
        new Response(JSON.stringify({ code: 'too-many-requests', retry_after_ms: 2100 }), {
          status: 429,
          headers: { 'Retry-After': '1' },
        }),
      () => refusal(503, 'unavailable'),
      () => refusal(409, 'paused'),
      () => Response.json({ line: { kind: 'gap' } }),
    ];
    const { call, send, onGap } = start({
      upload: async (_path, init) =>
        (init?.body as FormData).get('source') === 'remote'
          ? Response.json({ line: null })
          : drops.shift()!(),
    });
    call.push(stretch(0));
    call.push(stretch(1));
    call.push(stretch(2, 'remote'));
    await flush();
    await flush(100);
    online(true);
    await flush(1999);
    expect(ids(send)).toEqual(['self:0', 'remote:2']);
    await flush(1);
    expect(ids(send)).toEqual(['self:0', 'remote:2', 'self:0']);
    const finished = call.finish();
    await flush(2000);
    await expect(finished).resolves.toEqual({ callId: 'call-1', rowEventId: null });
    expect(ids(send)).toEqual(['self:0', 'remote:2', 'self:0', 'self:0', 'self:1']);
    expect(onGap).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[0]?.[1]?.body).not.toBe(send.mock.calls[2]?.[1]?.body);
  });

  it.each([
    new MatrixHttpDiscoveryError(),
    new MindroomServerError(
      'stale peer',
      409,
      { code: 'epoch_mismatch' },
      { outcomeUnknown: false }
    ),
    new MindroomServerError(
      'download failed',
      502,
      { code: 'mxc_download_failed' },
      { outcomeUnknown: false }
    ),
  ])(
    'retries only proven carrier refusal (%s) and drops the provisional count',
    async (failure) => {
      const upload = vi
        .fn<ExternalCallHttp['send']>()
        .mockRejectedValueOnce(failure)
        .mockResolvedValueOnce(Response.json({ line: null }));
      const { call, send, onGap } = start({ upload });
      call.push(stretch(0));
      const finished = call.finish();
      await flush(600);
      await expect(finished).resolves.toBe('empty');
      expect(ids(send)).toEqual(['self:0', 'self:0']);
      expect(onGap).not.toHaveBeenCalled();
    }
  );

  it('quarantines a local carrier size refusal without checking in or retaining a line', async () => {
    const upload = vi
      .fn<ExternalCallHttp['send']>()
      .mockRejectedValueOnce(new MindroomServerError('Body is too large', 413))
      .mockResolvedValueOnce(Response.json({ line: null }));
    const { call, send, heartbeat, onGap } = start({ upload });
    call.push(stretch(0));
    call.push(stretch(1));
    await flush(1);
    expect(heartbeat).not.toHaveBeenCalled();
    expect(ids(send)).toEqual(['self:0', 'self:1']);
    expect(onGap).toHaveBeenCalledOnce();
    await expect(call.finish()).resolves.toBe('empty');
  });

  it.each([
    () => Promise.resolve(new Response(null, { status: 503 })),
    () => Promise.resolve(Response.json({ line: { kind: 'other' } })),
    () =>
      Promise.reject(
        new MindroomServerError('limit', 413, { code: 'body_too_large' }, { outcomeUnknown: true })
      ),
    () =>
      Promise.reject(
        new MindroomServerError('limit', 429, { code: 'rate_limited' }, { outcomeUnknown: true })
      ),
    () => Promise.reject(new TypeError('connection lost')),
    () => Promise.resolve(new Response(new ReadableStream({ start: () => undefined }))),
  ])(
    'keeps an uncertain write on the receipt, checks in, and never resends it (%#)',
    async (outcome) => {
      const renew = deferred<Response>();
      const upload = vi
        .fn<ExternalCallHttp['send']>()
        .mockImplementationOnce(outcome)
        .mockResolvedValueOnce(Response.json({ line: null }));
      const { call, send, heartbeat, onGap } = start({ upload, renew: () => renew.promise });
      call.push(stretch(0));
      await flush(1);
      // A hung body shares the already in-flight normal renewal at the speech deadline.
      if (!heartbeat.mock.calls.length) await flush(30_000);
      expect(heartbeat).toHaveBeenCalledOnce();
      call.push(stretch(1));
      expect(ids(send)).toEqual(['self:0']);
      renew.resolve(Response.json(snapshot({ rowEventId: '$row' })));
      await flush();
      await expect(call.finish()).resolves.toEqual({ callId: 'call-1', rowEventId: '$row' });
      expect(ids(send)).toEqual(['self:0', 'self:1']);
      expect(onGap).toHaveBeenCalledOnce();
    }
  );

  it('requires fresh presence when a suspended renderer wakes with its renewal timer overdue', async () => {
    const renewal = deferred<Response>();
    const { call, send, heartbeat } = start({ renew: () => renewal.promise });
    await flush();
    vi.setSystemTime(session.startedAtMs + 61_000); // No scheduled callback has run yet.
    call.push(stretch(0));
    await flush(1);
    expect(send).not.toHaveBeenCalled();
    expect(heartbeat).toHaveBeenCalledOnce();
    renewal.resolve(Response.json(snapshot()));
    await expect(call.finish()).resolves.toBe('empty');
    expect(ids(send)).toEqual(['self:0']);
  });

  it('downgrades only the refused Ogg head, latches both lanes across renewal, and preserves fresh WAV retries', async () => {
    const first = deferred<Response>();
    const second = deferred<Response>();
    const formats = () =>
      send.mock.calls.map(([, init]) => ((init?.body as FormData).get('audio') as File).type);
    let tries = 0;
    const capability = { ...snapshot(), acceptedAudioTypes: ['audio/wav', 'audio/ogg'] };
    const { call, send, onGap, heartbeat } = start({
      control: async (path) => (path === join ? snapshot() : {}),
      renew: async () => Response.json(capability),
      upload: async () => {
        tries += 1;
        if (tries === 1) return first.promise;
        if (tries === 2) return second.promise;
        if (tries === 3) return refusal(503, 'unavailable');
        return Response.json({ line: null });
      },
    });
    await flush(20_000);
    call.push(pcmStretch(0, 'self'));
    call.push(pcmStretch(0, 'remote'));
    await flush();
    await vi.dynamicImportSettled();
    await flush();
    expect(formats()).toEqual(['audio/ogg', 'audio/ogg']);
    first.resolve(Response.json({ code: 'unsupported-audio' }, { status: 415 }));
    await flush();
    expect(formats()).toEqual(['audio/ogg', 'audio/ogg', 'audio/wav']);
    second.resolve(Response.json({ line: { kind: 'speech' } }));
    await flush(20_000);
    call.push(pcmStretch(1, 'remote'));
    await flush();
    await expect(call.finish()).resolves.toMatchObject({ callId: 'call-1' });
    expect(heartbeat).toHaveBeenCalledTimes(2);
    expect(formats()).toEqual(['audio/ogg', 'audio/ogg', 'audio/wav', 'audio/wav', 'audio/wav']);
    expect(ids(send)[2]).toEqual(ids(send)[0]);
    expect(ids(send)[3]).toEqual(ids(send)[0]);
    // Two initial sessions, one fresh session for the retry, and one for the new remote head.
    expect(loadVad).toHaveBeenCalledTimes(4);
    expect(onGap).not.toHaveBeenCalled();
  });

  it('waits for same-call proof after reconnect without aborting a dispatched upload', async () => {
    const sent = deferred<Response>();
    const renew = deferred<Response>();
    const upload = vi
      .fn<ExternalCallHttp['send']>()
      .mockReturnValueOnce(sent.promise)
      .mockResolvedValueOnce(Response.json({ line: null }));
    const { call, send, heartbeat, onGap } = start({
      upload,
      renew: async () => (await renew.promise).clone(),
    });
    online(false);
    call.push(stretch(0, 'remote'));
    await flush(61_000);
    expect(send).not.toHaveBeenCalled();
    online(true);
    await flush();
    expect(heartbeat).toHaveBeenCalledOnce();
    expect(send).not.toHaveBeenCalled();
    renew.resolve(Response.json(snapshot()));
    await flush();
    expect(ids(send)).toEqual(['remote:0']);
    online(false);
    expect(send.mock.lastCall?.[1]?.signal?.aborted).toBe(false);
    call.push(stretch(1));
    sent.resolve(Response.json({ line: { kind: 'speech' } }));
    await flush();
    online(true);
    const finished = call.finish();
    await flush(1);
    await expect(finished).resolves.toMatchObject({ callId: 'call-1' });
    expect(heartbeat).toHaveBeenCalledTimes(2);
    expect(ids(send)).toEqual(['remote:0', 'self:1']);
    expect(onGap).not.toHaveBeenCalled();
  });

  it('drains a live reconnect backlog after just one VAD timeout', async () => {
    const vad = vadWith(vi.fn(() => new Promise<number>(() => {})));
    loadVad.mockResolvedValue(vad);
    const { call, send, heartbeat, onGap } = start({
      upload: async () => Response.json({ line: { kind: 'speech' } }),
    });
    await flush();
    online(false);
    for (let id = 0; id < 40; id++) call.push(pcmStretch(id, 'self'));
    await flush(60_000);
    expect(loadVad).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();

    online(true);
    await flush(1);
    expect(heartbeat).toHaveBeenCalledOnce();
    expect(vad.score).toHaveBeenCalledOnce();
    expect(send).not.toHaveBeenCalled();
    await flush(5_000);
    expect(ids(send)).toEqual(Array.from({ length: 40 }, (_, id) => `self:${id}`));
    await expect(call.finish()).resolves.toMatchObject({ callId: 'call-1' });
    expect(loadVad).toHaveBeenCalledOnce();
    expect(vad.release).toHaveBeenCalledOnce();
    expect(onGap).not.toHaveBeenCalled();
  });

  it('cancels a waiting retry across pause and resume', async () => {
    const { call, send, onGap } = start({
      upload: () => Promise.resolve(refusal(429, 'too-many-requests')),
    });
    call.push(stretch(0, 'remote'));
    await flush(100);
    call.pause(true);
    call.pause(false);
    await flush(2_000);
    await expect(call.finish()).resolves.toBe('empty');
    expect(ids(send)).toEqual(['remote:0']);
    expect(onGap).toHaveBeenCalledOnce();
  });

  it.each([
    ['a stored gap', Response.json({ line: { kind: 'gap', reason: 'not-transcribed' } })],
    ['an ambiguous response', new Response(null, { status: 503 })],
  ])('keeps a receipt for %s even when the other upload is silent', async (_, response) => {
    const upload = vi
      .fn<ExternalCallHttp['send']>()
      .mockResolvedValueOnce(response)
      .mockResolvedValueOnce(Response.json({ line: null }));
    const { call } = start({ upload });
    call.push(stretch(0));
    call.push(stretch(1, 'remote'));
    await expect(call.finish()).resolves.toEqual({ callId: 'call-1', rowEventId: null });
  });

  it('pins personal consent at admission only and stops without targeting a replacement ID', async () => {
    const renewal = deferred<Response>();
    const { call, request, send, heartbeat, onFailure } = start({
      personalOnly: true,
      renew: () => renewal.promise,
    });
    await flush(19_999);
    expect(heartbeat).not.toHaveBeenCalled();
    await flush(1);
    expect(request.mock.calls.map(([path, init]) => [path, init?.body])).toEqual([
      [join, JSON.stringify({ source: 'external', appName: session.appName, personalOnly: true })],
    ]);
    expect(heartbeat.mock.lastCall).toEqual([
      join,
      expect.objectContaining({
        body: '{"source":"external","callId":"call-1"}',
        redirect: 'error',
      }),
    ]);
    call.push(stretch(0));
    renewal.resolve(Response.json(snapshot({ id: 'replacement' })));
    await flush(60_000);
    expect(onFailure).toHaveBeenCalledOnce();
    expect(send).not.toHaveBeenCalled();
    expect(heartbeat).toHaveBeenCalledOnce();
    await expect(call.finish()).resolves.toBeNull();
  });

  it.each(['admission', 'pause', 'access', 'leave'])(
    'reports fatal %s failure and returns null',
    async (stage) => {
      const { call, onFailure, send } = start({
        control: (path) => {
          if ((stage === 'admission' && path === join) || path === `${callPath}/${stage}`)
            return Promise.reject(
              stage === 'pause' ? new MindroomServerError('Gone', 404) : new Error('refused')
            );
          return Promise.resolve(path === join ? snapshot() : {});
        },
        upload: () => Promise.resolve(refusal(403, 'forbidden')),
      });
      if (stage === 'access') call.push(stretch(0));
      if (stage === 'pause') call.pause(true);
      await expect(call.finish()).resolves.toBeNull();
      expect(onFailure).toHaveBeenCalledExactlyOnceWith('callFailed');
      expect(send).toHaveBeenCalledTimes(stage === 'access' ? 1 : 0);
    }
  );

  it('signals readiness only on verified admission, not on heartbeat or delivery', async () => {
    const admission = deferred<unknown>();
    let joins = 0;
    const { call, send, onReady } = start({
      control: (path) =>
        path === join
          ? ++joins === 1
            ? admission.promise
            : Promise.resolve(snapshot({ rowEventId: '$row' }))
          : Promise.resolve({}),
    });
    call.push(stretch(0));
    await flush();
    expect(onReady).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    admission.resolve(snapshot());
    await flush(30_000);
    expect(onReady).toHaveBeenCalledOnce();
    expect(send).toHaveBeenCalledOnce();
    expect(onReady.mock.invocationCallOrder[0]).toBeLessThan(send.mock.invocationCallOrder[0]!);
    await expect(call.finish()).resolves.toBe('empty');
  });

  it.each([
    [404, { code: 'not-found' }, 'backendOff'],
    [409, { code: 'call-in-progress' }, 'roomBusy'],
    [409, { code: 'paused' }, 'callFailed'],
    [403, { code: 'forbidden' }, 'callFailed'],
    [0, { code: 'call-in-progress' }, 'callFailed'],
  ] as const)('classifies SDK admission refusal %s %j as %s', async (status, body, issue) => {
    const { call, send, onReady, onFailure } = start({
      control: () => Promise.reject(new MindroomServerError('Refused', status, body)),
    });
    call.push(stretch(0));
    await expect(call.finish()).resolves.toBeNull();
    expect(onFailure).toHaveBeenCalledExactlyOnceWith(issue);
    expect(onReady).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  const unavailable = () =>
    new MindroomServerError('Room not readable yet', 503, { code: 'unavailable' });

  it('retries the same start while the room warms up, without signaling ready or sending audio early', async () => {
    let attempts = 0;
    const { call, request, send, onReady, onFailure } = start({
      control: (path) =>
        path === join
          ? ++attempts <= 6
            ? Promise.reject(unavailable())
            : Promise.resolve(snapshot())
          : Promise.resolve({}),
    });
    call.push(stretch(0));
    await flush(5_999);
    expect(request).toHaveBeenCalledTimes(6);
    expect(onReady).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    await flush(1);
    expect(request.mock.calls.map(([path, init]) => [path, init?.body])).toEqual(
      Array.from({ length: 7 }, () => [
        join,
        JSON.stringify({ source: 'external', appName: session.appName }),
      ])
    );
    expect(onReady).toHaveBeenCalledOnce();
    expect(ids(send)).toEqual(['self:0']);
    await expect(call.finish()).resolves.toBe('empty');
    expect(onFailure).not.toHaveBeenCalled();
  });

  it('shares a single 15-second admission deadline across warm-up attempts', async () => {
    const { call, request, onReady, onFailure } = start({
      control: () => Promise.reject(unavailable()),
    });
    await flush(14_999);
    expect(request).toHaveBeenCalledTimes(15);
    const signal = request.mock.calls[0]?.[1]?.signal;
    expect(signal?.aborted).toBe(false);
    expect(request.mock.calls.every(([, init]) => init?.signal === signal)).toBe(true);
    await flush(1);
    expect(signal?.aborted).toBe(true);
    expect(onFailure).toHaveBeenCalledExactlyOnceWith('callFailed');
    expect(onReady).not.toHaveBeenCalled();
    await flush(60_000);
    expect(request).toHaveBeenCalledTimes(15);
    await expect(call.finish()).resolves.toBeNull();
  });

  it('finishes admission and delivers queued speech when stopped during backoff', async () => {
    let attempts = 0;
    const { call, request, send } = start({
      control: (path) => {
        if (path !== join) return Promise.resolve({});
        return ++attempts === 1 ? Promise.reject(unavailable()) : Promise.resolve(snapshot());
      },
      upload: () => Promise.resolve(Response.json({ line: { kind: 'speech' } })),
    });
    call.push(stretch(0, 'remote'));
    await flush(100);
    const finished = call.finish();
    await flush(900);
    await expect(finished).resolves.toEqual({ callId: 'call-1', rowEventId: null });
    expect(request.mock.calls.map(([path]) => path)).toEqual([join, join, `${callPath}/leave`]);
    expect(ids(send)).toEqual(['remote:0']);
    expect(send.mock.invocationCallOrder[0]).toBeLessThan(request.mock.invocationCallOrder[2]!);
  });

  it('posts the WAV without loading Silero when Stop precedes admission', async () => {
    loadVad.mockImplementation((signal) => untilAbort(signal));
    const admission = deferred<unknown>();
    const { call, send, onGap } = start({
      control: async (path) => (path === join ? admission.promise : {}),
      upload: async () =>
        new Promise((resolve) =>
          setTimeout(() => resolve(Response.json({ line: { kind: 'speech' } })), 2_000)
        ),
    });
    call.push(pcmStretch(0, 'self'));
    const finished = call.finish();
    await flush(13_000);
    admission.resolve(snapshot());
    await flush();
    expect(ids(send)).toEqual(['self:0']);
    expect(loadVad).not.toHaveBeenCalled();
    expect((send.mock.lastCall?.[1]?.body as FormData).get('audio')).toMatchObject({
      type: 'audio/wav',
    });
    await flush(3_000);
    await expect(finished).resolves.toMatchObject({ callId: 'call-1' });
    expect(onGap).not.toHaveBeenCalled();
  });

  it('cancels in-flight scoring and model startup on Stop without dropping consented audio', async () => {
    const score = deferred<number>();
    const vad = vadWith(vi.fn(() => score.promise));
    loadVad.mockResolvedValueOnce(vad).mockImplementationOnce((signal) => untilAbort(signal));
    const { call, send, onGap } = start({ resumeAfter: 1_020 });
    const clipped = pcmStretch(0, 'self');
    call.push(clipped);
    await flush();
    call.push(pcmStretch(21, 'remote'));
    await flush();
    expect(vad.score).toHaveBeenCalledOnce();
    expect(loadVad).toHaveBeenCalledTimes(2);
    expect(send).not.toHaveBeenCalled();

    await expect(call.finish()).resolves.toBe('empty');
    expect(loadVad.mock.calls.map(([signal]) => signal?.aborted)).toEqual([true, true]);
    expect(vad.release).toHaveBeenCalledOnce();
    const delivered = ids(send);
    expect(delivered.toSorted()).toEqual(['remote:21', 'self:20']);
    const form = send.mock.calls[delivered.indexOf('self:20')]?.[1]?.body as FormData;
    const audio = form.get('audio') as File;
    expect(audio.type).toBe('audio/wav');
    const bytes = await audio.arrayBuffer();
    expect(new DataView(bytes).getUint32(40, true)).toBe(480 * 32);
    expect(new Uint8Array(bytes, 44)).toEqual(clipped.wav.subarray(44 + 20 * 32));
    expect(onGap).toHaveBeenCalledOnce();
    score.resolve(0.01);
    await flush();
    expect(ids(send)).toEqual(delivered);
  });

  it('disposes an in-flight score without failing open to an upload', async () => {
    const vad = vadWith(vi.fn(() => new Promise<number>(() => {})));
    loadVad.mockResolvedValueOnce(vad);
    const { call, send, onGap, onFailure } = start();
    call.push(pcmStretch(0, 'remote'));
    await flush();
    expect(vad.score).toHaveBeenCalledOnce();
    call.dispose();
    await expect(call.finish()).resolves.toBeNull();
    expect(vad.release).toHaveBeenCalledOnce();
    expect(send).not.toHaveBeenCalled();
    expect(onGap).toHaveBeenCalledOnce();
    expect(onFailure).not.toHaveBeenCalled();
  });

  it.each(['finish', 'dispose'])(
    'stops an admission retry wait on %s without sending again',
    async (end) => {
      const { call, request, send, onGap, onReady, onFailure } = start({
        control: () => Promise.reject(unavailable()),
      });
      if (end === 'dispose') call.push(stretch(0));
      await flush(100);
      expect(request).toHaveBeenCalledOnce();
      if (end === 'dispose') call.dispose();
      const finished = call.finish();
      await flush();
      await expect(finished).resolves.toBe(end === 'dispose' ? null : 'empty');
      await flush(60_000);
      expect(request).toHaveBeenCalledOnce();
      expect(send).not.toHaveBeenCalled();
      expect(onGap).toHaveBeenCalledTimes(end === 'dispose' ? 1 : 0);
      expect(onReady).not.toHaveBeenCalled();
      expect(onFailure).not.toHaveBeenCalled();
    }
  );

  it.each([
    new MindroomServerError('Other 503', 503, { code: 'other' }),
    new MindroomServerError('Unexpected status', 500, { code: 'unavailable' }),
    new MindroomServerError(
      'Unknown outcome',
      0,
      { code: 'unavailable' },
      { outcomeUnknown: true }
    ),
  ])('does not retry an admission with %s', async (error) => {
    const { call, request, onFailure } = start({ control: () => Promise.reject(error) });
    await flush(60_000);
    expect(request).toHaveBeenCalledOnce();
    expect(onFailure).toHaveBeenCalledExactlyOnceWith('callFailed');
    await expect(call.finish()).resolves.toBeNull();
  });

  it('refuses to attach a new capture to its owner’s abandoned but still active call', async () => {
    const { call, request, send, onReady, onFailure } = start({
      control: (_path, init) => {
        // The server still has an active external call owned by this same authenticated recorder.
        const body = JSON.parse(String(init?.body)) as { callId?: string };
        return body.callId === 'call-1'
          ? Promise.resolve(snapshot())
          : Promise.reject(
              new MindroomServerError('Call in progress', 409, { code: 'call-in-progress' })
            );
      },
    });
    call.push(stretch(0));
    await flush(120_000);
    await expect(call.finish()).resolves.toBeNull();
    expect(request.mock.calls.map(([path, init]) => [path, init?.body])).toEqual([
      [join, JSON.stringify({ source: 'external', appName: session.appName })],
    ]);
    expect(onFailure).toHaveBeenCalledExactlyOnceWith('roomBusy');
    expect(onReady).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it.each([401, 403, 404, 409, 410])(
    'purges queued audio on authoritative renewal refusal %s',
    async (status) => {
      const { call, request, heartbeat, send, onFailure, onGap } = start({
        renew: async () => Response.json({}, { status }),
      });
      online(false);
      call.push(stretch(0));
      await flush(75_000);
      online(true);
      await flush(90_000);
      await expect(call.finish()).resolves.toBeNull();
      expect(request).toHaveBeenCalledOnce();
      expect(heartbeat).toHaveBeenCalledOnce();
      expect(onFailure).toHaveBeenCalledExactlyOnceWith('callFailed');
      expect(onGap).toHaveBeenCalledOnce();
      expect(send).not.toHaveBeenCalled();
    }
  );

  it('recovers with capped renewal backoff, honors server floors and does not reopen on a wake alone', async () => {
    const at: number[] = [];
    const { call, send, heartbeat, onReady } = start({
      renew: async () => {
        at.push(Date.now() - session.startedAtMs);
        if (at.length === 1)
          return Response.json(
            { retry_after_ms: 3000 },
            { status: 503, headers: { 'Retry-After': '5' } }
          );
        if (at.length < 7)
          throw new MindroomServerError('network', 0, undefined, { outcomeUnknown: true });
        return Response.json(snapshot());
      },
    });
    await flush(20_001);
    call.push(stretch(1));
    online(true);
    await flush(4998);
    expect(at).toEqual([20_000]);
    expect(send).not.toHaveBeenCalled();
    await flush(1);
    await flush(4_000 + 8_000 + 15_000 + 30_000 + 30_000 - 1);
    expect(heartbeat).toHaveBeenCalledTimes(6);
    expect(send).not.toHaveBeenCalled();
    await flush(1);
    expect(at).toEqual([20_000, 25_000, 29_000, 37_000, 52_000, 82_000, 112_000]);
    expect(ids(send)).toEqual(['self:1']);
    expect(onReady).toHaveBeenCalledOnce();
    await expect(call.finish()).resolves.toBe('empty');
  });

  it('renews again when a 2xx check-in body disconnects, without trusting it to flush audio', async () => {
    const failedBody = new Response(
      new ReadableStream({
        start(stream) {
          stream.error(new TypeError('Connection closed while reading'));
        },
      })
    );
    const renew = vi
      .fn<() => Promise<Response>>()
      .mockResolvedValueOnce(failedBody)
      .mockResolvedValue(Response.json(snapshot()));
    const { call, send, onFailure } = start({ renew });
    await flush(20_001);
    call.push(stretch(1));
    await flush(1998);
    expect(renew).toHaveBeenCalledOnce();
    expect(send).not.toHaveBeenCalled();
    await flush(1);
    expect(renew).toHaveBeenCalledTimes(2);
    expect(ids(send)).toEqual(['self:1']);
    expect(onFailure).not.toHaveBeenCalled();
    await expect(call.finish()).resolves.toBe('empty');
  });

  it('ignores a late admission after teardown and sends no queued controls, uploads or leave', async () => {
    const admission = deferred<unknown>();
    const { call, request, send, onReady, onFailure, onGap } = start({
      control: () => admission.promise,
    });
    call.pause(true);
    call.pause(false);
    call.push(stretch(0, 'remote'));
    await flush();
    call.dispose();
    expect(request.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
    await expect(call.finish()).resolves.toBeNull();
    admission.resolve(snapshot());
    await flush(60_000);
    expect(request.mock.calls.map(([path]) => path)).toEqual([join]);
    expect(send).not.toHaveBeenCalled();
    expect(onReady).not.toHaveBeenCalled();
    expect(onFailure).not.toHaveBeenCalled();
    expect(onGap).toHaveBeenCalledOnce();
  });

  it('aborts an unsettled leave on teardown', async () => {
    const { call, request, onFailure } = start({
      control: (path, init) =>
        path === join ? Promise.resolve(snapshot()) : untilAbort(init?.signal),
    });
    await flush();
    const finished = call.finish();
    await flush();
    const [path, init] = request.mock.calls.at(-1)!;
    expect(path).toBe(`${callPath}/leave`);
    call.dispose();
    expect(init?.signal?.aborted).toBe(true);
    await expect(finished).resolves.toBeNull();
    expect(onFailure).not.toHaveBeenCalled();
  });

  it('extends the shared stop window after silence without shortening a later attempt on the other lane', async () => {
    const { call, send, onGap, request, heartbeat } = start({
      upload: async (_path, init) => {
        const remote = (init?.body as FormData).get('source') === 'remote';
        const late = (init?.body as FormData).get('startedAt') === new Date(1001).toISOString();
        return new Promise<Response>((resolve) =>
          setTimeout(
            () => resolve(Response.json({ line: null })),
            remote ? (late ? 18_000 : 19_000) : 22_000
          )
        );
      },
    });
    call.push(stretch(0));
    call.push(stretch(0, 'remote'));
    call.push(stretch(1, 'remote'));
    const finished = call.finish();
    await flush(30_000);
    expect(request).toHaveBeenCalledOnce();
    expect(ids(send)).toEqual(['self:0', 'remote:0', 'remote:1']);
    expect(send.mock.lastCall?.[1]?.signal?.aborted).toBe(false);
    await flush(7_000);
    await expect(finished).resolves.toBe('empty');
    expect(heartbeat).toHaveBeenCalledOnce();
    expect(onGap).not.toHaveBeenCalled();
  });

  it.each(['renewed', 'refused', 'hung leave'] as const)(
    'cuts off idle drain at 30 s and shares a separate leave budget with an active renewal (%s)',
    async (mode) => {
      const renewal = deferred<Response>();
      const leave = `${callPath}/leave`;
      const { call, request, send, heartbeat, onGap, onFailure } = start({
        renew: () => renewal.promise,
        control: async (path) =>
          path === join ? snapshot() : mode === 'hung leave' ? new Promise(() => {}) : {},
        upload: (_path, init) => untilAbort(init?.signal),
      });
      call.push(stretch(0));
      call.push(stretch(1));
      const finished = call.finish();
      await flush(29_999);
      expect(send.mock.lastCall?.[1]?.signal?.aborted).toBe(false);
      await flush(1);
      expect(send.mock.lastCall?.[1]?.signal?.aborted).toBe(true);
      expect(heartbeat.mock.lastCall?.[1]?.signal?.aborted).toBe(false);
      expect(onGap).toHaveBeenCalledOnce();
      expect(request).toHaveBeenCalledOnce();
      await flush(3_000);
      renewal.resolve(
        mode === 'refused'
          ? Response.json({}, { status: 410 })
          : Response.json(snapshot({ rowEventId: '$renewed' }))
      );
      await flush();
      expect(request.mock.calls.map(([path]) => path)).toEqual(
        mode === 'refused' ? [join] : [join, leave]
      );
      if (mode === 'hung leave') {
        await flush(11_999);
        expect(request.mock.lastCall?.[1]?.signal?.aborted).toBe(false);
        await flush(1);
        expect(request.mock.lastCall?.[1]?.signal?.aborted).toBe(true);
      }
      await expect(finished).resolves.toEqual(
        mode === 'renewed' ? { callId: 'call-1', rowEventId: '$renewed' } : null
      );
      await flush(60_000);
      expect(heartbeat).toHaveBeenCalledOnce();
      expect(send).toHaveBeenCalledOnce();
      expect(onFailure).toHaveBeenCalledTimes(mode === 'renewed' ? 0 : 1);
    }
  );

  it.each(['self', 'remote'] as const)(
    'acks seven 17-second uploads before the hard ceiling after reconnect when the first %s scorer would stall',
    async (source) => {
      const stall = vi.fn(() => new Promise<number>(() => {}));
      loadVad.mockResolvedValue(vadWith(stall));
      let acknowledged = 0;
      const { call, send, onGap } = start({
        upload: (_path, init) =>
          new Promise((resolve) => {
            setTimeout(() => {
              if (init?.signal?.aborted) return;
              acknowledged++;
              resolve(Response.json({ line: { kind: 'speech' } }));
            }, 17_000);
          }),
      });
      await flush();
      online(false);
      for (let id = 0; id < 7; id++) call.push(pcmStretch(id, source));
      const finished = call.finish();
      online(true);
      await flush(120_000);
      expect(acknowledged).toBe(7);
      expect(loadVad).not.toHaveBeenCalled();
      expect(ids(send)).toEqual(Array.from({ length: 7 }, (_, id) => `${source}:${id}`));
      await expect(finished).resolves.toMatchObject({ callId: 'call-1' });
      expect(onGap).not.toHaveBeenCalled();
    }
  );

  it('hits the 120 s hard ceiling even with valid progress all the way to the cutoff', async () => {
    const { call, send, onGap, request } = start({
      upload: async () =>
        new Promise((resolve) => setTimeout(() => resolve(Response.json({ line: null })), 23_000)),
    });
    for (let id = 0; id < 10; id++) call.push(pcmStretch(id, 'self'));
    const finished = call.finish();
    await flush(119_999);
    expect(send).toHaveBeenCalledTimes(6);
    expect(send.mock.lastCall?.[1]?.signal?.aborted).toBe(false);
    expect(request).toHaveBeenCalledOnce();
    await flush(1);
    expect(send.mock.lastCall?.[1]?.signal?.aborted).toBe(true);
    await expect(finished).resolves.toMatchObject({ callId: 'call-1' });
    expect(onGap).toHaveBeenCalledOnce();
  });
});
