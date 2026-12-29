import { useContext } from 'react';
import { useRoomAliasDirectory } from '../matrix/hooks/useRoomAliasDirectory';
import { useMatrixClient } from '../matrix/hooks/useMatrixClient';
import { getCanonicalAliasRoomId, isRoomAlias } from '../matrix/matrix';
import { isJoinedRoom } from './routeVisibility';
import { useLocation } from 'react-router-dom';
import { aliasRoomId, RoomRouteVisitContext, roomAliasVisit } from './roomAliasVisit';

/** Synced aliases can skip the directory only for rooms the account has joined. */
export const resolveJoinedAlias = (mx: ReturnType<typeof useMatrixClient>, alias: string) => {
  const roomId = getCanonicalAliasRoomId(mx, alias);
  return roomId && isJoinedRoom(mx.getRoom(roomId)) ? roomId : undefined;
};

export const useResolvedRoomIdOrAlias = (roomIdOrAlias: string | undefined) => {
  const mx = useMatrixClient();
  const alias = isRoomAlias(roomIdOrAlias) ? roomIdOrAlias : undefined;
  const location = useLocation();
  const visit = useContext(RoomRouteVisitContext);
  const owned = alias ? visit?.aliases.get(alias) : undefined;
  // Standalone routes and their previews still share a lookup without the signed-in shell.
  const fallback = owned ? undefined : alias;
  const local = fallback ? resolveJoinedAlias(mx, fallback) : undefined;
  const directory = useRoomAliasDirectory(fallback, roomAliasVisit(location, mx), !local);
  if (owned) {
    return {
      roomId: aliasRoomId(owned),
      serverRoomId: owned.directory?.data?.answer?.room_id,
      isResolvingAlias: false,
      aliasPaused: !!owned.directory?.isPaused && !owned.directory.data,
    };
  }
  const serverRoomId = directory.data?.answer?.room_id;
  return {
    roomId: alias ? (directory.data || directory.isFetching ? serverRoomId : local) : roomIdOrAlias,
    serverRoomId,
    isResolvingAlias:
      !!alias && !directory.isPaused && directory.isPending && (!local || directory.isFetching),
    aliasPaused: !!alias && directory.isPaused && !directory.data,
  };
};
