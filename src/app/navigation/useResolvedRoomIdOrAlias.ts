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
type Client = ReturnType<typeof useMatrixClient>;
const visits = new WeakMap<Location, { client: Client; scope: string }>();
let nextVisit = 0;

export function roomAliasVisit(location: Location, client: Client): string {
  const existing = visits.get(location);
  if (existing?.client === client) return existing.scope;
  const visit = `route-${++nextVisit}`;
  visits.set(location, { client, scope: visit });
  return visit;
}

/** The signed-in shell owns one alias answer per address for the current visit. */
export const RoomAliasVisitContext = createContext<{
  scope: string;
  local: ReadonlyMap<string, string>;
  resolved: ReadonlyMap<string, string | undefined>;
} | null>(null);

export const useRoomAliasVisit = () => {
  const mx = useMatrixClient();
  const location = useLocation();
  return useContext(RoomAliasVisitContext)?.scope ?? roomAliasVisit(location, mx);
};

/** Synced aliases can skip the directory only for rooms the account has joined. */
export const resolveJoinedAlias = (mx: ReturnType<typeof useMatrixClient>, alias: string) => {
  const roomId = getCanonicalAliasRoomId(mx, alias);
  return roomId && isJoinedRoom(mx.getRoom(roomId)) ? roomId : undefined;
};

/** Relay the shell's answer for selection without observing or refetching any query. */
export const useSelectedRoomId = (address: string | undefined) => {
  const mx = useMatrixClient();
  const visit = useContext(RoomAliasVisitContext);
  if (!address || !isRoomAlias(address)) return address;
  return visit ? visit.resolved.get(address) : resolveKnownRoomId(mx, address);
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
    };
  }
  const serverRoomId = directory.data?.answer?.room_id;
  return {
    roomId: alias ? (directory.data || directory.isFetching ? serverRoomId : local) : roomIdOrAlias,
    serverRoomId,
    isResolvingAlias: !!alias && directory.isPending && (!local || directory.isFetching),
  };
};
