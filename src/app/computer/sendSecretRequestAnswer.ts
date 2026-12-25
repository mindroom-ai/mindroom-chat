import type { MatrixClient } from 'matrix-js-sdk';
import { abortDeadline, combineAbortSignals } from '../lib/combineAbortSignals';
import {
  assertDispatchAuthorized,
  DEFAULT_TIMEOUT_MS,
  type DispatchAuthority,
} from '../lib/mindroomHttp';
import { MindroomServerError, noAnswer } from '../lib/mindroomRequestError';
import { isClientDeactivated, onClientDeactivate } from '../matrix/client/closeClient';
import { secretRequestPath, type SecretRequest } from '../matrix/protocol/secretRequest';
import { clientSessions, type ClientSessions } from './clientSessions';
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

// Carry an uncertain outcome across card mounts on this client, never across reload or sign-out.
const unconfirmed = new WeakMap<MatrixClient, Map<string, number>>();
const unknownAnswer = () =>
  new MindroomServerError('The server did not confirm the answer.', 0, undefined, {
    outcomeUnknown: true,
  });
const expectAnswerStatus = (response: Response) => {
  if (response.ok && response.status !== 204) throw unknownAnswer();
  return response;
};

export const isSecretAnswerUnconfirmed = (mx: MatrixClient, roomId: string, requestId: string) =>
  (unconfirmed.get(mx)?.get(secretRequestPath(roomId, requestId)) ?? 0) > Date.now();

/** Only unreachability before attempting the POST permits crossing to Matrix. */
export const sendSecretRequestAnswer = async (
  mx: MatrixClient,
  origin: string,
  roomId: string,
  agentUserId: string,
  request: Pick<SecretRequest, 'requestId' | 'requesterId' | 'expiresAt'>,
  body: string,
  authorize: DispatchAuthority,
  caller: AbortSignal
) => {
  const path = secretRequestPath(roomId, request.requestId);
  if (isSecretAnswerUnconfirmed(mx, roomId, request.requestId)) throw unknownAnswer();
  const viewer = mx.getUserId();
  const deactivate = new AbortController();
  const unregister = onClientDeactivate(mx, () => deactivate.abort());
  const { signal, cleanup } = combineAbortSignals(caller, deactivate.signal);
  const allowed = () =>
    !signal.aborted &&
    !isClientDeactivated(mx) &&
    !!viewer &&
    viewer === request.requesterId &&
    request.expiresAt > Date.now() &&
    authorize();
  try {
    assertDispatchAuthorized(allowed);
    const sessions = clientSessions(mx, origin);
    const reachable = await directReachable(sessions, signal);
    assertDispatchAuthorized(allowed);
    if (!reachable) {
      const currentPins = () => readSecretRequestPins(viewer ?? '', origin);
      const pins = currentPins().filter((pin) => pin.user_id === agentUserId);
      if (!pins.length) throw noAnswer('No current HTTPS pins for this agent.');
      const { sendPinnedSecretRequest } = await import('../matrix/pinnedSecretRequest');
      return expectAnswerStatus(
        await sendPinnedSecretRequest(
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
          signal
        )
      );
    }
    const deadline = abortDeadline(DEFAULT_TIMEOUT_MS, signal);
    let dispatched = false;
    try {
      return expectAnswerStatus(
        await sessions.send(
          path,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body,
            redirect: 'error',
            signal: deadline.signal,
          },
          undefined,
          allowed,
          {
            awaitingResponse: (waiting) => {
              dispatched = waiting;
            },
          }
        )
      );
    } catch (error) {
      if (dispatched) throw unknownAnswer();
      throw error;
    } finally {
      deadline.stop();
    }
  } catch (error) {
    if (error instanceof MindroomServerError && error.outcomeUnknown) {
      const pending = unconfirmed.get(mx) ?? new Map<string, number>();
      for (const [id, expiry] of pending) if (expiry <= Date.now()) pending.delete(id);
      pending.set(path, request.expiresAt);
      unconfirmed.set(mx, pending);
    }
    throw error;
  } finally {
    cleanup();
    unregister();
  }
};
