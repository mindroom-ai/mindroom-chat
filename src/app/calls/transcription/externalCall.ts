import type { ActiveMeetingSession, MeetingCaptureEvent } from '../../lib/meetingCaptureTypes';
import { readRetryAfterMs } from '../../lib/mindroomHttp';
import { MindroomServerError, untilAborted } from '../../lib/mindroomRequestError';
import { sleep } from './liveCallPoll';

export type ExternalCallHttp = {
  request<T>(path: string, init?: RequestInit): Promise<T>;
  send(path: string, init?: RequestInit): Promise<Response>;
};

type Stretch = Extract<MeetingCaptureEvent, { type: 'audio-stretch' }>;
export type ExternalCallReceipt = { callId: string; rowEventId: string | null };
type FinishResult = ExternalCallReceipt | 'empty' | null;
type Failure = 'backendOff' | 'roomBusy' | 'callFailed';

export type ExternalCall = {
  push(event: Stretch): void;
  pause(paused: boolean): void;
  finish(): Promise<FinishResult>;
  dispose(): void;
};

const API = '/api/call-transcripts/v1';
const HEARTBEAT_MS = 30_000;
const CONTROL_MS = 15_000;
const UPLOAD_MS = 30_000;
const START_RETRY_MS = 1_000;
export const AUDIO_QUEUE_LIMIT = 8;
const MAX_RETRY_MS = 10_000;
const NO_REDIRECT = { method: 'POST', redirect: 'error' } as const;

const deadline = (signal: AbortSignal, ms = CONTROL_MS) =>
  AbortSignal.any([signal, AbortSignal.timeout(ms)]);
const json = (response: Response) =>
  response.json() as Promise<{
    code?: string;
    line?: { kind?: string } | null;
  } | null>;
const accessLost = (status: number) => status === 401 || status === 403 || status === 404;
const hasCode = (body: unknown, code: string) =>
  !!body && typeof body === 'object' && 'code' in body && body.code === code;
const beforeAdmissionUnavailable = (error: unknown) =>
  error instanceof MindroomServerError &&
  error.status === 503 &&
  !error.outcomeUnknown &&
  hasCode(error.body, 'unavailable');
const admissionIssue = (error: unknown): Failure => {
  if (error instanceof MindroomServerError) {
    const { status, body } = error;
    if (status === 404) return 'backendOff';
    if (status === 409 && hasCode(body, 'call-in-progress')) return 'roomBusy';
  }
  return 'callFailed';
};
type CallAnswer = {
  call?: {
    id?: string;
    roomId?: string;
    source?: string;
    endedAt?: string | null;
    rowEventId?: string | null;
    pausedBy?: string | null;
  };
} | null;
type Lane = { queue: Stretch[]; pending?: Promise<void> };

/** Native stretches use a 44-byte WAV header and 16 int16 samples per millisecond. */
const trimBefore = (event: Stretch, cutoff: number): Stretch | undefined => {
  const elapsed = cutoff - event.startedAtMs;
  if (elapsed <= 0) return event;
  const { wav } = event;
  const start = 44;
  const bytes = wav.byteLength - start;
  const skip = elapsed * 32;
  if (
    !Number.isSafeInteger(elapsed) ||
    skip >= bytes ||
    bytes % 2 ||
    Math.floor(bytes / 32) !== event.durationMs
  )
    return undefined;
  const header = new DataView(wav.buffer, wav.byteOffset, start);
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
    header.getUint32(24, true) !== 16_000 ||
    header.getUint32(28, true) !== 32_000 ||
    header.getUint16(32, true) !== 2 ||
    header.getUint16(34, true) !== 16
  )
    return undefined;
  const retained = bytes - skip;
  const tail = new Uint8Array(start + retained);
  tail.set(wav.subarray(0, start));
  tail.set(wav.subarray(start + skip), start);
  const sizes = new DataView(tail.buffer);
  sizes.setUint32(4, retained + 36, true);
  sizes.setUint32(40, retained, true);
  return { ...event, startedAtMs: cutoff, durationMs: Math.floor(retained / 32), wav: tail };
};

/** One recorder on the controller's already verified destination and transport. */
export function startExternalCall({
  http,
  session,
  personalOnly,
  onFailure,
  onGap,
  onReady,
}: {
  http: ExternalCallHttp;
  session: ActiveMeetingSession;
  personalOnly: boolean;
  onFailure: (issue?: Failure) => void;
  onGap: () => void;
  onReady?: (id: string) => void;
}): ExternalCall {
  const { destinationId, sessionId, appName, startedAtMs } = session;
  const joinPath = `${API}/rooms/${encodeURIComponent(destinationId)}/call`;
  const lanes: Record<Stretch['source'], Lane> = { self: { queue: [] }, remote: { queue: [] } };
  const work = new AbortController();
  const stopStartRetry = new AbortController();
  const leaving = new AbortController();
  let audio = new AbortController();
  let result: ExternalCallReceipt | undefined;
  let control: Promise<void> | undefined;
  let ending: Promise<FinishResult> | undefined;
  // Keep speech, stored gaps and unknown outcomes eligible for delivery confirmation.
  let possibleLines = 0;
  let checkingIn = false;
  let paused = false;
  let resumeAfter = startedAtMs;

  const path = (callId: string, action: string) =>
    `${API}/calls/${encodeURIComponent(callId)}/${action}`;
  const notify = (callback: () => void) => {
    try {
      callback();
    } catch {
      /* An observer cannot strand the work or reject finish(). */
    }
  };
  const discard = () => {
    for (const lane of Object.values(lanes)) lane.queue.length = 0;
    audio.abort();
  };
  const dispose = () => {
    clearInterval(timer);
    leaving.abort();
    work.abort();
    discard();
  };
  const fail = (issue: Failure = 'callFailed') => {
    if (leaving.signal.aborted) return;
    dispose();
    notify(() => onFailure(issue));
  };
  const command = async (
    url: string,
    body: object,
    previous?: ExternalCallReceipt,
    signal = deadline(leaving.signal)
  ) => {
    signal.throwIfAborted();
    const answer = await http.request<CallAnswer>(url, {
      ...NO_REDIRECT,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal,
    });
    signal.throwIfAborted();
    const call = answer?.call;
    if (
      !call?.id ||
      typeof call.id !== 'string' ||
      call.id === '.' ||
      call.id === '..' ||
      call.roomId !== destinationId ||
      call.source !== 'external' ||
      call.endedAt !== null ||
      (previous && previous.callId !== call.id)
    )
      throw new Error('External call no longer matches capture.');
    result = {
      callId: call.id,
      rowEventId:
        typeof call.rowEventId === 'string' ? call.rowEventId : (previous?.rowEventId ?? null),
    };
    return call;
  };

  const upload = async (callId: string, queued: Stretch, signal: AbortSignal) => {
    try {
      const event = trimBefore(queued, resumeAfter);
      if (event !== queued) notify(onGap);
      if (!event) return;
      const form = new FormData();
      form.append(
        'audio',
        new Blob([Uint8Array.from(event.wav)], { type: 'audio/wav' }),
        'speech.wav'
      );
      form.append('startedAt', new Date(event.startedAtMs).toISOString());
      form.append('source', event.source);
      // Keep the lane occupied through server transcription and its one possible retry.
      const init = { ...NO_REDIRECT, body: form, signal: deadline(signal, UPLOAD_MS) };
      for (let attempt = 0; ; attempt += 1) {
        init.signal.throwIfAborted();
        possibleLines += 1;
        const response = await http.send(path(callId, 'speech'), init);
        if (signal.aborted) return;
        if (accessLost(response.status)) {
          fail();
          return;
        }
        if (response.ok) {
          const line = (await json(response))?.line;
          if (line === null) possibleLines -= 1;
          if (line === null || line?.kind === 'speech') return;
        } else if (
          response.status === 429 &&
          (await json(response))?.code === 'too-many-requests'
        ) {
          // The core refuses this before admission. A timeout/5xx could already have written a line.
          possibleLines -= 1;
          const wait = readRetryAfterMs(response.headers.get('Retry-After')) ?? 1_000;
          if (attempt === 0 && wait <= MAX_RETRY_MS && (await sleep(wait, init.signal))) {
            while (control && !init.signal.aborted) await control;
            continue;
          }
        }
        break;
      }
    } catch (error) {
      if (!signal.aborted && error instanceof MindroomServerError && accessLost(error.status)) {
        fail();
        return;
      }
    }
    if (!signal.aborted) notify(onGap);
  };

  const pump = () => {
    if (!result || control || paused || work.signal.aborted) return;
    for (const lane of Object.values(lanes)) {
      if (lane.pending) continue;
      const next = lane.queue.shift();
      if (!next) continue;
      const signal = AbortSignal.any([work.signal, audio.signal]);
      lane.pending = upload(result.callId, next, signal).finally(() => {
        lane.pending = undefined;
        pump();
      });
    }
  };
  // Mutations stay ordered; both lanes wait for admission, pause/resume and heartbeat answers.
  const step = (run: () => Promise<unknown>) => {
    const pending = (control ?? Promise.resolve())
      .then(async () => {
        if (!work.signal.aborted) await run();
      })
      .catch(() => fail())
      .finally(() => {
        if (control === pending) {
          control = undefined;
          pump();
        }
      });
    control = pending;
  };
  const admit = async (body: object) => {
    const budget = new AbortController();
    const timeout = setTimeout(() => budget.abort(), CONTROL_MS);
    const signal = AbortSignal.any([work.signal, budget.signal]);
    const retry = AbortSignal.any([signal, stopStartRetry.signal]);
    try {
      for (;;) {
        try {
          await command(joinPath, body, undefined, signal);
          return;
        } catch (error) {
          // Core emits this refusal before admission when it cannot yet read the room.
          if (!beforeAdmissionUnavailable(error)) throw error;
          if ((await sleep(START_RETRY_MS, retry)) && !retry.aborted) continue;
          if (!stopStartRetry.signal.aborted) throw error;
          dispose(); // Normal stop during backoff: nothing was admitted, so there is no call to leave.
          return;
        }
      }
    } finally {
      clearTimeout(timeout);
    }
  };
  const heartbeat = () => {
    if (checkingIn || work.signal.aborted) return;
    checkingIn = true;
    step(async () => {
      const previous = result;
      try {
        if (previous)
          await command(joinPath, { source: 'external', callId: previous.callId }, previous);
        else
          await admit({ source: 'external', appName, ...(personalOnly && { personalOnly: true }) });
        const id = result?.callId;
        if (!previous && id && !work.signal.aborted && onReady) notify(() => onReady(id));
      } catch (error) {
        fail(previous ? 'callFailed' : admissionIssue(error));
      } finally {
        checkingIn = false;
      }
    });
  };
  const pause = (next: boolean) => {
    if (ending || work.signal.aborted || next === paused) return;
    paused = next;
    const dropped =
      next && Object.values(lanes).some(({ queue, pending }) => queue.length > 0 || !!pending);
    if (next) {
      discard();
      audio = new AbortController();
    }
    step(async () => {
      if (!result) return;
      const call = await command(path(result.callId, 'pause'), { paused: next }, result);
      if (Boolean(call.pausedBy) !== next)
        throw new Error('External call pause did not take effect.');
      // Retain only samples at or after the server resume acknowledgment.
      if (!next) resumeAfter = Date.now();
    });
    if (dropped) notify(onGap);
  };
  const drain = async () => {
    while (!work.signal.aborted) {
      const pending = [control, lanes.self.pending, lanes.remote.pending].filter(Boolean);
      if (!pending.length) return true;
      await Promise.all(pending);
    }
    return false;
  };
  const finish = async (): Promise<FinishResult> => {
    // A silent Stop can skip admission backoff; queued speech keeps the remaining admission budget.
    if (!lanes.self.queue.length && !lanes.remote.queue.length) stopStartRetry.abort();
    const timeout = new AbortController();
    // Keep renewing the admitted call while its already captured audio has one upload budget to drain.
    const drained = await Promise.race([
      drain(),
      sleep(UPLOAD_MS, AbortSignal.any([work.signal, timeout.signal])).then(() => false),
    ]);
    clearInterval(timer);
    timeout.abort();
    if (work.signal.aborted) return null;
    if (!result) {
      fail();
      return null;
    }
    const dropped =
      !drained && Object.values(lanes).some(({ queue, pending }) => queue.length > 0 || !!pending);
    work.abort();
    discard();
    if (dropped) notify(onGap);
    // Queued controls now skip. Only the active command can share the remaining leave budget.
    const signal = deadline(leaving.signal);
    try {
      if (control) await untilAborted(control, signal);
      signal.throwIfAborted();
      await http.request(path(result.callId, 'leave'), {
        ...NO_REDIRECT,
        signal,
      });
      signal.throwIfAborted();
      return possibleLines ? result : 'empty';
    } catch {
      fail();
      return null;
    }
  };

  heartbeat();
  const timer = setInterval(heartbeat, HEARTBEAT_MS);
  if (session.paused) pause(true);
  return {
    push(event) {
      if (
        ending ||
        paused ||
        work.signal.aborted ||
        event.sessionId !== sessionId ||
        event.startedAtMs < startedAtMs
      )
        return;
      const { queue } = lanes[event.source];
      queue.push(event);
      if (queue.length > AUDIO_QUEUE_LIMIT) {
        queue.shift();
        notify(onGap);
      }
      pump();
    },
    pause,
    finish: () => (ending ??= finish()),
    dispose,
  };
}
