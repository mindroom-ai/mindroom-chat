import { createContext, useContext, useSyncExternalStore, type ReactNode } from 'react';
import type { MatrixClient } from 'matrix-js-sdk';
import { queryOptions, useQueries } from '@tanstack/react-query';
import { isRecord } from '../lib/isRecord';
import {
  pinnedMatrixTarget,
  readMindroomJson,
  responseTargetKeys,
  STATUS_READ_TIMEOUTS,
  type MindroomCarrierKind,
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
}>({ servers: [] });
export const usePersonalCodexAvailability = () => useContext(Availability);

function probeOptions(
  mx: MatrixClient,
  scope: number,
  route: MindroomTransport,
  carrier: MindroomCarrierKind,
  enabled = true
) {
  return queryOptions({
    // An HTTPS origin gets one probe, regardless of how many rooms advertise it.
    queryKey: [
      'personal-codex-available',
      scope,
      carrier,
      carrier === 'direct' ? route.directOrigin : route.key,
    ],
    enabled,
    queryFn: ({ signal }) =>
      route.withResponse(
        '/api/client/codex-usage/available',
        { method: 'GET', ...STATUS_READ_TIMEOUTS, background: true, signal, carrier },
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
    // A different room may now supply the HTTPS carrier. It is still the same pinned origin.
    structuralSharing: (previous, next) =>
      isRecord(previous) && isRecord(next) && previous.targetKey === next.targetKey
        ? previous
        : next,
    staleTime: 60_000,
    // Only negative or failed capability checks tick, only while the app is focused.
    // Reports have no connection to this cadence.
    refetchInterval: ({ state }) =>
      state.data === null || state.status === 'error' ? 60_000 : false,
    gcTime: 0,
    retry: carrier === 'matrix' ? 1 : false,
  });
}

export function PersonalCodexAvailability({ children }: { children: ReactNode }) {
  const mx = useMatrixClient();
  const scope = scopes.get(mx) ?? ++lastScope;
  scopes.set(mx, scope);
  const closed = useSyncExternalStore(
    (notify) => onClientClose(mx, notify),
    () => isClientDeactivated(mx)
  );
  const { candidates, discoveryPending } = useAccountMindroomTransports(!closed, true);
  const byOrigin = new Map<string, MindroomTransport>();
  const matrix = new Map<string, MindroomTransport>();
  for (const route of candidates) {
    const origin = route.directOrigin;
    if (origin?.startsWith('https:') && !byOrigin.has(origin)) byOrigin.set(origin, route);
    if (route.hasMatrix) matrix.set(route.key, route);
  }
  const direct = useQueries({
    queries: [...byOrigin.values()].map((route) => probeOptions(mx, scope, route, 'direct')),
  });
  const https = new Map([...byOrigin.keys()].map((origin, i) => [origin, direct[i]]));
  const matrixRoutes = [...matrix.values()];
  const encrypted = useQueries({
    queries: matrixRoutes.map((route) => {
      // Account discovery gives a hybrid an origin only if the peer published that trusted URL.
      // A negative HTTPS answer says nothing about the encrypted peer's support.
      const primary = route.directOrigin ? https.get(route.directOrigin) : undefined;
      return probeOptions(
        mx,
        scope,
        route,
        'matrix',
        !primary || (!primary.isPending && !primary.data)
      );
    }),
  });
  const probes = [...direct, ...encrypted];
  const servers = new Map<string, PersonalCodexServer>();
  if (!closed) {
    for (const { data } of direct) if (data) servers.set(data.label, data);
    encrypted.forEach(({ data }, i) => {
      const origin = matrixRoutes[i]?.directOrigin;
      if (data && !(origin && https.get(origin)?.data) && !servers.has(data.label))
        servers.set(data.label, data);
    });
  }
  return (
    <Availability
      value={{
        servers: [...servers.values()],
        pending:
          !closed && (discoveryPending || probes.some((probe) => !probe.data && probe.isFetching)),
        retry: () => {
          for (const probe of probes)
            if (probe.isEnabled) void probe.refetch({ cancelRefetch: false });
        },
      }}
    >
      {children}
    </Availability>
  );
}
