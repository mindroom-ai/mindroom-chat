import {
  ClientEvent,
  HTTPError,
  MatrixError,
  MatrixEvent,
  Method,
  Room,
  type MatrixClient,
} from 'matrix-js-sdk';
import { expect, it, vi } from 'vitest';
import { markClientDeactivated, onClientDeactivate } from './client/closeClient';
import { roomBoundRoster } from './protocol/roomAgentTrust';
import {
  MINDROOM_ACCOUNTS_STATE_EVENT,
  MINDROOM_ROUTER_STATE_EVENT,
} from './protocol/routerBinding';
import { responseTargetKeys } from '../lib/mindroomHttp';
import { MatrixHttpDiscoveryError } from '../lib/mindroomRequestError';
import {
  P2_RESPONSE,
  P3_REQUEST,
  P4_REQUEST,
  P4_RESPONSE,
  P5_REQUEST,
  P6_MXC,
  P7_LOCATION,
  P7_NULL,
} from './matrixHttp.testFixtures';
import { encodeBase64, envelopeBytes } from './matrixHttpEncoding';
import {
  HELLO_TIMEOUT_MS,
  HTTP_CANCEL_TYPE,
  HTTP_HELLO_RESPONSE_TYPE,
  HTTP_REQUEST_TYPE,
  HTTP_RESPONSE_TYPE,
  MIN_TIMEOUT_MS,
} from './matrixHttpProtocol';
import {
  setup,
  agent,
  deviceId,
  roomId,
  staleEpoch,
  getPath,
} from './matrixHttpTransport.testHarness';

it('keeps secret answers out of the generic carrier even for an agent target', async () => {
  const t = setup();
  const path = `/api/rooms/${encodeURIComponent(roomId)}/secret-requests/answer-1`;
  const response = await t.carrierFor(roomId, agent).send(path, { method: 'POST', body: '{}' });
  expect(response.status).toBe(404);
  expect(t.encryptToDeviceMessages).not.toHaveBeenCalled();
});

it('P2/P4: discovers without state and binds the response to its actual Matrix room and agent', async () => {
  const t = setup();
  await t.carrier.discover();
  expect(t.hellos).toHaveLength(1);
  expect(t.put).not.toHaveBeenCalled();
  const response = await t.carrier.send(getPath);
  expect(await response.json()).toEqual({ name: 'code' });
  expect(responseTargetKeys.get(response)).toBe(
    'matrix-peer:!room1%3Aexample.org:%40mindroom_code%3Aexample.org'
  );
  expect(t.hellos).toEqual([
    { v: 1, request_id: expect.any(String), scope: 'room', room_id: roomId },
  ]);
  expect(t.requests[0]).toMatchObject({
    v: 1,
    method: 'GET',
    path: P4_REQUEST.path,
    query: P4_REQUEST.query,
    headers: P4_REQUEST.headers,
  });
});

it('runs discovery and RPC without AbortSignal.any and releases the caller listener', async () => {
  const native = AbortSignal.any;
  AbortSignal.any = undefined as unknown as typeof native;
  try {
    const t = setup();
    const { signal } = new AbortController();
    const add = vi.spyOn(signal, 'addEventListener');
    const remove = vi.spyOn(signal, 'removeEventListener');
    expect((await t.carrier.send(getPath, { signal })).status).toBe(200);
    expect(remove).toHaveBeenCalledWith('abort', add.mock.calls[0]?.[1]);
  } finally {
    AbortSignal.any = native;
  }
});

it('paces background discoveries across rooms without spending their exchange timeout in line', async () => {
  vi.useFakeTimers();
  const t = setup();
  const rooms = Array.from({ length: 18 }, (_, i) => t.carrierFor(`!background${i}:example.org`));
  const pending = Promise.allSettled(
    rooms.map((carrier) => carrier.send(getPath, { background: true, timeoutMs: 30_000 }))
  );
  await vi.advanceTimersByTimeAsync(10_000);
  expect(t.hellos).toHaveLength(4);
  const foreground = t.carrier.send(getPath);
  await vi.advanceTimersByTimeAsync(0);
  expect((await foreground).status).toBe(200);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(await pending).toMatchObject(
    rooms.map(() => ({ status: 'fulfilled', value: { status: 200 } }))
  );
  expect(t.hellos).toHaveLength(19);
  expect(t.requests.map(({ timeout_ms }) => timeout_ms)).toEqual(Array(19).fill(30_000));
  await rooms[0]?.send(getPath, { background: true });
  expect(t.hellos).toHaveLength(19);
});

it('charges every hello recipient against the background account budget', async () => {
  vi.useFakeTimers();
  const devices = [deviceId, ...Array.from({ length: 7 }, (_, i) => `OTHER${i}`)];
  const t = setup(agent, true, devices);
  t.onHello.mockImplementation((request, recipients) => {
    // Force the fallback batch by not answering on the first device.
    const answer = recipients.find((id) => id !== deviceId);
    if (answer)
      t.emit(
        HTTP_HELLO_RESPONSE_TYPE,
        { ...P2_RESPONSE, request_id: request.request_id },
        agent,
        answer
      );
  });
  t.onHttp.mockImplementation((request, recipient) => t.reply(request, P4_RESPONSE, recipient));
  const pending = Promise.allSettled(
    [t.carrier, t.carrierFor('!b:example.org'), t.carrierFor('!c:example.org')].map((carrier) =>
      carrier.send(getPath, { background: true })
    )
  );
  await vi.advanceTimersByTimeAsync(9_999);
  expect(t.helloRecipientCounts).toEqual([1, 7, 1, 3]);
  await vi.advanceTimersByTimeAsync(2_000);
  expect(t.helloRecipientCounts).toEqual([1, 7, 1, 3]);
  await vi.advanceTimersByTimeAsync(2_001);
  expect(t.helloRecipientCounts).toEqual([1, 7, 1, 3, 1, 7]);
  expect(await pending).toMatchObject(
    Array(3).fill({ status: 'fulfilled', value: { status: 200 } })
  );
});

it.each([
  { scenario: 'normal send', lookupDelay: 0 },
  { scenario: 'slow fallback lookup', lookupDelay: 3_100 },
  { scenario: 'preferred 502', lookupDelay: 0, error: new HTTPError('Bad Gateway', 502) },
  {
    scenario: 'preferred 429',
    lookupDelay: 0,
    error: new MatrixError({ errcode: 'M_LIMIT_EXCEEDED', retry_after_ms: 100 }, 429),
  },
])(
  'reaches the twelfth device in the first background batch ($scenario)',
  async ({ lookupDelay, error }) => {
    vi.useFakeTimers();
    const devices = [deviceId, ...Array.from({ length: 11 }, (_, i) => `OTHER${i}`)];
    const live = devices[11]!;
    const t = setup(agent, true, devices);
    if (error) t.send.mockRejectedValueOnce(error);
    if (lookupDelay) {
      const start = Date.now();
      const crypto = t.mx.getCrypto()!;
      const lookup = crypto.getUserDeviceInfo.bind(crypto);
      let delayed = false;
      vi.spyOn(crypto, 'getUserDeviceInfo').mockImplementation(async (...args) => {
        if (!delayed && Date.now() - start === 2_000) {
          delayed = true;
          await new Promise((resolve) => setTimeout(resolve, lookupDelay));
        }
        return lookup(...args);
      });
    }
    const reply = t.onHello.getMockImplementation()!;
    t.onHello.mockImplementation((request, recipients, userId) => {
      if (recipients.includes(live)) reply(request, [live], userId);
    });
    t.onHttp.mockImplementation((request, recipient) => t.reply(request, P4_RESPONSE, recipient));
    const result = Promise.allSettled([t.carrier.send(getPath, { background: true })]);
    await vi.advanceTimersByTimeAsync(1_999 + lookupDelay);
    expect(t.onHello.mock.calls.flatMap(([, recipients]) => recipients)).not.toContain(live);
    await vi.advanceTimersByTimeAsync(1);
    expect(t.send.mock.calls.map(([, recipients]) => [...recipients.get(agent)!.keys()])).toEqual([
      [deviceId],
      devices.slice(1),
    ]);
    expect(await result).toMatchObject([{ status: 'fulfilled', value: { status: 200 } }]);
    expect(t.onHttp).toHaveBeenCalledWith(expect.anything(), live);
  }
);

it.each([1, 3])(
  'keeps the preferred retry timing in a %i-device room with budget',
  async (count) => {
    vi.useFakeTimers();
    const t = setup(agent, true, [
      deviceId,
      ...Array.from({ length: count - 1 }, (_, i) => `OTHER${i}`),
    ]);
    const times: number[] = [];
    const start = Date.now();
    const reply = t.onHello.getMockImplementation()!;
    t.onHello.mockImplementation((...args) => {
      const [, devices] = args;
      if (devices.length !== 1 || devices[0] !== deviceId) return;
      times.push(Date.now() - start);
      if (times.length === 3) reply(...args);
    });
    const result = Promise.allSettled([t.carrier.send(getPath, { background: true })]);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(times).toEqual([0, 2_000, 5_000]);
    expect(await result).toMatchObject([{ status: 'fulfilled', value: { status: 200 } }]);
  }
);

it.each([
  { count: 7, encryptionDelay: 0, expected: [0, 2_000] },
  { count: 11, encryptionDelay: 0, expected: [0, 2_000] },
  { count: 7, encryptionDelay: 2_100, expected: [2_100] },
])(
  'reaches the preferred device with $count devices and $encryptionDelay ms first encryption delay',
  async ({ count, encryptionDelay, expected }) => {
    vi.useFakeTimers();
    const t = setup(agent, true, [
      deviceId,
      ...Array.from({ length: count - 1 }, (_, i) => `OTHER${i}`),
    ]);
    if (encryptionDelay) {
      const encrypt = t.encryptToDeviceMessages.getMockImplementation()!;
      t.encryptToDeviceMessages.mockImplementationOnce(async (...args) => {
        await new Promise((resolve) => setTimeout(resolve, encryptionDelay));
        return encrypt(...args);
      });
    }
    const times: number[] = [];
    const start = Date.now();
    const reply = t.onHello.getMockImplementation()!;
    t.onHello.mockImplementation((request, recipients, userId) => {
      if (!recipients.includes(deviceId)) return;
      times.push(Date.now() - start);
      if (times.length === expected.length) reply(request, [deviceId], userId);
    });
    const result = Promise.allSettled([t.carrier.send(getPath, { background: true })]);
    await vi.advanceTimersByTimeAsync(expected.at(-1)! - 1);
    expect(times).toEqual(expected.slice(0, -1));
    await vi.advanceTimersByTimeAsync(1);
    expect(times).toEqual(expected);
    expect(await result).toMatchObject([{ status: 'fulfilled', value: { status: 200 } }]);
  }
);

const roomWithCreator = (mx: MatrixClient, id: string, creator: string, ...agents: string[]) => {
  const viewer = mx.getSafeUserId();
  const room = new Room(id, mx, viewer);
  const state = (type: string, sender: string, content: Record<string, unknown>, stateKey = '') =>
    new MatrixEvent({ type, room_id: id, sender, state_key: stateKey, content });
  room.currentState.setStateEvents([
    state('m.room.create', creator, { room_version: '12' }),
    state('m.room.power_levels', creator, {
      users: Object.fromEntries(agents.map((id) => [id, 100])),
    }),
    ...[viewer, ...agents, creator].map((userId) =>
      state('m.room.member', userId, { membership: 'join' }, userId)
    ),
  ]);
  return room;
};

it.each([3, 2])(
  'reaches the live device in a %i-device room with three slots free',
  async (count) => {
    vi.useFakeTimers();
    const devices = [deviceId, ...Array.from({ length: 7 }, (_, i) => `OTHER${i}`)];
    const t = setup(agent, true, devices);
    const secondRoom = '!second:example.org';
    const steward = '@mindroom_steward:example.org';
    const silent = '@mindroom_silent:example.org';
    const live = '@mindroom_live:example.org';
    const others = count === 3 ? [silent, live] : [silent];
    for (const id of [steward, ...others]) t.addAgent(id, secondRoom);
    const room = roomWithCreator(t.mx, secondRoom, steward, ...others);
    const getRoom = vi.mocked(t.mx.getRoom).getMockImplementation()!;
    vi.mocked(t.mx.getRoom).mockImplementation((id) => (id === secondRoom ? room : getRoom(id)));
    const carrier = t.carrierFor(secondRoom);
    carrier.update({
      scope: 'room',
      roomId: secondRoom,
      hintedDeviceIds: new Map(others.map((id) => [id, deviceId])),
    });
    // The eight-device room spends nine slots, including one rejected preferred send.
    t.send.mockRejectedValueOnce(new HTTPError('Bad Gateway', 502));
    const reply = t.onHello.getMockImplementation()!;
    let preferredHellos = 0;
    t.onHello.mockImplementation((request, recipients, userId) => {
      const answers =
        userId === live || (count === 2 && userId === steward && ++preferredHellos === 2);
      const responder = userId === agent ? devices[7] : answers ? deviceId : undefined;
      if (responder && recipients.includes(responder)) reply(request, [responder], userId);
    });
    t.onHttp.mockImplementation((request, recipient) => t.reply(request, P4_RESPONSE, recipient));
    const first = Promise.allSettled([
      t.carrierFor(roomId, agent).send(getPath, { background: true }),
    ]);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(await first).toMatchObject([{ status: 'fulfilled', value: { status: 200 } }]);
    expect(t.send.mock.calls.reduce((sum, [, peers]) => sum + peers.get(agent)!.size, 0)).toBe(9);
    t.onHello.mockClear();

    const second = Promise.allSettled([carrier.send(getPath, { background: true })]);
    await vi.advanceTimersByTimeAsync(2_999);
    expect(t.onHello.mock.calls.map(([, , userId]) => userId)).toEqual([steward]);
    await vi.advanceTimersByTimeAsync(1);
    expect(t.onHello.mock.calls.map(([, , userId]) => userId)).toEqual([
      steward,
      silent,
      count === 3 ? live : steward,
    ]);
    expect(await second).toMatchObject([{ status: 'fulfilled', value: { status: 200 } }]);
  }
);

it.each([1, 11])(
  'starts with an unhinted creator and reaches the advertised device after 2 s even if the first send stalls (%i creator devices)',
  async (creatorDevices) => {
    vi.useFakeTimers();
    const steward = '@mindroom_steward:example.org';
    const t = setup(steward, true, [
      deviceId,
      ...Array.from({ length: creatorDevices - 1 }, (_, i) => `OLD${i}`),
    ]);
    t.addAgent(agent, roomId);
    vi.mocked(t.mx.getRoom).mockReturnValue(roomWithCreator(t.mx, roomId, steward, agent));
    t.carrier.update({
      scope: 'room',
      roomId,
      hintedDeviceIds: new Map([[agent, deviceId]]),
    });
    t.onHello.mockImplementation((request, [device], userId) => {
      if (userId === agent)
        t.emit(
          HTTP_HELLO_RESPONSE_TYPE,
          { ...P2_RESPONSE, request_id: request.request_id },
          agent,
          device
        );
    });
    const deliver = t.send.getMockImplementation()!;
    const stalled = new Promise<never>(() => {});
    t.send.mockImplementationOnce(async (...args) => {
      await deliver(...args);
      return stalled;
    });
    const result = Promise.allSettled([t.carrier.send(getPath, { background: true })]);
    await vi.advanceTimersByTimeAsync(1_999);
    expect(t.onHello.mock.calls.map(([, , userId]) => userId)).toEqual([steward]);
    await vi.advanceTimersByTimeAsync(1);
    expect(t.onHello.mock.calls.map(([, , userId]) => userId)).toContain(agent);
    expect(await result).toMatchObject([{ status: 'fulfilled', value: { status: 200 } }]);
    expect(t.hellos.every((hello) => hello === t.hellos[0])).toBe(true);
    expect(t.hellos[0]).toMatchObject({ room_id: roomId, scope: 'room' });
  }
);

it.each(['timeout', 'hint'] as const)(
  'rediscovers a replacement signed device after %s without replaying a mutation',
  async (reason) => {
    vi.useFakeTimers();
    const replacement = 'NEW_DEVICE';
    const t = setup(agent, true, [deviceId, replacement]);
    const leave = '/api/call-transcripts/v1/calls/call-1/leave';
    const first = t.carrier.send(getPath);
    await vi.advanceTimersByTimeAsync(0);
    await first;
    t.onHello.mockImplementation((request, recipients) => {
      if (recipients.includes(replacement))
        t.emit(
          HTTP_HELLO_RESPONSE_TYPE,
          { ...P2_RESPONSE, request_id: request.request_id },
          agent,
          replacement
        );
    });
    t.onHttp.mockImplementation((request, recipient) => {
      if (recipient === replacement) t.reply(request, P4_RESPONSE, recipient);
    });

    if (reason === 'timeout') {
      const rejected = expect(
        t.carrier.send(leave, { method: 'POST', timeoutMs: 1_000 })
      ).rejects.toMatchObject({ outcomeUnknown: true });
      await vi.advanceTimersByTimeAsync(1_000);
      await rejected;
      expect(t.onHttp.mock.calls.map(([, recipient]) => recipient)).toEqual([deviceId, deviceId]);
    } else {
      t.carrier.update({ scope: 'room', roomId, hintedDeviceIds: new Map([[agent, replacement]]) });
    }
    const refreshed = t.carrier.send(getPath);
    await vi.advanceTimersByTimeAsync(0);
    await expect(refreshed).resolves.toMatchObject({ status: 200 });
    expect(t.onHttp).toHaveBeenLastCalledWith(expect.anything(), replacement);
    expect(t.hellos).toHaveLength(2);
  }
);

it('keeps an authenticated call target agent-scoped when its election has to be refreshed', async () => {
  const t = setup();
  const joined = await t.carrier.send(getPath);
  const targetKey = responseTargetKeys.get(joined);
  expect(targetKey).toBeDefined();
  const path = '/api/call-transcripts/v1/calls/call-1/leave';
  await t.carrier.send(path, { method: 'POST', targetKey });
  expect(t.hellos).toHaveLength(1);
  t.restart();
  t.onHttp.mockImplementationOnce((request) =>
    t.reply(request, {
      v: 1,
      error: { code: 'epoch_mismatch', message: 'Restarted.', retryable: true },
    })
  );
  await expect(t.carrier.send(path, { method: 'POST', targetKey })).rejects.toMatchObject({
    status: 409,
  });
  await expect(t.carrier.send(path, { method: 'POST', targetKey })).resolves.toMatchObject({
    status: 200,
  });
  expect(t.hellos.map(({ scope }) => scope)).toEqual(['room', 'agent']);
});

it('does not dispatch a pinned write when the caller loses authority during encryption', async () => {
  const t = setup();
  const preflight = await t.carrier.send(getPath);
  const targetKey = responseTargetKeys.get(preflight);
  expect(targetKey).toBeDefined();
  let authorized = true;
  const encrypt = t.encryptToDeviceMessages.getMockImplementation()!;
  t.encryptToDeviceMessages.mockImplementationOnce((...args) => {
    authorized = false;
    return encrypt(...args);
  });
  await expect(
    t.carrier.send(
      '/api/call-transcripts/v1/calls/call-1/leave',
      { method: 'POST', targetKey },
      () => authorized
    )
  ).rejects.toMatchObject({ name: 'AbortError' });
  expect(t.put).toHaveBeenCalledOnce();
});

it('P3: probes the addressed agent and can read the built-in plugin list', async () => {
  const t = setup();
  const carrier = t.carrierFor(roomId, agent);
  expect((await carrier.send('/api/plugins')).status).toBe(200);
  expect(t.hellos).toEqual([{ ...P3_REQUEST, request_id: expect.any(String) }]);
  expect(t.requests).toHaveLength(1);
  expect(t.requests[0]).toMatchObject({ method: 'GET', path: '/api/plugins' });
});

it.each([
  ['PATCH', '/api/plugins/demo/items'],
  ['GET', '/api/github/status'],
  ['POST', '/api/github/request'],
])('dispatches %s %s over Matrix HTTP', async (method, path) => {
  const t = setup();
  await expect(t.carrier.send(`${path}?a=1`, { method })).resolves.toMatchObject({ status: 200 });
  expect(t.requests).toMatchObject([{ method, path, query: 'a=1' }]);
});

it('rejects integrity-checked requests without sending to Matrix', async () => {
  const t = setup();
  await expect(
    t.carrier.send('/api/plugins/demo/items', { integrity: 'sha256-...' })
  ).rejects.toMatchObject({ status: 400 });
  expect(t.send).not.toHaveBeenCalled();
});

it.each([
  ['DELETE', 204],
  ['GET', 205],
  ['GET', 304],
  ['HEAD', 200],
  ['GET', 302],
] as const)('P7: returns %s %s without body or redirect following', async (method, status) => {
  const t = setup();
  t.onHttp.mockImplementation((request) =>
    t.reply(request, { ...(status === 302 ? P7_LOCATION : P7_NULL), status })
  );
  const response = await t.carrier.send(getPath, { method });
  expect(response.status).toBe(status);
  expect(response.body).toBeNull();
  expect(response.headers.get('location')).toBe(
    status === 302 ? P7_LOCATION.headers.location : null
  );
  expect(t.requests).toHaveLength(1);
});

it('P8: keeps 24 KiB inline, switches after the UTF-8 envelope cap and after the raw byte cap', async () => {
  vi.useFakeTimers();
  vi.stubGlobal('window', globalThis);
  const t = setup();
  const upload = vi.spyOn(t.mx, 'uploadContent').mockResolvedValue({ content_uri: P6_MXC.url });
  const body = new Uint8Array(24576);
  await t.carrier.send(P5_REQUEST.path, { method: 'POST', body });
  expect(t.requests[0]?.body_b64).toBe(encodeBase64(body));
  const path = `/api/rooms/${'x'.repeat(2048 - '/api/rooms//triggers'.length)}/triggers`;
  const query = 'q'.repeat(4096);
  const headers = { 'content-type': 'a'.repeat(4096), accept: 'b'.repeat(4078) };
  await t.carrier.send(`${path}?${query}`, { method: 'POST', body, headers });
  const { body_mxc, ...envelope } = t.requests[1]!;
  expect(envelopeBytes({ ...envelope, body_b64: encodeBase64(body) })).toBeGreaterThan(40960);
  expect(body_mxc).toMatchObject({ v: 'v2', size: 24576 });
  expect(envelopeBytes(t.requests[1])).toBeLessThanOrEqual(40960);
  let completeUpload!: () => void;
  upload.mockReturnValueOnce(
    new Promise((resolve) => {
      completeUpload = () => resolve({ content_uri: P6_MXC.url });
    })
  );
  const startedAt = Date.now();
  const pending = t.carrier.send(P4_REQUEST.path.replace('/profile', '/workspace/file'), {
    method: 'PUT',
    body: new Uint8Array(24577),
    timeoutMs: 5_000,
  });
  await vi.waitFor(() => expect(upload).toHaveBeenCalledTimes(2));
  await vi.advanceTimersByTimeAsync(2_000);
  completeUpload();
  await pending;
  expect(t.requests[2]).toMatchObject({
    body_mxc: { v: 'v2', size: 24577 },
    timeout_ms: 5_000 - (Date.now() - startedAt),
    expires_at_ms: P2_RESPONSE.server_time_ms + 5_000,
  });
});

const rewritePath = '/api/composer/v1/rewrite';

const delayHello = (t: ReturnType<typeof setup>, ms: number, epoch = P2_RESPONSE.epoch) => {
  t.onHello.mockImplementation((request) => {
    setTimeout(() => {
      t.emit(HTTP_HELLO_RESPONSE_TYPE, { ...P2_RESPONSE, request_id: request.request_id, epoch });
    }, ms);
  });
};

it('gives a cold foreground GET its full exchange timeout after a slow hello', async () => {
  vi.useFakeTimers();
  const t = setup();
  delayHello(t, 10_000);
  const result = t.carrier.send(getPath, { method: 'GET', timeoutMs: 30_000 });

  await vi.advanceTimersByTimeAsync(10_000);
  await expect(result).resolves.toMatchObject({ status: 200 });
  expect(t.requests).toMatchObject([{ timeout_ms: 30_000 }]);
});

it('times out before dispatch when a cold hello outlasts the POST budget', async () => {
  vi.useFakeTimers();
  const t = setup();
  delayHello(t, 6_000);
  const rejected = vi.fn<(error: unknown) => void>();
  void t.carrier.send(rewritePath, { method: 'POST', timeoutMs: 5_000 }).catch(rejected);

  await vi.advanceTimersByTimeAsync(4_999);
  expect(rejected).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(rejected).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      status: 0,
      message: 'MindRoom Matrix HTTP request timed out.',
      outcomeUnknown: undefined,
    })
  );
  await vi.advanceTimersByTimeAsync(1_000);
  expect(t.carrier.hasPeer).toBe(true); // The shared discovery still completed.
  expect(t.onHttp).not.toHaveBeenCalled();
});

it('spends only the remaining POST budget waiting for a reply after cold hello', async () => {
  vi.useFakeTimers();
  const t = setup();
  delayHello(t, 3_000);
  t.onHttp.mockImplementation(() => undefined);
  const rejected = vi.fn<(error: unknown) => void>();
  void t.carrier.send(rewritePath, { method: 'POST', timeoutMs: 5_000 }).catch(rejected);

  await vi.advanceTimersByTimeAsync(4_999);
  expect(t.onHttp).toHaveBeenCalledTimes(1);
  expect(rejected).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(rejected).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ status: 0, outcomeUnknown: true })
  );
});

it('shares the original POST deadline across an idempotent epoch mismatch retry', async () => {
  vi.useFakeTimers();
  const t = setup();
  await t.carrier.discover();
  t.restart();
  delayHello(t, 1_000, staleEpoch);
  t.onHttp
    .mockImplementationOnce((request) => {
      setTimeout(() => {
        t.reply(request, {
          v: 1,
          error: { code: 'epoch_mismatch', message: 'Restarted.', retryable: true },
        });
      }, 2_000);
    })
    .mockImplementation(() => undefined);
  const rejected = vi.fn<(error: unknown) => void>();
  void t.carrier
    .send(rewritePath, { method: 'POST', idempotent: true, timeoutMs: 5_000 })
    .catch(rejected);

  await vi.advanceTimersByTimeAsync(4_999);
  expect(t.requests).toMatchObject([{ epoch: P2_RESPONSE.epoch }, { epoch: staleEpoch }]);
  expect(rejected).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(rejected).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ status: 0, outcomeUnknown: undefined })
  );
});

it.each([0, -1])('rejects a POST budget of %i ms before discovery', async (timeoutMs) => {
  const t = setup();
  await expect(t.carrier.send(rewritePath, { method: 'POST', timeoutMs })).rejects.toMatchObject({
    status: 0,
    message: 'MindRoom Matrix HTTP request timed out.',
    outcomeUnknown: undefined,
  });
  expect(t.onHello).not.toHaveBeenCalled();
  expect(t.onHttp).not.toHaveBeenCalled();
});

it.each([
  ['GET', false],
  ['HEAD', false],
  ['POST', false],
  ['PUT', false],
  ['DELETE', false],
  ['POST', true],
] as const)(
  'N8: refreshes stale hello, replaying only reads or idempotent RPCs (%s, %s)',
  async (method, idempotent) => {
    const t = setup();
    await t.carrier.send(getPath);
    t.restart();
    t.onHttp
      .mockImplementationOnce((request) =>
        t.reply(request, {
          v: 1,
          error: {
            code: 'epoch_mismatch',
            message: 'Server restarted; refresh hello before retrying.',
            retryable: true,
            retry_after_ms: 1000,
          },
        })
      )
      .mockImplementation((request) => t.reply(request, { v: 1, status: 204, headers: {} }));
    const sent = t.carrier.send(idempotent ? rewritePath : getPath, { method, idempotent });
    if (method === 'GET' || method === 'HEAD' || idempotent) {
      await expect(sent).resolves.toMatchObject({ status: 204 });
      expect(t.hellos).toHaveLength(2);
      expect(t.requests).toHaveLength(3);
    } else {
      await expect(sent).rejects.toMatchObject({ status: 409, outcomeUnknown: false });
      expect(t.requests).toHaveLength(2);
      await t.carrier.send(getPath);
      expect(t.hellos).toHaveLength(2);
    }
    expect(t.requests[1]?.epoch).toBe(P2_RESPONSE.epoch);
    expect(t.requests[2]?.epoch).toBe(staleEpoch);
  }
);

it.each([
  [rewritePath, { idempotent: true }, 2],
  ['/api/github/request', { githubProxyReadPath: '/graphql' }, 2],
  ['/api/github/request', {}, 1],
] as const)(
  'bounds POST envelopes on repeated epoch mismatch (%s, %j)',
  async (path, init, count) => {
    const t = setup();
    t.onHttp.mockImplementation((request) => {
      t.restart(request.epoch === staleEpoch ? 'ep_11111111111111111111111111111111' : staleEpoch);
      t.reply(request, {
        v: 1,
        error: { code: 'epoch_mismatch', message: 'Stale epoch', retryable: true },
      });
    });
    await expect(t.carrier.send(path, { method: 'POST', ...init })).rejects.toMatchObject({
      status: 409,
      outcomeUnknown: false,
    });
    expect(t.hellos).toHaveLength(count);
    expect(t.requests).toHaveLength(count);
    expect(t.put).toHaveBeenCalledTimes(count);
  }
);

it('still rejects GET with a body before discovering a peer', async () => {
  const t = setup();
  await expect(
    t.carrier.send(getPath, { method: 'GET', idempotent: true, body: 'data' })
  ).rejects.toMatchObject({ status: 400 });
  expect(t.hellos).toEqual([]);
});

it.each([false, true])(
  'never blindly retransmits a POST without a reply (idempotent: %s)',
  async (idempotent) => {
    vi.useFakeTimers();
    const t = setup();
    t.onHttp.mockImplementation(() => undefined);
    const sent = t.carrier.send(rewritePath, { method: 'POST', timeoutMs: 7000, idempotent });
    const rejected = expect(sent).rejects.toMatchObject({
      status: 0,
      outcomeUnknown: idempotent ? undefined : true,
    });
    await vi.advanceTimersByTimeAsync(6000);
    expect(t.send).toHaveBeenCalledTimes(1); // one hello
    expect(t.put).toHaveBeenCalledTimes(1);
    expect(
      t.encryptToDeviceMessages.mock.calls.filter(([type]) => type === HTTP_REQUEST_TYPE)
    ).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1100);
    await rejected;
    expect(t.put).toHaveBeenCalledTimes(1);
  }
);

it.each(['before', 'after'] as const)(
  'enforces a sub-minimum local timeout %s dispatch without changing the wire minimum',
  async (phase) => {
    vi.useFakeTimers();
    const t = setup();
    await t.carrier.discover();
    if (phase === 'before') t.encryptToDeviceMessages.mockReturnValueOnce(new Promise(() => {}));
    t.onHttp.mockImplementation(() => undefined);
    const rejected = vi.fn<(error: unknown) => void>();
    void t.carrier.send(P5_REQUEST.path, { method: 'POST', timeoutMs: 250 }).catch(rejected);

    await vi.advanceTimersByTimeAsync(249);
    expect(rejected).not.toHaveBeenCalled();
    if (phase === 'after') {
      expect(t.requests).toMatchObject([
        { timeout_ms: MIN_TIMEOUT_MS, expires_at_ms: P2_RESPONSE.server_time_ms + 250 },
      ]);
    } else {
      expect(t.put).not.toHaveBeenCalled();
    }
    await vi.advanceTimersByTimeAsync(1);
    expect(rejected).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        status: 0,
        message:
          phase === 'after'
            ? 'MindRoom did not confirm the mutation outcome.'
            : 'MindRoom Matrix HTTP request timed out.',
        outcomeUnknown: phase === 'after' ? true : undefined,
      })
    );
  }
);

it.each([
  [
    'retry_after_ms',
    () => Response.json({ errcode: 'M_LIMIT_EXCEEDED', retry_after_ms: 1000 }, { status: 429 }),
  ],
  [
    'Retry-After',
    () => new Response('rate limited', { status: 429, headers: { 'Retry-After': '1' } }),
  ],
] as const)(
  'pre-acceptance 429 honors %s and retries only the same ciphertext and transaction ID',
  async (_hint, response) => {
    vi.useFakeTimers();
    const t = setup();
    await t.carrier.send(getPath);
    t.put.mockResolvedValueOnce(response());
    const sent = t.carrier.send(P5_REQUEST.path, { method: 'POST' });
    await vi.advanceTimersByTimeAsync(999);
    expect(t.put).toHaveBeenCalledTimes(2); // initial GET and the rate-limited POST
    await vi.advanceTimersByTimeAsync(1);
    await expect(sent).resolves.toMatchObject({ status: 200 });
    expect(t.put).toHaveBeenCalledTimes(3);
    expect(t.put.mock.calls[1]).toEqual(t.put.mock.calls[2]);
    expect(
      t.encryptToDeviceMessages.mock.calls.filter(([type]) => type === HTTP_REQUEST_TYPE)
    ).toHaveLength(2);
  }
);

it('does not resend a mutation after fetch rejects a redirect', async () => {
  const t = setup();
  t.put.mockRejectedValueOnce(new TypeError('unexpected redirect'));
  await expect(t.carrier.send(P5_REQUEST.path, { method: 'POST' })).rejects.toMatchObject({
    status: 0,
    outcomeUnknown: true,
  });
  expect(t.put).toHaveBeenCalledTimes(1);
});

it('does not retry the PUT or refresh the token after a homeserver 401', async () => {
  const tokenRefreshFunction = vi.fn(async () => ({ accessToken: 'refreshed' }));
  const t = setup(agent, true, [deviceId], { refreshToken: 'refresh', tokenRefreshFunction });
  await t.carrier.send(getPath);
  t.put.mockRestore();
  t.send.mockRestore();
  const fetch = vi
    .spyOn(t.mx.http, 'fetch')
    .mockResolvedValueOnce(Response.json({ errcode: 'M_UNKNOWN_TOKEN' }, { status: 401 }))
    .mockResolvedValue(Response.json({}));
  await expect(t.carrier.send(getPath)).rejects.toMatchObject({ httpStatus: 401 });
  expect(fetch).toHaveBeenCalledExactlyOnceWith(
    expect.any(URL),
    expect.objectContaining({
      method: 'PUT',
      headers: expect.objectContaining({ Authorization: 'Bearer matrix-token' }),
    })
  );
  expect(new URL(fetch.mock.calls[0]![0]).pathname).toMatch(
    /^\/_matrix\/client\/v3\/sendToDevice\/m\.room\.encrypted\//
  );
  expect(tokenRefreshFunction).not.toHaveBeenCalled();
});

it('aborts the mutation PUT without waiting for a concurrent SDK token refresh', async () => {
  let finishRefresh!: (tokens: { accessToken: string }) => void;
  const refreshed = new Promise<{ accessToken: string }>((resolve) => {
    finishRefresh = resolve;
  });
  const tokenRefreshFunction = vi.fn(() => refreshed);
  const t = setup(agent, true, [deviceId], { refreshToken: 'refresh', tokenRefreshFunction });
  await t.carrier.send(getPath);
  t.put.mockRestore();
  t.send.mockRestore();
  const rpc = vi.fn<typeof t.mx.http.fetch>(() => new Promise(() => undefined));
  const refreshRequest = vi
    .spyOn(t.mx.http, 'fetch')
    .mockImplementation((url, init) =>
      init?.method === 'PUT' ? rpc(url, init) : Promise.resolve(Response.json({}))
    )
    .mockResolvedValueOnce(Response.json({ errcode: 'M_UNKNOWN_TOKEN' }, { status: 401 }));
  const other = t.mx.http.authedRequest(Method.Get, '/account/whoami');
  await vi.waitFor(() => expect(tokenRefreshFunction).toHaveBeenCalledTimes(1));

  const caller = new AbortController();
  const sent = expect(
    t.carrier.send(P5_REQUEST.path, { method: 'POST', signal: caller.signal })
  ).rejects.toMatchObject({ name: 'AbortError', outcomeUnknown: true });
  try {
    await vi.waitFor(() => expect(rpc).toHaveBeenCalledTimes(1));
  } finally {
    caller.abort();
    finishRefresh({ accessToken: 'refreshed' });
    await other;
  }
  await sent;
  expect(rpc.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
  expect(rpc).toHaveBeenCalledTimes(1);
  expect(refreshRequest).toHaveBeenCalledTimes(3); // unrelated GET, RPC PUT, refreshed GET
});

it('does not dispatch an RPC without an access token', async () => {
  const t = setup();
  await t.carrier.send(getPath);
  vi.spyOn(t.mx, 'getAccessToken').mockReturnValue(null);
  await expect(t.carrier.send(P5_REQUEST.path, { method: 'POST' })).rejects.toMatchObject({
    message: 'No Matrix access token is available.',
    status: 0,
    outcomeUnknown: undefined,
  });
  expect(t.put).toHaveBeenCalledTimes(1);
});

it.each([
  ['timeout', 0],
  ['body_too_large', 413],
  ['mxc_upload_failed', 502],
  ['internal_error', 500],
] as const)('reports %s after a mutation without retrying', async (code, status) => {
  const t = setup();
  t.onHttp.mockImplementation((req) =>
    t.reply(req, {
      v: 1,
      error: { code, message: code, retryable: code !== 'timeout' && code !== 'body_too_large' },
    })
  );
  await expect(t.carrier.send(P5_REQUEST.path, { method: 'POST' })).rejects.toMatchObject({
    status,
    outcomeUnknown: true,
  });
  expect(t.requests).toHaveLength(1);
});

it.each([
  ['POST', '/api/rooms/%21r%3Aex/secret-requests/id'],
  ['PUT', '/api/github/token'],
  ['DELETE', '/api/github/token'],
  ['GET', '/api/github/request'],
  ['POST', '/api/github/status'],
  ['POST', '/api/plugins'],
  ['GET', '/api/plugins//items'],
  ['POST', '/api/client-sessions'],
  ['GET', '/v1/desktop/owned-agents'],
  ['POST', '/api/computers/sessions'],
  ['POST', '/api/config/load'],
  ['GET', '/api/health'],
  ['POST', '/api/dictation/v1/refine'],
])('N12: does not transport excluded %s %s', async (method, path) => {
  const t = setup();
  if (path.startsWith('/api/')) expect((await t.carrier.send(path, { method })).status).toBe(404);
  else await expect(t.carrier.send(path, { method })).rejects.toMatchObject({ status: 400 });
  expect(t.send).not.toHaveBeenCalled();
  expect(t.requests).toEqual([]);
});

it('N13: a foreign or non-concrete sender cannot satisfy either frontend waiter', async () => {
  const t = setup();
  const impostors = ['@alice:other.org', 'alice'];
  t.onHello.mockImplementation((req) => {
    const hello = { ...P2_RESPONSE, request_id: req.request_id };
    for (const sender of impostors) t.emit(HTTP_HELLO_RESPONSE_TYPE, hello, sender);
    t.emit(HTTP_HELLO_RESPONSE_TYPE, hello, agent, null);
    t.emit(HTTP_HELLO_RESPONSE_TYPE, hello);
  });
  t.onHttp.mockImplementation((req) => {
    const response = { ...P4_RESPONSE, request_id: req.request_id, status: 201 };
    for (const sender of impostors) t.emit(HTTP_RESPONSE_TYPE, response, sender);
    t.emit(HTTP_RESPONSE_TYPE, response, agent, null);
    t.emit(HTTP_RESPONSE_TYPE, response, agent, 'other-device');
    t.emit(HTTP_RESPONSE_TYPE, response, agent, deviceId, 'wrong-key');
    t.reply(req);
  });
  expect((await t.carrier.send(getPath)).status).toBe(200);
});

it.each([
  ['@mindroom_code:other.org', true],
  [agent, false],
  [agent, null],
] as const)('N14: fails closed for untrusted %s (owner-signed: %s)', async (id, signed) => {
  const t = setup(id, signed);
  await expect(t.carrier.send(getPath)).rejects.toMatchObject({ status: 0 });
  expect(t.encryptToDeviceMessages).not.toHaveBeenCalled();
  expect(t.send).not.toHaveBeenCalled();
});

it.each(['@custom_bot:example.org', '@mindroom_code:other.org'])(
  'N14: a real creator-bound roster does not grant Matrix HTTP trust to %s',
  async (candidate) => {
    const t = setup(candidate);
    const viewer = t.mx.getSafeUserId();
    const creator = '@creator:other.org';
    const room = new Room(roomId, t.mx, viewer);
    const state = (
      type: string,
      stateKey: string,
      sender: string,
      content: Record<string, unknown>
    ) => new MatrixEvent({ type, room_id: roomId, state_key: stateKey, sender, content });
    room.currentState.setStateEvents([
      state('m.room.create', '', creator, { room_version: '12' }),
      state('m.room.power_levels', '', creator, { state_default: 50, users_default: 0 }),
      ...[viewer, creator, candidate].map((id) =>
        state('m.room.member', id, id, { membership: 'join' })
      ),
      state(MINDROOM_ROUTER_STATE_EVENT, '', creator, { user_id: creator }),
      state(MINDROOM_ACCOUNTS_STATE_EVENT, creator, creator, { accounts: [candidate] }),
    ]);
    vi.mocked(t.mx.getRoom).mockReturnValue(room);
    expect(roomBoundRoster(room)?.roster).toContain(candidate);
    await expect(t.carrier.send(getPath)).rejects.toMatchObject({ status: 0 });
    expect(t.encryptToDeviceMessages).not.toHaveBeenCalled();
    expect(t.send).not.toHaveBeenCalled();
  }
);

it.each(['left the room', 'rotated its key without answering hello'])(
  'does not dispatch to a cached peer that %s',
  async (change) => {
    vi.useFakeTimers();
    const t = setup();
    await t.carrier.send(getPath);
    const left = change === 'left the room';
    if (left) t.members.delete(agent);
    else {
      t.rotate();
      t.onHello.mockImplementation(() => undefined);
    }
    const pending = t.carrier.send(P5_REQUEST.path, { method: 'POST' });
    const answer = expect(pending).rejects.toBeInstanceOf(MatrixHttpDiscoveryError);
    await vi.advanceTimersByTimeAsync(left ? 0 : HELLO_TIMEOUT_MS);
    await answer;
    await expect(pending).rejects.toMatchObject({ status: 0, outcomeUnknown: undefined });
    // Olm can resend one unanswered hello; its request ID stays the same.
    expect(new Set(t.hellos.map(({ request_id }) => request_id)).size).toBe(left ? 1 : 2);
    expect(t.requests).toHaveLength(1);
    expect(t.put).toHaveBeenCalledOnce();
  }
);

it.each([
  ['POST', P5_REQUEST.path],
  ['GET', '/api/dictation/v1/status'],
])('rediscovers a rotated online peer before %s %s', async (method, path) => {
  const t = setup();
  await t.carrier.send(getPath);
  t.rotate();

  await expect(t.carrier.send(path, { method })).resolves.toMatchObject({ status: 200 });
  expect(t.hellos).toHaveLength(2);
  expect(t.requests).toHaveLength(2);
  expect(t.requests[1]).toMatchObject({ method, path });
  expect(t.put).toHaveBeenCalledTimes(2);
  expect(JSON.parse(String(t.put.mock.lastCall?.[1]?.body))).toMatchObject({
    messages: { [agent]: { [deviceId]: { ciphertext: { 'curve-b': expect.anything() } } } },
  });
});

it('shares four FIFO slots across rooms and bots and removes an aborted waiter without transmitting', async () => {
  vi.useFakeTimers();
  const t = setup();
  t.onHttp.mockImplementation(() => undefined);
  const pending = [0, 1, 2, 3].map((i) => t.carrier.send(`${getPath}&i=${i}`));
  await vi.advanceTimersByTimeAsync(0);
  expect(t.requests).toHaveLength(4);
  expect(t.hellos).toHaveLength(1); // Single-flight room election.
  const second = t.addAgent('@mindroom_other:example.org', '!other:example.org');
  await second.discover();
  expect(t.hellos).toHaveLength(2);
  const stop = new AbortController();
  const aborted = expect(
    second.send(`${getPath}&i=4`, { signal: stop.signal })
  ).rejects.toMatchObject({ name: 'AbortError' });
  pending.push(
    second.send(`${getPath}&i=5`, { timeoutMs: 5_000 }),
    t.carrier.send(`${getPath}&i=6`)
  );
  await vi.advanceTimersByTimeAsync(2_000);
  expect(t.requests).toHaveLength(4);
  stop.abort();
  await aborted;
  t.reply(t.requests[0]!);
  await vi.advanceTimersByTimeAsync(0);
  expect(t.requests).toHaveLength(5);
  expect(t.requests[4]).toMatchObject({
    query: `${P4_REQUEST.query}&i=5`,
    timeout_ms: 3_000,
    expires_at_ms: P2_RESPONSE.server_time_ms + 5_000,
  });
  t.reply(t.requests[1]!);
  await vi.advanceTimersByTimeAsync(0);
  expect(t.requests).toHaveLength(6);
  expect(t.requests[5]?.query).toBe(`${P4_REQUEST.query}&i=6`);
  for (const request of t.requests.slice(2)) t.reply(request);
  expect((await Promise.all(pending)).map(({ status }) => status)).toEqual(Array(6).fill(200));
  expect(t.mx.listenerCount(ClientEvent.ReceivedToDeviceMessage)).toBe(0);
});

it('rediscovers across carriers after a refusal without replaying a sent write or discarding a valid reply', async () => {
  vi.useFakeTimers();
  const t = setup();
  const other = t.carrierFor('!other:example.org');
  await Promise.all([t.carrier.discover(), other.discover()]);
  t.onHttp.mockImplementation(() => undefined);
  const sent = expect(t.carrier.send(rewritePath, { method: 'POST' })).rejects.toMatchObject({
    status: 409,
  });
  const results = Promise.all([
    ...Array.from({ length: 3 }, () => t.carrier.send(getPath)),
    other.send(rewritePath, { method: 'POST' }),
  ]);
  await vi.advanceTimersByTimeAsync(0);
  expect(t.requests).toHaveLength(4);
  t.restart();
  const error = { code: 'epoch_mismatch', message: 'Restarted.', retryable: true };
  t.reply(t.requests[0]!, { v: 1, error });
  await sent;
  await vi.advanceTimersByTimeAsync(0);
  expect(t.requests.filter(({ method }) => method === 'POST').map(({ epoch }) => epoch)).toEqual([
    P2_RESPONSE.epoch,
    staleEpoch,
  ]);
  for (const request of t.requests.slice(1, 4))
    t.emit(HTTP_RESPONSE_TYPE, { ...P4_RESPONSE, request_id: request.request_id });
  t.reply(t.requests[4]!);
  expect((await results).map(({ status }) => status)).toEqual(Array(4).fill(200));

  t.onHello.mockImplementation(({ request_id }) =>
    t.emit(HTTP_HELLO_RESPONSE_TYPE, { ...P2_RESPONSE, request_id })
  );
  await expect(t.carrier.send(getPath)).rejects.toBeInstanceOf(MatrixHttpDiscoveryError);
  expect(t.hellos).toHaveLength(5); // Two more hellos, but neither permits dispatch.
  expect(t.requests).toHaveLength(5);
});

const admissionRefusal = (
  code = 'overloaded',
  delay: { retry_after_ms?: number } = { retry_after_ms: 1_000 }
) => ({
  v: 1,
  error: { code, message: 'Try later.', retryable: true, ...delay },
});

it('resends a refused write with a new ID after the delay without holding a slot', async () => {
  vi.useFakeTimers();
  const t = setup();
  t.onHttp.mockImplementationOnce((request) => t.reply(request, admissionRefusal()));
  const write = t.carrier.send(rewritePath, { method: 'POST' });
  for (let i = 0; i < 4; i += 1) t.onHttp.mockImplementationOnce(() => undefined);
  const result = Promise.all([write, ...Array.from({ length: 4 }, () => t.carrier.send(getPath))]);
  await vi.advanceTimersByTimeAsync(999);
  expect(t.requests.map(({ method }) => method)).toEqual(['POST', 'GET', 'GET', 'GET', 'GET']);
  for (const request of t.requests.slice(1)) t.reply(request);
  await vi.advanceTimersByTimeAsync(1);
  expect((await result).map(({ status }) => status)).toEqual(Array(5).fill(200));
  expect(t.requests[5]).toMatchObject({ method: 'POST', path: rewritePath, timeout_ms: 29_000 });
  expect(t.requests[5]?.request_id).not.toBe(t.requests[0]?.request_id);
});

it('stops resending a refused write on sign-out but still sends a new write', async () => {
  vi.useFakeTimers();
  const t = setup();
  const refusal = admissionRefusal();
  t.onHttp.mockImplementationOnce((request) => t.reply(request, refusal));
  const write = t.carrier.send(rewritePath, { method: 'POST' }).catch((error: unknown) => error);
  await vi.advanceTimersByTimeAsync(0);
  expect(t.requests).toHaveLength(1);
  markClientDeactivated(t.mx);
  await vi.advanceTimersByTimeAsync(1_000);
  expect(await write).toMatchObject({ status: 503, body: refusal.error, outcomeUnknown: false });
  expect(t.requests).toHaveLength(1);
  expect((await t.carrier.send(rewritePath, { method: 'POST' })).status).toBe(200);
  expect(t.requests).toHaveLength(2);
});

it.each([
  ['deadline', 2_500, 3],
  ['retry cap', undefined, 4],
  ['abort', undefined, 1],
  ['missing hint', undefined, 1],
] as const)('bounds admission retries on %s', async (reason, timeoutMs, sends) => {
  vi.useFakeTimers();
  const t = setup();
  const caller = new AbortController();
  t.onHttp.mockImplementation((request) =>
    t.reply(request, admissionRefusal('rate_limited', reason === 'missing hint' ? {} : undefined))
  );
  const result = t.carrier
    .send(rewritePath, { method: 'POST', timeoutMs, signal: caller.signal })
    .catch((error: unknown) => error);
  await vi.advanceTimersByTimeAsync(0);
  if (reason === 'abort') {
    caller.abort();
    await expect(result).resolves.toMatchObject({ name: 'AbortError' });
  }
  await vi.advanceTimersByTimeAsync(5_000);
  await expect(result).resolves.toMatchObject({ status: reason === 'abort' ? 0 : 429 });
  expect(t.requests).toHaveLength(sends);
});

it('cancels only abandoned GET and HEAD requests, once and to the original device', async () => {
  vi.useFakeTimers();
  const t = setup();
  t.onHttp.mockImplementation(() => undefined);
  const aborts = ['GET', 'HEAD', 'POST', 'HEAD'].map((method) => {
    const controller = new AbortController();
    const pending = t.carrier.send(getPath, {
      method,
      idempotent: true,
      signal: controller.signal,
    });
    return { controller, pending };
  });
  const results = Promise.allSettled(aborts.map(({ pending }) => pending));
  await vi.advanceTimersByTimeAsync(0);
  expect(t.requests).toHaveLength(4);
  t.reply(t.requests[3]!, P7_NULL); // Abort in the same turn as the authenticated reply.
  aborts.forEach(({ controller }) => controller.abort());
  t.reply(t.requests[0]!, P7_NULL); // A reply after the abort does not undo cancellation.
  await results;
  await vi.advanceTimersByTimeAsync(0);
  expect(t.cancels).toEqual(
    t.requests.slice(0, 2).map(({ request_id }) => ({
      content: { v: 1, request_id },
      userId: agent,
      device: deviceId,
    }))
  );

  const caller = new AbortController();
  const leaving = new AbortController();
  onClientDeactivate(t.mx, () => leaving.abort());
  const ended = Promise.allSettled([
    t.carrier.send(getPath, { timeoutMs: 100 }),
    t.carrier.send(getPath, { signal: caller.signal }),
    t.carrier.send(getPath, { signal: leaving.signal }),
  ]);
  await vi.advanceTimersByTimeAsync(100);
  const encrypt = t.encryptToDeviceMessages.getMockImplementation()!;
  t.encryptToDeviceMessages.mockImplementationOnce((...args) => {
    markClientDeactivated(t.mx); // While the first cancel encrypts; before the second can start.
    return encrypt(...args);
  });
  caller.abort();
  await ended;
  await vi.advanceTimersByTimeAsync(0);
  expect
    .soft(t.encryptToDeviceMessages.mock.calls.filter(([type]) => type === HTTP_CANCEL_TYPE))
    .toHaveLength(3);
  expect(t.cancels).toHaveLength(2);
});

it('lets waiting foreground requests go before waiting background ones', async () => {
  vi.useFakeTimers();
  const t = setup();
  await t.carrier.discover();
  t.onHttp.mockImplementation(() => undefined);
  const send = (i: number, background = false) =>
    t.carrier.send(`${getPath}&i=${i}`, { background });
  const order = () => t.requests.map(({ query }) => String(query).split('&i=')[1]);
  const pending = [0, 1, 2, 3, 4, 5].map((i) => send(i, true));
  await vi.advanceTimersByTimeAsync(0);
  // Background work may use every slot while nothing else is waiting.
  expect(order()).toEqual(['0', '1', '2', '3']);
  pending.push(send(6), send(7));
  await vi.advanceTimersByTimeAsync(0);
  for (let i = 0; i < 8; i += 1) {
    t.reply(t.requests[i]!);
    await vi.advanceTimersByTimeAsync(0);
  }
  expect(order()).toEqual(['0', '1', '2', '3', '6', '7', '4', '5']);
  await Promise.all(pending);
});
