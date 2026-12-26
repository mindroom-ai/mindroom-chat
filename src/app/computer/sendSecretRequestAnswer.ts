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
import { lazyMatrixHttpCarrier } from '../matrix/lazyMatrixHttpCarrier';
import {
  secretRequestPath,
  type SecretKeep,
  type SecretRequest,
} from '../matrix/protocol/secretRequest';
import { secretAnswerStorageKey } from '../preferences/accountStorageKeys';
import { isLoopbackOrigin } from './agentServer';
import { clientSessions } from './clientSessions';
import { checkProbe, notifyDirectOriginRecovered } from './mindroomTransportLifecycle';
import { readSecretRequestPins } from './secretRequestPins';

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
  let matrix: ReturnType<typeof lazyMatrixHttpCarrier> | undefined;
  let deadline: ReturnType<typeof abortDeadline> | undefined;
  try {
    assertDispatchAuthorized(allowed);
    const sessions = clientSessions(mx, origin);
    const probe = await checkProbe(sessions, signal);
    signal.throwIfAborted();
    assertDispatchAuthorized(allowed);
    if (probe === 'refused') throw new MindroomServerError('MindRoom refused direct access.', 403);
    if (probe === 'unreachable') {
      if (!origin.startsWith('https:') || isLoopbackOrigin(origin))
        throw noAnswer('Direct MindRoom server is unreachable.');
      const pins = () => (allowed() ? readSecretRequestPins(viewer, origin) : []);
      if (!pins().some((pin) => pin.user_id === agentUserId))
        throw new SecretRequestPinsMissingError();
      matrix = lazyMatrixHttpCarrier(mx, {
        scope: 'agent',
        roomId,
        agentUserId,
        pinned: { pins, beforeDispatch },
      });
    } else deadline = abortDeadline(DEFAULT_TIMEOUT_MS, signal);
    const init = {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(answer),
      signal: deadline?.signal ?? signal,
    };
    const response = matrix
      ? await matrix.send(path, init, allowed)
      : await sessions.send(path, init, undefined, allowed, {
          retryUnauthorized: false,
          beforeDispatch,
        });
    const { status } = response;
    if (status >= 500 || (response.ok && status !== 204)) throw unknownAnswer();
    const body: unknown = [403, 404, 422].includes(status)
      ? await untilAborted(response.json(), init.signal).catch(() => undefined)
      : undefined;
    const detail = isRecord(body) && typeof body.detail === 'string' ? body.detail : undefined;
    const receipt = 'decline' in answer ? 'declined' : 'saved';
    const inactive = status === 404 && detail === 'This request is no longer active.';
    const confirmed = status === 204 ? receipt : inactive ? 'inactive' : undefined;
    if (!confirmed)
      return status === 403 || status === 422 ? (detail?.trim().slice(0, 300) ?? '') : '';
    if (!matrix && status === 204 && origin.startsWith('https:'))
      notifyDirectOriginRecovered(mx, origin);
    // An edit or sign-out may already have removed the lock while the write was in flight.
    if (clearMarker && !isClientDeactivated(mx) && read() === 'unknown') {
      if (!setStorageItemSafe(storage, key, confirmed)) throw unknownAnswer();
    }
    clearMarker = false;
    return undefined;
  } catch (error) {
    const unconfirmedDirect = deadline && clearMarker;
    if (unconfirmedDirect || (error instanceof MindroomServerError && error.outcomeUnknown))
      clearMarker = false;
    throw unconfirmedDirect ? unknownAnswer() : error;
  } finally {
    if (clearMarker && !isClientDeactivated(mx) && read() === 'unknown')
      removeStorageItemSafe(storage, key);
    matrix?.dispose();
    deadline?.stop();
    unregister();
    attempts.delete(key);
    changed(key);
  }
};
