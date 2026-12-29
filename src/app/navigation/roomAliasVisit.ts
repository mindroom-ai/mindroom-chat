import { createContext, useContext } from 'react';
import type { Location } from 'react-router-dom';
import type { MatrixClient } from 'matrix-js-sdk';
import type { RoomAliasDirectory } from '../matrix/hooks/useRoomAliasDirectory';
import { useMatrixClient } from '../matrix/hooks/useMatrixClient';
import { getCanonicalAliasRoomId, isRoomAlias } from '../matrix/matrix';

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

export type RouteAlias = { localId?: string; directory?: RoomAliasDirectory };

export const aliasRoomId = (alias?: RouteAlias) =>
  alias?.localId ?? alias?.directory?.data?.answer?.room_id;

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
  return visit ? aliasRoomId(visit.aliases.get(address)) : resolveKnownRoomId(mx, address);
};
