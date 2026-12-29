import { useContext } from 'react';
import { isRoomAlias } from '../matrix/matrix';
import { RoomRouteVisitContext } from './roomAliasVisit';

/** The signed-in shell has already resolved or released this route's aliases. */
export const useResolvedRoomIdOrAlias = (address: string) => {
  const visit = useContext(RoomRouteVisitContext);
  const alias = isRoomAlias(address);
  const resolved = alias ? visit?.aliases.get(address) : undefined;
  const directory = resolved?.directory;
  return {
    roomId: alias ? resolved?.roomId : address,
    serverRoomId: directory?.data?.answer?.room_id,
    aliasPaused: !!directory?.isPaused && !directory.data,
  };
};
