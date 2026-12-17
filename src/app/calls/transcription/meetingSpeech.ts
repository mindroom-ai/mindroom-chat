import { abortDeadline } from '../../lib/combineAbortSignals';
import { isRecord } from '../../lib/isRecord';
import type { MeetingCaptureEvent } from '../../lib/meetingCaptureTypes';
import {
  MatrixHttpDiscoveryError,
  MindroomServerError,
  untilAborted,
} from '../../lib/mindroomRequestError';
import { loadSileroVad } from '../../lib/sileroVad';
import {
  SILERO_FRAME_SAMPLES,
  SILERO_MIN_SPEECH_FRAMES,
  SILERO_NEGATIVE_THRESHOLD,
  SILERO_POSITIVE_THRESHOLD,
  SILERO_SAMPLE_RATE,
} from '../../lib/sileroVadFormat';

type Stretch = Extract<MeetingCaptureEvent, { type: 'audio-stretch' }>;
type Prepared = { event: Stretch; clipped: boolean; ogg?: Blob };
type Preparation = Prepared | { clipped: boolean; silent: true };
type Outcome =
  | { kind: 'ack'; line: 'speech' | 'gap' | null }
  | { kind: 'retry'; floor: number }
  | { kind: 'downgrade' | 'refused' | 'unknown' | 'fatal' };

export const accessLost = (status: number) => [401, 403, 404, 410].includes(status);
export const codeOf = (body: unknown) => (isRecord(body) ? body.code : undefined);
export const retryFloor = (body: unknown, response?: Response) => {
  const delay = isRecord(body) ? body.retry_after_ms : undefined;
  const now = Date.now();
  const hint = response?.headers.get('Retry-After')?.trim() ?? '';
  const header = /^\d+$/.test(hint) ? now + Number(hint) * 1000 : Date.parse(hint);
  return Math.max(
    Number.isFinite(header) ? header : now,
    typeof delay === 'number' && Number.isFinite(delay) ? now + delay : now,
    now
  );
};

const HEADER = 44;
const BYTES_PER_MS = (SILERO_SAMPLE_RATE * 2) / 1000;
const VAD_MS = 4_000;
const ENCODE_MS = 2_000;
const IDLE_POST_HEADROOM_MS = 5_000;
/** Native stretches are canonical mono 16 kHz s16 WAV. */
const canonical = ({ wav, durationMs }: Stretch) => {
  const bytes = wav.byteLength - HEADER;
  if (bytes <= 0 || bytes % 2 || Math.floor(bytes / BYTES_PER_MS) !== durationMs) return false;
  const header = new DataView(wav.buffer, wav.byteOffset, HEADER);
  const tag = (from: number, to: number) => String.fromCharCode(...wav.subarray(from, to));
  if (
    tag(0, 4) !== 'RIFF' ||
    tag(8, 16) !== 'WAVEfmt ' ||
    tag(36, 40) !== 'data' ||
    header.getUint32(4, true) !== bytes + 36 ||
    header.getUint32(40, true) !== bytes ||
    header.getUint32(16, true) !== 16 ||
    header.getUint16(20, true) !== 1 ||
    header.getUint16(22, true) !== 1 ||
    header.getUint32(24, true) !== SILERO_SAMPLE_RATE ||
    header.getUint32(28, true) !== SILERO_SAMPLE_RATE * 2 ||
    header.getUint16(32, true) !== 2 ||
    header.getUint16(34, true) !== 16
  )
    return false;
  return true;
};

const trimBefore = (event: Stretch, cutoff: number): Stretch | undefined => {
  const elapsed = cutoff - event.startedAtMs;
  if (elapsed <= 0) return event;
  const { wav } = event;
  const bytes = wav.byteLength - HEADER;
  const skip = elapsed * BYTES_PER_MS;
  if (!Number.isSafeInteger(elapsed) || skip >= bytes || !canonical(event)) return undefined;
  const retained = bytes - skip;
  const tail = new Uint8Array(HEADER + retained);
  tail.set(wav.subarray(0, HEADER));
  tail.set(wav.subarray(HEADER + skip), HEADER);
  const sizes = new DataView(tail.buffer);
  sizes.setUint32(4, retained + 36, true);
  sizes.setUint32(40, retained, true);
  return {
    ...event,
    startedAtMs: cutoff,
    durationMs: Math.floor(retained / BYTES_PER_MS),
    wav: tail,
  };
};

/** Keep accepted PCM contiguous and untouched, including any soft trailing words. */
const hasSpeech = async (wav: Uint8Array, signal: AbortSignal) => {
  signal.throwIfAborted();
  // The loader handles cancellation during startup, including a late session creation.
  const vad = await loadSileroVad(signal, { workerOnly: true });
  try {
    const pcm = new DataView(wav.buffer, wav.byteOffset + HEADER, wav.byteLength - HEADER);
    let peak = 0;
    let voiced = 0;
    for (let offset = 0; offset < pcm.byteLength;) {
      signal.throwIfAborted();
      const frame = new Float32Array(SILERO_FRAME_SAMPLES);
      for (let i = 0; i < frame.length && offset < pcm.byteLength; i++, offset += 2) {
        frame[i] = pcm.getInt16(offset, true) / 32_768;
      }
      const score = await untilAborted(vad.score(frame), signal);
      signal.throwIfAborted();
      if (!Number.isFinite(score) || score < 0 || score > 1) return true;
      peak = Math.max(peak, score);
      if (score >= SILERO_NEGATIVE_THRESHOLD) voiced++;
      if (peak >= SILERO_POSITIVE_THRESHOLD && voiced >= SILERO_MIN_SPEECH_FRAMES) return true;
    }
    return false;
  } finally {
    void vad.release().catch(() => undefined);
  }
};

const carrierOutcome = (error: unknown): Outcome => {
  if (!(error instanceof MindroomServerError) || error.outcomeUnknown === true)
    return { kind: 'unknown' };
  if (error instanceof MatrixHttpDiscoveryError) return { kind: 'retry', floor: 0 };
  const { status, body } = error;
  // Local size limits refuse before dispatch. Ambiguous remote 413s are excluded above.
  if (status === 413) return { kind: 'refused' };
  const code = codeOf(body);
  if (error.outcomeUnknown === false) {
    if (
      (status === 409 && code === 'epoch_mismatch') ||
      (status === 429 && code === 'rate_limited') ||
      (status === 503 && (code === 'overloaded' || code === 'unavailable')) ||
      (status === 502 && code === 'mxc_download_failed')
    )
      return { kind: 'retry', floor: retryFloor(body) };
    if (status === 400 && (code === 'invalid_request' || code === 'mxc_decrypt_failed'))
      return { kind: 'refused' };
  }
  return {
    kind: accessLost(status) || (status === 409 && code !== 'epoch_mismatch') ? 'fatal' : 'unknown',
  };
};

export function createSpeechUploader() {
  let oggAccepted = false;
  let wavOnly = false;
  let vadTimedOut = false;
  return {
    advertise(value: unknown) {
      oggAccepted =
        Array.isArray(value) &&
        value.every((type) => typeof type === 'string') &&
        value.includes('audio/ogg');
    },
    async prepare(
      queued: Stretch,
      cutoff: number,
      resumed: boolean,
      parent: AbortSignal,
      drain?: { due: number; hardDue: number; uploadMs: number; trackVad: () => () => void }
    ): Promise<Preparation | undefined> {
      parent.throwIfAborted();
      const event = trimBefore(queued, cutoff);
      if (!event) return undefined;
      const clipped = event !== queued;
      const scorable = event.durationMs <= 25_000 && canonical(event);
      // Zero padding can finish a partial frame, but cannot supply a missing evidence frame.
      const frames = Math.ceil((event.wav.byteLength - HEADER) / (2 * SILERO_FRAME_SAMPLES));
      const encodeOgg = !clipped && oggAccepted && !wavOnly && event.durationMs >= 400 && scorable;
      let silent = false;
      // The idle clock credits VAD; the hard clock must also fit a possible Ogg refusal and WAV POST.
      const now = Date.now();
      if (
        !vadTimedOut &&
        scorable &&
        frames >= SILERO_MIN_SPEECH_FRAMES &&
        (!drain ||
          (drain.due - now > VAD_MS + ENCODE_MS + IDLE_POST_HEADROOM_MS &&
            drain.hardDue - now > VAD_MS + ENCODE_MS + drain.uploadMs * (encodeOgg ? 2 : 1)))
      ) {
        const endVad = drain?.trackVad();
        const budget = abortDeadline(VAD_MS, parent);
        try {
          silent = !(await hasSpeech(event.wav, budget.signal));
        } catch {
          parent.throwIfAborted();
          // Fail open. Do not charge every queued head for a stalled worker.
          if (budget.expired()) vadTimedOut = true;
        } finally {
          budget.stop();
          endVad?.();
        }
      }
      parent.throwIfAborted();
      if (silent) return { clipped, silent: true };
      const prepared = { event, clipped };
      if (!encodeOgg || !oggAccepted || wavOnly) return prepared;
      const budget = abortDeadline(ENCODE_MS, parent);
      try {
        const { encodeSpeechOgg } = await untilAborted(import('./encodeSpeechOgg'), budget.signal);
        budget.signal.throwIfAborted();
        const { blob, playableSamples } = await untilAborted(
          encodeSpeechOgg(event.wav.subarray(HEADER), budget.signal),
          budget.signal
        );
        budget.signal.throwIfAborted();
        if (
          blob.size < event.wav.byteLength &&
          (!resumed || Date.now() - cutoff >= playableSamples / 48)
        )
          return { ...prepared, ogg: blob };
      } catch {
        parent.throwIfAborted();
        wavOnly = true;
      } finally {
        budget.stop();
      }
      return prepared;
    },
    async attempt(
      { event, ogg }: Prepared,
      signal: AbortSignal,
      dispatch: (init: RequestInit) => Promise<Response> | undefined
    ): Promise<Outcome | undefined> {
      signal.throwIfAborted();
      const useOgg = ogg && oggAccepted && !wavOnly;
      const form = new FormData();
      form.append(
        'audio',
        useOgg ? ogg : new Blob([Uint8Array.from(event.wav)], { type: 'audio/wav' }),
        useOgg ? 'speech.ogg' : 'speech.wav'
      );
      form.append('startedAt', new Date(event.startedAtMs).toISOString());
      form.append('source', event.source);
      let response: Response;
      try {
        const pending = dispatch({ method: 'POST', redirect: 'error', body: form, signal });
        if (!pending) return undefined;
        response = await untilAborted(pending, signal);
      } catch (error) {
        return carrierOutcome(error);
      }
      if (signal.aborted) return { kind: 'unknown' };
      const { status } = response;
      if (accessLost(status)) return { kind: 'fatal' };
      const downgrade = () => {
        wavOnly = true;
        return { kind: 'downgrade' } as const;
      };
      if (useOgg && status === 415) return downgrade();
      const body: unknown = await untilAborted(response.json(), signal).catch(() => undefined);
      if (signal.aborted) return { kind: 'unknown' };
      const code = codeOf(body);
      if (response.ok) {
        const line = isRecord(body) ? body.line : undefined;
        if (line === null) return { kind: 'ack', line };
        if (isRecord(line) && (line.kind === 'speech' || line.kind === 'gap'))
          return { kind: 'ack', line: line.kind };
      } else {
        if (useOgg && status === 400 && code === 'invalid') return downgrade();
        if (
          (status === 429 && code === 'too-many-requests') ||
          (status === 503 && code === 'unavailable')
        )
          return { kind: 'retry', floor: retryFloor(body, response) };
        if (status === 409 && code !== 'paused') return { kind: 'fatal' };
        if (status >= 400 && status < 500 && status !== 429) return { kind: 'refused' };
      }
      return { kind: 'unknown' };
    },
  };
}
