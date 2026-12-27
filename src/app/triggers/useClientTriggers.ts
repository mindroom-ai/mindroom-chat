import { useEffect, useMemo } from 'react';
import {
  queryOptions,
  useQueries,
  useQueryClient,
  type QueryClient,
  type QueryKey,
} from '@tanstack/react-query';
import {
  ClientEvent,
  MatrixEventEvent,
  RelationType,
  RoomEvent,
  RoomStateEvent,
  type IRoomTimelineData,
  type MatrixClient,
  type MatrixEvent,
  type Room,
  type RoomState,
} from 'matrix-js-sdk';
import { directMindroomTransport, type MindroomTransport } from '../computer/mindroomTransport';
import { matrixInstallation, useRoomMindroomServerMap } from '../computer/useRoomMindroomServer';
import { matrixPeerKey } from '../lib/mindroomHttp';
import { MatrixHttpDiscoveryError, MindroomServerError } from '../lib/mindroomRequestError';
import { joinedModelCandidates } from '../matrix/runtimeDeviceTrust';
import { useMatrixClient } from '../matrix/hooks/useMatrixClient';
import {
  MINDROOM_ACTIVE_RUNS_EVENT,
  readActiveRunsState,
} from '../matrix/protocol/activeRunsContract';
import { SILENT_SCHEDULE_TRIGGER_EVENT_TYPE } from '../matrix/protocol/silentScheduleRun';
import {
  SOURCE_KIND_KEY,
  REACTIVE_TRIGGER_ID_KEY,
  EXTERNAL_TRIGGER_ID_KEY,
} from '../matrix/protocol/triggerWake';
import {
  fetchClientTriggers,
  fetchMatrixClientTriggers,
  fetchRoomTriggers,
  type MatrixClientTriggers,
  type RoomTrigger,
  type RoomTriggerResult,
} from './roomTriggersApi';

const CLIENT_TRIGGERS = 'client-triggers';
const ROOM_TRIGGERS = 'room-triggers';
const scopes = new WeakMap<MatrixClient, number>();
let nextScope = 0;
const triggerScope = (mx: MatrixClient) => {
  let scope = scopes.get(mx);
  if (scope === undefined) {
    scope = ++nextScope;
    scopes.set(mx, scope);
  }
  return scope;
};

export const roomTriggersQueryKey = (mx: MatrixClient, apiUrl: string, roomId: string) =>
  [ROOM_TRIGGERS, apiUrl, triggerScope(mx), roomId] as const;

// Background discovery can wait its turn. A room dialog must never join that queued query.
export const sidebarRoomTriggersQueryKey = (mx: MatrixClient, key: string, roomId: string) =>
  [...roomTriggersQueryKey(mx, key, roomId), 'sidebar'] as const;

export const triggerCacheOptions = {
  staleTime: 30_000,
  gcTime: 10 * 60_000,
  retry: false,
} as const;
const unsupported = new Set<string>();
export const isClientTriggersUnsupported = (apiUrl: string) => unsupported.has(apiUrl);

// The direct origin has already passed room routing and transport eligibility checks.
export const clientTriggerServer = (mx: MatrixClient, transport?: MindroomTransport) =>
  directMindroomTransport(mx, transport?.directOrigin);

export const clientTriggersOptions = (
  mx: MatrixClient,
  transport?: MindroomTransport,
  hasFallback?: () => boolean
) => {
  const key = transport?.key ?? '';
  return queryOptions({
    ...triggerCacheOptions,
    queryKey: [CLIENT_TRIGGERS, key, triggerScope(mx)] as const,
    queryFn: async ({ signal }) => {
      if (!transport || unsupported.has(key)) return 'unsupported' as const;
      const result = await fetchClientTriggers(transport, signal, {
        skipDirectWhenDown: hasFallback?.(),
      });
      if (result === 'unsupported') unsupported.add(key);
      return result;
    },
  });
};

const matrixUnsupported = new WeakMap<MatrixClient, Set<string>>();

export const matrixTriggerGroup = (mx: MatrixClient, roomId: string, route: MindroomTransport) => {
  const room = mx.getRoom(roomId);
  const installation = matrixInstallation(mx, room, route.key);
  const candidates = room ? joinedModelCandidates(mx, room) : [];
  const router =
    installation.router && candidates.includes(installation.router)
      ? installation.router
      : undefined;
  return {
    key: `matrix:${router ? `bound:${router}` : installation.key}`,
    router,
    anchored: installation.anchored,
    candidates,
  };
};

export const matrixTriggersQueryKey = (mx: MatrixClient, groupKey: string) =>
  [CLIENT_TRIGGERS, groupKey, triggerScope(mx)] as const;

export const acceptedMatrixRoomTriggers = (
  mx: MatrixClient,
  roomId: string,
  route: MindroomTransport,
  groupKey: string,
  data: MatrixClientTriggers | 'unsupported' | null | undefined
): RoomTriggerResult | undefined => {
  if (!data || data === 'unsupported') return undefined;
  const { key, router, candidates } = matrixTriggerGroup(mx, roomId, route);
  const { agentUserId, rooms } = data;
  // For non-router groups, matching the key requires the same full candidate set.
  if (key !== groupKey || !candidates.includes(agentUserId) || (router && router !== agentUserId))
    return undefined;
  return { rows: rooms[roomId] ?? [], targetKey: matrixPeerKey(roomId, agentUserId) };
};

const matrixTriggersOptions = (
  mx: MatrixClient,
  key: string,
  roomId: string,
  route: MindroomTransport,
  router?: string
) =>
  queryOptions({
    ...triggerCacheOptions,
    queryKey: matrixTriggersQueryKey(mx, key),
    queryFn: async ({ signal }) => {
      if (matrixUnsupported.get(mx)?.has(key)) return 'unsupported' as const;
      const data = await fetchMatrixClientTriggers(
        route,
        signal,
        router && matrixPeerKey(roomId, router)
      );
      if (data === 'unsupported') {
        const keys = matrixUnsupported.get(mx) ?? new Set<string>();
        keys.add(key);
        matrixUnsupported.set(mx, keys);
      }
      return data;
    },
  });

const suppressMatrixFanout = (error: unknown) =>
  error instanceof MatrixHttpDiscoveryError ||
  (error instanceof MindroomServerError && (error.status === 429 || error.status === 503));

export const invalidateTriggerQueries = (
  queryClient: QueryClient,
  mx: MatrixClient,
  { keys = [], dialogQueryKey }: { keys?: readonly string[]; dialogQueryKey?: QueryKey } = {}
) => {
  const scope = triggerScope(mx);
  const invalidate = (include: (key: QueryKey) => boolean) =>
    queryClient.invalidateQueries({
      predicate: ({ queryKey }) => {
        const [kind, url, owner] = queryKey;
        return (
          (kind === CLIENT_TRIGGERS || kind === ROOM_TRIGGERS) &&
          owner === scope &&
          (keys.length === 0 || (typeof url === 'string' && keys.includes(url))) &&
          include(queryKey)
        );
      },
    });
  if (!dialogQueryKey) return invalidate(() => true);

  const usedByDialog = (key: QueryKey) =>
    key.length === dialogQueryKey.length && key.every((part, i) => part === dialogQueryKey[i]);
  // Invalidate shared caches, but don't leave the mutation pending on a paced sidebar query.
  void invalidate((key) => !usedByDialog(key));
  return invalidate(usedByDialog);
};

const isTriggerWake = (event: MatrixEvent): boolean => {
  const type = event.getType();
  if (type !== 'm.room.message' && type !== SILENT_SCHEDULE_TRIGGER_EVENT_TYPE) return false;
  if (event.isRelation(RelationType.Replace)) return false;
  const content = event.getContent<Record<string, unknown>>();
  const kind = content[SOURCE_KIND_KEY];
  return (
    kind === 'reactive_trigger' ||
    kind === 'external_trigger' ||
    REACTIVE_TRIGGER_ID_KEY in content ||
    EXTERNAL_TRIGGER_ID_KEY in content
  );
};

const runKeys = (room: Room): Set<string> =>
  new Set(
    readActiveRunsState(room).runs.map(({ agentId, threadId }) =>
      JSON.stringify([agentId, threadId])
    )
  );

const startInvalidator = (mx: MatrixClient) => {
  const caches = new Map<QueryClient, number>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const invalidate = () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      for (const queryClient of caches.keys()) void invalidateTriggerQueries(queryClient, mx);
    }, 250);
  };
  const encryptedLive = new WeakSet<MatrixEvent>();
  const onTimeline = (
    event: MatrixEvent,
    room?: Room,
    toStart?: boolean,
    removed?: boolean,
    data?: IRoomTimelineData
  ) => {
    if (removed) encryptedLive.delete(event);
    if (toStart || removed || data?.liveEvent === false || room?.getMyMembership() !== 'join')
      return;
    if (isTriggerWake(event)) invalidate();
    else if (event.getType() === 'm.room.encrypted' || event.isDecryptionFailure())
      encryptedLive.add(event);
  };
  const onDecrypted = (event: MatrixEvent) => {
    // A failed attempt may be retried when the room key arrives.
    if (event.isDecryptionFailure() || !encryptedLive.delete(event)) return;
    if (isTriggerWake(event)) invalidate();
  };
  const previousRuns = new WeakMap<Room, Set<string>>();
  const seedRoomRuns = (room: Room) => {
    if (room.getMyMembership() === 'join') previousRuns.set(room, runKeys(room));
    else previousRuns.delete(room);
  };
  for (const room of mx.getRooms()) seedRoomRuns(room);
  const onState = (event: MatrixEvent, state: RoomState) => {
    if (event.getType() !== MINDROOM_ACTIVE_RUNS_EVENT) return;
    const room = mx.getRoom(state.roomId);
    if (room?.getMyMembership() !== 'join') return;
    const next = runKeys(room);
    const previous = previousRuns.get(room);
    if (previous && [...previous].some((key) => !next.has(key))) invalidate();
    previousRuns.set(room, next);
  };
  const onMembership = (room: Room) => {
    seedRoomRuns(room);
    invalidate();
  };
  mx.on(RoomEvent.Timeline, onTimeline);
  mx.on(MatrixEventEvent.Decrypted, onDecrypted);
  mx.on(RoomStateEvent.Events, onState);
  mx.on(RoomEvent.MyMembership, onMembership);
  mx.on(ClientEvent.Room, seedRoomRuns);
  return {
    caches,
    dispose: () => {
      clearTimeout(timer);
      mx.removeListener(RoomEvent.Timeline, onTimeline);
      mx.removeListener(MatrixEventEvent.Decrypted, onDecrypted);
      mx.removeListener(RoomStateEvent.Events, onState);
      mx.removeListener(RoomEvent.MyMembership, onMembership);
      mx.removeListener(ClientEvent.Room, seedRoomRuns);
    },
  };
};

const liveClients = new WeakMap<MatrixClient, ReturnType<typeof startInvalidator>>();

export const useTriggerInvalidation = (mx: MatrixClient, enabled: boolean) => {
  const queryClient = useQueryClient();
  useEffect(() => {
    if (!enabled || typeof mx.on !== 'function') return undefined;
    const live = liveClients.get(mx) ?? startInvalidator(mx);
    liveClients.set(mx, live);
    live.caches.set(queryClient, (live.caches.get(queryClient) ?? 0) + 1);
    return () => {
      const count = live.caches.get(queryClient) ?? 0;
      if (count > 1) live.caches.set(queryClient, count - 1);
      else live.caches.delete(queryClient);
      if (live.caches.size > 0) return;
      live.dispose();
      liveClients.delete(mx);
    };
  }, [enabled, mx, queryClient]);
};

// Aggregate data can be stale after failure, or temporarily absent on a pending retry.
export const clientTriggersFailed = ({
  isError,
  errorUpdatedAt,
  data,
}: {
  isError: boolean;
  errorUpdatedAt: number;
  data: unknown;
}) => isError || (errorUpdatedAt > 0 && data === undefined);

const EMPTY_TRIGGERS: ReadonlyMap<string, readonly RoomTrigger[]> = new Map();

/** Watch each room's routed server, never trusting a response's room attribution on its own. */
export const useAllRoomTriggers = (
  enabled: boolean,
  roomIds?: readonly string[]
): ReadonlyMap<string, readonly RoomTrigger[]> => {
  const mx = useMatrixClient();
  const watching = enabled && roomIds?.length !== 0;
  // The aggregate key is shared, so cooldown eligibility must include every room on the origin.
  const emptyScope = roomIds?.length === 0 ? roomIds : undefined;
  const { routes: allRoutes } = useRoomMindroomServerMap(mx, watching, emptyScope);
  const { serverByRoom, roomsByServer, groupsByRoom } = useMemo(() => {
    type Group = Pick<ReturnType<typeof matrixTriggerGroup>, 'key' | 'router' | 'anchored'> & {
      rooms: Map<string, MindroomTransport>;
    };
    const serverByRoom = new Map<string, MindroomTransport>();
    const roomsByServer = new Map<MindroomTransport, string[]>();
    const groupsByRoom = new Map<string, Group>();
    const groups = new Map<string, Group>();
    for (const [roomId, route] of allRoutes) {
      const server = clientTriggerServer(mx, route);
      if (server) {
        serverByRoom.set(roomId, server);
        const rooms = roomsByServer.get(server);
        if (rooms) rooms.push(roomId);
        else roomsByServer.set(server, [roomId]);
      }
      if (route.hasMatrix) {
        const { key, router, anchored } = matrixTriggerGroup(mx, roomId, route);
        const group = groups.get(key) ?? { key, router, anchored, rooms: new Map() };
        group.rooms.set(roomId, route);
        groups.set(group.key, group);
        groupsByRoom.set(roomId, group);
      }
    }
    return { serverByRoom, roomsByServer, groupsByRoom };
  }, [mx, allRoutes]);
  const { routes, directServers } = useMemo(() => {
    if (!roomIds) return { routes: allRoutes, directServers: [...roomsByServer.keys()] };
    const routes = new Map<string, MindroomTransport>();
    const direct = new Set<MindroomTransport>();
    for (const roomId of roomIds) {
      const route = allRoutes.get(roomId);
      if (route) routes.set(roomId, route);
      const server = serverByRoom.get(roomId);
      if (server) direct.add(server);
    }
    return { routes, directServers: [...direct] };
  }, [allRoutes, roomIds, roomsByServer, serverByRoom]);
  useTriggerInvalidation(mx, watching);
  const directResults = useQueries({
    queries: directServers.map((server) => ({
      ...clientTriggersOptions(
        mx,
        server,
        () =>
          roomsByServer
            .get(server)
            ?.every((roomId) =>
              [...(groupsByRoom.get(roomId)?.rooms.values() ?? [])].some(
                (route) => route.hasMatrixPeer
              )
            ) === true
      ),
      enabled: watching,
    })),
    combine: (results) =>
      results.map((result) => ({
        data: result.data,
        failed: clientTriggersFailed(result) || result.data === null,
      })),
  });
  const byServer = useMemo(
    () => new Map(directServers.map((server, i) => [server, directResults[i]])),
    [directServers, directResults]
  );
  const matrixNeeded = useMemo(
    () =>
      new Set(
        [...routes.keys()].filter((roomId) => {
          const server = serverByRoom.get(roomId);
          return !server || byServer.get(server)?.failed === true;
        })
      ),
    [routes, serverByRoom, byServer]
  );
  const requestedGroups = useMemo(() => {
    const requested = new Map<NonNullable<ReturnType<typeof groupsByRoom.get>>, string[]>();
    for (const roomId of matrixNeeded) {
      const group = groupsByRoom.get(roomId);
      if (!group || group.rooms.size < 2) continue;
      const rooms = requested.get(group);
      if (rooms) rooms.push(roomId);
      else requested.set(group, [roomId]);
    }
    return requested;
  }, [groupsByRoom, matrixNeeded]);
  const aggregates = useQueries({
    queries: [...requestedGroups].map(([group, requested]) => {
      const rep =
        requested.find((id) => group.rooms.get(id)?.hasMatrixPeer) ??
        [...group.rooms].find(([, route]) => route.hasMatrixPeer)?.[0] ??
        requested[0]!;
      return {
        ...matrixTriggersOptions(mx, group.key, rep, group.rooms.get(rep)!, group.router),
        enabled: watching,
      };
    }),
    combine: (results) =>
      results.map((result) => ({
        data: result.data,
        failed: clientTriggersFailed(result),
        error: result.error,
      })),
  });
  const matrixRooms = useMemo(() => {
    const byGroup = new Map([...requestedGroups.keys()].map((group, i) => [group, aggregates[i]]));
    return [...routes]
      .filter(([, route]) => route.hasMatrix)
      .map(([roomId, route]) => {
        const group = groupsByRoom.get(roomId);
        const aggregate = group && byGroup.get(group);
        const accepted =
          group && !aggregate?.failed
            ? acceptedMatrixRoomTriggers(mx, roomId, route, group.key, aggregate?.data)
            : undefined;
        const fallback =
          !aggregate ||
          (!accepted &&
            (aggregate.failed || aggregate.data !== undefined) &&
            (group?.anchored || !suppressMatrixFanout(aggregate.error)));
        return { roomId, route, accepted, fallback };
      });
  }, [mx, routes, groupsByRoom, aggregates, requestedGroups]);
  const matrixRows = useQueries({
    queries: matrixRooms.map(({ roomId, route, fallback }) => ({
      ...triggerCacheOptions,
      queryKey: sidebarRoomTriggersQueryKey(mx, route.key, roomId),
      enabled: watching && matrixNeeded.has(roomId) && fallback,
      queryFn: ({ signal }: { signal: AbortSignal }) =>
        fetchRoomTriggers(route, roomId, signal, { carrier: 'matrix', background: true }),
    })),
    combine: (results) => results.map((result) => result.data),
  });
  return useMemo(() => {
    const fallback = new Map(
      matrixRooms.map(({ roomId, accepted }, i) => [roomId, accepted ?? matrixRows[i]])
    );
    const triggers = new Map<string, readonly RoomTrigger[]>();
    for (const roomId of routes.keys()) {
      const direct = serverByRoom.get(roomId);
      const directResult = direct && byServer.get(direct);
      const rooms = directResult?.data;
      const directRows = rooms && rooms !== 'unsupported' ? rooms[roomId] : undefined;
      const rows =
        !direct || directResult?.failed ? (fallback.get(roomId)?.rows ?? directRows) : directRows;
      if (rows?.length) triggers.set(roomId, rows);
    }
    return triggers.size ? triggers : EMPTY_TRIGGERS;
  }, [byServer, serverByRoom, routes, matrixRooms, matrixRows]);
};
