import {
  ClientEvent,
  ClientPrefix,
  createClient,
  Method,
  type ICreateClientOpts,
  type Room,
} from 'matrix-js-sdk';
import type { CryptoApi } from 'matrix-js-sdk/lib/crypto-api';
import type { MatrixHttpTargetSpec } from '../lib/mindroomHttp';
import { afterEach, expect, vi } from 'vitest';
import { P2_RESPONSE, P4_REQUEST, P4_RESPONSE } from './matrixHttp.testFixtures';
import {
  HTTP_CANCEL_TYPE,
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
  const roomMembers = new Map<string, Map<string, { userId: string; membership: string }>>();
  const membersFor = (id: string) => {
    const members =
      roomMembers.get(id) ??
      new Map([viewer, candidate].map((userId) => [userId, { userId, membership: 'join' }]));
    roomMembers.set(id, members);
    return members;
  };
  const members = membersFor(roomId);
  let signed = signedByOwner;
  // No io.mindroom.server event: StateFailure.REFUSED does not prevent discovery.
  vi.spyOn(mx, 'getRoom').mockImplementation((id) => {
    if (!id) return null;
    const room = membersFor(id);
    return {
      roomId: id,
      getMember: (userId: string) => room.get(userId),
      getJoinedMembers: () => [...room.values()].filter((member) => member.membership === 'join'),
    } as unknown as Room;
  });
  const agentDevices = new Map([[candidate, devices]]);
  let curveKey = 'curve-a';
  let epoch = P2_RESPONSE.epoch;
  type Outgoing = Record<string, unknown> & { request_id: string };
  const messages = new Map<string, { type: string; content: Outgoing }>();
  const encryptToDeviceMessages = vi.fn<CryptoApi['encryptToDeviceMessages']>(
    async (type, [recipient], content) => {
      const { userId, deviceId: targetId } = recipient!;
      const payload = {
        algorithm: 'm.olm.v1.curve25519-aes-sha2',
        ciphertext: { [curveKey]: { type: 0, body: `opaque-${messages.size}` } },
      };
      messages.set(JSON.stringify(payload), { type, content: content as Outgoing });
      return { eventType: 'm.room.encrypted', batch: [{ userId, deviceId: targetId, payload }] };
    }
  );
  vi.spyOn(mx, 'getCrypto').mockReturnValue({
    getUserDeviceInfo: async () =>
      new Map(
        [...agentDevices].map(([userId, ids]) => [
          userId,
          new Map(
            ids.map((id) => [
              id,
              {
                userId,
                deviceId: id,
                getIdentityKey: () => curveKey,
                getFingerprint: () => 'ed-a',
              },
            ])
          ),
        ])
      ),
    getDeviceVerificationStatus: async () => ({ signedByOwner: signed }),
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
  const cancels: { content: Outgoing; userId: string; device: string }[] = [];
  const requestUsers = new WeakMap<Outgoing, string>();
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
      requestUsers.get(request),
      device
    );
  const onHello = vi.fn<(request: Outgoing, recipients: string[], userId: string) => void>(
    (request, [device], userId) => {
      emit(
        HTTP_HELLO_RESPONSE_TYPE,
        { ...P2_RESPONSE, request_id: request.request_id, epoch },
        userId,
        device
      );
    }
  );
  const onHttp = vi.fn<(request: Outgoing, recipient: string) => void>((request) => reply(request));
  const send = vi.spyOn(mx, 'sendToDevice').mockImplementation(async (type, recipients) => {
    expect(type).toBe('m.room.encrypted');
    let first = true;
    for (const [userId, batch] of recipients) {
      expect(agentDevices.has(userId)).toBe(true);
      const { type: inner, content } = messages.get(JSON.stringify(batch.values().next().value))!;
      expect(inner).toBe(HTTP_HELLO_REQUEST_TYPE);
      if (first) hellos.push(content);
      first = false;
      onHello(content, [...batch.keys()], userId);
    }
    helloRecipientCounts.push(
      [...recipients.values()].reduce((count, batch) => count + batch.size, 0)
    );
    return {};
  });
  const put = vi.spyOn(mx.http, 'fetch').mockImplementation(async (url, init) => {
    expect(String(url)).toContain(`${ClientPrefix.V3}/sendToDevice/m.room.encrypted/`);
    expect(init).toMatchObject({
      method: Method.Put,
      redirect: 'error',
      signal: expect.any(AbortSignal),
      headers: { Authorization: 'Bearer matrix-token' },
    });
    const { messages: byUser } = JSON.parse(String(init?.body)) as {
      messages: Record<string, Record<string, unknown>>;
    };
    expect(Object.keys(byUser)).toHaveLength(1);
    const [userId, payloads] = Object.entries(byUser)[0]!;
    expect(agentDevices.has(userId)).toBe(true);
    const batch = Object.entries(payloads);
    expect(batch).toHaveLength(1);
    const [device, payload] = batch[0]!;
    const { type, content } = messages.get(JSON.stringify(payload))!;
    if (type === HTTP_HELLO_REQUEST_TYPE) {
      hellos.push(content);
      onHello(content, [device], userId);
      return Response.json({});
    }
    if (type === HTTP_CANCEL_TYPE) {
      cancels.push({ content, userId, device });
      return Response.json({});
    }
    expect(type).toBe(HTTP_REQUEST_TYPE);
    if (!requests.includes(content)) requests.push(content);
    requestUsers.set(content, userId);
    onHttp(content, device);
    return Response.json({});
  });
  const carrierFor = (
    room = roomId,
    agentUserId?: string,
    pinned?: MatrixHttpTargetSpec['pinned']
  ) => {
    const carrier = new MatrixHttpCarrier(
      mx,
      agentUserId
        ? { scope: 'agent', roomId: room, agentUserId, pinned }
        : { scope: 'room', roomId: room }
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
    cancels,
    hellos,
    helloRecipientCounts,
    members,
    membersFor,
    unsign: () => {
      signed = false;
    },
    encryptToDeviceMessages,
    carrier: carrierFor(),
    carrierFor,
    addAgent: (userId: string, room: string, ids = [deviceId]) => {
      agentDevices.set(userId, ids);
      membersFor(room).set(userId, { userId, membership: 'join' });
      return carrierFor(room, userId);
    },
    rotate: () => {
      curveKey = 'curve-b';
    },
    restart: (next = staleEpoch) => {
      epoch = next;
    },
  };
};
