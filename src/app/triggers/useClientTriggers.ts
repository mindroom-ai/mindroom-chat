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
import { useRoomMindroomServerMap } from '../computer/useRoomMindroomServer';
import { matrixPeerKey } from '../lib/mindroomHttp';
import { MindroomServerError } from '../lib/mindroomRequestError';
import { useMatrixClient } from '../matrix/hooks/useMatrixClient';
import {
  MINDROOM_ACTIVE_RUNS_EVENT,
  readActiveRunsState,
} from '../matrix/protocol/activeRunsContract';
import { isMindroomAgentUserIdForViewer } from '../matrix/protocol/agentIdentity';
import { roomBoundRoster } from '../matrix/protocol/roomAgentTrust';
import { SILENT_SCHEDULE_TRIGGER_EVENT_TYPE } from '../matrix/protocol/silentScheduleRun';
import {
  SOURCE_KIND_KEY,
  REACTIVE_TRIGGER_ID_KEY,
  EXTERNAL_TRIGGER_ID_KEY,
} from '../matrix/protocol/triggerWake';
import {
  fetchClientTriggers,
  fetchRoomTriggers,
  type ClientTriggerRooms,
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

export const matrixTriggerRouter = (mx: MatrixClient, room: Room | null) => {
  const router = room && roomBoundRoster(room)?.boundUserId;
  const viewer = mx.getUserId();
  return room &&
    router &&
    viewer &&
    router !== viewer &&
    isMindroomAgentUserIdForViewer(router, viewer) &&
    room.getMember(viewer)?.membership === 'join' &&
    room.getMember(router)?.membership === 'join'
    ? router
    : undefined;
};

export const matrixTriggerKey = (router: string) => `matrix:triggers:${router}`;
const matrixTriggerQueryKey = (mx: MatrixClient, router: string) =>
  [CLIENT_TRIGGERS, matrixTriggerKey(router), triggerScope(mx)] as const;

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

// A partial list may omit rooms it could not check. Only an explicit [] means no triggers.
const matrixAggregateRows = (
  aggregate: ClientTriggerRooms | 'unsupported' | undefined,
  roomId: string
) =>
  aggregate && aggregate !== 'unsupported' && Object.hasOwn(aggregate, roomId)
    ? aggregate[roomId]
    : undefined;

export const cachedSidebarRoomTriggers = (
  queryClient: QueryClient,
  mx: MatrixClient,
  room: Room,
  routeKey: string
): RoomTriggerResult | undefined => {
  const local = queryClient.getQueryState<RoomTriggerResult | null>(
    sidebarRoomTriggersQueryKey(mx, routeKey, room.roomId)
  );
  const router = matrixTriggerRouter(mx, room);
  const list = router
    ? queryClient.getQueryState<ClientTriggerRooms | 'unsupported'>(
        matrixTriggerQueryKey(mx, router)
      )
    : undefined;
  const rows = matrixAggregateRows(list?.data, room.roomId);
  if (router && list && rows && (!local?.data || list.dataUpdatedAt > local.dataUpdatedAt))
    return { rows: [...rows], targetKey: matrixPeerKey(room.roomId, router) };
  return local?.data ?? undefined;
};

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
  const { serverByRoom, routesByServer } = useMemo(() => {
    const serverByRoom = new Map<string, MindroomTransport>();
    const routesByServer = new Map<MindroomTransport, MindroomTransport[]>();
    for (const [roomId, route] of allRoutes) {
      const server = clientTriggerServer(mx, route);
      if (!server) continue;
      serverByRoom.set(roomId, server);
      const rooms = routesByServer.get(server);
      if (rooms) rooms.push(route);
      else routesByServer.set(server, [route]);
    }
    return { serverByRoom, routesByServer };
  }, [mx, allRoutes]);
  const { routes, directServers } = useMemo(() => {
    if (!roomIds) return { routes: allRoutes, directServers: [...routesByServer.keys()] };
    const routes = new Map<string, MindroomTransport>();
    const direct = new Set<MindroomTransport>();
    for (const roomId of roomIds) {
      const route = allRoutes.get(roomId);
      if (route) routes.set(roomId, route);
      const server = serverByRoom.get(roomId);
      if (server) direct.add(server);
    }
    return { routes, directServers: [...direct] };
  }, [allRoutes, roomIds, routesByServer, serverByRoom]);
  useTriggerInvalidation(mx, watching);
  const directResults = useQueries({
    queries: directServers.map((server) => ({
      ...clientTriggersOptions(
        mx,
        server,
        () => routesByServer.get(server)?.every((route) => route.hasMatrixPeer) === true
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
  const matrixRooms = useMemo(
    () =>
      [...routes].flatMap(([roomId, route]) => {
        const direct = serverByRoom.get(roomId);
        return route.hasMatrix && (!direct || byServer.get(direct)?.failed)
          ? [{ roomId, route, router: matrixTriggerRouter(mx, mx.getRoom(roomId)) }]
          : [];
      }),
    [mx, routes, serverByRoom, byServer]
  );
  const groups = useMemo(() => {
    const groups = new Map<string, (typeof matrixRooms)[number]>();
    for (const entry of matrixRooms)
      if (entry.router && !groups.has(entry.router)) groups.set(entry.router, entry);
    return groups;
  }, [matrixRooms]);
  const aggregates = useQueries({
    queries: [...groups].map(([router, { roomId, route }]) => ({
      ...triggerCacheOptions,
      queryKey: matrixTriggerQueryKey(mx, router),
      enabled: watching,
      queryFn: async ({ signal }: { signal: AbortSignal }) => {
        const list = await fetchClientTriggers(
          route,
          signal,
          { carrier: 'matrix', background: true, targetKey: matrixPeerKey(roomId, router) },
          () => matrixTriggerRouter(mx, mx.getRoom(roomId)) === router
        );
        // Do not replace the last authenticated list with a failed response.
        if (list === null) throw new MindroomServerError('Could not load router triggers.', 0);
        return list;
      },
    })),
    combine: (results) =>
      results.map((result) => ({
        data: result.data,
        dataUpdatedAt: result.dataUpdatedAt,
        failed: clientTriggersFailed(result),
      })),
  });
  const byRouter = useMemo(
    () => new Map([...groups.keys()].map((router, i) => [router, aggregates[i]])),
    [groups, aggregates]
  );
  const matrixRows = useQueries({
    queries: matrixRooms.map(({ roomId, route, router }) => {
      const aggregate = router ? byRouter.get(router) : undefined;
      return {
        ...triggerCacheOptions,
        queryKey: sidebarRoomTriggersQueryKey(mx, route.key, roomId),
        enabled:
          watching &&
          (!router ||
            aggregate?.failed ||
            (aggregate?.data !== undefined && !matrixAggregateRows(aggregate.data, roomId))),
        queryFn: ({ signal }: { signal: AbortSignal }) =>
          fetchRoomTriggers(route, roomId, signal, { carrier: 'matrix', background: true }),
      };
    }),
    combine: (results) =>
      results.map(({ data, dataUpdatedAt }) => ({ rows: data?.rows, dataUpdatedAt })),
  });
  return useMemo(() => {
    const fallback = new Map(matrixRooms.map(({ roomId }, i) => [roomId, matrixRows[i]]));
    const triggers = new Map<string, readonly RoomTrigger[]>();
    for (const roomId of routes.keys()) {
      const direct = serverByRoom.get(roomId);
      const directResult = direct && byServer.get(direct);
      const rooms = directResult?.data;
      const directRows = rooms && rooms !== 'unsupported' ? rooms[roomId] : undefined;
      let rows = directRows;
      if (!direct || directResult?.failed) {
        // The authenticated list only speaks for rooms still bound to that router.
        const router = matrixTriggerRouter(mx, mx.getRoom(roomId));
        const aggregate = router ? byRouter.get(router) : undefined;
        const listed = matrixAggregateRows(aggregate?.data, roomId);
        const local = fallback.get(roomId);
        // After a failed refresh, do not let an older room result hide a newer list answer.
        const useLocal =
          !listed || (aggregate?.failed && (local?.dataUpdatedAt ?? 0) >= aggregate.dataUpdatedAt);
        rows = (useLocal ? local?.rows : undefined) ?? listed ?? directRows;
      }
      if (rows?.length) triggers.set(roomId, rows);
    }
    return triggers.size ? triggers : EMPTY_TRIGGERS;
  }, [mx, byServer, byRouter, serverByRoom, routes, matrixRooms, matrixRows]);
};
