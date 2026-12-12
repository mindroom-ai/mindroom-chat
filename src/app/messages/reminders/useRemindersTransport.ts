import { useContext, useMemo } from 'react';
import { QueryClientContext } from '@tanstack/react-query';
import { useComputerApiUrls } from '../../computer/useComputerApiUrl';
import { useRoomMindroomServerMap } from '../../computer/useRoomMindroomServer';
import { directMindroomTransport } from '../../computer/mindroomTransport';
import { isClientClosed } from '../../matrix/client/closeClient';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';

/** Use the same account route regardless of the room the user is currently reading. */
export function useRemindersTransport(enabled = true) {
  const mx = useMatrixClient();
  const client = useContext(QueryClientContext);
  const canRoute = enabled && !!client && !isClientClosed(mx);
  const { urls, discovered } = useComputerApiUrls();
  const map = useRoomMindroomServerMap(mx, canRoute);
  const origin = discovered ? [...urls].sort()[0] : urls[0];
  return useMemo(() => {
    if (!canRoute) return undefined;
    const matrixRoutes = [...map.keys()].sort().flatMap((id) => {
      const route = map.get(id);
      return route?.hasMatrix ? [route] : [];
    });
    return (
      matrixRoutes.find((route) => route.hasDirect && route.directOrigin === origin) ??
      directMindroomTransport(mx, origin) ??
      matrixRoutes[0]
    );
  }, [mx, canRoute, map, origin]);
}
