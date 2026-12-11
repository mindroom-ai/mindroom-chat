// @vitest-environment jsdom
import { Capacitor, type PluginListenerHandle } from '@capacitor/core';
import { Network } from '@capacitor/network';
import { createClient, type MatrixClient } from 'matrix-js-sdk';
import { afterEach, expect, it, vi, type Mock } from 'vitest';
import { MatrixHttpDiscoveryError } from '../lib/mindroomRequestError';
import { readMindroomJson, type MindroomCarrier } from '../lib/mindroomHttp';
import { closeClient } from '../matrix/client/closeClient';
import { httpForTransport } from '../../client-sdk/internal/serverAt';
import * as sessionsModule from './clientSessions';
import { ClientSessions } from './clientSessions';
import { MatrixHttpCarrier } from '../matrix/matrixHttpTransport';
import {
  agent,
  getPath,
  roomId,
  setup as setupMatrix,
} from '../matrix/matrixHttpTransport.testHarness';
import { isDirectOriginEligible, MindroomTransport, mindroomTransport } from './mindroomTransport';
import { disposeMindroomTransports, mindroomTransports } from './mindroomTransportLifecycle';

vi.mock('@capacitor/network', () => ({ Network: { addListener: vi.fn() } }));

const ORIGIN = 'https://mindroom.example';
const PATH = '/api/plugins/demo/items';
const GITHUB = '/api/github/request';
const githubReadPath = '/repos/owner/repo/pulls';
const githubRead = {
  method: 'POST',
  githubProxyReadPath: githubReadPath,
  body: JSON.stringify({ method: 'GET', path: githubReadPath }),
};
const graphqlRead = (query: string) => ({
  method: 'POST',
  body: JSON.stringify({ method: 'POST', path: '/graphql', body: { query } }),
});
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
  const request = vi.fn<typeof fetch>((url, init) =>
    String(url).endsWith('/api/client-sessions') ? signIn() : target(init)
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
  const matrix = { hasPeer, advertised, send, sendNow };
  const transport = new MindroomTransport(ORIGIN, ORIGIN, sessions, hybrid ? matrix : undefined);
  disposals.add(transport);
  return { signIn, target, request, send, matrix, transport, sessions };
};

const disposals = new Set<MindroomTransport>();
const realHybridClients = new Set<MatrixClient>();
afterEach(() => {
  realHybridClients.forEach(closeClient);
  realHybridClients.clear();
  disposals.forEach((transport) => transport.dispose());
  disposals.clear();
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const sharedOrigin = (
  mx = createClient({ baseUrl: 'https://matrix.example', userId: '@viewer:matrix.example' })
) => {
  const direct = fake(false);
  vi.spyOn(sessionsModule, 'clientSessions').mockReturnValue(direct.sessions);
  const room = (
    roomId = '!room:matrix.example',
    { advertised, directOrigin = ORIGIN }: { advertised?: boolean; directOrigin?: string } = {}
  ) => mindroomTransport(mx, { directOrigin, matrix: { scope: 'room', roomId, advertised } });
  return { mx, direct, room };
};

const realHybrid = () => {
  const matrix = setupMatrix();
  realHybridClients.add(matrix.mx);
  const { direct, room } = sharedOrigin(matrix.mx);
  const transport = room(roomId);
  const callPath = `/api/call-transcripts/v1/rooms/${encodeURIComponent(roomId)}/call`;
  return { matrix, direct, transport, callPath };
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

it('uses a legacy direct server without probing it', async () => {
  const { transport, request, send } = fake();
  await expect(transport.request(PATH)).resolves.toEqual({ plugins: [] });
  expect(request.mock.calls.map(([url]) => url)).toEqual([
    `${ORIGIN}/api/client-sessions`,
    `${ORIGIN}${PATH}`,
  ]);
  expect(send).not.toHaveBeenCalled();
});

it('allows a five-second direct response its full budget while Matrix is speculative', async () => {
  vi.useFakeTimers();
  const { target, transport, send } = fake(true, false);
  target.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        setTimeout(() => resolve(Response.json({ carrier: 'direct' })), 5_000);
      })
  );
  const result = transport.request(PATH, { timeoutMs: 8_000 });
  await vi.advanceTimersByTimeAsync(5_000);
  await expect(result).resolves.toEqual({ carrier: 'direct' });
  expect(send).not.toHaveBeenCalled();
});

const readModes = [
  ['cold', false, false, 8_000],
  ['background', true, true, 8_000],
  ['warm', true, false, 4_000],
] as const;

it.each(readModes)(
  'keeps a slow direct body on a %s hybrid read when Matrix cannot help',
  async (mode, hasPeer, background, delay) => {
    vi.useFakeTimers();
    const { target, transport, send } = fake(true, hasPeer);
    const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
    target.mockResolvedValueOnce(new Response(readable));
    if (mode === 'warm') send.mockResolvedValueOnce(new Response(null, { status: 403 }));
    else send.mockRejectedValueOnce(new MatrixHttpDiscoveryError());
    const result = transport.request(PATH, { background });
    await vi.advanceTimersByTimeAsync(delay - 1);
    expect(send).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(send).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(9_000 - delay);
    expect(target.mock.calls[0]?.[0]?.signal?.aborted).toBe(false);
    const writer = writable.getWriter();
    await writer.write(new TextEncoder().encode('"direct"'));
    await writer.close();
    await expect(result).resolves.toBe('direct');
  }
);

it.each(readModes.slice(0, 2))(
  'backs up a blackholed %s hybrid read at 8s and probes after Matrix wins at 10s',
  async (_mode, hasPeer, background) => {
    vi.useFakeTimers();
    const { request, target, transport, send } = fake(true, hasPeer);
    target.mockReturnValueOnce(deferredResponse().promise);
    send.mockImplementationOnce(() => after(2_000, () => Response.json('matrix')));
    const pending = transport.request(PATH, { background });
    await vi.advanceTimersByTimeAsync(7_999);
    expect(send).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(send).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1_999);
    const signal = target.mock.calls[0]?.[0]?.signal;
    expect(signal?.aborted).toBe(false);
    expect(request.mock.lastCall?.[0]).toBe(`${ORIGIN}${PATH}`);
    await vi.advanceTimersByTimeAsync(1);
    await expect(pending).resolves.toBe('matrix');
    expect(signal?.aborted).toBe(true);
    expect(request.mock.lastCall).toEqual([
      `${ORIGIN}/api/plugins`,
      expect.objectContaining({ method: 'GET' }),
    ]);
  }
);

it('preserves direct backoff when both direct and Matrix discovery fail', async () => {
  const { target, send, transport } = fake();
  target.mockRejectedValueOnce(new TypeError('server restarting'));
  send.mockRejectedValueOnce(new MatrixHttpDiscoveryError());
  await expect(transport.send(PATH)).rejects.toBeInstanceOf(MatrixHttpDiscoveryError);

  await expect(transport.send(PATH, { method: 'PATCH' })).resolves.toMatchObject({ status: 200 });
  expect(send).toHaveBeenCalledTimes(2);
  expect(target).toHaveBeenCalledOnce();
});

it('keeps slow direct reads viable when Matrix refuses the route, even after hello is cached', async () => {
  vi.useFakeTimers();
  const { target, transport, send, matrix } = fake(true, false, true);
  send.mockImplementation(async () => {
    matrix.hasPeer = true; // An authenticated hello does not guarantee access to this resource.
    return new Response(null, { status: 403 });
  });
  target.mockImplementation(
    (init) =>
      new Promise((resolve, reject) => {
        const timer = setTimeout(() => resolve(Response.json({ from: 'direct' })), 5_000);
        init?.signal?.addEventListener(
          'abort',
          () => {
            clearTimeout(timer);
            reject(init.signal!.reason);
          },
          { once: true }
        );
      })
  );
  for (let count = 1; count <= 2; count += 1) {
    const pending = transport.request(PATH, { timeoutMs: 8_000 });
    void pending.catch(() => undefined);
    await vi.advanceTimersByTimeAsync(5_000);
    await expect(pending).resolves.toEqual({ from: 'direct' });
    expect(send).toHaveBeenCalledTimes(count);
  }
});

it('uses the same backup read if direct fails while the backup is pending', async () => {
  vi.useFakeTimers();
  const { target, transport, send } = fake(true, false, true);
  target.mockImplementationOnce(
    () =>
      new Promise((_, reject) => {
        setTimeout(() => reject(new TypeError('direct connection lost')), 5_000);
      })
  );
  send.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        setTimeout(() => resolve(Response.json({ from: 'matrix' })), 2_000);
      })
  );
  const pending = transport.request(PATH, { timeoutMs: 8_000 });
  await vi.advanceTimersByTimeAsync(6_000);
  await expect(pending).resolves.toEqual({ from: 'matrix' });
  expect(send).toHaveBeenCalledTimes(1);
});

it('tries cold Matrix discovery for the next independent mutation without replaying the first', async () => {
  const { signIn, target, transport, send } = fake(true, false);
  await transport.send(PATH); // Hold a valid direct bearer, without needing to discover Matrix.
  target.mockRejectedValueOnce(new TypeError('lost the direct reply'));
  await expect(transport.send(PATH, { method: 'POST', body: 'first' })).rejects.toMatchObject({
    outcomeUnknown: true,
  });
  expect(send).not.toHaveBeenCalled();

  const second = { method: 'PATCH', body: 'second' };
  expect(await (await transport.send(PATH, second)).text()).toBe('matrix');
  expect(send).toHaveBeenCalledExactlyOnceWith(PATH, second);
  expect(target).toHaveBeenCalledTimes(2);
  expect(signIn).toHaveBeenCalledTimes(1);
});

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

it('probes direct before dispatching a write if Matrix discovery fails during backoff', async () => {
  const { request, target, send, transport } = fake();
  target.mockRejectedValueOnce(new TypeError('server restarting'));
  await transport.send(PATH);
  send.mockRejectedValueOnce(new MatrixHttpDiscoveryError());
  await expect(transport.request(PATH, { method: 'PATCH' })).resolves.toEqual({ plugins: [] });
  expect(urlsAndMethods(request).slice(-2)).toEqual([
    [`${ORIGIN}/api/plugins`, 'GET'],
    [`${ORIGIN}${PATH}`, 'PATCH'],
  ]);
});

it('recovers an undispatched write after a slow session renewal and failed Matrix discovery', async () => {
  vi.useFakeTimers();
  const { sessions, signIn, target, request, send, transport } = fake();
  signIn.mockResolvedValueOnce(sessionReply(90));
  await sessions.token();
  target.mockRejectedValueOnce(new TypeError('offline'));
  await transport.send(PATH);
  await vi.advanceTimersByTimeAsync(30_000); // Backoff expired and the bearer needs renewal.
  request.mockClear();
  send.mockClear().mockRejectedValueOnce(new MatrixHttpDiscoveryError());
  signIn.mockImplementationOnce(() => after(9_000, sessionReply));

  const write = () => transport.request(PATH, { method: 'POST', timeoutMs: 12_000 });
  const pending = write();
  await vi.advanceTimersByTimeAsync(8_000);
  expect(send).toHaveBeenCalledOnce();
  expect(request.mock.calls.map(([url]) => url)).toEqual([`${ORIGIN}/api/client-sessions`]);
  await vi.advanceTimersByTimeAsync(1_000);
  await expect(pending).resolves.toEqual({ plugins: [] });
  await expect(write()).resolves.toEqual({ plugins: [] });
  expect(urlsAndMethods(request)).toEqual([
    [`${ORIGIN}/api/client-sessions`, 'POST'],
    [`${ORIGIN}/api/plugins`, 'GET'],
    [`${ORIGIN}${PATH}`, 'POST'],
    [`${ORIGIN}${PATH}`, 'POST'],
  ]);
  expect(send).toHaveBeenCalledOnce();
});

it('bounds a forced probe by the remaining caller budget after Matrix discovery fails', async () => {
  vi.useFakeTimers();
  const { target, send, transport } = fake();
  target.mockRejectedValueOnce(new TypeError('offline'));
  await transport.send(PATH);
  const discoveryError = new MatrixHttpDiscoveryError();
  send.mockImplementationOnce(async () => {
    throw await after(2_000, () => discoveryError);
  });
  target.mockReturnValueOnce(deferredResponse().promise);
  const result = expect(transport.request(PATH, { method: 'POST', timeoutMs: 3_000 })).rejects.toBe(
    discoveryError
  );
  await vi.advanceTimersByTimeAsync(3_000);
  await result;
  expect(target.mock.calls.slice(1).map(([init]) => init?.method)).toEqual(['GET']);
  expect(target.mock.lastCall?.[0]?.signal?.aborted).toBe(false);
});

it('safely recovers a write when cached Matrix discovery fails without a validation race', async () => {
  const { matrix, target, send, request, transport } = fake();
  const discover = vi.fn(async () => undefined);
  Object.assign(matrix, { discover });
  target.mockRejectedValueOnce(new TypeError('offline'));
  await transport.send(PATH);
  send.mockRejectedValueOnce(new MatrixHttpDiscoveryError());

  await expect(transport.request(PATH, { method: 'POST' })).resolves.toEqual({ plugins: [] });
  expect(discover).not.toHaveBeenCalled();
  expect(send).toHaveBeenCalledTimes(2);
  expect(urlsAndMethods(request).slice(-2)).toEqual([
    [`${ORIGIN}/api/plugins`, 'GET'],
    [ORIGIN + PATH, 'POST'],
  ]);
});

it.each(['pending', 'succeeded', 'failed', 'revalidation failed'] as const)(
  'does not repeat a cold validation probe after Matrix discovery fails (probe: %s)',
  async (state) => {
    vi.useFakeTimers();
    const { matrix, target, send, request, transport } = fake(true, false);
    const discover = vi.fn(async () => undefined);
    Object.assign(matrix, { discover });
    target.mockRejectedValueOnce(new TypeError('offline'));
    await transport.send(PATH); // Back off HTTPS while leaving Matrix cold.
    if (state === 'revalidation failed') await vi.advanceTimersByTimeAsync(30_000);
    const failed = state === 'failed' || state === 'revalidation failed';
    const discoveryError = new MatrixHttpDiscoveryError();
    const probe = deferredResponse();
    if (failed) target.mockRejectedValueOnce(new TypeError('still offline'));
    else target.mockReturnValueOnce(probe.promise);
    send.mockImplementationOnce(async () => {
      if (state === 'succeeded') await after(1, () => undefined);
      throw discoveryError;
    });
    request.mockClear();
    send.mockClear();
    const calls = () => urlsAndMethods(request);

    const pending = transport.request(PATH, { method: 'POST' });
    void pending.catch(() => undefined);
    await vi.advanceTimersByTimeAsync(0);
    expect(discover).toHaveBeenCalledOnce();
    expect(send).toHaveBeenCalledOnce();
    expect(calls()).toEqual([[`${ORIGIN}/api/plugins`, 'GET']]);
    if (failed) await expect(pending).rejects.toBe(discoveryError);
    else {
      probe.resolve(Response.json({}));
      await vi.advanceTimersByTimeAsync(state === 'succeeded' ? 1 : 0);
      await expect(pending).resolves.toEqual({ plugins: [] });
      expect(calls()).toEqual([
        [`${ORIGIN}/api/plugins`, 'GET'],
        [ORIGIN + PATH, 'POST'],
      ]);
    }
    expect(send).toHaveBeenCalledOnce();
  }
);

it('uses the remaining write budget for Matrix after HTTPS validation fails', async () => {
  vi.useFakeTimers();
  const { matrix, direct, transport, callPath } = realHybrid();
  direct.target.mockRejectedValueOnce(new TypeError('offline'));
  await transport.send(getPath); // Back off HTTPS and cache the Matrix peer.
  await vi.advanceTimersByTimeAsync(30_000);
  direct.target.mockImplementationOnce(async () => {
    throw await after(1_000, () => new TypeError('still offline'));
  });
  matrix.onHttp.mockImplementation(() => undefined);
  const rejected = vi.fn<(error: unknown) => void>();
  void transport.request(callPath, { method: 'POST', timeoutMs: 2_500 }).catch(rejected);

  await vi.advanceTimersByTimeAsync(999);
  expect(matrix.put).toHaveBeenCalledOnce(); // Just the initial GET.
  await vi.advanceTimersByTimeAsync(1);
  expect(matrix.requests.at(-1)).toMatchObject({ method: 'POST', path: callPath });
  await vi.advanceTimersByTimeAsync(1_499);
  expect(rejected).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(rejected).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ status: 0, outcomeUnknown: true })
  );
  expect(matrix.put).toHaveBeenCalledTimes(2);
});

it('caps the direct write budget after Matrix discovery fails and a forced probe succeeds', async () => {
  vi.useFakeTimers();
  const { target, send, request, transport } = fake();
  target.mockRejectedValueOnce(new TypeError('offline'));
  await transport.send(PATH);
  await vi.advanceTimersByTimeAsync(30_000);
  request.mockClear();
  target
    .mockImplementationOnce(async () => {
      throw await after(1_000, () => new TypeError('still offline'));
    })
    .mockImplementationOnce(() => after(1_000, () => Response.json({})))
    .mockReturnValueOnce(deferredResponse().promise);
  send.mockImplementationOnce(async () => {
    throw await after(1_000, () => new MatrixHttpDiscoveryError());
  });
  const rejected = vi.fn<(error: unknown) => void>();
  void transport
    .request(PATH, { method: 'POST', timeoutMs: 4_000, directTimeoutMs: 2_500 })
    .catch(rejected);

  await vi.advanceTimersByTimeAsync(3_000);
  expect(urlsAndMethods(request)).toEqual([
    [`${ORIGIN}/api/plugins`, 'GET'],
    [`${ORIGIN}/api/plugins`, 'GET'],
    [ORIGIN + PATH, 'POST'],
  ]);
  const signal = request.mock.lastCall?.[1]?.signal;
  await vi.advanceTimersByTimeAsync(999);
  expect(signal?.aborted).toBe(false);
  expect(rejected).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(signal?.aborted).toBe(true);
  expect(rejected).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      message: 'MindRoom direct HTTP request timed out.',
      outcomeUnknown: true,
    })
  );
  expect(send).toHaveBeenCalledTimes(2); // Initial GET and pre-dispatch discovery failure.
});

it.each(['abort', 'dispose'] as const)(
  'preserves ambiguity when %s cancels a dispatched Matrix write on a hybrid route',
  async (action) => {
    const { matrix, direct, transport, callPath } = realHybrid();
    const stop = new AbortController();
    direct.target.mockRejectedValueOnce(new TypeError('offline'));
    await transport.send(getPath); // Back off HTTPS and cache a real Matrix peer.
    matrix.onHttp.mockImplementation(() => undefined);
    const pending = transport.request(callPath, { method: 'POST', signal: stop.signal });
    const answer = expect(pending).rejects.toMatchObject({
      name: 'AbortError',
      outcomeUnknown: true,
    });
    await vi.waitFor(() =>
      expect(matrix.requests.at(-1)).toMatchObject({ method: 'POST', path: callPath })
    );
    if (action === 'abort') stop.abort();
    else transport.dispose();
    await answer;
    expect(matrix.put).toHaveBeenCalledTimes(2); // Initial GET and one POST.
    expect(direct.target).toHaveBeenCalledOnce();
  }
);

it.each(['still answers', 'has left'] as const)(
  'recovers a write after reconnect when the cached Matrix peer rotates and %s',
  async (peer) => {
    vi.useFakeTimers();
    const { matrix, direct, transport, callPath } = realHybrid();
    direct.signIn.mockResolvedValueOnce(sessionReply(90));
    direct.target.mockRejectedValueOnce(new TypeError('offline'));
    await transport.send(getPath);
    await vi.advanceTimersByTimeAsync(30_000);
    matrix.rotate();
    const live = peer === 'still answers';
    if (!live) matrix.members.delete(agent);
    window.dispatchEvent(new Event('online'));
    direct.request.mockClear();
    direct.signIn.mockImplementationOnce(() => after(9_000, sessionReply));
    const call = { id: 'call-1' };
    direct.target
      .mockResolvedValueOnce(Response.json({}))
      .mockResolvedValueOnce(Response.json({ call }));

    const pending = transport.request(callPath, { method: 'POST', timeoutMs: 15_000 });
    void pending.catch(() => undefined);
    await vi.advanceTimersByTimeAsync(live ? 7_999 : 8_999);
    expect(matrix.put).toHaveBeenCalledOnce();
    const signIn = [`${ORIGIN}/api/client-sessions`, 'POST'];
    expect(urlsAndMethods(direct.request)).toEqual([signIn]);
    await vi.advanceTimersByTimeAsync(1);

    await expect(pending).resolves.toEqual(live ? { name: 'code' } : { call });
    expect(matrix.hellos).toHaveLength(live ? 2 : 1);
    expect(matrix.put).toHaveBeenCalledTimes(live ? 2 : 1);
    if (live) expect(matrix.requests.at(-1)).toMatchObject({ method: 'POST', path: callPath });
    expect(urlsAndMethods(direct.request)).toEqual(
      live ? [signIn] : [signIn, [`${ORIGIN}/api/plugins`, 'GET'], [ORIGIN + callPath, 'POST']]
    );
  }
);

it.each([
  ['prefer direct', 4_000, 2_000, 'direct'],
  ['slow renewal', 9_000, 20_000, 'direct'],
  ['slow hello', 9_000, 9_000, 'matrix'],
  ['hello ready at probe timeout', 8_000, 2_000, 'matrix'],
  ['deadline', 15_000, 20_000, undefined],
  ['both fail', 2_000, 2_000, undefined],
] as const)(
  'validates before dispatch after reconnect: %s',
  async (verdict, dispatchAt, helloAt, winner) => {
    vi.useFakeTimers();
    const {
      mx,
      direct: { signIn, target, request },
      room,
    } = sharedOrigin();
    const transport = room();
    const refusal = new MatrixHttpDiscoveryError();
    const discover = vi
      .spyOn(MatrixHttpCarrier.prototype, 'discover')
      .mockImplementation(async () => {
        await after(helloAt, () => undefined);
        if (winner !== 'matrix' && verdict !== 'prefer direct') throw refusal;
      });
    const send = vi
      .spyOn(MatrixHttpCarrier.prototype, 'send')
      .mockResolvedValue(Response.json('matrix'));
    try {
      signIn.mockResolvedValueOnce(sessionReply(90));
      await transport.request(PATH);
      await vi.advanceTimersByTimeAsync(30_000);
      window.dispatchEvent(new Event('online'));
      request.mockClear();
      if (winner === 'direct') signIn.mockImplementationOnce(() => after(dispatchAt, sessionReply));
      else target.mockReturnValue(deferredResponse().promise);
      if (verdict === 'both fail')
        target
          .mockRejectedValueOnce(new TypeError('offline'))
          .mockRejectedValueOnce(new TypeError('still offline'));

      const callPath = '/api/call-transcripts/v1/rooms/!room%3Amatrix.example/call';
      const pending = transport.request(callPath, { method: 'POST', timeoutMs: 15_000 });
      const answer =
        verdict === 'deadline'
          ? expect(pending).rejects.toMatchObject({
              message: 'MindRoom request timed out before dispatch.',
              outcomeUnknown: undefined,
            })
          : verdict === 'both fail'
            ? expect(pending).rejects.toBe(refusal)
            : expect(pending).resolves.toEqual(winner === 'direct' ? { plugins: [] } : 'matrix');
      const directWrites = () =>
        request.mock.calls.filter(
          ([url, init]) => url === ORIGIN + callPath && init?.method === 'POST'
        );
      await vi.dynamicImportSettled();
      expect(discover).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(dispatchAt - 1);
      expect(directWrites()).toHaveLength(0);
      expect(send).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      await answer;
      expect(directWrites()).toHaveLength(winner === 'direct' ? 1 : 0);
      expect(send).toHaveBeenCalledTimes(winner === 'matrix' ? 1 : 0);
      expect(discover.mock.calls[0]?.[0]?.aborted).toBe(true);
      if (winner === 'direct') {
        expect(request.mock.calls.map(([url]) => url)).toEqual([
          `${ORIGIN}/api/client-sessions`,
          `${ORIGIN}/api/plugins`,
          ORIGIN + callPath,
        ]);
      } else if (verdict === 'hello ready at probe timeout') {
        expect(request.mock.calls.map(([url]) => url)).toEqual([
          `${ORIGIN}/api/client-sessions`,
          `${ORIGIN}/api/plugins`,
        ]);
      } else if (verdict === 'deadline' || verdict === 'slow hello') {
        // Losing the race only detaches this caller; it does not abort the second shared probe.
        expect(request.mock.lastCall?.[1]?.signal?.aborted).toBe(false);
      }
    } finally {
      closeClient(mx);
    }
  }
);

it.each([
  ['JSON', 'locally expired'],
  ['stalled', 'locally expired'],
  ['JSON', 'server-refused'],
  ['stalled', 'server-refused'],
] as const)(
  'preserves a %s sign-in refusal after reconnect with a %s bearer',
  async (reply, bearer) => {
    vi.useFakeTimers();
    const { matrix, direct, transport, callPath } = realHybrid();
    const body = reply === 'JSON' ? { error: 'Expired session' } : undefined;
    const renewBeforeProbe = bearer === 'locally expired';
    if (renewBeforeProbe) direct.signIn.mockResolvedValueOnce(sessionReply(90));
    await transport.request(PATH);
    await transport.send(getPath, { carrier: 'matrix' }); // Cache a reachable peer.
    if (renewBeforeProbe) await vi.advanceTimersByTimeAsync(30_000);
    else direct.target.mockResolvedValueOnce(new Response(null, { status: 401 }));
    window.dispatchEvent(new Event('online'));
    direct.request.mockClear();
    direct.signIn.mockResolvedValueOnce(
      body
        ? Response.json(body, { status: 401 })
        : new Response(new ReadableStream(), { status: 401 })
    );

    const pending = transport.request(callPath, { method: 'POST', timeoutMs: 20_000 });
    void pending.catch(() => undefined);
    await vi.advanceTimersByTimeAsync(body ? 0 : 8_000);
    await expect(pending).rejects.toMatchObject({
      message: 'MindRoom refused the sign-in (401).',
      status: 401,
      body,
      outcomeUnknown: undefined,
    });
    expect(matrix.put).toHaveBeenCalledOnce(); // Only the initial GET.
    expect(urlsAndMethods(direct.request)).toEqual([
      ...(renewBeforeProbe ? [] : [[`${ORIGIN}/api/plugins`, 'GET']]),
      [`${ORIGIN}/api/client-sessions`, 'POST'],
    ]);
    if (!body) await vi.advanceTimersByTimeAsync(7_000); // Let the shared sign-in finish.
    await expect(transport.request(PATH)).resolves.toEqual({ plugins: [] }); // No origin backoff.
    expect(matrix.put).toHaveBeenCalledOnce();
  }
);

it('stops a forced probe race on explicit sign-in refusal even when cold Matrix can answer', async () => {
  vi.useFakeTimers();
  const { matrix, direct, transport, callPath } = realHybrid();
  const body = { error: 'Sign-in refused' };
  // Put HTTPS in backoff while leaving Matrix cold.
  const seed = vi
    .spyOn(MatrixHttpCarrier.prototype, 'send')
    .mockResolvedValueOnce(Response.json({}));
  direct.signIn.mockResolvedValueOnce(new Response(null, { status: 503 }));
  await transport.send(PATH);
  seed.mockRestore();

  const answerHello = matrix.onHello.getMockImplementation()!;
  matrix.onHello.mockImplementation((request, recipients) => {
    setTimeout(() => answerHello(request, recipients), 2_000);
  });
  direct.signIn.mockImplementationOnce(() =>
    after(1_000, () => Response.json(body, { status: 401 }))
  );
  const refused = vi.fn<(error: unknown) => void>();
  void transport.request(callPath, { method: 'POST' }).catch(refused);

  await vi.advanceTimersByTimeAsync(1_000);
  expect(refused).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ status: 401, body, outcomeUnknown: undefined })
  );
  await vi.advanceTimersByTimeAsync(1_000);
  expect(matrix.put).not.toHaveBeenCalled();
  expect(direct.target).not.toHaveBeenCalled();
  const hellos = matrix.hellos.length;
  expect(hellos).toBeGreaterThan(0);
  await transport.send(getPath, { carrier: 'matrix' });
  expect(matrix.hellos).toHaveLength(hellos); // The cold hello succeeded and was cached.
});

it.each(['healthy', 'backed off'] as const)(
  'never dispatches a queued HTTPS write after client close (%s)',
  async (health) => {
    const {
      mx,
      direct: { sessions, request, target },
      room,
    } = sharedOrigin();
    const send = vi.spyOn(MatrixHttpCarrier.prototype, 'send').mockResolvedValue(Response.json({}));
    const discover = vi
      .spyOn(MatrixHttpCarrier.prototype, 'discover')
      .mockReturnValue(new Promise(() => undefined));
    const transport = room();
    await sessions.token();
    if (health === 'backed off') {
      target.mockRejectedValueOnce(new TypeError('offline'));
      await transport.request(PATH);
    }
    request.mockClear();
    send.mockClear();
    const pending = transport.request(PATH, { method: 'POST' });
    closeClient(mx);
    await expect(pending).rejects.toMatchObject({ status: 0, outcomeUnknown: undefined });
    expect(request).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    if (health === 'backed off') expect(discover.mock.calls[0]?.[0]?.aborted).toBe(true);
    else expect(discover).not.toHaveBeenCalled();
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

it('does not clear backoff when the direct attempt after failed discovery also fails', async () => {
  const { target, send, transport } = fake();
  target.mockRejectedValueOnce(new TypeError('offline'));
  await transport.send(PATH);
  send.mockRejectedValueOnce(new MatrixHttpDiscoveryError());
  target.mockRejectedValueOnce(new TypeError('still offline'));
  await expect(transport.send(PATH)).rejects.toMatchObject({ status: 0 });
  expect(target).toHaveBeenCalledTimes(2);
  await transport.send(PATH);
  expect(target).toHaveBeenCalledTimes(2);
  expect(send).toHaveBeenCalledTimes(3);
});

it.each([
  [{ timeoutMs: 3_000 }, 3_000],
  [{ directTimeoutMs: 2_000, timeoutMs: 3_000 }, 2_000],
] as const)(
  'honors the explicit direct read budget %j before and after failed Matrix discovery',
  async (init, ms) => {
    vi.useFakeTimers();
    const { target, send, transport } = fake(true, false);
    target.mockReturnValueOnce(deferredResponse().promise);
    send.mockResolvedValueOnce(Response.json('matrix'));
    const first = transport.request(PATH, init);
    await vi.advanceTimersByTimeAsync(ms - 1);
    expect(send).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await expect(first).resolves.toBe('matrix');

    const { target: retryTarget, send: retrySend, transport: retryTransport } = fake(true, false);
    retryTarget.mockRejectedValueOnce(new TypeError('offline'));
    await retryTransport.send(PATH);
    retrySend.mockRejectedValueOnce(new MatrixHttpDiscoveryError());
    retryTarget.mockReturnValueOnce(deferredResponse().promise);
    const answer = expect(retryTransport.request(PATH, init)).rejects.toThrow('timed out');
    await vi.advanceTimersByTimeAsync(ms - 1);
    const signal = retryTarget.mock.lastCall?.[0]?.signal;
    expect(signal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await answer;
    expect(signal?.aborted).toBe(true);
    expect(retrySend).toHaveBeenCalledTimes(2);
  }
);

it('does not add a deadline when retrying direct after failed Matrix discovery', async () => {
  vi.useFakeTimers();
  const { target, send, transport } = fake(true, false);
  target.mockRejectedValueOnce(new TypeError('offline'));
  await transport.send(PATH);
  send.mockRejectedValueOnce(new MatrixHttpDiscoveryError());
  target.mockImplementationOnce(() => after(9_000, () => Response.json('direct')));
  const pending = transport.request(PATH);
  await vi.advanceTimersByTimeAsync(9_000);
  await expect(pending).resolves.toBe('direct');
});

it('counts concurrent and late direct failures as one failure wave', async () => {
  vi.useFakeTimers();
  const { transport, target, send } = fake();
  await transport.send(PATH);
  const stale = deferredResponse();
  target
    .mockReturnValueOnce(stale.promise)
    .mockRejectedValueOnce(new TypeError('offline'))
    .mockRejectedValueOnce(new TypeError('offline'));
  const pending = transport.send(PATH);
  await Promise.all([transport.send(PATH), transport.send(PATH)]);
  await vi.advanceTimersByTimeAsync(30_000);
  stale.reject(new TypeError('late failure'));
  await pending;
  expect(await (await transport.send(PATH)).json()).toEqual({ plugins: [] });
  expect(send).toHaveBeenCalledTimes(3);
});

it.each(['HTTP response', 'timeout', 'client close'] as const)(
  'coalesces headerless room hedge wins into one origin probe, ending with %s',
  async (verdict) => {
    vi.useFakeTimers();
    const {
      mx,
      direct: { request, sessions },
      room,
    } = sharedOrigin();
    vi.spyOn(MatrixHttpCarrier.prototype, 'hasPeer', 'get').mockReturnValue(true);
    const send = vi.spyOn(MatrixHttpCarrier.prototype, 'send').mockImplementation(
      (path) =>
        new Promise((resolve) => {
          setTimeout(() => resolve(Response.json({ carrier: 'matrix', path })), 2_000);
        })
    );
    const listen = vi.spyOn(window, 'addEventListener');
    const remove = vi.spyOn(window, 'removeEventListener');
    const first = room('!first:matrix.example', { advertised: true });
    const second = room('!second:matrix.example', {
      advertised: true,
      directOrigin: `${ORIGIN}:443/`,
    });
    const probe = deferredResponse();
    const blackhole = new Promise<Response>(() => undefined);
    const otherRead = '/api/plugins/demo/other';
    const mutation = '/api/plugins/demo/write';
    let recovered = false;
    await sessions.token(); // Blackhole at the target, not during sign-in.
    request.mockImplementation((url) => {
      const path = new URL(String(url)).pathname;
      if (path === PATH || path === otherRead) return blackhole;
      if (!recovered && path === '/api/plugins') return probe.promise;
      if (!recovered && verdict === 'timeout') return blackhole;
      return Promise.resolve(Response.json({ carrier: 'direct' }));
    });
    const calls = (path: string) => request.mock.calls.filter(([url]) => url === ORIGIN + path);
    const reads = Promise.all([first.request(PATH), second.request(PATH)]);
    try {
      await vi.advanceTimersByTimeAsync(4_000);
      await vi.dynamicImportSettled();
      await vi.advanceTimersByTimeAsync(2_000);
      await reads;
      expect(listen.mock.calls.filter(([event]) => event === 'online')).toHaveLength(1);
      expect(calls(PATH)).toHaveLength(2);
      expect(calls('/api/plugins')).toHaveLength(1);
      expect(calls('/api/plugins')[0]?.[1]?.method).toBe('GET');
      const probeSignal = calls('/api/plugins')[0]?.[1]?.signal;

      const caller = new AbortController();
      const laterRead = expect(
        second.request(otherRead, { signal: caller.signal, background: true })
      ).rejects.toMatchObject({ name: 'AbortError' });
      const write = (transport: MindroomTransport) =>
        transport.request(mutation, { method: 'POST' });
      // Even on close, the waiting mutation has not dispatched and has no ambiguous outcome.
      const answer =
        verdict === 'client close'
          ? expect(write(second)).rejects.toMatchObject({ status: 0, outcomeUnknown: undefined })
          : verdict === 'HTTP response'
            ? expect(write(second)).resolves.toMatchObject({ carrier: 'direct' })
            : undefined;
      await vi.advanceTimersByTimeAsync(7_999);
      expect(calls(otherRead)).toHaveLength(1); // Other reads do not wait for the probe.
      expect(calls(mutation)).toHaveLength(0);
      expect(send.mock.calls.filter(([path]) => path === mutation)).toHaveLength(0);
      caller.abort();
      await laterRead;
      expect(probeSignal?.aborted).toBe(false);

      if (verdict === 'HTTP response') probe.resolve(new Response(null, { status: 503 }));
      else if (verdict === 'timeout') await vi.advanceTimersByTimeAsync(1);
      else closeClient(mx);
      await answer;
      expect(probeSignal?.aborted).toBe(true);
      if (verdict === 'client close') {
        expect(remove.mock.calls.filter(([event]) => event === 'online')).toHaveLength(1);
      }
      if (verdict === 'timeout') {
        const read = expect(first.request(otherRead)).resolves.toMatchObject({ carrier: 'matrix' });
        await vi.advanceTimersByTimeAsync(30_000);
        await read;
        expect(calls(otherRead)).toHaveLength(1);

        const writes = Promise.all([write(first), write(second)]);
        await vi.advanceTimersByTimeAsync(7_999);
        expect(calls('/api/plugins')).toHaveLength(2);
        expect(calls(mutation)).toHaveLength(0);
        expect(send.mock.calls.filter(([path]) => path === mutation)).toHaveLength(0);
        await vi.advanceTimersByTimeAsync(2_001);
        const viaMatrix = { carrier: 'matrix', path: mutation };
        await expect(writes).resolves.toEqual([viaMatrix, viaMatrix]);
        expect(send.mock.calls.filter(([path]) => path === mutation)).toHaveLength(2);
        expect(calls(mutation)).toHaveLength(0);

        recovered = true;
        await vi.advanceTimersByTimeAsync(58_000);
        await expect(write(first)).resolves.toEqual({ carrier: 'direct' });
        await expect(write(second)).resolves.toEqual({ carrier: 'direct' });
        expect(calls('/api/plugins')).toHaveLength(3);
        expect(calls(mutation)).toHaveLength(2);
      }
    } finally {
      if (mindroomTransports.has(mx)) closeClient(mx);
    }
  }
);

it.each(['online', 'native'] as const)(
  'revalidates hybrid origins once after a %s link change',
  async (source) => {
    const native = source === 'native';
    vi.spyOn(Capacitor, 'isNativePlatform').mockReturnValue(native);
    const register = vi.mocked(Network.addListener).mockReset();
    let installed!: (handle: PluginListenerHandle) => void;
    register.mockReturnValue(
      new Promise((resolve) => {
        installed = resolve;
      })
    );
    const remove = vi.fn(async () => undefined);
    const removeOnline = vi.spyOn(window, 'removeEventListener');
    const {
      mx,
      direct: { sessions, request },
      room,
    } = sharedOrigin();
    vi.spyOn(MatrixHttpCarrier.prototype, 'send').mockResolvedValue(Response.json({}));
    try {
      const first = room('!first:matrix.example');
      const second = room('!second:matrix.example');
      await sessions.token();
      if (!native) request.mockRejectedValueOnce(new TypeError('old link unavailable'));
      await first.request(PATH);
      const changed = () => {
        if (native) register.mock.calls[0]![1]({ connected: true, connectionType: 'wifi' });
        else window.dispatchEvent(new Event('online'));
      };
      expect(register).toHaveBeenCalledTimes(native ? 1 : 0);
      const write = (room: MindroomTransport) => room.request(PATH, { method: 'POST' });
      const paths = () => request.mock.calls.map(([url]) => url);
      request.mockClear();
      if (native) {
        register.mock.calls[0]![1]({ connected: false, connectionType: 'none' });
        await write(first);
        expect(paths()).toEqual([ORIGIN + PATH]); // The offline event never made direct stale.
        request.mockClear();
      }
      changed();
      expect(request).not.toHaveBeenCalled();
      const probe = deferredResponse();
      request.mockReturnValueOnce(probe.promise);
      const writes = Promise.all([write(first), write(second)]);
      await vi.waitFor(() => expect(paths()).toEqual([`${ORIGIN}/api/plugins`]));
      probe.resolve(Response.json({}));
      await writes;
      expect(paths()).toEqual([`${ORIGIN}/api/plugins`, ORIGIN + PATH, ORIGIN + PATH]);

      request.mockClear();
      changed();
      await second.request(PATH); // A successful direct read revalidates both rooms.
      await write(first);
      expect(paths()).toEqual([ORIGIN + PATH, ORIGIN + PATH]);
    } finally {
      if (native) disposeMindroomTransports(mx);
      closeClient(mx);
    }
    if (native) {
      expect(remove).not.toHaveBeenCalled();
      installed({ remove });
      await vi.waitFor(() => expect(remove).toHaveBeenCalledOnce());
    } else {
      expect(removeOnline).toHaveBeenCalledWith('online', expect.any(Function));
    }
  }
);

it('does not let a direct body from before reconnect clear the new link probe', async () => {
  vi.useFakeTimers();
  const { matrix, direct, transport, callPath } = realHybrid();
  const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
  const response = new Response(readable);
  const probe = deferredResponse();
  direct.target.mockResolvedValueOnce(response).mockReturnValueOnce(probe.promise);
  const oldRead = transport.request(PATH);
  await vi.advanceTimersByTimeAsync(0);
  expect(response.bodyUsed).toBe(true);

  window.dispatchEvent(new Event('online'));
  const write = transport.request(callPath, { method: 'POST' });
  void write.catch(() => undefined);
  await vi.dynamicImportSettled();
  await vi.advanceTimersByTimeAsync(0);
  expect(direct.request.mock.lastCall?.[0]).toBe(`${ORIGIN}/api/plugins`);
  const signal = direct.request.mock.lastCall?.[1]?.signal;

  const writer = writable.getWriter();
  await writer.write(new TextEncoder().encode('"old link"'));
  await writer.close();
  await expect(oldRead).resolves.toBe('old link');
  expect(signal?.aborted).toBe(false);
  expect(direct.target).toHaveBeenCalledTimes(2); // Old read and fresh probe, no POST yet.
  expect(matrix.put).not.toHaveBeenCalled();

  probe.resolve(Response.json({}));
  await expect(write).resolves.toEqual({ plugins: [] });
  expect(direct.request.mock.lastCall).toEqual([
    ORIGIN + callPath,
    expect.objectContaining({ method: 'POST' }),
  ]);
  expect(matrix.put).not.toHaveBeenCalled();
});

it.each([
  ['hedge', 8_000, undefined],
  ['direct timeout', 3_000, 3_000],
] as const)(
  'does not back off the new link when an old POST falls back after a %s',
  async (_reason, fallbackAt, directTimeoutMs) => {
    vi.useFakeTimers();
    const { matrix, direct, transport } = realHybrid();
    await transport.send(getPath, { carrier: 'matrix' }); // Warm Matrix.
    await direct.sessions.token();
    direct.request.mockClear();
    direct.target.mockReturnValueOnce(deferredResponse().promise);
    const init = { ...replayablePost, directTimeoutMs };
    const old = transport.request(RPC, init);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(direct.target).toHaveBeenCalledOnce();

    window.dispatchEvent(new Event('online'));
    await vi.advanceTimersByTimeAsync(fallbackAt - 1_000);
    await expect(old).resolves.toEqual({ name: 'code' });
    expect(matrix.requests.at(-1)).toMatchObject({ path: RPC, method: 'POST' });
    await expect(transport.request(RPC, init)).resolves.toEqual({ plugins: [] });
    expect(direct.request.mock.calls.map(([url]) => url)).toEqual([
      ORIGIN + RPC,
      `${ORIGIN}/api/plugins`,
      ORIGIN + RPC,
    ]);
    expect(matrix.put).toHaveBeenCalledTimes(2); // The warm-up and old POST only.
  }
);

it('keeps same-path raw reads on Matrix while a headerless hedge probes direct', async () => {
  vi.useFakeTimers();
  const { request, send, target, transport } = fake();
  const stalled = new Promise<Response>(() => undefined);
  target.mockReturnValueOnce(stalled).mockReturnValueOnce(stalled);
  send.mockResolvedValueOnce(Response.json({ carrier: 'matrix' }));

  const read = transport.request(PATH);
  await vi.advanceTimersByTimeAsync(4_000);
  await expect(read).resolves.toEqual({ carrier: 'matrix' });
  const [probeUrl, probeInit] = request.mock.lastCall ?? [];
  expect(probeUrl).toBe(`${ORIGIN}/api/plugins`);

  expect(await (await transport.send(PATH)).text()).toBe('matrix');
  expect(target).toHaveBeenCalledTimes(2); // First read and probe only.
  expect(probeInit?.signal?.aborted).toBe(false);
  expect(await (await transport.send('/api/plugins/demo/other')).json()).toEqual({ plugins: [] });
  expect(send.mock.calls.map(([path]) => path)).toEqual([PATH, PATH]);
});

it('uses Matrix for a waiting mutation when the probe encounters sign-in 503', async () => {
  vi.useFakeTimers();
  const { transport, signIn, target, send } = fake();
  const session = deferredResponse();
  signIn.mockReturnValueOnce(session.promise);
  send.mockImplementation(() => Promise.resolve(Response.json({ carrier: 'matrix' })));
  const read = transport.request(PATH);
  await vi.advanceTimersByTimeAsync(4_000);
  await read;
  const pending = transport.request(PATH, { method: 'POST' });
  expect(send).toHaveBeenCalledOnce();
  session.resolve(new Response(null, { status: 503 }));
  await expect(pending).resolves.toEqual({ carrier: 'matrix' });
  await expect(transport.request('/api/plugins/demo/other')).resolves.toEqual({
    carrier: 'matrix',
  });
  expect(send).toHaveBeenCalledTimes(3);
  expect(signIn).toHaveBeenCalledOnce();
  expect(target).not.toHaveBeenCalled();
});

it('waits for the shared origin probe before sending an idempotent POST', async () => {
  vi.useFakeTimers();
  const {
    mx,
    direct: { request, sessions },
    room,
  } = sharedOrigin();
  vi.spyOn(MatrixHttpCarrier.prototype, 'discover').mockResolvedValue(undefined);
  const send = vi
    .spyOn(MatrixHttpCarrier.prototype, 'send')
    .mockImplementation(async () => Response.json({ carrier: 'matrix' }));
  const probe = deferredResponse();
  const probeUrl = `${ORIGIN}/api/plugins`;
  const blackhole = new Promise<Response>(() => undefined);
  await sessions.token();
  request.mockImplementation((url) => (url === probeUrl ? probe.promise : blackhole));

  try {
    const read = room('!first:matrix.example', { advertised: true }).request(PATH);
    await vi.advanceTimersByTimeAsync(4_000);
    await vi.dynamicImportSettled();
    await expect(read).resolves.toEqual({ carrier: 'matrix' });
    expect(request).toHaveBeenCalledWith(probeUrl, expect.anything());

    const path = '/api/dictation/v1/transcribe';
    const pending = room('!second:matrix.example', { advertised: false }).request(path, {
      method: 'POST',
      idempotent: true,
      timeoutMs: 45_000,
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(request).not.toHaveBeenCalledWith(`${ORIGIN}${path}`, expect.anything());
    expect(send).toHaveBeenCalledOnce();

    probe.reject(new TypeError('offline'));
    await expect(pending).resolves.toEqual({ carrier: 'matrix' });
    expect(send.mock.calls.map(([sentPath]) => sentPath)).toEqual([PATH, path]);
    expect(request).not.toHaveBeenCalledWith(`${ORIGIN}${path}`, expect.anything());
  } finally {
    closeClient(mx);
  }
});

it.each(['slow', 'failed'] as const)(
  'keeps Matrix available for a %s idempotent POST after a successful probe',
  async (verdict) => {
    vi.useFakeTimers();
    const { target, send, request, transport } = fake();
    target.mockRejectedValueOnce(new TypeError('offline'));
    await transport.send(PATH);
    await vi.advanceTimersByTimeAsync(30_000);
    request.mockClear();
    send.mockClear().mockResolvedValueOnce(Response.json({ carrier: 'matrix' }));
    const probe = deferredResponse();
    target.mockReturnValueOnce(probe.promise);
    if (verdict === 'slow') target.mockReturnValueOnce(deferredResponse().promise);
    else target.mockRejectedValueOnce(new TypeError('direct write lost its connection'));

    const pending = transport.request(RPC, replayablePost);
    await vi.advanceTimersByTimeAsync(0);
    expect(request.mock.calls.map(([url]) => url)).toEqual([`${ORIGIN}/api/plugins`]);
    expect(send).not.toHaveBeenCalled();
    probe.resolve(Response.json({}));
    if (verdict === 'slow') {
      await vi.advanceTimersByTimeAsync(7_999);
      expect(send).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
    }
    await expect(pending).resolves.toEqual({ carrier: 'matrix' });
    expect(urlsAndMethods(request)).toEqual([
      [`${ORIGIN}/api/plugins`, 'GET'],
      [ORIGIN + RPC, 'POST'],
    ]);
    expect(send).toHaveBeenCalledExactlyOnceWith(
      RPC,
      expect.objectContaining({
        ...replayablePost,
        timeoutMs: verdict === 'slow' ? 62_000 : 70_000,
      })
    );
  }
);

it('falls back before write dispatch when sign-in fails after a successful probe', async () => {
  vi.useFakeTimers();
  const { signIn, target, send, transport } = fake();
  signIn.mockResolvedValueOnce(sessionReply(61));
  target.mockRejectedValueOnce(new TypeError('offline'));
  await transport.send(PATH);
  await vi.advanceTimersByTimeAsync(30_000);
  signIn
    .mockImplementationOnce(async () => sessionReply(61))
    .mockResolvedValueOnce(new Response(null, { status: 503 }));
  target.mockImplementationOnce(() => after(2_000, () => Response.json({}))); // Probe uses up the renewal margin.
  send.mockResolvedValueOnce(Response.json({ carrier: 'matrix' }));

  const pending = transport.request(PATH, { method: 'POST' });
  await vi.advanceTimersByTimeAsync(2_000);
  await expect(pending).resolves.toEqual({ carrier: 'matrix' });
  expect(target.mock.calls.map(([init]) => init?.method ?? 'GET')).toEqual(['GET', 'GET']);
  expect(send).toHaveBeenCalledTimes(2);
  await transport.send(PATH);
  expect(send).toHaveBeenCalledTimes(3); // Sign-in failure put direct back in origin backoff.
  expect(target).toHaveBeenCalledTimes(2);
});

it('does not send a write over Matrix when direct sign-in exhausts its deadline', async () => {
  vi.useFakeTimers();
  const { transport, signIn, target, send } = fake();
  signIn.mockReturnValueOnce(deferredResponse().promise);
  send.mockResolvedValueOnce(Response.json('matrix'));
  const answer = transport
    .request(PATH, { method: 'POST', timeoutMs: 10_000 })
    .catch((error: unknown) => error);
  await vi.advanceTimersByTimeAsync(10_000);
  expect(send).not.toHaveBeenCalled();
  expect(await answer).toMatchObject({
    message: 'MindRoom request timed out before dispatch.',
    status: 0,
    outcomeUnknown: undefined,
  });
  expect(signIn).toHaveBeenCalledOnce();
  expect(target).not.toHaveBeenCalled();
});

it('passes the remaining write budget to Matrix when direct sign-in fails', async () => {
  vi.useFakeTimers();
  const { transport, signIn, target, send } = fake();
  signIn.mockImplementationOnce(async () => {
    throw await after(3_000, () => new TypeError('offline'));
  });
  send.mockResolvedValueOnce(Response.json('matrix'));
  const pending = transport.request(PATH, { method: 'POST', timeoutMs: 10_000 });
  await vi.advanceTimersByTimeAsync(3_000);
  await expect(pending).resolves.toBe('matrix');
  expect(target).not.toHaveBeenCalled();
  expect(send).toHaveBeenCalledExactlyOnceWith(PATH, { method: 'POST', timeoutMs: 7_000 });
});

it('bounds mutation probe waits without dispatching or aborting the shared probe', async () => {
  vi.useFakeTimers();
  const { transport, request, target, send } = fake();
  const stalled = new Promise<Response>(() => undefined);
  target.mockReturnValueOnce(stalled).mockReturnValueOnce(stalled);
  send.mockImplementation(() => Promise.resolve(Response.json({ carrier: 'matrix' })));
  const read = transport.request(PATH);
  await vi.advanceTimersByTimeAsync(4_000);
  await read;
  const probeSignal = request.mock.lastCall?.[1]?.signal;
  const caller = new AbortController();
  const aborted = expect(
    transport.send(PATH, { method: 'POST', signal: caller.signal })
  ).rejects.toMatchObject({ name: 'AbortError', outcomeUnknown: undefined });
  const timed = expect(
    transport.request(PATH, { method: 'POST', timeoutMs: 250 })
  ).rejects.toMatchObject({ status: 0, outcomeUnknown: undefined });
  caller.abort();
  await aborted;
  await vi.advanceTimersByTimeAsync(250);
  await timed;
  expect(target).toHaveBeenCalledTimes(2); // Initial read and probe only.
  expect(send).toHaveBeenCalledOnce();
  expect(probeSignal?.aborted).toBe(false);
  transport.dispose();
  expect(probeSignal?.aborted).toBe(true);
});

it('backs off 30s, 60s, 120s, then at most 300s', async () => {
  vi.useFakeTimers();
  const { transport, signIn } = fake();
  signIn.mockRejectedValue(new Error('offline'));
  for (const [i, wait] of [30_000, 60_000, 120_000, 300_000, 300_000].entries()) {
    await transport.send(PATH);
    await vi.advanceTimersByTimeAsync(wait - 1);
    await transport.send(PATH);
    expect(signIn).toHaveBeenCalledTimes(i + 1);
    await vi.advanceTimersByTimeAsync(1);
  }
  await transport.send(PATH);
  expect(signIn).toHaveBeenCalledTimes(6);
});

it.each([
  ['GET', `${PATH}?a=1`],
  ['POST', '/api/github/request'],
])('fails over %s %s after a refused sign-in, before target dispatch', async (method, path) => {
  const { transport, signIn, target, send } = fake();
  signIn.mockResolvedValueOnce(new Response(null, { status: 403 }));
  expect(await (await transport.send(path, { method })).text()).toBe('matrix');
  expect(target).not.toHaveBeenCalled();
  expect(send).toHaveBeenCalledExactlyOnceWith(path, { method });
});

it.each(['PUT', 'DELETE'])(
  'keeps %s /api/github/token direct even during backoff',
  async (method) => {
    vi.useFakeTimers();
    const { transport, signIn, target, request, send } = fake();
    const path = '/api/github/token';
    const init = { method };
    signIn.mockResolvedValueOnce(new Response(null, { status: 403 }));
    await expect(transport.request(path, init)).rejects.toMatchObject({ status: 403 });
    expect(send).not.toHaveBeenCalled();

    target.mockRejectedValueOnce(new TypeError('direct connection lost'));
    expect(await (await transport.send(`${PATH}?a=1`)).text()).toBe('matrix');
    send.mockClear();

    target.mockResolvedValueOnce(new Response(null, { status: 204 }));
    await expect(transport.send(path, init)).resolves.toMatchObject({ status: 204 });
    expect(request).toHaveBeenLastCalledWith(`${ORIGIN}${path}`, expect.objectContaining(init));
    expect(send).not.toHaveBeenCalled();
  }
);

it('keeps integrity-checked reads direct when the digest mismatches, even during backoff', async () => {
  vi.useFakeTimers();
  const { target, transport, send } = fake();
  const init = { integrity: 'sha256-...' };
  const mismatch = new TypeError('integrity digest mismatch');
  target.mockRejectedValueOnce(mismatch);
  await expect(transport.send(PATH, init)).rejects.toMatchObject({ status: 0 });
  expect(send).not.toHaveBeenCalled();

  target.mockRejectedValueOnce(new TypeError('direct connection lost'));
  expect(await (await transport.send(PATH, { integrity: '' })).text()).toBe('matrix');
  send.mockClear();

  target.mockRejectedValueOnce(mismatch);
  await expect(transport.send(PATH, init)).rejects.toMatchObject({ status: 0 });
  expect(target).toHaveBeenCalledTimes(3);
  expect(target).toHaveBeenLastCalledWith(expect.objectContaining(init));
  expect(send).not.toHaveBeenCalled();
});

it.each([
  ['/api/github/token', {}],
  [PATH, { integrity: 'sha256-...' }],
] as const)('does not start a speculative Matrix read for %s with %j', async (path, init) => {
  vi.useFakeTimers();
  const { target, transport, request, send } = fake();
  target.mockImplementationOnce(
    () => new Promise((resolve) => setTimeout(() => resolve(new Response('direct')), 5_000))
  );
  const result = transport.withResponse(path, init, (response) => response.text());
  await vi.advanceTimersByTimeAsync(5_000);
  await expect(result).resolves.toBe('direct');
  expect(request).toHaveBeenLastCalledWith(`${ORIGIN}${path}`, expect.anything());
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

it.each(['GET', 'POST'])('fails over %s and backs off when sign-in returns 503', async (method) => {
  vi.useFakeTimers();
  const { transport, signIn, target, send } = fake();
  signIn.mockResolvedValueOnce(new Response(null, { status: 503 }));
  expect(await (await transport.send(PATH, { method })).text()).toBe('matrix');
  expect(send).toHaveBeenCalledExactlyOnceWith(PATH, { method });

  expect(await (await transport.send(PATH)).text()).toBe('matrix');
  expect(signIn).toHaveBeenCalledTimes(1);
  expect(target).not.toHaveBeenCalled();
});

it('keeps HTTPS healthy across rooms when cold sign-in outlasts a status deadline', async () => {
  vi.useFakeTimers();
  const {
    mx,
    direct: { signIn, target, request },
    room,
  } = sharedOrigin();
  const send = vi
    .spyOn(MatrixHttpCarrier.prototype, 'send')
    .mockResolvedValueOnce(Response.json({ enabled: false }))
    .mockImplementation(async () => new Response(null, { status: 404 }));
  const status = '/api/dictation/v1/status';
  const session = deferredResponse();
  signIn.mockReturnValueOnce(session.promise);
  target
    .mockResolvedValueOnce(Response.json({ plugins: [] }))
    .mockResolvedValueOnce(Response.json({ enabled: true }));

  try {
    const first = room('!first:matrix.example').request(status, { directTimeoutMs: 8_000 });
    await vi.advanceTimersByTimeAsync(8_000);
    await expect(first).resolves.toEqual({ enabled: false });
    expect(target).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1_000);
    session.resolve(sessionReply());
    await vi.advanceTimersByTimeAsync(0);
    await expect(room('!second:matrix.example').request(status)).resolves.toEqual({
      enabled: true,
    });
    expect(request.mock.calls.map(([url]) => url)).toEqual([
      `${ORIGIN}/api/client-sessions`,
      `${ORIGIN}/api/plugins`,
      `${ORIGIN}${status}`,
    ]);
    expect(send).toHaveBeenCalledOnce();
  } finally {
    closeClient(mx);
  }
});

it.each([8_000, 15_000])(
  'preserves a stalled 401 sign-in refusal at a %d ms deadline without dispatching the POST',
  async (timeoutMs) => {
    vi.useFakeTimers();
    const { transport, request, signIn, send } = fake();
    signIn.mockResolvedValueOnce(new Response(new ReadableStream(), { status: 401 }));

    const rejected = vi.fn<(error: unknown) => void>();
    // Raw sends use the sign-in deadline; buffered requests can end sooner.
    const pending =
      timeoutMs === 15_000
        ? transport.send(PATH, { method: 'POST' })
        : transport.request(PATH, { method: 'POST', timeoutMs });
    void pending.catch(rejected);
    await vi.advanceTimersByTimeAsync(timeoutMs - 1);
    expect(rejected).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(rejected).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        name: 'MindroomServerError',
        status: 401,
        outcomeUnknown: undefined,
      })
    );
    expect(send).not.toHaveBeenCalled();
    expect(urlsAndMethods(request)).toEqual([[`${ORIGIN}/api/client-sessions`, 'POST']]);
  }
);

it.each([403, 503])(
  'backs off after a stalled %s sign-in refusal at the direct deadline',
  async (status) => {
    vi.useFakeTimers();
    const { transport, signIn, request, send } = fake();
    signIn.mockResolvedValueOnce(new Response(new ReadableStream(), { status }));
    send.mockResolvedValue(Response.json('matrix'));

    const pending = transport.request(PATH, {
      method: 'POST',
      directTimeoutMs: 8_000,
      timeoutMs: 20_000,
    });
    const answer = expect(pending).resolves.toBe('matrix');
    await vi.advanceTimersByTimeAsync(8_000);
    await answer;
    const read = transport.send(PATH);
    void read.catch(() => undefined);
    await vi.advanceTimersByTimeAsync(0);
    expect(send).toHaveBeenCalledTimes(2); // The next request also goes straight to Matrix.
    await read;
    expect(urlsAndMethods(request)).toEqual([[`${ORIGIN}/api/client-sessions`, 'POST']]);
  }
);

it.each(['abort', 'dispose'] as const)(
  'does not surface a stalled sign-in refusal when %s stops a direct write',
  async (action) => {
    vi.useFakeTimers();
    const { transport, signIn, request, send } = fake();
    const caller = new AbortController();
    signIn.mockResolvedValueOnce(new Response(new ReadableStream(), { status: 401 }));

    const pending = transport.request(PATH, { method: 'POST', signal: caller.signal });
    const answer = expect(pending).rejects.toMatchObject({
      ...(action === 'abort'
        ? { name: 'AbortError' }
        : { message: 'No direct MindRoom server is available.' }),
      status: 0,
      outcomeUnknown: undefined,
    });
    await vi.advanceTimersByTimeAsync(0);
    if (action === 'abort') caller.abort();
    else transport.dispose();
    await answer;
    expect(send).not.toHaveBeenCalled();
    expect(urlsAndMethods(request)).toEqual([[`${ORIGIN}/api/client-sessions`, 'POST']]);
  }
);

it.each([
  ['abort', 401, { name: 'AbortError', status: 0 }],
  ['dispose', 401, { message: 'No direct MindRoom server is available.', status: 0 }],
  ['deadline', 401, { status: 401 }],
  ['deadline', 503, { status: 503 }],
] as const)(
  'does not replay a dispatched write when %s stops renewal on a stalled %d refusal',
  async (action, status, expected) => {
    vi.useFakeTimers();
    const { sessions, transport, target, signIn, request, send } = fake();
    await sessions.token();
    request.mockClear();
    target.mockResolvedValueOnce(new Response(null, { status: 401 }));
    signIn.mockResolvedValueOnce(new Response(new ReadableStream(), { status }));

    const caller = new AbortController();
    const pending = transport.request(PATH, {
      method: 'POST',
      signal: caller.signal,
      directTimeoutMs: 8_000,
      timeoutMs: 20_000,
    });
    void pending.catch(() => undefined);
    await vi.advanceTimersByTimeAsync(0);
    if (action === 'abort') caller.abort();
    else if (action === 'dispose') transport.dispose();
    else await vi.advanceTimersByTimeAsync(8_000);

    await expect(pending).rejects.toMatchObject({ ...expected, outcomeUnknown: undefined });
    expect(send).not.toHaveBeenCalled();
    expect(urlsAndMethods(request)).toEqual([
      [ORIGIN + PATH, 'POST'],
      [`${ORIGIN}/api/client-sessions`, 'POST'],
    ]);
  }
);

it('propagates a target 503 without replaying the mutation over Matrix', async () => {
  const { transport, target, send } = fake();
  target.mockResolvedValueOnce(Response.json({ error: 'busy' }, { status: 503 }));
  await expect(transport.request(PATH, { method: 'POST' })).rejects.toMatchObject({
    name: 'MindroomServerError',
    status: 503,
    body: { error: 'busy' },
  });
  expect(target).toHaveBeenCalledTimes(1);
  expect(send).not.toHaveBeenCalled();
});

it('fails a timed-out call join without replaying it and routes the next heartbeat to Matrix', async () => {
  vi.useFakeTimers();
  const { transport, request, target, send } = fake();
  const path = '/api/call-transcripts/v1/rooms/!room%3Aexample.org/call';
  const init = { method: 'POST', timeoutMs: 15_000 };
  target.mockReturnValue(new Promise(() => undefined));
  send.mockResolvedValueOnce(Response.json({ call: { id: 'call-1' } }));

  const first = expect(transport.request(path, init)).rejects.toMatchObject({
    status: 0,
    outcomeUnknown: true,
  });
  await vi.advanceTimersByTimeAsync(15_000);
  await first;
  expect(send).not.toHaveBeenCalled();

  await vi.advanceTimersByTimeAsync(5_000); // The next heartbeat starts 20 seconds after the first.
  const heartbeat = transport.request(path, init);
  await vi.advanceTimersByTimeAsync(2_999);
  expect(send).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1); // The origin probe's 8-second deadline expires.
  expect(send).toHaveBeenCalledExactlyOnceWith(path, { ...init, timeoutMs: 12_000 });
  await expect(heartbeat).resolves.toEqual({ call: { id: 'call-1' } });
  expect(request.mock.calls.slice(1).map(([url, options]) => [url, options?.method])).toEqual([
    [`${ORIGIN}${path}`, 'POST'],
    [`${ORIGIN}/api/plugins`, 'GET'],
  ]);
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

it('cancels the stalled direct read when the Matrix backup succeeds, without cancelling the caller', async () => {
  vi.useFakeTimers();
  const { target, request, transport, send } = fake();
  target.mockResolvedValueOnce(new Response(new ReadableStream({})));
  const caller = new AbortController();
  const init = { timeoutMs: 8_000, signal: caller.signal };
  const pending = transport.withResponse(PATH, init, (response) => response.text());
  await vi.advanceTimersByTimeAsync(4_000);
  await expect(pending).resolves.toBe('matrix');
  expect(request.mock.lastCall?.[1]?.signal?.aborted).toBe(true);
  expect(caller.signal.aborted).toBe(false);
  expect(send).toHaveBeenCalledExactlyOnceWith(PATH, {
    ...init,
    signal: expect.any(AbortSignal),
  });
  // A speculative success does not affect which backend another resource uses.
  await transport.send(PATH, init);
  expect(target).toHaveBeenCalledTimes(2);
});

it.each([false, true])(
  'keeps POST deadlines local and only replays when idempotent (%s)',
  async (idempotent) => {
    vi.useFakeTimers();
    const { request, target, transport, send } = fake(true, !idempotent);
    target.mockImplementationOnce(
      ({ signal } = {}) =>
        new Promise((_, reject) => signal?.addEventListener('abort', () => reject(signal.reason)))
    );
    const init = { method: 'POST', idempotent, directTimeoutMs: 8_000, timeoutMs: 10_000 };
    const pending = expect(transport.withResponse(RPC, init, (res) => res.text()));
    const settled = idempotent
      ? pending.resolves.toBe('matrix')
      : pending.rejects.toMatchObject({
          name: 'MindroomServerError',
          status: 0,
          outcomeUnknown: true,
        });
    await vi.advanceTimersByTimeAsync(8_000);
    await settled;
    const directUrls = () => request.mock.calls.slice(1).map(([url]) => url);
    expect(directUrls()).toEqual([`${ORIGIN}${RPC}`, `${ORIGIN}/api/plugins`]);
    expect(send).toHaveBeenCalledTimes(idempotent ? 1 : 0);

    await expect(transport.request(PATH)).resolves.toEqual({ plugins: [] });
    const retry = await transport.send(RPC, init);
    if (idempotent) expect(await retry.text()).toBe('matrix');
    else expect(await retry.json()).toEqual({ plugins: [] });
    expect(directUrls()).toEqual([
      `${ORIGIN}${RPC}`,
      `${ORIGIN}/api/plugins`,
      `${ORIGIN}${PATH}`,
      ...(idempotent ? [] : [`${ORIGIN}${RPC}`]),
    ]);
  }
);

it.each([false, true])(
  'hedges a replayable POST after 8s and only demotes direct if headerless (headers: %s)',
  async (headers) => {
    vi.useFakeTimers();
    const { signIn, target, transport, send } = fake();
    await transport.send(PATH);
    const late = deferredResponse();
    target.mockReturnValueOnce(
      headers ? Promise.resolve(new Response(new ReadableStream())) : late.promise
    );
    send.mockImplementation(async () => Response.json({ from: 'matrix' }));
    const pending = transport.request(RPC, replayablePost);
    await vi.advanceTimersByTimeAsync(7_999);
    expect(send).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await expect(pending).resolves.toEqual({ from: 'matrix' });
    expect(target.mock.lastCall?.[0]?.signal?.aborted).toBe(true);
    expect(send).toHaveBeenCalledOnce();

    late.resolve(Response.json({ from: 'late direct' }));
    await vi.advanceTimersByTimeAsync(0);
    const next = transport.request(RPC, replayablePost);
    await vi.advanceTimersByTimeAsync(0);
    await expect(next).resolves.toEqual(headers ? { plugins: [] } : { from: 'matrix' });
    expect(target).toHaveBeenCalledTimes(headers ? 3 : 2);
    expect(send).toHaveBeenCalledTimes(headers ? 1 : 2);
    expect(signIn).toHaveBeenCalledOnce();
  }
);

it('backs up a stalled replayable POST on cold Matrix after 8s with the remaining budget', async () => {
  vi.useFakeTimers();
  const { target, transport, send } = fake(true, false);
  target.mockReturnValueOnce(deferredResponse().promise);
  send.mockResolvedValueOnce(Response.json({ from: 'matrix' }));

  const pending = transport.request(RPC, replayablePost);
  void pending.catch(() => undefined);
  await vi.advanceTimersByTimeAsync(7_999);
  const signal = target.mock.lastCall?.[0]?.signal;
  expect(signal?.aborted).toBe(false);
  expect(send).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(send).toHaveBeenCalledExactlyOnceWith(RPC, {
    ...replayablePost,
    timeoutMs: 62_000,
    signal: expect.any(AbortSignal),
  });
  await expect(pending).resolves.toEqual({ from: 'matrix' });
  expect(signal?.aborted).toBe(true);
});

it('sends an idempotent operation in hedge backoff straight to cold Matrix', async () => {
  vi.useFakeTimers();
  const { matrix, target, transport, send } = fake();
  target.mockReturnValueOnce(deferredResponse().promise);
  send.mockImplementation(async () => Response.json('matrix'));
  const first = transport.request(RPC, replayablePost);
  await vi.advanceTimersByTimeAsync(8_000);
  await expect(first).resolves.toBe('matrix');

  const discover = vi.fn(async () => undefined);
  Object.assign(matrix, { discover, hasPeer: false });
  await expect(transport.request(RPC, replayablePost)).resolves.toBe('matrix');
  expect(discover).not.toHaveBeenCalled(); // The send itself warms the peer.
  expect(target).toHaveBeenCalledOnce();
  expect(send).toHaveBeenCalledTimes(2);
});

it('keeps rewrite on direct after a headerless dictation hedge wins', async () => {
  vi.useFakeTimers();
  const { target, transport, send } = fake();
  const status = '/api/composer/v1/status';
  const dictation = '/api/dictation/v1/transcribe';
  const nextDictation = `${dictation}?room_id=!room%3Aexample.org`;
  send.mockImplementation(async (path) =>
    path.startsWith(dictation)
      ? Response.json({ text: 'Dictated' })
      : new Response(null, { status: 404 })
  );
  target
    .mockResolvedValueOnce(Response.json({ enabled: true }))
    .mockReturnValueOnce(new Promise(() => undefined))
    .mockResolvedValueOnce(Response.json({ text: 'Edited' }));

  await expect(transport.request(status)).resolves.toEqual({ enabled: true });
  const first = transport.request(dictation, replayablePost);
  await vi.advanceTimersByTimeAsync(8_000);
  await expect(first).resolves.toEqual({ text: 'Dictated' });

  await expect(transport.request(RPC, replayablePost)).resolves.toEqual({ text: 'Edited' });
  const next = transport.request(nextDictation, replayablePost);
  await vi.advanceTimersByTimeAsync(0);
  await expect(next).resolves.toEqual({ text: 'Dictated' });
  expect(target).toHaveBeenCalledTimes(3);
  expect(send.mock.calls.map(([path]) => path)).toEqual([dictation, nextDictation]);
});

it.each([false, true])(
  'cancels a replayable POST without demoting direct (discovery started: %s)',
  async (discovering) => {
    vi.useFakeTimers();
    const { target, transport, send } = fake(true, false, true);
    target.mockReturnValueOnce(new Promise(() => undefined));
    send.mockImplementationOnce(
      (_path, init) =>
        new Promise((_, reject) => {
          init?.signal?.addEventListener('abort', () => reject(init.signal!.reason), {
            once: true,
          });
        })
    );
    const caller = new AbortController();
    const pending = transport.request(RPC, { ...replayablePost, signal: caller.signal });
    const rejected = expect(pending).rejects.toMatchObject({
      name: 'AbortError',
      outcomeUnknown: undefined,
    });
    await vi.advanceTimersByTimeAsync(discovering ? 8_000 : 1);
    expect(send).toHaveBeenCalledTimes(discovering ? 1 : 0);
    caller.abort();
    await rejected;
    if (discovering) expect(send.mock.lastCall?.[1]?.signal?.aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(8_000);
    await expect(transport.request(RPC, replayablePost)).resolves.toEqual({ plugins: [] });
    expect(send).toHaveBeenCalledTimes(discovering ? 1 : 0);
  }
);

it.each([
  [PATH, {}],
  [GITHUB, githubRead],
] as const)('hands raw response cancellation to the caller (%s)', async (path, init) => {
  const { target, transport, send } = fake();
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

it.each(['drops', 'times out'] as const)(
  'keeps direct healthy across rooms when a GitHub proxy response body %s',
  async (failure) => {
    vi.useFakeTimers();
    const {
      mx,
      direct: { target },
      room,
    } = sharedOrigin();
    const proxy = { status: 200, body: [] };
    const send = vi
      .spyOn(MatrixHttpCarrier.prototype, 'send')
      .mockImplementation(async (path) =>
        path === GITHUB ? Response.json(proxy) : new Response(null, { status: 404 })
      );
    const first = room('!first:matrix.example');
    const second = room('!second:matrix.example');
    target
      .mockResolvedValueOnce(
        failure === 'drops' ? brokenBody() : new Response(new ReadableStream())
      )
      .mockResolvedValueOnce(Response.json({ enabled: true }));

    try {
      const answer = expect(
        first.request(GITHUB, { ...githubRead, directTimeoutMs: 8_000 })
      ).resolves.toEqual(proxy);
      if (failure === 'times out') await vi.advanceTimersByTimeAsync(8_000);
      await answer;

      await expect(second.request('/api/dictation/v1/status')).resolves.toEqual({ enabled: true });
      expect(send.mock.calls.map(([path]) => path)).toEqual([GITHUB]);
    } finally {
      closeClient(mx);
    }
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

it.each([
  [githubReadPath, { status: 200 }, true],
  [githubReadPath, { status: 302 }, false],
  [githubReadPath, { status: 403 }, false],
  [githubReadPath, { status: '200' }, false],
  [githubReadPath, [], false],
  ['/graphql', { status: 200, body: { data: {}, errors: [] } }, true],
  ['/graphql', { status: 302, body: { data: {} } }, false],
  ['/graphql', { status: 200, body: {} }, false],
  ['/graphql', { status: 200, body: { data: null } }, false],
  ['/graphql', { status: 200, body: { data: {}, errors: 'bad' } }, false],
  ['/graphql', { status: 200, body: { data: {}, errors: [{ message: 'Forbidden' }] } }, false],
  ['/graphql', { status: 200, body: '{"data":{},"errors":[{"message":"Forbidden"}]}' }, false],
  ['/graphql', { status: 200, body: 'not JSON' }, false],
] as const)(
  'hedges a GitHub proxy read at 4s without accepting a speculative refusal: %j',
  async (githubProxyReadPath, proxy, wins) => {
    vi.useFakeTimers();
    const { request, target, send, transport } = fake();
    const direct = deferredResponse();
    target.mockReturnValueOnce(direct.promise);
    send.mockResolvedValueOnce(Response.json(proxy));
    const init =
      githubProxyReadPath === '/graphql' ? graphqlRead('{ viewer { login } }') : githubRead;
    const pending = httpForTransport(transport).request(GITHUB, init);
    await vi.advanceTimersByTimeAsync(3_999);
    expect(send).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(send).toHaveBeenCalledExactlyOnceWith(
      GITHUB,
      expect.objectContaining({ method: 'POST', githubProxyReadPath })
    );
    expect(target.mock.calls[0]?.[0]?.signal?.aborted).toBe(wins);
    if (wins) {
      await expect(pending).resolves.toEqual(proxy);
      expect(request.mock.lastCall?.[0]).toBe(`${ORIGIN}/api/plugins`);
    } else if ('status' in proxy && (proxy.status === 403 || proxy.status === 302)) {
      direct.reject(new TypeError('direct connection lost'));
      await expect(pending).resolves.toEqual(proxy);
    } else {
      direct.resolve(Response.json('direct'));
      await expect(pending).resolves.toBe('direct');
    }
  }
);

it('keeps unrelated GraphQL queries on direct after a hedge wins and reachability is confirmed', async () => {
  vi.useFakeTimers();
  const { request, target, send, transport } = fake();
  const http = httpForTransport(transport);
  const proxy = { status: 200, body: { data: { viewer: { login: 'viewer' } } } };
  target.mockReturnValueOnce(deferredResponse().promise);
  send.mockResolvedValueOnce(Response.json(proxy));
  const pending = http.request(GITHUB, graphqlRead('{ viewer { login } }'));
  await vi.advanceTimersByTimeAsync(4_000);
  await expect(pending).resolves.toEqual(proxy);
  expect(request.mock.lastCall).toEqual([
    `${ORIGIN}/api/plugins`,
    expect.objectContaining({ method: 'GET' }),
  ]);

  const direct = { status: 200, body: { data: { viewer: { id: 'ID' } } } };
  target.mockResolvedValueOnce(Response.json(direct));
  await expect(http.request(GITHUB, graphqlRead('{ viewer { id } }'))).resolves.toEqual(direct);
  expect(send).toHaveBeenCalledOnce();
});

it.each([true, false])(
  'probes shared HTTPS after a cold GitHub proxy hedge wins (origin reachable: %s)',
  async (reachable) => {
    vi.useFakeTimers();
    const {
      mx,
      direct: { sessions, request },
      room,
    } = sharedOrigin();
    const proxy = { status: 200, body: [] };
    const send = vi
      .spyOn(MatrixHttpCarrier.prototype, 'send')
      .mockImplementation(async (path) =>
        path === GITHUB ? Response.json(proxy) : new Response(null, { status: 404 })
      );
    const first = room('!first:matrix.example');
    const second = room('!second:matrix.example');
    const status = '/api/dictation/v1/status';
    const blackhole = new Promise<Response>(() => undefined);
    await sessions.token();
    request.mockClear();
    request.mockReturnValueOnce(blackhole).mockImplementation(async (url) => {
      if (url === `${ORIGIN}/api/plugins`)
        return reachable ? Response.json({ plugins: [] }) : blackhole;
      return Response.json({ enabled: true });
    });

    try {
      const pending = first.request(GITHUB, githubRead);
      await vi.advanceTimersByTimeAsync(7_999);
      const directSignal = request.mock.lastCall?.[1]?.signal;
      expect(directSignal?.aborted).toBe(false);
      expect(send).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      await expect(pending).resolves.toEqual(proxy);
      expect(directSignal?.aborted).toBe(true);

      if (!reachable) {
        const probeSignal = request.mock.lastCall?.[1]?.signal;
        await vi.advanceTimersByTimeAsync(7_999);
        expect(probeSignal?.aborted).toBe(false);
        await vi.advanceTimersByTimeAsync(1);
        expect(probeSignal?.aborted).toBe(true);
      }
      if (reachable) await expect(second.request(status)).resolves.toEqual({ enabled: true });
      else await expect(second.request(status)).rejects.toMatchObject({ status: 404 });
      await expect(first.request(GITHUB, githubRead)).resolves.toEqual(proxy);
      expect(request.mock.calls.map(([url]) => url)).toEqual([
        `${ORIGIN}${GITHUB}`,
        `${ORIGIN}/api/plugins`,
        ...(reachable ? [`${ORIGIN}${status}`] : []),
      ]);
    } finally {
      closeClient(mx);
    }
  }
);
