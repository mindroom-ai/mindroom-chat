import { useContext, useMemo } from 'react';
import { QueryClientContext } from '@tanstack/react-query';
import { useComputerApiUrls } from '../../computer/useComputerApiUrl';
import { useRoomMindroomServerMap } from '../../computer/useRoomMindroomServer';
import { directMindroomTransport } from '../../computer/mindroomTransport';
import { isClientClosed } from '../../matrix/client/closeClient';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';

/** Use the same account route regardless of the room the user is currently reading. */
export function useRemindersTransport() {
  const mx = useMatrixClient();
  const enabled = !!useContext(QueryClientContext) && !isClientClosed(mx);
  const { urls } = useComputerApiUrls();
  const map = useRoomMindroomServerMap(mx, enabled);
  const origin = urls[0];
  return useMemo(() => {
    if (!enabled) return undefined;
    const matrixRoutes = [...map.keys()].sort().flatMap((id) => {
      const route = map.get(id);
      return route?.hasMatrix ? [route] : [];
    });
    if (origin) {
      return (
        matrixRoutes.find((route) => route.hasDirect && route.directOrigin === origin) ??
        directMindroomTransport(mx, origin)
      );
    }
    return matrixRoutes[0];
  }, [mx, enabled, map, origin]);
}
