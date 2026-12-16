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

function useAccountRoutes(enabled: boolean, personal = false) {
  const mx = useMatrixClient();
  const client = useContext(QueryClientContext);
  const canRoute = enabled && !!client && !isClientClosed(mx);
  const { urls, discovered, pending: urlsPending } = useComputerApiUrls();
  const { routes, pending: routesPending } = useRoomMindroomServerMap(
    mx,
    canRoute,
    undefined,
    personal
  );
  if (!canRoute) return { mx, discovered, origins: [], matrixRoutes: [], discoveryPending: false };

  const discoveryPending = urlsPending || routesPending;
  const eligible = (origin: string) =>
    isDirectOriginEligible(origin) && (!personal || origin.startsWith('https:'));
  const matrixRoutes = [...routes]
    .filter(([, route]) => route.hasMatrix)
    .sort(
      ([a, routeA], [b, routeB]) =>
        Number(routeB.hasMatrixPeer) - Number(routeA.hasMatrixPeer) || (a < b ? -1 : a > b ? 1 : 0)
    )
    .map(([, route]) => route);
  const origins = [...new Set((discovered ? urls : urls.slice(0, 1)).filter(eligible))].sort(
    (a, b) => originTier(a) - originTier(b) || (a < b ? -1 : a > b ? 1 : 0)
  );
  return { mx, discovered, origins, matrixRoutes, discoveryPending };
}

/** Preserve Reminders' carrier preference and same-origin failover. */
export function useAccountMindroomTransports(enabled = true): {
  candidates: MindroomTransport[];
  discoveryPending: boolean;
} {
  const { mx, discovered, origins, matrixRoutes, discoveryPending } = useAccountRoutes(enabled);
  if (!origins.length) return { candidates: matrixRoutes, discoveryPending };
  const candidates = origins.flatMap((origin) => {
    const hybrids = matrixRoutes.filter(
      (route) => route.hasDirect && route.directOrigin === origin
    );
    if (hybrids.length) return hybrids;
    const direct = directMindroomTransport(mx, origin);
    return direct ? [direct] : [];
  });
  if (discovered) candidates.push(...matrixRoutes.filter((route) => !route.hasDirect));
  return { candidates, discoveryPending };
}

/** Matrix installation discovery is independent of the approved HTTPS origins. */
export function usePersonalCodexTransports(enabled: boolean) {
  const { mx, origins, matrixRoutes, discoveryPending } = useAccountRoutes(enabled, true);
  const directRoutes = origins.flatMap((origin) => {
    const route = directMindroomTransport(mx, origin);
    return route ? [route] : [];
  });
  return { directRoutes, matrixRoutes, discoveryPending };
}
