import type { MatrixClient } from 'matrix-js-sdk';
import { abortDeadline } from '../lib/combineAbortSignals';
import { DEFAULT_TIMEOUT_MS } from '../lib/mindroomHttp';
import { MindroomServerError, untilAborted } from '../lib/mindroomRequestError';
import { refreshStaleMembers } from './client/roomMemberGaps';
import { encodeBase64, envelopeBytes } from './matrixHttpEncoding';
import { validHttpPath } from './matrixHttpFields';
import { bodyTooLarge } from './matrixHttpMedia';
import {
  cannotReachPeer,
  dispatchHttpRequest,
  encryptHttpToDevice,
  waitForHttpReply,
  withinHelloWindow,
} from './matrixHttpPeer';
import {
  correlation,
  ERROR_CODES,
  HTTP_HELLO_REQUEST_TYPE,
  HTTP_HELLO_RESPONSE_TYPE,
  parseHelloRequest,
  parseHelloResponse,
  requestError,
  type HttpRequest,
} from './matrixHttpProtocol';
import { secretRequestPath } from './protocol/secretRequest';
import {
  joinedModelCandidates,
  matchesLiveDevicePin,
  runtimeIdentityId,
  type MatrixDevicePin,
} from './runtimeDeviceTrust';
import { sendEncryptedToDeviceOnce } from './runtimeToDeviceTransport';

export const isPinnedSecretRequestRoute = (path: string, method: string) =>
  method === 'POST' &&
  validHttpPath(path) &&
  /^\/api\/rooms\/[^/]+\/secret-requests\/[\w-]{1,128}$/.test(path);

/** A secret answer never enters the generic Matrix HTTP carrier or its peer election. */
export const sendPinnedSecretRequest = async (
  mx: MatrixClient,
  roomId: string,
  agentUserId: string,
  requestId: string,
  body: string,
  pins: readonly MatrixDevicePin[],
  isCurrent: (pin: MatrixDevicePin) => boolean,
  stop: AbortSignal,
  beforeDispatch: () => void
) => {
  const path = secretRequestPath(roomId, requestId);
  if (!isPinnedSecretRequestRoute(path, 'POST')) throw cannotReachPeer();
  const joined = () => {
    const room = mx.getRoom(roomId);
    return room && joinedModelCandidates(mx, room).includes(agentUserId);
  };
  const check = async (signal: AbortSignal, pin: MatrixDevicePin) => {
    signal.throwIfAborted();
    if (!isCurrent(pin) || !joined()) return false;
    const matches = await untilAborted(matchesLiveDevicePin(mx, pin), signal);
    return matches && isCurrent(pin) && joined();
  };
  const peer = await withinHelloWindow(stop, async (signal) => {
    const request = { ...correlation(), scope: 'agent', room_id: roomId };
    if (!parseHelloRequest(request)) throw cannotReachPeer();
    refreshStaleMembers(mx.getRoom(roomId));
    let selected: MatrixDevicePin | undefined;
    for (const pin of pins) {
      if (pin.user_id === agentUserId && (await check(signal, pin))) {
        selected = pin;
        break;
      }
    }
    if (!selected) throw cannotReachPeer();
    const pin = selected;
    const { device_id: deviceId, curve25519: curveKey } = pin;
    const runtime = {
      id: runtimeIdentityId(agentUserId, deviceId, curveKey),
      userId: agentUserId,
      deviceId,
      curveKey,
    };
    const { response: hello } = await waitForHttpReply(
      mx,
      HTTP_HELLO_RESPONSE_TYPE,
      parseHelloResponse,
      [runtime],
      signal,
      (hello) => hello.request_id === request.request_id,
      async () => {
        const chunk = await encryptHttpToDevice(
          mx,
          HTTP_HELLO_REQUEST_TYPE,
          runtime,
          request,
          signal,
          true
        );
        if (!(await check(signal, pin))) throw cannotReachPeer();
        await sendEncryptedToDeviceOnce(mx, chunk, mx.makeTxnId(), signal);
      }
    );
    return { runtime, hello, clockOffset: hello.server_time_ms - Date.now(), pin };
  });
  const { hello, clockOffset, pin } = peer;
  const caps = hello.capabilities;
  const timeout = Math.min(caps.max_timeout_ms, DEFAULT_TIMEOUT_MS);
  const deadline = abortDeadline(timeout, stop);
  const { signal } = deadline;
  const checkPeer = async (beforeSend?: () => void) => {
    if (!(await check(signal, pin))) throw cannotReachPeer();
    beforeSend?.();
  };
  let dispatched = false;
  try {
    const bytes = new TextEncoder().encode(body);
    if (bytes.length > caps.max_inline_bytes) throw bodyTooLarge();
    const now = Date.now() + clockOffset;
    const envelope: HttpRequest = {
      ...correlation(),
      method: 'POST',
      path,
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      epoch: hello.epoch,
      expires_at_ms: now + timeout,
      timeout_ms: timeout,
      body_b64: encodeBase64(bytes),
    };
    if (envelopeBytes(envelope) > caps.max_envelope_json_bytes) throw bodyTooLarge();
    if (requestError(envelope, caps, now)) throw cannotReachPeer();
    await checkPeer();
    const response = await dispatchHttpRequest(
      mx,
      peer,
      envelope,
      signal,
      () => checkPeer(beforeDispatch),
      (sent) => {
        dispatched = sent;
      },
      true
    );
    await checkPeer();
    if (response.media) throw cannotReachPeer();
    if (response.error) {
      const { code } = response.error;
      if (!['timeout', 'body_too_large', 'mxc_upload_failed', 'internal_error'].includes(code))
        dispatched = false;
      throw new MindroomServerError(
        'The Matrix HTTP peer refused the answer.',
        ERROR_CODES[code][0]
      );
    }
    return new Response(response.bytes ?? null, {
      status: response.status,
      headers: response.headers,
    });
  } catch (error) {
    if (dispatched)
      throw new MindroomServerError('The server did not confirm the answer.', 0, undefined, {
        outcomeUnknown: true,
      });
    throw error;
  } finally {
    deadline.stop();
  }
};
