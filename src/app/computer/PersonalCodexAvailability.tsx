import {
  createContext,
  useCallback,
  useContext,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from 'react';
import type { MatrixClient } from 'matrix-js-sdk';
import { queryOptions, useQueries, useQueryClient } from '@tanstack/react-query';
import { isRecord } from '../lib/isRecord';
import {
  pinnedMatrixTarget,
  readMindroomJson,
  responseTargetKeys,
  STATUS_READ_TIMEOUTS,
  type MindroomCarrierKind,
} from '../lib/mindroomHttp';
import { isClientDeactivated, onClientDeactivate } from '../matrix/client/closeClient';
import { useMatrixClient } from '../matrix/hooks/useMatrixClient';
import { PersonalCodexUsageAvailable } from '../usage/personalCodexUsageAvailable';
import type { MindroomTransport } from './mindroomTransport';
import { MAX_INSTALLATION_ROOMS } from './useRoomMindroomServer';
import { usePersonalCodexTransports } from './useAccountMindroomTransports';

export type PersonalCodexServer = { route: MindroomTransport; targetKey: string; label: string };
const scopes = new WeakMap<MatrixClient, number>();
let lastScope = 0;
const CAPABILITY_RECHECK_MS = 5 * 60_000;
const capabilityKey = (scope: number) => ['personal-codex-available', scope] as const;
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
  routes: readonly MindroomTransport[],
  carrier: MindroomCarrierKind,
  installationKey = routes[0]?.directOrigin
) {
  return queryOptions({
    queryKey: [...capabilityKey(scope), carrier, installationKey],
    queryFn: async ({ signal }) => {
      // A failed room doesn't rule out peers in its sibling rooms. Stop at the first answer.
      const candidates = routes.slice(0, MAX_INSTALLATION_ROOMS);
      for (const [index, route] of candidates.entries()) {
        try {
          return await route.withResponse(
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
          );
        } catch (error) {
          if (signal.aborted || isClientDeactivated(mx) || index === candidates.length - 1)
            throw error;
        }
      }
      return null;
    },
    staleTime: ({ state }) => (state.data === null ? CAPABILITY_RECHECK_MS : 60_000),
    // The backend can add or remove support on reload. Only capabilities tick while focused.
    refetchInterval: CAPABILITY_RECHECK_MS,
    gcTime: 0,
    retry: false,
  });
}

export function PersonalCodexAvailability({ children }: { children: ReactNode }) {
  const mx = useMatrixClient();
  const queryClient = useQueryClient();
  const scope = scopes.get(mx) ?? ++lastScope;
  scopes.set(mx, scope);
  const [choice, setChoice] = useState<{ scope: number; label: string }>();
  const select = useCallback((label: string) => setChoice({ scope, label }), [scope]);
  const deactivated = useSyncExternalStore(
    useCallback(
      (notify) =>
        onClientDeactivate(mx, () => {
          void queryClient.cancelQueries({ queryKey: capabilityKey(scope) });
          notify();
        }),
      [mx, queryClient, scope]
    ),
    () => isClientDeactivated(mx)
  );
  const { directRoutes, matrixGroups, discoveryPending } = usePersonalCodexTransports(!deactivated);
  // HTTPS origins and Matrix installations are independent, even when peers advertise that URL.
  const probes = useQueries({
    queries: deactivated
      ? []
      : [
          ...directRoutes.map((route) => probeOptions(mx, scope, [route], 'direct')),
          ...matrixGroups.map(([key, routes]) => probeOptions(mx, scope, routes, 'matrix', key)),
        ],
  });
  const servers = new Map<string, PersonalCodexServer>();
  const currentRoutes = new Set([...directRoutes, ...matrixGroups.flatMap(([, routes]) => routes)]);
  for (const { data } of probes)
    if (data && currentRoutes.has(data.route) && !servers.has(data.label))
      servers.set(data.label, data);
  return (
    <Availability
      value={{
        servers: [...servers.values()],
        selectedLabel: !deactivated && choice?.scope === scope ? choice.label : undefined,
        select,
        pending:
          !deactivated &&
          (discoveryPending || probes.some((probe) => !probe.isFetched && probe.isLoading)),
        retry: () => {
          for (const probe of probes) void probe.refetch({ cancelRefetch: false });
        },
      }}
    >
      <PersonalCodexUsageAvailable value={servers.size > 0}>{children}</PersonalCodexUsageAvailable>
    </Availability>
  );
}
