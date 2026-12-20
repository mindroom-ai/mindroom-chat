import { BaseKeyProvider, createKeyMaterialFromBuffer } from 'livekit-client';
import {
  ConnectionError,
  EventType,
  HTTPError,
  Method,
  TokenRefreshError,
  type MatrixClient,
} from 'matrix-js-sdk';
import { encodeBase64 } from 'matrix-js-sdk/lib/base64';
import { isRecord } from '../lib/isRecord';
import { untilAborted } from '../lib/mindroomRequestError';
import type { IosScreenSource } from './nativeScreenShare';

/**
 * Media frame keys of a MatrixRTC call. Every participant encrypts its media with its own key and
 * sends it to the others over Olm (`io.element.call.encryption_keys`); matrix-js-sdk's session
 * hands each key here with its index (0-255) and the participant's media identity.
 *
 * The settings match the other MatrixRTC participants, MindRoom agents among them: a keyring of
 * 256 so every index keeps its key, a ratchet window of 10, and HKDF key derivation from the raw
 * keys (LiveKit's derivation for binary key material): 32 bytes from matrix-js-sdk since 45.1, 16
 * from older clients.
 */
export class MatrixRtcKeyProvider extends BaseKeyProvider {
  constructor() {
    super({ ratchetWindowSize: 10, keyringSize: 256 });
  }

  async setParticipantKey(key: Uint8Array, keyIndex: number, participantIdentity: string) {
    const raw = new Uint8Array(key).buffer;
    const material = await createKeyMaterialFromBuffer(raw);
    this.onSetEncryptionKey(material, participantIdentity, keyIndex);
  }
}

export type CallKeyDelivery = {
  roomId: string;
  key: Uint8Array;
  keyIndex: number;
  /** This device's media identity in the call, `<user id>:<device id>`. */
  memberId: string;
  /** Device ID claimed in `member.claimed_device_id`; defaults to `mx.getDeviceId()`. */
  claimedDeviceId?: string;
  to: { userId: string; deviceId: string };
};

/**
 * Sends this device's media key of a call to one other device over Olm, in the to-device event
 * matrix-js-sdk's MatrixRTC session sends it in. Rejects when the key could not be encrypted for
 * that device or sent.
 *
 * matrix-js-sdk's `encryptAndSendToDevice` would resolve without sending anything for a device its
 * crypto does not know (it only logs a warning), and it hands the message to a send queue whose
 * failures never reach the caller, so `RoomCall` could not tell that the key did not go and would
 * not send it again. Here the key is encrypted and sent directly. When the encrypted batch lacks
 * the device, an untracked user is tracked and their key query awaited once; when the device is
 * still missing, or the send fails, the promise rejects.
 */
export const sendCallKey = async (
  mx: MatrixClient,
  { roomId, key, keyIndex, memberId, claimedDeviceId, to }: CallKeyDelivery,
  current?: () => boolean
): Promise<void> => {
  // The content of the SDK's own send (`ToDeviceKeyTransport.sendKey`), so that a device takes this
  // key as it takes that one: `keys` and `member.id` are what a peer reading the older format takes.
  const mediaKey = { index: keyIndex, key: encodeBase64(key) };
  const payload = {
    room_id: roomId,
    member_id: memberId,
    media_key: mediaKey,
    keys: mediaKey,
    member: { claimed_device_id: claimedDeviceId ?? mx.getDeviceId() ?? '', id: memberId },
  };
  await sendCallDeviceEvent(mx, to, EventType.CallEncryptionKeysPrefix, payload, current);
};

export type ScreenConsent = {
  to: CallKeyDelivery['to'];
  roomId: string;
  deviceId: string;
  shareId: string;
  trackSid: string;
  mediaE2EE: boolean;
  active: boolean;
  parentKeyIndex?: number;
} & (
  | { mode?: undefined; source?: never }
  | { mode: 'openai_live_video'; source?: 'camera' | IosScreenSource }
);

/** The native publisher gets one grant-specific key, never the caller's frame key. */
export const deriveIosScreenKey = async (parent: Uint8Array, shareId: string) => {
  const utf8 = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', new Uint8Array(parent), 'HKDF', false, [
    'deriveBits',
  ]);
  const bits = await crypto.subtle.deriveBits(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: utf8.encode(shareId),
      info: utf8.encode('io.mindroom.ios-screen.v1'),
    },
    key,
    256
  );
  const bytes = new Uint8Array(bits);
  try {
    return encodeBase64(bytes);
  } finally {
    bytes.fill(0);
  }
};

export const visualTrackSid = /^[A-Za-z0-9_-]{1,128}$/;
const uuidV4 = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;

/** Replies never echo media_e2ee, including in plain calls. */
export const parseScreenReply = (data: unknown, consent: ScreenConsent, ready: boolean) => {
  const { mode, source, roomId, shareId, trackSid, to } = consent;
  const expected = {
    v: mode ? 2 : 1,
    room_id: roomId,
    device_id: to.deviceId,
    share_id: shareId,
    track_sid: trackSid,
    ...(mode && { mode }),
    ...(source && { source }),
  };
  if (
    !isRecord(data) ||
    (mode && !uuidV4.test(shareId)) ||
    !visualTrackSid.test(trackSid) ||
    Object.keys(data).length !== Object.keys(expected).length + 1 ||
    !Object.entries(expected).every(
      ([key, value]) => Object.hasOwn(data, key) && data[key] === value
    ) ||
    !Object.hasOwn(data, 'active') ||
    typeof data.active !== 'boolean' ||
    (ready && !data.active)
  )
    return undefined;
  return data.active;
};

export const sendScreenConsent = (
  mx: MatrixClient,
  {
    to,
    roomId,
    deviceId,
    shareId,
    trackSid,
    mediaE2EE,
    mode,
    source,
    active,
    parentKeyIndex,
  }: ScreenConsent,
  current?: () => boolean,
  signal?: AbortSignal
) => {
  const derived = active && mediaE2EE && (source === 'ios_app' || source === 'ios_screen');
  if (derived && !validMediaKeyIndex(parentKeyIndex))
    return Promise.reject(new Error('Invalid parent key index'));
  const delivery = sendCallDeviceEvent(
    mx,
    to,
    mode ? 'io.mindroom.screen_share.v2' : 'io.mindroom.screen_share.v1',
    {
      ...(mode ? { v: 2, mode, ...(source && { source }) } : { v: 1 }),
      ...(derived && { parent_key_index: parentKeyIndex }),
      room_id: roomId,
      device_id: deviceId,
      share_id: shareId,
      track_sid: trackSid,
      active,
      // Omitting media_e2ee always means encrypted media.
      ...(mediaE2EE === false ? { media_e2ee: false } : {}),
    },
    current,
    signal
  );
  return untilAborted(delivery, signal);
};

/** A delay for transient Start delivery failures, not for an authenticated refusal. */
export function cameraStartRetryDelay(error: unknown, backoff: number): number | undefined {
  if (error instanceof ConnectionError || error instanceof TokenRefreshError) return backoff;
  if (!(error instanceof HTTPError) || (!error.isRateLimitError() && (error.httpStatus ?? 0) < 500))
    return undefined;
  try {
    const hint = error.getRetryAfterMs() ?? 0;
    return Number.isFinite(hint) ? Math.max(backoff, Math.min(2_147_483_647, hint)) : backoff;
  } catch {
    return backoff; // A malformed hint must not turn into a zero-delay retry.
  }
}

export const validMediaKeyIndex = (index: number | undefined): index is number =>
  index !== undefined && Number.isInteger(index) && index >= 0 && index <= 255;

async function sendCallDeviceEvent(
  mx: MatrixClient,
  to: CallKeyDelivery['to'],
  type: string,
  payload: Record<string, unknown>,
  current?: () => boolean,
  signal?: AbortSignal
) {
  const cryptoApi = mx.getCrypto();
  if (!cryptoApi) throw new Error('No crypto for a call event');
  const encrypt = async () => {
    const { eventType, batch } = await cryptoApi.encryptToDeviceMessages(
      type,
      [{ userId: to.userId, deviceId: to.deviceId }],
      payload
    );
    if (eventType !== 'm.room.encrypted') throw new Error('Missing Olm encryption');
    const message = batch.find((m) => m.userId === to.userId && m.deviceId === to.deviceId);
    return message && { eventType, content: message.payload };
  };

  const requireCurrent = () => {
    signal?.throwIfAborted();
    if (current && !current()) throw new Error('Call ended');
  };
  requireCurrent();
  let encrypted = await encrypt();
  requireCurrent();
  if (!encrypted) {
    // Tracks an untracked user and awaits their key query through the Rust crypto
    // (patches/matrix-js-sdk+45.2.0.patch); a tracked user's cached list is kept as it is.
    await cryptoApi.getUserDeviceInfo([to.userId], true);
    requireCurrent();
    encrypted = await encrypt();
    requireCurrent();
  }
  if (!encrypted) throw new Error(`No known device ${to.deviceId} of ${to.userId} for a call key`);
  if (signal) {
    // sendToDevice does not expose cancellation, including for requests delayed by token refresh.
    await mx.http.authedRequest(
      Method.Put,
      `/sendToDevice/${encrypted.eventType}/${encodeURIComponent(mx.makeTxnId())}`,
      undefined,
      { messages: { [to.userId]: { [to.deviceId]: encrypted.content } } },
      { abortSignal: signal }
    );
  } else {
    await mx.sendToDevice(
      encrypted.eventType,
      new Map([[to.userId, new Map([[to.deviceId, encrypted.content]])]])
    );
  }
  requireCurrent();
}
