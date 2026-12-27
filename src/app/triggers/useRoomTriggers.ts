import { useCallback, useLayoutEffect, useRef } from 'react';
import { MindroomServerError } from '../lib/mindroomRequestError';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { Room } from 'matrix-js-sdk';
import type { MindroomTransport } from '../computer/mindroomTransport';
import { useRoomMindroomServer } from '../computer/useRoomMindroomServer';
import { useMatrixClient } from '../matrix/hooks/useMatrixClient';
import {
  deleteRoomTrigger,
  fetchRoomTriggers,
  setRoomTriggerEnabled,
  type MatrixClientTriggers,
  type RoomTrigger,
  type RoomTriggerResult,
} from './roomTriggersApi';
import {
  acceptedMatrixRoomTriggers,
  clientTriggerServer,
  clientTriggersFailed,
  clientTriggersOptions,
  invalidateTriggerQueries,
  isClientTriggersUnsupported,
  matrixTriggerGroup,
  matrixTriggersQueryKey,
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
  const useFallback =
    direct === undefined ||
    unsupported ||
    clientQuery.data === 'unsupported' ||
    clientTriggersFailed(clientQuery) ||
    (transport?.hasMatrix === true && clientQuery.data === null);
  const roomQueryKey = roomTriggersQueryKey(
    mx,
    useFallback ? (transport?.key ?? '') : '',
    useFallback ? room.roomId : ''
  );
  const groupKey = transport?.hasMatrix
    ? matrixTriggerGroup(mx, room.roomId, transport).key
    : undefined;
  const matrixPlaceholder =
    transport && groupKey && joined && !direct
      ? acceptedMatrixRoomTriggers(
          mx,
          room.roomId,
          transport,
          groupKey,
          queryClient.getQueryData<MatrixClientTriggers>(matrixTriggersQueryKey(mx, groupKey))
        )
      : undefined;
  const roomQuery = useQuery({
    ...triggerCacheOptions,
    queryKey: roomQueryKey,
    enabled: enabled && useFallback,
    // Show a completed sidebar answer for a Matrix-only room without waiting on its next fetch.
    // A hybrid room's interactive request may go to a different (direct) server.
    placeholderData:
      transport && !direct
        ? (matrixPlaceholder ??
          queryClient.getQueryData<RoomTriggerResult | null>(
            sidebarRoomTriggersQueryKey(mx, transport.key, room.roomId)
          ))
        : undefined,
    queryFn: ({ signal }) => (transport ? fetchRoomTriggers(transport, room.roomId, signal) : null),
  });
  useTriggerInvalidation(mx, enabled);

  const query = useFallback ? roomQuery : clientQuery;
  const { refetch: queryRefetch } = query;
  const refetchRef = useRef(enabled ? queryRefetch : undefined);
  useLayoutEffect(() => {
    refetchRef.current = enabled ? queryRefetch : undefined;
  }, [enabled, queryRefetch]);
  const refetch = useCallback(() => refetchRef.current?.() ?? Promise.resolve(), []);

  const roomResult = useFallback ? roomQuery.data : undefined;
  const clientRooms = clientQuery.data;
  const clientRows =
    clientRooms && clientRooms !== 'unsupported' ? clientRooms[room.roomId] : undefined;
  const rows = roomResult?.rows ?? clientRows ?? (!useFallback && clientRooms ? EMPTY : undefined);
  // The row and its owner come from the same cached result, even during a failed refetch.
  const targetKey = roomResult ? roomResult.targetKey : direct?.directOrigin;

  const mutate = async (
    fn: (route: MindroomTransport) => Promise<void>,
    refreshOnError = false
  ) => {
    if (!enabled || !transport) throw new Error('No MindRoom server available for this room.');
    const refresh = () =>
      invalidateTriggerQueries(queryClient, mx, {
        keys: [transport.key, ...(direct ? [direct.key] : []), ...(groupKey ? [groupKey] : [])],
        dialogQueryKey: useFallback ? roomQueryKey : clientOptions.queryKey,
      });
    try {
      await fn(transport);
    } catch (error) {
      // A definite rejection can mean the trigger or its permissions changed.
      if (
        refreshOnError &&
        error instanceof MindroomServerError &&
        error.status >= 400 &&
        error.status < 500 &&
        error.status !== 408 &&
        error.status !== 429
      ) {
        void refresh().catch(() => undefined);
      }
      throw error;
    }
    await refresh();
  };

  const toggleTrigger = (triggerId: string, nextEnabled: boolean) =>
    mutate(
      (route) => setRoomTriggerEnabled(route, room.roomId, triggerId, nextEnabled, targetKey),
      true
    );

  const deleteTrigger = (triggerId: string) =>
    mutate((route) => deleteRoomTrigger(route, room.roomId, triggerId, targetKey));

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
