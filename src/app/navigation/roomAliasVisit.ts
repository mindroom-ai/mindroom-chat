import { createContext, useContext } from 'react';
import type { Location } from 'react-router-dom';
import type { MatrixClient } from 'matrix-js-sdk';
import type { RoomAliasDirectory } from '../matrix/hooks/useRoomAliasDirectory';
import { useMatrixClient } from '../matrix/hooks/useMatrixClient';
import { getCanonicalAliasRoomId, isRoomAlias } from '../matrix/matrix';
import { isJoinedRoom } from './routeVisibility';

export const resolveKnownRoomId = (
  mx: MatrixClient,
  roomIdOrAlias: string | undefined
): string | undefined => {
  if (!roomIdOrAlias) return undefined;
  if (!isRoomAlias(roomIdOrAlias)) return roomIdOrAlias;
  return getCanonicalAliasRoomId(mx, roomIdOrAlias);
};

// React Router presents a new location object even when Back revisits the same history key.
const visits = new WeakMap<Location, { client: MatrixClient; scope: string }>();
let nextVisit = 0;

export function roomAliasVisit(location: Location, client: MatrixClient): string {
  const existing = visits.get(location);
  if (existing?.client === client) return existing.scope;
  const visit = `route-${++nextVisit}`;
  visits.set(location, { client, scope: visit });
  return visit;
}

/** Only synced, joined rooms can stand in for a missing directory answer. */
export const resolveJoinedAlias = (mx: MatrixClient, alias: string) =>
  mx
    .getRooms()
    .find(
      (room) =>
        isJoinedRoom(room) &&
        (room.getCanonicalAlias?.() === alias || room.getAltAliases?.()?.includes(alias))
    )?.roomId;

export type RouteAlias = { roomId?: string; directory?: RoomAliasDirectory };

/** Room access and alias answers that belong to the signed-in route, not to the account. */
export const RoomRouteVisitContext = createContext<{
  aliases: ReadonlyMap<string, RouteAlias>;
  settlingAlias: boolean;
  pendingJoin?: string;
  joined: (roomId: string, pathname?: string) => void;
  cancelJoin: (roomId: string) => void;
} | null>(null);

/** Relay the shell's answer for selection without observing or refetching any query. */
export const useSelectedRoomId = (address: string | undefined) => {
  const mx = useMatrixClient();
  const visit = useContext(RoomRouteVisitContext);
  if (!address || !isRoomAlias(address)) return address;
  return visit ? visit.aliases.get(address)?.roomId : resolveKnownRoomId(mx, address);
};
