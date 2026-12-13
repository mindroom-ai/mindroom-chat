import { useCallback, useEffect, useMemo, useSyncExternalStore } from 'react';
import {
  queryOptions,
  useQueries,
  useQueryClient,
  type Query,
  type UseQueryResult,
} from '@tanstack/react-query';
import type { MatrixClient, Room } from 'matrix-js-sdk';
import { resolveComputerApiUrl } from './api';
import { useComputerServicePreference } from './computerServiceSettings';
import { directMindroomTransport, type MindroomTransport } from './mindroomTransport';
import { useAgentServerDiscovery } from './useAgentServers';
import { useRoomMindroomServer, useRoomMindroomServerMap } from './useRoomMindroomServer';
import { useClientConfig } from '../config/useClientConfig';
import { isRecord } from '../lib/isRecord';
import { readMindroomJson, readMindroomResponse, STATUS_READ_TIMEOUTS } from '../lib/mindroomHttp';
import { MindroomServerError } from '../lib/mindroomRequestError';
import { useMatrixClient } from '../matrix/hooks/useMatrixClient';
import { getMxIdServer, isUserId } from '../matrix/matrix';
import { roomBoundRoster } from '../matrix/protocol/roomAgentTrust';
import { isMindroomAgentUserIdForViewer } from '../matrix/protocol/agentIdentity';
import {
  publishKnownMindroomAgents,
  getKnownMindroomAgents,
  subscribeKnownMindroomAgents,
} from '../matrix/protocol/agentTrustStore';
import { joinedModelCandidates } from '../matrix/runtimeDeviceTrust';

const EMPTY: ReadonlySet<string> = new Set();
const CACHE_MS = 30_000;
const UNSUPPORTED_CACHE_MS = 5 * 60_000;
const MAX_STALE_ROSTER_MS = UNSUPPORTED_CACHE_MS * 2;
const foregroundRooms = new WeakMap<
  MatrixClient,
  { rooms: { room: Room }[]; listeners: Set<() => void> }
>();
const backgroundProbes = new WeakMap<Query, AbortSignal>();
const foregroundFor = (mx: MatrixClient) => {
  let stack = foregroundRooms.get(mx);
  if (!stack) {
    stack = { rooms: [], listeners: new Set() };
    foregroundRooms.set(mx, stack);
  }
  return stack;
};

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
const rosterRouteKey = (
  mx: MatrixClient,
  viewerId: string,
  route: MindroomTransport,
  matrix: boolean
) => [...rosterKey(mx, viewerId), route.key, matrix] as const;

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
  matrix: boolean,
  background: boolean,
  hasRosterBehind: boolean,
  hasFallback: () => boolean
) =>
  queryOptions<Roster>({
    // Keep a room's last Matrix answer when it moves between foreground and background.
    queryKey: rosterRouteKey(mx, viewerId, route, matrix),
    staleTime: (query) => (query.state.data === 'unsupported' ? UNSUPPORTED_CACHE_MS : CACHE_MS),
    refetchInterval: (query) =>
      query.state.data === 'unsupported' ||
      (query.state.status === 'error' || query.state.data === 'denied'
        ? hasRosterBehind
        : background)
        ? UNSUPPORTED_CACHE_MS
        : CACHE_MS,
    gcTime: UNSUPPORTED_CACHE_MS,
    retry: false,
    queryFn: async ({ client, queryKey, signal }) => {
      const probe = background ? client.getQueryCache().find({ queryKey, exact: true }) : undefined;
      if (probe) backgroundProbes.set(probe, signal);
      const roster = await readMindroomResponse<Roster | undefined>(
        route,
        '/api/client/agents',
        {
          method: 'GET',
          ...STATUS_READ_TIMEOUTS,
          redirect: 'error',
          signal,
          skipDirectWhenDown: hasFallback(),
          ...(matrix ? { carrier: 'matrix', background } : {}),
        },
        async (response) => {
          if (isDenied(response.status)) return 'denied';
          if (response.status === 404 || response.status === 405) return 'unsupported';
          return response.status === 200
            ? parseAgentIds(await readMindroomJson(response), viewerId)
            : undefined;
        }
      )
        .catch((error: unknown): 'denied' => {
          if (error instanceof MindroomServerError && isDenied(error.status)) return 'denied';
          throw error;
        })
        .finally(() => {
          if (probe && backgroundProbes.get(probe) === signal) backgroundProbes.delete(probe);
        });
      if (roster === undefined) throw new Error('MindRoom did not return a valid agent roster.');
      return roster;
    },
  });

type RosterState = Pick<
  Query<Roster>['state'],
  'data' | 'status' | 'dataUpdatedAt' | 'errorUpdatedAt'
>;

const hasUsableRoster = (
  state: RosterState | undefined
): state is RosterState & { data: readonly string[] } =>
  Array.isArray(state?.data) &&
  // A refetch error keeps the data and its timestamp but updates errorUpdatedAt.
  (state.status !== 'error' ||
    (state.dataUpdatedAt > 0 && state.errorUpdatedAt - state.dataUpdatedAt <= MAX_STALE_ROSTER_MS));

const rosterResults = (results: UseQueryResult<Roster>[]) =>
  results.map((result) => ({
    ids: hasUsableRoster(result) ? result.data : undefined,
    failed: result.isError || typeof result.data === 'string',
  }));

const useRosters = (
  mx: MatrixClient,
  viewerId: string | null,
  groups: readonly (readonly MindroomTransport[])[],
  {
    matrix = false,
    foreground,
    pending = false,
    alternatives,
  }: {
    matrix?: boolean;
    foreground?: MindroomTransport;
    pending?: boolean;
    alternatives?: readonly MindroomTransport[];
  }
) => {
  const client = useQueryClient();
  return useQueries<[Roster, Error][], ReturnType<typeof rosterResults>>({
    queries: viewerId
      ? groups.flatMap((routes) => {
          const states = routes.map((route) =>
            client.getQueryState<Roster>(rosterRouteKey(mx, viewerId, route, matrix))
          );
          const lastRoster = states.findLastIndex(hasUsableRoster);
          let tryNext = true;
          return routes.map((route, index) => {
            const state = states[index];
            const options = rosterOptions(
              mx,
              viewerId,
              route,
              matrix,
              matrix && route !== foreground,
              index < lastRoster,
              () =>
                !route.hasMatrix &&
                !!route.directOrigin &&
                (alternatives?.some(
                  (other) => other.directOrigin === route.directOrigin && other.hasMatrixPeer
                ) ??
                  false)
            );
            // Equal peer sets avoid duplicate healthy probes, but a failed room does not
            // rule out its siblings. Keep refreshing any roster we already rely on.
            const enabled = tryNext || hasUsableRoster(state);
            tryNext &&= state?.status === 'error' || typeof state?.data === 'string';
            return { ...options, enabled: !pending && enabled };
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
  const client = useQueryClient();
  const viewerId = mx.getAccessToken() ? mx.getUserId() : null;
  const deploymentUrl = resolveComputerApiUrl(useClientConfig().mindroom?.computers?.apiUrl);
  const [preference] = useComputerServicePreference();
  const { urls } = useAgentServerDiscovery(!!viewerId); // Only exposes trusted origins once OpenID is bound.
  const { pending, transport: roomTransport } = useRoomMindroomServer(mx, roomId, !!viewerId);
  const { routes: roomMap } = useRoomMindroomServerMap(mx, !!viewerId);
  const primary = useMemo(() => {
    const routes: MindroomTransport[] = [];
    for (const url of new Set([
      ...(!pending && roomTransport?.directOrigin ? [roomTransport.directOrigin] : []),
      deploymentUrl,
      resolveComputerApiUrl(preference ?? undefined),
      ...urls,
    ])) {
      const route = directMindroomTransport(mx, url);
      if (route) routes.push(route);
    }
    return routes;
  }, [mx, deploymentUrl, preference, urls, pending, roomTransport]);
  const alternatives = useMemo(() => [...roomMap.values()], [roomMap]);
  // Wait for routing before sending Direct, without dropping its cached roster in the meantime.
  const primaryResults = useRosters(
    mx,
    viewerId,
    primary.map((route) => [route]),
    { pending, alternatives }
  );
  const foreground = !pending && roomTransport?.hasMatrix ? roomTransport : undefined;
  const matrixGroups = useMemo(() => {
    if (!viewerId) return [];
    const coveredOrigins = new Set(
      primary.flatMap(({ directOrigin }, i) =>
        directOrigin && !primaryResults[i]?.failed ? [directOrigin] : []
      )
    );
    const groups = new Map<string, MindroomTransport[]>();
    // Probe the open Invite room first, even if direct HTTP or an equivalent room answered.
    if (roomId && foreground) {
      groups.set(matrixInstallation(mx, viewerId, roomId, foreground).key, [foreground]);
    }
    for (const [id, route] of roomMap) {
      if (!route.hasMatrix || (id === roomId && foreground)) continue;
      const { key, anchored } = matrixInstallation(mx, viewerId, id, route);
      // A legacy route can still use the direct answer. Once direct fails, dedup only Matrix peers.
      if (!anchored && route.directOrigin && coveredOrigins.has(route.directOrigin)) {
        // Keep a roster discovered by Invite until this route replaces it or goes away.
        const cached = client.getQueryData<Roster>(rosterRouteKey(mx, viewerId, route, true));
        if (!Array.isArray(cached) || cached.length === 0) continue;
      }
      const siblings = groups.get(key);
      if (siblings) siblings.push(route);
      else groups.set(key, [route]);
    }
    return [...groups.values()].map((routes) =>
      routes.sort(
        (a, b) =>
          // Keep Invite first; otherwise prefer a warm peer over a new discovery attempt.
          Number(b === foreground) - Number(a === foreground) ||
          Number(b.hasMatrixPeer) - Number(a.hasMatrixPeer)
      )
    );
  }, [mx, client, viewerId, roomId, foreground, roomMap, primary, primaryResults]);
  const matrixResults = useRosters(mx, viewerId, matrixGroups, { matrix: true, foreground });
  useEffect(() => {
    if (!viewerId || !foreground) return;
    const filters = { queryKey: rosterRouteKey(mx, viewerId, foreground, true), exact: true };
    const query = client.getQueryCache().find(filters);
    if (!query || backgroundProbes.get(query)?.aborted !== false) return;
    // TanStack deduplicates an initial fetch even with cancelRefetch. Cancel it explicitly first.
    if (query.state.data === undefined) void client.cancelQueries(filters);
    void client.refetchQueries(filters, { cancelRefetch: true });
  }, [client, mx, viewerId, foreground]);
  const ids = useMemo(() => {
    const found = new Set<string>();
    for (const roster of [...primaryResults, ...matrixResults]) {
      for (const id of roster.ids ?? []) found.add(id);
    }
    return found.size ? found : EMPTY;
  }, [primaryResults, matrixResults]);
  useEffect(() => {
    if (viewerId) publishKnownMindroomAgents(mx, ids);
  }, [mx, viewerId, ids]);
  return ids;
};

export function DiscoverableMindroomAgentsFeature() {
  const stack = foregroundFor(useMatrixClient());
  const subscribe = useCallback(
    (listener: () => void) => {
      stack.listeners.add(listener);
      return () => stack.listeners.delete(listener);
    },
    [stack]
  );
  const snapshot = () => stack.rooms.at(-1)?.room;
  const room = useSyncExternalStore(subscribe, snapshot, snapshot);
  useDiscoverableMindroomAgents(room);
  return null;
}

export const useKnownMindroomAgents = (room?: Room): ReadonlySet<string> => {
  const mx = useMatrixClient();
  const client = useQueryClient();
  const viewerId = mx.getAccessToken() ? mx.getUserId() : null;
  useEffect(() => {
    if (!room) return undefined;
    const { rooms, listeners } = foregroundFor(mx);
    const entry = { room };
    rooms.push(entry);
    listeners.forEach((listener) => listener());
    return () => {
      rooms.splice(rooms.indexOf(entry), 1);
      listeners.forEach((listener) => listener());
    };
  }, [mx, room]);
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
  // Invite uses the same freshness-filtered roster that discovery publishes for trust.
  const snapshot = () => getKnownMindroomAgents(viewerId) ?? EMPTY;
  return useSyncExternalStore(subscribeKnownMindroomAgents, snapshot, snapshot);
};
