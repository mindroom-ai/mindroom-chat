import { skipToken, useQuery } from '@tanstack/react-query';
import type { MatrixClient } from 'matrix-js-sdk';
import { isRoomId } from '../../lib/matrixIds';
import { useMatrixClient } from './useMatrixClient';

const lookupAlias = async (mx: MatrixClient, alias: string) => {
  try {
    const answer = await mx.getRoomIdForAlias(alias);
    if (!isRoomId(answer.room_id)) throw new Error('The directory did not return a room ID');
    return { answer };
  } catch (error) {
    // A failed lookup is a displayable answer; keep it visible while Retry is in flight.
    return { error };
  }
};

/** The directory answer shared by a session's routes and room previews. */
export const useRoomAliasDirectory = (alias: string | undefined, enabled = true) => {
  const mx = useMatrixClient();
  return useQuery({
    queryKey: ['room-alias', alias],
    queryFn: alias ? () => lookupAlias(mx, alias) : skipToken,
    enabled: enabled && !!alias,
    staleTime: Infinity,
  });
};
