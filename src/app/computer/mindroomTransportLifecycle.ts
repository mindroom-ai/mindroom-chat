import { App as NativeApp } from '@capacitor/app';
import { Capacitor } from '@capacitor/core';
import { Network } from '@capacitor/network';
import type { MatrixClient } from 'matrix-js-sdk';
import { abortDeadline, combineAbortSignals } from '../lib/combineAbortSignals';
import {
  DEFAULT_TIMEOUT_MS,
  isMindroomReadRequest,
  MindroomBodyReadError,
  type MindroomRequestInit,
} from '../lib/mindroomHttp';
import { isRecord } from '../lib/isRecord';
import {
  cancelled,
  isMindroomAbort,
  MindroomServerError,
  noAnswer,
  untilAborted,
} from '../lib/mindroomRequestError';
import { onClientClose } from '../matrix/client/closeClient';
import type { ClientSessions } from './clientSessions';
import { configuredComputerServiceOrigins } from './computerServiceSettings';
import type { MindroomTransport } from './mindroomTransport';

const PROBE_TIMEOUT_MS = 2_000;
const LEGACY_PROBE_TIMEOUT_MS = 4_000;
const RESUME_MIN_HIDDEN_MS = 2_000;
const HEADER_WATCHDOG_MS = 1_500;
const DIRECT_FRESH_MS = 2_000;
const BACKOFF_MS = [30_000, 60_000, 120_000, 300_000];
export const isGatewayError = (status: number) =>
  status === 502 || status === 503 || status === 504;
export const isSignInFailoverStatus = (status: number) => status === 403 || isGatewayError(status);

export const noDirect = () => noAnswer('No direct MindRoom server is available.');
export const timedOutBeforeDispatch = () => noAnswer('MindRoom request timed out before dispatch.');
export const directRequestInit = ({
  carrier: _carrier,
  targetKey: _target,
  timeoutMs: _timeoutMs,
  directTimeoutMs: _directTimeoutMs,
  background: _background,
  idempotent: _idempotent,
  githubProxyReadPath: _githubProxyReadPath,
  skipDirectWhenDown: _skipDirectWhenDown,
  ...init
}: MindroomRequestInit): RequestInit => init;

export const checkDispatch = (stop: AbortSignal, signal?: AbortSignal | null) => {
  if (signal?.aborted) throw cancelled();
  if (stop.aborted) throw noDirect();
};

/** Bound validation without cancelling the origin's shared probe. */
export const validateBeforeDispatch = async <T>(
  stop: AbortSignal,
  caller: AbortSignal | null | undefined,
  budget: number,
  validate: (signal: AbortSignal) => Promise<T>
): Promise<T> => {
  checkDispatch(stop, caller);
  if (budget <= 0) throw timedOutBeforeDispatch();
  const done = new AbortController();
  const lifetime = combineAbortSignals(done.signal, caller, stop);
  const deadline = Number.isFinite(budget) ? abortDeadline(budget, lifetime.signal) : undefined;
  const signal = deadline?.signal ?? lifetime.signal;
  try {
    return await untilAborted(validate(signal), signal);
  } catch (error) {
    checkDispatch(stop, caller);
    throw deadline?.expired() ? timedOutBeforeDispatch() : error;
  } finally {
    done.abort();
    deadline?.stop();
    lifetime.cleanup();
  }
};

export type DirectResponseOptions = { buffered: boolean; canFallback: boolean };

export const directLifetime = (
  init: MindroomRequestInit,
  stop: AbortSignal,
  watchdog: AbortSignal,
  { buffered, canFallback }: DirectResponseOptions
) => {
  const { signal: caller, directTimeoutMs, timeoutMs, githubProxyReadPath } = init;
  const read = isMindroomReadRequest(init);
  const requestedTimeout =
    directTimeoutMs ?? timeoutMs ?? (githubProxyReadPath ? DEFAULT_TIMEOUT_MS : undefined);
  const timeout = Math.min(
    requestedTimeout ?? Infinity,
    !read && Number.isFinite(timeoutMs) ? timeoutMs! : Infinity
  );
  const timedAttempt = buffered && Number.isFinite(timeout);
  const timedBody = buffered && canFallback && read && requestedTimeout === undefined;
  const deadline = timedAttempt || timedBody ? new AbortController() : undefined;
  // For a raw response, keep caller aborts after detaching our own lifetimes.
  const rawCaller = !buffered && typeof AbortSignal.any === 'function' ? caller : undefined;
  const lifetime = combineAbortSignals(
    rawCaller ? undefined : caller,
    stop,
    watchdog,
    deadline?.signal
  );
  const expireAfter = (ms: number) => setTimeout(() => deadline?.abort(), ms);
  let timer = timedAttempt ? expireAfter(timeout) : undefined;
  return {
    signal: rawCaller ? AbortSignal.any([rawCaller, lifetime.signal]) : lifetime.signal,
    startBody() {
      // A default body budget must not preempt the header watchdog on a slow, healthy origin.
      if (timedBody) timer = expireAfter(DEFAULT_TIMEOUT_MS);
    },
    expired: () => deadline?.signal.aborted ?? false,
    release(handedOff: boolean) {
      clearTimeout(timer);
      if (handedOff) {
        lifetime.detach(stop);
        lifetime.detach(watchdog);
      } else lifetime.cleanup();
    },
  };
};

export const directFailover = (
  error: unknown,
  response: Response | undefined,
  {
    signInFailed,
    expired,
    watchdogAborted,
  }: {
    signInFailed: boolean;
    expired: boolean;
    watchdogAborted: boolean;
  }
) => {
  const refusal = !response && error instanceof MindroomServerError && error.status !== 0;
  const signInFailover = refusal && signInFailed && isSignInFailoverStatus(error.status);
  const failure =
    (watchdogAborted || expired) && !refusal
      ? noAnswer('MindRoom direct HTTP request timed out.')
      : error;
  if (!(failure instanceof MindroomServerError) || isMindroomAbort(failure)) throw failure;
  const lostResponse =
    failure.status === 0 && (!response || expired || failure instanceof MindroomBodyReadError);
  if (!signInFailover && !lostResponse) throw failure;
  // An individual deadline is not liveness evidence and must not abort a shared sign-in.
  const evidence = !response && !watchdogAborted && (!expired || signInFailover);
  const reason = signInFailover ? 'signin' : 'unreachable';
  return { failure, demote: evidence ? reason : undefined } as const;
};

type DirectCarrierState =
  | { kind: 'unknown' }
  | { kind: 'direct'; lastOkAt: number; unverified: boolean }
  | {
      kind: 'matrix';
      step: number;
      nextProbeAt: number;
      reason: 'unreachable' | 'signin';
      unverified: boolean;
    };

// A definitive sign-in refusal is not a carrier outage.
type DirectProbeResult = boolean | MindroomServerError;

const checkProbe = async (
  direct: ClientSessions,
  legacy: boolean,
  stop: AbortSignal
): Promise<boolean | 'unsupported'> => {
  const deadline = abortDeadline(legacy ? LEGACY_PROBE_TIMEOUT_MS : PROBE_TIMEOUT_MS, stop);
  const init = { method: 'GET', redirect: 'error', signal: deadline.signal } as const;
  let response: Response | undefined;
  try {
    response = legacy
      ? await direct.send('/api/plugins', init)
      : await direct.probe('/api/client-sessions/health', init);
    const contentType = response.headers.get('content-type')?.split(';', 1)[0];
    if (contentType?.trim().toLowerCase() !== 'application/json' || deadline.signal.aborted)
      return false;
    if (!legacy && response.status === 404) return 'unsupported';
    if (response.status !== 200) return false;
    const json: unknown = await untilAborted(response.json(), deadline.signal);
    return (
      isRecord(json) &&
      (legacy ? Array.isArray(json.plugins) : json.status === 'ok' && json.service === 'mindroom')
    );
  } finally {
    // Abort reaches a real fetch even while JSON parsing holds the body's reader.
    if (response?.body && !response.body.locked && !response.bodyUsed)
      void response.body.cancel().catch(() => undefined);
    deadline.stop();
  }
};

export class DirectOriginHealth {
  state: DirectCarrierState = { kind: 'unknown' };

  linkGeneration = 0;

  private direct?: ClientSessions;

  private healthUnsupported = false;

  private readonly headerlessReplays = new Map<() => boolean, () => void>();

  private inFlightProbe?: {
    generation: number;
    stop: AbortController;
    allowLegacy: boolean;
    promise: Promise<DirectProbeResult>;
  };

  get probing() {
    return this.inFlightProbe !== undefined;
  }

  remember(direct: ClientSessions) {
    this.direct = direct;
  }

  private invalidateLink() {
    this.linkGeneration += 1;
    this.inFlightProbe?.stop.abort();
    this.inFlightProbe = undefined;
  }

  reset() {
    this.invalidateLink();
    this.state = { kind: 'unknown' };
  }

  linkChanged(configured: boolean) {
    this.invalidateLink();
    this.direct?.abortPendingSignIn();
    if (this.state.kind === 'unknown') return;
    this.state = { ...this.state, unverified: true };
    // Cached routes don't prove current use. Only a live request can authorize a legacy probe.
    const requested = [...this.headerlessReplays.keys()].some((pending) => pending());
    if (this.direct && (configured || requested)) void this.probe(this.direct, requested);
  }

  recordDirectOk(generation: number) {
    if (generation !== this.linkGeneration) return;
    this.state = { kind: 'direct', lastOkAt: Date.now(), unverified: false };
  }

  demoteToMatrix(generation: number, reason: 'unreachable' | 'signin') {
    if (generation !== this.linkGeneration) return;
    // Change carrier without cancelling sign-in for callers that still need Direct.
    const { state } = this;
    // Concurrent failures are one wave. A sign-in refusal can extend a network cooldown.
    if (
      state.kind === 'matrix' &&
      Date.now() < state.nextProbeAt &&
      (reason === 'unreachable' || state.reason === reason)
    ) {
      this.state = { ...state, unverified: false };
    } else {
      this.backOffMatrix(reason);
    }
    for (const [pending, abort] of this.headerlessReplays) {
      if (pending()) abort();
    }
  }

  private backOffMatrix(reason: 'unreachable' | 'signin') {
    const { state } = this;
    const max = BACKOFF_MS.length - 1;
    const step =
      reason === 'signin' ? max : state.kind === 'matrix' ? Math.min(state.step + 1, max) : 0;
    this.state = {
      kind: 'matrix',
      step,
      nextProbeAt: Date.now() + BACKOFF_MS[step]!,
      reason,
      unverified: false,
    };
  }

  async waitForProbe(direct: ClientSessions, signal: AbortSignal): Promise<boolean> {
    while (!signal.aborted) {
      const generation = this.linkGeneration;
      const result = await untilAborted(this.probe(direct), signal);
      if (this.linkGeneration !== generation) continue;
      if (result instanceof MindroomServerError) throw result;
      return result;
    }
    throw cancelled();
  }

  watchHeaders(
    direct: ClientSessions,
    headerless: () => boolean,
    abortForFallback?: () => void
  ): () => void {
    let stopped = false;
    const pending = () => !stopped && headerless();
    if (abortForFallback) this.headerlessReplays.set(pending, abortForFallback);
    const check = () => {
      if (!pending()) return;
      const { state, linkGeneration } = this;
      if (state.kind === 'matrix') {
        abortForFallback?.();
        return;
      }
      const freshFor =
        state.kind === 'direct' && !state.unverified
          ? state.lastOkAt + DIRECT_FRESH_MS - Date.now()
          : 0;
      if (freshFor > 0) {
        timer = setTimeout(check, freshFor);
        return;
      }
      void this.probe(direct).then(() => {
        // A stale probe says nothing about the new link. Check its recovery instead.
        if (linkGeneration !== this.linkGeneration) check();
      });
    };
    let timer = setTimeout(check, HEADER_WATCHDOG_MS);
    return () => {
      stopped = true;
      clearTimeout(timer);
      this.headerlessReplays.delete(pending);
    };
  }

  probe(direct: ClientSessions, allowLegacy = true): Promise<DirectProbeResult> {
    if (this.inFlightProbe) {
      // A live request can join passive recovery while the health endpoint is being checked.
      this.inFlightProbe.allowLegacy ||= allowLegacy;
      return this.inFlightProbe.promise;
    }
    if (this.healthUnsupported && !allowLegacy) return Promise.resolve(false);
    const generation = this.linkGeneration;
    const stop = new AbortController();
    const promise = (async () => {
      let reason: 'unreachable' | 'signin' = 'unreachable';
      try {
        let result = this.healthUnsupported
          ? 'unsupported'
          : await checkProbe(direct, false, stop.signal);
        if (stop.signal.aborted) return false;
        if (result === 'unsupported') {
          this.healthUnsupported = true;
          if (!allowLegacy && !this.inFlightProbe?.allowLegacy) return false;
          result = await checkProbe(direct, true, stop.signal);
        }
        if (stop.signal.aborted) return false;
        if (result === true) {
          this.recordDirectOk(generation);
          return true;
        }
      } catch (error) {
        if (stop.signal.aborted) return false;
        // ClientSessions.send throws nonzero statuses only for sign-in, not for /api/plugins.
        if (this.healthUnsupported && error instanceof MindroomServerError && error.status !== 0) {
          if (!isSignInFailoverStatus(error.status)) {
            // Keep Matrix recovery paced without treating the refusal as a new carrier outage.
            if (this.state.kind === 'matrix') this.backOffMatrix(this.state.reason);
            return error;
          }
          reason = 'signin';
        }
      } finally {
        if (this.inFlightProbe?.generation === generation) this.inFlightProbe = undefined;
      }
      this.demoteToMatrix(generation, reason);
      return false;
    })();
    this.inFlightProbe = { generation, stop, allowLegacy, promise };
    return promise;
  }
}

type ClientTransports = {
  routes: Map<string, MindroomTransport>;
  origins: Map<string, DirectOriginHealth>;
  stopWatching: () => void;
};
export const mindroomTransports = new WeakMap<MatrixClient, ClientTransports>();

export const clientMindroomTransports = (mx: MatrixClient) => {
  const existing = mindroomTransports.get(mx);
  if (existing) return existing;
  const routes = new Map<string, MindroomTransport>();
  const origins = new Map<string, DirectOriginHealth>();
  let stopped = false;
  const changed = () => {
    if (stopped) return;
    const configured = configuredComputerServiceOrigins(mx.getUserId() ?? '');
    origins.forEach((health, origin) => health.linkChanged(configured.includes(origin)));
  };
  const native = Capacitor.isNativePlatform();
  let hiddenAt: number | undefined;
  const active = (isActive: boolean) => {
    if (!isActive) {
      hiddenAt ??= Date.now();
    } else {
      const since = hiddenAt;
      hiddenAt = undefined;
      if (since !== undefined && Date.now() - since >= RESUME_MIN_HIDDEN_MS) changed();
    }
  };
  const window = native ? undefined : globalThis.window;
  const document = window?.document;
  const visibility = () => active(document?.visibilityState === 'visible');
  // Start recovery before query refetch listeners, even if they registered first.
  window?.addEventListener('online', changed, true);
  document?.addEventListener('visibilitychange', visibility, true);
  if (document) visibility();
  const handles = native
    ? [
        Network.addListener('networkStatusChange', ({ connected }) => {
          if (connected) changed();
        }),
        NativeApp.addListener('appStateChange', ({ isActive }) => active(isActive)),
      ]
    : [];
  handles.forEach((handle) => void handle.catch(() => undefined));
  const unregister = onClientClose(mx, () => disposeMindroomTransports(mx));
  const state = {
    routes,
    origins,
    stopWatching: () => {
      stopped = true;
      window?.removeEventListener('online', changed, true);
      document?.removeEventListener('visibilitychange', visibility, true);
      handles.forEach(
        (handle) => void handle.then((listener) => listener.remove()).catch(() => undefined)
      );
      unregister();
    },
  };
  mindroomTransports.set(mx, state);
  return state;
};

export const disposeMindroomTransports = (mx: MatrixClient) => {
  const state = mindroomTransports.get(mx);
  mindroomTransports.delete(mx);
  state?.stopWatching();
  state?.origins.forEach((health) => health.reset());
  state?.routes.forEach((transport) => transport.dispose());
};

export const flushMindroomBeforeRevoke = async (mx: MatrixClient, timeoutMs = 2000) => {
  await Promise.all(
    [...(mindroomTransports.get(mx)?.routes.values() ?? [])].map((t) =>
      t.flushBeforeRevoke(timeoutMs)
    )
  );
};
