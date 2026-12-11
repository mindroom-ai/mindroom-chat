import { useMemo } from 'react';
import { queryOptions, useQueries, type UseQueryResult } from '@tanstack/react-query';
import type { MatrixClient, Room } from 'matrix-js-sdk';
import { resolveComputerApiUrl } from '../../computer/api';
import { useComputerServicePreference } from '../../computer/computerServiceSettings';
import { directMindroomTransport, type MindroomTransport } from '../../computer/mindroomTransport';
import { useAgentServerDiscovery } from '../../computer/useAgentServers';
import {
  useRoomMindroomServer,
  useRoomMindroomServerMap,
} from '../../computer/useRoomMindroomServer';
import { useClientConfig } from '../../config/useClientConfig';
import { isRecord } from '../../lib/isRecord';
import {
  readMindroomJson,
  readMindroomResponse,
  STATUS_READ_TIMEOUTS,
} from '../../lib/mindroomHttp';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';
import { getMxIdServer, isUserId } from '../../matrix/matrix';
import { roomBoundRoster } from '../../matrix/protocol/agentRoomState';
import { joinedModelCandidates } from '../../matrix/runtimeDeviceTrust';

const EMPTY: ReadonlySet<string> = new Set();
const CACHE_MS = 30_000;
const UNSUPPORTED_CACHE_MS = 5 * 60_000;
const clientScopes = new WeakMap<MatrixClient, number>();
let nextScope = 0;
const clientScope = (mx: MatrixClient) => {
  const existing = clientScopes.get(mx);
  if (existing !== undefined) return existing;
  const scope = ++nextScope;
  clientScopes.set(mx, scope);
  return scope;
};

type Roster = readonly string[] | 'unsupported';

const parseAgentIds = (body: unknown, viewerId: string): readonly string[] | undefined => {
  if (!isRecord(body) || !Array.isArray(body.agents)) return undefined;
  const server = getMxIdServer(viewerId);
  return body.agents.flatMap((item: unknown) => {
    if (!isRecord(item) || (item.kind !== 'agent' && item.kind !== 'team')) return [];
    const id = item.user_id;
    return typeof id === 'string' && isUserId(id) && getMxIdServer(id) === server ? [id] : [];
  });
};

const rosterOptions = (
  mx: MatrixClient,
  viewerId: string,
  route: MindroomTransport,
  background: boolean,
  hasFallback: () => boolean
) =>
  queryOptions<Roster>({
    // A hybrid route's foreground answer (including 404) must not stand in for its Matrix carrier.
    queryKey: ['discoverable-mindroom-agents', clientScope(mx), viewerId, route.key, background],
    staleTime: (query) => (query.state.data === 'unsupported' ? UNSUPPORTED_CACHE_MS : CACHE_MS),
    gcTime: UNSUPPORTED_CACHE_MS,
    retry: false,
    queryFn: async ({ signal }) => {
      const roster = await readMindroomResponse<Roster | undefined>(
        route,
        '/api/client/agents',
        {
          method: 'GET',
          ...STATUS_READ_TIMEOUTS,
          redirect: 'error',
          signal,
          skipDirectWhenDown: hasFallback(),
          ...(background ? { carrier: 'matrix', background: true } : {}),
        },
        async (response) => {
          if (response.status === 404 || response.status === 405) return 'unsupported';
          return response.status === 200
            ? parseAgentIds(await readMindroomJson(response), viewerId)
            : undefined;
        }
      );
      if (roster === undefined) throw new Error('MindRoom did not return a valid agent roster.');
      return roster;
    },
  });

const rosterResults = (results: UseQueryResult<Roster>[]) =>
  results.map(({ data, isError }) => ({
    ids: isError || data === 'unsupported' ? undefined : data,
    failed: isError || data === 'unsupported',
  }));

const useRosters = (
  mx: MatrixClient,
  viewerId: string | null,
  routes: readonly MindroomTransport[],
  background = false,
  alternatives?: readonly MindroomTransport[]
) =>
  useQueries<[Roster, Error][], ReturnType<typeof rosterResults>>({
    queries: viewerId
      ? routes.map((route) =>
          rosterOptions(
            mx,
            viewerId,
            route,
            background,
            () =>
              !route.hasMatrix &&
              !!route.directOrigin &&
              (alternatives?.some(
                (other) => other.directOrigin === route.directOrigin && other.hasMatrixPeer
              ) ??
                false)
          )
        )
      : [],
    combine: rosterResults,
  });

const installationKey = (
  mx: MatrixClient,
  viewerId: string,
  roomId: string,
  route: MindroomTransport
) => {
  const room = mx.getRoom(roomId);
  if (!room) return route.directOrigin ?? route.key;
  // Distinct bound routers can share a deployment fallback origin.
  const router = roomBoundRoster(room)?.boundUserId;
  if (router && getMxIdServer(router) === getMxIdServer(viewerId)) return router;
  // Legacy rooms without a direct origin use the same-homeserver Matrix HTTP peer candidates.
  return route.directOrigin ?? joinedModelCandidates(mx, room).sort()[0] ?? route.key;
};

/** Viewer-authenticated instance rosters for the invite picker's display, not room trust or grants. */
export const useDiscoverableMindroomAgents = ({ roomId }: Room): ReadonlySet<string> => {
  const mx = useMatrixClient();
  const viewerId = mx.getUserId();
  const deploymentUrl = resolveComputerApiUrl(useClientConfig().mindroom?.computers?.apiUrl);
  const [preference] = useComputerServicePreference();
  const { urls } = useAgentServerDiscovery(); // Only exposes trusted origins once OpenID is bound.
  const { pending, transport: roomTransport } = useRoomMindroomServer(mx, roomId);
  const roomMap = useRoomMindroomServerMap(mx, true);
  const primary = useMemo(() => {
    const routes: MindroomTransport[] = [];
    if (!pending && roomTransport) routes.push(roomTransport);
    for (const url of new Set([
      deploymentUrl,
      resolveComputerApiUrl(preference ?? undefined),
      ...urls,
    ])) {
      // Let the foreground room route cover this origin once discovery settles.
      if (url === roomTransport?.directOrigin) continue;
      const route = directMindroomTransport(mx, url);
      if (route) routes.push(route);
    }
    return routes;
  }, [mx, deploymentUrl, preference, urls, pending, roomTransport]);
  const alternatives = useMemo(() => [...roomMap.values()], [roomMap]);
  // Wait for routing so a boot-time direct query cannot get ahead of its Matrix fallback.
  const primaryResults = useRosters(mx, pending ? null : viewerId, primary, false, alternatives);
  const fallback = useMemo(() => {
    if (pending || !viewerId) return [];
    // A hybrid primary may have answered over Matrix, so only pure direct routes cover origins.
    const coveredOrigins = new Set(
      primary.flatMap(({ hasMatrix, directOrigin }, i) =>
        !hasMatrix && directOrigin && !primaryResults[i]?.failed ? [directOrigin] : []
      )
    );
    const installations = new Set<string>();
    if (roomTransport?.hasMatrix && !primaryResults[0]?.failed) {
      installations.add(installationKey(mx, viewerId, roomId, roomTransport));
    }
    const routes = new Map<string, MindroomTransport>();
    for (const [id, route] of roomMap) {
      if (!route.hasMatrix) continue;
      if (
        id === roomId &&
        roomTransport?.hasMatrix &&
        (!roomTransport.directOrigin || !primaryResults[0]?.failed)
      )
        continue;
      if (route.directOrigin && coveredOrigins.has(route.directOrigin)) continue;
      const key = installationKey(mx, viewerId, id, route);
      if (installations.has(key)) continue;
      const current = routes.get(key);
      // The direct aggregate can skip this origin during cooldown if a warm peer is available.
      if (!current || (route.hasMatrixPeer && !current.hasMatrixPeer)) routes.set(key, route);
    }
    return [...routes.values()];
  }, [mx, viewerId, pending, roomId, roomTransport, roomMap, primary, primaryResults]);
  const fallbackResults = useRosters(mx, viewerId, fallback, true);
  return useMemo(() => {
    const ids = new Set<string>();
    for (const roster of [...primaryResults, ...fallbackResults]) {
      for (const id of roster.ids ?? []) ids.add(id);
    }
    return ids.size ? ids : EMPTY;
  }, [primaryResults, fallbackResults]);
};
