import { useContext } from 'react';
import { useRoomAliasDirectory } from '../matrix/hooks/useRoomAliasDirectory';
import { useMatrixClient } from '../matrix/hooks/useMatrixClient';
import { getCanonicalAliasRoomId, isRoomAlias } from '../matrix/matrix';
import { isJoinedRoom } from './routeVisibility';
import { RoomAliasVisitContext, useRoomAliasVisit } from './roomAliasVisit';

/** Synced aliases can skip the directory only for rooms the account has joined. */
export const resolveJoinedAlias = (mx: ReturnType<typeof useMatrixClient>, alias: string) => {
  const roomId = getCanonicalAliasRoomId(mx, alias);
  return roomId && isJoinedRoom(mx.getRoom(roomId)) ? roomId : undefined;
};

export const useResolvedRoomIdOrAlias = (roomIdOrAlias: string | undefined) => {
  const mx = useMatrixClient();
  const alias = isRoomAlias(roomIdOrAlias) ? roomIdOrAlias : undefined;
  const visit = useContext(RoomAliasVisitContext);
  // Outside the signed-in shell, a standalone route and its preview share the same lookup.
  const standaloneAlias = visit ? undefined : alias;
  const local = standaloneAlias ? resolveJoinedAlias(mx, standaloneAlias) : undefined;
  const directory = useRoomAliasDirectory(standaloneAlias, useRoomAliasVisit(), !local);
  if (visit && alias) {
    return {
      roomId: visit.resolved.get(alias),
      serverRoomId: visit.local.has(alias) ? undefined : visit.resolved.get(alias),
      isResolvingAlias: false,
      aliasPaused: visit.paused.has(alias),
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
