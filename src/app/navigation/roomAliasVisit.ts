import { createContext, useContext } from 'react';
import { useLocation, type Location } from 'react-router-dom';
import type { MatrixClient } from 'matrix-js-sdk';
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

/** The signed-in shell owns one alias answer per address for the current visit. */
export const RoomAliasVisitContext = createContext<{
  scope: string;
  local: ReadonlyMap<string, string>;
  paused: ReadonlySet<string>;
  resolved: ReadonlyMap<string, string | undefined>;
} | null>(null);

export const useRoomAliasVisit = () => {
  const mx = useMatrixClient();
  const location = useLocation();
  return useContext(RoomAliasVisitContext)?.scope ?? roomAliasVisit(location, mx);
};

/** Relay the shell's answer for selection without observing or refetching any query. */
export const useSelectedRoomId = (address: string | undefined) => {
  const mx = useMatrixClient();
  const visit = useContext(RoomAliasVisitContext);
  if (!address || !isRoomAlias(address)) return address;
  return visit ? visit.resolved.get(address) : resolveKnownRoomId(mx, address);
};
