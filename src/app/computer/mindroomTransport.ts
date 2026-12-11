import { Capacitor } from '@capacitor/core';
import {
  cancelled,
  isMindroomAbort,
  MatrixHttpDiscoveryError,
  MindroomServerError,
  noAnswer,
  untilAborted,
} from '../lib/mindroomRequestError';
import { abortDeadline, combineAbortSignals } from '../lib/combineAbortSignals';
import type { MatrixClient } from 'matrix-js-sdk';
import { lazyMatrixHttpCarrier } from '../matrix/lazyMatrixHttpCarrier';
import { isMatrixHttpRoute } from '../matrix/isMatrixHttpRoute';
import { isClientClosed } from '../matrix/client/closeClient';
import { isLoopbackOrigin } from './agentServer';
import { resolveComputerApiUrl } from './api';
import { clientSessions, type ClientSessions } from './clientSessions';
import {
  DEFAULT_TIMEOUT_MS,
  isMindroomReadRequest,
  isMindroomReplayable,
  matrixPeerKey,
  pinnedMatrixTarget,
  MindroomBodyReadError,
  readMindroomBody,
  validateMindroomPath,
  responseTargetKeys,
  type MatrixHttpTargetSpec,
  type MindroomCarrier,
  type MindroomRequestInit,
} from '../lib/mindroomHttp';

import {
  clientMindroomTransports,
  DirectOriginHealth,
  isGatewayError,
  isSignInFailoverStatus,
} from './mindroomTransportLifecycle';

const COLD_MATRIX_WARM_DELAY_MS = 400;
const HEADER_WATCHDOG_MS = 1_500;
const DIRECT_FRESH_MS = 2_000;
const ESCAPE_PROBE_MS = 5_000;

type TransportTarget = { directOrigin?: string; matrix?: MatrixHttpTargetSpec };

export const isDirectOriginEligible = (origin: string | undefined): boolean => {
  if (!origin) return false;
  if (isLoopbackOrigin(origin)) return !Capacitor.isNativePlatform();
  return globalThis.location?.protocol !== 'https:' || !origin.startsWith('http:');
};

const noDirect = () => noAnswer('No direct MindRoom server is available.');
const timedOutBeforeDispatch = () => noAnswer('MindRoom request timed out before dispatch.');
const directRequestInit = ({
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
const pinnedCarrier = ({ carrier, targetKey }: MindroomRequestInit, origin?: string) => {
  if (targetKey === undefined) return carrier;
  if (targetKey === origin) return 'direct';
  if (pinnedMatrixTarget(targetKey)) return 'matrix';
  throw noDirect();
};

// After handing a raw response to its caller, keep caller aborts but detach our own lifetimes.
const directLifetime = (
  caller: AbortSignal | null | undefined,
  stop: AbortSignal,
  watchdog: AbortSignal,
  buffered: boolean
) => {
  if (!buffered && caller && typeof AbortSignal.any === 'function') {
    const lifetime = combineAbortSignals(stop, watchdog);
    return { ...lifetime, signal: AbortSignal.any([caller, lifetime.signal]) };
  }
  return combineAbortSignals(caller, stop, watchdog);
};

export class MindroomTransport {
  private readonly directHealth: DirectOriginHealth;

  private readonly stop = new AbortController();

  private get disposed() {
    return this.stop.signal.aborted;
  }

  private readonly lastRequests = new Set<() => Promise<unknown>>();

  constructor(
    readonly key: string,
    readonly directOrigin: string | undefined,
    private readonly direct?: ClientSessions,
    private readonly matrix?: MindroomCarrier,
    private readonly sharedHealth?: DirectOriginHealth
  ) {
    this.directHealth = sharedHealth ?? new DirectOriginHealth();
    if (direct) this.directHealth.remember(direct);
  }

  get hasDirect() {
    return this.direct !== undefined;
  }

  get hasMatrix() {
    return this.matrix !== undefined;
  }

  /** A peer authenticated by Matrix HTTP discovery, not just a routable room. */
  get hasMatrixPeer() {
    return this.matrix?.hasPeer === true;
  }

  /** Shared by direct and hybrid routes for the same Matrix client and origin. */
  get directSessionIdentity(): object | undefined {
    return this.direct;
  }

  updateMatrixTarget(target: MatrixHttpTargetSpec) {
    this.matrix?.update?.(target);
  }

  send(path: string, init: MindroomRequestInit = {}): Promise<Response> {
    // Like fetch, a raw Response still belongs to its caller after the headers arrive. Do not
    // replace its signal with a timed one that would be detached while the caller streams it.
    return this.sendUsing(path, init, (response) => response, false);
  }

  withResponse<T>(
    path: string,
    init: MindroomRequestInit,
    consume: (response: Response) => Promise<T> | T
  ): Promise<T> {
    return this.sendUsing(path, init, consume, true);
  }

  private checkDispatch(signal?: AbortSignal | null) {
    if (signal?.aborted) throw cancelled();
    if (this.disposed) throw noDirect();
  }

  /** A caller can stop waiting without cancelling a probe shared by other routes. */
  private async waitForProbe(
    direct: ClientSessions,
    caller: AbortSignal | null | undefined,
    budget: number
  ) {
    this.checkDispatch(caller);
    if (budget <= 0) throw timedOutBeforeDispatch();
    const lifetime = combineAbortSignals(caller, this.stop.signal);
    const deadline = Number.isFinite(budget) ? abortDeadline(budget, lifetime.signal) : undefined;
    const signal = deadline?.signal ?? lifetime.signal;
    const health = this.directHealth;
    try {
      for (;;) {
        const generation = health.linkGeneration;
        const result = await untilAborted(health.probe(direct), signal);
        this.checkDispatch(signal);
        if (health.linkGeneration !== generation) continue;
        if (result instanceof MindroomServerError) throw result;
        return result;
      }
    } catch (error) {
      this.checkDispatch(caller);
      throw deadline?.expired() ? timedOutBeforeDispatch() : error;
    } finally {
      deadline?.stop();
      lifetime.cleanup();
    }
  }

  private async recoverDuringDiscovery(
    direct: ClientSessions,
    matrix: MindroomCarrier,
    init: MindroomRequestInit,
    budget: number
  ) {
    if (!matrix.discover || matrix.hasPeer || !this.directHealth.probing) return false;
    if (budget <= 0) throw timedOutBeforeDispatch();
    const done = new AbortController();
    const lifetime = combineAbortSignals(done.signal, this.stop.signal, init.signal);
    const deadline = Number.isFinite(budget) ? abortDeadline(budget, lifetime.signal) : undefined;
    const signal = deadline?.signal ?? lifetime.signal;
    try {
      // Race validation only. Neither branch can dispatch the write.
      const discovered = matrix.discover(signal, init.background).then(() => false);
      const recovered = this.waitForProbe(direct, signal, Infinity).catch(() => false);
      return await untilAborted(
        Promise.race([discovered, recovered.then((ok) => ok || discovered)]),
        signal
      );
    } catch (error) {
      this.checkDispatch(init.signal);
      throw deadline?.expired() ? timedOutBeforeDispatch() : error;
    } finally {
      done.abort();
      deadline?.stop();
      lifetime.cleanup();
    }
  }

  private async sendUsing<T>(
    path: string,
    init: MindroomRequestInit,
    consume: (response: Response) => Promise<T> | T,
    buffered: boolean
  ): Promise<T> {
    this.checkDispatch(init.signal);
    const startedAt = Date.now();
    const { direct, matrix, directHealth: health } = this;
    const carrier = pinnedCarrier(init, this.directOrigin);
    const routePath = path.split(/[?#]/, 1)[0] ?? '';
    const directRequired = Boolean(init.integrity) || init.body instanceof ReadableStream;
    const canFallback = Boolean(
      matrix && !carrier && !directRequired && isMatrixHttpRoute(routePath, init.method)
    );
    const read = isMindroomReadRequest(init);
    if (canFallback && isMindroomReplayable(init)) {
      // Fix the bytes before either carrier can await sign-in or discovery.
      const { body } = init;
      const bytes = ArrayBuffer.isView(body)
        ? new Uint8Array(body.buffer, body.byteOffset, body.byteLength)
        : body instanceof ArrayBuffer
          ? new Uint8Array(body)
          : undefined;
      if (bytes) init = { ...init, body: bytes.slice() };
    }
    const writeDeadline =
      !read && Number.isFinite(init.timeoutMs) ? startedAt + init.timeoutMs! : Infinity;
    const remaining = () => writeDeadline - Date.now();
    const dispatchInit = () => {
      const timeoutMs = remaining();
      if (timeoutMs <= 0) throw timedOutBeforeDispatch();
      return Number.isFinite(timeoutMs) ? { ...init, timeoutMs } : init;
    };
    const sendDirect = (fallback?: () => Promise<T>) =>
      this.sendDirect(path, dispatchInit(), consume, buffered, fallback);
    const sendMatrix = async (escape = false): Promise<T> => {
      this.checkDispatch(init.signal);
      if (!matrix || carrier === 'direct' || directRequired) throw noDirect();
      validateMindroomPath(path);
      let response: Response;
      try {
        if (
          escape &&
          !read &&
          direct &&
          (await this.recoverDuringDiscovery(direct, matrix, init, remaining()))
        )
          return sendDirect(() => sendMatrix());
        response = await matrix.send(path, dispatchInit());
      } catch (error) {
        if (!escape || !direct || !(error instanceof MatrixHttpDiscoveryError)) throw error;
        this.checkDispatch(init.signal);
        if (
          !read &&
          !(await this.waitForProbe(direct, init.signal, Math.min(remaining(), ESCAPE_PROBE_MS)))
        )
          throw error;
        return sendDirect();
      }
      return untilAborted(Promise.resolve(consume(response)), init.signal ?? undefined);
    };
    if (!direct || carrier === 'matrix') return sendMatrix();
    const { state } = health;
    if (state.kind === 'matrix') {
      if (!canFallback && !init.skipDirectWhenDown) return sendDirect();
      if (startedAt >= state.nextProbeAt && !init.background) void health.probe(direct);
      if (canFallback) return sendMatrix(true);
      // Reconnect may refetch a direct-only aggregate while its recovery probe is pending.
      if (health.probing && (await this.waitForProbe(direct, init.signal, remaining())))
        return sendDirect();
      throw noDirect();
    }
    if (!canFallback) return sendDirect();
    const fallback = () => sendMatrix();
    if (state.kind === 'direct' && !state.unverified) return sendDirect(fallback);
    const warm =
      state.kind === 'unknown' && matrix?.advertised && !matrix.hasPeer && !init.background;
    const timer = warm
      ? setTimeout(() => {
          if (!matrix.hasPeer) void matrix.discover?.(this.stop.signal).catch(() => undefined);
        }, COLD_MATRIX_WARM_DELAY_MS)
      : undefined;
    try {
      if (await this.waitForProbe(direct, init.signal, remaining())) return sendDirect(fallback);
    } finally {
      clearTimeout(timer);
    }
    return sendMatrix(true);
  }

  private async sendDirect<T>(
    path: string,
    init: MindroomRequestInit,
    consume: (response: Response) => Promise<T> | T,
    buffered: boolean,
    fallback?: () => Promise<T>
  ): Promise<T> {
    this.checkDispatch(init.signal);
    const { direct, directHealth: health } = this;
    if (!direct) throw noDirect();
    const replayable = isMindroomReplayable(init);
    const generation = health.linkGeneration;
    const watchdog = new AbortController();
    const stop = this.stop.signal;
    const lifetime = directLifetime(init.signal, stop, watchdog.signal, buffered);
    const { directTimeoutMs, timeoutMs, githubProxyReadPath } = init;
    const timeout = Math.min(
      directTimeoutMs ?? timeoutMs ?? (githubProxyReadPath ? DEFAULT_TIMEOUT_MS : Infinity),
      !isMindroomReadRequest(init) && Number.isFinite(timeoutMs) ? timeoutMs! : Infinity
    );
    const deadline =
      buffered && Number.isFinite(timeout) ? abortDeadline(timeout, lifetime.signal) : undefined;
    const signal = deadline?.signal ?? lifetime.signal;
    let response: Response | undefined;
    let signInFailed = false;
    let handedOff = false;
    const headerless = () => !response && !signal.aborted && generation === health.linkGeneration;
    const abortForFallback = () => {
      if (replayable && fallback && headerless()) watchdog.abort();
    };
    const watchHeaders = () => {
      if (!headerless()) return;
      const { state } = health;
      if (state.kind === 'matrix') {
        abortForFallback();
        return;
      }
      if (health.inFlightDirect >= 5) return;
      const freshFor = state.kind === 'direct' ? state.lastOkAt + DIRECT_FRESH_MS - Date.now() : 0;
      if (freshFor > 0) {
        timer = setTimeout(watchHeaders, freshFor);
        return;
      }
      void health.probe(direct).then((result) => {
        if (result === false) abortForFallback();
      });
    };
    let timer = setTimeout(watchHeaders, HEADER_WATCHDOG_MS);
    health.inFlightDirect += 1;
    try {
      response = await direct.send(path, { ...directRequestInit(init), signal }, () => {
        signInFailed = true;
      });
      clearTimeout(timer);
      if (signal.aborted) throw cancelled();
      if (!isGatewayError(response.status)) health.recordDirectOk(generation);
      if (this.directOrigin) responseTargetKeys.set(response, this.directOrigin);
      const result = await untilAborted(Promise.resolve(consume(response)), signal);
      if (signal.aborted) throw cancelled();
      handedOff = !buffered && !!response.body;
      return result;
    } catch (error) {
      const expired = deadline?.expired() ?? false;
      const outcomeUnknown = error instanceof MindroomServerError && error.outcomeUnknown;
      if (init.signal?.aborted || this.disposed) {
        if (!replayable && (response || outcomeUnknown)) throw cancelled(true);
        throw init.signal?.aborted ? cancelled() : noDirect();
      }
      if (expired && response && !response.ok)
        throw new MindroomServerError(
          `MindRoom answered ${response.status} to ${path}.`,
          response.status
        );
      const refusal = !response && error instanceof MindroomServerError && error.status !== 0;
      const signInFailover = refusal && signInFailed && isSignInFailoverStatus(error.status);
      const failure =
        watchdog.signal.aborted || (expired && !refusal)
          ? noAnswer('MindRoom direct HTTP request timed out.')
          : error;
      if (!(failure instanceof MindroomServerError) || isMindroomAbort(failure)) throw failure;
      const lostResponse =
        failure.status === 0 && (!response || expired || failure instanceof MindroomBodyReadError);
      if (!signInFailover && !lostResponse) throw failure;
      // An individual deadline is not liveness evidence and must not abort a shared sign-in.
      if (!response && !watchdog.signal.aborted && (!expired || signInFailover))
        health.demoteToMatrix(generation, signInFailover ? 'signin' : 'unreachable');
      if (!signInFailed && !replayable)
        throw new MindroomServerError(failure.message, 0, failure.body, { outcomeUnknown: true });
      if (!fallback) throw failure;
      return fallback();
    } finally {
      health.inFlightDirect -= 1;
      clearTimeout(timer);
      deadline?.stop();
      if (handedOff) {
        lifetime.detach(stop);
        lifetime.detach(watchdog.signal);
      } else lifetime.cleanup();
    }
  }

  request<T>(path: string, init: MindroomRequestInit = {}): Promise<T> {
    return this.withResponse(path, init, async (response) => {
      let body: unknown;
      try {
        const text = await readMindroomBody(response);
        body = text ? JSON.parse(text) : undefined;
      } catch (error) {
        if (isMindroomAbort(error) || error instanceof MindroomBodyReadError) throw error;
        if (response.ok) throw noAnswer(`MindRoom answered ${path} without JSON.`);
      }
      if (!response.ok)
        throw new MindroomServerError(
          `MindRoom answered ${response.status} to ${path}.`,
          response.status,
          body
        );
      return body as T;
    });
  }

  async sendNow(path: string, init: MindroomRequestInit): Promise<void> {
    if (this.disposed) return;
    const carrier = pinnedCarrier(init, this.directOrigin);
    if (carrier !== 'matrix') {
      const direct = this.direct?.trySendNow(path, directRequestInit(init));
      if (direct || carrier === 'direct') return direct;
    }
    const routePath = path.split(/[?#]/, 1)[0] ?? '';
    if (init.integrity || !isMatrixHttpRoute(routePath, init.method)) return;
    validateMindroomPath(path);
    await this.matrix?.sendNow?.(path, init);
  }

  private async directOnly<T>(
    run: (direct: ClientSessions, signal: AbortSignal, recordOk: () => void) => Promise<T>,
    caller?: AbortSignal
  ) {
    const direct = this.direct;
    if (!direct || this.disposed) throw noDirect();
    const { signal, cleanup } = combineAbortSignals(caller, this.stop.signal);
    const { linkGeneration } = this.directHealth;
    const recordOk = () => {
      if (!this.disposed && !caller?.aborted) this.directHealth.recordDirectOk(linkGeneration);
    };
    try {
      return await run(direct, signal, recordOk);
    } catch (error) {
      this.checkDispatch(caller);
      if (error instanceof MindroomServerError && !isMindroomAbort(error)) {
        if (isSignInFailoverStatus(error.status))
          this.directHealth.demoteToMatrix(linkGeneration, 'signin');
        else if (error.status === 0)
          this.directHealth.demoteToMatrix(linkGeneration, 'unreachable');
      }
      throw error;
    } finally {
      cleanup();
    }
  }

  token(options?: Parameters<ClientSessions['token']>[0]): Promise<string> {
    return this.directOnly(async (direct, signal, recordOk) => {
      const token = await direct.token({ ...options, signal }, recordOk);
      this.checkDispatch(options?.signal);
      return token;
    }, options?.signal);
  }

  openSocket(path: string): Promise<WebSocket> {
    return this.directOnly(async (direct, signal, recordOk) => {
      const socket = await direct.openSocket(path, signal);
      if (this.disposed) {
        socket.close();
        throw noDirect();
      }
      // A constructed socket (like a cached token) does not prove the server is reachable.
      socket.addEventListener('open', recordOk, { once: true });
      return socket;
    });
  }

  beforeRevoke(fn: () => Promise<unknown>): () => void {
    this.lastRequests.add(fn);
    return () => {
      this.lastRequests.delete(fn);
    };
  }

  async flushBeforeRevoke(timeoutMs: number): Promise<void> {
    if (!this.lastRequests.size) return;
    const requests = [...this.lastRequests];
    this.lastRequests.clear();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        Promise.allSettled(requests.map(async (fn) => fn())),
        new Promise((resolve) => {
          timer = setTimeout(resolve, timeoutMs);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  dispose(): void {
    this.stop.abort();
    if (!this.sharedHealth) this.directHealth.reset();
    this.lastRequests.clear();
    this.matrix?.dispose?.();
  }
}

export const mindroomTransport = (mx: MatrixClient, target: TransportTarget): MindroomTransport => {
  const origin = resolveComputerApiUrl(target.directOrigin);
  const directOrigin = isDirectOriginEligible(origin) ? origin : undefined;
  const spec = target.matrix;
  const agent = spec?.scope === 'agent' ? spec.agentUserId : undefined;
  const key = spec
    ? directOrigin
      ? `hybrid:${directOrigin}|${spec.scope}:${spec.roomId}${agent ? `:${agent}` : ''}`
      : matrixPeerKey(spec.roomId, agent)
    : (origin ?? 'unavailable');
  if (isClientClosed(mx)) {
    const transport = new MindroomTransport(key, directOrigin);
    transport.dispose();
    return transport;
  }
  const { routes, origins } = clientMindroomTransports(mx);
  let health = directOrigin ? origins.get(directOrigin) : undefined;
  if (directOrigin && !health) {
    health = new DirectOriginHealth();
    origins.set(directOrigin, health);
  }
  const transport =
    routes.get(key) ??
    new MindroomTransport(
      key,
      directOrigin,
      directOrigin ? clientSessions(mx, directOrigin) : undefined,
      spec ? lazyMatrixHttpCarrier(mx, spec) : undefined,
      health
    );
  if (spec) transport.updateMatrixTarget(spec);
  routes.set(key, transport);
  return transport;
};

export const directMindroomTransport = (mx: MatrixClient, origin?: string) =>
  isDirectOriginEligible(origin) ? mindroomTransport(mx, { directOrigin: origin }) : undefined;
