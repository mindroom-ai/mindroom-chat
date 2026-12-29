import { useId } from 'react';
import { skipToken, useQuery } from '@tanstack/react-query';
import type { MatrixClient } from 'matrix-js-sdk';
import { isRoomId } from '../../lib/matrixIds';
import { useMatrixClient } from './useMatrixClient';

export const lookupRoomAlias = async (mx: MatrixClient, alias: string) => {
  try {
    const answer = await mx.getRoomIdForAlias(alias);
    if (!isRoomId(answer.room_id)) throw new Error('The directory did not return a room ID');
    return { answer };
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

/** A route shares its visit; a standalone preview gets a new lookup each time it mounts. */
export const useRoomAliasDirectory = (
  alias: string | undefined,
  visit?: string,
  enabled = true
) => {
  const mx = useMatrixClient();
  const preview = useId();
  return useQuery({
    ...(alias
      ? roomAliasDirectoryQuery(mx, visit ?? preview, alias)
      : { queryKey: directoryKey(visit ?? preview, undefined), queryFn: skipToken }),
    enabled: enabled && !!alias,
  });
};

export type RoomAliasDirectory = Pick<
  ReturnType<typeof useRoomAliasDirectory>,
  'data' | 'isPaused' | 'refetch'
>;
