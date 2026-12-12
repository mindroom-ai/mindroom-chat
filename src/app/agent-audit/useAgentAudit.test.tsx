// @vitest-environment jsdom
import { type ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { createClient, type MatrixClient } from 'matrix-js-sdk';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { directMindroomTransport } from '../computer/mindroomTransport';
import type { MindroomFetch } from '../lib/mindroomHttp';
import { closeClient } from '../matrix/client/closeClient';
import { MatrixClientProvider } from '../matrix/hooks/useMatrixClient';
import * as openidAudience from '../matrix/openidAudience';
import { fetchClientTriggers } from '../triggers/roomTriggersApi';
import { action, page, userId } from './agentAudit.test.shared';
import { useAgentAuditAvailable, useAgentAuditFeed, useAgentAuditOrigin } from './useAgentAudit';

const originA = 'https://first.example.test';
const originB = 'https://second.example.test';
const second = { ...action, action_id: 'tool:2', summary: 'Read another checklist' };
const mocks = vi.hoisted(() => ({
  urls: { urls: [] as string[], pending: false, unavailable: false },
}));
vi.mock('../computer/useComputerApiUrl', () => ({ useComputerApiUrls: () => mocks.urls }));

const clients: MatrixClient[] = [];
const makeClient = (reader = userId) => {
  const mx = createClient({ baseUrl: 'https://matrix.example.test', userId: reader });
  clients.push(mx);
  return mx;
};
const wrapOrigin = (mx = makeClient(), client = new QueryClient()) =>
  function Wrapper({ children }: { children: ReactNode }) {
    return (
      <MatrixClientProvider value={mx}>
        <QueryClientProvider client={client}>{children}</QueryClientProvider>
      </MatrixClientProvider>
    );
  };
const wrap = (client: QueryClient) =>
  function Wrapper({ children }: { children: ReactNode }) {
    return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  };
const cursorFrom = (path: string) => new URL(path, originA).searchParams.get('cursor');
const keyedFetch = (send: MindroomFetch['send'], key = originA) => ({ key, send: vi.fn(send) });

afterEach(() => {
  cleanup();
  clients.splice(0).forEach(closeClient);
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('audit origin selection', () => {
  it('distinguishes discovery states and excludes non-direct origins', () => {
    mocks.urls = { urls: [], pending: true, unavailable: false };
    vi.stubGlobal('location', new URL('https://chat.example.test'));
    const { result, rerender } = renderHook(useAgentAuditOrigin, { wrapper: wrapOrigin() });
    expect(result.current).toMatchObject({ status: 'pending', transport: undefined });
    mocks.urls = { urls: [], pending: false, unavailable: true };
    rerender();
    expect(result.current).toMatchObject({ status: 'unavailable', transport: undefined });
    mocks.urls = { urls: [], pending: false, unavailable: false };
    rerender();
    expect(result.current.status).toBe('no_direct');
    mocks.urls = { ...mocks.urls, urls: ['http://mixed.example.test'] };
    rerender();
    expect(result.current).toMatchObject({ status: 'no_direct', origins: [] });
    mocks.urls = { ...mocks.urls, urls: [originA, 'http://mixed.example.test'] };
    rerender();
    expect(result.current).toMatchObject({
      status: 'ready',
      origins: [originA],
      transport: { key: originA },
    });
  });

  it('preserves a selected origin until discovery removes it', () => {
    const originC = 'https://third.example.test';
    const originD = 'https://fourth.example.test';
    mocks.urls = { urls: [originA, originB, originC], pending: false, unavailable: false };
    const { result, rerender } = renderHook(useAgentAuditOrigin, { wrapper: wrapOrigin() });
    act(() => result.current.selectOrigin(originB));
    expect(result.current.transport?.key).toBe(originB);
    mocks.urls = { ...mocks.urls, urls: [originC, originA, originB] };
    rerender();
    expect(result.current.selectedOrigin).toBe(originB);
    mocks.urls = { ...mocks.urls, urls: [originC, originA, originB, originD] };
    rerender();
    expect(result.current.selectedOrigin).toBe(originB);
    mocks.urls = { ...mocks.urls, urls: [originC, originA, originD] };
    rerender();
    expect(result.current.transport?.key).toBe(originC);
    mocks.urls = { ...mocks.urls, urls: [originB, originC, originA, originD] };
    rerender();
    expect(result.current.selectedOrigin).toBe(originC);
  });

  it('keeps sibling direct reads working when the browser blocks audit CORS', async () => {
    mocks.urls = { urls: [originA], pending: false, unavailable: false };
    const mx = makeClient();
    const signIn = vi.spyOn(openidAudience, 'requestAudienceOpenIdToken').mockResolvedValue({
      access_token: 'fixture-openid',
      token_type: 'Bearer',
      matrix_server_name: 'matrix.example.test',
      expires_in: 60,
    });
    const auditPath = '/api/audit/agent-actions';
    const triggersPath = '/api/client/triggers';
    const request = vi.fn<typeof fetch>(async (input) => {
      const path = new URL(String(input)).pathname;
      if (path === '/api/client-sessions')
        return Response.json({ session_token: 'fixture', expires_at: Date.now() / 1000 + 3600 });
      if (path === triggersPath) return Response.json({ rooms: {} });
      // A rejected preflight is a fetch TypeError, not a readable audit 404.
      if (path === auditPath) throw new TypeError('Failed to fetch');
      return new Response(null, { status: 404 });
    });
    vi.stubGlobal('fetch', request);
    const sibling = directMindroomTransport(mx, originA)!;
    const readTriggers = () =>
      fetchClientTriggers(sibling, new AbortController().signal, { skipDirectWhenDown: true });
    await expect(readTriggers()).resolves.toEqual({});
    const { result } = renderHook(
      () => {
        const { transport, userId: reader } = useAgentAuditOrigin();
        return useAgentAuditFeed(transport, reader, {});
      },
      { wrapper: wrapOrigin(mx) }
    );
    await waitFor(() =>
      expect(result.current.error).toMatchObject({ failure: { kind: 'network', status: 0 } })
    );
    await expect(readTriggers()).resolves.toEqual({});
    expect(signIn).toHaveBeenCalledTimes(1);
    expect(request.mock.calls.map(([input]) => new URL(String(input)).pathname)).toEqual([
      '/api/client-sessions',
      triggersPath,
      auditPath,
      triggersPath,
    ]);
  });
});

describe('audit availability', () => {
  const queryKey = ['agent-audit', 'availability', 'https://matrix.example.test', userId, originA];
  const stubAudit = (
    reply: (url: URL, signal?: AbortSignal | null) => Response | Promise<Response>
  ) => {
    vi.spyOn(openidAudience, 'requestAudienceOpenIdToken').mockResolvedValue({
      access_token: 'fixture-openid',
      token_type: 'Bearer',
      matrix_server_name: 'matrix.example.test',
      expires_in: 60,
    });
    const probe = vi.fn(reply);
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      return url.pathname === '/api/client-sessions'
        ? Response.json({ session_token: 'fixture', expires_at: Date.now() / 1000 + 3600 })
        : probe(url, init?.signal);
    });
    return probe;
  };

  it('does not probe without a discovered direct server', () => {
    mocks.urls = { urls: [], pending: false, unavailable: false };
    const request = vi.fn<typeof fetch>();
    vi.stubGlobal('fetch', request);
    const { result } = renderHook(() => useAgentAuditAvailable(), { wrapper: wrapOrigin() });
    expect(result.current).toBe(false);
    expect(request).not.toHaveBeenCalled();
  });

  it('accepts an empty audit response, shares and reuses probes, and prefers a reachable origin', async () => {
    mocks.urls = { urls: [originA, originB], pending: false, unavailable: false };
    const probe = stubAudit((url) =>
      url.origin === originA ? new Response(null, { status: 404 }) : page([])
    );
    const client = new QueryClient();
    const wrapper = wrapOrigin(makeClient(), client);
    const first = renderHook(() => useAgentAuditAvailable(), { wrapper });
    const second = renderHook(() => useAgentAuditAvailable(), { wrapper });
    await waitFor(() => expect(first.result.current).toBe(true));
    expect(second.result.current).toBe(true);
    first.unmount();
    second.unmount();

    const again = renderHook(() => useAgentAuditAvailable(), { wrapper });
    expect(again.result.current).toBe(true);
    expect(client.isFetching()).toBe(0);
    expect(probe.mock.calls.map(([url]) => url.href).sort()).toEqual([
      `${originA}/api/audit/agent-actions?limit=1`,
      `${originB}/api/audit/agent-actions?limit=1`,
    ]);
    const origin = renderHook(useAgentAuditOrigin, { wrapper });
    expect(origin.result.current.selectedOrigin).toBe(originB);
    expect(probe).toHaveBeenCalledTimes(2);
  });

  it('cancels an in-flight probe on client close without caching a late success', async () => {
    mocks.urls = { urls: [originA], pending: false, unavailable: false };
    let respond!: (response: Response) => void;
    const response = new Promise<Response>((resolve) => {
      respond = resolve;
    });
    // Hold the backend response even after the request signal is aborted.
    const probe = stubAudit(() => response);
    const mx = makeClient();
    const client = new QueryClient();
    const { result } = renderHook(() => useAgentAuditAvailable(), {
      wrapper: wrapOrigin(mx, client),
    });
    await waitFor(() => expect(probe).toHaveBeenCalledOnce());
    const signal = probe.mock.lastCall?.[1];
    expect(signal?.aborted).toBe(false);

    await act(async () => closeClient(mx));
    expect(signal?.aborted).toBe(true);
    expect(client.getQueryState(queryKey)).toMatchObject({ fetchStatus: 'idle', data: undefined });

    await act(async () => respond(page([])));
    expect(client.getQueryData(queryKey)).toBeUndefined();
    expect(result.current).toBe(false);
  });

  it.each([401, 403, 404])('caches %s as unavailable without polling', async (status) => {
    vi.useFakeTimers();
    mocks.urls = { urls: [originA], pending: false, unavailable: false };
    const probe = stubAudit(() => new Response(null, { status }));
    const client = new QueryClient();
    const wrapper = wrapOrigin(makeClient(), client);
    const first = renderHook(() => useAgentAuditAvailable(), { wrapper });
    await act(() => vi.advanceTimersByTimeAsync(1));
    expect(client.getQueryState(queryKey)).toMatchObject({ status: 'success', data: false });
    expect(first.result.current).toBe(false);
    probe.mockClear();
    await act(() => vi.advanceTimersByTimeAsync(31_000));
    expect(probe).not.toHaveBeenCalled();
    first.unmount();

    const again = renderHook(() => useAgentAuditAvailable(), { wrapper });
    expect(again.result.current).toBe(false);
    expect(client.isFetching()).toBe(0);
    expect(probe).not.toHaveBeenCalled();
  });

  it.each([503, 'network'] as const)(
    'recovers from %s without a remount or focus change',
    async (failure) => {
      vi.useFakeTimers();
      mocks.urls = { urls: [originA], pending: false, unavailable: false };
      const probe = stubAudit(() => {
        if (failure === 'network') throw new TypeError('Failed to fetch');
        return new Response(null, { status: failure });
      });
      const client = new QueryClient();
      const { result } = renderHook(() => useAgentAuditAvailable(), {
        wrapper: wrapOrigin(makeClient(), client),
      });
      await act(() => vi.advanceTimersByTimeAsync(1));
      expect(client.getQueryState(queryKey)).toMatchObject({ status: 'error', data: undefined });
      expect(result.current).toBe(false);
      expect(probe).toHaveBeenCalledTimes(1);

      probe.mockImplementation(() => page([]));
      await act(() => vi.advanceTimersByTimeAsync(31_000));
      expect(result.current).toBe(true);
      expect(probe).toHaveBeenCalledTimes(2);
    }
  );

  it('checks again for a different user on the same server', async () => {
    mocks.urls = { urls: [originA], pending: false, unavailable: false };
    const probe = stubAudit(() => page([]));
    const client = new QueryClient();
    const first = renderHook(() => useAgentAuditAvailable(), {
      wrapper: wrapOrigin(makeClient(), client),
    });
    await waitFor(() => expect(first.result.current).toBe(true));
    first.unmount();

    const second = renderHook(() => useAgentAuditAvailable(), {
      wrapper: wrapOrigin(makeClient('@another:example.test'), client),
    });
    expect(second.result.current).toBe(false);
    await waitFor(() => expect(second.result.current).toBe(true));
    expect(probe).toHaveBeenCalledTimes(2);
  });
});

describe('audit feed queries', () => {
  it('paginates with the same filters, deduplicates IDs and stops without another cursor', async () => {
    const origin = keyedFetch(async (path) =>
      cursorFrom(path)
        ? page([{ ...action, summary: 'Duplicate row' }, second])
        : page([action], 'more')
    );
    const { result } = renderHook(() => useAgentAuditFeed(origin, userId, { q: ' search ' }), {
      wrapper: wrap(new QueryClient()),
    });
    await waitFor(() => expect(result.current.items).toEqual([action]));
    await act(async () => {
      await result.current.fetchNextPage();
    });
    await waitFor(() => expect(result.current.items).toEqual([action, second]));
    expect(result.current.hasNextPage).toBe(false);
    expect(
      origin.send.mock.calls.map(([path]) =>
        Object.fromEntries(new URL(path, originA).searchParams)
      )
    ).toEqual([
      { q: 'search', limit: '50' },
      { q: 'search', limit: '50', cursor: 'more' },
    ]);
  });

  it('stops paginating on 400, preserves loaded items and refreshes from page one', async () => {
    const origin = keyedFetch(async (path) =>
      cursorFrom(path) ? new Response(null, { status: 400 }) : page([action], 'more')
    );
    const { result } = renderHook(() => useAgentAuditFeed(origin, userId, {}), {
      wrapper: wrap(new QueryClient()),
    });
    await waitFor(() => expect(result.current.items).toHaveLength(1));
    await act(async () => {
      await result.current.fetchNextPage();
    });
    await waitFor(() =>
      expect(result.current.error).toMatchObject({ failure: { kind: 'bad_cursor' } })
    );
    expect(result.current.items).toEqual([action]);
    expect(result.current.hasNextPage).toBe(false);
    expect(result.current.fetchNextPage()).toBeUndefined();
    await act(async () => {
      await result.current.refresh();
    });
    await waitFor(() => expect(result.current.hasNextPage).toBe(true));
    expect(result.current.error).toBeNull();
    expect(origin.send.mock.calls.map(([path]) => cursorFrom(path))).toEqual([null, 'more', null]);
  });

  it('starts from page one without old items on filter, origin and account changes', async () => {
    const firstOrigin = keyedFetch(async (path) =>
      cursorFrom(path) ? page([second]) : page([action], 'more')
    );
    const otherOrigin = keyedFetch(async () => page([second], 'other-cursor'), originB);
    const client = new QueryClient();
    const { result, rerender } = renderHook(
      ({ transport, reader, q }) => useAgentAuditFeed(transport, reader, { q }),
      {
        initialProps: { transport: firstOrigin, reader: userId, q: '' },
        wrapper: wrap(client),
      }
    );
    await waitFor(() => expect(result.current.items).toEqual([action]));
    await act(async () => {
      await result.current.fetchNextPage();
    });
    await waitFor(() => expect(result.current.items).toEqual([action, second]));
    rerender({ transport: firstOrigin, reader: userId, q: 'filter' });
    expect(result.current.items).toEqual([]);
    await waitFor(() => expect(result.current.items).toEqual([action]));
    rerender({ transport: otherOrigin, reader: userId, q: 'filter' });
    expect(result.current.items).toEqual([]);
    await waitFor(() => expect(result.current.items).toEqual([second]));
    rerender({ transport: otherOrigin, reader: '@another:example.test', q: 'filter' });
    expect(result.current.items).toEqual([]);
    await waitFor(() => expect(result.current.items).toEqual([second]));
    expect(firstOrigin.send.mock.calls.map(([path]) => cursorFrom(path))).toEqual([
      null,
      'more',
      null,
    ]);
    expect(otherOrigin.send.mock.calls.map(([path]) => cursorFrom(path))).toEqual([null, null]);
    await waitFor(() =>
      expect(
        client
          .getQueryCache()
          .getAll()
          .map(({ queryKey }) => queryKey.slice(0, 4))
      ).toEqual([['agent-audit', 'list', originB, '@another:example.test']])
    );
  });

  it('aborts superseded requests and never exposes their late data', async () => {
    let resolveLate: (response: Response) => void = () => undefined;
    const late = new Promise<Response>((resolve) => {
      resolveLate = resolve;
    });
    const origin = keyedFetch((path) =>
      new URL(path, originA).searchParams.has('q') ? Promise.resolve(page([second])) : late
    );
    const { result, rerender } = renderHook(({ q }) => useAgentAuditFeed(origin, userId, { q }), {
      initialProps: { q: '' },
      wrapper: wrap(new QueryClient()),
    });
    await waitFor(() => expect(origin.send).toHaveBeenCalledTimes(1));
    const oldSignal = origin.send.mock.calls[0]?.[1]?.signal;
    expect(oldSignal?.aborted).toBe(false);
    rerender({ q: 'narrower' });
    await waitFor(() => expect(result.current.items).toEqual([second]));
    expect(oldSignal?.aborted).toBe(true);
    await act(async () => {
      resolveLate(page([action]));
      await late;
    });
    expect(result.current.items).toEqual([second]);
  });
});
