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
import { markClientDeactivated, onClientClose } from '../matrix/client/closeClient';
import type { ClientSessions } from './clientSessions';
import { configuredComputerServiceOrigins } from './computerServiceSettings';
import type { MindroomTransport } from './mindroomTransport';

const PROBE_TIMEOUT_MS = 2_000;
const CLIENT_SESSION_HEALTH_PATH = '/api/client-sessions/health';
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
  probeTimeoutMs: _probeTimeoutMs,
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
  // Origin health does not guarantee that an individual endpoint will send headers or a body.
  const defaultTimeout =
    (canFallback && read) || githubProxyReadPath ? DEFAULT_TIMEOUT_MS : Infinity;
  const timeout = Math.min(
    directTimeoutMs ?? timeoutMs ?? defaultTimeout,
    !read && Number.isFinite(timeoutMs) ? timeoutMs! : Infinity
  );
  // For a raw response, keep caller aborts after detaching our own lifetimes.
  const rawCaller = !buffered && typeof AbortSignal.any === 'function' ? caller : undefined;
  const lifetime = combineAbortSignals(rawCaller ? undefined : caller, stop, watchdog);
  const deadline =
    buffered && Number.isFinite(timeout) ? abortDeadline(timeout, lifetime.signal) : undefined;
  return {
    signal: rawCaller
      ? AbortSignal.any([rawCaller, lifetime.signal])
      : (deadline?.signal ?? lifetime.signal),
    expired: () => deadline?.expired() ?? false,
    release(handedOff: boolean) {
      deadline?.stop();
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

/** No request body or client-session token is sent by the reachability check. */
export const checkProbe = async (
  direct: ClientSessions,
  stop: AbortSignal,
  redirect: 'manual' | 'error' = 'manual'
): Promise<'healthy' | 'refused' | 'reachable' | 'unreachable'> => {
  const deadline = abortDeadline(PROBE_TIMEOUT_MS, stop);
  let response: Response | undefined;
  try {
    response = await direct.probe(CLIENT_SESSION_HEALTH_PATH, {
      method: 'GET',
      redirect,
      signal: deadline.signal,
    });
    const { status, type } = response;
    if (
      type === 'opaqueredirect' ||
      (status >= 300 && status < 400) ||
      [401, 403, 511].includes(status)
    )
      return 'refused';
    if (status >= 500 || deadline.signal.aborted) return 'unreachable';
    const contentType = response.headers.get('content-type')?.split(';', 1)[0];
    if (status === 200 && contentType?.trim().toLowerCase() === 'application/json') {
      const json: unknown = await untilAborted(response.json(), deadline.signal).catch(
        () => undefined
      );
      if (deadline.signal.aborted) return 'unreachable';
      if (isRecord(json) && json.status === 'ok' && json.service === 'mindroom') return 'healthy';
    }
    // Older deployments may not have the health route.
    return 'reachable';
  } catch {
    return 'unreachable';
  } finally {
    // An unread health body cannot keep the probe open.
    if (response?.body && !response.body.locked && !response.bodyUsed)
      void response.body.cancel().catch(() => undefined);
    deadline.stop();
  }
};

export class DirectOriginHealth {
  state: DirectCarrierState = { kind: 'unknown' };

  linkGeneration = 0;

  private direct?: ClientSessions;

  private readonly headerlessReplays = new Map<() => boolean, () => void>();

  private inFlightProbe?: {
    generation: number;
    stop: AbortController;
    promise: Promise<boolean>;
  };

  constructor(private readonly recovered?: () => void) {}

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
    // A cached route alone doesn't justify probing an unconfigured origin.
    const requested = [...this.headerlessReplays.keys()].some((pending) => pending());
    if (this.direct && (configured || requested)) void this.probe(this.direct);
  }

  recordDirectOk(generation: number) {
    if (generation !== this.linkGeneration) return;
    const recovering = this.state.kind !== 'direct' || this.state.unverified;
    this.state = { kind: 'direct', lastOkAt: Date.now(), unverified: false };
    if (recovering) this.recovered?.();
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

  probe(direct: ClientSessions): Promise<boolean> {
    if (this.inFlightProbe) return this.inFlightProbe.promise;
    const generation = this.linkGeneration;
    const stop = new AbortController();
    const promise = (async () => {
      try {
        // Shared health does not need to distinguish a redirect from unreachability.
        const ok = (await checkProbe(direct, stop.signal, 'error')) === 'healthy';
        if (stop.signal.aborted) return false;
        if (ok) this.recordDirectOk(generation);
        else this.demoteToMatrix(generation, 'unreachable');
        return ok;
      } finally {
        if (this.inFlightProbe?.generation === generation) this.inFlightProbe = undefined;
      }
    })();
    this.inFlightProbe = { generation, stop, promise };
    return promise;
  }
}

type RecoveryListener = (origin?: string) => void;
type ClientTransports = {
  routes: Map<string, MindroomTransport>;
  origins: Map<string, DirectOriginHealth>;
  recovered: (origin?: string) => void;
  addRecoveryListener: (refresh: RecoveryListener, dispose: () => void) => () => void;
  stopWatching: () => void;
};
export const mindroomTransports = new WeakMap<MatrixClient, ClientTransports>();

export const clientMindroomTransports = (mx: MatrixClient) => {
  const existing = mindroomTransports.get(mx);
  if (existing) return existing;
  const routes = new Map<string, MindroomTransport>();
  const origins = new Map<string, DirectOriginHealth>();
  const recoveryListeners = new Map<RecoveryListener, () => void>();
  const recovered = (origin?: string) => {
    recoveryListeners.forEach((_stop, refresh) => {
      try {
        refresh(origin);
      } catch {
        // Background warming must not turn an already successful request into a failure.
      }
    });
  };
  let stopped = false;
  const changed = () => {
    if (stopped) return;
    const configured = configuredComputerServiceOrigins(mx.getUserId() ?? '');
    origins.forEach((health, origin) => health.linkChanged(configured.includes(origin)));
    recovered();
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
    recovered,
    addRecoveryListener: (refresh: RecoveryListener, dispose: () => void) => {
      recoveryListeners.set(refresh, dispose);
      return () => recoveryListeners.delete(refresh);
    },
    stopWatching: () => {
      stopped = true;
      recoveryListeners.forEach((stop) => stop());
      recoveryListeners.clear();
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

export const onDirectOriginRecovery = (
  mx: MatrixClient,
  refresh: RecoveryListener,
  dispose: () => void
) => clientMindroomTransports(mx).addRecoveryListener(refresh, dispose);

export const notifyDirectOriginRecovered = (mx: MatrixClient, origin: string) =>
  mindroomTransports.get(mx)?.recovered(origin);

export const disposeMindroomTransports = (mx: MatrixClient) => {
  const state = mindroomTransports.get(mx);
  mindroomTransports.delete(mx);
  state?.stopWatching();
  state?.origins.forEach((health) => health.reset());
  state?.routes.forEach((transport) => transport.dispose());
};

/** Ends account-facing access before draining the app's final requests on still-open transports. */
export const flushMindroomBeforeRevoke = async (mx: MatrixClient, timeoutMs = 2000) => {
  markClientDeactivated(mx);
  await Promise.all(
    [...(mindroomTransports.get(mx)?.routes.values() ?? [])].map((t) =>
      t.flushBeforeRevoke(timeoutMs)
    )
  );
};
