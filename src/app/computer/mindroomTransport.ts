import { Capacitor } from '@capacitor/core';
import {
  cancelled,
  isMindroomAbort,
  MatrixHttpDiscoveryError,
  MindroomServerError,
  noAnswer,
  untilAborted,
} from '../lib/mindroomRequestError';
import { combineAbortSignals } from '../lib/combineAbortSignals';
import type { MatrixClient } from 'matrix-js-sdk';
import { lazyMatrixHttpCarrier } from '../matrix/lazyMatrixHttpCarrier';
import { isMatrixHttpRoute } from '../matrix/isMatrixHttpRoute';
import { isClientClosed } from '../matrix/client/closeClient';
import { isLoopbackOrigin } from './agentServer';
import { resolveComputerApiUrl } from './api';
import { clientSessions, type ClientSessions } from './clientSessions';
import {
  assertDispatchAuthorized,
  type DispatchAuthority,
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
  type MindroomCarrierKind,
  type MindroomRequestInit,
} from '../lib/mindroomHttp';

import {
  checkDispatch,
  clientMindroomTransports,
  directFailover,
  directLifetime,
  directRequestInit,
  DirectOriginHealth,
  isGatewayError,
  isSignInFailoverStatus,
  noDirect,
  timedOutBeforeDispatch,
  validateBeforeDispatch,
  type DirectResponseOptions,
} from './mindroomTransportLifecycle';

const COLD_MATRIX_WARM_DELAY_MS = 400;
const ESCAPE_PROBE_MS = 5_000;

type TransportTarget = { directOrigin?: string; matrix?: MatrixHttpTargetSpec };

export const isDirectOriginEligible = (origin: string | undefined): boolean => {
  if (!origin) return false;
  if (isLoopbackOrigin(origin)) return !Capacitor.isNativePlatform();
  return globalThis.location?.protocol !== 'https:' || !origin.startsWith('http:');
};

const pinnedCarrier = ({ carrier, targetKey }: MindroomRequestInit, origin?: string) => {
  if (targetKey === undefined) return carrier;
  if (targetKey === origin) return 'direct';
  if (pinnedMatrixTarget(targetKey)) return 'matrix';
  throw noDirect();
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

  get matrixAdvertised() {
    return this.matrix?.advertised === true;
  }

  /** A peer authenticated by Matrix HTTP discovery, not just a routable room. */
  get hasMatrixPeer() {
    return this.matrix?.hasPeer === true;
  }

  get matrixPeerEpoch() {
    return this.matrix?.peerEpoch;
  }

  /** Shared by direct and hybrid routes for the same Matrix client and origin. */
  get directSessionIdentity(): object | undefined {
    return this.direct;
  }

  updateMatrixTarget(target: MatrixHttpTargetSpec) {
    this.matrix?.update?.(target);
  }

  send(
    path: string,
    init: MindroomRequestInit = {},
    authorize?: DispatchAuthority
  ): Promise<Response> {
    // Like fetch, a raw Response still belongs to its caller after the headers arrive. Do not
    // replace its signal with a timed one that would be detached while the caller streams it.
    return this.runRequest(path, init, (response) => response, false, authorize);
  }

  withResponse<T>(
    path: string,
    init: MindroomRequestInit,
    consume: (response: Response) => Promise<T> | T,
    authorize?: DispatchAuthority
  ): Promise<T> {
    return this.runRequest(path, init, consume, true, authorize);
  }

  private chooseCarrier(
    path: string,
    init: MindroomRequestInit,
    pinned: MindroomRequestInit['carrier'],
    canFallback: boolean,
    remaining: () => number
  ): MindroomCarrierKind | Promise<MindroomCarrierKind> {
    const { direct, matrix, directHealth: health } = this;
    if (!direct || pinned === 'matrix') return 'matrix';
    const { state } = health;
    const waitForProbe = () =>
      validateBeforeDispatch(
        this.stop.signal,
        init.signal,
        Math.min(remaining(), init.probeTimeoutMs ?? Infinity),
        (signal) => health.waitForProbe(direct, signal)
      );
    if (state.kind === 'matrix') {
      if (!canFallback && !init.skipDirectWhenDown) return 'direct';
      if (state.unverified || (Date.now() >= state.nextProbeAt && !init.background))
        void health.probe(direct);
      if (canFallback) {
        const discover = matrix?.discover;
        if (isMindroomReadRequest(init) || !health.probing || !discover || matrix?.hasPeer)
          return 'matrix';
        validateMindroomPath(path);
        return validateBeforeDispatch(this.stop.signal, init.signal, remaining(), (signal) => {
          // A failed probe leaves Matrix discovery in charge.
          const discovered = discover.call(matrix, signal, init.background).then(() => false);
          const recovered = health.waitForProbe(direct, signal);
          return Promise.race([discovered, recovered.then((ok) => ok || discovered)]);
        }).then((recovered) => (recovered ? 'direct' : 'matrix'));
      }
      // Reconnect may refetch a direct-only aggregate while its recovery probe is pending.
      if (!health.probing) throw noDirect();
      return waitForProbe().then((ok) => {
        if (!ok) throw noDirect();
        return 'direct';
      });
    }
    if (!canFallback || (state.kind === 'direct' && !state.unverified)) return 'direct';
    const warm =
      state.kind === 'unknown' && matrix?.advertised && !matrix.hasPeer && !init.background;
    const timer = warm
      ? setTimeout(() => {
          if (!matrix.hasPeer) void matrix.discover?.(this.stop.signal).catch(() => undefined);
        }, COLD_MATRIX_WARM_DELAY_MS)
      : undefined;
    return waitForProbe()
      .then((ok): MindroomCarrierKind => (ok ? 'direct' : 'matrix'))
      .finally(() => clearTimeout(timer));
  }

  private async runRequest<T>(
    path: string,
    init: MindroomRequestInit,
    consume: (response: Response) => Promise<T> | T,
    buffered: boolean,
    authorize?: DispatchAuthority
  ): Promise<T> {
    assertDispatchAuthorized(authorize);
    checkDispatch(this.stop.signal, init.signal);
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
      this.sendDirect(
        path,
        dispatchInit(),
        consume,
        { buffered, canFallback },
        fallback,
        authorize
      );
    const sendMatrix = () => {
      checkDispatch(this.stop.signal, init.signal);
      if (!matrix || carrier === 'direct' || directRequired) throw noDirect();
      validateMindroomPath(path);
      const request = dispatchInit();
      return authorize ? matrix.send(path, request, authorize) : matrix.send(path, request);
    };
    const consumeMatrix = (response: Response) =>
      untilAborted(Promise.resolve(consume(response)), init.signal ?? undefined);

    let response: Response | undefined;
    try {
      const first = this.chooseCarrier(path, init, carrier, canFallback, remaining);
      if ((typeof first === 'string' ? first : await first) === 'matrix')
        response = await sendMatrix();
    } catch (error) {
      if (!canFallback || !direct || !(error instanceof MatrixHttpDiscoveryError)) throw error;
      checkDispatch(this.stop.signal, init.signal);
      if (
        !read &&
        !(await validateBeforeDispatch(
          this.stop.signal,
          init.signal,
          Math.min(remaining(), ESCAPE_PROBE_MS),
          (signal) => health.waitForProbe(direct, signal)
        ))
      )
        throw error;
      return sendDirect(); // Discovery failed before dispatch. Do not fall back to Matrix again.
    }
    if (response) return consumeMatrix(response);
    return sendDirect(canFallback ? async () => consumeMatrix(await sendMatrix()) : undefined);
  }

  private async sendDirect<T>(
    path: string,
    init: MindroomRequestInit,
    consume: (response: Response) => Promise<T> | T,
    options: DirectResponseOptions,
    fallback?: () => Promise<T>,
    authorize?: DispatchAuthority
  ): Promise<T> {
    checkDispatch(this.stop.signal, init.signal);
    const { direct, directHealth: health } = this;
    if (!direct) throw noDirect();
    const replayable = isMindroomReplayable(init);
    const generation = health.linkGeneration;
    const watchdog = new AbortController();
    const { signal, expired, release } = directLifetime(
      init,
      this.stop.signal,
      watchdog.signal,
      options
    );
    let response: Response | undefined;
    let signInFailed = false;
    let handedOff = false;
    const stopWatching = health.watchHeaders(
      direct,
      () => !response && !signal.aborted && (!authorize || authorize()),
      replayable && fallback ? () => watchdog.abort() : undefined
    );
    try {
      response = await direct.send(
        path,
        { ...directRequestInit(init), signal },
        () => {
          signInFailed = true;
        },
        authorize
      );
      stopWatching();
      if (signal.aborted) throw cancelled();
      if (!isGatewayError(response.status)) health.recordDirectOk(generation);
      if (this.directOrigin) responseTargetKeys.set(response, this.directOrigin);
      const result = await untilAborted(Promise.resolve(consume(response)), signal);
      if (signal.aborted) throw cancelled();
      handedOff = !options.buffered && !!response.body;
      return result;
    } catch (error) {
      const timedOut = expired();
      const outcomeUnknown = error instanceof MindroomServerError && error.outcomeUnknown;
      if (init.signal?.aborted || this.disposed) {
        if (!replayable && (response || outcomeUnknown)) throw cancelled(true);
        throw init.signal?.aborted ? cancelled() : noDirect();
      }
      if (timedOut && response && !response.ok)
        throw new MindroomServerError(
          `MindRoom answered ${response.status} to ${path}.`,
          response.status
        );
      const { failure, demote } = directFailover(error, response, {
        signInFailed,
        expired: timedOut,
        watchdogAborted: watchdog.signal.aborted,
      });
      if (demote) health.demoteToMatrix(generation, demote);
      if (!signInFailed && !replayable)
        throw new MindroomServerError(failure.message, 0, failure.body, { outcomeUnknown: true });
      if (!fallback) throw failure;
      return fallback();
    } finally {
      stopWatching();
      release(handedOff);
    }
  }

  request<T>(
    path: string,
    init: MindroomRequestInit = {},
    authorize?: DispatchAuthority
  ): Promise<T> {
    return this.withResponse(
      path,
      init,
      async (response) => {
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
      },
      authorize
    );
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
      checkDispatch(this.stop.signal, caller);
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

  token(
    options?: Parameters<ClientSessions['token']>[0],
    authorize?: DispatchAuthority
  ): Promise<string> {
    return this.directOnly(async (direct, signal, recordOk) => {
      const token = await direct.token({ ...options, signal }, recordOk, authorize);
      assertDispatchAuthorized(authorize);
      checkDispatch(this.stop.signal, options?.signal);
      return token;
    }, options?.signal);
  }

  openSocket(path: string, authorize?: DispatchAuthority): Promise<WebSocket> {
    return this.directOnly(async (direct, signal, recordOk) => {
      const socket = await direct.openSocket(path, signal, authorize);
      if (this.disposed || (authorize && !authorize())) {
        socket.close();
        assertDispatchAuthorized(authorize);
        throw noDirect();
      }
      // A constructed socket (like a cached token) does not prove the server is reachable.
      socket.addEventListener('open', recordOk, { once: true });
      return socket;
    });
  }

  beforeRevoke(fn: () => Promise<unknown>): () => void {
    if (this.disposed) return () => undefined;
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

// The room can still render after its client closes. Cache only inert routes, never live ones.
const closedRoutes = new WeakMap<MatrixClient, Map<string, MindroomTransport>>();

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
    let routes = closedRoutes.get(mx);
    if (!routes) {
      routes = new Map();
      closedRoutes.set(mx, routes);
    }
    const existing = routes.get(key);
    if (existing) return existing;
    const transport = new MindroomTransport(key, directOrigin);
    transport.dispose();
    routes.set(key, transport);
    return transport;
  }
  const { routes, origins, recovered } = clientMindroomTransports(mx);
  let health = directOrigin ? origins.get(directOrigin) : undefined;
  if (directOrigin && !health) {
    health = new DirectOriginHealth(() => recovered(directOrigin));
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
