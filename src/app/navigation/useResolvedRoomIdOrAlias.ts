import { createContext, useContext } from 'react';
import { useLocation, type Location } from 'react-router-dom';
import { useRoomAliasDirectory } from '../matrix/hooks/useRoomAliasDirectory';
import { useMatrixClient } from '../matrix/hooks/useMatrixClient';
import { getCanonicalAliasRoomId, isRoomAlias } from '../matrix/matrix';
import { isJoinedRoom } from './routeVisibility';

export const resolveKnownRoomId = (
  mx: ReturnType<typeof useMatrixClient>,
  roomIdOrAlias: string | undefined
): string | undefined => {
  if (!roomIdOrAlias) return undefined;
  if (!isRoomAlias(roomIdOrAlias)) return roomIdOrAlias;
  return getCanonicalAliasRoomId(mx, roomIdOrAlias);
};

// React Router presents a new location object even when Back revisits the same history key.
const visits = new WeakMap<Location, string>();
let nextVisit = 0;

export function roomAliasVisit(location: Location): string {
  const existing = visits.get(location);
  if (existing) return existing;
  const visit = `route-${++nextVisit}`;
  visits.set(location, visit);
  return visit;
}

/** The shell carries the visit through its own alias-to-ID replacement. */
export const RoomAliasVisitContext = createContext<string | undefined>(undefined);

export const useRoomAliasVisit = () => {
  const location = useLocation();
  return useContext(RoomAliasVisitContext) ?? roomAliasVisit(location);
};

export const useResolvedRoomIdOrAlias = (roomIdOrAlias: string | undefined) => {
  const mx = useMatrixClient();
  const alias = isRoomAlias(roomIdOrAlias) ? roomIdOrAlias : undefined;
  const local = resolveKnownRoomId(mx, roomIdOrAlias);
  const knownRoomId = !alias || (local && isJoinedRoom(mx.getRoom(local))) ? local : undefined;
  const directory = useRoomAliasDirectory(alias, useRoomAliasVisit(), !knownRoomId);
  const serverRoomId = directory.data?.answer?.room_id;

  return {
    roomId: directory.data || directory.isFetching ? serverRoomId : knownRoomId,
    serverRoomId,
    isResolvingAlias: !!alias && directory.isPending && (!knownRoomId || directory.isFetching),
  };
};
