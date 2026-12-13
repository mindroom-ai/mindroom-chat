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
export function useRemindersTransports(enabled = true): {
  candidates: MindroomTransport[];
  discoveryPending: boolean;
} {
  const mx = useMatrixClient();
  const client = useContext(QueryClientContext);
  const canRoute = enabled && !!client && !isClientClosed(mx);
  const { urls, discovered, pending: urlsPending } = useComputerApiUrls();
  const { routes, pending: routesPending } = useRoomMindroomServerMap(mx, canRoute);
  if (!canRoute) return { candidates: [], discoveryPending: false };

  const discoveryPending = urlsPending || routesPending;
  const matrixRoutes = [...routes]
    .filter(([, route]) => route.hasMatrix)
    .sort(
      ([a, routeA], [b, routeB]) =>
        Number(routeB.hasMatrixPeer) - Number(routeA.hasMatrixPeer) || (a < b ? -1 : a > b ? 1 : 0)
    )
    .map(([, route]) => route);
  const origin = discovered ? [...urls].sort()[0] : urls[0];
  if (!isDirectOriginEligible(origin)) return { candidates: matrixRoutes, discoveryPending };

  const hybrids = matrixRoutes.filter((route) => route.hasDirect && route.directOrigin === origin);
  if (hybrids.length) return { candidates: hybrids, discoveryPending };
  const direct = directMindroomTransport(mx, origin);
  return { candidates: direct ? [direct] : [], discoveryPending };
}
