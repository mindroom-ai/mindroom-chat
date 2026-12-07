import { Capacitor } from '@capacitor/core';
import { MatrixHttpDiscoveryError } from '../lib/mindroomRequestError';
import { abortDeadline } from '../lib/combineAbortSignals';
import type { MatrixClient } from 'matrix-js-sdk';
import { lazyMatrixHttpCarrier } from '../matrix/lazyMatrixHttpCarrier';
import { onClientClose } from '../matrix/client/closeClient';
import { isLoopbackOrigin } from './agentServer';
import { resolveComputerApiUrl } from './api';
import {
  cancelled,
  clientSessions,
  isMindroomAbort,
  MindroomServerError,
  untilAborted,
  type ClientSessions,
} from './clientSessions';
import {
  matrixPeerKey,
  pinnedMatrixTarget,
  MindroomBodyReadError,
  readMindroomBody,
  validateMindroomPath,
  responseTargetKeys,
  type MatrixHttpTargetSpec,
  type MindroomCarrier,
  type MindroomRequestInit,
  type MindroomTransportCapabilities,
} from '../lib/mindroomHttp';

import { disposeMindroomTransports, mindroomTransports } from './mindroomTransportLifecycle';

type TransportTarget = { directOrigin?: string; matrix?: MatrixHttpTargetSpec };

export const isDirectOriginEligible = (origin: string | undefined): boolean =>
  Boolean(
    origin &&
    !(globalThis.location?.protocol === 'https:' && origin.startsWith('http:')) &&
    !(Capacitor.isNativePlatform() && isLoopbackOrigin(origin))
  );

export const isMindroomRead = (method = 'GET') => ['GET', 'HEAD'].includes(method.toUpperCase());
const noDirect = () => new MindroomServerError('No direct MindRoom server is available.', 0);
// Leave room for a Matrix read when a working peer is known.
const DIRECT_READ_ATTEMPT_MS = 4_000;
const BACKOFF_MS = [30_000, 60_000, 120_000, 300_000];

const pinnedCarrier = ({ carrier, targetKey }: MindroomRequestInit, origin?: string) => {
  if (targetKey === undefined) return carrier;
  if (targetKey === origin) return 'direct';
  if (pinnedMatrixTarget(targetKey)) return 'matrix';
  throw noDirect();
};

export class MindroomTransport {
  readonly capabilities: MindroomTransportCapabilities;

  private backoff = 0;

  private retryAt = 0;

  private disposed = false;

  private readonly lastRequests = new Set<() => Promise<unknown>>();

  constructor(
    readonly key: string,
    readonly directOrigin: string | undefined,
    private readonly direct?: ClientSessions,
    private readonly matrix?: MindroomCarrier
  ) {
    this.capabilities = {
      http: !!(direct || matrix),
      directHttp: !!direct,
      websockets: !!direct,
      directToken: !!direct,
      mxcSidecar: false,
      activeCarrier: direct && !matrix ? 'direct' : 'unknown',
    };
    if (direct && matrix) globalThis.window?.addEventListener('online', this.resetBackoff);
  }

  get hasMatrix() {
    return this.matrix !== undefined;
  }

  updateMatrixTarget(target: MatrixHttpTargetSpec) {
    this.matrix?.update?.(target);
  }

  private resetBackoff = () => {
    this.backoff = 0;
    this.retryAt = 0;
  };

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
    const {
      carrier: _carrier,
      targetKey: _target,
      timeoutMs,
      background: _background,
      ...directInit
    } = init;
    const carrier = pinnedCarrier(init, this.directOrigin);
    const canFallback = this.matrix !== undefined && carrier === undefined;
    const backedOff = canFallback && this.matrix?.hasPeer === true && Date.now() < this.retryAt;
    if (this.direct && carrier !== 'matrix' && !backedOff) {
      let signInFailed = false;
      let response: Response | undefined;
      const read = isMindroomRead(init.method);
      const requestedTimeout = Number.isFinite(timeoutMs) ? timeoutMs! : undefined;
      const attemptMs = !buffered
        ? undefined
        : canFallback && read && this.matrix?.hasPeer
          ? Math.min(DIRECT_READ_ATTEMPT_MS, requestedTimeout ?? Infinity)
          : requestedTimeout;
      const deadline = attemptMs === undefined ? undefined : abortDeadline(attemptMs, init.signal);
      try {
        response = await this.direct.send(
          path,
          deadline ? { ...directInit, signal: deadline.signal } : directInit,
          () => {
            signInFailed = true;
          }
        );
        if (this.directOrigin) responseTargetKeys.set(response, this.directOrigin);
        const result = await untilAborted(
          Promise.resolve(consume(response)),
          deadline?.signal ?? directInit.signal ?? undefined
        );
        this.resetBackoff();
        this.capabilities.activeCarrier = 'direct';
        return result;
      } catch (error) {
        if (init.signal?.aborted) {
          if (response && !read) throw cancelled(true);
          throw error;
        }
        if (deadline?.expired() && response && !response.ok) {
          throw new MindroomServerError(
            `MindRoom answered ${response.status} to ${path}.`,
            response.status
          );
        }
        if (
          !deadline?.expired() &&
          (isMindroomAbort(error) || (response && !(error instanceof MindroomBodyReadError)))
        )
          throw error;
        const failure = deadline?.expired()
          ? new MindroomServerError('MindRoom direct HTTP request timed out.', 0)
          : error;
        if (
          !(failure instanceof MindroomServerError) ||
          !(failure.status === 0 || (signInFailed && failure.status === 403))
        )
          throw failure;
        if (canFallback) {
          this.retryAt = Date.now() + BACKOFF_MS[this.backoff]!;
          this.backoff = Math.min(this.backoff + 1, BACKOFF_MS.length - 1);
        }
        if (!signInFailed && !read)
          throw new MindroomServerError(failure.message, 0, failure.body, { outcomeUnknown: true });
        if (!canFallback) throw failure;
      } finally {
        deadline?.stop();
      }
    }
    if (!this.matrix || carrier === 'direct') throw noDirect();
    // Direct paths use ClientSessions' same-origin URL resolution, including relative SDK paths.
    validateMindroomPath(path);
    let response: Response;
    try {
      response = await this.matrix.send(path, init);
    } catch (error) {
      if (canFallback && error instanceof MatrixHttpDiscoveryError) {
        this.resetBackoff();
        // We didn't try direct, and Matrix discovery failed before dispatch.
        if (backedOff)
          return this.sendUsing(path, { ...init, carrier: 'direct' }, consume, buffered);
      }
      throw error;
    }
    this.capabilities.activeCarrier = 'matrix';
    this.capabilities.mxcSidecar = this.matrix.mxcSidecar ?? false;
    return await consume(response);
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
    const {
      carrier: _carrier,
      targetKey: _target,
      timeoutMs: _timeoutMs,
      background: _background,
      ...directInit
    } = init;
    const carrier = pinnedCarrier(init, this.directOrigin);
    if (carrier !== 'matrix') {
      const direct = this.direct?.trySendNow(path, directInit);
      if (direct || carrier === 'direct') return direct;
    }
    validateMindroomPath(path);
    await this.matrix?.sendNow?.(path, init);
  }

  async token(options?: Parameters<ClientSessions['token']>[0]): Promise<string> {
    if (!this.direct || this.disposed) throw noDirect();
    return this.direct.token(options);
  }

  async openSocket(path: string): Promise<WebSocket> {
    if (!this.direct || this.disposed) throw noDirect();
    return this.direct.openSocket(path, () => this.send('/api/plugins'));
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

export { disposeMindroomTransports, flushMindroomBeforeRevoke } from './mindroomTransportLifecycle';

export { matrixPeerKey, validateMindroomPath } from '../lib/mindroomHttp';
export type {
  MatrixHttpTargetSpec,
  MindroomCarrier,
  MindroomFetch,
  MindroomRequestInit,
  MindroomTransportCapabilities,
} from '../lib/mindroomHttp';
