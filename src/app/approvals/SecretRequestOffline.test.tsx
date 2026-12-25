// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { getDefaultStore } from 'jotai';
import { ClientEvent, createClient, MatrixEvent, Room } from 'matrix-js-sdk';
import type { CryptoApi } from 'matrix-js-sdk/lib/crypto-api';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { getComputerServicePreferenceAtom } from '../computer/computerServiceSettings';
import { disposeMindroomTransports } from '../computer/mindroomTransportLifecycle';
import { readSecretRequestPins, SecretRequestPinsFeature } from '../computer/secretRequestPins';
import { ClientConfigProvider, type ClientConfig } from '../config/useClientConfig';
import { MatrixClientProvider } from '../matrix/hooks/useMatrixClient';
import { decodeBase64 } from '../matrix/matrixHttpEncoding';
import { P2_RESPONSE, P6_MXC } from '../matrix/matrixHttp.testFixtures';
import {
  HTTP_HELLO_REQUEST_TYPE,
  HTTP_HELLO_RESPONSE_TYPE,
  HTTP_REQUEST_TYPE,
  HTTP_RESPONSE_TYPE,
  type HelloResponse,
} from '../matrix/matrixHttpProtocol';
import { secretRequestPath, type SecretRequest } from '../matrix/protocol/secretRequest';
import { SecretRequestCard } from './SecretRequestCard';

const VIEWER = '@alice:example.org';
const AGENT = '@mindroom_helper:example.org';
const ROOM = '!room:example.org';
const ORIGIN = 'https://chosen.example.org';
const ELSEWHERE = 'https://other.example.org';
const HTTP = 'http://127.0.0.1:8765';
const REQUEST_ID = 'answer-1';
const PATH = secretRequestPath(ROOM, REQUEST_ID);
const SAMPLE = 'example-value';
const pin = {
  user_id: AGENT,
  device_id: 'PINNED',
  ed25519: 'A'.repeat(43),
  curve25519: `${'B'.repeat(42)}A`,
};
const other = { ...pin, device_id: 'OTHER', curve25519: `${'C'.repeat(42)}A` };
const preference = (origin: string | null) =>
  getDefaultStore().set(getComputerServicePreferenceAtom(VIEWER), origin);
const clients: ReturnType<typeof createClient>[] = [];

beforeEach(() => localStorage.clear());
afterEach(() => {
  cleanup();
  clients.splice(0).forEach(disposeMindroomTransports);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const setup = () => {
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
  const matrix = async (url: RequestInfo | URL, init?: RequestInit) => {
    expect(String(url)).toContain('/sendToDevice/m.room.encrypted/');
    expect(init).toMatchObject({ method: 'PUT', redirect: 'error', cache: 'no-store' });
    expect(String(init?.body)).not.toContain(SAMPLE);
    const { messages } = JSON.parse(String(init?.body)) as {
      messages: Record<string, Record<string, { ciphertext: Record<string, { body: string }> }>>;
    };
    expect(Object.keys(messages)).toEqual([AGENT]);
    expect(Object.keys(messages[AGENT]!)).toEqual([pin.device_id]);
    const ciphertext = messages[AGENT]![pin.device_id]!.ciphertext;
    expect(Object.keys(ciphertext)).toEqual([pin.curve25519]);
    const index = Number(ciphertext[pin.curve25519]!.body.split('-')[1]);
    const { type, envelope } = outbound[index]!;
    const hello = type === HTTP_HELLO_REQUEST_TYPE;
    deliver(hello ? HTTP_HELLO_RESPONSE_TYPE : HTTP_RESPONSE_TYPE, {
      v: 1,
      epoch: P2_RESPONSE.epoch,
      ...(hello ? { ...replies.hello, server_time_ms: Date.now() } : replies.post),
      request_id: envelope.request_id,
    });
    return Response.json({});
  };
  put.mockImplementation(matrix);
  return {
    mx,
    publish,
    devices,
    encryption,
    encrypt,
    outbound,
    put,
    matrix,
    queue,
    sdkSend,
    upload,
    replies,
  };
};

const network = () => {
  const link = { offline: false, stallHealth: false };
  const readPins = vi.fn<(origin: string) => Promise<Response>>(async () =>
    Response.json({ v: 1, devices: [pin] })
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
    if (url.pathname.endsWith('/health'))
      return Response.json({ status: 'ok', service: 'mindroom' });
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
    if (url.pathname === '/api/client-sessions')
      return Response.json({
        session_token: 'client-fixture',
        expires_at: Date.now() / 1000 + 3600,
      });
    expect(url.pathname).toBe(PATH);
    return post();
  });
  vi.stubGlobal('fetch', fetch);
  return { fetch, link, readPins, post };
};

const requestBase = () => ({
  requestId: REQUEST_ID,
  requesterId: VIEWER,
  status: 'pending' as const,
  expiresAt: Date.now() + 15 * 60_000,
  reason: 'To call the sample service.',
});
const keyRequest = (): SecretRequest => ({
  ...requestBase(),
  kind: 'key',
  service: 'example',
  displayName: 'Example',
  hosts: ['api.example.org'],
  replaces: false,
});
const temporaryRequest = (): SecretRequest => ({
  ...requestBase(),
  kind: 'temporary',
  env: 'EXAMPLE',
  keep: { memory: 900, disk: 86400 },
  kept: null,
});
const view = (
  t: ReturnType<typeof setup>,
  request?: SecretRequest,
  computers: NonNullable<ClientConfig['mindroom']>['computers'] = { apiUrl: ORIGIN }
) => (
  <MatrixClientProvider value={t.mx}>
    <ClientConfigProvider value={{ mindroom: { computers } }}>
      <SecretRequestPinsFeature />
      {request && <SecretRequestCard request={request} roomId={ROOM} agentUserId={AGENT} />}
    </ClientConfigProvider>
  </MatrixClientProvider>
);
const warmed = (origin = ORIGIN) =>
  waitFor(() => expect(readSecretRequestPins(VIEWER, origin)).toEqual([pin]));
const answerCard = async (label: string, secret = SAMPLE) => {
  if (label !== 'Decline')
    fireEvent.input(screen.getByRole('textbox'), { target: { value: secret } });
  const button = screen.getByRole('button', { name: label });
  await waitFor(() => expect(button).toHaveProperty('disabled', false));
  fireEvent.click(button);
};

it.each([
  [keyRequest, 'Save', { secret: SAMPLE }, 'Saved, waiting for the agent'],
  [temporaryRequest, 'Send', { secret: SAMPLE, keep: 'memory' }, 'Sent, waiting for the agent'],
  [keyRequest, 'Decline', { decline: true }, 'Declined, waiting for the agent'],
  [temporaryRequest, 'Decline', { decline: true }, 'Declined, waiting for the agent'],
] as const)(
  'warms through Settings, reloads offline, and answers %s with %s on the exact device',
  async (makeRequest, label, body, waiting) => {
    const net = network();
    const initial = setup();
    const shell = render(view(initial, undefined, {}));
    act(() => {
      preference(ORIGIN);
    });
    await warmed();
    shell.unmount();

    net.link.offline = true;
    const offline = setup();
    offline.publish(ORIGIN);
    const request = makeRequest();
    const card = render(view(offline, request, {}));
    await answerCard(label);
    await screen.findByText(waiting);
    expect(net.post).not.toHaveBeenCalled();
    expect(offline.outbound.map(({ type }) => type)).toEqual([
      HTTP_HELLO_REQUEST_TYPE,
      HTTP_REQUEST_TYPE,
    ]);
    expect(offline.outbound[0]?.envelope).toMatchObject({ scope: 'agent', room_id: ROOM });
    const envelope = offline.outbound[1]?.envelope;
    expect(envelope).toMatchObject({ v: 1, method: 'POST', path: PATH });
    expect(envelope).not.toHaveProperty('body_mxc');
    expect(JSON.parse(new TextDecoder().decode(decodeBase64(envelope?.body_b64, 100)))).toEqual(
      body
    );
    expect(offline.put).toHaveBeenCalledTimes(2);
    expect(offline.queue).not.toHaveBeenCalled();
    expect(offline.sdkSend).not.toHaveBeenCalled();
    expect(offline.upload).not.toHaveBeenCalled();
    expect(JSON.stringify(localStorage)).not.toContain(SAMPLE);
    card.rerender(
      view(offline, { ...request, status: label === 'Decline' ? 'declined' : 'saved' }, {})
    );
    expect(screen.queryByText(waiting)).toBeNull();
    expect(screen.queryByRole('textbox')).toBeNull();
  }
);

it('uses the pin after a bounded safe probe even with a cached direct session', async () => {
  const net = network();
  const t = setup();
  render(view(t, keyRequest()));
  await warmed();
  const decline = screen.getByRole('button', { name: 'Decline' });
  await waitFor(() => expect(decline).toHaveProperty('disabled', false));
  net.link.stallHealth = true;
  vi.useFakeTimers();
  fireEvent.click(decline);
  await act(async () => {
    await vi.advanceTimersByTimeAsync(1999);
  });
  expect(t.put).not.toHaveBeenCalled();
  await act(async () => {
    await vi.advanceTimersByTimeAsync(1);
  });
  vi.useRealTimers();
  await screen.findByText('Declined, waiting for the agent');
  expect(net.post).not.toHaveBeenCalled();
  expect(t.put).toHaveBeenCalledTimes(2);
});

it.each([ORIGIN, HTTP])('posts directly while %s is reachable', async (origin) => {
  const net = network();
  const t = setup();
  render(view(t, keyRequest(), { apiUrl: origin }));
  await answerCard('Save');
  await screen.findByText('Saved, waiting for the agent');
  expect(net.fetch).toHaveBeenCalledWith(
    `${origin}${PATH}`,
    expect.objectContaining({
      method: 'POST',
      body: JSON.stringify({ secret: SAMPLE }),
      redirect: 'error',
      cache: 'no-store',
      credentials: 'omit',
    })
  );
  expect(t.encryption).not.toHaveBeenCalled();
  if (origin === HTTP) expect(net.readPins).not.toHaveBeenCalled();
});

it.each([
  'missing',
  'expired',
  'device',
  'ed25519',
  'curve25519',
  'unsigned',
  'left',
  'unselected',
] as const)('will not start Olm when the pin/room/origin is %s', async (reason) => {
  const net = network();
  const t = setup();
  const shell = render(view(t));
  await warmed();
  if (reason === 'expired')
    vi.spyOn(Date, 'now').mockImplementation(() => new Date().getTime() + 30 * 86400_000);
  if (reason === 'missing') localStorage.clear();
  if (reason === 'device') t.devices.records = [other];
  if (reason === 'ed25519') t.devices.records = [{ ...pin, ed25519: other.curve25519 }];
  if (reason === 'curve25519') t.devices.records = [{ ...pin, curve25519: other.curve25519 }];
  if (reason === 'unsigned') t.devices.signed = false;
  if (reason === 'left')
    t.mx.getRoom(ROOM)?.currentState.setStateEvents([
      new MatrixEvent({
        type: 'm.room.member',
        state_key: AGENT,
        sender: AGENT,
        room_id: ROOM,
        content: { membership: 'leave' },
      }),
    ]);
  if (reason === 'unselected') t.publish(ELSEWHERE);
  net.link.offline = true;
  shell.rerender(view(t, keyRequest()));
  if (reason === 'unselected')
    await screen.findByText('Entering keys is not available on this server.');
  else {
    await answerCard('Save');
    await screen.findByRole('alert');
  }
  expect(t.encryption).not.toHaveBeenCalled();
  expect(net.post).not.toHaveBeenCalled();
});

it.each(['batch', 'curve', 'rotation', 'pin cleared'] as const)(
  'refuses dispatch after encryption with %s',
  async (reason) => {
    const net = network();
    const t = setup();
    t.encryption.mockImplementation(async (...args) => {
      const result = await t.encrypt(...args);
      if (args[0] === HTTP_REQUEST_TYPE) {
        const chunk = result.batch[0]!;
        if (reason === 'batch') result.batch.push({ ...chunk, deviceId: other.device_id });
        if (reason === 'curve')
          chunk.payload.ciphertext = { [pin.curve25519]: {}, [other.curve25519]: {} };
        if (reason === 'rotation') t.devices.records = [{ ...pin, ed25519: other.curve25519 }];
        if (reason === 'pin cleared') localStorage.clear();
      }
      return result;
    });
    render(view(t, keyRequest()));
    await warmed();
    net.link.offline = true;
    await answerCard('Save');
    await screen.findByRole('alert');
    expect(t.put).toHaveBeenCalledTimes(1);
    expect(net.post).not.toHaveBeenCalled();
  }
);

it.each([4097, 3800])(
  'refuses oversized inline data (%i bytes) without a sidecar',
  async (length) => {
    const net = network();
    const t = setup();
    t.replies.hello = {
      ...t.replies.hello,
      capabilities: {
        ...P2_RESPONSE.capabilities,
        max_inline_bytes: 4096,
        max_envelope_json_bytes: 4096,
      },
    };
    render(view(t, keyRequest()));
    await warmed();
    net.link.offline = true;
    await answerCard('Save', 'x'.repeat(length));
    expect((await screen.findByRole('alert')).textContent).toContain(
      'too large to send over Matrix'
    );
    expect(t.outbound.map(({ type }) => type)).toEqual([HTTP_HELLO_REQUEST_TYPE]);
    expect(t.upload).not.toHaveBeenCalled();
  }
);

it.each(['direct refusal', 'direct loss', 'Matrix rate limit', 'Matrix MXC reply'] as const)(
  'does not switch or resubmit on %s',
  async (result) => {
    const net = network();
    const t = setup();
    const request = keyRequest();
    const card = render(view(t, request));
    await warmed();
    net.link.offline = result.startsWith('Matrix');
    if (result === 'direct refusal')
      net.post.mockResolvedValue(new Response(null, { status: 403 }));
    if (result === 'direct loss') net.post.mockRejectedValue(new TypeError('Response lost'));
    if (result === 'Matrix rate limit')
      t.put
        .mockImplementationOnce(t.matrix)
        .mockResolvedValueOnce(Response.json({ errcode: 'M_LIMIT_EXCEEDED' }, { status: 429 }));
    if (result === 'Matrix MXC reply')
      t.replies.post = { status: 200, headers: {}, body_mxc: P6_MXC };
    await answerCard('Save');
    const alert = await screen.findByRole('alert');
    if (result !== 'direct refusal') {
      expect(alert.textContent).toContain('Wait for the agent');
      expect(screen.getByRole('textbox')).toHaveProperty('value', '');
      fireEvent.click(screen.getByRole('button', { name: 'Decline' }));
      if (result === 'direct loss') {
        card.unmount();
        render(view(t, request));
        expect((await screen.findByRole('alert')).textContent).toContain('Wait for the agent');
        fireEvent.click(screen.getByRole('button', { name: 'Decline' }));
      }
    }
    expect(t.put).toHaveBeenCalledTimes(net.link.offline ? 2 : 0);
    expect(net.post).toHaveBeenCalledTimes(net.link.offline ? 0 : 1);
    expect(screen.queryByText('Saved, waiting for the agent')).toBeNull();
  }
);
