import { useContext, useEffect } from 'react';
import {
  QueryClient,
  QueryClientContext,
  queryOptions,
  skipToken,
  useInfiniteQuery,
  useIsMutating,
  useMutation,
  useQueries,
} from '@tanstack/react-query';
import type { MatrixClient } from 'matrix-js-sdk';
import { clientSessions } from '../../computer/clientSessions';
import { MindroomTransport } from '../../computer/mindroomTransport';
import { combineAbortSignals } from '../../lib/combineAbortSignals';
import type { MindroomCarrier } from '../../lib/mindroomHttp';
import { isClientClosed, onClientClose } from '../../matrix/client/closeClient';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';
import {
  cancelReminder,
  createReminder,
  listReminders,
  probeReminders,
  updateReminder,
  ReminderApiError,
  type ReminderListResponse,
  type ReminderPatch,
  type ReminderPublic,
  type ReminderStatus,
} from './api';

const scopes = new WeakMap<MatrixClient, number>();
let lastScope = 0;
const clientScope = (mx: MatrixClient) => {
  const scope = scopes.get(mx) ?? ++lastScope;
  scopes.set(mx, scope);
  return scope;
};
const clientKey = (mx: MatrixClient) => ['reminders', clientScope(mx)] as const;
export const reminderRouteKey = (route: MindroomTransport) => route.directOrigin ?? route.key;

// A disabled observer can still be created without an app provider. Never fetch into this cache.
const fallbackClient = new QueryClient();
export const useReminderQueryContext = (route?: MindroomTransport) => {
  const mx = useMatrixClient();
  const client = useContext(QueryClientContext) ?? fallbackClient;
  const enabled = client !== fallbackClient && !isClientClosed(mx) && !!route;
  const key = enabled ? [...clientKey(mx), reminderRouteKey(route)] : ['reminders-disabled'];
  useEffect(() => {
    if (enabled) clientLifetime(mx, client);
  }, [mx, client, enabled]);
  return { mx, client, key, route: enabled ? route : undefined };
};

const lifetimes = new WeakMap<MatrixClient, WeakMap<QueryClient, AbortController>>();
const confirmedBackends = new WeakMap<MatrixClient, string>();
function clientLifetime(mx: MatrixClient, client: QueryClient) {
  const controllers = lifetimes.get(mx) ?? new WeakMap<QueryClient, AbortController>();
  let lifetime = controllers.get(client);
  if (!lifetime) {
    const controller = new AbortController();
    controllers.set(client, controller);
    lifetimes.set(mx, controllers);
    onClientClose(mx, () => {
      // Also clean up cached lists and probes whose last observer has unmounted.
      confirmedBackends.delete(mx);
      const filters = { queryKey: clientKey(mx) };
      void client.cancelQueries(filters);
      controller.abort();
      client.removeQueries(filters);
    });
    lifetime = controller;
  }
  return lifetime.signal;
}

export async function duringClient<T>(
  mx: MatrixClient,
  client: QueryClient,
  request: (signal: AbortSignal) => Promise<T>,
  querySignal?: AbortSignal
) {
  if (isClientClosed(mx)) throw new ReminderApiError('cancelled');
  const { signal, cleanup } = combineAbortSignals(querySignal, clientLifetime(mx, client));
  try {
    return await request(signal);
  } finally {
    cleanup();
  }
}

async function probeRemindersIsolated(
  mx: MatrixClient,
  route: MindroomTransport,
  signal: AbortSignal
) {
  const { key, directOrigin } = route;
  if (!route.hasDirect || !directOrigin) return probeReminders(route, signal);

  // Keep probe failures out of shared direct health without bypassing hybrid sign-in failover.
  const matrixFallback: MindroomCarrier | undefined = route.hasMatrix
    ? { send: (path, init) => route.send(path, { ...init, carrier: 'matrix' }) }
    : undefined;
  const probeRoute = new MindroomTransport(
    key,
    directOrigin,
    clientSessions(mx, directOrigin),
    matrixFallback
  );
  const unbind = onClientClose(mx, () => probeRoute.dispose());
  try {
    return await probeReminders(probeRoute, signal);
  } finally {
    unbind();
    probeRoute.dispose();
  }
}

type ReminderAvailability = Awaited<ReturnType<typeof probeReminders>>;
const PROBE_STALE_TIME = 60_000;
const probeKey = (mx: MatrixClient, key: string) => [...clientKey(mx), key, 'probe'];
const backendGroup = (route: MindroomTransport) => route.directOrigin ?? '';

export function useRemindersRoute(candidates: readonly MindroomTransport[], errorRetryMs?: number) {
  return useRemindersRouteState(candidates, true, errorRetryMs);
}

function useRemindersRouteState(
  candidates: readonly MindroomTransport[],
  pinBackend: boolean,
  errorRetryMs = 30_000
) {
  const mx = useMatrixClient();
  const client = useContext(QueryClientContext) ?? fallbackClient;
  const eligible = client !== fallbackClient && !isClientClosed(mx) ? candidates : [];
  const cachedProbe = (route: MindroomTransport) =>
    client.getQueryState<ReminderAvailability>(probeKey(mx, route.key));
  // Pin for the MatrixClient lifetime so reminders don't migrate on transient errors (e.g. 503)
  // after probes expire. Fall through if the backend disappears or explicitly reports unsupported.
  const confirmedGroup = pinBackend ? confirmedBackends.get(mx) : undefined;
  const confirmedRoutes = eligible.filter((route) => backendGroup(route) === confirmedGroup);
  const confirmedUnsupported = confirmedRoutes.some((route) => {
    const state = cachedProbe(route);
    return state?.status === 'success' && state.data === 'unsupported';
  });
  const active = confirmedRoutes.length && !confirmedUnsupported ? confirmedRoutes : eligible;
  const hasCandidates = active.length > 0;
  useEffect(() => {
    if (hasCandidates) clientLifetime(mx, client);
  }, [mx, client, hasCandidates]);

  const states = active.map(cachedProbe);
  const seededOrigins = new Set<string>();
  const seeds = active.map(({ key, directOrigin }, index) => {
    if (!directOrigin || key === directOrigin || states[index] || seededOrigins.has(directOrigin))
      return undefined;
    seededOrigins.add(directOrigin);
    const directState = client.getQueryState<ReminderAvailability>(probeKey(mx, directOrigin));
    // Preserve a fresh positive answer as rooms load. A direct sign-in refusal says nothing
    // about the hybrid route, so that route must run its own probe instead.
    if (
      directState?.status === 'success' &&
      directState.data === 'available' &&
      Date.now() - directState.dataUpdatedAt < PROBE_STALE_TIME
    )
      return { initialData: directState.data, initialDataUpdatedAt: directState.dataUpdatedAt };
    return undefined;
  });
  const effectiveStates = states.map((state, index) => {
    const seed = seeds[index];
    return seed ? { status: 'success' as const, data: seed.initialData } : state;
  });
  const availableIndex = effectiveStates.findIndex(
    (state) => state?.status === 'success' && state.data === 'available'
  );
  const unsupportedGroupIndex = new Map<string, number>();
  active.forEach((route, index) => {
    const state = effectiveStates[index];
    const group = backendGroup(route);
    if (
      state?.status === 'success' &&
      state.data === 'unsupported' &&
      !unsupportedGroupIndex.has(group)
    )
      unsupportedGroupIndex.set(group, index);
  });
  const retainedAvailableIndex =
    availableIndex === -1
      ? active.findIndex(
          (route, index) =>
            effectiveStates[index]?.data === 'available' &&
            !unsupportedGroupIndex.has(backendGroup(route))
        )
      : -1;
  const retainedRoute = active[retainedAvailableIndex];
  const retainedAvailableGroup = retainedRoute && backendGroup(retainedRoute);
  let tryNext = availableIndex === -1;
  const results = useQueries(
    {
      queries: active.map((route, index) => {
        const group = backendGroup(route);
        let enabled: boolean;
        if (availableIndex !== -1) {
          enabled = index === availableIndex;
        } else if (retainedAvailableGroup !== undefined && group !== retainedAvailableGroup) {
          // A transient refetch error can try sibling carriers, not a different backend.
          enabled = false;
        } else if (unsupportedGroupIndex.has(group)) {
          // A definitive negative skips this backend's siblings, not other backends.
          enabled = tryNext && index === unsupportedGroupIndex.get(group);
        } else {
          enabled = tryNext;
          tryNext &&= effectiveStates[index]?.status === 'error';
        }
        return queryOptions({
          ...seeds[index],
          queryKey: probeKey(mx, route.key),
          queryFn: ({ signal }) =>
            duringClient(mx, client, (s) => probeRemindersIsolated(mx, route, s), signal),
          enabled: enabled && !isClientClosed(mx),
          staleTime: PROBE_STALE_TIME,
          retry: false,
          refetchOnWindowFocus: false,
          refetchOnReconnect: false,
          // An error can enable the next query even though the current result's data is unchanged.
          notifyOnChangeProps: ['data', 'status', 'fetchStatus', 'isEnabled'],
          refetchInterval: ({ state }) =>
            state.status === 'error' && !isClientClosed(mx) ? errorRetryMs : false,
        });
      }),
    },
    client
  );
  const resultUnsupportedGroups = new Set<string>();
  active.forEach((route, index) => {
    const result = results[index];
    if (result?.status === 'success' && result.data === 'unsupported')
      resultUnsupportedGroups.add(backendGroup(route));
  });
  // Retained availability or an unresolved backend outranks another backend's negative answer.
  const selected =
    [
      results.findIndex(({ status, data }) => status === 'success' && data === 'available'),
      results.findIndex(
        ({ data }, index) =>
          data === 'available' && !resultUnsupportedGroups.has(backendGroup(active[index]!))
      ),
      results.findIndex(
        ({ data }, index) =>
          data === undefined && !resultUnsupportedGroups.has(backendGroup(active[index]!))
      ),
      results.findIndex(({ status, data }) => status === 'success' && data === 'unsupported'),
      results.findIndex(({ data }) => data === 'unsupported'),
    ].find((index) => index !== -1) ?? 0;
  const availability = results[selected]?.data;
  const checking =
    hasCandidates &&
    availability === undefined &&
    results.some(({ isEnabled, isPending, isFetching }) => isEnabled && (isPending || isFetching));
  const route = active[selected];
  const selectedGroup = route && backendGroup(route);
  const rejectedConfirmation =
    confirmedGroup !== undefined && resultUnsupportedGroups.has(confirmedGroup);
  useEffect(() => {
    if (!pinBackend || isClientClosed(mx)) return;
    if (availability === 'available' && selectedGroup !== undefined)
      confirmedBackends.set(mx, selectedGroup);
    else if (rejectedConfirmation && confirmedBackends.get(mx) === confirmedGroup)
      confirmedBackends.delete(mx);
  }, [mx, pinBackend, availability, selectedGroup, rejectedConfirmation, confirmedGroup]);
  return { route, availability, checking };
}

export function useRemindersAvailability(transport?: MindroomTransport) {
  return useRemindersRouteState(transport ? [transport] : [], false).availability;
}

const selectReminders = ({ pages }: { pages: ReminderListResponse[] }) => {
  const items = new Map<string, ReminderPublic>();
  for (const page of pages)
    for (const item of page.items) {
      if (!items.has(item.reminder_id)) items.set(item.reminder_id, item);
    }
  return [...items.values()];
};

export function useRemindersList(transport: MindroomTransport | undefined, status: ReminderStatus) {
  const { mx, client, key, route } = useReminderQueryContext(transport);
  const query = useInfiniteQuery(
    {
      queryKey: [...key, 'list', status],
      queryFn: route
        ? ({ pageParam, signal }) =>
            duringClient(
              mx,
              client,
              (s) => listReminders(route, status, status === 'pending' ? 100 : 25, pageParam, s),
              signal
            )
        : skipToken,
      initialPageParam: undefined as string | undefined,
      getNextPageParam: ({ next_cursor }, _pages, _cursor, cursors) =>
        next_cursor !== null && !cursors.includes(next_cursor) ? next_cursor : undefined,
      select: selectReminders,
      retry: false,
      // The Activity badge and Pending view share the first fetch.
      staleTime: 30_000,
      refetchInterval: ({ state }) => {
        if (status !== 'pending' || isClientClosed(mx)) return false;
        const hasPending = state.data?.pages.some((page) => page.items.length > 0) ?? false;
        return hasPending ? 60_000 : false;
      },
    },
    client
  );
  return {
    items: query.data,
    error: query.error,
    isLoading: query.isLoading,
    isPaused: query.isPaused,
    isFetching: query.isFetching,
    isFetchingNextPage: query.isFetchingNextPage,
    hasNextPage: route !== undefined && query.hasNextPage,
    fetchNextPage: () =>
      route && !query.isFetching && query.hasNextPage
        ? query.fetchNextPage({ cancelRefetch: false })
        : undefined,
    refresh: () => (route ? query.refetch({ cancelRefetch: false }) : undefined),
  };
}

function useReminderMutation<T, V>(
  transport: MindroomTransport | undefined,
  action: string,
  operation: (route: MindroomTransport, input: V, signal: AbortSignal) => Promise<T>,
  id?: string
) {
  const { mx, client, key, route } = useReminderQueryContext(transport);
  const mutationKey = [...key, action, id];
  const mutation = useMutation(
    {
      mutationKey,
      retry: false,
      networkMode: 'always',
      mutationFn: (input: V) =>
        route
          ? duringClient(mx, client, (signal) => operation(route, input, signal))
          : Promise.reject(new ReminderApiError('unavailable')),
      onSettled: () => {
        if (!route || isClientClosed(mx)) return;
        const filters = { queryKey: [...key, 'list'] };
        void client.cancelQueries(filters).then(() => {
          if (!isClientClosed(mx)) void client.invalidateQueries(filters);
        });
      },
    },
    client
  );
  return { mutation, client, mutationKey, available: !!route };
}

export function useCreateReminder(route?: MindroomTransport) {
  return useReminderMutation(route, 'create', createReminder);
}

export function useUpdateReminder(route?: MindroomTransport) {
  return useReminderMutation(
    route,
    'update',
    (target, input: { original: ReminderPublic; changes: ReminderPatch }, signal) =>
      updateReminder(target, input.original, input.changes, signal)
  );
}

export function useCancelReminder(route: MindroomTransport, id: string) {
  const { mutation, client, mutationKey } = useReminderMutation(
    route,
    'cancel',
    cancelReminder,
    id
  );
  const filters = { mutationKey, exact: true };
  const cancelling = useIsMutating(filters, client) > 0;
  const cancel = () => (client.isMutating(filters) ? undefined : mutation.mutateAsync(id));
  return { cancel, cancelling };
}
