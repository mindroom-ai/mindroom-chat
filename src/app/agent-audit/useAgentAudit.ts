import { useEffect, useMemo, useState } from 'react';
import {
  type Query,
  type QueryFunctionContext,
  useInfiniteQuery,
  useQueries,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query';
import type { MatrixClient } from 'matrix-js-sdk';
import { clientSessions } from '../computer/clientSessions';
import { useComputerApiUrls } from '../computer/useComputerApiUrl';
import {
  directMindroomTransport,
  isDirectOriginEligible,
  MindroomTransport,
} from '../computer/mindroomTransport';
import { isClientClosed, onClientClose } from '../matrix/client/closeClient';
import { useMatrixClient } from '../matrix/hooks/useMatrixClient';
import type { MindroomFetch } from '../lib/mindroomHttp';
import {
  AgentAuditError,
  AuditFilterError,
  fetchAgentActionDetail,
  fetchAgentActions,
  normalizeAgentActionFilters,
  unwrapAgentAuditResult,
} from './agentAuditApi';
import type { AgentAction, AgentActionFilters, AgentActionListResponse } from './agentAuditTypes';

type AuditOriginStatus = 'pending' | 'unavailable' | 'no_direct' | 'ready';

const directOrigins = (urls: string[]) => [...new Set(urls.filter(isDirectOriginEligible))];

const directAuditTransport = (mx: MatrixClient, origin: string | undefined) => {
  const direct = directMindroomTransport(mx, origin);
  if (!direct?.hasDirect || !direct.directOrigin) return undefined;
  const { key, directOrigin } = direct;
  // Older servers can block audit CORS while allowing client routes. Share sign-in, not health.
  return new MindroomTransport(key, directOrigin, clientSessions(mx, directOrigin));
};

const bindAuditTransportToClient = (
  mx: MatrixClient,
  transport: MindroomTransport,
  onClose?: () => void
) =>
  onClientClose(mx, () => {
    transport.dispose();
    onClose?.();
  });

const availabilityKey = (mx: MatrixClient, userId: string | null, origin: string) =>
  ['agent-audit', 'availability', mx.getHomeserverUrl(), userId, origin] as const;

/** Check only trusted direct origins. Cache the answer, not the activity row. */
export const useAgentAuditAvailable = (): boolean => {
  const mx = useMatrixClient();
  const userId = mx.getUserId();
  const { urls } = useComputerApiUrls();
  return useQueries({
    queries:
      userId && !isClientClosed(mx)
        ? directOrigins(urls).map((origin) => ({
            queryKey: availabilityKey(mx, userId, origin),
            staleTime: 60_000,
            retry: false,
            // Keep checking in the foreground after an outage, but never poll a confirmed answer.
            refetchInterval: ({ state }: Pick<Query, 'state'>) =>
              state.status === 'error' ? 30_000 : false,
            queryFn: async ({ client, queryKey, signal }: QueryFunctionContext) => {
              const cancelProbe = () => {
                if (!signal.aborted) void client.cancelQueries({ queryKey, exact: true });
              };
              // A still-mounted observer can refetch while logout is in progress.
              if (isClientClosed(mx)) {
                cancelProbe();
                return false;
              }
              const transport = directAuditTransport(mx, origin);
              if (!transport) return false;
              const unbind = bindAuditTransportToClient(mx, transport, cancelProbe);
              try {
                const result = await fetchAgentActions(transport, { limit: 1 }, undefined, signal);
                if (result.ok) return true;
                const { status } = result;
                if (status === 0 || status === 408 || status === 429 || status >= 500)
                  throw new AgentAuditError(result);
                return false;
              } finally {
                unbind();
                transport.dispose();
              }
            },
          }))
        : [],
    combine: (results) => results.some(({ data }) => data === true),
  });
};

export const useAgentAuditOrigin = () => {
  const mx = useMatrixClient();
  const userId = mx.getUserId();
  const { urls, pending, unavailable } = useComputerApiUrls();
  const origins = directOrigins(urls);
  const client = useQueryClient();
  // When the Activity list found a reachable server, open it by default without probing again here.
  const defaultOrigin =
    origins.find((origin) => client.getQueryData(availabilityKey(mx, userId, origin)) === true) ??
    origins[0];
  const [selection, setSelection] = useState({ userId, mx, origin: defaultOrigin });
  const sameSession = selection.mx === mx && selection.userId === userId;
  const selectedOrigin =
    sameSession && selection.origin !== undefined && origins.includes(selection.origin)
      ? selection.origin
      : defaultOrigin;
  if (!sameSession || selection.origin !== selectedOrigin)
    setSelection({ userId, mx, origin: selectedOrigin });
  const status: AuditOriginStatus = selectedOrigin
    ? 'ready'
    : pending
      ? 'pending'
      : unavailable
        ? 'unavailable'
        : 'no_direct';
  const transport = useMemo(() => directAuditTransport(mx, selectedOrigin), [mx, selectedOrigin]);
  useEffect(() => transport && bindAuditTransportToClient(mx, transport), [mx, transport]);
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
    if (!(error instanceof AuditFilterError)) throw error;
    return { filters: undefined, error: error.code };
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
      if (!transport || !normalized)
        throw new AgentAuditError({ ok: false, kind: 'unavailable', source: 'client', status: 0 });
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
      if (!transport)
        throw new AgentAuditError({ ok: false, kind: 'unavailable', source: 'client', status: 0 });
      return unwrapAgentAuditResult(await fetchAgentActionDetail(transport, actionId, signal));
    },
  });
