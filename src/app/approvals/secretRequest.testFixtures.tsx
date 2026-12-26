import { fireEvent, screen, waitFor } from '@testing-library/react';
import { getDefaultStore } from 'jotai';
import { ClientEvent, createClient, MatrixEvent, Room } from 'matrix-js-sdk';
import type { CryptoApi } from 'matrix-js-sdk/lib/crypto-api';
import { expect, vi } from 'vitest';
import { getComputerServicePreferenceAtom } from '../computer/computerServiceSettings';
import { disposeMindroomTransports } from '../computer/mindroomTransportLifecycle';
import { readSecretRequestPins, SecretRequestPinsFeature } from '../computer/secretRequestPins';
import {
  ClientConfigProvider,
  type ClientConfig,
  type ClientConfigAuthority,
} from '../config/useClientConfig';
import { MatrixClientProvider } from '../matrix/hooks/useMatrixClient';
import { P2_RESPONSE } from '../matrix/matrixHttp.testFixtures';
import {
  HTTP_HELLO_REQUEST_TYPE,
  HTTP_HELLO_RESPONSE_TYPE,
  HTTP_REQUEST_TYPE,
  HTTP_RESPONSE_TYPE,
  type HelloResponse,
} from '../matrix/matrixHttpProtocol';
import { secretRequestPath, type SecretRequest } from '../matrix/protocol/secretRequest';
import { SecretRequestCard } from './SecretRequestCard';

export const VIEWER = '@alice:example.org';
export const AGENT = '@mindroom_helper:example.org';
export const ROOM = '!room:example.org';
export const ORIGIN = 'https://chosen.example.org';
export const ELSEWHERE = 'https://other.example.org';
export const HTTP = 'http://127.0.0.1:8765';
const REQUEST_ID = 'answer-1';
export const PATH = secretRequestPath(ROOM, REQUEST_ID);
export const SAMPLE = 'example-value';
export const pin = {
  user_id: AGENT,
  device_id: 'PINNED',
  ed25519: 'A'.repeat(43),
  curve25519: `${'B'.repeat(42)}A`,
};
export const other = { ...pin, device_id: 'OTHER', curve25519: `${'C'.repeat(42)}A` };
export const preference = (origin: string | null) =>
  getDefaultStore().set(getComputerServicePreferenceAtom(VIEWER), origin);
const clients: ReturnType<typeof createClient>[] = [];

export const disposeFixtures = () => clients.splice(0).forEach(disposeMindroomTransports);

export const setup = () => {
  const mx = createClient({
    baseUrl: 'https://example.org',
    userId: VIEWER,
    accessToken: 'matrix-fixture',
  });
  clients.push(mx);
  const room = new Room(ROOM, mx, VIEWER);
  room.currentState.setStateEvents(
    [VIEWER, AGENT].map(
      (userId) =>
        new MatrixEvent({
          type: 'm.room.member',
          state_key: userId,
          sender: userId,
          room_id: ROOM,
          content: { membership: 'join' },
        })
    )
  );
  mx.store.storeRoom(room);
  const publish = (origin: string) =>
    room.currentState.setStateEvents([
      new MatrixEvent({
        type: 'io.mindroom.server',
        state_key: AGENT,
        sender: AGENT,
        room_id: ROOM,
        // Both are untrusted hints. One is deliberately not the pinned device.
        content: { api_origin: origin, matrix_http: { v: 1, device_id: other.device_id } },
      }),
    ]);
  vi.spyOn(mx.http, 'authedRequest').mockResolvedValue({
    access_token: 'openid-fixture',
    matrix_server_name: 'example.org',
    expires_in: 3600,
  });
  const devices = { records: [other, pin], signed: true };
  const getUserDeviceInfo = vi.fn(
    async () =>
      new Map([
        [
          AGENT,
          new Map(
            devices.records.map((value) => [
              value.device_id,
              {
                userId: value.user_id,
                deviceId: value.device_id,
                getFingerprint: () => value.ed25519,
                getIdentityKey: () => value.curve25519,
              },
            ])
          ),
        ],
      ])
  );
  const outbound: { type: string; envelope: Record<string, unknown> }[] = [];
  const encrypt: CryptoApi['encryptToDeviceMessages'] = async (type, recipients, envelope) => {
    const index = outbound.push({ type, envelope }) - 1;
    expect(recipients.map(({ userId, deviceId }) => [userId, deviceId])).toEqual([
      [AGENT, pin.device_id],
    ]);
    return {
      eventType: 'm.room.encrypted',
      batch: [
        {
          userId: AGENT,
          deviceId: pin.device_id,
          payload: {
            algorithm: 'm.olm.v1.curve25519-aes-sha2',
            ciphertext: { [pin.curve25519]: { type: 0, body: `opaque-${index}` } },
          },
        },
      ],
    };
  };
  const encryption = vi.fn(encrypt);
  vi.spyOn(mx, 'getCrypto').mockReturnValue({
    encryptToDeviceMessages: encryption,
    getUserDeviceInfo,
    getDeviceVerificationStatus: async () => ({ signedByOwner: devices.signed }),
  } as unknown as CryptoApi);
  const queue = vi.spyOn(mx, 'queueToDevice');
  const sdkSend = vi.spyOn(mx, 'sendToDevice');
  const upload = vi.spyOn(mx, 'uploadContent');
  const put = vi.spyOn(mx.http, 'fetch');
  const replies: { hello: HelloResponse; post: Record<string, unknown> } = {
    hello: { ...P2_RESPONSE, v: 1 },
    post: { status: 204, headers: {} },
  };
  const deliver = (type: string, content: Record<string, unknown>, senderDevice = pin.device_id) =>
    mx.emit(ClientEvent.ReceivedToDeviceMessage, {
      message: { sender: AGENT, type, content },
      encryptionInfo: {
        sender: AGENT,
        senderDevice,
        senderCurve25519KeyBase64: pin.curve25519,
        senderVerified: false,
      },
    });
  const answer = (payload: unknown, expectedType: string) => {
    expect(JSON.stringify(payload)).not.toContain(SAMPLE);
    const { ciphertext } = payload as { ciphertext: Record<string, { body: string }> };
    expect(Object.keys(ciphertext)).toEqual([pin.curve25519]);
    const index = Number(ciphertext[pin.curve25519]!.body.split('-')[1]);
    const { type, envelope } = outbound[index]!;
    expect(type).toBe(expectedType);
    const hello = type === HTTP_HELLO_REQUEST_TYPE;
    if (hello)
      expect(envelope).toEqual({
        v: 1,
        request_id: expect.any(String),
        scope: 'agent',
        room_id: ROOM,
      });
    deliver(hello ? HTTP_HELLO_RESPONSE_TYPE : HTTP_RESPONSE_TYPE, {
      v: 1,
      epoch: P2_RESPONSE.epoch,
      ...(hello ? { ...replies.hello, server_time_ms: Date.now() } : replies.post),
      request_id: envelope.request_id,
    });
  };
  const hello: typeof mx.sendToDevice = async (type, messages) => {
    expect(type).toBe('m.room.encrypted');
    expect([...messages.keys()]).toEqual([AGENT]);
    expect([...messages.get(AGENT)!.keys()]).toEqual([pin.device_id]);
    answer(messages.get(AGENT)!.get(pin.device_id), HTTP_HELLO_REQUEST_TYPE);
    return {};
  };
  sdkSend.mockImplementation(hello);
  put.mockImplementation(async (url, init) => {
    expect(String(url)).toContain('/sendToDevice/m.room.encrypted/');
    expect(init).toMatchObject({ method: 'PUT', redirect: 'error', cache: 'no-store' });
    const { messages } = JSON.parse(String(init?.body)) as {
      messages: Record<string, Record<string, unknown>>;
    };
    expect(Object.keys(messages)).toEqual([AGENT]);
    expect(Object.keys(messages[AGENT]!)).toEqual([pin.device_id]);
    answer(messages[AGENT]![pin.device_id], HTTP_REQUEST_TYPE);
    return Response.json({});
  });
  return {
    mx,
    publish,
    devices,
    encryption,
    encrypt,
    outbound,
    put,
    hello,
    queue,
    sdkSend,
    upload,
    replies,
  };
};

export const network = () => {
  const link = { offline: false, stallHealth: false };
  const readPins = vi.fn<(origin: string) => Promise<Response>>(async () =>
    Response.json({ v: 1, devices: [pin] })
  );
  const health = vi.fn(async () => Response.json({ status: 'ok', service: 'mindroom' }));
  const exchange = vi.fn(async () =>
    Response.json({
      session_token: 'client-fixture',
      expires_at: Date.now() / 1000 + 3600,
    })
  );
  const post = vi.fn<() => Promise<Response>>(async () => new Response(null, { status: 204 }));
  const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith('/versions'))
      return Response.json({
        versions: ['v1.11'],
        unstable_features: { 'io.mindroom.openid_audience': true },
      });
    if (url.pathname.endsWith('/health') && link.stallHealth)
      return new Promise<Response>(() => undefined);
    if (link.offline) throw new TypeError('Network offline');
    if (url.pathname.endsWith('/health')) return health();
    if (url.pathname.endsWith('/matrix-devices')) {
      expect(init).toMatchObject({
        method: 'GET',
        redirect: 'error',
        cache: 'no-store',
        credentials: 'omit',
      });
      expect(new Headers(init?.headers).get('Authorization')).toBe('Bearer client-fixture');
      return readPins(url.origin);
    }
    if (url.pathname === '/api/client-sessions') return exchange();
    expect(url.pathname).toBe(PATH);
    return post();
  });
  vi.stubGlobal('fetch', fetch);
  return { fetch, link, readPins, post, health, exchange };
};

const requestBase = () => ({
  requestId: REQUEST_ID,
  requesterId: VIEWER,
  status: 'pending' as const,
  expiresAt: Date.now() + 15 * 60_000,
  reason: 'To call the sample service.',
});
export const keyRequest = (): SecretRequest => ({
  ...requestBase(),
  kind: 'key',
  service: 'example',
  displayName: 'Example',
  hosts: ['api.example.org'],
  replaces: false,
});
export const temporaryRequest = (): SecretRequest => ({
  ...requestBase(),
  kind: 'temporary',
  env: 'EXAMPLE',
  keep: { memory: 900, disk: 86400 },
  kept: null,
});
export const view = (
  t: ReturnType<typeof setup>,
  request?: SecretRequest,
  computers: NonNullable<ClientConfig['mindroom']>['computers'] = { apiUrl: ORIGIN },
  warmPins = true,
  authority: ClientConfigAuthority = { mindroom: { computers } }
) => (
  <MatrixClientProvider value={t.mx}>
    <ClientConfigProvider value={{ mindroom: { computers } }} authority={authority}>
      {warmPins && <SecretRequestPinsFeature />}
      {request && <SecretRequestCard request={request} roomId={ROOM} agentUserId={AGENT} />}
    </ClientConfigProvider>
  </MatrixClientProvider>
);
export const warmed = (origin = ORIGIN) =>
  waitFor(() => expect(readSecretRequestPins(VIEWER, origin)).toEqual([pin]));
export const answerCard = async (label: string, secret = SAMPLE) => {
  if (label !== 'Decline')
    fireEvent.input(screen.getByRole('textbox'), { target: { value: secret } });
  const button = screen.getByRole('button', { name: label });
  await waitFor(() => expect(button).toHaveProperty('disabled', false));
  fireEvent.click(button);
};
