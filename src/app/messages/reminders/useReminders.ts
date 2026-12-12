import { useContext, useEffect } from 'react';
import {
  QueryClient,
  QueryClientContext,
  skipToken,
  useInfiniteQuery,
  useIsMutating,
  useMutation,
  useQuery,
} from '@tanstack/react-query';
import type { MatrixClient } from 'matrix-js-sdk';
import { clientSessions } from '../../computer/clientSessions';
import { MindroomTransport } from '../../computer/mindroomTransport';
import { combineAbortSignals } from '../../lib/combineAbortSignals';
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
const useReminderQueryContext = (route?: MindroomTransport) => {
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
function clientLifetime(mx: MatrixClient, client: QueryClient) {
  const controllers = lifetimes.get(mx) ?? new WeakMap<QueryClient, AbortController>();
  let lifetime = controllers.get(client);
  if (!lifetime) {
    const controller = new AbortController();
    controllers.set(client, controller);
    lifetimes.set(mx, controllers);
    onClientClose(mx, () => {
      // Also clean up cached lists and probes whose last observer has unmounted.
      const filters = { queryKey: clientKey(mx) };
      void client.cancelQueries(filters);
      controller.abort();
      client.removeQueries(filters);
    });
    lifetime = controller;
  }
  return lifetime.signal;
}

async function duringClient<T>(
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

  // Older servers can block reminder CORS while allowing other client routes. Share sign-in only.
  const directProbe = new MindroomTransport(key, directOrigin, clientSessions(mx, directOrigin));
  const unbind = onClientClose(mx, () => directProbe.dispose());
  try {
    return await probeReminders(directProbe, signal);
  } catch (error) {
    if (
      signal.aborted ||
      isClientClosed(mx) ||
      (error instanceof ReminderApiError && error.kind === 'cancelled')
    )
      throw error;
    if (route.hasMatrix) return probeReminders(route, signal, 'matrix');
    throw error;
  } finally {
    unbind();
    directProbe.dispose();
  }
}

export function useRemindersAvailability(transport?: MindroomTransport) {
  const { mx, client, key, route } = useReminderQueryContext(transport);
  const query = useQuery(
    {
      queryKey: [...key, 'probe'],
      queryFn: route
        ? ({ signal }) =>
            duringClient(mx, client, (s) => probeRemindersIsolated(mx, route, s), signal)
        : skipToken,
      staleTime: 60_000,
      retry: false,
      refetchOnWindowFocus: false,
      refetchOnReconnect: false,
      refetchInterval: ({ state }) =>
        state.status === 'error' && !isClientClosed(mx) ? 30_000 : false,
    },
    client
  );
  return route ? query.data : undefined;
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
