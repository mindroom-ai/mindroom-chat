import { ClientEvent, EventType, MatrixError, type MatrixClient } from 'matrix-js-sdk';
import type { ReceivedToDeviceMessage } from 'matrix-js-sdk/lib/sync-accumulator';
import { abortDeadline, combineAbortSignals } from '../lib/combineAbortSignals';
import {
  MatrixHttpDiscoveryError,
  MindroomServerError,
  untilAborted,
} from '../lib/mindroomRequestError';
import type { MatrixHttpTargetSpec } from '../lib/mindroomHttp';
import { isRecord } from '../lib/isRecord';
import { abortableDelay } from '../lib/waitForScheduledWork';
import { isClientDeactivated, onClientDeactivate } from './client/closeClient';
import { refreshStaleMembers } from './client/roomMemberGaps';
import { ErrorCode } from './cs-errorcode';
import { parsePowerLevels, readPowerLevel } from './protocol/powerLevels';
import { readRoomCreators } from './protocol/roomCreators';
import {
  isCurrentModelRuntime,
  joinedModelCandidates,
  matchesLiveDevicePin,
  modelRuntime,
  parseOlmToDeviceResponse,
  signedModelDevices,
  type ModelRuntime,
} from './runtimeDeviceTrust';
import {
  sendEncryptedToDeviceRequest,
  sendEncryptedToDeviceOnce,
  toDeviceRateLimitDelay,
} from './runtimeToDeviceTransport';
import {
  correlation,
  HELLO_TIMEOUT_MS,
  HTTP_CANCEL_TYPE,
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

export type HttpPeer = { runtime: ModelRuntime; hello: HelloResponse; clockOffset: number };
const refusedEpochs = new WeakMap<MatrixClient, Set<string>>();
export const refusedHttpEpochs = (mx: MatrixClient) => {
  const epochs = refusedEpochs.get(mx) ?? new Set<string>();
  refusedEpochs.set(mx, epochs);
  return epochs;
};

export const cannotReachPeer = () =>
  new MindroomServerError('No trusted MindRoom Matrix HTTP peer answered.', 0);

const candidates = (mx: MatrixClient, target: MatrixHttpTargetSpec) => {
  const room = mx.getRoom(target.roomId);
  const joined = room ? joinedModelCandidates(mx, room) : [];
  return target.scope === 'agent' ? joined.filter((id) => id === target.agentUserId) : joined;
};

export const hintedHttpDeviceId = (target: MatrixHttpTargetSpec, userId: string) =>
  target.scope === 'agent' ? target.hintedDeviceId : target.hintedDeviceIds?.get(userId);

export const currentHttpPeer = async (
  mx: MatrixClient,
  target: MatrixHttpTargetSpec,
  runtime: ModelRuntime
) => {
  const joined = () => candidates(mx, target).includes(runtime.userId);
  if (!joined()) return false;
  const { pinned } = target;
  if (!pinned) return (await isCurrentModelRuntime(mx, runtime)) && joined();
  const currentPin = () =>
    pinned
      .pins()
      .find(
        (pin) =>
          pin.user_id === runtime.userId &&
          pin.device_id === runtime.deviceId &&
          pin.curve25519 === runtime.curveKey
      );
  const pin = currentPin();
  return (
    !!pin &&
    (await matchesLiveDevicePin(mx, pin)) &&
    currentPin()?.ed25519 === pin.ed25519 &&
    joined()
  );
};

const waitForHttpReply = <T>(
  mx: MatrixClient,
  eventType: string,
  parse: (value: unknown) => T | undefined,
  devices: ModelRuntime[],
  signal: AbortSignal,
  match: (response: T) => boolean,
  send: () => Promise<unknown>,
  onReply?: () => void
) => {
  signal.throwIfAborted();
  let onMessage: (message: ReceivedToDeviceMessage) => void;
  const result = new Promise<{ response: T; runtime: ModelRuntime }>((resolve, reject) => {
    onMessage = (message) => {
      if (signal.aborted) return;
      const decoded = parseOlmToDeviceResponse(message, eventType, parse, {
        requireSenderDevice: true,
      });
      if (!decoded || !match(decoded.response)) return;
      const runtime = decoded.matchRuntime(devices);
      if (!runtime) return;
      onReply?.();
      resolve({ response: decoded.response, runtime });
    };
    mx.on(ClientEvent.ReceivedToDeviceMessage, onMessage);
    void send().catch(reject);
  });
  return untilAborted(result, signal).finally(() =>
    mx.removeListener(ClientEvent.ReceivedToDeviceMessage, onMessage)
  );
};

// The backend counts hellos per account across all of a deployment's bots. Reserve headroom
// for foreground traffic, even when one room's election fans out to several signed devices.
const HELLO_WINDOW_MS = 10_000;
const BACKGROUND_HELLO_LIMIT = 12;
// With responsive stewards, 3 s means at most 12 hellos per 10 s across three tabs, leaving 4 for clicks.
const BACKGROUND_HELLO_SPACING_MS = 3_000;
const backgroundHellos = new WeakMap<MatrixClient, { nextAt: number; sentAt: number[] }>();
const backgroundHelloBudget = (mx: MatrixClient, now: number) => {
  const budget = backgroundHellos.get(mx) ?? { nextAt: now, sentAt: [] };
  budget.sentAt = budget.sentAt.filter((time) => time + HELLO_WINDOW_MS > now);
  backgroundHellos.set(mx, budget);
  return budget;
};

const waitForBackgroundHello = async (mx: MatrixClient, signal: AbortSignal) => {
  for (;;) {
    signal.throwIfAborted();
    const now = Date.now();
    const budget = backgroundHelloBudget(mx, now);
    const { nextAt, sentAt } = budget;
    // Start a fresh discovery only when there is space for a first send and bootstrap retries.
    const mustExpire = sentAt.length + 3 - BACKGROUND_HELLO_LIMIT;
    const freesCapacityAt = sentAt[mustExpire - 1];
    const wait =
      Math.max(nextAt, freesCapacityAt === undefined ? now : freesCapacityAt + HELLO_WINDOW_MS) -
      now;
    if (wait <= 0) {
      budget.nextAt = now + BACKGROUND_HELLO_SPACING_MS;
      return BACKGROUND_HELLO_LIMIT - sentAt.length;
    }
    await abortableDelay(wait, signal);
  }
};

const admitBackgroundHellos = (mx: MatrixClient, wanted: number) => {
  const now = Date.now();
  const { sentAt } = backgroundHelloBudget(mx, now);
  const count = Math.min(wanted, BACKGROUND_HELLO_LIMIT - sentAt.length);
  for (let i = 0; i < count; i += 1) sentAt.push(now);
  return count;
};

const withinHelloWindow = async <T>(
  stop: AbortSignal,
  run: (signal: AbortSignal) => Promise<T>
) => {
  const finished = new AbortController();
  const deadline = abortDeadline(HELLO_TIMEOUT_MS, stop, finished.signal);
  try {
    return await run(deadline.signal);
  } finally {
    finished.abort();
    deadline.stop();
  }
};

export const discoverHttpPeer = async (
  mx: MatrixClient,
  target: MatrixHttpTargetSpec,
  caller: AbortSignal,
  backgroundPeer?: () => HttpPeer | undefined
): Promise<HttpPeer> => {
  const deactivation = new AbortController();
  const unregister = onClientDeactivate(mx, () => deactivation.abort());
  const { signal: stop, cleanup } = combineAbortSignals(caller, deactivation.signal);
  const devicesForRoom = async (signal: AbortSignal) => {
    signal.throwIfAborted();
    refreshStaleMembers(mx.getRoom(target.roomId));
    if (target.scope === 'agent' && target.pinned) {
      for (const pin of target.pinned.pins()) {
        if (pin.user_id !== target.agentUserId) continue;
        const runtime = modelRuntime(pin.user_id, pin.device_id, pin.curve25519);
        if (await untilAborted(currentHttpPeer(mx, target, runtime), signal))
          return { first: [runtime], remaining: [] };
      }
      throw cannotReachPeer();
    }
    const devices = await untilAborted(signedModelDevices(mx, candidates(mx, target)), signal);
    const eligible = candidates(mx, target);
    const active = devices.filter((device) => eligible.includes(device.userId));
    const hinted = (device: ModelRuntime) =>
      device.deviceId === hintedHttpDeviceId(target, device.userId);
    return { first: active.filter(hinted), remaining: active.filter((device) => !hinted(device)) };
  };

  const probe = async (first: ModelRuntime[], remaining: ModelRuntime[], signal: AbortSignal) => {
    const active = [...first, ...remaining];
    const request = { ...correlation(), scope: target.scope, room_id: target.roomId };
    if (!active.length || !parseHelloRequest(request)) throw cannotReachPeer();
    const send = async (peers: ModelRuntime[], delivered?: () => void) => {
      if (target.pinned) {
        const [runtime] = peers;
        if (!runtime) throw cannotReachPeer();
        const chunk = await encryptHttpToDevice(
          mx,
          HTTP_HELLO_REQUEST_TYPE,
          runtime,
          request,
          signal
        );
        if (!(await untilAborted(currentHttpPeer(mx, target, runtime), signal)))
          throw cannotReachPeer();
        return sendEncryptedToDeviceOnce(mx, chunk, mx.makeTxnId(), signal);
      }
      return sendEncryptedToDeviceRequest(
        mx,
        HTTP_HELLO_REQUEST_TYPE,
        peers,
        request,
        signal,
        () => signal.aborted || delivered !== undefined,
        undefined,
        delivered,
        {
          isEligible: (userId) => candidates(mx, target).includes(userId),
          admitRecipients: backgroundPeer ? (count) => admitBackgroundHellos(mx, count) : undefined,
        }
      );
    };
    const { response, runtime } = await waitForHttpReply(
      mx,
      HTTP_HELLO_RESPONSE_TYPE,
      parseHelloResponse,
      active,
      signal,
      (hello) => hello.request_id === request.request_id,
      async () => {
        if (backgroundPeer && first.length && remaining.length) {
          const delivered = await new Promise<boolean>((resolve, reject) => {
            void send(first, () => resolve(true)).then((sent) => resolve(sent === true), reject);
          });
          if (delivered) await abortableDelay(1_500, signal);
          await send(remaining);
          return;
        }
        const preferred = first.length ? send(first) : undefined;
        if (preferred && remaining.length) await abortableDelay(250, signal);
        if (!signal.aborted && remaining.length) await send(remaining);
        await preferred;
      }
    );
    const clockOffset = response.server_time_ms - Date.now();
    if (!(await untilAborted(currentHttpPeer(mx, target, runtime), signal)))
      throw cannotReachPeer();
    return { runtime, hello: response, clockOffset };
  };

  try {
    if (!backgroundPeer)
      return await withinHelloWindow(stop, async (signal) => {
        const { first, remaining } = await devicesForRoom(signal);
        return probe(first, remaining, signal);
      });

    const { first, remaining } = await withinHelloWindow(stop, devicesForRoom);
    const state = mx.getRoom(target.roomId)?.currentState;
    const create = state?.getStateEvents(EventType.RoomCreate, '');
    const creators = create && readRoomCreators(create.getWireContent(), create.getSender());
    const levels = parsePowerLevels(
      state?.getStateEvents(EventType.RoomPowerLevels, '')?.getWireContent()
    );
    const power = (id: string) => (creators?.has(id) ? Infinity : readPowerLevel.user(levels, id));
    const preferred = first.length ? first : remaining;
    preferred.sort(
      (a, b) =>
        power(b.userId) - power(a.userId) ||
        (a.userId < b.userId ? -1 : Number(a.userId > b.userId))
    );
    const pending = [...first, ...remaining];
    while (pending.length) {
      const peer = await withHttpPeerSlot(
        mx,
        'background-hello',
        stop,
        async () => {
          const cached = backgroundPeer();
          if (cached) return cached;
          const count = await waitForBackgroundHello(mx, stop);
          const answeredWhileQueued = backgroundPeer();
          if (answeredWhileQueued) return answeredWhileQueued;
          const batch = pending.splice(0, count);
          // Each batch gets its full reply window after admission. Do not restart from the
          // first recipients when the rest have to wait for the account's budget to refill.
          return withinHelloWindow(stop, (signal) =>
            probe(batch.slice(0, 1), batch.slice(1), signal)
          ).catch(() => {
            stop.throwIfAborted();
            return undefined;
          });
        },
        1
      );
      if (peer) return peer;
    }
    throw cannotReachPeer();
  } catch (error) {
    stop.throwIfAborted();
    if (target.pinned) throw pinnedRateLimitError(error) ?? error;
    throw new MatrixHttpDiscoveryError();
  } finally {
    unregister();
    cleanup();
  }
};

const encryptHttpToDevice = async (
  mx: MatrixClient,
  eventType: string,
  runtime: ModelRuntime,
  envelope: Record<string, unknown>,
  signal: AbortSignal
) => {
  const crypto = mx.getCrypto();
  if (!crypto) throw cannotReachPeer();
  const encrypted = await untilAborted(
    crypto.encryptToDeviceMessages(eventType, [runtime], envelope),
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
    !Object.hasOwn(chunk.payload.ciphertext, runtime.curveKey) ||
    Object.keys(chunk.payload.ciphertext).length !== 1
  )
    throw cannotReachPeer();
  return chunk;
};

export const cancelHttpRequest = (
  mx: MatrixClient,
  runtime: ModelRuntime,
  request: ReturnType<typeof correlation>,
  stop: AbortSignal
) => {
  if (isClientDeactivated(mx)) return;
  const deadline = abortDeadline(2_000, stop);
  return encryptHttpToDevice(mx, HTTP_CANCEL_TYPE, runtime, request, deadline.signal)
    .then((chunk) =>
      isClientDeactivated(mx)
        ? undefined
        : sendEncryptedToDeviceOnce(mx, chunk, mx.makeTxnId(), deadline.signal)
    )
    .catch(() => undefined)
    .finally(deadline.stop);
};

/** Only a definitive homeserver refusal leaves a pinned secret answer safe to retry. */
const pinnedRateLimitError = (error: unknown) =>
  error instanceof MatrixError &&
  error.httpStatus === 429 &&
  error.errcode === ErrorCode.M_LIMIT_EXCEEDED
    ? new MindroomServerError('The homeserver rate limited delivery.', 429)
    : undefined;

/** Encrypt once; only generic requests may retransmit on an explicit homeserver rate limit. */
export const dispatchHttpRequest = async (
  mx: MatrixClient,
  { runtime, hello }: HttpPeer,
  envelope: HttpRequest,
  signal: AbortSignal,
  checkPeer: () => Promise<void>,
  markAmbiguous: (sent: boolean) => void,
  markReplied: () => void,
  pinned?: { beforeDispatch: () => void }
) => {
  const chunk = await encryptHttpToDevice(mx, HTTP_REQUEST_TYPE, runtime, envelope, signal);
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
        pinned?.beforeDispatch();
        try {
          const sending = sendEncryptedToDeviceOnce(mx, chunk, txnId, signal);
          markAmbiguous(true);
          await sending;
          return;
        } catch (error) {
          if (pinned) {
            const limited = pinnedRateLimitError(error);
            if (limited) markAmbiguous(false);
            throw limited ?? error;
          }
          const delay = toDeviceRateLimitDelay(error, attempt);
          if (delay === undefined) throw error;
          markAmbiguous(false);
          await abortableDelay(delay, signal);
        }
      }
    },
    markReplied
  );
  return response;
};

type PeerQueue = { active: number; foreground: Set<() => void>; background: Set<() => void> };
const peerQueues = new WeakMap<MatrixClient, Map<string, PeerQueue>>();
export const withHttpPeerSlot = async <T>(
  mx: MatrixClient,
  id: string,
  signal: AbortSignal,
  run: () => Promise<T>,
  maxActive = 4,
  background = false
) => {
  signal.throwIfAborted();
  const peers = peerQueues.get(mx) ?? new Map<string, PeerQueue>();
  peerQueues.set(mx, peers);
  const queue: PeerQueue = peers.get(id) ?? {
    active: 0,
    foreground: new Set(),
    background: new Set(),
  };
  peers.set(id, queue);
  if (queue.active === maxActive) {
    const waiters = background ? queue.background : queue.foreground;
    await new Promise<void>((resolve, reject) => {
      const onAbort = () => {
        waiters.delete(wake);
        reject(signal.reason);
      };
      const wake = () => {
        signal.removeEventListener('abort', onAbort);
        resolve();
      };
      waiters.add(wake);
      signal.addEventListener('abort', onAbort, { once: true });
    });
  } else queue.active += 1;
  try {
    signal.throwIfAborted();
    return await run();
  } finally {
    const waiters = queue.foreground.size > 0 ? queue.foreground : queue.background;
    const next = waiters.values().next().value;
    if (next) {
      waiters.delete(next);
      next();
    } else if (--queue.active === 0) peers.delete(id);
  }
};
