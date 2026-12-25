import type { MatrixClient } from 'matrix-js-sdk';
import { abortDeadline } from '../lib/combineAbortSignals';
import {
  assertDispatchAuthorized,
  DEFAULT_TIMEOUT_MS,
  type DispatchAuthority,
} from '../lib/mindroomHttp';
import { isMindroomAbort, MindroomServerError, noAnswer } from '../lib/mindroomRequestError';
import {
  getSafeLocalStorage,
  getStorageItemSafe,
  removeStorageItemSafe,
  setStorageItemSafe,
} from '../lib/safeLocalStorage';
import { isClientDeactivated, onClientDeactivate } from '../matrix/client/closeClient';
import { secretRequestPath, type SecretRequest } from '../matrix/protocol/secretRequest';
import { secretAnswerStorageKey } from '../preferences/accountStorageKeys';
import { ClientSessionOpenIdRefusal, clientSessions, type ClientSessions } from './clientSessions';
import {
  CLIENT_SESSION_HEALTH_PATH,
  isGatewayError,
  PROBE_TIMEOUT_MS,
} from './mindroomTransportLifecycle';
import { readSecretRequestPins } from './secretRequestPins';

/** No request body or client-session token is sent by the reachability check. */
const directReachable = async (sessions: ClientSessions, stop: AbortSignal) => {
  const deadline = abortDeadline(PROBE_TIMEOUT_MS, stop);
  try {
    // An old deployment may not have the health route. A response still proves we can reach it.
    // A redirect counts as reachable, but never follow it, either here or on the write.
    const response = await sessions.probe(CLIENT_SESSION_HEALTH_PATH, {
      method: 'GET',
      redirect: 'manual',
      signal: deadline.signal,
    });
    void response.body?.cancel().catch(() => undefined);
    if (response.status === 401 || response.status === 403)
      throw new MindroomServerError('MindRoom refused direct access.', response.status);
    return !isGatewayError(response.status);
  } catch (error) {
    stop.throwIfAborted();
    if (deadline.expired() || (error instanceof MindroomServerError && error.status === 0))
      return false;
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

export const isSecretAnswerUnconfirmed = (viewer: string, roomId: string, requestId: string) =>
  getStorageItemSafe(
    getSafeLocalStorage(),
    secretAnswerStorageKey(viewer, secretRequestPath(roomId, requestId))
  ) !== null;

export const clearSecretAnswerUnconfirmed = (viewer: string, roomId: string, requestId: string) =>
  removeStorageItemSafe(
    getSafeLocalStorage(),
    secretAnswerStorageKey(viewer, secretRequestPath(roomId, requestId))
  );

const sendDirect = async (
  sessions: ClientSessions,
  path: string,
  body: string,
  allowed: DispatchAuthority,
  signal: AbortSignal,
  beforeDispatch: () => void
) => {
  const deadline = abortDeadline(DEFAULT_TIMEOUT_MS, signal);
  let awaitingResponse = false;
  let signInFailed = false;
  try {
    return await sessions.send(
      path,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body,
        redirect: 'error',
        signal: deadline.signal,
      },
      () => {
        signInFailed = true;
      },
      allowed,
      {
        retryUnauthorized: false,
        awaitingResponse: (waiting) => {
          if (waiting) beforeDispatch();
          awaitingResponse = waiting;
        },
      }
    );
  } catch (error) {
    if (awaitingResponse) throw unknownAnswer();
    // The session exchange is separate from the secret POST and can fail after a healthy probe.
    if (
      signInFailed &&
      sessions.apiUrl.startsWith('https:') &&
      !signal.aborted &&
      error instanceof MindroomServerError &&
      !(error instanceof ClientSessionOpenIdRefusal) &&
      !isMindroomAbort(error) &&
      (error.status === 0 || isGatewayError(error.status))
    )
      return undefined;
    throw error;
  } finally {
    deadline.stop();
  }
};

/** Only unreachability before attempting the POST permits crossing to Matrix. */
export const sendSecretRequestAnswer = async (
  mx: MatrixClient,
  origin: string,
  roomId: string,
  agentUserId: string,
  request: Pick<SecretRequest, 'requestId' | 'requesterId' | 'expiresAt'>,
  body: string,
  authorize: DispatchAuthority
) => {
  const path = secretRequestPath(roomId, request.requestId);
  const viewer = mx.getUserId();
  if (!viewer || viewer !== request.requesterId) throw noAnswer('Not the requester.');
  const storage = getSafeLocalStorage();
  const key = secretAnswerStorageKey(viewer, path);
  const checkUnconfirmed = () => {
    if (getStorageItemSafe(storage, key) !== null) throw unknownAnswer();
  };
  checkUnconfirmed();
  const deactivate = new AbortController();
  const unregister = onClientDeactivate(mx, () => deactivate.abort());
  const { signal } = deactivate;
  const allowed = () =>
    !signal.aborted && !isClientDeactivated(mx) && request.expiresAt > Date.now() && authorize();
  let release: (() => void) | undefined;
  const beforeDispatch = () => {
    assertDispatchAuthorized(allowed);
    checkUnconfirmed();
    // A reload can interrupt the request before any response handler runs.
    if (!setStorageItemSafe(storage, key, '1'))
      throw noAnswer('Could not mark the answer pending.');
    release = () => removeStorageItemSafe(storage, key);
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
    const direct = reachable
      ? await sendDirect(sessions, path, body, allowed, signal, beforeDispatch)
      : undefined;
    const response = direct ?? (await sendOffline());
    if (isGatewayError(response.status) || (response.ok && response.status !== 204))
      throw unknownAnswer();
    return response;
  } catch (error) {
    if (error instanceof MindroomServerError && error.outcomeUnknown) release = undefined;
    throw error;
  } finally {
    release?.();
    unregister();
  }
};
