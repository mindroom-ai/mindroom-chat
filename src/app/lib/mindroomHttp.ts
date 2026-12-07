import { MindroomServerError } from './mindroomRequestError';

export type MindroomTransportCapabilities = {
  http: boolean;
  directHttp: boolean;
  websockets: boolean;
  directToken: boolean;
  mxcSidecar: boolean;
  activeCarrier: 'direct' | 'matrix' | 'unknown';
};
export type MindroomCarrierKind = 'direct' | 'matrix';
export type MindroomRequestInit = RequestInit & {
  timeoutMs?: number;
  /** Use the carrier that owns an already-established resource, without failover. */
  carrier?: MindroomCarrierKind;
  /** Pace uncached Matrix discovery for non-interactive account-wide reads. */
  background?: boolean;
};
export type MindroomCarrier = {
  readonly kind: MindroomCarrierKind;
  readonly mxcSidecar?: boolean;
  update?(target: MatrixHttpTargetSpec): void;
  send(path: string, init?: MindroomRequestInit): Promise<Response>;
  sendNow?(path: string, init: MindroomRequestInit): Promise<void>;
  dispose?(): void;
};
export type MindroomFetch = Pick<MindroomCarrier, 'send'> & {
  /** Consume a buffered response inside the attempt deadline. Use the MindRoom body readers. */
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

/** Let buffered callers share the attempt deadline, while still accepting direct ClientSessions. */
export const readMindroomResponse = <T>(
  route: MindroomFetch,
  path: string,
  init: MindroomRequestInit,
  consume: (response: Response) => Promise<T> | T
): Promise<T> =>
  route.withResponse
    ? route.withResponse(path, init, consume)
    : route.send(path, init).then(consume);

export type MatrixHttpTargetSpec =
  | { scope: 'room'; roomId: string; hintedDeviceIds?: ReadonlyMap<string, string> }
  | { scope: 'agent'; roomId: string; agentUserId: string; hintedDeviceId?: string };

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

export const responseCarrier = (response: Response): MindroomCarrierKind | undefined => {
  const key = responseTargetKeys.get(response);
  return key === undefined ? undefined : key.startsWith('matrix-peer:') ? 'matrix' : 'direct';
};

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
