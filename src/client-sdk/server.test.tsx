// @vitest-environment jsdom
import { act, cleanup, render, renderHook } from '@testing-library/react';
import {
  ConnectionError,
  KnownMembership,
  type IOpenIDToken,
  type MatrixClient,
  type Room,
} from 'matrix-js-sdk';
import { Suspense, useEffect, useLayoutEffect, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TranscriptionClient, type LiveCall } from '../app/calls/transcription/api';
import type { AgentServer } from '../app/computer/agentServer';
import { clientSessions } from '../app/computer/clientSessions';
import { directMindroomTransport, MindroomTransport } from '../app/computer/mindroomTransport';
import {
  disposeMindroomTransports,
  flushMindroomBeforeRevoke,
} from '../app/computer/mindroomTransportLifecycle';
import { ClientConfigProvider, type ClientConfig } from '../app/config/useClientConfig';
import { DEFAULT_TIMEOUT_MS } from '../app/lib/mindroomHttp';
import { isClientClosed, markClientClosed } from '../app/matrix/client/closeClient';
import { MatrixClientProvider } from '../app/matrix/hooks/useMatrixClient';
import { setup as setupMatrixHttp } from '../app/matrix/matrixHttpTransport.testHarness';
import { putSession, SESSION_STORE_KEY } from '../app/matrix/session/sessions';
import { httpForTransport, serverAt } from './internal/serverAt';
import {
  ComputerApiError,
  MindroomServerError,
  useMindroomDeploymentServer,
  useMindroomServer,
  useMindroomServerStatus,
  useRoomComputers,
  type MindroomServer,
  type RoomComputer,
} from './server';

const ROOM_ID = '!room:example.org';
const PUBLISHED = 'https://published.example.org';
const DEPLOYMENT = 'https://deployment.example.org';
const AGENT = { userId: '@mindroom_router:example.org', membership: 'join' };
const graphQlRequest = (body: unknown, path = '/graphql', method = 'POST') =>
  JSON.stringify({ method, path, body });

const state = vi.hoisted(() => ({
  // Undefined asks the homeserver, which gives `binding`'s answer, as the app does.
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-assertion -- the types do not check without it
  bindsTokens: true as boolean | undefined,
  binding: Promise.resolve(true as boolean | undefined),
  published: undefined as string | undefined,
  // The servers the room's agents published, in full, where a test needs more than `published`.
  servers: undefined as AgentServer[] | undefined,
  members: [] as { userId: string; membership: string; name?: string }[],
}));
vi.mock('../app/computer/useAgentServers', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../app/computer/useAgentServers')>();
  const useOpenIdBindingState = () =>
    state.bindsTokens === undefined
      ? actual.useOpenIdBindingState()
      : state.bindsTokens
        ? 'bound'
        : 'unbound';
  const useOpenIdBinding = () => {
    const binding = useOpenIdBindingState();
    return binding === 'pending' ? undefined : binding === 'bound';
  };
  return {
    useOpenIdBindingState,
    useOpenIdBinding,
    useBindsOpenIdTokens: () => useOpenIdBinding() === true,
    useRoomAgentServers: () =>
      state.servers ?? (state.published ? [{ apiUrl: state.published }] : []),
  };
});
vi.mock('../app/matrix/hooks/useRoomMembers', () => ({ useRoomMembers: () => state.members }));
const OPENID_TOKEN: IOpenIDToken = {
  access_token: 'openid',
  token_type: 'Bearer',
  matrix_server_name: 'example.org',
  expires_in: 3600,
};
const openId = vi.hoisted(() => ({ requestToken: vi.fn() }));
vi.mock('../app/matrix/openidAudience', () => ({
  readOpenIdBinding: () => state.binding,
  requestAudienceOpenIdToken: openId.requestToken,
}));

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

/** The servers' answers: health, numbered client sessions, and `route` for the rest. */
const fakeFetch = () => {
  const sent: { url: string; init: RequestInit }[] = [];
  let sessions = 0;
  const isSignIn = (url: string) => url.endsWith('/api/client-sessions');
  const isHealth = (url: string) => url.endsWith('/api/client-sessions/health');
  const health = vi.fn<() => Response | Promise<Response>>(() =>
    json({ status: 'ok', service: 'mindroom' })
  );
  const route = vi.fn((url: string, method = 'GET'): Response | Promise<Response> => {
    const livePath = `/api/call-transcripts/v1/rooms/${encodeURIComponent(ROOM_ID)}/call`;
    if (method === 'GET' && new URL(url).pathname === livePath) {
      return json({ call: null, lines: [], names: {} } satisfies LiveCall);
    }
    return json({});
  });
  const request = vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = String(input);
    sent.push({ url, init });
    if (isHealth(url)) return health();
    if (isSignIn(url)) {
      sessions += 1;
      return json({ session_token: `session-${sessions}`, expires_at: Date.now() / 1000 + 3600 });
    }
    return route(url, init.method);
  });
  vi.stubGlobal('fetch', request);
  const toRoutes = () => sent.filter(({ url }) => !isSignIn(url) && !isHealth(url));
  return {
    health,
    route,
    request,
    signIns: () => sessions,
    /** The origin of each sign-in. */
    signInOrigins: () =>
      sent.filter(({ url }) => isSignIn(url)).map(({ url }) => new URL(url).origin),
    routes: () => toRoutes().map(({ url }) => url),
    /** The bearer each application request carried. */
    bearers: () => toRoutes().map(({ init }) => new Headers(init.headers).get('Authorization')),
    last: () => sent.at(-1),
  };
};

let mx: MatrixClient;
const getUserId = () => '@ann:example.org';
/** A new signed-in account: sessions are kept per account. */
const newAccount = () =>
  ({ getRoom: () => null, getUserId, getSafeUserId: getUserId }) as unknown as MatrixClient;

const joinedAgentRoom = () => {
  const matrix = setupMatrixHttp(AGENT.userId);
  mx = matrix.mx;
  const room = mx.getRoom(ROOM_ID)!;
  room.getMyMembership = () => KnownMembership.Join;
  room.membersLoaded = () => true;
  vi.mocked(mx.getRoom).mockReturnValue(room);
  return matrix;
};

// The room's published server is trusted (`mindroom.computers.trustedApiUrls`), so it counts beside a
// configured one.
const signedIn = (deploymentUrl?: string) =>
  function Wrapper({ children }: { children: ReactNode }) {
    return (
      <MatrixClientProvider value={mx}>
        <ClientConfigProvider
          value={{
            mindroom: { computers: { apiUrl: deploymentUrl, trustedApiUrls: [PUBLISHED] } },
          }}
        >
          {children}
        </ClientConfigProvider>
      </MatrixClientProvider>
    );
  };

/** What `useMindroomServer(roomId)` gives, signed in to `mx`, with `deploymentUrl` in config.json. */
const server = (deploymentUrl?: string) =>
  renderHook(() => useMindroomServer(ROOM_ID), { wrapper: signedIn(deploymentUrl) }).result.current;

/** The homeserver's answer on binding tokens, which the test gives. */
const bindingAnswer = () => {
  let answer: (binds: boolean | undefined) => void = () => undefined;
  state.bindsTokens = undefined;
  state.binding = new Promise((resolve) => {
    answer = resolve;
  });
  return (binds: boolean | undefined) => act(async () => answer(binds));
};

const published = (): MindroomServer => {
  state.published = PUBLISHED;
  const found = server(DEPLOYMENT);
  if (!found) throw new Error('no server');
  return found;
};

beforeEach(() => {
  // Each test signs in afresh: sessions are kept per account.
  mx = newAccount();
  state.bindsTokens = true;
  state.published = undefined;
  state.servers = undefined;
  state.members = [AGENT];
  openId.requestToken.mockReset();
  openId.requestToken.mockResolvedValue(OPENID_TOKEN);
});

afterEach(() => {
  cleanup();
  disposeMindroomTransports(mx);
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('serverAt uses the configured HTTP loopback origin directly from an HTTPS web page', async () => {
  const origin = 'http://127.0.0.1:8765';
  vi.stubGlobal('location', { protocol: 'https:' });
  const answers = fakeFetch();
  const { result } = renderHook(() => serverAt(mx, origin), { wrapper: signedIn(origin) });
  const path = '/api/plugins/notes/hello';
  await expect(result.current.request(path)).resolves.toEqual({});
  expect(answers.signInOrigins()).toEqual([origin]);
  expect(answers.routes()).toEqual([`${origin}${path}`]);
  expect(answers.bearers()).toEqual(['Bearer session-1']);
  expect(openId.requestToken).toHaveBeenCalledExactlyOnceWith(mx, origin, {
    requireBinding: false,
  });
});

describe('useMindroomDeploymentServer', () => {
  const BASE_URL = 'https://matrix.example.org:8448/matrix';
  const PATH = '/api/plugins/example/account';
  const deferred = <T,>() => {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((done) => {
      resolve = done;
    });
    return { promise, resolve };
  };
  const account = (userId: string, baseUrl = BASE_URL, deviceId = 'DEVICE') => {
    const accessToken = 'access';
    putSession({ userId, baseUrl, deviceId, accessToken });
    return {
      getUserId: () => userId,
      getAccessToken: () => accessToken,
      getDeviceId: () => deviceId,
      getHomeserverUrl: () => baseUrl,
      getRoom: vi.fn(),
    } as unknown as MatrixClient;
  };
  const configFor = (homeserverList: unknown, apiUrl: unknown = DEPLOYMENT): ClientConfig => ({
    homeserverList: homeserverList as string[],
    mindroom: { computers: { apiUrl: apiUrl as string } },
  });
  const wrapper = (read: () => ClientConfig = () => configFor([BASE_URL])) =>
    function Wrapper({ children }: { children: ReactNode }) {
      return (
        <MatrixClientProvider value={mx}>
          <ClientConfigProvider value={read()}>{children}</ClientConfigProvider>
        </MatrixClientProvider>
      );
    };

  beforeEach(() => {
    mx = account('@ann:example.org');
  });
  afterEach(() => localStorage.removeItem(SESSION_STORE_KEY));

  it('uses the explicit URL synchronously without room or homeserver discovery and shares its direct session', async () => {
    state.published = PUBLISHED;
    const answers = fakeFetch();
    const { result, rerender } = renderHook(useMindroomDeploymentServer, { wrapper: wrapper() });
    const found = result.current.server!;
    expect(found.origin).toBe(DEPLOYMENT);
    expect(result.current.pending).toBe(false);
    rerender();
    expect(result.current.server).toBe(found);
    expect(mx.getRoom).not.toHaveBeenCalled();
    expect(answers.request).not.toHaveBeenCalled();
    await expect(found.request(PATH, { redirect: 'follow' })).resolves.toEqual({});
    expect(answers.request).toHaveBeenNthCalledWith(
      1,
      `${DEPLOYMENT}/api/client-sessions`,
      expect.objectContaining({ method: 'POST', redirect: 'error' })
    );
    expect(answers.last()?.init.redirect).toBe('error');
    await found.send(PATH);
    expect(answers.last()?.init.redirect).toBe('error');
    await serverAt(mx, DEPLOYMENT).request(PATH, { redirect: 'follow' });
    expect(answers.last()?.init.redirect).toBe('follow');
    expect(answers.signInOrigins()).toEqual([DEPLOYMENT]);
    expect(answers.bearers()).toEqual(Array(3).fill('Bearer session-1'));
  });

  it.each([
    ['https://matrix.example.org/', 'list'],
    [`${BASE_URL}//`, 'client'],
  ])(
    'matches homeserver URLs with trailing slashes on either side (%s, %s)',
    async (url, slashSide) => {
      const session = putSession({
        userId: '@ann:example.org',
        baseUrl: url,
        deviceId: 'DEVICE',
        accessToken: 'access',
      });
      expect(session.baseUrl).not.toBe(url);
      mx = account(session.userId, slashSide === 'client' ? url : session.baseUrl);
      const listed = slashSide === 'list' ? url : session.baseUrl;
      const answers = fakeFetch();
      const { result } = renderHook(useMindroomDeploymentServer, {
        wrapper: wrapper(() => configFor([listed])),
      });
      expect(result.current.server?.origin).toBe(DEPLOYMENT);
      expect(answers.request).not.toHaveBeenCalled();
      await expect(result.current.server?.token()).resolves.toBe('session-1');
    }
  );

  it.each(
    [
      undefined,
      [],
      'https://matrix.example.org:8448/matrix',
      {},
      [null, BASE_URL],
      ['example.org'],
      ['https://matrix.example.org/matrix'],
      ['http://matrix.example.org:8448/matrix'],
      ['https://matrix.example.org:8448/other'],
      [BASE_URL, `${BASE_URL}/?`],
      [BASE_URL, `${BASE_URL}#fragment`],
      [BASE_URL, 'https://user:pass@matrix.example.org:8448/matrix'],
    ].map((list) => [list])
  )('fails closed without a valid, exact allowlist (%j)', (list) => {
    const answers = fakeFetch();
    const { result } = renderHook(useMindroomDeploymentServer, {
      wrapper: wrapper(() => configFor(list)),
    });
    expect(result.current).toEqual({ server: undefined, pending: false });
    expect(answers.request).not.toHaveBeenCalled();
    expect(openId.requestToken).not.toHaveBeenCalled();
  });

  it.each([
    null,
    '',
    42,
    `${DEPLOYMENT}/path`,
    `${DEPLOYMENT}?x=1`,
    'https://name@deployment.example.org',
  ])('fails closed without a valid explicit deployment origin (%s)', (origin) => {
    const { result } = renderHook(useMindroomDeploymentServer, {
      wrapper: wrapper(() => configFor([BASE_URL], origin)),
    });
    expect(result.current).toEqual({ server: undefined, pending: false });
  });

  it('is unavailable outside a Matrix client and deployment config', () => {
    expect(renderHook(useMindroomDeploymentServer).result.current).toEqual({
      server: undefined,
      pending: false,
    });
  });

  it('keeps a handle after route unmount and rechecks committed config on every operation', async () => {
    const answers = fakeFetch();
    let retained: MindroomServer | undefined;
    const Page = () => {
      const { server } = useMindroomDeploymentServer();
      useEffect(() => {
        retained = server;
      }, [server]);
      return null;
    };
    const initial = configFor([BASE_URL]);
    const app = (config: ClientConfig, showPage = false) => (
      <MatrixClientProvider value={mx}>
        <ClientConfigProvider value={config}>{showPage && <Page />}</ClientConfigProvider>
      </MatrixClientProvider>
    );
    const view = render(app(initial, true));
    const server = retained!;
    view.rerender(app(initial));
    await expect(server.token()).resolves.toBe('session-1');

    view.rerender(app(configFor([null, BASE_URL])));
    await expect(server.request(PATH)).rejects.toMatchObject({ status: 0 });
    await expect(server.send(PATH)).rejects.toMatchObject({ status: 0 });
    await expect(server.openSocket(PATH)).rejects.toMatchObject({ status: 0 });
    await expect(server.token()).rejects.toMatchObject({ status: 0 });
    view.rerender(app(configFor([BASE_URL], 'https://new.example.org')));
    await expect(server.token()).rejects.toMatchObject({ status: 0 });
    expect(answers.routes()).toEqual([]);

    view.rerender(app(initial));
    await expect(server.token()).resolves.toBe('session-1');
    expect(answers.signInOrigins()).toEqual([DEPLOYMENT]);
    view.unmount();
    await expect(server.token()).rejects.toMatchObject({ status: 0 });
  });

  it('uses the committed config when a child layout effect requests on mount and origin change', async () => {
    const answers = fakeFetch();
    let config = configFor([BASE_URL]);
    const requests: Promise<unknown>[] = [];
    const Page = () => {
      const { server } = useMindroomDeploymentServer();
      useLayoutEffect(() => {
        if (server) requests.push(server.request(PATH).catch((error: unknown) => error));
      }, [server]);
      return null;
    };
    const Wrapper = wrapper(() => config);
    const view = render(
      <Wrapper>
        <Page />
      </Wrapper>
    );
    expect(requests).toHaveLength(1);
    expect(await requests[0]).toEqual({});
    config = configFor([BASE_URL], 'https://new.example.org');
    view.rerender(
      <Wrapper>
        <Page />
      </Wrapper>
    );
    expect(requests).toHaveLength(2);
    expect(await requests[1]).toEqual({});
    expect(answers.signInOrigins()).toEqual([DEPLOYMENT, 'https://new.example.org']);
  });

  it.each(['openid', 'exchange'])(
    'does not dispatch account operations revoked during %s',
    async (stage) => {
      const answers = fakeFetch();
      const openid = deferred<IOpenIDToken>();
      const exchange = deferred<Response>();
      if (stage === 'openid') openId.requestToken.mockReturnValueOnce(openid.promise);
      else answers.request.mockReturnValueOnce(exchange.promise);
      const opened = vi.fn();
      vi.stubGlobal(
        'WebSocket',
        class {
          constructor() {
            opened();
          }
          addEventListener() {}
          close() {}
        }
      );
      let config = configFor([BASE_URL]);
      const { result, rerender } = renderHook(useMindroomDeploymentServer, {
        wrapper: wrapper(() => config),
      });
      const server = result.current.server!;
      const operations = Promise.allSettled([
        server.request(PATH),
        server.send(PATH),
        server.token(),
        server.openSocket(PATH),
      ]);
      await vi.waitFor(() =>
        expect(stage === 'openid' ? openId.requestToken : answers.request).toHaveBeenCalledOnce()
      );
      config = configFor([]);
      rerender();
      openid.resolve(OPENID_TOKEN);
      exchange.resolve(json({ session_token: 'session', expires_at: Date.now() / 1000 + 3600 }));
      const outcomes = await operations;
      expect(answers.request).toHaveBeenCalledTimes(stage === 'openid' ? 0 : 1);
      expect(opened).not.toHaveBeenCalled();
      expect(outcomes).toEqual(
        Array.from({ length: 4 }, () => ({
          status: 'rejected',
          reason: expect.objectContaining({ status: 0 }),
        }))
      );
    }
  );

  it('does not retry an old origin after a 401 arrives following revocation', async () => {
    const answers = fakeFetch();
    const refusal = deferred<Response>();
    answers.route.mockReturnValueOnce(refusal.promise);
    let config = configFor([BASE_URL]);
    const { result, rerender } = renderHook(useMindroomDeploymentServer, {
      wrapper: wrapper(() => config),
    });
    const pending = Promise.allSettled([result.current.server!.send(PATH)]);
    await vi.waitFor(() => expect(answers.routes()).toEqual([`${DEPLOYMENT}${PATH}`]));
    config = configFor([BASE_URL], 'https://new.example.org');
    rerender();
    refusal.resolve(json({}, 401));
    const [outcome] = await pending;
    expect(answers.signIns()).toBe(1);
    expect(answers.routes()).toEqual([`${DEPLOYMENT}${PATH}`]);
    expect(outcome).toMatchObject({ status: 'rejected', reason: { status: 0 } });
  });

  it('keeps a shared sign-in for an ordinary caller, but not the revoked deployment request', async () => {
    const answers = fakeFetch();
    const openid = deferred<IOpenIDToken>();
    openId.requestToken.mockReturnValueOnce(openid.promise);
    let config = configFor([BASE_URL]);
    const { result, rerender } = renderHook(useMindroomDeploymentServer, {
      wrapper: wrapper(() => config),
    });
    const ordinary = '/api/plugins/example/ordinary';
    const pending = Promise.allSettled([
      result.current.server!.request(PATH),
      serverAt(mx, DEPLOYMENT).request(ordinary),
    ]);
    await vi.waitFor(() => expect(openId.requestToken).toHaveBeenCalledOnce());
    config = configFor([]);
    rerender();
    openid.resolve(OPENID_TOKEN);
    const outcomes = await pending;
    expect(answers.routes()).toEqual([`${DEPLOYMENT}${ordinary}`]);
    expect(outcomes).toMatchObject([
      { status: 'rejected', reason: { status: 0 } },
      { status: 'fulfilled', value: {} },
    ]);
    expect(answers.signIns()).toBe(1);
  });

  it('never uses the old account or device session after switching', async () => {
    const answers = fakeFetch();
    const { result, rerender } = renderHook(useMindroomDeploymentServer, { wrapper: wrapper() });
    const old = result.current.server!;
    await expect(old.token()).resolves.toBe('session-1');
    const outgoing = mx;
    mx = account('@ben:example.org');
    await expect(old.token()).rejects.toMatchObject({ status: 0 });
    rerender();
    await expect(result.current.server?.token()).resolves.toBe('session-2');
    expect(openId.requestToken.mock.lastCall?.[0]).toBe(mx);
    putSession({
      userId: '@ben:example.org',
      baseUrl: BASE_URL,
      deviceId: 'OTHER',
      accessToken: 'other',
    });
    await expect(result.current.server?.token()).rejects.toMatchObject({ status: 0 });
    disposeMindroomTransports(outgoing);
    expect(answers.signIns()).toBe(2);
  });

  it('deactivates even the still-active client before its outstanding requests finish draining', async () => {
    const answers = fakeFetch();
    const { result, rerender } = renderHook(useMindroomDeploymentServer, { wrapper: wrapper() });
    const retained = result.current.server!;
    const transport = directMindroomTransport(mx, DEPLOYMENT)!;
    const waiting = deferred<Response>();
    answers.route.mockReturnValueOnce(waiting.promise);
    transport.beforeRevoke(() => transport.request('/api/calls/leave', { method: 'POST' }));
    const draining = flushMindroomBeforeRevoke(mx);
    try {
      expect(isClientClosed(mx)).toBe(false);
      await expect(retained.token()).rejects.toMatchObject({ status: 0 });
      rerender();
      expect(result.current.server).toBeUndefined();
      await vi.waitFor(() => expect(answers.routes()).toEqual([`${DEPLOYMENT}/api/calls/leave`]));
    } finally {
      waiting.resolve(json({}));
      await draining;
      markClientClosed(mx);
    }
  });
});

describe('useMindroomServer', () => {
  it("is the room's published server while the homeserver binds tokens, else the deployment's", () => {
    expect(published().origin).toBe(PUBLISHED);
    state.bindsTokens = false;
    expect(server(DEPLOYMENT)?.origin).toBe(DEPLOYMENT);
    state.published = undefined;
    expect(server(DEPLOYMENT)?.origin).toBe(DEPLOYMENT);
  });

  it('is none without either, or in a room without a MindRoom agent', () => {
    expect(server()).toBeUndefined();
    state.published = PUBLISHED;
    state.members = [{ userId: '@bob:example.org', membership: 'join' }];
    expect(server(DEPLOYMENT)).toBeUndefined();
  });

  // A plugin that signs in at once spends a session at the configured server.
  it('is the configured server until the homeserver answers on binding tokens, then the published one', async () => {
    const answers = fakeFetch();
    const answer = bindingAnswer();
    state.published = PUBLISHED;
    const seen: (string | undefined)[] = [];
    renderHook(
      () => {
        const found = useMindroomServer(ROOM_ID);
        seen.push(found?.origin);
        useEffect(() => {
          found?.request('/api/plugins/notes/hello').catch(() => undefined);
        }, [found]);
      },
      { wrapper: signedIn(DEPLOYMENT) }
    );

    await answer(true);

    expect(seen[0]).toBe(DEPLOYMENT);
    expect(seen.at(-1)).toBe(PUBLISHED);
    await vi.waitFor(() => expect(answers.signInOrigins()).toEqual([DEPLOYMENT, PUBLISHED]));
  });

  it('shares one sign-in between every plugin and call transcripts', async () => {
    const answers = fakeFetch();

    await Promise.all([
      published().request('/api/plugins/notes/rooms/x/hello'),
      published().request('/api/plugins/tasks/rooms/x/list'),
      new TranscriptionClient(clientSessions(mx, PUBLISHED)).live(ROOM_ID),
    ]);

    expect(answers.signIns()).toBe(1);
    expect(answers.routes()).toHaveLength(3);
  });
});

describe('useMindroomServerStatus', () => {
  it('shares hybrid failover between stable server and HTTP adapters, without moving token routes', async () => {
    const matrix = joinedAgentRoom();
    const answers = fakeFetch();
    const { result, rerender } = renderHook(() => useMindroomServerStatus(ROOM_ID), {
      wrapper: signedIn(DEPLOYMENT),
    });
    const { server: found, http, pending } = result.current;
    expect(pending).toBe(false);
    if (!found || !http) throw new Error('expected both hybrid adapters');
    expect(found.origin).toBe(DEPLOYMENT);
    expect(server(DEPLOYMENT)).toBe(found);
    rerender();
    expect(result.current.server).toBe(found);
    expect(result.current.http).toBe(http);

    const path = '/api/plugins/demo/items';
    answers.route.mockImplementationOnce(() => {
      throw new TypeError('direct connection lost');
    });
    await expect(found.request(`${path}?a=1`)).resolves.toEqual({ name: 'code' });
    await expect(http.send('/api/github/request', { method: 'POST' })).resolves.toMatchObject({
      status: 200,
    });
    await expect(found.send('/api/github/token', { method: 'PUT' })).resolves.toMatchObject({
      status: 200,
    });
    expect(answers.routes()).toEqual([
      `${DEPLOYMENT}${path}?a=1`,
      `${DEPLOYMENT}/api/github/token`,
    ]);
    expect(matrix.requests).toMatchObject([
      { method: 'GET', path, query: 'a=1' },
      { method: 'POST', path: '/api/github/request' },
    ]);
  });

  it.each(['headers', 'body'] as const)(
    'falls back to Matrix when an ordinary SDK GET stalls on Direct %s',
    async (phase) => {
      vi.useFakeTimers();
      const matrix = joinedAgentRoom();
      const answers = fakeFetch();
      const found = server(DEPLOYMENT);
      if (!found) throw new Error('expected a hybrid server');
      const path = '/api/plugins/example/hello';
      const stalled = new Response(new ReadableStream());
      const headerDelay = 500;
      answers.route.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            if (phase === 'body') setTimeout(() => resolve(stalled), headerDelay);
          })
      );

      const pending = found.request(path);
      await vi.advanceTimersByTimeAsync(headerDelay);
      const directSignal = answers.last()?.init.signal;
      expect(stalled.bodyUsed).toBe(phase === 'body');
      await vi.advanceTimersByTimeAsync(DEFAULT_TIMEOUT_MS - headerDelay - 1);
      expect(directSignal?.aborted).toBe(false);
      expect(matrix.requests).toHaveLength(0);

      await vi.advanceTimersByTimeAsync(1);
      expect(directSignal?.aborted).toBe(true);
      await expect(pending).resolves.toEqual({ name: 'code' });
      expect(matrix.requests).toMatchObject([{ method: 'GET', path }]);

      answers.route.mockReturnValueOnce(json({ direct: true }));
      await expect(found.request(path)).resolves.toEqual({ direct: true });
      expect(answers.health).toHaveBeenCalledTimes(phase === 'headers' ? 2 : 1);
      expect(matrix.requests).toHaveLength(1);
    }
  );

  it.each([
    ['request', '', undefined],
    ['send', '', undefined],
    ['request', '', '{'],
    ['send', '', new Uint8Array([1])],
    ['request', '', JSON.stringify({ path: '/repos/owner/repo' })],
    ['request', '', JSON.stringify({ method: 'get', path: '/repos/owner/repo' })],
    ['send', '', JSON.stringify({ method: 'PATCH', path: '/repos/owner/repo' })],
    ['request', '', JSON.stringify({ method: 'GET', path: '/graphql' })],
    ['request', '', JSON.stringify({ method: 'GET', path: 'repos/owner/repo' })],
    ['request', '', JSON.stringify({ method: 'GET', path: '/repos/owner/repo', body: {} })],
    ['request', '?room=x', JSON.stringify({ method: 'GET', path: '/repos/owner/repo' })],
    ...[
      graphQlRequest({ query: 'mutation Write { createIssue { clientMutationId } }' }),
      graphQlRequest({ query: 'subscription Listen { viewer { login } }' }),
      graphQlRequest({
        query: 'query One { viewer { login } } query Two { viewer { id } }',
        operationName: 'One',
      }),
      graphQlRequest({ query: 'query Read { viewer { login } }', operationName: 'Other' }),
      graphQlRequest({ query: 'query Read { viewer { login } }', operationName: 123 }),
      graphQlRequest({ query: 'query 123 { viewer { login } }' }),
      graphQlRequest({ query: 'query Read { viewer {' }),
      graphQlRequest({ query: ' ' }),
      graphQlRequest({ query: 'fragment F on User { login }' }),
      graphQlRequest({ query: 'type Query { id: Int } query Read { id }' }),
      graphQlRequest({ query: '{ viewer { login } }' }, '/graphql?x=1'),
      graphQlRequest({ query: '{ viewer { login } }' }, '/graphql', 'post'),
      graphQlRequest(['{ viewer { login } }']),
    ].map((body) => ['request', '', body] as const),
  ] as const)(
    'does not replay an unclassified SDK %s mutation (%j, %j), even with extra flags',
    async (method, suffix, body) => {
      const matrix = joinedAgentRoom();
      const answers = fakeFetch();
      const found = server(DEPLOYMENT);
      if (!found) throw new Error('expected a hybrid server');
      await found.token();

      answers.route.mockImplementationOnce(() => {
        throw new TypeError('direct connection lost');
      });
      const path = `/api/github/request${suffix}`;
      const init = {
        method: 'POST',
        body,
        idempotent: true,
        githubProxyReadPath: '/repos/owner/repo/pulls',
      };
      await expect(found[method](path, init)).rejects.toMatchObject({
        status: 0,
        outcomeUnknown: true,
      });
      expect(answers.signIns()).toBe(1);
      expect(answers.routes()).toEqual([`${DEPLOYMENT}${path}`]);
      expect(answers.last()?.init.method).toBe('POST');
      expect(matrix.hellos).toHaveLength(0);
      expect(matrix.requests).toHaveLength(0);
    }
  );

  it.each([
    ['request', JSON.stringify({ method: 'GET', path: '/repos/owner/repo/pulls', body: null })],
    ['send', JSON.stringify({ method: 'GET', path: '/repos/owner/repo/pulls', body: null })],
    [
      'request',
      graphQlRequest({
        query:
          'fragment F on User { login } query Read($withId: Boolean!) { viewer { ...F id @include(if: $withId) } }',
        variables: { withId: true },
        operationName: 'Read',
      }),
    ],
    ['send', graphQlRequest({ query: '{ viewer { login } }' })],
  ] as const)(
    'replays a read-only GitHub proxy SDK %s on direct failure and Matrix epoch mismatch (%j)',
    async (method, body) => {
      const matrix = joinedAgentRoom();
      const answers = fakeFetch();
      const found = server(DEPLOYMENT);
      if (!found) throw new Error('expected a hybrid server');
      answers.route.mockImplementationOnce(() => {
        throw new TypeError('direct connection lost');
      });
      matrix.onHttp.mockImplementationOnce((request) => {
        matrix.restart();
        matrix.reply(request, {
          v: 1,
          error: { code: 'epoch_mismatch', message: 'Server restarted.', retryable: true },
        });
      });
      const path = '/api/github/request';
      const init = { method: 'post', body };
      const response = await found[method](path, init);
      expect(response instanceof Response ? await response.json() : response).toEqual({
        name: 'code',
      });
      expect(answers.routes()).toEqual([`${DEPLOYMENT}${path}`]);
      expect(answers.last()?.init).toMatchObject(init);
      expect(answers.last()?.init).not.toHaveProperty('githubProxyReadPath');
      expect(matrix.hellos).toHaveLength(2);
      expect(matrix.put).toHaveBeenCalledTimes(2);
      expect(matrix.requests).toMatchObject([
        { method: 'POST', path },
        { method: 'POST', path },
      ]);
    }
  );

  it('keeps SDK GitHub reads on Matrix across resources until the direct origin recovers', async () => {
    vi.useFakeTimers();
    const answers = fakeFetch();
    const direct = clientSessions(mx, DEPLOYMENT);
    const path = '/api/github/request';
    const read = (id: number) => ({
      method: 'POST',
      body: JSON.stringify({ method: 'GET', path: `/repos/owner/repo/pulls/${id}` }),
    });
    const publicPr = { status: 200, body: { id: 1 } };
    const privatePr = { status: 200, body: { id: 2 } };
    const send = vi.fn(async (_path: string, init?: RequestInit) =>
      json(init?.body === read(1).body ? publicPr : { status: 404 })
    );
    const transport = new MindroomTransport(DEPLOYMENT, DEPLOYMENT, direct, {
      hasPeer: true,
      send,
    });
    try {
      const http = httpForTransport(transport);
      const statusPath = '/api/github/status';
      await http.request(statusPath);
      await vi.advanceTimersByTimeAsync(2_001);
      const stalled = new Promise<Response>(() => undefined);
      answers.route.mockReturnValueOnce(stalled);
      answers.health.mockReturnValueOnce(stalled);
      const pending = http.request(path, read(1));
      await vi.advanceTimersByTimeAsync(3_499);
      expect(send).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      await expect(pending).resolves.toEqual(publicPr);
      expect(await (await http.send(path, read(1))).json()).toEqual(publicPr);
      await expect(http.request(path, read(2))).resolves.toEqual({ status: 404 });
      expect(answers.routes()).toEqual([`${DEPLOYMENT}${statusPath}`, `${DEPLOYMENT}${path}`]);
      expect(answers.health).toHaveBeenCalledTimes(2);

      await vi.advanceTimersByTimeAsync(30_000);
      await expect(http.request(path, read(2))).resolves.toEqual({ status: 404 });
      expect(answers.health).toHaveBeenCalledTimes(3);
      await vi.advanceTimersByTimeAsync(0);
      answers.route.mockReturnValueOnce(json(privatePr));
      await expect(http.request(path, read(2))).resolves.toEqual(privatePr);
      expect(send).toHaveBeenCalledTimes(4);
    } finally {
      transport.dispose();
    }
  });

  it('exposes stable HTTP without a server in a joined Matrix-only room after pending settles', async () => {
    const matrix = joinedAgentRoom();
    const answer = bindingAnswer();
    const { result, rerender } = renderHook(() => useMindroomServerStatus(ROOM_ID), {
      wrapper: signedIn(),
    });
    expect(result.current).toEqual({ server: undefined, http: undefined, pending: true });
    await answer(false);

    const { http, server: found, pending } = result.current;
    expect(found).toBeUndefined();
    expect(pending).toBe(false);
    expect(http?.key).toBe('matrix-peer:!room%3Aexample.org');
    rerender();
    expect(result.current.http).toBe(http);
    await expect(http?.request('/api/plugins/demo/items')).resolves.toEqual({ name: 'code' });
    await expect(http?.send('/api/github/status')).resolves.toMatchObject({ status: 200 });
    expect(matrix.requests).toMatchObject([
      { method: 'GET', path: '/api/plugins/demo/items' },
      { method: 'GET', path: '/api/github/status' },
    ]);
  });

  /**
   * Each status the hook gives, from a plugin that requests as soon as it has a server, and a
   * switch of that plugin to another room.
   */
  const statuses = (deploymentUrl?: string) => {
    const seen: { origin?: string; pending: boolean }[] = [];
    const { rerender, result } = renderHook(
      ({ roomId }) => {
        const status = useMindroomServerStatus(roomId);
        const { server: found, pending } = status;
        seen.push({ origin: found?.origin, pending });
        useEffect(() => {
          found?.request('/api/plugins/notes/hello').catch(() => undefined);
        }, [found]);
        return status;
      },
      { wrapper: signedIn(deploymentUrl), initialProps: { roomId: ROOM_ID } }
    );
    return { seen, result, showRoom: (roomId: string) => rerender({ roomId }) };
  };

  const rooms = new Map<string, Pick<Room, 'membersLoaded' | 'loadMembersIfNeeded'>>();
  beforeEach(() => rooms.clear());

  /** Makes `roomId` a room whose member list, lazy-loaded, is still out until the test settles it. */
  const loadingMembers = (roomId = ROOM_ID) => {
    let settle: (loaded: boolean) => void = () => undefined;
    const load = new Promise<boolean>((resolve, reject) => {
      settle = (loaded) => (loaded ? resolve(true) : reject(new Error('offline')));
    });
    let loaded = false;
    rooms.set(roomId, { membersLoaded: () => loaded, loadMembersIfNeeded: () => load });
    mx.getRoom = (id: string) => (rooms.get(id) ?? null) as ReturnType<MatrixClient['getRoom']>;
    return (ok: boolean) =>
      act(async () => {
        loaded = ok;
        settle(ok);
        await load.catch(() => undefined);
      });
  };

  it.each([
    ['loaded', true, PUBLISHED],
    ['failed to load, as the members the client has', false, undefined],
  ])(
    "is pending, with no server, until the room's member list has %s",
    async (_name, loads, origin) => {
      fakeFetch();
      state.published = PUBLISHED;
      // Before the list, the client knows no agent in the room.
      state.members = [];
      const settle = loadingMembers();
      const { seen } = statuses(DEPLOYMENT);
      expect(seen.at(-1)).toEqual({ origin: undefined, pending: true });

      if (loads) state.members = [AGENT];
      await settle(loads);

      expect(seen.at(-1)).toEqual({ origin, pending: false });
      expect(seen.filter(({ origin: shown }) => shown)).toHaveLength(origin ? 1 : 0);
    }
  );

  it('is pending again, with no server, on a switch to a room whose member list is still out', async () => {
    fakeFetch();
    state.published = PUBLISHED;
    const settleFirst = loadingMembers(ROOM_ID);
    const settleOther = loadingMembers('!other:example.org');
    const { seen, showRoom } = statuses(DEPLOYMENT);
    await settleFirst(true);
    expect(seen.at(-1)).toEqual({ origin: PUBLISHED, pending: false });

    showRoom('!other:example.org');
    expect(seen.at(-1)).toEqual({ origin: undefined, pending: true });
    await settleOther(true);
    expect(seen.at(-1)).toEqual({ origin: PUBLISHED, pending: false });
  });

  it('is pending, with no server, until the homeserver answers on binding tokens, then signs in at the published server only', async () => {
    const answers = fakeFetch();
    const answer = bindingAnswer();
    state.published = PUBLISHED;
    const { seen } = statuses(DEPLOYMENT);
    expect(seen).toEqual([{ origin: undefined, pending: true }]);

    await answer(true);

    expect(seen.at(-1)).toEqual({ origin: PUBLISHED, pending: false });
    expect(seen.filter(({ origin }) => origin)).toHaveLength(1);
    await vi.waitFor(() => expect(answers.routes()).toHaveLength(1));
    expect(answers.signInOrigins()).toEqual([PUBLISHED]);
  });

  it("counts a binding check that could not reach the homeserver as an answer: the deployment's server", async () => {
    fakeFetch();
    const answer = bindingAnswer();
    state.published = PUBLISHED;
    const { seen } = statuses(DEPLOYMENT);

    await answer(undefined);

    expect(seen.at(-1)).toEqual({ origin: DEPLOYMENT, pending: false });
  });

  it.each([
    ['without either server', [AGENT], undefined, undefined],
    [
      'without an agent',
      [{ userId: '@bob:example.org', membership: 'join' }],
      PUBLISHED,
      DEPLOYMENT,
    ],
  ])(
    'has neither server nor HTTP, and is not pending, once both are in, %s',
    async (_name, members, publishedUrl, deploymentUrl) => {
      const answer = bindingAnswer();
      state.members = members;
      state.published = publishedUrl;
      const { seen, result } = statuses(deploymentUrl);
      expect(seen.at(-1)).toEqual({ origin: undefined, pending: true });

      await answer(true);

      expect(result.current).toEqual({ server: undefined, http: undefined, pending: false });
    }
  );
});

describe('MindroomServer.request', () => {
  it("resolves with the answer's JSON, or undefined for an empty answer", async () => {
    const answers = fakeFetch();
    answers.route
      .mockImplementationOnce(() => json({ hello: '@ann:example.org' }))
      .mockImplementationOnce(() => new Response(null, { status: 204 }));
    const { request } = published();

    await expect(request('/api/plugins/notes/rooms/x/hello')).resolves.toEqual({
      hello: '@ann:example.org',
    });
    await expect(request('/api/plugins/notes/rooms/x/hello', { method: 'DELETE' })).resolves.toBe(
      undefined
    );
    expect(answers.routes()).toEqual([
      `${PUBLISHED}/api/plugins/notes/rooms/x/hello`,
      `${PUBLISHED}/api/plugins/notes/rooms/x/hello`,
    ]);
  });

  it('rejects with the status and body after the sign-in it tried again was refused too', async () => {
    const answers = fakeFetch();
    answers.route.mockImplementation(() =>
      json({ detail: 'Missing, invalid or expired client session.' }, 401)
    );

    const error = await published()
      .request('/api/plugins/notes/rooms/x/hello')
      .catch((reason: unknown) => reason);

    expect(error).toBeInstanceOf(MindroomServerError);
    expect(error).toMatchObject({
      status: 401,
      body: { detail: 'Missing, invalid or expired client session.' },
    });
    expect(answers.signIns()).toBe(2);
  });

  it('rejects with status 0 without an answer or for one that is not JSON', async () => {
    const answers = fakeFetch();
    answers.route
      .mockImplementationOnce(() => {
        throw new TypeError('Failed to fetch');
      })
      .mockImplementationOnce(() => new Response('<html>', { status: 200 }));
    const { request } = published();

    await expect(request('/api/plugins/notes/a')).rejects.toMatchObject({ status: 0 });
    await expect(request('/api/plugins/notes/b')).rejects.toMatchObject({ status: 0 });
  });

  it('sends nothing to a path that leads to another origin', async () => {
    const answers = fakeFetch();

    await expect(published().request('https://evil.example.org/steal')).rejects.toThrow(TypeError);

    expect(answers.request).not.toHaveBeenCalled();
  });
});

describe('MindroomServer.send', () => {
  it('resolves with the answer whatever its type or status, sent with the session and no cookies', async () => {
    const answers = fakeFetch();
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
    answers.route
      .mockImplementationOnce(
        () => new Response(png, { status: 200, headers: { 'Content-Type': 'image/png' } })
      )
      .mockImplementationOnce(() => new Response('<html>', { status: 404 }));
    const { send } = published();

    const image = await send('/api/plugins/notes/rooms/x/mark.png');
    expect(image.headers.get('Content-Type')).toBe('image/png');
    expect(new Uint8Array(await image.arrayBuffer())).toEqual(png);
    expect(answers.last()?.init).toMatchObject({ credentials: 'omit', cache: 'no-store' });
    expect((await send('/api/plugins/notes/rooms/x/gone', { method: 'DELETE' })).status).toBe(404);
    expect(answers.last()?.init.method).toBe('DELETE');
    expect(answers.bearers()).toEqual(['Bearer session-1', 'Bearer session-1']);
  });

  it('resolves relative plugin paths against the direct origin', async () => {
    const answers = fakeFetch();
    const server = published();
    await expect(server.send('api/plugins/example/hello')).resolves.toMatchObject({ status: 200 });
    expect(answers.routes()).toEqual([`${server.origin}/api/plugins/example/hello`]);
  });

  it('signs in again after a 401 and resolves with the answer it sends once more', async () => {
    const answers = fakeFetch();
    answers.route
      .mockImplementationOnce(() => json({ detail: 'expired' }, 401))
      .mockImplementationOnce(() => new Response('note', { status: 200 }));

    const response = await published().send('/api/plugins/notes/rooms/x/note.txt');

    expect(response.status).toBe(200);
    await expect(response.text()).resolves.toBe('note');
    expect(answers.signIns()).toBe(2);
    expect(answers.bearers()).toEqual(['Bearer session-1', 'Bearer session-2']);
  });

  it('rejects with status 0 without an answer, and sends nothing to another origin', async () => {
    const answers = fakeFetch();
    answers.route.mockImplementationOnce(() => {
      throw new TypeError('Failed to fetch');
    });
    const { send } = published();

    await expect(send('/api/plugins/notes/a')).rejects.toMatchObject({ status: 0 });
    answers.request.mockClear();
    await expect(send('https://evil.example.org/steal')).rejects.toThrow(TypeError);
    expect(answers.request).not.toHaveBeenCalled();
  });
});

describe('MindroomServer.token', () => {
  it('is the bearer request sends, new once the server refused it or it ran out', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const answers = fakeFetch();
    const { request, token } = published();

    await expect(token()).resolves.toBe('session-1');
    await request('/api/plugins/notes/a');
    expect(answers.signIns()).toBe(1);

    // A 401 for it signs in again; a later refusal of the same token leaves the new one.
    await expect(token({ refused: 'session-1' })).resolves.toBe('session-2');
    await expect(token({ refused: 'session-1' })).resolves.toBe('session-2');
    await request('/api/plugins/notes/b');

    // An hour later the session ran out.
    vi.setSystemTime(Date.now() + 3600_000);
    await expect(token()).resolves.toBe('session-3');
    expect(answers.signIns()).toBe(3);
    expect(answers.bearers()).toEqual(['Bearer session-1', 'Bearer session-2']);
  });

  it('rejects once its signal aborts while it signs in', async () => {
    const answers = fakeFetch();
    answers.request.mockImplementationOnce(() => new Promise<Response>(() => undefined));
    const stop = new AbortController();

    const asked = published().token({ signal: stop.signal });
    stop.abort();

    await expect(asked).rejects.toMatchObject({ status: 0 });
  });
});

describe('useRoomComputers', () => {
  const HELPER = { userId: '@mindroom_helper:example.org', membership: 'join', name: 'Helper' };
  const CODER = { userId: '@mindroom_coder:example.org', membership: 'join', name: 'Coder' };
  const SESSION = { session_id: 's1', state: 'ready', mode: 'view', expires_at: 2 };
  const CODER_SERVER = 'https://coder.example.org';
  /** The helper's MindRoom and the coder's at `coderServer`, each with a computer. */
  const bothComputers = (coderServer = CODER_SERVER): AgentServer[] => [
    { agentUserId: HELPER.userId, apiUrl: PUBLISHED, computer: true, ts: 2 },
    { agentUserId: CODER.userId, apiUrl: coderServer, computer: true, ts: 1 },
  ];

  /** What `useRoomComputers(ROOM_ID)` gives, with `deploymentUrl` in config.json. */
  const computers = (deploymentUrl?: string) =>
    renderHook(() => useRoomComputers(ROOM_ID), { wrapper: signedIn(deploymentUrl) }).result
      .current;

  /** The computer of the agent `userId` among `found`. */
  const computerOf = (found: RoomComputer[], userId: string) => {
    const computer = found.find((entry) => entry.userId === userId);
    if (!computer) throw new Error(`no computer of ${userId}`);
    return computer;
  };

  beforeEach(() => {
    state.members = [AGENT, HELPER, CODER, { userId: '@ann:example.org', membership: 'join' }];
    // The helper's MindRoom has a computer and the coder's has none; the router publishes nothing.
    state.servers = [
      { agentUserId: HELPER.userId, apiUrl: PUBLISHED, computer: true, ts: 2 },
      { agentUserId: CODER.userId, apiUrl: CODER_SERVER, computer: false, ts: 1 },
    ];
  });

  it('lists every agent a configured server serves but one whose MindRoom has no computer', () => {
    const found = computers(DEPLOYMENT);
    expect(found.map(({ userId, name }) => ({ userId, name }))).toEqual([
      { userId: AGENT.userId, name: AGENT.userId },
      { userId: HELPER.userId, name: 'Helper' },
    ]);
    expect(Object.keys(computerOf(found, HELPER.userId)).sort()).toEqual([
      'name',
      'openSession',
      'server',
      'userId',
    ]);
  });

  it('lists, without one, only the agents that published a computer, while the homeserver binds tokens', () => {
    expect(computers().map(({ userId }) => userId)).toEqual([HELPER.userId]);
    state.bindsTokens = false;
    expect(computers()).toEqual([]);
  });

  it("opens a session with a bound token for an agent's own server, an unbound one for the configured server", async () => {
    const answers = fakeFetch();
    answers.route.mockImplementation(() => json({ ...SESSION, session_token: 'viewer' }));
    // Each agent's computer on its own server: the coder's is not the one the room found first.
    state.servers = bothComputers();

    const session = await computerOf(computers(), CODER.userId).openSession();
    expect(session.status).toEqual(SESSION);
    const stop = new AbortController();
    await computerOf(computers(DEPLOYMENT), CODER.userId).openSession(stop.signal);
    expect(answers.last()?.init.signal).toBe(stop.signal);

    expect(openId.requestToken.mock.calls).toEqual([
      [mx, CODER_SERVER, { requireBinding: true }],
      [mx, DEPLOYMENT, { requireBinding: false }],
    ]);
    expect(answers.routes()).toEqual([
      `${CODER_SERVER}/api/computers/sessions`,
      `${DEPLOYMENT}/api/computers/sessions`,
    ]);
    const created = JSON.parse(String(answers.last()?.init.body));
    expect(created).toEqual({
      openid_token: OPENID_TOKEN,
      room_id: ROOM_ID,
      agent_user_id: CODER.userId,
    });
  });

  it('gives each agent the server it published, where requests and sockets go with a session bound to it', async () => {
    const answers = fakeFetch();
    const sockets: { url: string; protocols: unknown }[] = [];
    vi.stubGlobal(
      'WebSocket',
      class extends EventTarget {
        constructor(url: string | URL, protocols?: string | string[]) {
          super();
          sockets.push({ url: String(url), protocols });
        }
      }
    );
    state.servers = bothComputers();
    const found = computers();
    const helper = computerOf(found, HELPER.userId).server;
    const coder = computerOf(found, CODER.userId).server;

    expect([helper.origin, coder.origin]).toEqual([PUBLISHED, CODER_SERVER]);
    await coder.request('/api/plugins');
    await helper.openSocket('/api/plugins/notes/live');

    expect(openId.requestToken.mock.calls).toEqual([
      [mx, CODER_SERVER, { requireBinding: true }],
      [mx, PUBLISHED, { requireBinding: true }],
    ]);
    expect(answers.signInOrigins()).toEqual([CODER_SERVER, PUBLISHED]);
    expect(answers.routes()).toEqual([`${CODER_SERVER}/api/plugins`]);
    expect(sockets).toEqual([
      {
        url: 'wss://published.example.org/api/plugins/notes/live',
        protocols: ['mindroom-session', 'mindroom-session.session-2'],
      },
    ]);
  });

  it('gives every agent the configured server, with an unbound session, when config.json names one', async () => {
    const answers = fakeFetch();
    state.servers = bothComputers();
    const found = computers(DEPLOYMENT);

    expect(found.map(({ server }) => server.origin)).toEqual([DEPLOYMENT, DEPLOYMENT, DEPLOYMENT]);
    await Promise.all(found.map(({ server }) => server.request('/api/plugins')));

    expect(openId.requestToken.mock.calls).toEqual([[mx, DEPLOYMENT, { requireBinding: false }]]);
    expect(answers.signIns()).toBe(1);
    expect(answers.routes()).toHaveLength(3);
  });

  it("shares one unbound session between the room's server and its agents' computers when config.json names the server they publish", async () => {
    const answers = fakeFetch();
    state.servers = bothComputers(PUBLISHED);
    const helper = computerOf(computers(PUBLISHED), HELPER.userId).server;
    const room = server(PUBLISHED);

    expect(room?.origin).toBe(PUBLISHED);
    await Promise.all([helper.request('/api/plugins'), room?.request('/api/plugins')]);

    expect(answers.signIns()).toBe(1);
    expect(openId.requestToken.mock.calls).toEqual([[mx, PUBLISHED, { requireBinding: false }]]);
  });

  it("shares the account's one session with each server: between agents, renders and the room's server", async () => {
    const answers = fakeFetch();
    state.servers = bothComputers(PUBLISHED);
    const before = computerOf(computers(), HELPER.userId).server;

    await Promise.all([
      before.request('/api/plugins/notes/rooms/x/hello'),
      computerOf(computers(), HELPER.userId).server.request('/api/plugins/notes/rooms/x/hello'),
      computerOf(computers(), CODER.userId).server.request('/api/plugins/notes/rooms/x/hello'),
      published().request('/api/plugins/notes/rooms/x/hello'),
      new TranscriptionClient(clientSessions(mx, PUBLISHED)).live(ROOM_ID),
    ]);

    expect(answers.signIns()).toBe(1);
    expect(answers.routes()).toHaveLength(5);
  });

  describe('across renders', () => {
    let deployment: string | undefined;
    let roomId: string;
    /** `useRoomComputers(roomId)` rendered with `deployment` in config.json, both read at each render. */
    const rendered = () =>
      renderHook(() => useRoomComputers(roomId), {
        wrapper: ({ children }) => signedIn(deployment)({ children }),
      });

    beforeEach(() => {
      deployment = undefined;
      roomId = ROOM_ID;
      state.servers = bothComputers();
    });

    it("keeps each agent's computer, server and openSession while no agent's server changes", () => {
      const { result, rerender } = rendered();
      const before = result.current;
      expect(before).toHaveLength(2);

      // Another member renames themselves, then a third one joins.
      state.members = state.members.map((member) =>
        member.userId === '@ann:example.org' ? { ...member, name: 'Ann' } : member
      );
      rerender();
      state.members = [...state.members, { userId: '@bob:example.org', membership: 'join' }];
      rerender();

      expect(result.current).not.toBe(before);
      expect(result.current).toHaveLength(2);
      result.current.forEach((computer, index) => expect(computer).toBe(before[index]));
    });

    it("keeps an agent's server and openSession when only its name changes", () => {
      const { result, rerender } = rendered();
      const before = computerOf(result.current, CODER.userId);

      state.members = state.members.map((member) =>
        member.userId === CODER.userId ? { ...member, name: 'Coder 2' } : member
      );
      rerender();

      const after = computerOf(result.current, CODER.userId);
      expect(after.name).toBe('Coder 2');
      expect(after.server).toBe(before.server);
      expect(after.openSession).toBe(before.openSession);
    });

    it('gives an agent that publishes another server a new server and openSession, the others theirs', async () => {
      fakeFetch().route.mockImplementation(() => json(SESSION));
      const { result, rerender } = rendered();
      const helper = computerOf(result.current, HELPER.userId);
      const coder = computerOf(result.current, CODER.userId);

      state.servers = bothComputers('https://moved.example.org');
      rerender();

      expect(computerOf(result.current, HELPER.userId)).toBe(helper);
      const moved = computerOf(result.current, CODER.userId);
      expect(moved.server).not.toBe(coder.server);
      expect(moved.server.origin).toBe('https://moved.example.org');
      expect(moved.openSession).not.toBe(coder.openSession);
      await moved.openSession();
      expect(openId.requestToken.mock.calls).toEqual([
        [mx, 'https://moved.example.org', { requireBinding: true }],
      ]);
    });

    it("gives an agent whose binding changes at the same server a new openSession, with that server's session", async () => {
      fakeFetch().route.mockImplementation(() => json(SESSION));
      const { result, rerender } = rendered();
      const before = computerOf(result.current, HELPER.userId);

      // config.json now names the server the helper published, which signs in unbound.
      deployment = PUBLISHED;
      rerender();

      const after = computerOf(result.current, HELPER.userId);
      expect(after.server).toBe(before.server);
      expect(after.openSession).not.toBe(before.openSession);
      await after.openSession();
      expect(openId.requestToken.mock.calls).toEqual([[mx, PUBLISHED, { requireBinding: false }]]);
    });

    it("gives an agent's computer in another room an openSession for that room, on the same server", async () => {
      const answers = fakeFetch();
      answers.route.mockImplementation(() => json(SESSION));
      const { result, rerender } = rendered();
      const before = computerOf(result.current, HELPER.userId);

      roomId = '!other:example.org';
      rerender();

      const after = computerOf(result.current, HELPER.userId);
      expect(after.server).toBe(before.server);
      expect(after.openSession).not.toBe(before.openSession);
      await after.openSession();
      expect(JSON.parse(String(answers.last()?.init.body))).toMatchObject({
        room_id: '!other:example.org',
      });
    });

    it('keeps the computers of the list it showed when a render that moved a server never showed', async () => {
      let suspended: Promise<void> | undefined;
      let resume = () => undefined as void;
      const { result, rerender } = renderHook(
        () => {
          const found = useRoomComputers(ROOM_ID);
          if (suspended) throw suspended;
          return found;
        },
        {
          wrapper: ({ children }) =>
            signedIn(deployment)({ children: <Suspense fallback={null}>{children}</Suspense> }),
        }
      );
      const before = result.current;
      expect(before).toHaveLength(2);
      const shown = state.servers;

      // A render in which the coder moved to another server suspends, so it never shows.
      suspended = new Promise((resolve) => {
        resume = resolve;
      });
      state.servers = bothComputers('https://moved.example.org');
      rerender();
      // The coder is back on its server and a member joins before the render is tried again.
      state.servers = shown;
      state.members = [...state.members, { userId: '@bob:example.org', membership: 'join' }];
      suspended = undefined;
      await act(async () => resume());

      expect(result.current).not.toBe(before);
      expect(result.current).toHaveLength(2);
      result.current.forEach((computer, index) => expect(computer).toBe(before[index]));
    });

    it("keeps an agent's server when it leaves and comes back, and gives another account its own", () => {
      const { result, rerender } = rendered();
      const before = computerOf(result.current, HELPER.userId);
      const members = state.members;

      state.members = members.filter(({ userId }) => userId !== HELPER.userId);
      rerender();
      expect(result.current.map(({ userId }) => userId)).toEqual([CODER.userId]);
      state.members = [...members];
      rerender();
      expect(computerOf(result.current, HELPER.userId).server).toBe(before.server);

      mx = newAccount();
      rerender();
      const other = computerOf(result.current, HELPER.userId);
      expect(other.server).not.toBe(before.server);
      expect(other.openSession).not.toBe(before.openSession);
    });
  });

  it('rejects with ComputerApiError and its status when the server or the homeserver refuses', async () => {
    const answers = fakeFetch();
    answers.route.mockImplementation(() => json({ detail: 'Not in this room.' }, 403));
    const helper = computerOf(computers(), HELPER.userId);

    const refused = helper.openSession();
    await expect(refused).rejects.toBeInstanceOf(ComputerApiError);
    await expect(refused).rejects.toMatchObject({ status: 403, message: 'Not in this room.' });

    // A homeserver that cannot be reached gives no answer; one that will not sign in refuses.
    openId.requestToken.mockRejectedValueOnce(new ConnectionError('offline'));
    await expect(helper.openSession()).rejects.toMatchObject({
      name: 'ComputerApiError',
      status: 0,
    });
    openId.requestToken.mockRejectedValueOnce(new Error('does not bind sign-in tokens'));
    await expect(helper.openSession()).rejects.toMatchObject({
      name: 'ComputerApiError',
      status: 403,
    });
    expect(answers.routes()).toHaveLength(1);
  });

  it('asks for no token when its signal aborted before the call', async () => {
    const answers = fakeFetch();
    const stop = new AbortController();
    stop.abort();

    await expect(
      computerOf(computers(), HELPER.userId).openSession(stop.signal)
    ).rejects.toMatchObject({ name: 'ComputerApiError', status: 0 });
    expect(openId.requestToken).not.toHaveBeenCalled();
    expect(answers.routes()).toEqual([]);
  });

  it('rejects with status 0 once its signal aborts while the homeserver gives no token', async () => {
    const answers = fakeFetch();
    openId.requestToken.mockReturnValueOnce(new Promise(() => undefined));
    const stop = new AbortController();

    const opening = computerOf(computers(), HELPER.userId).openSession(stop.signal);
    stop.abort();

    await expect(opening).rejects.toMatchObject({ name: 'ComputerApiError', status: 0 });
    expect(answers.routes()).toEqual([]);
  });
});
