// @vitest-environment jsdom
import { type ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { MindroomFetch } from '../lib/mindroomHttp';
import { action, page, userId } from './agentAudit.test.shared';
import { useAgentAuditFeed, useAgentAuditOrigin } from './useAgentAudit';

const originA = 'https://first.example.test';
const originB = 'https://second.example.test';
const second = { ...action, action_id: 'tool:2', summary: 'Read another checklist' };
const mocks = vi.hoisted(() => ({
  urls: { urls: [] as string[], pending: false, unavailable: false },
  userId: '@reader:example.test',
}));
vi.mock('../matrix/hooks/useMatrixClient', () => {
  const client = { getUserId: () => mocks.userId };
  return { useMatrixClient: () => client };
});
vi.mock('../computer/useComputerApiUrl', () => ({ useComputerApiUrls: () => mocks.urls }));

const wrap = (client: QueryClient) =>
  function Wrapper({ children }: { children: ReactNode }) {
    return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  };
const cursorFrom = (path: string) => new URL(path, originA).searchParams.get('cursor');
const keyedFetch = (send: MindroomFetch['send'], key = originA) => ({ key, send: vi.fn(send) });

afterEach(cleanup);

describe('audit origin selection', () => {
  it('distinguishes discovery states and excludes non-direct origins', () => {
    mocks.urls = { urls: [], pending: true, unavailable: false };
    vi.stubGlobal('location', new URL('https://chat.example.test'));
    try {
      const { result, rerender } = renderHook(useAgentAuditOrigin);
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
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('changes transport on selection and resets selection when discovery changes', () => {
    mocks.urls = { urls: [originA, originB], pending: false, unavailable: false };
    const { result, rerender } = renderHook(useAgentAuditOrigin);
    expect(result.current.origins).toEqual([originA, originB]);
    act(() => result.current.selectOrigin(originB));
    expect(result.current.transport?.key).toBe(originB);
    mocks.urls = { ...mocks.urls, urls: [originA] };
    rerender();
    expect(result.current.transport?.key).toBe(originA);
    mocks.urls = { ...mocks.urls, urls: [originA, originB] };
    rerender();
    expect(result.current.selectedOrigin).toBe(originA);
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
