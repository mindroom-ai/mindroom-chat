// @vitest-environment jsdom
import { App as NativeApp, type StateChangeListener } from '@capacitor/app';
import { Capacitor, type PluginListenerHandle } from '@capacitor/core';
import { Network } from '@capacitor/network';
import { getDefaultStore } from 'jotai';
import { createClient, type MatrixClient } from 'matrix-js-sdk';
import { afterEach, expect, it, vi, type Mock } from 'vitest';
import * as config from '../config/useClientConfig';
import { MatrixHttpDiscoveryError, MindroomServerError } from '../lib/mindroomRequestError';
import {
  DEFAULT_TIMEOUT_MS,
  matrixPeerKey,
  readMindroomJson,
  responseTargetKeys,
  type MindroomCarrier,
} from '../lib/mindroomHttp';
import { closeClient } from '../matrix/client/closeClient';
import * as sessionsModule from './clientSessions';
import { ClientSessions } from './clientSessions';
import { getComputerServicePreferenceAtom } from './computerServiceSettings';
import { MatrixHttpCarrier } from '../matrix/matrixHttpTransport';
import { agent, roomId, setup as setupMatrix } from '../matrix/matrixHttpTransport.testHarness';
import {
  directMindroomTransport,
  isDirectOriginEligible,
  MindroomTransport,
  mindroomTransport,
} from './mindroomTransport';
import { DirectOriginHealth, mindroomTransports } from './mindroomTransportLifecycle';

vi.mock('@capacitor/app', () => ({ App: { addListener: vi.fn() } }));
vi.mock('@capacitor/network', () => ({ Network: { addListener: vi.fn() } }));

const ORIGIN = 'https://mindroom.example';
const HEALTH = '/api/client-sessions/health';
const healthReply = () => Response.json({ status: 'ok', service: 'mindroom' });
const legacyHealthReply = () => Response.json({}, { status: 404 });
const configureDeployment = () =>
  vi.spyOn(config, 'getClientConfig').mockReturnValue({
    mindroom: { computers: { apiUrl: ORIGIN } },
  });
const blackhole = new Promise<Response>(() => undefined);
const PATH = '/api/plugins/demo/items';
const GITHUB = '/api/github/request';
const githubReadPath = '/repos/owner/repo/pulls';
const githubRead = {
  method: 'POST',
  githubProxyReadPath: githubReadPath,
  body: JSON.stringify({ method: 'GET', path: githubReadPath }),
};
const RPC = '/api/composer/v1/rewrite';
const replayablePost = { method: 'POST', idempotent: true, timeoutMs: 70_000 };
const sessionReply = (ttl = 3600) =>
  Response.json({ session_token: 'session', expires_at: Date.now() / 1000 + ttl });
const urlsAndMethods = (request: Mock<typeof fetch>) =>
  request.mock.calls.map(([url, init]) => [url, init?.method]);
const after = <T>(ms: number, value: () => T) =>
  new Promise<T>((resolve) => {
    setTimeout(() => resolve(value()), ms);
  });
const deferredResponse = () => {
  let resolve!: (value: Response) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<Response>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

const fake = (hybrid = true, hasPeer = true, advertised = false) => {
  const target = vi.fn<(init?: RequestInit) => Promise<Response>>(async () =>
    Response.json({ plugins: [] })
  );
  const signIn = vi.fn<() => Promise<Response>>(async () => sessionReply());
  const probe = vi.fn(async (): Promise<Response> => healthReply());
  const request = vi.fn<typeof fetch>((url, init) =>
    String(url).endsWith(HEALTH)
      ? probe()
      : String(url).endsWith('/api/client-sessions')
        ? signIn()
        : target(init)
  );
  const sessions = new ClientSessions({
    apiUrl: ORIGIN,
    getOpenIdToken: async () => ({
      access_token: 'openid',
      token_type: 'Bearer',
      matrix_server_name: 'example.org',
      expires_in: 60,
    }),
    request,
  });
  const send = vi.fn<MindroomCarrier['send']>(async () => new Response('matrix'));
  const sendNow = vi.fn(async () => undefined);
  const matrix = { hasPeer, advertised, send, sendNow, discover: vi.fn(async () => undefined) };
  const transport = new MindroomTransport(ORIGIN, ORIGIN, sessions, hybrid ? matrix : undefined);
  disposals.add(transport);
  return { probe, signIn, target, request, send, matrix, transport, sessions };
};

const disposals = new Set<MindroomTransport>();
const realHybridClients = new Set<MatrixClient>();
afterEach(() => {
  realHybridClients.forEach(closeClient);
  realHybridClients.clear();
  disposals.forEach((transport) => transport.dispose());
  disposals.clear();
  vi.mocked(Network.addListener).mockReset();
  vi.mocked(NativeApp.addListener).mockReset();
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const sharedOrigin = (
  mx = createClient({ baseUrl: 'https://matrix.example', userId: '@viewer:matrix.example' })
) => {
  realHybridClients.add(mx);
  const direct = fake(false);
  vi.spyOn(sessionsModule, 'clientSessions').mockReturnValue(direct.sessions);
  const room = (
    roomId = '!room:matrix.example',
    { advertised, directOrigin = ORIGIN }: { advertised?: boolean; directOrigin?: string } = {}
  ) => mindroomTransport(mx, { directOrigin, matrix: { scope: 'room', roomId, advertised } });
  return { mx, direct, room };
};

it('allows HTTP loopback origins on HTTPS web pages but not HTTP LAN origins', () => {
  vi.stubGlobal('location', { protocol: 'https:' });
  expect(isDirectOriginEligible('http://127.0.0.1:8765')).toBe(true);
  expect(isDirectOriginEligible('http://localhost:8765')).toBe(true);
  expect(isDirectOriginEligible('http://[::1]:8765')).toBe(true);
  expect(isDirectOriginEligible('http://192.168.1.50:8765')).toBe(false);
  expect(isDirectOriginEligible(ORIGIN)).toBe(true);
});

it('rejects both HTTP and HTTPS loopback origins on native platforms', () => {
  vi.stubGlobal('location', { protocol: 'https:' });
  vi.spyOn(Capacitor, 'isNativePlatform').mockReturnValue(true);
  expect(isDirectOriginEligible('http://127.0.0.1:8765')).toBe(false);
  expect(isDirectOriginEligible('https://127.0.0.1')).toBe(false);
});

it('does not cache or install carriers and listeners for a closed Matrix client', async () => {
  const mx = createClient({ baseUrl: 'https://matrix.example', userId: '@viewer:matrix.example' });
  closeClient(mx);
  const listen = vi.spyOn(window, 'addEventListener');
  const target = {
    directOrigin: ORIGIN,
    matrix: { scope: 'room' as const, roomId: '!room:matrix.example' },
  };
  const transport = mindroomTransport(mx, target);
  expect(transport.hasMatrix).toBe(false);
  await expect(transport.send(PATH)).rejects.toMatchObject({ status: 0 });
  expect(mindroomTransport(mx, target)).not.toBe(transport);
  expect(mindroomTransports.has(mx)).toBe(false);
  expect(listen.mock.calls.filter(([event]) => event === 'online')).toHaveLength(0);
});

it('validates cold Direct with a simple unauthenticated GET before obtaining a session', async () => {
  const { transport, request, send } = fake(true, false, true);
  expect(transport.hasDirect).toBe(true);
  expect(transport.hasMatrix).toBe(true);
  const response = await transport.send(PATH);
  expect(responseTargetKeys.get(response)).toBe(ORIGIN);
  expect(request.mock.calls[0]).toEqual([
    `${ORIGIN}${HEALTH}`,
    {
      method: 'GET',
      credentials: 'omit',
      cache: 'no-store',
      redirect: 'error',
      headers: { Accept: 'application/json' },
      signal: expect.any(AbortSignal),
    },
  ]);
  expect(urlsAndMethods(request).slice(1)).toEqual([
    [`${ORIGIN}/api/client-sessions`, 'POST'],
    [`${ORIGIN}${PATH}`, undefined],
  ]);
  await transport.send(PATH);
  expect(request).toHaveBeenCalledTimes(4);
  expect(send).not.toHaveBeenCalled();
});

it.each([
  ['HTML portal', () => new Response('<h1>login</h1>')],
  ['HTML 404', () => new Response('<h1>404</h1>', { status: 404 })],
  [
    'misleading 404 content type',
    () => new Response('{}', { status: 404, headers: { 'Content-Type': 'application/jsonp' } }),
  ],
  ['redirect', () => Response.redirect('https://portal.example')],
  ['bad gateway', () => Response.json({ status: 'ok', service: 'mindroom' }, { status: 502 })],
  ['unavailable', () => Response.json({ status: 'ok', service: 'mindroom' }, { status: 503 })],
  ['gateway timeout', () => Response.json({ status: 'ok', service: 'mindroom' }, { status: 504 })],
  ['wrong service', () => Response.json({ status: 'ok', service: 'other' })],
  ['not ok', () => Response.json({ status: 'error', service: 'mindroom' })],
  ['not a record', () => Response.json([{ status: 'ok', service: 'mindroom' }])],
  ['invalid JSON', () => new Response('{', { headers: { 'Content-Type': 'application/json' } })],
] as const)(
  'rejects %s without signing in or falling back to the legacy probe',
  async (_invalid, make) => {
    const { probe, transport, request, send } = fake();
    probe.mockImplementationOnce(async () => make());
    expect(await (await transport.send(PATH)).text()).toBe('matrix');
    expect(await (await transport.send(PATH)).text()).toBe('matrix');
    expect(request).toHaveBeenCalledOnce();
    expect(send).toHaveBeenCalledTimes(2);
  }
);

it('remembers a JSON 404 on this origin and validates the authenticated legacy endpoint', async () => {
  configureDeployment();
  const {
    mx,
    direct: { probe, request, target },
    room,
  } = sharedOrigin();
  const cancel = vi.fn();
  probe.mockResolvedValueOnce(
    new Response(new ReadableStream({ cancel }), {
      status: 404,
      headers: { 'Content-Type': 'Application/JSON; charset=utf-8' },
    })
  );
  const route = room();
  await route.send(PATH);
  expect(cancel).toHaveBeenCalledOnce();
  const legacy = request.mock.calls[2];
  expect(legacy).toEqual([
    `${ORIGIN}/api/plugins`,
    expect.objectContaining({ method: 'GET', redirect: 'error' }),
  ]);
  expect(new Headers(legacy?.[1]?.headers).get('Authorization')).toBe('Bearer session');
  const failed = vi.fn();
  target.mockResolvedValueOnce(
    new Response(new ReadableStream({ cancel: failed }), { status: 503 })
  );
  const matrix = vi
    .spyOn(MatrixHttpCarrier.prototype, 'send')
    .mockResolvedValue(new Response('matrix'));
  window.dispatchEvent(new Event('online'));
  await Promise.resolve();
  expect(request).toHaveBeenCalledTimes(4); // Even configured legacy origins wait for a request.
  expect(await (await route.send(PATH)).text()).toBe('matrix');
  expect(probe).toHaveBeenCalledOnce();
  expect(failed).toHaveBeenCalledOnce();
  expect(matrix).toHaveBeenCalledOnce();
  expect(mindroomTransports.get(mx)?.origins.get(ORIGIN)?.state.kind).toBe('matrix');
});

it.each([
  ['online', false],
  ['online', true],
  ['visibility', true],
] as const)(
  'does not probe a removed personal server on %s (legacy: %s)',
  async (source, legacy) => {
    vi.useFakeTimers();
    const hidden = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
    const {
      mx,
      direct: { probe, request },
      room,
    } = sharedOrigin();
    const store = getDefaultStore();
    const preference = getComputerServicePreferenceAtom(mx.getSafeUserId());
    expect(store.set(preference, ORIGIN)).toBe(true);
    try {
      if (legacy) probe.mockResolvedValueOnce(legacyHealthReply());
      await room().send(PATH);
      request.mockClear();
      expect(store.set(preference, null)).toBe(true);

      if (source === 'online') window.dispatchEvent(new Event('online'));
      else {
        hidden.mockReturnValue('hidden');
        document.dispatchEvent(new Event('visibilitychange'));
        await vi.advanceTimersByTimeAsync(2_000);
        hidden.mockReturnValue('visible');
        document.dispatchEvent(new Event('visibilitychange'));
      }
      await vi.advanceTimersByTimeAsync(0);
      expect(request).not.toHaveBeenCalled();
    } finally {
      store.set(preference, null);
    }
  }
);

it('lets a current aggregate recover a legacy origin during cooldown after reconnect', async () => {
  const {
    mx,
    direct: { probe, request, target },
    room,
  } = sharedOrigin();
  probe.mockResolvedValueOnce(legacyHealthReply());
  await room().send(PATH);
  const aggregate = directMindroomTransport(mx, ORIGIN)!;
  const path = '/api/client/triggers';
  target.mockRejectedValueOnce(new TypeError('offline'));
  await expect(aggregate.send(path)).rejects.toMatchObject({ status: 0 });
  request.mockClear();

  window.dispatchEvent(new Event('online'));
  await Promise.resolve();
  expect(request).not.toHaveBeenCalled();
  expect(responseTargetKeys.get(await aggregate.send(path, { skipDirectWhenDown: true }))).toBe(
    ORIGIN
  );
  expect(urlsAndMethods(request)).toEqual([
    [`${ORIGIN}/api/plugins`, 'GET'],
    [`${ORIGIN}${path}`, undefined],
  ]);
});

it.each([false, true])(
  'requires a live request to switch passive recovery to the legacy endpoint (joins: %s)',
  async (joins) => {
    vi.useFakeTimers();
    configureDeployment();
    const {
      direct: { probe, request },
      room,
    } = sharedOrigin();
    const route = room();
    await route.send(PATH);
    request.mockClear();
    const health = deferredResponse();
    probe.mockReturnValueOnce(health.promise);
    window.dispatchEvent(new Event('online'));
    const pending = joins ? route.send(PATH) : undefined;
    expect(urlsAndMethods(request)).toEqual([[`${ORIGIN}${HEALTH}`, 'GET']]);

    health.resolve(legacyHealthReply());
    await vi.advanceTimersByTimeAsync(0);
    if (!joins) expect(request).toHaveBeenCalledOnce();
    expect(responseTargetKeys.get(await (pending ?? route.send(PATH)))).toBe(ORIGIN);
    expect(urlsAndMethods(request)).toEqual([
      [`${ORIGIN}${HEALTH}`, 'GET'],
      [`${ORIGIN}/api/plugins`, 'GET'],
      [`${ORIGIN}${PATH}`, undefined],
    ]);
  }
);

it.each([() => Response.json({ plugins: {} }), () => new Response('[]')])(
  'rejects a legacy probe without a JSON plugins array',
  async (legacy) => {
    const { probe, target, transport } = fake();
    probe.mockResolvedValueOnce(Response.json({}, { status: 404 }));
    target.mockResolvedValueOnce(legacy());
    expect(await (await transport.send(PATH)).text()).toBe('matrix');
    expect(target).toHaveBeenCalledOnce();
  }
);

it.each([
  [401, false],
  [403, true],
  [429, false],
  [500, false],
  [502, true],
  [503, true],
  [504, true],
])(
  'applies the normal sign-in failover policy to legacy probe status %i',
  async (status, failover) => {
    const { probe, signIn, target, transport, send } = fake();
    const body = { detail: 'Sign-in refused' };
    probe.mockResolvedValueOnce(Response.json({}, { status: 404 }));
    signIn.mockResolvedValueOnce(Response.json(body, { status }));
    const write = transport.send(PATH, { method: 'POST' });
    if (failover) expect(await (await write).text()).toBe('matrix');
    else await expect(write).rejects.toMatchObject({ status, body });
    expect(target).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledTimes(failover ? 1 : 0);
  }
);

it.each(['token', 'direct request'] as const)(
  'bounds the legacy probe without aborting sign-in for a shared %s caller',
  async (caller) => {
    vi.useFakeTimers();
    const { probe, signIn, transport, request, send, target } = fake();
    probe.mockResolvedValueOnce(legacyHealthReply());
    signIn.mockImplementationOnce(() => after(5_000, sessionReply));
    const pending = transport.send(PATH);
    await vi.advanceTimersByTimeAsync(0);
    const signal = request.mock.lastCall?.[1]?.signal;
    expect(signIn).toHaveBeenCalledOnce();
    const shared =
      caller === 'token'
        ? transport.token()
        : transport.request(PATH, { carrier: 'direct', timeoutMs: 8_000 });
    const completed = expect(shared).resolves.toEqual(
      caller === 'token' ? 'session' : { plugins: [] }
    );

    await vi.advanceTimersByTimeAsync(3_999);
    expect(send).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(await (await pending).text()).toBe('matrix');
    expect(signal?.aborted).toBe(false);
    expect(target).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1_000);
    await completed;
    expect(signIn).toHaveBeenCalledOnce();
    expect(target).toHaveBeenCalledTimes(caller === 'token' ? 0 : 1);
  }
);

it.each([
  [250, false, false],
  [2_000, false, true],
  [2_000, true, false],
] as const)(
  'warms a cold advertised peer only if the foreground probe lingers (%dms, background: %s)',
  async (ms, background, warms) => {
    vi.useFakeTimers();
    const { probe, transport, matrix, send, request } = fake(true, false, true);
    probe.mockImplementationOnce(() => (ms < 400 ? after(ms, healthReply) : blackhole));
    const pending = transport.send(PATH, { background });
    await vi.advanceTimersByTimeAsync(399);
    expect(matrix.discover).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(matrix.discover).toHaveBeenCalledTimes(warms ? 1 : 0);
    await vi.advanceTimersByTimeAsync(1_600);
    if (ms === 2_000) {
      expect(await (await pending).text()).toBe('matrix');
      expect(request).toHaveBeenCalledOnce();
      expect(request.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
    } else {
      expect(responseTargetKeys.get(await pending)).toBe(ORIGIN);
      expect(send).not.toHaveBeenCalled();
    }
  }
);

it('coalesces the cold probe across rooms and lets an aborted caller leave without demoting', async () => {
  const {
    direct: { probe, request, target },
    room,
  } = sharedOrigin();
  const pending = deferredResponse();
  probe.mockReturnValueOnce(pending.promise);
  const caller = new AbortController();
  const aborted = expect(room().send(PATH, { signal: caller.signal })).rejects.toMatchObject({
    name: 'AbortError',
  });
  const stays = room('!another:matrix.example', { directOrigin: `${ORIGIN}:443/` }).send(PATH);
  caller.abort();
  await aborted;
  expect(probe).toHaveBeenCalledOnce();
  expect(request.mock.lastCall?.[1]?.signal?.aborted).toBe(false);
  expect(target).not.toHaveBeenCalled();
  pending.resolve(healthReply());
  expect(responseTargetKeys.get(await stays)).toBe(ORIGIN);
  expect(target).toHaveBeenCalledOnce();
});

it('bounds a waiting write without dispatching it or aborting shared validation', async () => {
  vi.useFakeTimers();
  const { probe, target, request, send, transport } = fake();
  const pending = deferredResponse();
  probe.mockReturnValueOnce(pending.promise);
  const failed = expect(
    transport.request(PATH, { method: 'POST', timeoutMs: 800 })
  ).rejects.toThrow('before dispatch');
  await vi.advanceTimersByTimeAsync(800);
  await failed;
  expect(target).not.toHaveBeenCalled();
  expect(send).not.toHaveBeenCalled();
  expect(request.mock.lastCall?.[1]?.signal?.aborted).toBe(false);
  pending.resolve(healthReply());
  await transport.send(PATH);
  expect(probe).toHaveBeenCalledOnce();
});

it('sends a cold write once over real Matrix HTTP with the remaining write budget', async () => {
  vi.useFakeTimers();
  const matrix = setupMatrix();
  const { direct, room } = sharedOrigin(matrix.mx);
  direct.probe.mockReturnValue(blackhole);
  const transport = room(roomId, { advertised: true });
  const send = vi.spyOn(MatrixHttpCarrier.prototype, 'send');
  const path = '/api/composer/v1/rewrite';
  const pending = transport.send(path, { method: 'POST', timeoutMs: 10_000, body: 'rewrite' });
  await vi.advanceTimersByTimeAsync(400);
  await vi.dynamicImportSettled();
  // The warm hello dispatches no HTTP request.
  expect(matrix.hellos).toHaveLength(1);
  expect(matrix.requests).toHaveLength(0);
  await vi.advanceTimersByTimeAsync(1_600);
  const response = await pending;
  expect(send).toHaveBeenCalledExactlyOnceWith(path, expect.objectContaining({ timeoutMs: 8_000 }));
  expect(matrix.requests).toMatchObject([{ method: 'POST', path }]);
  expect(responseTargetKeys.get(response)).toBe(matrixPeerKey(roomId, agent));
  expect(direct.target).not.toHaveBeenCalled();
});

it('backs off in Matrix for 30s, 60s, 120s and 300s and probes only off the critical path', async () => {
  vi.useFakeTimers();
  const { transport, target, probe } = fake();
  probe.mockRejectedValue(new TypeError('offline'));
  expect(await (await transport.send(PATH)).text()).toBe('matrix');
  for (const [i, ms] of [30_000, 60_000, 120_000, 300_000, 300_000].entries()) {
    await vi.advanceTimersByTimeAsync(ms - 1);
    expect(await (await transport.send(PATH)).text()).toBe('matrix');
    expect(probe).toHaveBeenCalledTimes(i + 1);
    await vi.advanceTimersByTimeAsync(1);
    expect(await (await transport.send(PATH, { background: true })).text()).toBe('matrix');
    expect(probe).toHaveBeenCalledTimes(i + 1);
    expect(await (await transport.send(PATH)).text()).toBe('matrix');
    expect(probe).toHaveBeenCalledTimes(i + 2);
  }
  await vi.advanceTimersByTimeAsync(300_000);
  const recovered = deferredResponse();
  probe.mockReturnValueOnce(recovered.promise);
  expect(await (await transport.send(PATH)).text()).toBe('matrix');
  expect(target).not.toHaveBeenCalled();
  recovered.resolve(healthReply());
  await vi.advanceTimersByTimeAsync(0);
  expect(responseTargetKeys.get(await transport.send(PATH))).toBe(ORIGIN);
});

it.each(['cooldown expiry', 'reconnect'] as const)(
  'backs off legacy sign-in after a 429 on %s while reads stay on Matrix',
  async (trigger) => {
    vi.useFakeTimers();
    const {
      direct: { probe, target, signIn },
      room,
    } = sharedOrigin();
    vi.spyOn(MatrixHttpCarrier.prototype, 'send').mockImplementation(async () =>
      Response.json('matrix')
    );
    probe.mockResolvedValueOnce(legacyHealthReply());
    signIn.mockResolvedValueOnce(sessionReply(1));
    target.mockRejectedValueOnce(new TypeError('offline'));
    const route = room();
    await expect(route.request(PATH)).resolves.toBe('matrix');

    if (trigger === 'reconnect') window.dispatchEvent(new Event('online'));
    else await vi.advanceTimersByTimeAsync(30_000);
    signIn.mockImplementation(async () => Response.json({}, { status: 429 }));
    await expect(route.request(PATH)).resolves.toBe('matrix');
    await vi.advanceTimersByTimeAsync(0);
    expect(signIn).toHaveBeenCalledTimes(2);

    await expect(route.request(PATH)).resolves.toBe('matrix');
    await vi.advanceTimersByTimeAsync(59_999);
    await expect(route.request(PATH)).resolves.toBe('matrix');
    expect(signIn).toHaveBeenCalledTimes(2);

    signIn.mockImplementation(async () => sessionReply());
    await vi.advanceTimersByTimeAsync(1);
    await expect(route.request(PATH)).resolves.toBe('matrix');
    await vi.advanceTimersByTimeAsync(0);
    expect(signIn).toHaveBeenCalledTimes(3);
    await expect(route.request(PATH)).resolves.toEqual({ plugins: [] });
  }
);

it.each([403, 502, 503, 504])(
  'fails over before target dispatch on sign-in %i, starting at max backoff',
  async (status) => {
    vi.useFakeTimers();
    const { transport, signIn, target, probe } = fake();
    signIn.mockResolvedValueOnce(Response.json({}, { status }));
    expect(await (await transport.send(PATH, { method: 'POST' })).text()).toBe('matrix');
    expect(target).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(299_999);
    expect(await (await transport.send(PATH)).text()).toBe('matrix');
    expect(probe).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);
    expect(await (await transport.send(PATH)).text()).toBe('matrix');
    expect(probe).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(0); // The first read does not wait for the probe.
    expect(responseTargetKeys.get(await transport.send(PATH))).toBe(ORIGIN);
  }
);

it.each([403, 503])(
  'returns a %i renewal refusal after a target 401 without replaying the write',
  async (status) => {
    const { transport, sessions, signIn, target, request, send } = fake();
    await sessions.token();
    request.mockClear();
    const body = { detail: 'Sign-in refused' };
    target.mockResolvedValueOnce(new Response(null, { status: 401 }));
    signIn.mockResolvedValueOnce(Response.json(body, { status }));

    await expect(transport.request(PATH, { method: 'POST' })).rejects.toMatchObject({
      status,
      body,
      outcomeUnknown: undefined,
    });
    expect(urlsAndMethods(request)).toEqual([
      [ORIGIN + HEALTH, 'GET'],
      [ORIGIN + PATH, 'POST'],
      [`${ORIGIN}/api/client-sessions`, 'POST'],
    ]);
    expect(send).not.toHaveBeenCalled();
  }
);

it.each(['online', 'visibility', 'network', 'app'] as const)(
  'probes proactively on %s and never dispatches a write on an unverified link',
  async (source) => {
    vi.useFakeTimers();
    configureDeployment();
    const native = source === 'network' || source === 'app';
    vi.spyOn(Capacitor, 'isNativePlatform').mockReturnValue(native);
    const removeNetwork = vi.fn(async () => undefined);
    const removeApp = vi.fn(async () => undefined);
    vi.mocked(Network.addListener).mockResolvedValue({ remove: removeNetwork });
    vi.mocked(NativeApp.addListener).mockResolvedValue({ remove: removeApp });
    const {
      mx,
      direct: { probe, target, request },
      room,
    } = sharedOrigin();
    const matrix = vi
      .spyOn(MatrixHttpCarrier.prototype, 'send')
      .mockImplementation(async () => new Response('matrix'));
    const route = room();
    await route.send(PATH);
    const hidden = vi.spyOn(document, 'visibilityState', 'get');
    const removeWindow = vi.spyOn(window, 'removeEventListener');
    const removeDocument = vi.spyOn(document, 'removeEventListener');
    const visibility = (state: 'hidden' | 'visible') => {
      hidden.mockReturnValue(state);
      document.dispatchEvent(new Event('visibilitychange'));
    };
    const appState = (isActive: boolean) => {
      const add = vi.mocked<
        (event: 'appStateChange', listener: StateChangeListener) => Promise<PluginListenerHandle>
      >(NativeApp.addListener);
      expect(add.mock.calls[0]?.[0]).toBe('appStateChange');
      add.mock.calls[0]?.[1]({ isActive });
    };
    const network = (connected: boolean) =>
      vi.mocked(Network.addListener).mock.calls[0]?.[1]({ connected, connectionType: 'wifi' });
    const change = async (ms: number) => {
      switch (source) {
        case 'online':
          window.dispatchEvent(new Event('online'));
          break;
        case 'network':
          network(false);
          network(true);
          break;
        case 'visibility':
          visibility('hidden');
          await vi.advanceTimersByTimeAsync(ms);
          visibility('visible');
          break;
        case 'app':
          appState(false);
          await vi.advanceTimersByTimeAsync(ms);
          appState(true);
          break;
      }
    };
    if (source === 'visibility' || source === 'app') {
      await change(1_999);
      expect(probe).toHaveBeenCalledOnce();
    }
    probe.mockReturnValueOnce(blackhole);
    await change(2_000);
    expect(probe).toHaveBeenCalledTimes(2); // Before the user taps.
    const write = route.send(PATH, { method: 'POST' });
    await vi.advanceTimersByTimeAsync(1_999);
    expect(matrix).not.toHaveBeenCalled();
    expect(target).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);
    expect(await (await write).text()).toBe('matrix');
    // While backed off, the signal starts a probe but the request does not wait for it.
    const warming = deferredResponse();
    probe.mockReturnValueOnce(warming.promise);
    await change(2_000);
    expect(await (await route.send(PATH)).text()).toBe('matrix');
    expect(probe).toHaveBeenCalledTimes(3);
    const probeSignal = request.mock.lastCall?.[1]?.signal;
    closeClient(mx);
    expect(probeSignal?.aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(0);
    if (native) {
      expect(removeNetwork).toHaveBeenCalledOnce();
      expect(removeApp).toHaveBeenCalledOnce();
    } else {
      expect(removeWindow).toHaveBeenCalledWith('online', expect.any(Function), true);
      expect(removeDocument).toHaveBeenCalledWith('visibilitychange', expect.any(Function), true);
    }
    await change(2_000);
    expect(probe).toHaveBeenCalledTimes(3);
  }
);

it('ignores a previous link probe and old target headers without clearing the new link cooldown', async () => {
  vi.useFakeTimers();
  const {
    direct: { probe, target, request },
    room,
  } = sharedOrigin();
  vi.spyOn(MatrixHttpCarrier.prototype, 'send').mockImplementation(
    async () => new Response('matrix')
  );
  const route = room();
  await route.send(PATH);
  const oldTarget = deferredResponse();
  target.mockReturnValueOnce(oldTarget.promise);
  const read = route.send(PATH);
  await vi.advanceTimersByTimeAsync(0);
  const oldProbe = deferredResponse();
  probe.mockReturnValueOnce(oldProbe.promise).mockReturnValueOnce(blackhole);
  window.dispatchEvent(new Event('online'));
  const oldSignal = request.mock.lastCall?.[1]?.signal;
  window.dispatchEvent(new Event('online'));
  expect(oldSignal?.aborted).toBe(true);
  oldProbe.resolve(healthReply());
  oldTarget.resolve(Response.json({}));
  await read;
  const write = route.send(PATH, { method: 'POST' });
  await vi.advanceTimersByTimeAsync(2_000);
  expect(await (await write).text()).toBe('matrix');
  expect(target).toHaveBeenCalledTimes(2);
});

it('keeps unknown idle on network changes and retries a waiting cold probe on the current link', async () => {
  const {
    direct: { probe, request },
    room,
  } = sharedOrigin();
  const route = room();
  window.dispatchEvent(new Event('online'));
  expect(probe).not.toHaveBeenCalled();
  probe.mockReturnValueOnce(blackhole);
  const read = route.send(PATH);
  const stale = request.mock.lastCall?.[1]?.signal;
  window.dispatchEvent(new Event('online'));
  expect(stale?.aborted).toBe(true);
  expect(responseTargetKeys.get(await read)).toBe(ORIGIN);
  expect(probe).toHaveBeenCalledTimes(2);
});

it.each([
  ['/api/dictation/v1/transcribe', replayablePost, 45_000],
  [RPC, replayablePost, 69_000],
  [GITHUB, githubRead, 20_000],
] as const)(
  'never duplicates a slow healthy %s request after rechecking liveness',
  async (path, init, ms) => {
    vi.useFakeTimers();
    const { transport, target, probe, send } = fake();
    await transport.send(PATH);
    await vi.advanceTimersByTimeAsync(2_001);
    target.mockImplementationOnce(() => after(ms, () => Response.json('direct')));
    const pending = transport.request(path, { ...init, timeoutMs: 70_000 });
    await vi.advanceTimersByTimeAsync(1_499);
    expect(probe).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);
    expect(probe).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(ms - 1_500);
    await expect(pending).resolves.toBe('direct');
    expect(target).toHaveBeenCalledTimes(2);
    expect(send).not.toHaveBeenCalled();
  }
);

it('does not run the header watchdog once headers arrive', async () => {
  vi.useFakeTimers();
  const { transport, probe, send } = fake();
  await transport.send(PATH);
  await vi.advanceTimersByTimeAsync(2_001);
  const reply = deferredResponse();
  const consume = vi.fn(() => reply.promise);
  const pending = transport.withResponse(PATH, {}, consume);
  await vi.advanceTimersByTimeAsync(3_500);
  expect(consume).toHaveBeenCalledOnce();
  expect(probe).toHaveBeenCalledOnce();
  expect(send).not.toHaveBeenCalled();
  reply.resolve(Response.json({}));
  await pending;
});

it('checks a headerless cold read once Direct freshness expires', async () => {
  vi.useFakeTimers();
  const { transport, target, probe, send } = fake();
  target.mockReturnValueOnce(blackhole);
  probe.mockImplementationOnce(async () => healthReply()).mockReturnValueOnce(blackhole);
  send.mockResolvedValueOnce(Response.json('matrix'));

  const pending = transport.request(PATH);
  void pending.catch(() => undefined);
  await vi.advanceTimersByTimeAsync(1_999);
  expect(target).toHaveBeenCalledOnce();
  expect(probe).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(1);
  expect(probe).toHaveBeenCalledTimes(2);
  expect(send).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(2_000);
  await expect(pending).resolves.toBe('matrix');
  expect(target.mock.lastCall?.[0]?.signal?.aborted).toBe(true);
});

it('moves a headerless read to Matrix when a sibling demotes Direct', async () => {
  vi.useFakeTimers();
  const {
    mx,
    room,
    direct: { target, probe },
  } = sharedOrigin();
  const matrix = vi
    .spyOn(MatrixHttpCarrier.prototype, 'send')
    .mockResolvedValueOnce(Response.json('matrix'));
  target.mockReturnValueOnce(blackhole);
  const pending = room().request(PATH);
  void pending.catch(() => undefined);
  await vi.advanceTimersByTimeAsync(0);
  target.mockRejectedValueOnce(new TypeError('offline'));
  await expect(
    directMindroomTransport(mx, ORIGIN)?.request('/api/client/triggers')
  ).rejects.toMatchObject({ status: 0 });

  await vi.advanceTimersByTimeAsync(1_500);
  expect(matrix).toHaveBeenCalledOnce();
  expect(probe).toHaveBeenCalledOnce();
  await expect(pending).resolves.toBe('matrix');
});

it('moves a headerless read to Matrix when recovery on the new link fails', async () => {
  vi.useFakeTimers();
  const {
    room,
    direct: { target, probe },
  } = sharedOrigin();
  const matrix = vi
    .spyOn(MatrixHttpCarrier.prototype, 'send')
    .mockResolvedValueOnce(Response.json('matrix'));
  const route = room();
  await route.send(PATH);
  target.mockReturnValueOnce(blackhole);
  const pending = route.request(PATH, { directTimeoutMs: 8_000 });
  void pending.catch(() => undefined);
  await vi.advanceTimersByTimeAsync(0);
  probe.mockReturnValueOnce(blackhole);
  window.dispatchEvent(new Event('online'));

  await vi.advanceTimersByTimeAsync(1_999);
  expect(matrix).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(matrix).toHaveBeenCalledOnce();
  await expect(pending).resolves.toBe('matrix');
  expect(target.mock.lastCall?.[0]?.signal?.aborted).toBe(true);
  expect(probe).toHaveBeenCalledTimes(2);
});

it('fails over a headerless dictation request if the link fails after a healthy watchdog probe', async () => {
  vi.useFakeTimers();
  const {
    room,
    direct: { target, probe },
  } = sharedOrigin();
  const matrix = vi
    .spyOn(MatrixHttpCarrier.prototype, 'send')
    .mockResolvedValueOnce(Response.json('matrix'));
  const route = room();
  await route.send(PATH);
  await vi.advanceTimersByTimeAsync(2_001);
  target.mockReturnValueOnce(blackhole);
  const path = '/api/dictation/v1/transcribe';
  const pending = route.request(path, { ...replayablePost, timeoutMs: 45_000 });
  void pending.catch(() => undefined);

  await vi.advanceTimersByTimeAsync(10_000);
  expect(probe).toHaveBeenCalledTimes(2);
  expect(matrix).not.toHaveBeenCalled();
  expect(target.mock.lastCall?.[0]?.signal?.aborted).toBe(false);

  probe.mockReturnValueOnce(blackhole);
  window.dispatchEvent(new Event('online'));
  await vi.advanceTimersByTimeAsync(1_999);
  expect(matrix).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(probe).toHaveBeenCalledTimes(3);
  expect(matrix).toHaveBeenCalledExactlyOnceWith(path, expect.objectContaining({ timeoutMs: 33_000 }));
  await expect(pending).resolves.toBe('matrix');
  expect(target.mock.lastCall?.[0]?.signal?.aborted).toBe(true);
});

it('shares one watchdog probe across six headerless requests and fails them over', async () => {
  vi.useFakeTimers();
  const { transport, target, probe, send } = fake();
  await transport.send(PATH);
  await vi.advanceTimersByTimeAsync(2_001);
  probe.mockReturnValueOnce(blackhole);
  target.mockReturnValue(blackhole);
  send.mockImplementation(async () => Response.json('matrix'));
  const pending = Promise.all([
    transport.send(PATH).then((res) => readMindroomJson(res)),
    ...Array.from({ length: 5 }, () => transport.request(RPC, replayablePost)),
  ]);
  void pending.catch(() => undefined);
  await vi.advanceTimersByTimeAsync(3_499);
  expect(probe).toHaveBeenCalledTimes(2);
  expect(send).not.toHaveBeenCalled();
  const signals = target.mock.calls.slice(1).map(([init]) => init?.signal);
  expect(signals).toHaveLength(6);
  expect(signals.every((signal) => signal?.aborted === false)).toBe(true);
  await vi.advanceTimersByTimeAsync(1);
  await expect(pending).resolves.toEqual(Array.from({ length: 6 }, () => 'matrix'));
  expect(signals.every((signal) => signal?.aborted === true)).toBe(true);
  await transport.send(PATH);
  expect(target).toHaveBeenCalledTimes(7);
  expect(send).toHaveBeenCalledTimes(7);
});

it('preserves a definitive sign-in refusal when a demotion interrupts its response body', async () => {
  vi.useFakeTimers();
  const { transport, signIn, probe, target, send } = fake();
  probe.mockImplementationOnce(async () => healthReply()).mockRejectedValueOnce(new TypeError());
  signIn.mockResolvedValueOnce(new Response(new ReadableStream(), { status: 401 }));
  const rejected = expect(transport.request(PATH)).rejects.toMatchObject({ status: 401 });

  await vi.advanceTimersByTimeAsync(2_000);
  await rejected;
  expect(probe).toHaveBeenCalledTimes(2);
  expect(target).not.toHaveBeenCalled();
  expect(send).not.toHaveBeenCalled();
});

it('demotes after a failed watchdog without aborting or replaying an already-dispatched mutation', async () => {
  vi.useFakeTimers();
  const { transport, target, probe, send } = fake();
  await transport.send(PATH);
  await vi.advanceTimersByTimeAsync(2_001);
  probe.mockReturnValueOnce(blackhole);
  target.mockReturnValueOnce(blackhole);
  const failed = expect(
    transport.request(PATH, { method: 'POST', timeoutMs: 8_000 })
  ).rejects.toMatchObject({ status: 0, outcomeUnknown: true });
  await vi.advanceTimersByTimeAsync(3_500);
  const signal = target.mock.lastCall?.[0]?.signal;
  expect(signal?.aborted).toBe(false);
  expect(await (await transport.send(PATH)).text()).toBe('matrix');
  await vi.advanceTimersByTimeAsync(4_500);
  await failed;
  expect(signal?.aborted).toBe(true);
  expect(send.mock.calls.map(([, init]) => init?.method)).toEqual([undefined]);
});

it('shares a direct connection failure across room routes and skips the next aggregate read without probing', async () => {
  const {
    mx,
    room,
    direct: { target, probe, signIn },
  } = sharedOrigin();
  vi.spyOn(MatrixHttpCarrier.prototype, 'send').mockImplementation(
    async () => new Response('matrix')
  );
  const aggregate = directMindroomTransport(mx, ORIGIN)!;
  const hybrid = room();
  signIn.mockRejectedValueOnce(new TypeError('offline'));
  await expect(aggregate.request('/api/client/triggers')).rejects.toMatchObject({ status: 0 });
  await expect(
    aggregate.send('/api/client/triggers', { skipDirectWhenDown: true })
  ).rejects.toThrow('No direct');
  expect(await (await hybrid.send(PATH)).text()).toBe('matrix');
  expect(probe).not.toHaveBeenCalled();
  expect(target).not.toHaveBeenCalled();
  expect(responseTargetKeys.get(await aggregate.send('/api/client/triggers'))).toBe(ORIGIN);
  expect(signIn).toHaveBeenCalledTimes(2);
  expect(responseTargetKeys.get(await hybrid.send(PATH))).toBe(ORIGIN);
});

it('keeps a short Direct deadline local while a healthy origin finishes a shared sign-in', async () => {
  vi.useFakeTimers();
  const { transport, sessions, signIn, probe, send } = fake();
  signIn.mockImplementationOnce(() => after(9_000, sessionReply));
  send.mockResolvedValueOnce(Response.json('matrix'));
  const read = transport.request(PATH, { directTimeoutMs: 8_000 });
  const signInWaiter = sessions.token();
  void signInWaiter.catch(() => undefined);

  await vi.advanceTimersByTimeAsync(8_000);
  expect(probe).toHaveBeenCalledTimes(2);
  await expect(read).resolves.toBe('matrix');
  await vi.advanceTimersByTimeAsync(1_000);
  await expect(signInWaiter).resolves.toBe('session');
  expect(responseTargetKeys.get(await transport.send(PATH))).toBe(ORIGIN);
  expect(signIn).toHaveBeenCalledOnce();
});

it.each(['direct', 'matrix', 'failed probe'] as const)(
  'dispatches once when Direct recovery races Matrix discovery (%s)',
  async (result) => {
    vi.useFakeTimers();
    const { transport, probe, matrix, send, target } = fake(true, false);
    probe.mockRejectedValueOnce(new TypeError('offline'));
    await transport.send(PATH);
    send.mockClear();
    await vi.advanceTimersByTimeAsync(30_000);
    const directWins = result === 'direct';
    const probeFails = result === 'failed probe';
    probe.mockImplementationOnce(() =>
      probeFails ? after(100, () => Response.json({})) : after(250, healthReply)
    );
    matrix.discover.mockImplementationOnce(() =>
      directWins ? new Promise(() => undefined) : after(probeFails ? 250 : 100, () => undefined)
    );
    const pending = transport.send(PATH, { method: 'POST', timeoutMs: 15_000 });
    void pending.catch(() => undefined);

    await vi.advanceTimersByTimeAsync(250);
    expect(matrix.discover).toHaveBeenCalledOnce();
    expect(target).toHaveBeenCalledTimes(directWins ? 1 : 0);
    expect(send).toHaveBeenCalledTimes(directWins ? 0 : 1);
    if (directWins) expect(responseTargetKeys.get(await pending)).toBe(ORIGIN);
    else expect(send.mock.lastCall?.[1]?.timeoutMs).toBe(probeFails ? 14_750 : 14_900);
    await pending;
  }
);

it('returns the legacy recovery refusal to a write awaiting Matrix discovery', async () => {
  vi.useFakeTimers();
  const { transport, probe, matrix, signIn, send, target } = fake(true, false);
  probe.mockResolvedValueOnce(Response.json({}, { status: 404 }));
  signIn.mockResolvedValueOnce(sessionReply(1));
  target.mockRejectedValueOnce(new TypeError('offline'));
  await transport.send(PATH);
  target.mockClear();
  send.mockClear();
  await vi.advanceTimersByTimeAsync(30_000);
  matrix.discover.mockImplementationOnce(() => after(500, () => undefined));
  const body = { detail: 'Too many sign-ins' };
  signIn.mockImplementationOnce(() => after(100, () => Response.json(body, { status: 429 })));
  const rejected = vi.fn<(error: unknown) => void>();
  void transport.send(PATH, { method: 'POST', timeoutMs: 15_000 }).catch(rejected);

  await vi.advanceTimersByTimeAsync(100);
  expect(matrix.discover).toHaveBeenCalledOnce();
  expect(rejected).toHaveBeenCalledExactlyOnceWith(expect.any(MindroomServerError));
  expect(rejected.mock.lastCall?.[0]).toMatchObject({ status: 429, body });
  await vi.advanceTimersByTimeAsync(400);
  expect(target).not.toHaveBeenCalled();
  expect(send).not.toHaveBeenCalled();
});

it('falls back to Matrix when Direct wins validation but sign-in is unavailable', async () => {
  vi.useFakeTimers();
  const { transport, probe, matrix, signIn, send, target } = fake(true, false);
  probe.mockRejectedValueOnce(new TypeError('offline'));
  await transport.send(PATH);
  send.mockClear();
  await vi.advanceTimersByTimeAsync(30_000);
  probe.mockImplementationOnce(() => after(250, healthReply));
  matrix.discover.mockImplementationOnce(() => new Promise(() => undefined));
  signIn.mockImplementationOnce(() => after(150, () => new Response(null, { status: 503 })));
  const pending = transport.send(PATH, { method: 'POST', timeoutMs: 15_000 });
  void pending.catch(() => undefined);

  await vi.advanceTimersByTimeAsync(250);
  expect(signIn).toHaveBeenCalledOnce();
  expect(send).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(150);
  expect(await (await pending).text()).toBe('matrix');
  expect(target).not.toHaveBeenCalled();
  expect(send).toHaveBeenCalledExactlyOnceWith(PATH, { method: 'POST', timeoutMs: 14_600 });
  expect(matrix.discover).toHaveBeenCalledOnce();
});

it('aborts a pending sign-in on link change and can exchange a new token', async () => {
  vi.useFakeTimers();
  const {
    mx,
    direct: { request, signIn },
  } = sharedOrigin();
  const transport = directMindroomTransport(mx, ORIGIN)!;
  signIn.mockReturnValueOnce(blackhole);
  const pending = expect(transport.token()).rejects.toMatchObject({ status: 0 });
  await vi.advanceTimersByTimeAsync(0);
  window.dispatchEvent(new Event('online'));
  expect(request.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
  await pending;
  await expect(transport.token()).resolves.toBe('session');
  expect(signIn).toHaveBeenCalledTimes(2);
});

it('keeps pure direct and pinned routes usable without ignoring exact-target provenance', async () => {
  const { transport, probe, target, send } = fake();
  const pin = matrixPeerKey(roomId, agent);
  expect(await (await transport.send(PATH, { targetKey: pin })).text()).toBe('matrix');
  await expect(transport.send(PATH, { targetKey: 'https://different.example' })).rejects.toThrow(
    'No direct'
  );
  target.mockRejectedValueOnce(new TypeError('offline'));
  await expect(transport.send(PATH, { targetKey: ORIGIN })).rejects.toMatchObject({ status: 0 });
  expect(await (await transport.send(PATH)).text()).toBe('matrix');
  expect(responseTargetKeys.get(await transport.send(PATH, { targetKey: ORIGIN }))).toBe(ORIGIN);
  expect(responseTargetKeys.get(await transport.send(PATH))).toBe(ORIGIN);
  expect(probe).not.toHaveBeenCalled();
  expect(send).toHaveBeenCalledTimes(2);
});

it('escapes a Matrix discovery failure on a read, but never on a pinned route', async () => {
  const { transport, probe, target, send } = fake();
  const discoveryError = new MatrixHttpDiscoveryError();
  probe.mockRejectedValue(new TypeError('offline'));
  send.mockRejectedValue(discoveryError);
  expect(responseTargetKeys.get(await transport.send(PATH))).toBe(ORIGIN);
  await expect(transport.send(PATH, { carrier: 'matrix' })).rejects.toBe(discoveryError);
  expect(target).toHaveBeenCalledOnce();
});

it('dispatches the next write when the Matrix peer recovers while Direct is still down', async () => {
  const { probe, target, transport, send } = fake();
  const discoveryError = new MatrixHttpDiscoveryError();
  const init = { method: 'POST', timeoutMs: 8_000 };
  probe.mockRejectedValue(new TypeError('offline'));
  send.mockRejectedValueOnce(discoveryError);

  await expect(transport.send(PATH, init)).rejects.toBe(discoveryError);
  expect(await (await transport.send(PATH, init)).text()).toBe('matrix');
  expect(send).toHaveBeenCalledTimes(2);
  expect(target).not.toHaveBeenCalled();
});

it.each([true, false])(
  'verifies a Matrix escape write without risking a second dispatch (healthy: %s)',
  async (healthy) => {
    vi.useFakeTimers();
    const { probe, transport, send, target } = fake();
    probe.mockRejectedValueOnce(new TypeError('offline'));
    const error = new MatrixHttpDiscoveryError();
    send.mockImplementationOnce(async () => {
      await after(2_000, () => undefined);
      throw error;
    });
    probe.mockImplementationOnce(() =>
      after(300, () => (healthy ? healthReply() : Response.json({})))
    );
    const pending = transport.send(PATH, { method: 'POST', timeoutMs: 3_000 });
    const answer = healthy
      ? expect(pending).resolves.toMatchObject({ status: 200 })
      : expect(pending).rejects.toBe(error);
    await vi.advanceTimersByTimeAsync(2_299);
    expect(target).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await answer;
    expect(target).toHaveBeenCalledTimes(healthy ? 1 : 0);
    expect(send).toHaveBeenCalledOnce();
  }
);

it('does not let Matrix discovery and an escape probe exhaust a write budget then dispatch', async () => {
  vi.useFakeTimers();
  const { probe, transport, send, target } = fake();
  probe.mockRejectedValueOnce(new TypeError('offline')).mockReturnValueOnce(blackhole);
  send.mockImplementationOnce(async () => {
    await after(1_000, () => undefined);
    throw new MatrixHttpDiscoveryError();
  });
  const answer = expect(
    transport.request(PATH, { method: 'POST', timeoutMs: 1_200 })
  ).rejects.toThrow('before dispatch');
  await vi.advanceTimersByTimeAsync(1_200);
  await answer;
  expect(target).not.toHaveBeenCalled();
  expect(probe).toHaveBeenCalledTimes(2);
});

it.each([401, 403, 500, 502, 503, 504])(
  'returns a target %i without falling back and only counts non-gateway headers',
  async (status) => {
    const health = new DirectOriginHealth();
    const { sessions, target, send, matrix } = fake();
    const transport = new MindroomTransport('status', ORIGIN, sessions, matrix, health);
    target
      .mockResolvedValueOnce(Response.json({}, { status }))
      .mockResolvedValueOnce(Response.json({}, { status }));
    await expect(
      transport.send(PATH, { carrier: 'direct', method: 'POST' })
    ).resolves.toMatchObject({ status });
    expect(health.state.kind).toBe(status < 502 ? 'direct' : 'unknown');
    expect(send).not.toHaveBeenCalled();
  }
);

it.each(['response headers', 'response body'] as const)(
  'preserves an ambiguous dispatched write when disposed while waiting for %s',
  async (phase) => {
    const { target, send, transport } = fake();
    const stalled = deferredResponse().promise;
    const consume = vi.fn(() => stalled);
    if (phase === 'response body') target.mockResolvedValueOnce(Response.json({}));
    else target.mockReturnValueOnce(stalled);

    const pending = transport.withResponse(PATH, { method: 'POST' }, consume);
    const answer = expect(pending).rejects.toMatchObject({
      name: 'AbortError',
      outcomeUnknown: true,
    });
    await vi.waitFor(() =>
      expect(phase === 'response body' ? consume : target).toHaveBeenCalledOnce()
    );
    transport.dispose();
    await answer;
    expect(send).not.toHaveBeenCalled();
  }
);

it.each(['FormData', 'Blob', 'ArrayBuffer', 'view'] as const)(
  'reuses the %s body when a signed-in direct POST loses its connection',
  async (kind) => {
    const { signIn, target, transport, send } = fake(true, false);
    await transport.send(PATH);
    const bytes = new Uint8Array([1, 2, 3, 4]);
    const form = new FormData();
    form.set('prompt', 'Example');
    const body = {
      FormData: form,
      Blob: new Blob(['example']),
      ArrayBuffer: bytes.buffer,
      view: bytes.subarray(1, 3),
    }[kind];
    target.mockRejectedValueOnce(new TypeError('connection lost'));
    const pending = transport.withResponse(RPC, { ...replayablePost, body }, (res) => res.text());
    bytes.fill(0);
    await expect(pending).resolves.toBe('matrix');
    const init = target.mock.lastCall?.[0];
    expect(new Headers(init?.headers).get('Authorization')).toBe('Bearer session');
    expect(init).not.toHaveProperty('idempotent');
    if (kind === 'ArrayBuffer' || kind === 'view') {
      expect(init?.body).toEqual(new Uint8Array(kind === 'ArrayBuffer' ? [1, 2, 3, 4] : [2, 3]));
    } else {
      expect(init?.body).toBe(body);
    }
    expect(send).toHaveBeenCalledOnce();
    expect(send.mock.lastCall?.[1]?.body).toBe(init?.body);
    expect(signIn).toHaveBeenCalledOnce();
  }
);

it('never forwards a request stream to a backup, even before target dispatch', async () => {
  const { signIn, target, transport, send } = fake();
  const body = new ReadableStream();
  signIn.mockResolvedValueOnce(new Response(null, { status: 503 }));
  await expect(transport.request(RPC, { ...replayablePost, body })).rejects.toMatchObject({
    status: 503,
  });
  expect(target).not.toHaveBeenCalled();
  expect(send).not.toHaveBeenCalled();
});

it('rejects integrity-checked reads explicitly pinned to Matrix', async () => {
  const { transport, target, send } = fake();
  await expect(
    transport.send(PATH, { carrier: 'matrix', integrity: 'sha256-...' })
  ).rejects.toMatchObject({ status: 0 });
  expect(target).not.toHaveBeenCalled();
  expect(send).not.toHaveBeenCalled();
});

it('rejects integrity-checked reads on Matrix-only transports', async () => {
  const send = vi.fn(async () => new Response('matrix'));
  const transport = new MindroomTransport('matrix-peer:room', undefined, undefined, { send });
  await expect(transport.send(PATH, { integrity: 'sha256-...' })).rejects.toMatchObject({
    status: 0,
  });
  expect(send).not.toHaveBeenCalled();
});

it('preserves a direct failure for a relative SDK path', async () => {
  const { target, transport, send } = fake();
  target.mockRejectedValueOnce(new TypeError('direct connection lost'));
  await expect(transport.request(PATH.slice(1))).rejects.toMatchObject({ status: 0 });
  expect(send).not.toHaveBeenCalled();
});

it('sendNow only falls back to Matrix for eligible routes without a direct session', async () => {
  const { transport, matrix, request } = fake();
  await transport.sendNow('/api/github/token', { method: 'DELETE' });
  await transport.sendNow('/api/github/status', { method: 'POST' });
  await transport.sendNow(PATH, { method: 'PATCH', integrity: 'sha256-...' });
  await transport.sendNow(`${PATH}?a=1`, { method: 'PATCH' });
  expect(matrix.sendNow).toHaveBeenCalledExactlyOnceWith(`${PATH}?a=1`, { method: 'PATCH' });
  expect(request).not.toHaveBeenCalled();
});

it.each(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'])(
  'does not replay an ambiguous %s',
  async (method) => {
    const { transport, target, send } = fake();
    target.mockRejectedValueOnce(new TypeError('lost response'));
    const pending = transport.send(PATH, { method });
    if (method === 'GET' || method === 'HEAD') {
      expect(await (await pending).text()).toBe('matrix');
    } else {
      await expect(pending).rejects.toMatchObject({ status: 0, outcomeUnknown: true });
      expect(send).not.toHaveBeenCalled();
    }
    expect(target).toHaveBeenCalledTimes(1);
  }
);

it('propagates AbortError without Matrix failover or backoff', async () => {
  const { transport, target, send } = fake();
  target.mockRejectedValueOnce(new DOMException('aborted', 'AbortError'));
  await expect(transport.send(PATH)).rejects.toMatchObject({ name: 'AbortError' });
  expect(send).not.toHaveBeenCalled();
  await expect(transport.request(PATH)).resolves.toEqual({ plugins: [] });
  expect(target).toHaveBeenCalledTimes(2);
});

it('rejects pending token and socket requests on disposal without opening a socket', async () => {
  vi.useFakeTimers();
  const socketConstructor = vi.fn(class extends EventTarget {});
  vi.stubGlobal('WebSocket', socketConstructor);
  const { signIn, transport } = fake(false);
  const session = deferredResponse();
  signIn.mockReturnValueOnce(session.promise);

  const pending = Promise.allSettled([transport.token(), transport.openSocket('/api/ws')]);
  await vi.advanceTimersByTimeAsync(0);
  expect(signIn).toHaveBeenCalledOnce();
  transport.dispose();
  session.resolve(sessionReply());
  await vi.advanceTimersByTimeAsync(0);

  const rejection = {
    status: 'rejected',
    reason: { message: 'No direct MindRoom server is available.', status: 0 },
  };
  expect(await pending).toMatchObject([rejection, rejection]);
  expect(socketConstructor).not.toHaveBeenCalled();
});

it.each([false, true])(
  'preserves a caller abort on a pending token (disposed: %s)',
  async (dispose) => {
    vi.useFakeTimers();
    const { signIn, transport } = fake(false);
    signIn.mockResolvedValueOnce(new Response(new ReadableStream(), { status: 401 }));
    const caller = new AbortController();

    const pending = expect(transport.token({ signal: caller.signal })).rejects.toMatchObject({
      name: 'AbortError',
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(signIn).toHaveBeenCalledOnce();
    caller.abort();
    if (dispose) transport.dispose();
    await pending;
  }
);

it('does not close a socket already handed to the caller on disposal', async () => {
  const closeSocket = vi.fn();
  const socketConstructor = vi.fn(
    class extends EventTarget {
      close = closeSocket;
    }
  );
  vi.stubGlobal('WebSocket', socketConstructor);
  const { transport } = fake(false);

  expect(await transport.openSocket('/api/ws')).toBeInstanceOf(socketConstructor);
  transport.dispose();
  expect(closeSocket).not.toHaveBeenCalled();
});

it('checks the direct bearer after a pre-open socket close even during direct backoff', async () => {
  vi.useFakeTimers();
  vi.stubGlobal(
    'WebSocket',
    class extends EventTarget {
      constructor(
        _url: URL,
        readonly protocols: string[]
      ) {
        super();
      }
    }
  );
  const { transport, target, signIn, send, request } = fake();
  const path = '/api/plugins/notes/live';
  const first = await transport.openSocket(path);

  target.mockRejectedValueOnce(new TypeError('direct connection lost'));
  expect(await (await transport.send(PATH)).text()).toBe('matrix');
  first.dispatchEvent(new CloseEvent('close', { code: 1006 }));
  send.mockClear();
  request.mockClear();
  target.mockResolvedValueOnce(new Response(null, { status: 401 }));
  signIn.mockResolvedValueOnce(
    Response.json({ session_token: 'renewed', expires_at: Date.now() / 1000 + 3600 })
  );

  const next = await transport.openSocket(path);

  expect(send).not.toHaveBeenCalled();
  const [url, init] = request.mock.calls[0] ?? [];
  expect(url).toBe(`${ORIGIN}/api/plugins`);
  expect(init?.method ?? 'GET').toBe('GET');
  expect(new Headers(init?.headers).get('Authorization')).toBe('Bearer session');
  expect(next).toMatchObject({ protocols: ['mindroom-session', 'mindroom-session.renewed'] });
});

it('rejects cross-origin paths and Matrix-only token and websocket requests', async () => {
  const send = vi.fn();
  const transport = new MindroomTransport('matrix-peer:room', undefined, undefined, {
    send,
  });
  await expect(transport.send('//evil.example/api/plugins')).rejects.toThrow(TypeError);
  expect(send).not.toHaveBeenCalled();
  await expect(transport.token()).rejects.toMatchObject({ status: 0 });
  await expect(transport.openSocket(PATH)).rejects.toMatchObject({ status: 0 });
});

it.each([
  [PATH, {}],
  [GITHUB, githubRead],
] as const)('hands raw response cancellation to the caller (%s)', async (path, init) => {
  vi.useFakeTimers();
  const { target, transport, send } = fake();
  await transport.send(PATH); // Use an already validated carrier to test the raw handoff itself.
  target.mockClear();
  target.mockImplementationOnce(
    async (init) =>
      new Response(
        new ReadableStream({
          start(stream) {
            init?.signal?.addEventListener('abort', () => stream.error(init.signal!.reason), {
              once: true,
            });
          },
        })
      )
  );
  const caller = new AbortController();
  const listen = vi.spyOn(caller.signal, 'addEventListener');
  const response = await transport.send(path, { ...init, signal: caller.signal });
  if (typeof AbortSignal.any === 'function') expect(listen).not.toHaveBeenCalled();
  const upstream = target.mock.calls[0]?.[0]?.signal;
  const body = response.text();
  await vi.advanceTimersByTimeAsync(DEFAULT_TIMEOUT_MS + 1);
  expect(upstream?.aborted).toBe(false);
  transport.dispose();
  const abortedByDispose = upstream?.aborted;
  caller.abort();
  await expect(body).rejects.toMatchObject({ name: 'AbortError' });
  expect(abortedByDispose).toBe(false);
  expect(upstream?.reason).toBe(caller.signal.reason);
  expect(send).not.toHaveBeenCalled();
});

const brokenBody = (status = 200) =>
  new Response(
    new ReadableStream({
      pull(stream) {
        stream.error(new TypeError('connection reset'));
      },
    }),
    { status }
  );

it.each(['truncated', 'stalled'])(
  'does not switch other rooms after a %s body',
  async (failure) => {
    vi.useFakeTimers();
    const {
      room,
      direct: { target, probe },
    } = sharedOrigin();
    const matrix = vi
      .spyOn(MatrixHttpCarrier.prototype, 'send')
      .mockResolvedValueOnce(Response.json('matrix'))
      .mockRejectedValue(new MindroomServerError('Matrix unavailable', 0));
    target.mockResolvedValueOnce(
      failure === 'truncated' ? brokenBody() : new Response(new ReadableStream())
    );
    const read = room().request(GITHUB, { ...githubRead, directTimeoutMs: 1_000 });
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(read).resolves.toBe('matrix');
    expect(responseTargetKeys.get(await room('!other:matrix.example').send(PATH))).toBe(ORIGIN);
    expect(matrix).toHaveBeenCalledOnce();
    expect(probe).toHaveBeenCalledOnce();
  }
);

it.each([
  [PATH, {}],
  [RPC, replayablePost],
  [GITHUB, githubRead],
] as const)(
  'fails over a buffered replayable request when the direct body drops (%s)',
  async (path, init) => {
    const { target, transport, send } = fake();
    target.mockResolvedValueOnce(brokenBody());
    send.mockResolvedValueOnce(Response.json({ carrier: 'matrix' }));
    await expect(
      transport.withResponse(path, { timeoutMs: 8_000, ...init }, readMindroomJson)
    ).resolves.toEqual({ carrier: 'matrix' });
    expect(target).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledTimes(1);
  }
);

it('reports an unknown mutation outcome when a successful direct response body drops', async () => {
  const { target, transport, send } = fake();
  target.mockResolvedValueOnce(brokenBody());
  await expect(transport.request(PATH, { method: 'POST' })).rejects.toMatchObject({
    status: 0,
    outcomeUnknown: true,
  });
  expect(target).toHaveBeenCalledTimes(1);
  expect(send).not.toHaveBeenCalled();
});

it('does not fail over a refusal with an unreadable body, invalid JSON, or a validation error', async () => {
  const { target, transport, send } = fake();
  target.mockResolvedValueOnce(brokenBody(403)).mockResolvedValueOnce(new Response('{'));
  await expect(transport.request(PATH)).rejects.toMatchObject({ status: 403 });
  await expect(transport.request(PATH)).rejects.toThrow('without JSON');
  await expect(
    transport.withResponse(PATH, {}, () => {
      throw new TypeError('invalid response fields');
    })
  ).rejects.toThrow('invalid response fields');
  expect(send).not.toHaveBeenCalled();
});
