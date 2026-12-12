import { useEffect, useMemo, useState } from 'react';
import { useInfiniteQuery, useQuery, useQueryClient } from '@tanstack/react-query';
import { clientSessions } from '../computer/clientSessions';
import { useComputerApiUrls } from '../computer/useComputerApiUrl';
import {
  directMindroomTransport,
  isDirectOriginEligible,
  MindroomTransport,
} from '../computer/mindroomTransport';
import { onClientClose } from '../matrix/client/closeClient';
import { useMatrixClient } from '../matrix/hooks/useMatrixClient';
import type { MindroomFetch } from '../lib/mindroomHttp';
import {
  AgentAuditError,
  fetchAgentActionDetail,
  fetchAgentActions,
  normalizeAgentActionFilters,
  unwrapAgentAuditResult,
} from './agentAuditApi';
import type { AgentAction, AgentActionFilters, AgentActionListResponse } from './agentAuditTypes';

type AuditOriginStatus = 'pending' | 'unavailable' | 'no_direct' | 'ready';

export const useAgentAuditOrigin = () => {
  const mx = useMatrixClient();
  const userId = mx.getUserId();
  const { urls, pending, unavailable } = useComputerApiUrls();
  const origins = [...new Set(urls.filter(isDirectOriginEligible))];
  const [selection, setSelection] = useState({ userId, mx, origin: origins[0] });
  const sameSession = selection.mx === mx && selection.userId === userId;
  const selectedOrigin =
    sameSession && selection.origin !== undefined && origins.includes(selection.origin)
      ? selection.origin
      : origins[0];
  if (!sameSession || selection.origin !== selectedOrigin)
    setSelection({ userId, mx, origin: selectedOrigin });
  const status: AuditOriginStatus = selectedOrigin
    ? 'ready'
    : pending
      ? 'pending'
      : unavailable
        ? 'unavailable'
        : 'no_direct';
  const transport = useMemo(() => {
    const direct = directMindroomTransport(mx, selectedOrigin);
    if (!direct?.hasDirect || !direct.directOrigin) return undefined;
    const { key, directOrigin } = direct;
    // Older servers can block audit CORS while allowing client routes. Share sign-in, not health.
    return new MindroomTransport(key, directOrigin, clientSessions(mx, directOrigin));
  }, [mx, selectedOrigin]);
  useEffect(() => transport && onClientClose(mx, () => transport.dispose()), [mx, transport]);
  const selectOrigin = (origin: string) => {
    if (origins.includes(origin)) setSelection({ userId, mx, origin });
  };
  return { status, origins, selectedOrigin, selectOrigin, transport, userId };
};

type KeyedFetch = MindroomFetch & { key: string };

const queryOptions = {
  retry: false,
  refetchOnWindowFocus: false,
  refetchOnReconnect: false,
  gcTime: 0,
} as const;

const normalizeFilters = (filters: AgentActionFilters) => {
  try {
    return { filters: normalizeAgentActionFilters(filters), error: undefined };
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    return { filters: undefined, error: error.message };
  }
};

const mergePages = (pages: AgentActionListResponse[] = []): AgentAction[] => {
  const actions = new Map<string, AgentAction>();
  pages.forEach(({ items }) => {
    items.forEach((item) => {
      if (!actions.has(item.action_id)) actions.set(item.action_id, item);
    });
  });
  return [...actions.values()];
};

export const useAgentAuditFeed = (
  transport: KeyedFetch | undefined,
  userId: string | null,
  filters: AgentActionFilters
) => {
  const client = useQueryClient();
  const { filters: normalized, error: filterError } = normalizeFilters(filters);
  const queryKey = ['agent-audit', 'list', transport?.key, userId, normalized] as const;
  const enabled = Boolean(transport && userId && normalized);
  const query = useInfiniteQuery({
    ...queryOptions,
    queryKey,
    enabled,
    initialPageParam: undefined as string | undefined,
    queryFn: async ({ pageParam, signal }) => {
      if (!transport || !normalized) throw new Error('Audit query is not ready.');
      return unwrapAgentAuditResult(
        await fetchAgentActions(transport, normalized, pageParam, signal)
      );
    },
    getNextPageParam: (lastPage) =>
      lastPage.has_more && lastPage.next_cursor ? lastPage.next_cursor : undefined,
  });
  const items = useMemo(() => mergePages(query.data?.pages), [query.data?.pages]);
  const badCursor =
    query.isFetchNextPageError &&
    query.error instanceof AgentAuditError &&
    query.error.failure.kind === 'bad_cursor';
  const hasNextPage = query.hasNextPage && !badCursor;
  const refresh = () => client.resetQueries({ queryKey, exact: true });
  return {
    items,
    filterError,
    error: query.error,
    hasNextPage,
    isLoading: query.isLoading,
    isPaused: query.isPaused,
    isFetching: query.isFetching,
    isFetchingNextPage: query.isFetchingNextPage,
    fetchNextPage: () =>
      hasNextPage && !query.isFetching ? query.fetchNextPage({ cancelRefetch: false }) : undefined,
    canRefresh: enabled,
    refresh,
  };
};

export const useAgentActionDetail = (
  transport: KeyedFetch | undefined,
  userId: string | null,
  actionId: string
) =>
  useQuery({
    ...queryOptions,
    queryKey: ['agent-audit', 'detail', transport?.key, userId, actionId],
    enabled: Boolean(transport && userId && actionId),
    queryFn: async ({ signal }) => {
      if (!transport) throw new Error('Audit query is not ready.');
      return unwrapAgentAuditResult(await fetchAgentActionDetail(transport, actionId, signal));
    },
  });
