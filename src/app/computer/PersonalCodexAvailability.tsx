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
import { usePersonalCodexTransports } from './useAccountMindroomTransports';

export type PersonalCodexServer = { route: MindroomTransport; targetKey: string; label: string };
const scopes = new WeakMap<MatrixClient, number>();
let lastScope = 0;
const UNSUPPORTED_CACHE_MS = 5 * 60_000;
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
    staleTime: ({ state }) => (state.data === null ? UNSUPPORTED_CACHE_MS : 60_000),
    // Only negative or failed capability checks tick while the app is focused.
    refetchInterval: ({ state }) =>
      state.data === null || state.status === 'error' ? UNSUPPORTED_CACHE_MS : false,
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
  const { directRoutes, matrixRoutes, discoveryPending } = usePersonalCodexTransports(!closed);
  const direct = useQueries({
    queries: directRoutes.map((route) => probeOptions(mx, scope, route, 'direct')),
  });
  const https = new Map(directRoutes.map((route, i) => [route.directOrigin, direct[i]]));
  const encrypted = useQueries({
    queries: matrixRoutes.map((route) => {
      // A hybrid origin here was explicitly published by its peers. Only wait for the
      // selected HTTPS probe or skip a known healthy overlap, never infer support from a URL.
      const primary = route.directOrigin ? https.get(route.directOrigin) : undefined;
      return probeOptions(
        mx,
        scope,
        route,
        'matrix',
        !primary || primary.isError || (!primary.isPending && !primary.data)
      );
    }),
  });
  const probes = [...direct, ...encrypted];
  const servers = new Map<string, PersonalCodexServer>();
  if (!closed) {
    // HTTPS recovery can stop a redundant Matrix probe, but must not hide a usable offer.
    for (const { data } of probes)
      if (data && !servers.has(data.label)) servers.set(data.label, data);
  }
  return (
    <Availability
      value={{
        servers: [...servers.values()],
        pending:
          !closed &&
          (discoveryPending || probes.some((probe) => !probe.isFetched && probe.isLoading)),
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
