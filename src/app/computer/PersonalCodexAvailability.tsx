import {
  createContext,
  useCallback,
  useContext,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from 'react';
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
const CAPABILITY_RECHECK_MS = 5 * 60_000;
const Availability = createContext<{
  servers: PersonalCodexServer[];
  pending?: boolean;
  retry?: () => void;
  selectedLabel?: string;
  select: (label: string) => void;
}>({ servers: [], select: () => undefined });
export const usePersonalCodexAvailability = () => useContext(Availability);

function probeOptions(
  mx: MatrixClient,
  scope: number,
  route: MindroomTransport,
  carrier: MindroomCarrierKind
) {
  return queryOptions({
    // An HTTPS origin gets one probe, regardless of how many rooms advertise it.
    queryKey: [
      'personal-codex-available',
      scope,
      carrier,
      carrier === 'direct' ? route.directOrigin : route.key,
    ],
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
    staleTime: ({ state }) => (state.data === null ? CAPABILITY_RECHECK_MS : 60_000),
    // The backend can add or remove support on reload. Only capabilities tick while focused.
    refetchInterval: CAPABILITY_RECHECK_MS,
    gcTime: 0,
    retry: carrier === 'matrix' ? 1 : false,
  });
}

export function PersonalCodexAvailability({ children }: { children: ReactNode }) {
  const mx = useMatrixClient();
  const scope = scopes.get(mx) ?? ++lastScope;
  scopes.set(mx, scope);
  const [choice, setChoice] = useState<{ scope: number; label: string }>();
  const select = useCallback((label: string) => setChoice({ scope, label }), [scope]);
  const closed = useSyncExternalStore(
    (notify) => onClientClose(mx, notify),
    () => isClientDeactivated(mx)
  );
  const { directRoutes, matrixRoutes, discoveryPending } = usePersonalCodexTransports(!closed);
  // HTTPS origins and Matrix installations are independent, even when peers advertise that URL.
  const probes = useQueries({
    queries: [
      ...directRoutes.map((route) => probeOptions(mx, scope, route, 'direct')),
      ...matrixRoutes.map((route) => probeOptions(mx, scope, route, 'matrix')),
    ],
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
        selectedLabel: choice?.scope === scope ? choice.label : undefined,
        select,
        pending:
          !closed &&
          (discoveryPending || probes.some((probe) => !probe.isFetched && probe.isLoading)),
        retry: () => {
          for (const probe of probes) void probe.refetch({ cancelRefetch: false });
        },
      }}
    >
      {children}
    </Availability>
  );
}
