import { useEffect, useMemo, useSyncExternalStore } from 'react';
import {
  queryOptions,
  useQueries,
  useQueryClient,
  type UseQueryResult,
} from '@tanstack/react-query';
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
import { readMindroomJson, readMindroomResponse } from '../../lib/mindroomHttp';
import { MindroomServerError } from '../../lib/mindroomRequestError';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';
import { getMxIdServer, isUserId } from '../../matrix/matrix';
import { roomBoundRoster } from '../../matrix/protocol/roomAgentTrust';
import { isMindroomAgentUserIdForViewer } from '../../matrix/protocol/agentIdentity';
import {
  publishKnownMindroomAgents,
  getKnownMindroomAgents,
  subscribeAgentTrust,
} from '../../matrix/protocol/agentTrustStore';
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

type Roster = readonly string[] | 'unsupported' | 'denied';
const isDenied = (status: number) => status === 401 || status === 403;
const rosterKey = (mx: MatrixClient, viewerId: string) =>
  ['discoverable-mindroom-agents', clientScope(mx), viewerId] as const;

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
  background = false
) =>
  queryOptions<Roster>({
    // A hybrid route's foreground answer (including 404) must not stand in for its Matrix carrier.
    queryKey: [...rosterKey(mx, viewerId), route.key, background],
    staleTime: (query) => (query.state.data === 'unsupported' ? UNSUPPORTED_CACHE_MS : CACHE_MS),
    refetchInterval: (query) =>
      query.state.status === 'error' ||
      query.state.data === 'denied' ||
      (!background && query.state.data !== 'unsupported')
        ? CACHE_MS
        : UNSUPPORTED_CACHE_MS,
    gcTime: UNSUPPORTED_CACHE_MS,
    retry: false,
    queryFn: async ({ signal }) => {
      const roster = await readMindroomResponse<Roster | undefined>(
        route,
        '/api/client/agents',
        {
          method: 'GET',
          timeoutMs: 8000,
          redirect: 'error',
          signal,
          ...(background ? { carrier: 'matrix', background: true } : {}),
        },
        async (response) => {
          if (isDenied(response.status)) return 'denied';
          if (response.status === 404 || response.status === 405) return 'unsupported';
          return response.status === 200
            ? parseAgentIds(await readMindroomJson(response), viewerId)
            : undefined;
        }
      ).catch((error: unknown): 'denied' => {
        if (error instanceof MindroomServerError && isDenied(error.status)) return 'denied';
        throw error;
      });
      if (roster === undefined) throw new Error('MindRoom did not return a valid agent roster.');
      return roster;
    },
  });

const rosterResults = (results: UseQueryResult<Roster>[]) =>
  results.map(({ data, isError }) => ({
    // A refusal replaces stale IDs for this route; a transient error preserves its last answer.
    ids: typeof data === 'string' ? undefined : data,
    failed: isError || typeof data === 'string',
  }));

const useRosters = (
  mx: MatrixClient,
  viewerId: string | null,
  groups: readonly (readonly MindroomTransport[])[],
  background = false
) => {
  const client = useQueryClient();
  return useQueries<[Roster, Error][], ReturnType<typeof rosterResults>>({
    queries: viewerId
      ? groups.flatMap((routes) => {
          let tryNext = true;
          return routes.map((route) => {
            const options = rosterOptions(mx, viewerId, route, background);
            const state = client.getQueryState<Roster>(options.queryKey);
            // Equal peer sets avoid duplicate healthy probes, but a failed room does not
            // rule out its siblings. Keep refreshing any roster we already rely on.
            const enabled = tryNext || Array.isArray(state?.data);
            tryNext &&= state?.status === 'error' || typeof state?.data === 'string';
            return { ...options, enabled };
          });
        })
      : [],
    combine: rosterResults,
  });
};

const matrixInstallation = (
  mx: MatrixClient,
  viewerId: string,
  roomId: string,
  route: MindroomTransport
) => {
  const room = mx.getRoom(roomId);
  // Distinct bound routers can share an origin, and one router can have different carriers.
  const router = room && roomBoundRoster(room)?.boundUserId;
  const peers = room ? joinedModelCandidates(mx, room) : [];
  // A legacy room can elect any of its eligible peers. The HTTP fallback says nothing about them.
  const key = peers.length ? peers.sort().join('\0') : route.key;
  if (router && isMindroomAgentUserIdForViewer(router, viewerId))
    return { key: `bound:${router}\0${key}`, anchored: true };
  return { key, anchored: false };
};

/** The authenticated account's roster. The shell mounts it even when no room is selected. */
export const useDiscoverableMindroomAgents = (room?: Room): ReadonlySet<string> => {
  const roomId = room?.roomId;
  const mx = useMatrixClient();
  const viewerId = mx.getAccessToken() ? mx.getUserId() : null;
  const deploymentUrl = resolveComputerApiUrl(useClientConfig().mindroom?.computers?.apiUrl);
  const [preference] = useComputerServicePreference();
  const { urls } = useAgentServerDiscovery(!!viewerId); // Only exposes trusted origins once OpenID is bound.
  const { pending, transport: roomTransport } = useRoomMindroomServer(mx, roomId, !!viewerId);
  const roomMap = useRoomMindroomServerMap(mx, !!viewerId && !pending);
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
  const primaryResults = useRosters(
    mx,
    viewerId,
    primary.map((route) => [route])
  );
  const fallback = useMemo(() => {
    if (pending || !viewerId) return [];
    // A hybrid primary may have answered over Matrix, so only pure direct routes cover origins.
    const coveredOrigins = new Set(
      primary.flatMap(({ hasMatrix, directOrigin }, i) =>
        !hasMatrix && directOrigin && !primaryResults[i]?.failed ? [directOrigin] : []
      )
    );
    const foregroundKey =
      roomId && roomTransport?.hasMatrix && !primaryResults[0]?.failed
        ? matrixInstallation(mx, viewerId, roomId, roomTransport).key
        : undefined;
    const groups = new Map<string, MindroomTransport[]>();
    for (const [id, route] of roomMap) {
      if (!route.hasMatrix) continue;
      if (
        id === roomId &&
        roomTransport?.hasMatrix &&
        (!roomTransport.directOrigin || !primaryResults[0]?.failed)
      )
        continue;
      const { key, anchored } = matrixInstallation(mx, viewerId, id, route);
      // A legacy route can still use the direct answer. Once direct fails, dedup only Matrix peers.
      if (!anchored && route.directOrigin && coveredOrigins.has(route.directOrigin)) continue;
      if (key === foregroundKey) continue;
      const siblings = groups.get(key);
      if (siblings) siblings.push(route);
      else groups.set(key, [route]);
    }
    return [...groups.values()];
  }, [mx, viewerId, pending, roomId, roomTransport, roomMap, primary, primaryResults]);
  const fallbackResults = useRosters(mx, viewerId, fallback, true);
  const ids = useMemo(() => {
    const found = new Set<string>();
    for (const roster of [...primaryResults, ...fallbackResults]) {
      for (const id of roster.ids ?? []) found.add(id);
    }
    return found.size ? found : EMPTY;
  }, [primaryResults, fallbackResults]);
  useEffect(() => {
    if (viewerId) publishKnownMindroomAgents(mx, ids);
  }, [mx, viewerId, ids]);
  return ids;
};

export function DiscoverableMindroomAgentsFeature() {
  useDiscoverableMindroomAgents();
  return null;
}

export const useKnownMindroomAgents = (): ReadonlySet<string> => {
  const mx = useMatrixClient();
  const client = useQueryClient();
  const viewerId = mx.getAccessToken() ? mx.getUserId() : null;
  useEffect(() => {
    // Opening Invite should not wait for the shell's next refresh after a failed startup request.
    if (viewerId)
      void client.refetchQueries(
        {
          queryKey: rosterKey(mx, viewerId),
          type: 'active',
          predicate: (query) => query.isStale() || query.state.status === 'error',
        },
        { cancelRefetch: false }
      );
  }, [client, mx, viewerId]);
  const snapshot = () => getKnownMindroomAgents(viewerId) ?? EMPTY;
  return useSyncExternalStore(subscribeAgentTrust, snapshot, snapshot);
};
