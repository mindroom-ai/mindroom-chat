import { Capacitor } from '@capacitor/core';
import type { MatrixClient } from 'matrix-js-sdk';
import { onClientClose } from '../matrix/client/closeClient';
import type { MindroomServerCapabilities } from '../../client-sdk/server';
import { isLoopbackOrigin } from './agentServer';
import { resolveComputerApiUrl } from './api';
import {
  cancelled,
  clientSessions,
  isMindroomAbort,
  MindroomServerError,
  type ClientSessions,
} from './clientSessions';
import { disposeMindroomTransports, mindroomTransports } from './mindroomTransportLifecycle';

export type MindroomTransportCapabilities = MindroomServerCapabilities;
export type MindroomRequestInit = RequestInit & { timeoutMs?: number };
export type MindroomCarrier = {
  readonly kind: 'direct' | 'matrix';
  send(path: string, init?: MindroomRequestInit): Promise<Response>;
  sendNow?(path: string, init: MindroomRequestInit): Promise<void>;
  dispose?(): void;
};
export type MindroomFetch = Pick<MindroomCarrier, 'send'>;
export type MatrixHttpTargetSpec =
  | { scope: 'room'; roomId: string; hintedDeviceIds?: ReadonlyMap<string, string> }
  | { scope: 'agent'; roomId: string; agentUserId: string; hintedDeviceId?: string };

type TransportTarget = { directOrigin?: string; matrix?: MatrixHttpTargetSpec };

export const matrixPeerKey = (roomId: string, agentUserId?: string) =>
  `matrix-peer:${encodeURIComponent(roomId)}${agentUserId === undefined ? '' : `:${encodeURIComponent(agentUserId)}`}`;

export const validateMindroomPath = (input: string): { path: string; query: string } => {
  const base = 'https://mindroom.internal';
  if (!input.startsWith('/') || input.startsWith('//') || new URL(input, base).origin !== base)
    throw new TypeError('Expected a path on the MindRoom server.');
  const index = input.indexOf('?');
  // Keep the original spelling, including dot segments, for the Matrix wire validator.
  return index < 0
    ? { path: input, query: '' }
    : { path: input.slice(0, index), query: input.slice(index + 1) };
};

export const isDirectOriginEligible = (origin: string | undefined): boolean =>
  Boolean(
    origin &&
    !(globalThis.location?.protocol === 'https:' && origin.startsWith('http:')) &&
    !(Capacitor.isNativePlatform() && isLoopbackOrigin(origin))
  );

export const isMindroomRead = (method = 'GET') => ['GET', 'HEAD'].includes(method.toUpperCase());
const noDirect = () => new MindroomServerError('No direct MindRoom server is available.', 0);
const BACKOFF_MS = [30_000, 60_000, 120_000, 300_000];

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

  private resetBackoff = () => {
    this.backoff = 0;
    this.retryAt = 0;
  };

  async send(path: string, init: MindroomRequestInit = {}): Promise<Response> {
    validateMindroomPath(path);
    if (init.signal?.aborted) throw cancelled();
    if (this.disposed) throw noDirect();
    if (this.direct && (!this.matrix || Date.now() >= this.retryAt)) {
      let signInFailed = false;
      const read = isMindroomRead(init.method);
      try {
        const { timeoutMs: _timeoutMs, ...directInit } = init;
        const response = await this.direct.send(path, directInit, () => {
          signInFailed = true;
        });
        this.resetBackoff();
        this.capabilities.activeCarrier = 'direct';
        return response;
      } catch (error) {
        if (init.signal?.aborted || isMindroomAbort(error)) throw error;
        if (
          !(error instanceof MindroomServerError) ||
          !(error.status === 0 || (signInFailed && error.status === 403))
        )
          throw error;
        if (this.matrix) {
          this.retryAt = Date.now() + BACKOFF_MS[this.backoff]!;
          this.backoff = Math.min(this.backoff + 1, BACKOFF_MS.length - 1);
        }
        if (!signInFailed && !read)
          throw new MindroomServerError(error.message, 0, error.body, { outcomeUnknown: true });
        if (!this.matrix) throw error;
      }
    }
    if (!this.matrix) throw noDirect();
    const response = await this.matrix.send(path, init);
    this.capabilities.activeCarrier = 'matrix';
    return response;
  }

  async request<T>(path: string, init?: MindroomRequestInit): Promise<T> {
    const response = await this.send(path, init);
    let body: unknown;
    try {
      const text = await response.text();
      body = text ? JSON.parse(text) : undefined;
    } catch {
      if (response.ok) throw new MindroomServerError(`MindRoom answered ${path} without JSON.`, 0);
    }
    if (!response.ok)
      throw new MindroomServerError(
        `MindRoom answered ${response.status} to ${path}.`,
        response.status,
        body
      );
    return body as T;
  }

  async sendNow(path: string, init: MindroomRequestInit): Promise<void> {
    if (this.disposed) return;
    validateMindroomPath(path);
    await (this.direct?.trySendNow(path, init) ?? this.matrix?.sendNow?.(path, init));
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
      directOrigin ? clientSessions(mx, directOrigin) : undefined
    );
  transports.set(key, transport);
  return transport;
};

export const directMindroomTransport = (mx: MatrixClient, origin?: string) =>
  isDirectOriginEligible(origin) ? mindroomTransport(mx, { directOrigin: origin }) : undefined;

export { disposeMindroomTransports, flushMindroomBeforeRevoke } from './mindroomTransportLifecycle';
