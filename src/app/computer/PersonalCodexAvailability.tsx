import { createContext, useContext, useSyncExternalStore, type ReactNode } from 'react';
import type { MatrixClient } from 'matrix-js-sdk';
import { useQueries } from '@tanstack/react-query';
import { isRecord } from '../lib/isRecord';
import {
  pinnedMatrixTarget,
  readMindroomJson,
  responseTargetKeys,
  STATUS_READ_TIMEOUTS,
} from '../lib/mindroomHttp';
import { isClientDeactivated, onClientClose } from '../matrix/client/closeClient';
import { useMatrixClient } from '../matrix/hooks/useMatrixClient';
import type { MindroomTransport } from './mindroomTransport';
import { useAccountMindroomTransports } from './useAccountMindroomTransports';

export type PersonalCodexServer = { route: MindroomTransport; targetKey: string; label: string };
const scopes = new WeakMap<MatrixClient, number>();
let lastScope = 0;
const Availability = createContext<{
  servers: PersonalCodexServer[];
  pending?: boolean;
  retry?: () => void;
}>({
  servers: [],
});
export const usePersonalCodexAvailability = () => useContext(Availability);

export function PersonalCodexAvailability({ children }: { children: ReactNode }) {
  const mx = useMatrixClient();
  const scope = scopes.get(mx) ?? ++lastScope;
  scopes.set(mx, scope);
  const closed = useSyncExternalStore(
    (notify) => onClientClose(mx, notify),
    () => isClientDeactivated(mx)
  );
  const { candidates, discoveryPending } = useAccountMindroomTransports(!closed, true);
  const distinct = new Map<string, MindroomTransport>();
  for (const route of candidates) {
    const key = route.directOrigin?.startsWith('https:') ? route.directOrigin : route.key;
    if (!distinct.has(key)) distinct.set(key, route);
  }
  const probes = useQueries({
    queries: [...distinct.values()].map((route) => ({
      queryKey: ['personal-codex-available', scope, route.key],
      queryFn: ({ signal }: { signal: AbortSignal }) =>
        route.withResponse(
          '/api/client/codex-usage/available',
          {
            method: 'GET',
            ...STATUS_READ_TIMEOUTS,
            background: true,
            signal,
            ...(route.directOrigin?.startsWith('https:') ? {} : { carrier: 'matrix' }),
          },
          async (response): Promise<PersonalCodexServer | null> => {
            if (response.status === 404 || response.status === 405) return null;
            if (!response.ok) throw new Error('Could not check personal Codex support');
            const body = await readMindroomJson(response);
            const targetKey = responseTargetKeys.get(response);
            if (!isRecord(body) || body.available !== true || !targetKey) return null;
            const peer = pinnedMatrixTarget(targetKey);
            if (!peer && (targetKey !== route.directOrigin || !targetKey.startsWith('https:')))
              return null;
            return { route, targetKey, label: peer?.agentUserId ?? targetKey };
          },
          () => !isClientDeactivated(mx)
        ),
      staleTime: 60_000,
      gcTime: 0,
      retry: 1,
    })),
  });
  const servers = new Map<string, PersonalCodexServer>();
  if (!closed) {
    for (const { data } of probes)
      if (data && !servers.has(data.label)) servers.set(data.label, data);
  }
  return (
    <Availability
      value={{
        servers: [...servers.values()],
        pending:
          !closed && (discoveryPending || probes.some((probe) => !probe.data && probe.isFetching)),
        retry: () => {
          for (const probe of probes) void probe.refetch({ cancelRefetch: false });
        },
      }}
    >
      {children}
    </Availability>
  );
}
