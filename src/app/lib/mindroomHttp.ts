import { abortDeadline } from './combineAbortSignals';
import { isMindroomRead } from './isMindroomRead';
import {
  cancelled,
  isMindroomAbort,
  MindroomServerError,
  untilAborted,
} from './mindroomRequestError';

export { isMindroomRead };

export const DEFAULT_TIMEOUT_MS = 30_000;
export const STATUS_READ_TIMEOUTS = { directTimeoutMs: 8_000, timeoutMs: DEFAULT_TIMEOUT_MS };

/** Optional authority for one caller of a shared transport, checked just before dispatch. */
export type DispatchAuthority = () => boolean;

export const assertDispatchAuthorized = (authorize?: DispatchAuthority) => {
  if (authorize && !authorize()) throw cancelled();
};

export type MindroomCarrierKind = 'direct' | 'matrix';
export type MindroomRequestInit = RequestInit & {
  timeoutMs?: number;
  /** Override the direct attempt deadline for a buffered response, without shortening Matrix. */
  directTimeoutMs?: number;
  /** Bound waiting for the direct health probe across link changes, without shortening either carrier. */
  probeTimeoutMs?: number;
  /** Validated resource key for a GitHub read sent inside a proxy POST. */
  githubProxyReadPath?: string;
  /** Opt in to replay for stateless RPCs whose handler can safely run again across failover. */
  idempotent?: boolean;
  /** Use the carrier that owns an already-established resource, without failover. */
  carrier?: MindroomCarrierKind;
  /** Exact origin or authenticated Matrix agent that owns an established resource. */
  targetKey?: string;
  /** Non-interactive read: pace uncached Matrix discovery and let other queued requests go first. */
  background?: boolean;
  /** Skip a backed-off direct-only route unless a pending recovery probe succeeds. */
  skipDirectWhenDown?: boolean;
};

export const isMindroomReadRequest = (init: MindroomRequestInit): boolean =>
  isMindroomRead(init.method) || Boolean(init.githubProxyReadPath);

export const isMindroomReplayable = (init: MindroomRequestInit): boolean =>
  isMindroomReadRequest(init) || Boolean(init.idempotent);

export type MindroomCarrier = {
  readonly hasPeer?: boolean;
  readonly peerEpoch?: string;
  readonly advertised?: boolean;
  update?(target: MatrixHttpTargetSpec): void;
  /** Authenticate a peer without dispatching an HTTP request. */
  discover?(signal?: AbortSignal, background?: boolean): Promise<void>;
  send(path: string, init?: MindroomRequestInit, authorize?: DispatchAuthority): Promise<Response>;
  sendNow?(path: string, init: MindroomRequestInit): Promise<void>;
  dispose?(): void;
};
export type MindroomFetch = Pick<MindroomCarrier, 'send'> & {
  /** Parse a buffered response without side effects; a replayable request may fail over if the body cannot be read. */
  withResponse?<T>(
    path: string,
    init: MindroomRequestInit,
    consume: (response: Response) => Promise<T> | T
  ): Promise<T>;
};
/** A successful HTTP response whose body could not be read from the connection. */
export class MindroomBodyReadError extends MindroomServerError {
  constructor() {
    super('MindRoom response body could not be read.', 0);
  }
}

/** Isolate body I/O from JSON parsing and application validation. */
export const readMindroomBody = async (response: Response): Promise<string> => {
  const readable = !response.bodyUsed && !response.body?.locked;
  try {
    return await response.text();
  } catch (error) {
    if (response.ok && readable && error instanceof TypeError) throw new MindroomBodyReadError();
    throw error;
  }
};

export const readMindroomJson = async (response: Response): Promise<unknown> =>
  JSON.parse(await readMindroomBody(response));

/** Parses `Retry-After` as delay seconds or an HTTP date into milliseconds from now. */
export const readRetryAfterMs = (value: string | null): number | undefined => {
  if (!value) return undefined;
  const trimmed = value.trim();
  if (/^\d+$/.test(trimmed)) return Number(trimmed) * 1000;
  const date = Date.parse(trimmed);
  return Number.isNaN(date) ? undefined : Math.max(0, date - Date.now());
};

export const readMindroomRefusal = async (response: Response, fallbackMessage: string) => {
  let message = fallbackMessage;
  let code: string | undefined;
  try {
    const body = (await readMindroomJson(response)) as {
      error?: unknown;
      detail?: unknown;
      code?: unknown;
    };
    const text = body.error ?? body.detail;
    if (typeof text === 'string' && text.trim()) message = text.trim().slice(0, 300);
    if (typeof body.code === 'string') code = body.code;
  } catch (error) {
    if (isMindroomAbort(error)) throw error;
    // Not JSON: the status says enough.
  }
  return { message, code, retryAfterMs: readRetryAfterMs(response.headers.get('Retry-After')) };
};

/** A bare route needs its own deadline; buffered transports own their carrier attempts. */
export const readMindroomResponse = async <T>(
  route: MindroomFetch,
  path: string,
  init: MindroomRequestInit,
  consume: (response: Response) => Promise<T> | T
): Promise<T> => {
  if (route.withResponse) return route.withResponse(path, init, consume);
  const timeoutMs =
    (init.carrier === 'matrix' ? undefined : init.directTimeoutMs) ?? init.timeoutMs;
  if (timeoutMs === undefined || !Number.isFinite(timeoutMs))
    return route.send(path, init).then(consume);
  const { signal, expired, stop } = abortDeadline(timeoutMs, init.signal);
  let response: Response | undefined;
  try {
    response = await route.send(path, { ...init, signal });
    if (signal.aborted) throw cancelled();
    return await untilAborted(Promise.resolve(consume(response)), signal);
  } catch (error) {
    if (!expired() || init.signal?.aborted) throw error;
    if (response && !response.ok) {
      throw new MindroomServerError(
        `MindRoom answered ${response.status} to ${path}.`,
        response.status
      );
    }
    throw new MindroomServerError('MindRoom request timed out.', 0, undefined, {
      outcomeUnknown: !isMindroomReplayable(init),
    });
  } finally {
    stop();
  }
};

export type MatrixDevicePin = {
  user_id: string;
  device_id: string;
  ed25519: string;
  curve25519: string;
};

export type MatrixHttpTargetSpec = { advertised?: boolean } & (
  | { scope: 'room'; roomId: string; hintedDeviceIds?: ReadonlyMap<string, string>; pinned?: never }
  | {
      scope: 'agent';
      roomId: string;
      agentUserId: string;
      hintedDeviceId?: string;
      /** Only these verified devices may answer, and each request leaves once, inline. */
      pinned?: {
        /** Read the current pins again at every check. */
        pins: () => readonly MatrixDevicePin[];
        /** Runs just before the one send, after the last check. Throwing stops it. */
        beforeDispatch: () => void;
      };
    }
);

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

/** Provenance belongs to the response, not to the last request on a shared transport. */
export const responseTargetKeys = new WeakMap<Response, string>();

export const pinnedMatrixTarget = (key: string | undefined) => {
  if (!key?.startsWith('matrix-peer:')) return undefined;
  const [, room, agent, extra] = key.split(':');
  if (!room || !agent || extra !== undefined) return undefined;
  try {
    const roomId = decodeURIComponent(room);
    const agentUserId = decodeURIComponent(agent);
    if (key === matrixPeerKey(roomId, agentUserId))
      return { scope: 'agent' as const, roomId, agentUserId };
  } catch {
    // A malformed journal key is not a recovery target.
  }
  return undefined;
};
