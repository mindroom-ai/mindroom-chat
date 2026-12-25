import { useCallback, useEffect, useSyncExternalStore } from 'react';
import type { MatrixClient } from 'matrix-js-sdk';
import { abortDeadline } from '../lib/combineAbortSignals';
import { isRecord } from '../lib/isRecord';
import {
  assertDispatchAuthorized,
  DEFAULT_TIMEOUT_MS,
  type DispatchAuthority,
} from '../lib/mindroomHttp';
import { MindroomServerError, noAnswer, untilAborted } from '../lib/mindroomRequestError';
import {
  getSafeLocalStorage,
  getStorageItemSafe,
  removeStorageItemSafe,
  setStorageItemSafe,
} from '../lib/safeLocalStorage';
import { isClientDeactivated, onClientDeactivate } from '../matrix/client/closeClient';
import {
  secretRequestPath,
  type SecretKeep,
  type SecretRequest,
} from '../matrix/protocol/secretRequest';
import { secretAnswerStorageKey } from '../preferences/accountStorageKeys';
import { clientSessions, type ClientSessions } from './clientSessions';
import {
  CLIENT_SESSION_HEALTH_PATH,
  isGatewayError,
  notifyDirectOriginRecovered,
  PROBE_TIMEOUT_MS,
} from './mindroomTransportLifecycle';
import { readSecretRequestPins } from './secretRequestPins';

/** No request body or client-session token is sent by the reachability check. */
const directReachable = async (sessions: ClientSessions, stop: AbortSignal) => {
  const deadline = abortDeadline(PROBE_TIMEOUT_MS, stop);
  try {
    // An old deployment may not have the health route, so the probe need not return 200.
    const response = await sessions.probe(CLIENT_SESSION_HEALTH_PATH, {
      method: 'GET',
      redirect: 'manual',
      signal: deadline.signal,
    });
    void response.body?.cancel().catch(() => undefined);
    const { status } = response;
    if (response.type === 'opaqueredirect' || (status >= 300 && status < 400))
      throw new MindroomServerError('MindRoom redirected the reachability check.', 403);
    if (status === 401 || status === 403)
      throw new MindroomServerError('MindRoom refused direct access.', status);
    return !isGatewayError(status);
  } catch (error) {
    stop.throwIfAborted();
    if (error instanceof MindroomServerError && error.status === 0) return false;
    throw error;
  } finally {
    deadline.stop();
  }
};

const unknownAnswer = () =>
  new MindroomServerError('The server did not confirm the answer.', 0, undefined, {
    outcomeUnknown: true,
  });

export class SecretRequestPinsMissingError extends MindroomServerError {
  constructor() {
    super('No current HTTPS pins for this agent.', 0);
  }
}

const pendingKey = (viewer: string, roomId: string, requestId: string) =>
  secretAnswerStorageKey(viewer, secretRequestPath(roomId, requestId));
const readMarker = (key: string) => {
  const value = getStorageItemSafe(getSafeLocalStorage(), key);
  if (value === 'saved' || value === 'declined' || value === 'inactive') return value;
  // A legacy or unrecognized marker is still a lock.
  return value === null ? undefined : 'unknown';
};
const changes = new EventTarget();
const changed = (key: string) => changes.dispatchEvent(new Event(key));
const inFlight = new WeakMap<MatrixClient, Set<string>>();

export const isSecretAnswerUnconfirmed = (viewer: string, roomId: string, requestId: string) =>
  readMarker(pendingKey(viewer, roomId, requestId)) === 'unknown';

/** Only an agent edit (not the locally elapsed deadline) clears a receipt's marker. */
export const useClearSecretAnswerOnReceipt = (
  viewer: string | null | undefined,
  roomId: string | undefined,
  { requestId, requesterId, status }: SecretRequest
) => {
  useEffect(() => {
    if (!roomId || viewer !== requesterId || status === 'pending') return;
    const key = pendingKey(viewer, roomId, requestId);
    if (readMarker(key) && removeStorageItemSafe(getSafeLocalStorage(), key)) changed(key);
  }, [viewer, roomId, requestId, requesterId, status]);
};

/** A live attempt owns the busy state, then the account's marker owns the provisional receipt. */
export const useSecretAnswerPendingState = (
  mx: MatrixClient,
  viewer: string | null,
  roomId: string,
  requestId: string
) => {
  const key = viewer && pendingKey(viewer, roomId, requestId);
  const subscribe = useCallback(
    (onChange: () => void) => {
      if (!key) return () => undefined;
      const onStorage = ({ key: storedKey }: StorageEvent) => {
        if (storedKey === null || storedKey === key) onChange();
      };
      changes.addEventListener(key, onChange);
      window.addEventListener('storage', onStorage);
      return () => {
        changes.removeEventListener(key, onChange);
        window.removeEventListener('storage', onStorage);
      };
    },
    [key]
  );
  const snapshot = () => {
    if (!key) return undefined;
    if (inFlight.get(mx)?.has(key)) return 'sending';
    return readMarker(key);
  };
  return useSyncExternalStore(subscribe, snapshot, () => undefined);
};

const classifyAnswer = async (response: Response, signal: AbortSignal) => {
  const { status } = response;
  if (status >= 500 || (response.ok && status !== 204)) throw unknownAnswer();
  const body: unknown =
    status === 403 || status === 404 || status === 422
      ? await untilAborted(response.json(), signal).catch(() => undefined)
      : undefined;
  return {
    status,
    detail: isRecord(body) && typeof body.detail === 'string' ? body.detail : undefined,
  };
};

const sendDirect = async (
  sessions: ClientSessions,
  path: string,
  body: string,
  allowed: DispatchAuthority,
  signal: AbortSignal,
  beforeDispatch: () => void
) => {
  const deadline = abortDeadline(DEFAULT_TIMEOUT_MS, signal);
  let dispatched = false;
  try {
    const response = await sessions.send(
      path,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body,
        signal: deadline.signal,
      },
      undefined,
      allowed,
      {
        retryUnauthorized: false,
        beforeDispatch: () => {
          beforeDispatch();
          dispatched = true;
        },
      }
    );
    return await classifyAnswer(response, deadline.signal);
  } catch (error) {
    if (dispatched) throw unknownAnswer();
    throw error;
  } finally {
    deadline.stop();
  }
};

/** Only unreachability before the POST permits using Matrix. Returns text only for refusals. */
export const sendSecretRequestAnswer = async (
  mx: MatrixClient,
  origin: string,
  roomId: string,
  agentUserId: string,
  request: Pick<SecretRequest, 'requestId' | 'requesterId' | 'expiresAt'>,
  answer: { decline: true } | { secret: string; keep?: SecretKeep },
  authorize: DispatchAuthority
) => {
  const path = secretRequestPath(roomId, request.requestId);
  const body = JSON.stringify(answer);
  const viewer = mx.getUserId();
  if (!viewer || viewer !== request.requesterId) throw noAnswer('Not the requester.');
  const storage = getSafeLocalStorage();
  const key = pendingKey(viewer, roomId, request.requestId);
  const read = () => getStorageItemSafe(storage, key);
  const attempts = inFlight.get(mx) ?? new Set<string>();
  if (attempts.has(key)) throw noAnswer('An answer is already being sent.');
  if (read() !== null) throw unknownAnswer();
  inFlight.set(mx, attempts);
  attempts.add(key);
  changed(key);
  const deactivate = new AbortController();
  const unregister = onClientDeactivate(mx, () => deactivate.abort());
  const { signal } = deactivate;
  const allowed = () =>
    !signal.aborted && !isClientDeactivated(mx) && request.expiresAt > Date.now() && authorize();
  let clearMarker = false;
  const beforeDispatch = () => {
    assertDispatchAuthorized(allowed);
    if (read() !== null) throw unknownAnswer();
    // A reload can interrupt the request before any response handler runs.
    if (!setStorageItemSafe(storage, key, 'unknown'))
      throw noAnswer('Could not mark the answer pending.');
    clearMarker = true;
    changed(key);
  };
  const sendOffline = async () => {
    assertDispatchAuthorized(allowed);
    if (!origin.startsWith('https:')) throw noAnswer('Direct MindRoom server is unreachable.');
    const currentPins = () => readSecretRequestPins(viewer, origin);
    const pins = currentPins().filter((pin) => pin.user_id === agentUserId);
    if (!pins.length) throw new SecretRequestPinsMissingError();
    const { sendPinnedSecretRequest } = await import('../matrix/pinnedSecretRequest');
    return sendPinnedSecretRequest(
      mx,
      roomId,
      agentUserId,
      request.requestId,
      body,
      pins,
      (pin) =>
        allowed() &&
        currentPins().some(
          (current) =>
            current.user_id === pin.user_id &&
            current.device_id === pin.device_id &&
            current.ed25519 === pin.ed25519 &&
            current.curve25519 === pin.curve25519
        ),
      signal,
      beforeDispatch
    );
  };
  try {
    assertDispatchAuthorized(allowed);
    const sessions = clientSessions(mx, origin);
    const reachable = await directReachable(sessions, signal);
    assertDispatchAuthorized(allowed);
    const { status, detail } = reachable
      ? await sendDirect(sessions, path, body, allowed, signal, beforeDispatch)
      : await classifyAnswer(await sendOffline(), signal);
    const inactive = status === 404 && detail === 'This request is no longer active.';
    const confirmed =
      status === 204
        ? 'decline' in answer
          ? 'declined'
          : 'saved'
        : inactive
          ? 'inactive'
          : undefined;
    if (!confirmed)
      return status === 403 || status === 422 ? (detail?.trim().slice(0, 300) ?? '') : '';
    if (reachable && status === 204 && origin.startsWith('https:'))
      notifyDirectOriginRecovered(mx, origin);
    // An edit or sign-out may already have removed the lock while the write was in flight.
    if (clearMarker && !isClientDeactivated(mx) && read() === 'unknown') {
      if (!setStorageItemSafe(storage, key, confirmed)) throw unknownAnswer();
    }
    clearMarker = false;
    return undefined;
  } catch (error) {
    if (error instanceof MindroomServerError && error.outcomeUnknown) clearMarker = false;
    throw error;
  } finally {
    if (clearMarker && !isClientDeactivated(mx) && read() === 'unknown')
      removeStorageItemSafe(storage, key);
    unregister();
    attempts.delete(key);
    changed(key);
  }
};
