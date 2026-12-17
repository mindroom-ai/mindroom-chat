import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MindroomServerError } from '../../lib/mindroomRequestError';
import { startExternalCall, type ExternalCall, type ExternalCallHttp } from './externalCall';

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
beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(session.startedAtMs);
  calls = [];
});
afterEach(() => {
  calls.forEach((call) => call.dispose());
  vi.useRealTimers();
});

function start({
  personalOnly = false,
  control = (path: string, init?: RequestInit): Promise<unknown> => {
    if (path === `${callPath}/pause`) {
      const body = JSON.parse(String(init?.body)) as { paused: boolean };
      return Promise.resolve(snapshot({ pausedBy: body.paused ? '@recorder:example.org' : null }));
    }
    return Promise.resolve(path === join ? snapshot() : {});
  },
  upload = (): Promise<Response> => Promise.resolve(Response.json({ line: null })),
}: {
  personalOnly?: boolean;
  control?: (path: string, init?: RequestInit) => Promise<unknown>;
  upload?: ExternalCallHttp['send'];
} = {}) {
  const request = vi.fn(control);
  const send = vi.fn(upload);
  const onFailure = vi.fn();
  const onGap = vi.fn();
  const onReady = vi.fn();
  const http: ExternalCallHttp = {
    request: async <T>(path: string, init?: RequestInit) => (await request(path, init)) as T,
    send,
  };
  const call = startExternalCall({ session, http, personalOnly, onFailure, onGap, onReady });
  calls.push(call);
  return { call, request, send, onFailure, onGap, onReady };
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
    expect(onGap).toHaveBeenCalledTimes(2);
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
      ...[3, 4, 5, 6, 7, 8, 9, 10].map((id) => `self:${id}`),
    ]);
    expect(request.mock.calls.at(-1)).toEqual([
      `${callPath}/leave`,
      expect.objectContaining({ method: 'POST' }),
    ]);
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
    const self = pcmStretch(680, 'self');
    const remote = pcmStretch(690, 'remote');
    const fresh = pcmStretch(710, 'remote');
    call.push(pcmStretch(200, 'self')); // Ends exactly at the cutoff; no retained samples.
    call.push(self); // Enqueued before the resume acknowledgment.
    expect(send).not.toHaveBeenCalled();
    expect(onGap).not.toHaveBeenCalled();
    resume.resolve(snapshot());
    await flush();
    expect(onGap).toHaveBeenCalledTimes(2); // The whole first self stretch and the second one's prefix.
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
      const bytes = await (form.get('audio') as File).arrayBuffer();
      const data = new DataView(bytes);
      const skipped = Math.max(0, 1_700 - event.startedAtMs) * 32;
      expect(data.getUint32(4, true)).toBe(bytes.byteLength - 8);
      expect(data.getUint32(40, true)).toBe(event.durationMs * 32 - skipped);
      expect(new Uint8Array(bytes, 44)).toEqual(event.wav.subarray(44 + skipped));
      expect(new DataView(event.wav.buffer).getUint32(40, true)).toBe(event.durationMs * 32);
    }
  });

  it('retries only a definite pre-admission refusal, not an unknown outcome or pause', async () => {
    const outcomes = [
      refusal(429, 'too-many-requests'),
      refusal(429, 'too-many-requests'),
      refusal(409, 'paused'),
      new TypeError('disconnected'),
      Response.json({ line: { kind: 'gap' } }),
    ];
    const { call, send, onGap, onFailure } = start({
      upload: () => {
        const result = outcomes.shift();
        return result instanceof Response ? Promise.resolve(result) : Promise.reject(result);
      },
    });
    for (let i = 0; i < 4; i += 1) call.push(stretch(i));
    await flush(1_999);
    expect(ids(send)).toEqual(['self:0']);
    await flush(1);
    await call.finish();
    expect(ids(send)).toEqual(['self:0', 'self:0', 'self:1', 'self:2', 'self:3']);
    expect(onGap).toHaveBeenCalledTimes(4);
    expect(onFailure).not.toHaveBeenCalled();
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
    const heartbeat = deferred<unknown>();
    let joins = 0;
    const { call, request, send, onFailure } = start({
      personalOnly: true,
      control: () => (++joins === 1 ? Promise.resolve(snapshot()) : heartbeat.promise),
    });
    await flush(30_000);
    expect(request.mock.calls.map(([path, init]) => [path, init?.body])).toEqual([
      [join, JSON.stringify({ source: 'external', appName: session.appName, personalOnly: true })],
      [join, JSON.stringify({ source: 'external', callId: 'call-1' })],
    ]);
    call.push(stretch(0));
    heartbeat.resolve(snapshot({ id: 'replacement' }));
    await flush(60_000);
    expect(onFailure).toHaveBeenCalledOnce();
    expect(send).not.toHaveBeenCalled();
    expect(request).toHaveBeenCalledTimes(2);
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
      await expect(finished).resolves.toBeNull();
      await flush(60_000);
      expect(request).toHaveBeenCalledOnce();
      expect(send).not.toHaveBeenCalled();
      expect(onGap).not.toHaveBeenCalled();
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

  it.each([403, 404, 503])(
    'stops on heartbeat refusal %s without retrying or making a new start',
    async (status) => {
      const { call, request, send, onFailure, onReady } = start({
        personalOnly: true,
        control: (_path, init) => {
          const body = JSON.parse(String(init?.body)) as { callId?: string };
          return body.callId === undefined
            ? Promise.resolve(snapshot())
            : Promise.reject(
                status === 503
                  ? unavailable()
                  : new MindroomServerError('Call no longer available', status)
              );
        },
      });
      await flush(90_000);
      call.push(stretch(0));
      await expect(call.finish()).resolves.toBeNull();
      expect(request.mock.calls.map(([path, init]) => [path, init?.body])).toEqual([
        [
          join,
          JSON.stringify({ source: 'external', appName: session.appName, personalOnly: true }),
        ],
        [join, JSON.stringify({ source: 'external', callId: 'call-1' })],
      ]);
      expect(onFailure).toHaveBeenCalledExactlyOnceWith('callFailed');
      expect(onReady).toHaveBeenCalledOnce();
      expect(send).not.toHaveBeenCalled();
    }
  );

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
    expect(onGap).not.toHaveBeenCalled();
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

  it.each(['capture', 'stop'])(
    'preserves a slow upload and the next stretch during %s',
    async (mode) => {
      // Native AbortSignal timeouts do not advance with the test's fake clock.
      const timeout = vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
        const deadline = new AbortController();
        setTimeout(() => deadline.abort(), ms);
        return deadline.signal;
      });
      try {
        let first = true;
        const second = deferred<Response>();
        const { call, request, send, onGap } = start({
          upload: (_path, init) => {
            if (!first) return second.promise;
            first = false;
            const success = new Promise<Response>((resolve) => {
              setTimeout(() => resolve(Response.json({ line: { kind: 'speech' } })), 20_000);
            });
            return Promise.race([success, untilAbort(init?.signal)]);
          },
        });
        call.push(stretch(0));
        call.push(stretch(1));
        await flush(5_000);
        const stopped = mode === 'stop' ? call.finish() : undefined;
        await flush(14_999);
        expect(ids(send)).toEqual(['self:0']);
        expect(send.mock.calls[0]?.[1]?.signal?.aborted).toBe(false);
        await flush(1);
        expect(ids(send)).toEqual(['self:0', 'self:1']);
        expect(request.mock.calls.map(([path]) => path)).toEqual([join]);
        expect(onGap).not.toHaveBeenCalled();
        second.resolve(Response.json({ line: null }));
        await expect(stopped ?? call.finish()).resolves.toMatchObject({ callId: 'call-1' });
        expect(request.mock.calls.map(([path]) => path)).toEqual([join, `${callPath}/leave`]);
      } finally {
        timeout.mockRestore();
      }
    }
  );

  it.each(['renewed', 'refused', 'disposed'] as const)(
    'cuts off speech at the Stop deadline while a heartbeat is in flight (%s)',
    async (outcome) => {
      const leave = `${callPath}/leave`;
      const { call, request, send, onGap, onFailure } = start({
        control: (path, init) =>
          path === join && init?.body === JSON.stringify({ source: 'external', callId: 'call-1' })
            ? Promise.race([
                new Promise((resolve, reject) => {
                  setTimeout(() => {
                    if (outcome === 'refused') reject(new MindroomServerError('Forbidden', 403));
                    else resolve(snapshot({ rowEventId: '$renewed' }));
                  }, 4_000);
                }),
                untilAbort(init?.signal),
              ])
            : Promise.resolve(snapshot()),
        upload: (_path, init) =>
          Promise.race([
            new Promise<Response>((resolve) => {
              setTimeout(() => resolve(Response.json({ line: { kind: 'speech' } })), 20_000);
            }),
            untilAbort(init?.signal),
          ]),
      });
      call.push(stretch(0));
      call.push(stretch(1));
      await flush(3_000);
      const finished = call.finish();
      await flush(30_000);
      expect(ids(send)).toEqual(['self:0', 'self:1']);
      expect(send.mock.calls[1]?.[1]?.signal?.aborted).toBe(true);
      expect(onGap).toHaveBeenCalledOnce();
      expect(request.mock.calls.map(([path]) => path)).toEqual([join, join]);
      expect(request.mock.calls[1]?.[1]?.signal?.aborted).toBe(false);
      if (outcome === 'disposed') call.dispose();
      await flush(1_000);
      await expect(finished).resolves.toEqual(
        outcome === 'renewed' ? { callId: 'call-1', rowEventId: '$renewed' } : null
      );
      expect(onFailure).toHaveBeenCalledTimes(outcome === 'refused' ? 1 : 0);
      await flush(60_000);
      expect(request.mock.calls.map(([path]) => path)).toEqual(
        outcome === 'renewed' ? [join, join, leave] : [join, join]
      );
    }
  );

  it.each(['finish', 'dispose'])(
    'bounds a stalled upload on %s and never restarts it',
    async (end) => {
      const { call, request, send, onGap, onFailure } = start({
        upload: (_path, init) => untilAbort(init?.signal),
      });
      call.push(stretch(0));
      call.push(stretch(1));
      await flush(5_000);
      const signal = send.mock.calls[0]?.[1]?.signal;
      if (end === 'dispose') call.dispose();
      const finished = call.finish();
      if (end === 'finish') {
        await flush(29_999);
        expect(signal?.aborted).toBe(false);
        expect(request.mock.calls.map(([path]) => path)).toEqual([join, join]);
        expect(request.mock.calls[1]?.[1]?.body).toBe(
          JSON.stringify({ source: 'external', callId: 'call-1' })
        );
        await flush(1);
      }
      expect(signal?.aborted).toBe(true); // Dispose does not wait on a timer or send leave.
      expect(onGap).toHaveBeenCalledTimes(end === 'finish' ? 1 : 0);
      expect(onFailure).not.toHaveBeenCalled();
      await expect(finished).resolves.toEqual(
        end === 'finish' ? { callId: 'call-1', rowEventId: null } : null
      );
      await flush(60_000);
      expect(send).toHaveBeenCalledOnce();
      expect(request.mock.calls.map(([path]) => path)).toEqual(
        end === 'finish' ? [join, join, `${callPath}/leave`] : [join]
      );
    }
  );
});
