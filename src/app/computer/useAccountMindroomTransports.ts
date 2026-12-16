import { useContext } from 'react';
import { QueryClientContext } from '@tanstack/react-query';
import { isLoopbackOrigin } from './agentServer';
import { useComputerApiUrls } from './useComputerApiUrl';
import { useRoomMindroomServerMap } from './useRoomMindroomServer';
import {
  directMindroomTransport,
  isDirectOriginEligible,
  type MindroomTransport,
} from './mindroomTransport';
import { isClientClosed } from '../matrix/client/closeClient';
import { useMatrixClient } from '../matrix/hooks/useMatrixClient';

const originTier = (origin: string) =>
  Number(isLoopbackOrigin(origin)) * 2 + Number(!origin.startsWith('https:'));

/** Select account-wide candidates, regardless of the room the user is currently reading. */
export function useAccountMindroomTransports(
  enabled = true,
  httpsOnly = false
): {
  candidates: MindroomTransport[];
  discoveryPending: boolean;
} {
  const mx = useMatrixClient();
  const client = useContext(QueryClientContext);
  const canRoute = enabled && !!client && !isClientClosed(mx);
  const { urls, discovered, pending: urlsPending } = useComputerApiUrls();
  const { routes, pending: routesPending } = useRoomMindroomServerMap(
    mx,
    canRoute,
    undefined,
    httpsOnly
  );
  if (!canRoute) return { candidates: [], discoveryPending: false };

  const discoveryPending = urlsPending || routesPending;
  const eligible = (origin: string) =>
    isDirectOriginEligible(origin) && (!httpsOnly || origin.startsWith('https:'));
  const matrixRoutes = [...routes]
    .filter(([, route]) => route.hasMatrix)
    .sort(
      ([a, routeA], [b, routeB]) =>
        Number(routeB.hasMatrixPeer) - Number(routeA.hasMatrixPeer) || (a < b ? -1 : a > b ? 1 : 0)
    )
    .map(([, route]) => route);
  const routesForOrigin = (origin: string) => {
    const hybrids = matrixRoutes.filter(
      (route) => route.hasDirect && route.directOrigin === origin
    );
    if (hybrids.length) return hybrids;
    const direct = directMindroomTransport(mx, origin);
    return direct ? [direct] : [];
  };
  const independent = matrixRoutes.filter((route) =>
    httpsOnly ? !route.directOrigin?.startsWith('https:') : !route.hasDirect
  );
  if (!discovered) {
    const origin = urls[0];
    if (!origin || !eligible(origin)) return { candidates: matrixRoutes, discoveryPending };
    return {
      candidates: [...routesForOrigin(origin), ...(httpsOnly ? independent : [])],
      discoveryPending,
    };
  }

  const eligibleOrigins = [...new Set(urls.filter(eligible))].sort(
    (a, b) => originTier(a) - originTier(b) || (a < b ? -1 : a > b ? 1 : 0)
  );
  if (!eligibleOrigins.length) return { candidates: matrixRoutes, discoveryPending };
  return {
    candidates: [...eligibleOrigins.flatMap(routesForOrigin), ...independent],
    discoveryPending,
  };
}
