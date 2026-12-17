import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { MindroomServerError } from '../../lib/mindroomRequestError';
import { createSpeechUploader, retryFloor } from './meetingSpeech';

function pcmStretch(durationMs: number) {
  const bytes = durationMs * 32;
  const wav = new Uint8Array(new ArrayBuffer(44 + bytes + 16), 8, 44 + bytes);
  const header = new DataView(wav.buffer, wav.byteOffset, wav.byteLength);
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
  return {
    type: 'audio-stretch' as const,
    sessionId: 'synthetic',
    source: 'self' as const,
    startedAtMs: 1000,
    durationMs,
    wav,
  };
}

const { encode, imports, load, score, release } = vi.hoisted(() => ({
  encode:
    vi.fn<
      (pcm: Uint8Array, signal: AbortSignal) => Promise<{ blob: Blob; playableSamples: number }>
    >(),
  imports: vi.fn(),
  load: vi.fn<typeof import('../../lib/sileroVad').loadSileroVad>(),
  score: vi.fn<(frame: Float32Array) => Promise<number>>(),
  release: vi.fn<() => Promise<void>>(),
}));
vi.mock('../../lib/sileroVad', () => ({ loadSileroVad: load }));
vi.mock('./encodeSpeechOgg', () => {
  imports();
  return { encodeSpeechOgg: encode };
});
beforeEach(() => {
  load.mockReset().mockResolvedValue({ score, release, reset: vi.fn() });
  score.mockReset().mockResolvedValue(0.6);
  release.mockReset().mockResolvedValue(undefined);
});
afterEach(() => {
  vi.useRealTimers();
  encode.mockReset();
});

function uploadable(
  prepared: Awaited<ReturnType<ReturnType<typeof createSpeechUploader>['prepare']>>
) {
  if (!prepared || 'silent' in prepared) throw new Error('Expected uploadable speech');
  return prepared;
}

it('only loads the encoder for a canonical, positively negotiated head, and rechecks the latch at dispatch', async () => {
  const uploader = createSpeechUploader();
  const event = pcmStretch(400);
  const signal = new AbortController().signal;
  const send = vi.fn((_init: RequestInit) => Promise.resolve(Response.json({ line: null })));
  const prepare = async () => uploadable(await uploader.prepare(event, 0, false, signal));
  for (const hint of [undefined, 'audio/ogg', ['audio/ogg', 1], ['audio/wav']]) {
    uploader.advertise(hint);
    expect((await prepare()).ogg).toBeUndefined();
  }
  expect(imports).not.toHaveBeenCalled();
  uploader.advertise(['audio/wav', 'audio/ogg']);
  encode.mockResolvedValue({
    blob: new Blob(['Ogg'], { type: 'audio/ogg' }),
    playableSamples: 19_200,
  });
  const head = await prepare();
  expect(head.ogg?.type).toBe('audio/ogg');
  expect(encode.mock.calls[0]?.[0]).toEqual(event.wav.subarray(44));
  const rejectOgg = vi.fn(() => Promise.resolve(Response.json({}, { status: 415 })));
  expect(await uploader.attempt(head, signal, rejectOgg)).toEqual({ kind: 'downgrade' });
  uploader.advertise(['audio/ogg']);
  expect((await prepare()).ogg).toBeUndefined();
  expect(await uploader.attempt(head, signal, send)).toEqual({ kind: 'ack', line: null });
  const form = send.mock.calls[0]?.[0].body as FormData;
  expect(form.get('audio')).toMatchObject({ name: 'speech.wav', type: 'audio/wav' });
  expect(new Uint8Array(await (form.get('audio') as Blob).arrayBuffer())).toEqual(event.wav);
});

it.each([
  [() => Response.json({ code: 'invalid' }, { status: 400 }), 'downgrade'],
  [() => Response.json({}, { status: 400 }), 'refused'],
  [() => Promise.reject(new MindroomServerError('Body is too large', 413)), 'refused'],
  [
    () =>
      Promise.reject(
        new MindroomServerError(
          'Response is too large',
          413,
          { code: 'body_too_large' },
          { outcomeUnknown: true }
        )
      ),
    'unknown',
  ],
  [
    () => {
      throw new MindroomServerError(
        'carrier',
        400,
        { code: 'invalid_request' },
        { outcomeUnknown: false }
      );
    },
    'refused',
  ],
  [
    () => {
      throw new MindroomServerError(
        'carrier',
        429,
        { code: 'rate_limited' },
        { outcomeUnknown: true }
      );
    },
    'unknown',
  ],
] as const)(
  'uses the actual response and delivery evidence for Ogg refusal %#',
  async (reply, kind) => {
    const uploader = createSpeechUploader();
    uploader.advertise(['audio/ogg']);
    const signal = new AbortController().signal;
    const event = pcmStretch(400);
    const prepared = { event, clipped: false, ogg: new Blob(['Ogg'], { type: 'audio/ogg' }) };
    expect(await uploader.attempt(prepared, signal, async () => reply())).toMatchObject({ kind });
  }
);

it('uses only the clipped WAV tail, including after a capability change', async () => {
  const uploader = createSpeechUploader();
  uploader.advertise(['audio/ogg']);
  const signal = new AbortController().signal;
  const event = pcmStretch(500);
  event.wav.fill(5, 44, 44 + 32 * 20);
  event.wav.fill(12, 44 + 32 * 20);
  const head = uploadable(await uploader.prepare(event, 1020, true, signal));
  expect(head).toMatchObject({ clipped: true, event: { startedAtMs: 1020, durationMs: 480 } });
  expect(encode).not.toHaveBeenCalled();
  expect(await uploader.prepare(event, 1500, true, signal)).toBeUndefined();
  const send = vi.fn((_init: RequestInit) => Promise.resolve(Response.json({ line: null })));
  await uploader.attempt(head, signal, send);
  const form = send.mock.calls[0]?.[0].body as FormData;
  const tail = await (form.get('audio') as Blob).arrayBuffer();
  expect(form.get('startedAt')).toBe(new Date(1020).toISOString());
  expect(new DataView(tail).getUint32(40, true)).toBe(480 * 32);
  expect(new Uint8Array(tail, 44)).toEqual(event.wav.subarray(44 + 32 * 20));
  event.wav[36] = 0;
  expect(await uploader.prepare(event, 1020, true, signal)).toBeUndefined();
});

it('reserves the fallback POST only when the head can use Ogg on Stop', async () => {
  const uploader = createSpeechUploader();
  uploader.advertise(['audio/ogg']);
  encode.mockResolvedValue({
    blob: new Blob(['Ogg'], { type: 'audio/ogg' }),
    playableSamples: 24_000,
  });
  score.mockResolvedValue(0.01);
  const now = Date.now();
  const drain = {
    due: now + 30_000,
    hardDue: now + 60_000,
    uploadMs: 30_000,
    trackVad: () => () => {},
  };
  const signal = new AbortController().signal;
  const head = uploadable(await uploader.prepare(pcmStretch(500), 0, false, signal, drain));
  expect(head.ogg?.type).toBe('audio/ogg');
  expect(load).not.toHaveBeenCalled();
  expect(await uploader.prepare(pcmStretch(300), 0, false, signal, drain)).toEqual({
    clipped: false,
    silent: true,
  });
});

it('scores the consented little-endian PCM only, pads just the last frame and skips codec work on silence', async () => {
  const uploader = createSpeechUploader();
  uploader.advertise(['audio/ogg']);
  score.mockResolvedValue(0.01);
  const event = pcmStretch(500);
  const bytes = new DataView(event.wav.buffer, event.wav.byteOffset, event.wav.byteLength);
  bytes.setInt16(44, 24_000, true); // Before consent, never scored.
  bytes.setInt16(44 + 21 * 32, -32_768, true);
  bytes.setInt16(46 + 21 * 32, 32_767, true);
  bytes.setInt16(event.wav.length - 2, 16_384, true);
  expect(await uploader.prepare(event, 1021, true, new AbortController().signal)).toEqual({
    silent: true,
    clipped: true,
  });
  expect(score).toHaveBeenCalledTimes(5);
  expect(score.mock.calls[0]?.[0].slice(0, 3)).toEqual(Float32Array.of(-1, 32_767 / 32_768, 0));
  expect(score.mock.lastCall?.[0].slice(1519)).toEqual(
    Float32Array.of(0.5, ...Array<number>(16).fill(0))
  );
  expect(encode).not.toHaveBeenCalled();
  expect(release).toHaveBeenCalledOnce();
});

it.each(['load', 'score', 'NaN', 'timeout'] as const)(
  'fails open on %s and never waits for release',
  async (failure) => {
    vi.useFakeTimers();
    const uploader = createSpeechUploader();
    const event = pcmStretch(400);
    release.mockImplementation(() => new Promise(() => {}));
    if (failure === 'load') load.mockRejectedValueOnce(new Error('Model unavailable'));
    if (failure === 'score') score.mockRejectedValueOnce(new Error('Inference failed'));
    if (failure === 'NaN') score.mockResolvedValueOnce(NaN);
    if (failure === 'timeout') score.mockImplementationOnce(() => new Promise(() => {}));
    const prepared = uploader.prepare(event, 0, false, new AbortController().signal);
    await vi.advanceTimersByTimeAsync(4_000);
    expect(await prepared).toEqual({ event, clipped: false });
    expect(release).toHaveBeenCalledTimes(failure === 'load' ? 0 : 1);
  }
);

it('fences an outstanding encode when capture aborts, and latches only on local timeout', async () => {
  const uploader = createSpeechUploader();
  const event = pcmStretch(400);
  uploader.advertise(['audio/ogg']);
  const lifecycle = new AbortController();
  encode.mockImplementation(() => new Promise(() => {}));
  const canceled = expect(
    uploader.prepare(event, 0, false, lifecycle.signal)
  ).rejects.toMatchObject({ name: 'AbortError' });
  await vi.waitFor(() => expect(encode).toHaveBeenCalledOnce());
  lifecycle.abort();
  await canceled;
  vi.useFakeTimers();
  const signal = new AbortController().signal;
  const timedOut = uploader.prepare(event, 0, false, signal);
  await vi.advanceTimersByTimeAsync(2_000);
  expect(await timedOut).toEqual({ event, clipped: false });
  expect(encode).toHaveBeenCalledTimes(2);
  expect(encode.mock.lastCall?.[1].aborted).toBe(true);
  await uploader.prepare(event, 0, false, signal);
  expect(encode).toHaveBeenCalledTimes(2);
});

it('chooses WAV per head for resume padding, a size non-win or a withdrawn capability', async () => {
  vi.spyOn(Date, 'now').mockReturnValue(1400);
  try {
    const uploader = createSpeechUploader();
    const event = pcmStretch(400);
    const signal = new AbortController().signal;
    uploader.advertise(['audio/ogg']);
    const blob = new Blob(['Ogg'], { type: 'audio/ogg' });
    encode.mockResolvedValue({ blob, playableSamples: 19_848 });
    expect(uploadable(await uploader.prepare(event, 1000, true, signal)).ogg).toBeUndefined();
    encode.mockResolvedValueOnce({ blob: new Blob([event.wav]), playableSamples: 19_200 });
    expect(uploadable(await uploader.prepare(event, 0, false, signal)).ogg).toBeUndefined();
    const head = uploadable(await uploader.prepare(event, 0, false, signal));
    expect(head.ogg).toBe(blob);
    uploader.advertise(['audio/wav']);
    const send = vi.fn((_init: RequestInit) => Promise.resolve(Response.json({ line: null })));
    await uploader.attempt(head, signal, send);
    expect((send.mock.lastCall?.[0].body as FormData).get('audio')).toMatchObject({
      type: 'audio/wav',
    });
  } finally {
    vi.restoreAllMocks();
  }
});

it('keeps the later retry floor from the HTTP date or body without limiting it to local backoff', () => {
  vi.useFakeTimers();
  const now = 1_700_000_000_000;
  vi.setSystemTime(now);
  const response = new Response(null, {
    headers: { 'Retry-After': new Date(now + 60_000).toUTCString() },
  });
  expect(retryFloor({ retry_after_ms: 2_000 }, response)).toBe(now + 60_000);
  expect(retryFloor({ retry_after_ms: 90_000 }, response)).toBe(now + 90_000);
  expect(retryFloor({ retry_after_ms: -1 }, new Response())).toBe(now);
});
