import {
  ClientEvent,
  ClientPrefix,
  createClient,
  Method,
  type ICreateClientOpts,
  type Room,
} from 'matrix-js-sdk';
import type { CryptoApi } from 'matrix-js-sdk/lib/crypto-api';
import { afterEach, expect, vi } from 'vitest';
import { P2_RESPONSE, P4_REQUEST, P4_RESPONSE } from './matrixHttp.testFixtures';
import {
  HTTP_HELLO_REQUEST_TYPE,
  HTTP_HELLO_RESPONSE_TYPE,
  HTTP_REQUEST_TYPE,
  HTTP_RESPONSE_TYPE,
} from './matrixHttpProtocol';
import { MatrixHttpCarrier } from './matrixHttpTransport';

export const agent = '@mindroom_code:example.org';
const viewer = '@alice:example.org';
export const roomId = '!room1:example.org';
export const deviceId = 'DEV1234567';
export const staleEpoch = 'ep_00000000000000000000000000000000';
export const getPath = `${P4_REQUEST.path}?${P4_REQUEST.query}`;
const carriers: MatrixHttpCarrier[] = [];
afterEach(() => {
  for (const carrier of carriers.splice(0)) carrier.dispose();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

export const setup = (
  candidate = agent,
  signedByOwner: boolean | null = true,
  devices = [deviceId],
  refresh?: Pick<ICreateClientOpts, 'refreshToken' | 'tokenRefreshFunction'>
) => {
  const mx = createClient({
    baseUrl: 'https://example.org',
    userId: viewer,
    accessToken: 'matrix-token',
    ...refresh,
  });
  const members = new Map(
    [viewer, candidate].map((userId) => [userId, { userId, membership: 'join' }])
  );
  // No io.mindroom.server event: StateFailure.REFUSED does not prevent discovery.
  vi.spyOn(mx, 'getRoom').mockImplementation(
    (id) =>
      ({
        roomId: id,
        getMember: (userId: string) => members.get(userId),
        getJoinedMembers: () => [...members.values()],
      }) as unknown as Room
  );
  let curveKey = 'curve-a';
  let epoch = P2_RESPONSE.epoch;
  type Outgoing = Record<string, unknown> & { request_id: string };
  const messages = new WeakMap<object, { type: string; content: Outgoing }>();
  const encryptToDeviceMessages = vi.fn<CryptoApi['encryptToDeviceMessages']>(
    async (type, [recipient], content) => {
      const { userId, deviceId: targetId } = recipient!;
      const payload = {
        algorithm: 'm.olm.v1.curve25519-aes-sha2',
        ciphertext: { [curveKey]: { type: 0, body: 'opaque' } },
      };
      messages.set(payload, { type, content: content as Outgoing });
      return { eventType: 'm.room.encrypted', batch: [{ userId, deviceId: targetId, payload }] };
    }
  );
  vi.spyOn(mx, 'getCrypto').mockReturnValue({
    getUserDeviceInfo: async () =>
      new Map([
        [candidate, new Map(devices.map((id) => [id, { getIdentityKey: () => curveKey }]))],
      ]),
    getDeviceVerificationStatus: async () => ({ signedByOwner }),
    encryptToDeviceMessages,
  } as unknown as CryptoApi);
  const emit = (
    type: string,
    content: Record<string, unknown>,
    sender = candidate,
    device: string | null = deviceId,
    key = curveKey
  ) => {
    mx.emit(ClientEvent.ReceivedToDeviceMessage, {
      message: { sender, type, content },
      encryptionInfo:
        device == null
          ? null
          : {
              sender,
              senderDevice: device,
              senderCurve25519KeyBase64: key,
              senderVerified: false,
            },
    });
  };
  const requests: Outgoing[] = [];
  const hellos: Outgoing[] = [];
  const helloRecipientCounts: number[] = [];
  const reply = (
    request: Outgoing,
    response: Record<string, unknown> = P4_RESPONSE,
    device = deviceId
  ) =>
    emit(
      HTTP_RESPONSE_TYPE,
      { ...response, request_id: request.request_id, epoch },
      candidate,
      device
    );
  const onHello = vi.fn<(request: Outgoing, recipients: string[]) => void>((request) => {
    emit(HTTP_HELLO_RESPONSE_TYPE, { ...P2_RESPONSE, request_id: request.request_id, epoch });
  });
  const onHttp = vi.fn<(request: Outgoing, recipient: string) => void>((request) => reply(request));
  const send = vi.spyOn(mx, 'sendToDevice').mockImplementation(async (type, recipients) => {
    expect(type).toBe('m.room.encrypted');
    expect([...recipients.keys()]).toEqual([candidate]);
    const batch = recipients.get(candidate)!;
    const { type: inner, content } = messages.get(batch.values().next().value!)!;
    expect(inner).toBe(HTTP_HELLO_REQUEST_TYPE);
    hellos.push(content);
    helloRecipientCounts.push(batch.size);
    onHello(content, [...batch.keys()]);
    return {};
  });
  const put = vi
    .spyOn(mx.http, 'request')
    .mockImplementation(async (method, path, query, body, options) => {
      expect(method).toBe(Method.Put);
      expect(path).toMatch(/^\/sendToDevice\/m\.room\.encrypted\/.+$/);
      expect(query).toBeUndefined();
      expect(options).toMatchObject({
        prefix: ClientPrefix.V3,
        abortSignal: expect.any(AbortSignal),
        headers: { Authorization: 'Bearer matrix-token' },
      });
      const { messages: byUser } = body as { messages: Record<string, Record<string, object>> };
      expect(Object.keys(byUser)).toEqual([candidate]);
      const batch = Object.entries(byUser[candidate]!);
      expect(batch).toHaveLength(1);
      const [device, payload] = batch[0]!;
      const { type, content } = messages.get(payload)!;
      expect(type).toBe(HTTP_REQUEST_TYPE);
      if (!requests.includes(content)) requests.push(content);
      onHttp(content, device);
      return {};
    });
  const carrierFor = (room = roomId, agentUserId?: string) => {
    const carrier = new MatrixHttpCarrier(
      mx,
      agentUserId ? { scope: 'agent', roomId: room, agentUserId } : { scope: 'room', roomId: room }
    );
    carriers.push(carrier);
    return carrier;
  };
  return {
    mx,
    send,
    put,
    emit,
    reply,
    onHttp,
    onHello,
    requests,
    hellos,
    helloRecipientCounts,
    members,
    encryptToDeviceMessages,
    carrier: carrierFor(),
    carrierFor,
    rotate: () => {
      curveKey = 'curve-b';
    },
    restart: () => {
      epoch = staleEpoch;
    },
  };
};
