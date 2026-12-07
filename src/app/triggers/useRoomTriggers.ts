import { useCallback, useLayoutEffect, useRef } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { Room } from 'matrix-js-sdk';
import type { MindroomTransport } from '../computer/mindroomTransport';
import { useRoomMindroomServer } from '../computer/useRoomMindroomServer';
import { useMatrixClient } from '../matrix/hooks/useMatrixClient';
import {
  deleteRoomTrigger,
  fetchRoomTriggers,
  setRoomTriggerEnabled,
  type RoomTrigger,
} from './roomTriggersApi';
import {
  clientTriggerServer,
  clientTriggersOptions,
  invalidateTriggerQueries,
  isClientTriggersUnsupported,
  roomTriggersQueryKey,
  sidebarRoomTriggersQueryKey,
  triggerCacheOptions,
  useTriggerInvalidation,
} from './useClientTriggers';

const EMPTY: readonly RoomTrigger[] = [];

/** Reads the shared server cache, using the room endpoint only on older servers. */
export function useRoomTriggers(room: Room) {
  const mx = useMatrixClient();
  const queryClient = useQueryClient();
  const { transport, pending } = useRoomMindroomServer(mx, room.roomId);
  const joined = room.getMyMembership() === 'join';
  const enabled = joined && !pending && Boolean(transport);
  const direct = clientTriggerServer(mx, transport);
  const unsupported = direct !== undefined && isClientTriggersUnsupported(direct.key);
  const clientOptions = clientTriggersOptions(mx, direct);
  const clientQuery = useQuery({
    ...clientOptions,
    enabled: enabled && direct !== undefined && !unsupported,
  });
  // The aggregate query may have stale data after failure, or return to pending on a retry
  // without any data. Keep using the room endpoint until a direct answer arrives.
  const directFailed =
    clientQuery.isError || (clientQuery.errorUpdatedAt > 0 && clientQuery.data === undefined);
  const matrixFallback =
    transport?.hasMatrix === true && (directFailed || clientQuery.data === null);
  const useFallback =
    direct === undefined ||
    unsupported ||
    clientQuery.data === 'unsupported' ||
    directFailed ||
    matrixFallback;
  const roomQueryKey = roomTriggersQueryKey(
    mx,
    useFallback ? (transport?.key ?? '') : '',
    useFallback ? room.roomId : ''
  );
  const roomQuery = useQuery({
    ...triggerCacheOptions,
    queryKey: roomQueryKey,
    enabled: enabled && useFallback,
    // Show a completed sidebar answer for a Matrix-only room without waiting on its next fetch.
    // A hybrid room's interactive request may go to a different (direct) server.
    placeholderData:
      transport && !direct
        ? queryClient.getQueryData<RoomTrigger[] | null>(
            sidebarRoomTriggersQueryKey(mx, transport.key, room.roomId)
          )
        : undefined,
    queryFn: ({ signal }) =>
      transport
        ? fetchRoomTriggers(
            transport,
            room.roomId,
            signal,
            matrixFallback ? { carrier: 'matrix' } : undefined
          )
        : null,
  });
  useTriggerInvalidation(mx, enabled);

  const query = useFallback ? roomQuery : clientQuery;
  const { refetch: queryRefetch } = query;
  const refetchRef = useRef(enabled ? queryRefetch : undefined);
  useLayoutEffect(() => {
    refetchRef.current = enabled ? queryRefetch : undefined;
  }, [enabled, queryRefetch]);
  const refetch = useCallback(() => refetchRef.current?.() ?? Promise.resolve(), []);

  const mutate = async (fn: (route: MindroomTransport) => Promise<void>) => {
    if (!enabled || !transport) throw new Error('No MindRoom server available for this room.');
    await fn(transport);
    await invalidateTriggerQueries(queryClient, mx, {
      keys: direct ? [transport.key, direct.key] : [transport.key],
      dialogQueryKey: useFallback ? roomQueryKey : clientOptions.queryKey,
    });
  };

  const toggleTrigger = (triggerId: string, nextEnabled: boolean) =>
    mutate((route) => setRoomTriggerEnabled(route, room.roomId, triggerId, nextEnabled));

  const deleteTrigger = (triggerId: string) =>
    mutate((route) => deleteRoomTrigger(route, room.roomId, triggerId));

  const clientRooms = clientQuery.data;
  const rows = useFallback
    ? (roomQuery.data ??
      (clientRooms && clientRooms !== 'unsupported' ? clientRooms[room.roomId] : undefined))
    : clientRooms && clientRooms !== 'unsupported'
      ? (clientRooms[room.roomId] ?? EMPTY)
      : undefined;
  const loaded = enabled && rows != null;
  const triggersFetching = enabled && query.isFetching;
  const loading = joined && (pending || triggersFetching);
  return {
    triggers: loaded ? rows : EMPTY,
    triggersReady: !joined || (!pending && (!transport || (loaded && !query.isError))),
    triggersFetching,
    loading,
    loadFailed: loaded ? query.isError : !loading,
    refetch,
    toggleTrigger,
    deleteTrigger,
  };
}
