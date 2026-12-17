import { abortDeadline } from '../../lib/combineAbortSignals';
import type { ActiveMeetingSession, MeetingCaptureEvent } from '../../lib/meetingCaptureTypes';
import { isMindroomAbort, MindroomServerError, untilAborted } from '../../lib/mindroomRequestError';
import type { ExternalJoinAnswer } from './api';
import { sleep } from './liveCallPoll';
import { codeOf, createSpeechUploader, retryFloor } from './meetingSpeech';
import type { MeetingSpool } from './meetingSpool';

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
  pause(paused: boolean, discardedSpeech?: boolean): void;
  finish(stoppedAt?: number): Promise<FinishResult>;
  dispose(): void;
};

const API = '/api/call-transcripts/v1';
const HEARTBEAT_MS = 20_000;
const PRESENCE_MS = 60_000;
const CONTROL_MS = 15_000;
const UPLOAD_MS = 30_000;
const NO_REDIRECT = { method: 'POST', redirect: 'error' } as const;
const post = (body: object, signal: AbortSignal) => ({
  ...NO_REDIRECT,
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(body),
  signal,
});
const attemptIn = (when: number) => Math.max(0, Math.min(2_147_483_647, when - Date.now()));
const offline = () => globalThis.navigator?.onLine === false;
const renewBackoff = [2_000, 4_000, 8_000, 15_000, 30_000] as const;
const transientRenewal = (status: number) => status === 0 || status === 429 || status >= 500;

type Lane = {
  busy: boolean;
  failures: number;
  clipped: boolean;
  at: number;
  floor: number;
  timer?: ReturnType<typeof setTimeout>;
};
const newLane = (): Lane => ({ busy: false, failures: 0, clipped: false, at: 0, floor: 0 });
const sources = ['self', 'remote'] as const;

/** One recorder on the controller's already verified destination and transport. */
export function startExternalCall({
  http,
  session,
  personalOnly,
  spool,
  authorize,
  resumeAfter: initialCutoff,
  onFailure,
  onGap,
  onReady,
}: {
  http: ExternalCallHttp;
  session: ActiveMeetingSession;
  personalOnly: boolean;
  spool: MeetingSpool;
  authorize: () => boolean;
  resumeAfter?: number;
  onFailure: (issue: Failure) => void;
  onGap: () => void;
  onReady?: (id: string) => void;
}): ExternalCall {
  const { destinationId, appName, startedAtMs } = session;
  const joinPath = `${API}/rooms/${encodeURIComponent(destinationId)}/call`;
  const path = (id: string, action: string) => `${API}/calls/${encodeURIComponent(id)}/${action}`;
  const lanes = { self: newLane(), remote: newLane() };
  const lifetime = new AbortController();
  const work = new AbortController();
  const stopStartRetry = new AbortController();
  const speech = createSpeechUploader();
  let audio = new AbortController();
  let result: ExternalCallReceipt | undefined;
  let control: Promise<void> | undefined;
  let ending: Promise<FinishResult> | undefined;
  let stopAt: number | undefined;
  let idleDue = 0;
  let activeVad = 0;
  let vadSince: number | undefined;
  let watchdog: ReturnType<typeof setTimeout> | undefined;
  let wakeDrain: (() => void) | undefined;
  let possibleLines = 0;
  let paused = false;
  let resumeAfter = initialCutoff;
  let disconnected = offline();
  let gate = false;
  let proofAt = 0;
  let renewing = false;
  let renewFailures = 0;
  let renewAt = 0;
  let renewFloor = 0;
  let renewTimer: ReturnType<typeof setTimeout> | undefined;

  const notify = (callback: () => void) => {
    try {
      callback();
    } catch {
      /* Observers cannot strand posting or cleanup. */
    }
  };
  // Exclude time spent scoring from the idle clock, counting overlapping lanes only once.
  const vadElapsed = () => (vadSince === undefined ? 0 : Math.max(0, Date.now() - vadSince));
  const trackVad = () => {
    activeVad++;
    vadSince ??= Date.now();
    return () => {
      if (--activeVad !== 0) return;
      idleDue += vadElapsed();
      vadSince = undefined;
    };
  };
  const resetIdle = (at: number) => {
    idleDue = at + UPLOAD_MS;
    if (vadSince !== undefined) vadSince = Math.max(at, vadSince);
  };
  const hardDue = () => (stopAt === undefined ? Infinity : stopAt + 120_000);
  const drainDue = () =>
    stopAt === undefined ? Infinity : Math.min(hardDue(), idleDue + vadElapsed());
  const resetLane = (lane: Lane) => {
    clearTimeout(lane.timer);
    lane.at = lane.floor = lane.failures = 0;
    lane.clipped = false;
  };
  const stopWork = () => {
    if (work.signal.aborted) return;
    const dropped = spool.hasPending();
    work.abort();
    audio.abort();
    spool.close();
    clearTimeout(watchdog);
    clearTimeout(renewTimer);
    Object.values(lanes).forEach(resetLane);
    globalThis.removeEventListener?.('online', wake);
    globalThis.removeEventListener?.('offline', lostConnection);
    globalThis.document?.removeEventListener('visibilitychange', visible);
    wakeDrain?.();
    if (dropped) notify(onGap);
  };
  const dispose = () => {
    lifetime.abort();
    stopWork();
  };
  const fail = (issue: Failure = 'callFailed') => {
    if (lifetime.signal.aborted) return;
    dispose();
    notify(() => onFailure(issue));
  };
  const allowed = () => {
    if (!authorize()) {
      fail();
      return false;
    }
    return !lifetime.signal.aborted;
  };
  const working = () => {
    if (work.signal.aborted || !allowed()) return false;
    if (Date.now() >= drainDue()) {
      stopWork();
      return false;
    }
    return true;
  };
  const armDrain = () => {
    clearTimeout(watchdog);
    if (stopAt !== undefined && working()) watchdog = setTimeout(armDrain, attemptIn(drainDue()));
  };

  const validate = (answer: ExternalJoinAnswer, previous?: ExternalCallReceipt) => {
    const call = answer?.call;
    if (
      typeof call?.id !== 'string' ||
      !/^\S+$/.test(call.id) ||
      call.id === '.' ||
      call.id === '..' ||
      call.roomId !== destinationId ||
      call.source !== 'external' ||
      call.endedAt !== null ||
      (previous && previous.callId !== call.id)
    )
      throw new Error('External call no longer matches capture.');
    return {
      call,
      receipt: {
        callId: call.id,
        rowEventId:
          typeof call.rowEventId === 'string' ? call.rowEventId : (previous?.rowEventId ?? null),
      },
    };
  };
  const command = async (url: string, body: object, signal: AbortSignal) => {
    signal.throwIfAborted();
    if (!allowed()) throw new Error('Meeting destination revoked.');
    const answer = await untilAborted(
      http.request<ExternalJoinAnswer>(url, post(body, signal)),
      signal
    );
    if (!allowed()) throw new Error('Meeting destination revoked.');
    return answer;
  };
  // Keep commands ordered, but never occupy this chain with a retry wait.
  const step = (run: () => Promise<void>) => {
    const pending = (control ?? Promise.resolve())
      .then(async () => {
        if (working()) await run();
      })
      .catch(() => fail())
      .finally(() => {
        if (control === pending) control = undefined;
        changed();
      });
    control = pending;
  };
  const syncPause = async (next: boolean) => {
    const previous = result!;
    const budget = abortDeadline(CONTROL_MS, lifetime.signal);
    try {
      const { call, receipt } = validate(
        await command(path(previous.callId, 'pause'), { paused: next }, budget.signal),
        previous
      );
      if (next ? typeof call.pausedBy !== 'string' || !call.pausedBy : call.pausedBy !== null)
        throw new Error('External call pause did not take effect.');
      budget.signal.throwIfAborted();
      if (!allowed()) return;
      result = receipt;
      if (!next && working()) resumeAfter = Date.now();
    } finally {
      budget.stop();
    }
  };
  const proof = (answer: ExternalJoinAnswer, started: number) => {
    proofAt = Date.now();
    renewFailures = 0;
    renewAt = started + HEARTBEAT_MS;
    renewFloor = 0;
    gate = !disconnected && !offline();
    speech.advertise(answer?.acceptedAudioTypes);
  };
  const admit = async () => {
    const budget = abortDeadline(CONTROL_MS, work.signal);
    const retry = AbortSignal.any([budget.signal, stopStartRetry.signal]);
    const body = { source: 'external', appName, ...(personalOnly && { personalOnly: true }) };
    try {
      for (;;) {
        try {
          const started = Date.now();
          const answer = await command(joinPath, body, budget.signal);
          if (!working()) return;
          result = validate(answer).receipt;
          proof(answer, started);
          if (paused) step(() => syncPause(true));
          if (stopAt === undefined && onReady) notify(() => onReady(result!.callId));
          return;
        } catch (error) {
          if (work.signal.aborted) return;
          if (error instanceof MindroomServerError && !error.outcomeUnknown) {
            const code = codeOf(error.body);
            if (error.status === 503 && code === 'unavailable') {
              if (await sleep(1_000, retry)) continue;
              if (stopStartRetry.signal.aborted) {
                dispose();
                return;
              }
            }
            if (error.status === 404) {
              fail('backendOff');
              return;
            }
            if (error.status === 409 && code === 'call-in-progress') {
              fail('roomBusy');
              return;
            }
          }
          fail();
          return;
        }
      }
    } finally {
      budget.stop();
    }
  };

  const renew = async () => {
    const previous = result!;
    const started = Date.now();
    const budget = abortDeadline(CONTROL_MS, lifetime.signal);
    const interrupted = (error: unknown) =>
      budget.expired() || error instanceof TypeError || isMindroomAbort(error);
    let floor = 0;
    try {
      let response: Response | undefined;
      try {
        response = await untilAborted(
          http.send(joinPath, post({ source: 'external', callId: previous.callId }, budget.signal)),
          budget.signal
        );
      } catch (error) {
        if (error instanceof MindroomServerError) {
          if (
            !transientRenewal(error.status) &&
            !(error.status === 409 && codeOf(error.body) === 'epoch_mismatch')
          )
            throw error;
          floor = retryFloor(error.body);
        } else if (!interrupted(error)) throw error;
      }
      if (!allowed()) return;
      if (response?.ok) {
        try {
          const answer = await untilAborted(
            response.json() as Promise<ExternalJoinAnswer>,
            budget.signal
          );
          budget.signal.throwIfAborted();
          if (!allowed()) return;
          // An in-flight renewal can still pin delivery during the leave budget.
          result = validate(answer, previous).receipt;
          if (working()) proof(answer, started);
          return;
        } catch (error) {
          if (!interrupted(error)) throw error;
          floor = retryFloor(undefined, response);
        }
      } else if (response) {
        if (!transientRenewal(response.status)) throw new Error('Meeting renewal refused.');
        floor = retryFloor(undefined, response);
        const body: unknown = await untilAborted(response.json(), budget.signal).catch(
          () => undefined
        );
        floor = Math.max(floor, retryFloor(body));
      }
      if (!working()) return;
      gate = false;
      renewFloor = floor;
      renewAt = Date.now() + (renewBackoff[renewFailures++] ?? 30_000);
    } finally {
      budget.stop();
    }
  };
  const renewalWanted = () =>
    !disconnected && !offline() && (stopAt === undefined || spool.hasPending());
  const scheduleRenewal = () => {
    clearTimeout(renewTimer);
    if (!result || renewing || work.signal.aborted || !renewalWanted()) return;
    const due = Math.max(renewAt, renewFloor);
    renewTimer = setTimeout(() => {
      if (!working()) return;
      if (Date.now() < renewFloor) {
        scheduleRenewal();
        return;
      }
      renewing = true;
      step(async () => {
        try {
          if (renewalWanted()) await renew();
        } finally {
          renewing = false;
        }
      });
    }, attemptIn(due));
  };
  const recover = () => {
    if (gate || !renewFailures) renewAt = Date.now();
    gate = false;
    scheduleRenewal();
  };
  const canSend = (signal?: AbortSignal) => {
    if (signal?.aborted || !working() || !result || control || paused) return false;
    if (offline()) {
      lostConnection();
      return false;
    }
    if (!gate || disconnected) return false;
    if (Date.now() - proofAt >= PRESENCE_MS || Date.now() >= renewAt) {
      recover();
      return false;
    }
    return true;
  };

  const runHead = async (source: Stretch['source'], lane: Lane, signal: AbortSignal) => {
    const head = spool.peek(source);
    if (!head) return;
    const current = () => canSend(signal) && spool.peek(source) === head;
    const ack = () => {
      spool.ack(head);
      resetLane(lane);
      resetIdle(Date.now());
      armDrain();
    };
    const event = await spool.read(head);
    if (!event || !current()) return;
    const prepared = await speech.prepare(
      event,
      resumeAfter ?? startedAtMs,
      resumeAfter !== undefined,
      signal,
      { due: drainDue(), hardDue: hardDue(), uploadMs: UPLOAD_MS, trackVad }
    );
    if (!current()) return;
    if (!prepared) {
      spool.quarantine(head);
      resetLane(lane);
      notify(onGap);
      return;
    }
    const clipped = prepared.clipped && !lane.clipped;
    if ('silent' in prepared) {
      ack();
      if (clipped) notify(onGap);
      return;
    }
    if (clipped) {
      lane.clipped = true;
      notify(onGap);
    }
    for (;;) {
      if (!current()) return;
      const budget = abortDeadline(UPLOAD_MS, signal);
      let outcome;
      try {
        outcome = await speech.attempt(prepared, budget.signal, (init) => {
          if (budget.signal.aborted || !current()) return undefined;
          possibleLines += 1;
          return http.send(path(result!.callId, 'speech'), init);
        });
      } finally {
        budget.stop();
      }
      // Once dispatched, offline/control changes do not undo the attempt. Epoch changes do.
      if (signal.aborted || !working() || !outcome) return;
      if (outcome.kind !== 'unknown' && (outcome.kind !== 'ack' || outcome.line === null))
        possibleLines -= 1;
      if (outcome.kind === 'downgrade') continue;
      if (outcome.kind === 'retry') {
        const local = Math.min(10_000, 500 * 2 ** lane.failures++ * (1 + Math.random() * 0.2));
        lane.at = Date.now() + local;
        lane.floor = outcome.floor;
      } else if (outcome.kind === 'ack') {
        ack();
        if (outcome.line === 'gap') notify(onGap);
      } else if (outcome.kind === 'fatal') fail();
      else {
        spool.quarantine(head);
        resetLane(lane);
        if (outcome.kind === 'unknown') recover();
        notify(onGap);
      }
      return;
    }
  };
  const pump = () => {
    if (!canSend()) return;
    for (const source of sources) {
      const lane = lanes[source];
      if (lane.busy || !spool.peek(source)) continue;
      const due = Math.max(lane.at, lane.floor);
      clearTimeout(lane.timer);
      if (due > Date.now()) {
        lane.timer = setTimeout(changed, attemptIn(due));
        continue;
      }
      lane.busy = true;
      const signal = AbortSignal.any([work.signal, audio.signal]);
      void runHead(source, lane, signal)
        .catch(() => {
          if (!signal.aborted) fail();
        })
        .finally(() => {
          lane.busy = false;
          changed();
        });
    }
  };
  function changed() {
    pump();
    scheduleRenewal();
    wakeDrain?.();
  }
  function lostConnection() {
    disconnected = true;
    gate = false;
    clearTimeout(renewTimer);
  }
  function wake() {
    if (!working() || offline()) return;
    disconnected = false;
    const now = Date.now();
    Object.values(lanes).forEach((lane) => {
      lane.at = Math.min(lane.at, now);
    });
    if (!gate || now - proofAt >= HEARTBEAT_MS) {
      gate = false;
      renewAt = now;
    }
    changed();
  }
  function visible() {
    if (globalThis.document.visibilityState === 'visible') wake();
  }

  const pause = (next: boolean, discardedSpeech?: boolean) => {
    if (stopAt !== undefined || !working() || next === paused) return;
    paused = next;
    let dropped = false;
    if (next) {
      audio.abort();
      audio = new AbortController();
      dropped = spool.reset();
      Object.values(lanes).forEach(resetLane);
    }
    if (result) step(() => syncPause(next));
    else if (!next) resumeAfter = Date.now();
    if (dropped || discardedSpeech) notify(onGap);
  };

  const finish = async (): Promise<FinishResult> => {
    while (working() && (spool.hasPending() || control)) {
      await new Promise<void>((resolve) => {
        wakeDrain = resolve;
      });
      wakeDrain = undefined;
    }
    stopWork();
    if (lifetime.signal.aborted) return null;
    if (!result) {
      fail();
      return null;
    }
    const budget = abortDeadline(CONTROL_MS, lifetime.signal);
    try {
      if (control) await untilAborted(control, budget.signal);
      budget.signal.throwIfAborted();
      if (!allowed()) return null;
      await untilAborted(
        http.request(path(result.callId, 'leave'), { ...NO_REDIRECT, signal: budget.signal }),
        budget.signal
      );
      return allowed() ? (possibleLines ? result : 'empty') : null;
    } catch {
      fail();
      return null;
    } finally {
      budget.stop();
    }
  };

  globalThis.addEventListener?.('online', wake);
  globalThis.addEventListener?.('offline', lostConnection);
  globalThis.document?.addEventListener('visibilitychange', visible);
  step(admit);
  if (session.paused) pause(true);
  return {
    push(event) {
      if (stopAt !== undefined || !working() || paused) return;
      spool.append(event);
      changed();
    },
    pause,
    finish(stoppedAt = Date.now()) {
      if (!ending) {
        stopAt = stoppedAt;
        resetIdle(stoppedAt);
        if (!spool.hasPending()) stopStartRetry.abort();
        armDrain();
        ending = Promise.resolve().then(finish);
        changed();
      }
      return ending;
    },
    dispose,
  };
}
