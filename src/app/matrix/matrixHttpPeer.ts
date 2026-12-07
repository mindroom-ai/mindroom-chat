import { ClientEvent, type MatrixClient } from 'matrix-js-sdk';
import type { ReceivedToDeviceMessage } from 'matrix-js-sdk/lib/sync-accumulator';
import { MindroomServerError, untilAborted } from '../lib/mindroomRequestError';
import type { MatrixHttpTargetSpec } from '../lib/mindroomHttp';
import { isRecord } from '../lib/isRecord';
import { abortableDelay } from '../lib/waitForScheduledWork';
import {
  isCurrentModelRuntime,
  joinedModelCandidates,
  parseOlmToDeviceResponse,
  signedModelDevices,
  type ModelRuntime,
} from './runtimeDeviceTrust';
import {
  sendEncryptedToDeviceRequest,
  sendEncryptedToDeviceChunk,
  toDeviceRateLimitDelay,
} from './runtimeToDeviceTransport';
import {
  correlation,
  HELLO_TIMEOUT_MS,
  HTTP_HELLO_REQUEST_TYPE,
  HTTP_HELLO_RESPONSE_TYPE,
  HTTP_REQUEST_TYPE,
  HTTP_RESPONSE_TYPE,
  parseHttpResponse,
  type HttpRequest,
  parseHelloRequest,
  parseHelloResponse,
  type HelloResponse,
} from './matrixHttpProtocol';
import { httpDeadline } from './matrixHttpMedia';

export type HttpPeer = { runtime: ModelRuntime; hello: HelloResponse; clockOffset: number };
export const cannotReachPeer = () =>
  new MindroomServerError('No trusted MindRoom Matrix HTTP peer answered.', 0);

const candidates = (mx: MatrixClient, target: MatrixHttpTargetSpec) => {
  const room = mx.getRoom(target.roomId);
  const joined = room ? joinedModelCandidates(mx, room) : [];
  return target.scope === 'agent' ? joined.filter((id) => id === target.agentUserId) : joined;
};

export const currentHttpPeer = async (
  mx: MatrixClient,
  target: MatrixHttpTargetSpec,
  runtime: ModelRuntime
) =>
  candidates(mx, target).includes(runtime.userId) &&
  (await isCurrentModelRuntime(mx, runtime)) &&
  candidates(mx, target).includes(runtime.userId);

const waitForHttpReply = <T>(
  mx: MatrixClient,
  eventType: string,
  parse: (value: unknown) => T | undefined,
  devices: ModelRuntime[],
  signal: AbortSignal,
  match: (response: T) => boolean,
  send: () => Promise<unknown>
) => {
  signal.throwIfAborted();
  let onMessage: (message: ReceivedToDeviceMessage) => void;
  const result = new Promise<{ response: T; runtime: ModelRuntime }>((resolve, reject) => {
    onMessage = (message) => {
      const decoded = parseOlmToDeviceResponse(message, eventType, parse, {
        requireSenderDevice: true,
      });
      if (!decoded || !match(decoded.response)) return;
      const runtime = decoded.matchRuntime(devices);
      if (runtime) resolve({ response: decoded.response, runtime });
    };
    mx.on(ClientEvent.ReceivedToDeviceMessage, onMessage);
    void send().catch(reject);
  });
  return untilAborted(result, signal).finally(() =>
    mx.removeListener(ClientEvent.ReceivedToDeviceMessage, onMessage)
  );
};

export const discoverHttpPeer = async (
  mx: MatrixClient,
  target: MatrixHttpTargetSpec,
  stop: AbortSignal
): Promise<HttpPeer> => {
  const request = { ...correlation(), scope: target.scope, room_id: target.roomId };
  if (!parseHelloRequest(request)) throw cannotReachPeer();
  const deadline = httpDeadline(HELLO_TIMEOUT_MS, stop);
  const finished = new AbortController();
  const signal = AbortSignal.any([deadline.signal, finished.signal]);
  try {
    const devices = await untilAborted(signedModelDevices(mx, candidates(mx, target)), signal);
    const eligible = candidates(mx, target);
    const active = devices.filter((device) => eligible.includes(device.userId));
    if (!active.length) throw cannotReachPeer();
    const hinted = (device: ModelRuntime) =>
      device.deviceId ===
      (target.scope === 'agent'
        ? target.hintedDeviceId
        : target.hintedDeviceIds?.get(device.userId));
    const first = active.filter(hinted);
    const remaining = active.filter((device) => !hinted(device));
    const probe = (peers: ModelRuntime[]) =>
      sendEncryptedToDeviceRequest(
        mx,
        HTTP_HELLO_REQUEST_TYPE,
        peers,
        request,
        signal,
        () => signal.aborted,
        undefined,
        undefined,
        (userId) => candidates(mx, target).includes(userId)
      );
    const { response, runtime } = await waitForHttpReply(
      mx,
      HTTP_HELLO_RESPONSE_TYPE,
      parseHelloResponse,
      active,
      signal,
      (hello) => hello.request_id === request.request_id,
      async () => {
        const preferred = first.length ? probe(first) : undefined;
        if (preferred && remaining.length) await abortableDelay(250, signal);
        if (!signal.aborted && remaining.length) await probe(remaining);
        await preferred;
      }
    );
    const clockOffset = response.server_time_ms - Date.now();
    if (!(await untilAborted(currentHttpPeer(mx, target, runtime), signal)))
      throw cannotReachPeer();
    return { runtime, hello: response, clockOffset };
  } catch {
    if (stop.aborted) stop.throwIfAborted();
    throw cannotReachPeer();
  } finally {
    finished.abort();
    deadline.stop();
  }
};

/** Encrypt once; a homeserver's explicit rate limit is the only safe retransmit. */
export const dispatchHttpRequest = async (
  mx: MatrixClient,
  { runtime, hello }: HttpPeer,
  envelope: HttpRequest,
  signal: AbortSignal,
  checkPeer: () => Promise<void>,
  markAmbiguous: (sent: boolean) => void
) => {
  const crypto = mx.getCrypto();
  if (!crypto) throw cannotReachPeer();
  const encrypted = await untilAborted(
    crypto.encryptToDeviceMessages(HTTP_REQUEST_TYPE, [runtime], envelope),
    signal
  );
  const [chunk] = encrypted.batch;
  if (
    encrypted.eventType !== 'm.room.encrypted' ||
    encrypted.batch.length !== 1 ||
    !chunk ||
    chunk.userId !== runtime.userId ||
    chunk.deviceId !== runtime.deviceId ||
    chunk.payload.algorithm !== 'm.olm.v1.curve25519-aes-sha2' ||
    !isRecord(chunk.payload.ciphertext) ||
    !Object.hasOwn(chunk.payload.ciphertext, runtime.curveKey)
  )
    throw cannotReachPeer();
  const txnId = mx.makeTxnId();
  const { response } = await waitForHttpReply(
    mx,
    HTTP_RESPONSE_TYPE,
    (value) => parseHttpResponse(value, hello.capabilities, envelope.method),
    [runtime],
    signal,
    (reply) =>
      reply.requestId === envelope.request_id &&
      (reply.epoch === hello.epoch || reply.error?.code === 'epoch_mismatch'),
    async () => {
      for (let attempt = 1; ; attempt += 1) {
        await checkPeer();
        signal.throwIfAborted();
        markAmbiguous(true);
        try {
          await sendEncryptedToDeviceChunk(mx, [chunk], txnId);
          return;
        } catch (error) {
          const delay = toDeviceRateLimitDelay(error, attempt);
          if (delay === undefined) throw error;
          markAmbiguous(false);
          await abortableDelay(delay, signal);
        }
      }
    }
  );
  return response;
};

// The backend budget is per device. Share the FIFO across rooms, without sharing hello election:
// a peer that answered as steward in one room need not be the steward in any other room.
const peerQueues = new WeakMap<
  MatrixClient,
  Map<string, { active: number; waiters: Set<() => void> }>
>();
export const withHttpPeerSlot = async <T>(
  mx: MatrixClient,
  id: string,
  signal: AbortSignal,
  run: () => Promise<T>
) => {
  signal.throwIfAborted();
  const peers =
    peerQueues.get(mx) ?? new Map<string, { active: number; waiters: Set<() => void> }>();
  peerQueues.set(mx, peers);
  const queue = peers.get(id) ?? { active: 0, waiters: new Set<() => void>() };
  peers.set(id, queue);
  if (queue.active === 4) {
    await new Promise<void>((resolve, reject) => {
      const onAbort = () => {
        queue.waiters.delete(wake);
        reject(signal.reason);
      };
      const wake = () => {
        signal.removeEventListener('abort', onAbort);
        resolve();
      };
      queue.waiters.add(wake);
      signal.addEventListener('abort', onAbort, { once: true });
    });
  } else queue.active += 1;
  try {
    signal.throwIfAborted();
    return await run();
  } finally {
    const next = queue.waiters.values().next().value;
    if (next) {
      queue.waiters.delete(next);
      next();
    } else if (--queue.active === 0) peers.delete(id);
  }
};
