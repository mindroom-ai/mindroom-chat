import { Capacitor } from '@capacitor/core';
import {
  cancelled,
  isMindroomAbort,
  MatrixHttpDiscoveryError,
  MindroomServerError,
  noAnswer,
  untilAborted,
} from '../lib/mindroomRequestError';
import { abortableDelay } from '../lib/waitForScheduledWork';
import { abortDeadline, combineAbortSignals } from '../lib/combineAbortSignals';
import type { MatrixClient } from 'matrix-js-sdk';
import { lazyMatrixHttpCarrier } from '../matrix/lazyMatrixHttpCarrier';
import { isMatrixHttpRoute } from '../matrix/isMatrixHttpRoute';
import { isClientClosed } from '../matrix/client/closeClient';
import { isRecord } from '../lib/isRecord';
import { isLoopbackOrigin } from './agentServer';
import { resolveComputerApiUrl } from './api';
import { clientSessions, type ClientSessions } from './clientSessions';
import {
  DEFAULT_TIMEOUT_MS,
  STATUS_READ_TIMEOUTS,
  isMindroomReadRequest,
  isMindroomReplayable,
  matrixPeerKey,
  pinnedMatrixTarget,
  MindroomBodyReadError,
  readMindroomBody,
  readMindroomJson,
  validateMindroomPath,
  responseTargetKeys,
  type MatrixHttpTargetSpec,
  type MindroomCarrier,
  type MindroomRequestInit,
} from '../lib/mindroomHttp';

import {
  clientMindroomTransports,
  DirectOriginHealth,
  INITIAL_DIRECT_BACKOFF_MS,
} from './mindroomTransportLifecycle';

type TransportTarget = { directOrigin?: string; matrix?: MatrixHttpTargetSpec };

export const isDirectOriginEligible = (origin: string | undefined): boolean =>
  Boolean(
    origin &&
    !(
      globalThis.location?.protocol === 'https:' &&
      origin.startsWith('http:') &&
      !isLoopbackOrigin(origin)
    ) &&
    !(Capacitor.isNativePlatform() && isLoopbackOrigin(origin))
  );

const noDirect = () => noAnswer('No direct MindRoom server is available.');
const directRequestInit = ({
  carrier: _carrier,
  targetKey: _target,
  timeoutMs: _timeoutMs,
  directTimeoutMs: _directTimeoutMs,
  background: _background,
  idempotent: _idempotent,
  githubProxyReadPath: _githubProxyReadPath,
  ...init
}: MindroomRequestInit): RequestInit => init;
// Give the backup time to answer without shortening the direct read deadline.
const BACKUP_READ_DELAY_MS = 4_000;
// Allow more time for inference before dispatching a second stateless RPC.
const BACKUP_IDEMPOTENT_DELAY_MS = 2 * BACKUP_READ_DELAY_MS;

const pinnedCarrier = ({ carrier, targetKey }: MindroomRequestInit, origin?: string) => {
  if (targetKey === undefined) return carrier;
  if (targetKey === origin) return 'direct';
  if (pinnedMatrixTarget(targetKey)) return 'matrix';
  throw noDirect();
};

type MatrixRead<T> = { ok: boolean; value: T };
type DirectAttempt = {
  operation?: string;
  replayable: boolean;
  headersReceived: boolean;
  succeeded: boolean;
};

const isGithubProxySuccess = async (response: Response, githubPath: string) => {
  try {
    const body = await readMindroomJson(response.clone());
    if (
      !isRecord(body) ||
      typeof body.status !== 'number' ||
      body.status < 200 ||
      body.status >= 300
    )
      return false;
    if (githubPath !== '/graphql') return true;
    const payload: unknown = typeof body.body === 'string' ? JSON.parse(body.body) : body.body;
    return (
      isRecord(payload) &&
      isRecord(payload.data) &&
      (payload.errors === undefined ||
        (Array.isArray(payload.errors) && payload.errors.length === 0))
    );
  } catch {
    return false;
  }
};

/** Start a backup only if direct is slow; don't abandon direct until the backup answers. */
const readWithBackup = async <T>(
  caller: AbortSignal | null | undefined,
  delayMs: number,
  direct: (signal: AbortSignal, fallback: () => Promise<T>) => Promise<T>,
  matrix: (signal: AbortSignal) => Promise<MatrixRead<T>>,
  onEarlyMatrixWin?: () => void
): Promise<T> => {
  const stop = new AbortController();
  const { signal, cleanup } = combineAbortSignals(stop.signal, caller);
  let backup: Promise<MatrixRead<T>> | undefined;
  const startBackup = () => (backup ??= matrix(signal));
  const pending = direct(signal, async () => (await startBackup()).value).then((value) => ({
    value,
    early: false,
  }));
  try {
    const earlyMatrix = (async () => {
      await abortableDelay(delayMs, signal);
      signal.throwIfAborted();
      const answer = await startBackup();
      return answer.ok && answer.value != null ? { value: answer.value, early: true } : pending;
    })().catch(() => pending);
    // The race observes both rejections, including the losing attempt's abort in finally.
    const winner = await Promise.race([pending, earlyMatrix]);
    if (signal.aborted) throw cancelled();
    if (winner.early) onEarlyMatrixWin?.();
    return winner.value;
  } finally {
    stop.abort();
    cleanup();
  }
};

export class MindroomTransport {
  private readonly directHealth: DirectOriginHealth;

  private disposed = false;

  private readonly lastRequests = new Set<() => Promise<unknown>>();

  constructor(
    readonly key: string,
    readonly directOrigin: string | undefined,
    private readonly direct?: ClientSessions,
    private readonly matrix?: MindroomCarrier,
    private readonly sharedHealth?: DirectOriginHealth
  ) {
    this.directHealth = sharedHealth ?? new DirectOriginHealth();
  }

  get hasMatrix() {
    return this.matrix !== undefined;
  }

  /** Shared by direct and hybrid routes for the same Matrix client and origin. */
  get directSessionIdentity(): object | undefined {
    return this.direct;
  }

  updateMatrixTarget(target: MatrixHttpTargetSpec) {
    this.matrix?.update?.(target);
  }

  private backOffOperation(operation: string | undefined) {
    if (!operation) return;
    const { backoff, hedgeBackoffs } = this.directHealth;
    const now = Date.now();
    if (now < Math.max(backoff.retryAt, hedgeBackoffs.get(operation) ?? 0)) return;
    for (const [key, retryAt] of hedgeBackoffs) {
      if (retryAt <= now) hedgeBackoffs.delete(key);
    }
    // A slow or failed operation does not establish that the origin is unreachable.
    hedgeBackoffs.set(operation, now + INITIAL_DIRECT_BACKOFF_MS);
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

  /** A caller can stop waiting without cancelling the shared, read-only probe. */
  private async waitForProbe(
    direct: ClientSessions,
    init: MindroomRequestInit,
    force: boolean,
    startedAt: number
  ) {
    const health = this.directHealth;
    if (!force && !health.pendingProbe && !health.needsRevalidation) return true;
    if (init.signal?.aborted) throw cancelled();
    if (this.disposed) throw noDirect();
    const remaining = Number.isFinite(init.timeoutMs)
      ? init.timeoutMs! - (Date.now() - startedAt)
      : undefined;
    if (remaining !== undefined && remaining <= 0) return false;
    const deadline = remaining === undefined ? undefined : abortDeadline(remaining, init.signal);
    const signal = deadline?.signal ?? init.signal ?? undefined;
    try {
      let pending = health.probeReachability(direct, force);
      while (pending) {
        await untilAborted(pending, signal);
        if (signal?.aborted) throw cancelled();
        if (this.disposed) throw noDirect();
        // A link change can invalidate the probe. Only bypass backoff on the first attempt.
        pending = health.needsRevalidation ? health.probeReachability(direct) : undefined;
      }
      return true;
    } catch (error) {
      if (deadline?.expired() && !init.signal?.aborted) return false;
      throw error;
    } finally {
      deadline?.stop();
    }
  }

  private async sendUsing<T>(
    path: string,
    init: MindroomRequestInit,
    consume: (response: Response) => Promise<T> | T,
    buffered: boolean
  ): Promise<T> {
    if (init.signal?.aborted) throw cancelled();
    if (this.disposed) throw noDirect();
    const startedAt = Date.now();
    const carrier = pinnedCarrier(init, this.directOrigin);
    const routePath = path.split(/[?#]/, 1)[0] ?? '';
    // Only direct fetch enforces request integrity.
    const requiresIntegrity = Boolean(init.integrity);
    const matrixEligible =
      !requiresIntegrity &&
      !(init.body instanceof ReadableStream) &&
      isMatrixHttpRoute(routePath, init.method);
    const canFallback = this.matrix !== undefined && carrier === undefined && matrixEligible;
    const githubPath = init.githubProxyReadPath;
    const read = isMindroomReadRequest(init);
    const replayable = isMindroomReplayable(init);
    if (canFallback && this.direct) this.directHealth.usedHybrid = true;
    if (canFallback && replayable) {
      // Fix the bytes before either carrier can await sign-in or discovery.
      const { body } = init;
      const bytes = ArrayBuffer.isView(body)
        ? new Uint8Array(body.buffer, body.byteOffset, body.byteLength)
        : body instanceof ArrayBuffer
          ? new Uint8Array(body)
          : undefined;
      if (bytes) init = { ...init, body: bytes.slice() };
    }
    const resource = githubPath ? `${routePath} ${githubPath}` : routePath;
    // GraphQL uses one endpoint for unrelated resources; only back off the origin itself.
    const operation =
      githubPath === '/graphql'
        ? undefined
        : `${this.key}\n${(init.method ?? 'GET').toUpperCase()} ${resource}`;
    const { hedgeBackoffs } = this.directHealth;
    const direct = this.direct;
    if (
      canFallback &&
      !read &&
      direct &&
      !(await this.waitForProbe(direct, init, false, startedAt))
    )
      throw noAnswer('MindRoom request timed out before dispatch.');
    const hedgeRetryAt = replayable && operation ? (hedgeBackoffs.get(operation) ?? 0) : 0;
    const backedOff =
      canFallback && Date.now() < Math.max(this.directHealth.backoff.retryAt, hedgeRetryAt);
    const warm = !init.background && (this.matrix?.hasPeer || this.matrix?.advertised);
    const sendMatrix = (signal = init.signal) => {
      if (!this.matrix || carrier === 'direct' || requiresIntegrity) throw noDirect();
      // Direct paths use ClientSessions' same-origin URL resolution, including relative SDK paths.
      validateMindroomPath(path);
      return this.matrix.send(path, signal === init.signal ? init : { ...init, signal });
    };
    const consumeMatrix = (response: Response, signal?: AbortSignal | null) =>
      untilAborted(Promise.resolve(consume(response)), signal ?? undefined);
    if (direct && carrier !== 'matrix' && !backedOff) {
      const timeout =
        init.directTimeoutMs ?? init.timeoutMs ?? (githubPath ? DEFAULT_TIMEOUT_MS : undefined);
      const attemptMs = buffered && Number.isFinite(timeout) ? timeout : undefined;
      const directInit = directRequestInit(init);
      const attempt: DirectAttempt = {
        operation,
        replayable,
        headersReceived: false,
        succeeded: false,
      };
      const sendDirect = (signal: AbortSignal | null | undefined, fallback?: () => Promise<T>) =>
        this.sendDirect(
          direct,
          path,
          signal === directInit.signal ? directInit : { ...directInit, signal },
          attemptMs,
          consume,
          attempt,
          fallback
        );
      let result: T;
      if (buffered && canFallback && (read || (warm && replayable))) {
        // Cold or background discovery gets a later start, not a shorter direct deadline.
        const delay = read
          ? warm
            ? BACKUP_READ_DELAY_MS
            : STATUS_READ_TIMEOUTS.directTimeoutMs
          : BACKUP_IDEMPOTENT_DELAY_MS;
        result = await readWithBackup(
          init.signal,
          delay,
          sendDirect,
          async (signal) => {
            const response = await sendMatrix(signal);
            // A proxy 200 can wrap GitHub's refusal. It is useful if direct fails, but
            // must not win a speculative race against a still-pending direct response.
            const ok =
              response.ok && (!githubPath || (await isGithubProxySuccess(response, githubPath)));
            const value = await consumeMatrix(response, signal);
            return { ok, value };
          },
          () => {
            attempt.succeeded = false;
            if (attempt.headersReceived || this.disposed) return;
            this.backOffOperation(operation);
            if (read) void this.directHealth.probeReachability(direct);
          }
        );
      } else {
        const matrixRead = async (signal = init.signal) =>
          consumeMatrix(await sendMatrix(signal), signal);
        result = await sendDirect(init.signal, canFallback ? matrixRead : undefined);
      }
      // Only a direct success that survived the race can restore the direct route.
      if (attempt.succeeded && !init.signal?.aborted && !this.disposed) {
        this.directHealth.reset();
        if (operation) hedgeBackoffs.delete(operation);
      }
      return result;
    }
    let response: Response;
    try {
      response = await sendMatrix();
    } catch (error) {
      if (!backedOff || !(error instanceof MatrixHttpDiscoveryError)) throw error;
      // Nothing reached Matrix. Recheck reachability before exposing a write to direct.
      if (
        !read &&
        (!direct ||
          !(await this.waitForProbe(direct, init, true, startedAt)) ||
          this.directHealth.needsRevalidation ||
          Date.now() < this.directHealth.backoff.retryAt)
      )
        throw error;
      return this.sendUsing(path, { ...init, carrier: 'direct' }, consume, buffered);
    }
    return consumeMatrix(response, init.signal);
  }

  private async sendDirect<T>(
    direct: ClientSessions,
    path: string,
    init: RequestInit,
    attemptMs: number | undefined,
    consume: (response: Response) => Promise<T> | T,
    attempt: DirectAttempt,
    fallback?: () => Promise<T>
  ): Promise<T> {
    const started = this.directHealth.backoff;
    let signInFailed = false;
    let response: Response | undefined;
    const deadline = attemptMs === undefined ? undefined : abortDeadline(attemptMs, init.signal);
    const attemptSignal = deadline?.signal ?? init.signal ?? undefined;
    try {
      response = await direct.send(
        path,
        deadline ? { ...init, signal: attemptSignal } : init,
        () => {
          signInFailed = true;
        }
      );
      attempt.headersReceived = true;
      if (attemptSignal?.aborted) throw cancelled();
      if (this.directOrigin) responseTargetKeys.set(response, this.directOrigin);
      const result = await untilAborted(Promise.resolve(consume(response)), attemptSignal);
      if (attemptSignal?.aborted) throw cancelled();
      attempt.succeeded = true;
      return result;
    } catch (error) {
      const expired = deadline?.expired() ?? false;
      if (init.signal?.aborted) {
        if (response && !attempt.replayable) throw cancelled(true);
        // ClientSessions cannot know whether a dispatched POST was replayable.
        if (attempt.replayable && error instanceof MindroomServerError && error.outcomeUnknown)
          throw cancelled();
        throw error;
      }
      if (expired && response && !response.ok) {
        throw new MindroomServerError(
          `MindRoom answered ${response.status} to ${path}.`,
          response.status
        );
      }
      if (
        !expired &&
        (isMindroomAbort(error) || (response && !(error instanceof MindroomBodyReadError)))
      )
        throw error;
      const failure = expired
        ? new MindroomServerError('MindRoom direct HTTP request timed out.', 0)
        : error;
      if (
        !(failure instanceof MindroomServerError) ||
        !(
          failure.status === 0 ||
          (signInFailed && (failure.status === 403 || failure.status === 503))
        )
      )
        throw failure;
      if (fallback && !this.disposed) {
        if (!attempt.headersReceived && !expired) {
          this.directHealth.advanceBackoff(started);
        } else {
          if (attempt.replayable) this.backOffOperation(attempt.operation);
          if (!attempt.headersReceived && expired) void this.directHealth.probeReachability(direct);
        }
      }
      if (!signInFailed && !attempt.replayable)
        throw new MindroomServerError(failure.message, 0, failure.body, { outcomeUnknown: true });
      if (!fallback) throw failure;
      return fallback();
    } finally {
      deadline?.stop();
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
        if (response.ok)
          throw new MindroomServerError(`MindRoom answered ${path} without JSON.`, 0);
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

  async token(options?: Parameters<ClientSessions['token']>[0]): Promise<string> {
    if (!this.direct || this.disposed) throw noDirect();
    return this.direct.token(options);
  }

  async openSocket(path: string): Promise<WebSocket> {
    if (!this.direct || this.disposed) throw noDirect();
    return this.direct.openSocket(path);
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
    this.disposed = true;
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
