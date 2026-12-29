import { useId } from 'react';
import { skipToken, useQuery } from '@tanstack/react-query';
import type { MatrixClient } from 'matrix-js-sdk';
import { isRoomId } from '../../lib/matrixIds';
import { boundDirectoryViaServers } from '../directoryViaServers';
import { useMatrixClient } from './useMatrixClient';

export const lookupRoomAlias = async (mx: MatrixClient, alias: string) => {
  try {
    const answer = await mx.getRoomIdForAlias(alias);
    if (!isRoomId(answer.room_id)) throw new Error('The directory did not return a room ID');
    return { answer: { ...answer, servers: boundDirectoryViaServers(answer.servers) } };
  } catch (error) {
    // A failed lookup is a displayable answer; keep it visible while Retry is in flight.
    return { error };
  }
};

const directoryKey = (visit: string, alias: string | undefined) =>
  ['room-alias', visit, alias] as const;

export const roomAliasDirectoryQuery = (mx: MatrixClient, visit: string, alias: string) => ({
  queryKey: directoryKey(visit, alias),
  queryFn: () => lookupRoomAlias(mx, alias),
  staleTime: Infinity,
});

/** A standalone preview gets a new lookup each time it mounts. */
export const useRoomAliasDirectory = (alias: string | undefined) => {
  const mx = useMatrixClient();
  const preview = useId();
  return useQuery(
    alias
      ? roomAliasDirectoryQuery(mx, preview, alias)
      : { queryKey: directoryKey(preview, undefined), queryFn: skipToken }
  );
};

export type RoomAliasDirectory = Pick<
  ReturnType<typeof useRoomAliasDirectory>,
  'data' | 'isPaused' | 'refetch'
>;
