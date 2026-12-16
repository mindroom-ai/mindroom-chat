// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import type { MatrixClient } from 'matrix-js-sdk';
import type { ReactNode } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { flushMindroomBeforeRevoke } from '../computer/mindroomTransportLifecycle';
import { ClientConfigProvider } from '../config/useClientConfig';
import { DEFAULT_TIMEOUT_MS } from '../lib/mindroomHttp';
import { markClientClosed } from '../matrix/client/closeClient';
import { putSession } from '../matrix/session/sessions';
import { deferred } from '../threads/open/test-utils/deferred';
import { useConnectionsTransport } from './useConnectionsTransport';

const matrix = 'https://matrix.example.org';
const first = 'https://first.example.org';
const second = 'https://second.example.org';
const alice = '@alice:example.org';
const bob = '@bob:example.org';
const me = '/api/connections/me';
const usagePath = '/api/connections/model-accounts/codex/usage';
const revokeClient = '/api/connections/mcp/clients/demo/revoke';
const revokeGrant = { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' };
const tokenPath = '/api/connections/session/token';
const proof = {
  access_token: 'proof',
  token_type: 'Bearer',
  matrix_server_name: 'example.org',
  expires_in: 30,
};
const issueProof = vi.fn(async () => proof);

const matrixClient = (user: string) =>
  ({
    clientRunning: true,
    getUserId: () => user,
    getSafeUserId: () => user,
    getHomeserverUrl: () => matrix,
    http: { authedRequest: issueProof },
  }) as unknown as MatrixClient;
let client: MatrixClient;
vi.mock('../matrix/hooks/useMatrixClient', () => ({
  useMatrixClient: () => client,
}));

const signIn = (userId: string) => {
  client = matrixClient(userId);
  putSession({ baseUrl: matrix, deviceId: 'FIXTURE', accessToken: 'fixture-matrix-token', userId });
};
const mount = (origin = first) => {
  signIn(alice);
  let host = { apiUrl: first, visiting: true };
  const hook = renderHook(useConnectionsTransport, {
    initialProps: origin,
    wrapper: ({ children }: { children: ReactNode }) => {
      const config = { mindroom: { computers: { apiUrl: host.apiUrl, trustedApiUrls: [second] } } };
      return (
        <ClientConfigProvider value={config} authority={config}>
          {host.visiting && children}
        </ClientConfigProvider>
      );
    },
  });
  return {
    ...hook,
    updateHost(next: Partial<typeof host>) {
      host = { ...host, ...next };
      hook.rerender(origin);
    },
  };
};

const readJson = (response: Response): Promise<unknown> => response.json();
const readStatus = async (response: Response) => response.status;
const refusal = (status: number, scheme?: string) =>
  new Response(null, { status, headers: scheme ? { 'WWW-Authenticate': scheme } : {} });
const staleSession = () => refusal(401, 'MindRoom-Connections');

const fixture = (
  options: {
    bound?: boolean;
    issueStatus?: number;
    issuedFor?: string;
    mutation?: () => Response | Promise<Response>;
    usage?: () => Response | Promise<Response>;
  } = {}
) => {
  let issues = 0;
  const fetch = vi.fn(async (url: string, init: RequestInit) => {
    if (url.startsWith(matrix)) {
      expect(url).toBe(`${matrix}/_matrix/client/versions`);
      expect(init.cache).toBe('no-store');
      return Response.json({
        versions: ['v1.1'],
        unstable_features: { 'io.mindroom.openid_audience': options.bound ?? true },
      });
    }
    const { origin, pathname } = new URL(url);
    expect([first, second]).toContain(origin);
    expect(init).toMatchObject({ redirect: 'error', credentials: 'omit' });
    const headers = new Headers(init.headers);
    expect(headers.get('cookie')).toBeNull();
    const user = client.getSafeUserId();
    if (pathname === tokenPath && init.method === 'POST') {
      expect(JSON.parse(String(init.body))).toEqual({ openid_token: proof });
      expect(headers.get('authorization')).toBeNull();
      return options.issueStatus
        ? refusal(options.issueStatus)
        : Response.json({
            token: `connections-${origin}-${user}-${++issues}`,
            matrix_user_id: options.issuedFor ?? user,
            expires_in: 60,
          });
    }
    expect(headers.get('x-mindroom-connections-user')).toBe(user);
    expect(headers.get('authorization')).toBe(
      `MindRoom-Connections connections-${origin}-${user}-${issues}`
    );
    if (pathname === usagePath && options.usage) return options.usage();
    if (pathname === me) return Response.json({ matrix_user_id: user });
    if (pathname === tokenPath && init.method === 'DELETE') throw new TypeError('Offline');
    expect(pathname).toBe(revokeClient);
    expect(init.method).toBe('POST');
    expect(headers.get('content-type')).toBe('application/json');
    expect(init.body).toBe('{}');
    return options.mutation ? options.mutation() : Response.json({ success: true });
  });
  vi.stubGlobal('fetch', fetch);
  return fetch;
};

afterEach(() => {
  vi.useRealTimers();
  cleanup();
  issueProof.mockClear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
});

it('releases the held session once on route leave, even if the DELETE fails', async () => {
  const fetch = fixture();
  const { result, updateHost } = mount();
  expect(result.current).toBeDefined();
  const transport = result.current!;
  await expect(transport.request(me, {}, readJson)).resolves.toEqual({ matrix_user_id: alice });
  await expect(transport.request(revokeClient, revokeGrant, readStatus)).resolves.toBe(200);
  updateHost({ visiting: false });
  await expect(transport.request(me, {}, readJson)).rejects.toMatchObject({ name: 'AbortError' });
  const identity = fetch.mock.calls.find(([url]) => url === `${first}${me}`)?.[1];
  expect(new Headers(identity?.headers).get('authorization')).toBe(
    `MindRoom-Connections connections-${first}-${alice}-1`
  );
  const closing = fetch.mock.lastCall?.[1];
  expect(closing).toMatchObject({ method: 'DELETE', credentials: 'omit', redirect: 'error' });
  expect(Object.fromEntries(new Headers(closing?.headers))).toEqual({
    authorization: `MindRoom-Connections connections-${first}-${alice}-1`,
    'x-mindroom-connections-user': alice,
  });
  expect(closing?.signal?.aborted).not.toBe(true);
  transport.dispose();
  await Promise.resolve();
  expect(issueProof).toHaveBeenCalledExactlyOnceWith(
    'POST',
    `/user/${encodeURIComponent(alice)}/openid/request_token`,
    undefined,
    { 'io.mindroom.audience': first }
  );
  expect(fetch.mock.calls.map(([url, init]) => [url, init.method])).toEqual([
    [`${matrix}/_matrix/client/versions`, 'GET'],
    [`${matrix}/_matrix/client/versions`, 'GET'],
    [`${first}${tokenPath}`, 'POST'],
    [`${first}${me}`, undefined],
    [`${first}${revokeClient}`, 'POST'],
    [`${first}${tokenPath}`, 'DELETE'],
  ]);
});

it('releases only the held session during logout while the route is still mounted', async () => {
  const started = deferred<void>();
  const response = deferred<Response>();
  const fetch = fixture({
    usage: () => {
      started.resolve();
      return response.promise;
    },
  });
  const { result } = mount();
  const transport = result.current!;
  await transport.request(me, {}, readJson);
  const pending = expect(transport.request(usagePath, {}, readStatus)).rejects.toMatchObject({
    name: 'AbortError',
  });
  await started.promise;
  const beforeLogout = fetch.mock.calls.length;
  const flushing = flushMindroomBeforeRevoke(client);
  const abortedOnDeactivate = fetch.mock.lastCall?.[1].signal?.aborted;
  const late = expect(transport.request(me, {}, readJson)).rejects.toMatchObject({
    name: 'AbortError',
  });
  await flushing;
  markClientClosed(client);
  transport.dispose();
  response.resolve(staleSession());
  await Promise.all([pending, late]);

  expect(fetch).toHaveBeenLastCalledWith(`${first}${tokenPath}`, {
    method: 'DELETE',
    headers: {
      Authorization: `MindRoom-Connections connections-${first}-${alice}-1`,
      'X-MindRoom-Connections-User': alice,
    },
    credentials: 'omit',
    redirect: 'error',
  });
  expect(fetch).toHaveBeenCalledTimes(beforeLogout + 1);
  expect(abortedOnDeactivate).toBe(true);
  expect(issueProof).toHaveBeenCalledTimes(1);
});

it('does not mint proof after leaving during the first binding check', async () => {
  const versions = deferred<Response>();
  const fetch = fixture().mockReturnValueOnce(versions.promise);
  const { result, updateHost } = mount();
  const cancelled = expect(result.current!.request(me, {}, readJson)).rejects.toMatchObject({
    name: 'AbortError',
  });
  expect(fetch).toHaveBeenCalledTimes(1);
  updateHost({ visiting: false });
  await cancelled;
  await act(async () => {
    versions.resolve(
      Response.json({
        versions: ['v1.1'],
        unstable_features: { 'io.mindroom.openid_audience': true },
      })
    );
  });
  expect(issueProof).not.toHaveBeenCalled();
});

it.each(['trust loss', 'trust loss during logout', 'client close', 'expiry', 'no credential'])(
  'does not send a DELETE on leave after %s',
  async (reason) => {
    const fetch = fixture();
    const { result, updateHost } = mount();
    if (reason !== 'no credential') await result.current!.request(me, {}, readJson);
    if (reason === 'trust loss' || reason === 'trust loss during logout') {
      const flushing = reason === 'trust loss during logout' && flushMindroomBeforeRevoke(client);
      updateHost({ apiUrl: second });
      await flushing;
    }
    if (reason === 'client close') markClientClosed(client);
    if (reason === 'expiry') vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 60_001);
    updateHost({ visiting: false });
    await Promise.resolve();
    expect(fetch.mock.calls.some(([, init]) => init.method === 'DELETE')).toBe(false);
  }
);

it('takes a private snapshot of caller headers before exchanging credentials', async () => {
  fixture();
  const { result } = mount();
  const caller = {
    authorization: 'Bearer caller',
    cookie: 'fixture=caller',
    'content-type': 'application/json',
    'x-mindroom-connections-user': bob,
  };
  const headers = new Headers(caller);
  const pending = result.current!.request(revokeClient, { ...revokeGrant, headers }, readStatus);
  headers.set('content-type', 'text/plain');
  await expect(pending).resolves.toBe(200);
  expect(Object.fromEntries(headers)).toEqual({ ...caller, 'content-type': 'text/plain' });
});

it('exchanges a fresh token only when the next action starts after expiry', async () => {
  fixture();
  const { result } = mount();
  const start = Date.now();
  const clock = vi.spyOn(Date, 'now').mockReturnValue(start);
  await result.current!.request(me, {}, readJson);
  clock.mockReturnValue(start + 60_001);
  await expect(result.current!.request(revokeClient, revokeGrant, readStatus)).resolves.toBe(200);
  expect(issueProof).toHaveBeenCalledTimes(2);
});

it('rejects an API path outside the personal namespace before asking for proof', async () => {
  const fetch = fixture();
  const { result } = mount();
  await expect(
    result.current!.request('/api/connections/../model-accounts', {}, readJson)
  ).rejects.toThrow(/personal Connections API path/);
  expect(fetch).not.toHaveBeenCalled();
});

it('renews once for concurrent usage reads after a backend restart', async () => {
  const usage = vi.fn(() => new Response(null, { status: 204 }));
  const fetch = fixture({ usage });
  const { result } = mount();
  const transport = result.current!;
  await transport.request(me, {}, readJson);
  usage.mockImplementationOnce(staleSession).mockImplementationOnce(staleSession);
  await expect(
    Promise.all([
      transport.request(usagePath, {}, readStatus),
      transport.request(usagePath, { method: 'HEAD' }, readStatus),
    ])
  ).resolves.toEqual([204, 204]);
  expect(issueProof).toHaveBeenCalledTimes(2);
  expect(
    fetch.mock.calls.filter(([url]) => url.endsWith(usagePath)).map(([, init]) => init.method)
  ).toEqual([undefined, 'HEAD', undefined, 'HEAD']);
});

it.each([
  [401, 'mindroom-connections', 2],
  [401, 'Bearer', 1],
  [401, undefined, 1],
  [401, 'Basic', 1],
  [403, 'MindRoom-Connections', 1],
] as const)('makes only %s/%s allowed usage attempts', async (status, scheme, attempts) => {
  const usage = vi.fn(() => refusal(status, scheme));
  fixture({ usage });
  const { result } = mount();
  await expect(result.current!.request(usagePath, {}, readStatus)).resolves.toBe(status);
  expect(usage).toHaveBeenCalledTimes(attempts);
  expect(issueProof).toHaveBeenCalledTimes(attempts);
});

it('ignores a stale-session challenge that arrives after switching accounts', async () => {
  const started = deferred<void>();
  const response = deferred<Response>();
  const usage = vi.fn(() => {
    started.resolve();
    return response.promise;
  });
  fixture({ usage });
  const { result } = mount();
  const oldRead = expect(result.current!.request(usagePath, {}, readStatus)).rejects.toMatchObject({
    name: 'AbortError',
  });
  await started.promise;
  act(() => signIn(bob));
  await act(async () => response.resolve(staleSession()));
  await oldRead;
  expect(usage).toHaveBeenCalledTimes(1);
  expect(issueProof).toHaveBeenCalledTimes(1);
  await expect(result.current!.request(me, {}, readJson)).resolves.toEqual({ matrix_user_id: bob });
});

it('does not replay a mutation even with an explicit Connections challenge', async () => {
  const fetch = fixture({ mutation: staleSession });
  const { result } = mount();
  await expect(result.current!.request(revokeClient, revokeGrant, readStatus)).resolves.toBe(401);
  expect(fetch.mock.calls.filter(([url]) => url.startsWith(first))).toHaveLength(2);
});

it.each<{
  phase: string;
  body?: 'stalled' | 'interrupted' | 'malformed';
  disconnected?: boolean;
  status?: number;
}>([
  { phase: 'stalled headers' },
  { phase: 'stalled body', body: 'stalled' },
  { phase: 'disconnected fetch', disconnected: true },
  { phase: 'interrupted body', body: 'interrupted' },
  { phase: 'malformed success JSON', body: 'malformed' },
  { phase: 'stalled HTTP refusal body', body: 'stalled', status: 403 },
])(
  'reports the OAuth outcome for $phase without replay',
  async ({ body, disconnected, status }) => {
    vi.useFakeTimers();
    const fetch = fixture();
    const { result } = mount();
    const transport = result.current!;
    await transport.request(me, {}, readJson);
    const path = '/api/connections/oauth/complete';
    const networkError = new TypeError('Connection lost');
    const readerError = new Error('Could not read the server response.');
    if (body === 'malformed') fetch.mockResolvedValueOnce(new Response('{'));
    else if (body) {
      const stream = new ReadableStream({
        start(controller) {
          if (body === 'interrupted') controller.error(networkError);
        },
      });
      fetch.mockResolvedValueOnce(new Response(stream, { status }));
    } else if (disconnected) fetch.mockRejectedValueOnce(networkError);
    else fetch.mockReturnValueOnce(deferred<Response>().promise);

    // The workspace's reader wraps a failed success JSON read.
    const read = (response: Response) =>
      response.json().catch(() => {
        throw readerError;
      });
    const failure = vi.fn<(cause: unknown) => void>();
    void transport.request(path, { method: 'POST' }, read).catch(failure);
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(DEFAULT_TIMEOUT_MS);
    const cause =
      body === 'interrupted' || body === 'malformed'
        ? readerError
        : disconnected
          ? networkError
          : undefined;
    expect(failure).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining(
        status
          ? { status }
          : {
              message: expect.stringMatching(
                /could not confirm.*check connection status before trying again/i
              ),
              ...(cause && { cause }),
            }
      )
    );
    expect(fetch.mock.calls.filter(([url]) => url === `${first}${path}`)).toHaveLength(1);
  }
);

it('advises checking connection status after a received OAuth 504 without replay', async () => {
  const fetch = fixture();
  const { result } = mount();
  const transport = result.current!;
  await transport.request(me, {}, readJson);
  const path = '/api/connections/oauth/complete';
  fetch.mockResolvedValueOnce(new Response('Gateway Timeout', { status: 504 }));
  const read = async (response: Response) => {
    if (!response.ok) throw new Error('Could not complete the request. Try again.');
    return readJson(response);
  };

  await expect(transport.request(path, { method: 'POST' }, read)).rejects.toThrow(
    /could not confirm.*check connection status before trying again/i
  );
  expect(
    fetch.mock.calls.filter(([url]) => url === `${first}${path}`).map(([, init]) => init.method)
  ).toEqual(['POST']);
});

it.each(['account', 'server'])(
  'aborts a pending mutation on %s switch and cannot use its old scope',
  async (change) => {
    const reply = deferred<Response>();
    const started = deferred<void>();
    const fetch = fixture({
      mutation: () => {
        started.resolve();
        return reply.promise;
      },
    });
    const { result, rerender } = mount();
    const previous = result.current!;
    const outcome = expect(
      previous.request(revokeClient, revokeGrant, readStatus)
    ).rejects.toMatchObject({ name: 'AbortError' });
    await started.promise;
    if (change === 'account') act(() => signIn(bob));
    else rerender(second);
    const outgoing = fetch.mock.calls.find(([url]) => url.endsWith(revokeClient))?.[1].signal;
    expect(outgoing?.aborted).toBe(true);
    expect(result.current?.scopeKey).not.toBe(previous.scopeKey);
    reply.resolve(Response.json({ success: true }));
    await outcome;
    await expect(previous.request(me, {}, readJson)).rejects.toMatchObject({ name: 'AbortError' });
    await expect(result.current!.request(me, {}, readJson)).resolves.toEqual({
      matrix_user_id: change === 'account' ? bob : alice,
    });
    expect(fetch.mock.calls.filter(([url]) => url.endsWith(revokeClient))).toHaveLength(1);
    if (change === 'account') {
      expect(fetch.mock.calls.some(([, init]) => init.method === 'DELETE')).toBe(false);
    }
    expect(fetch.mock.lastCall?.[0]).toBe(`${change === 'server' ? second : first}${me}`);
  }
);

it('never requests a token for an origin outside the chosen list, or on an unbound homeserver', async () => {
  const fetch = fixture({ bound: false });
  const { result, rerender } = mount('https://published-only.example.org');
  expect(result.current).toBeUndefined();
  expect(fetch).not.toHaveBeenCalled();
  rerender(first);
  await expect(result.current!.request(me, {}, readJson)).rejects.toThrow(/does not bind/);
  expect(issueProof).not.toHaveBeenCalled();
  expect(fetch.mock.calls.every(([url]) => url.startsWith(matrix))).toBe(true);
});

it.each([{ issueStatus: 404 }, { issueStatus: 401 }, { issuedFor: bob }])(
  'never sends an operation when token exchange fails (%j)',
  async (options) => {
    const fetch = fixture(options);
    const { result } = mount();
    const request = result.current!.request(me, {}, readJson);
    if ('issueStatus' in options)
      await expect(request).rejects.toMatchObject({ status: options.issueStatus });
    else await expect(request).rejects.toThrow();
    expect(fetch.mock.calls.some(([url]) => url.endsWith(me))).toBe(false);
    expect(issueProof).toHaveBeenCalledTimes(1);
  }
);
