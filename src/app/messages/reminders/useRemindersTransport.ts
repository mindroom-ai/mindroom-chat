import { useContext } from 'react';
import { QueryClientContext } from '@tanstack/react-query';
import { useComputerApiUrls } from '../../computer/useComputerApiUrl';
import { useRoomMindroomServerMap } from '../../computer/useRoomMindroomServer';
import {
  directMindroomTransport,
  isDirectOriginEligible,
  type MindroomTransport,
} from '../../computer/mindroomTransport';
import { isClientClosed } from '../../matrix/client/closeClient';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';

/** Select account-wide candidates, regardless of the room the user is currently reading. */
export function useRemindersTransports(enabled = true): MindroomTransport[] {
  const mx = useMatrixClient();
  const client = useContext(QueryClientContext);
  const canRoute = enabled && !!client && !isClientClosed(mx);
  const { urls, discovered } = useComputerApiUrls();
  const map = useRoomMindroomServerMap(mx, canRoute);
  if (!canRoute) return [];

  const matrixRoutes = [...map]
    .filter(([, route]) => route.hasMatrix)
    .sort(
      ([a, routeA], [b, routeB]) =>
        Number(routeB.hasMatrixPeer) - Number(routeA.hasMatrixPeer) || (a < b ? -1 : a > b ? 1 : 0)
    )
    .map(([, route]) => route);
  const origin = discovered ? [...urls].sort()[0] : urls[0];
  if (!isDirectOriginEligible(origin)) return matrixRoutes;

  const hybrids = matrixRoutes.filter((route) => route.hasDirect && route.directOrigin === origin);
  if (hybrids.length) return hybrids;
  const direct = directMindroomTransport(mx, origin);
  return direct ? [direct] : [];
}
