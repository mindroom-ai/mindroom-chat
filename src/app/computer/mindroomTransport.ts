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
import { isClientClosed, onClientClose } from '../matrix/client/closeClient';
import { isLoopbackOrigin } from './agentServer';
import { resolveComputerApiUrl } from './api';
import { clientSessions, type ClientSessions } from './clientSessions';
import {
  isMindroomRead,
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

import { disposeMindroomTransports, mindroomTransports } from './mindroomTransportLifecycle';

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
  background: _background,
  idempotent: _idempotent,
  ...init
}: MindroomRequestInit): RequestInit => init;
// Give the backup time to answer without shortening the direct read deadline.
const BACKUP_READ_DELAY_MS = 4_000;
// Allow more time for inference before dispatching a second stateless RPC.
const BACKUP_IDEMPOTENT_DELAY_MS = 2 * BACKUP_READ_DELAY_MS;
const BACKOFF_MS = [30_000, 60_000, 120_000, 300_000];

const pinnedCarrier = ({ carrier, targetKey }: MindroomRequestInit, origin?: string) => {
  if (targetKey === undefined) return carrier;
  if (targetKey === origin) return 'direct';
  if (pinnedMatrixTarget(targetKey)) return 'matrix';
  throw noDirect();
};

type MatrixRead<T> = { ok: boolean; value: T };
type DirectAttempt = { replayable: boolean; headersReceived: boolean; succeeded: boolean };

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
  private backoff = 0;

  private retryAt = 0;

  private readonly hedgeBackoffs = new Map<string, number>();

  private disposed = false;

  private readonly lastRequests = new Set<() => Promise<unknown>>();

  constructor(
    readonly key: string,
    readonly directOrigin: string | undefined,
    private readonly direct?: ClientSessions,
    private readonly matrix?: MindroomCarrier
  ) {
    if (direct && matrix) globalThis.window?.addEventListener('online', this.resetBackoff);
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

  private resetDirectBackoff() {
    this.backoff = 0;
    this.retryAt = 0;
  }

  private resetBackoff = () => {
    this.resetDirectBackoff();
    this.hedgeBackoffs.clear();
  };

  private advanceBackoff() {
    this.retryAt = Date.now() + BACKOFF_MS[this.backoff]!;
    this.backoff = Math.min(this.backoff + 1, BACKOFF_MS.length - 1);
  }

  private backOffAfterHedge(operation: string) {
    const now = Date.now();
    if (now < Math.max(this.retryAt, this.hedgeBackoffs.get(operation) ?? 0)) return;
    for (const [key, retryAt] of this.hedgeBackoffs) {
      if (retryAt <= now) this.hedgeBackoffs.delete(key);
    }
    // A hedge only proved that Matrix served this operation, not that direct is down.
    this.hedgeBackoffs.set(operation, now + BACKOFF_MS[0]!);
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

  private async sendUsing<T>(
    path: string,
    init: MindroomRequestInit,
    consume: (response: Response) => Promise<T> | T,
    buffered: boolean
  ): Promise<T> {
    if (init.signal?.aborted) throw cancelled();
    if (this.disposed) throw noDirect();
    const carrier = pinnedCarrier(init, this.directOrigin);
    const routePath = path.split(/[?#]/, 1)[0] ?? '';
    // Only direct fetch enforces request integrity.
    const requiresIntegrity = Boolean(init.integrity);
    const matrixEligible =
      !requiresIntegrity &&
      !(init.body instanceof ReadableStream) &&
      isMatrixHttpRoute(routePath, init.method);
    const canFallback = this.matrix !== undefined && carrier === undefined && matrixEligible;
    const read = isMindroomRead(init.method);
    const replayable = read || Boolean(init.idempotent);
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
    const operation = `${(init.method ?? 'GET').toUpperCase()} ${routePath}`;
    const hedgeRetryAt = replayable ? (this.hedgeBackoffs.get(operation) ?? 0) : 0;
    const backedOff = canFallback && Date.now() < Math.max(this.retryAt, hedgeRetryAt);
    const sendMatrix = (signal = init.signal) => {
      if (!this.matrix || carrier === 'direct' || requiresIntegrity) throw noDirect();
      // Direct paths use ClientSessions' same-origin URL resolution, including relative SDK paths.
      validateMindroomPath(path);
      return this.matrix.send(path, signal === init.signal ? init : { ...init, signal });
    };
    const consumeMatrix = (response: Response, signal?: AbortSignal | null) =>
      untilAborted(Promise.resolve(consume(response)), signal ?? undefined);
    if (this.direct && carrier !== 'matrix' && !backedOff) {
      const direct = this.direct;
      const attemptMs = buffered && Number.isFinite(init.timeoutMs) ? init.timeoutMs : undefined;
      const directInit = directRequestInit(init);
      const attempt: DirectAttempt = { replayable, headersReceived: false, succeeded: false };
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
      if (
        buffered &&
        replayable &&
        canFallback &&
        (this.matrix?.hasPeer || this.matrix?.advertised) &&
        !init.background
      ) {
        // An advertisement or a cached hello makes Matrix worth trying, but neither says
        // that this resource is available. Keep direct in flight until an answer wins.
        result = await readWithBackup(
          init.signal,
          read ? BACKUP_READ_DELAY_MS : BACKUP_IDEMPOTENT_DELAY_MS,
          sendDirect,
          async (signal) => {
            const response = await sendMatrix(signal);
            const value = await consumeMatrix(response, signal);
            return { ok: response.ok, value };
          },
          () => {
            attempt.succeeded = false;
            if (!attempt.headersReceived) this.backOffAfterHedge(operation);
          }
        );
      } else {
        const matrixRead = async (signal = init.signal) =>
          consumeMatrix(await sendMatrix(signal), signal);
        result = await sendDirect(init.signal, canFallback ? matrixRead : undefined);
      }
      // Only a direct success that survived the race can restore the direct route.
      if (attempt.succeeded && !init.signal?.aborted) {
        this.resetDirectBackoff();
        this.hedgeBackoffs.delete(operation);
      }
      return result;
    }
    let response: Response;
    try {
      response = await sendMatrix();
    } catch (error) {
      // We didn't try direct, and Matrix discovery failed before dispatch. Never retry an RPC.
      if (backedOff && error instanceof MatrixHttpDiscoveryError) {
        this.resetBackoff();
        return this.sendUsing(path, { ...init, carrier: 'direct' }, consume, buffered);
      }
      throw error;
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
      if (fallback) this.advanceBackoff();
      if (!signInFailed && !attempt.replayable)
        throw new MindroomServerError(failure.message, 0, failure.body, { outcomeUnknown: true });
      if (!fallback) throw failure;
      return fallback().catch((error: unknown) => {
        if (error instanceof MatrixHttpDiscoveryError && !init.signal?.aborted) this.resetBackoff();
        throw error;
      });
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
    globalThis.window?.removeEventListener('online', this.resetBackoff);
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
  let transports = mindroomTransports.get(mx);
  if (!transports) {
    transports = new Map();
    mindroomTransports.set(mx, transports);
    onClientClose(mx, () => disposeMindroomTransports(mx));
  }
  const transport =
    transports.get(key) ??
    new MindroomTransport(
      key,
      directOrigin,
      directOrigin ? clientSessions(mx, directOrigin) : undefined,
      spec ? lazyMatrixHttpCarrier(mx, spec) : undefined
    );
  if (spec) transport.updateMatrixTarget(spec);
  transports.set(key, transport);
  return transport;
};

export const directMindroomTransport = (mx: MatrixClient, origin?: string) =>
  isDirectOriginEligible(origin) ? mindroomTransport(mx, { directOrigin: origin }) : undefined;
