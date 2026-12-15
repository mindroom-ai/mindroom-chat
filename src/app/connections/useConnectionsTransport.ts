import { useLayoutEffect, useMemo, useState } from 'react';
import { useAtomValue, useStore } from 'jotai';
import {
  getAuthoritativeClientConfig,
  useAuthoritativeClientConfig,
} from '../config/useClientConfig';
import { getComputerServicePreferenceAtom } from '../computer/computerServiceSettings';
import { isClientDeactivated, onClientClose } from '../matrix/client/closeClient';
import { useMatrixClient } from '../matrix/hooks/useMatrixClient';
import { getActiveSession, subscribeToSessionStore } from '../matrix/session/sessions';
import { useActiveSession } from '../matrix/session/useSessionStore';
import { nativeConnectionsOrigins } from './connectionsServerOrigins';
import { createConnectionsTransport, type ConnectionsTransport } from './connectionsTransport';

/** Select only from operator-trusted origins and this account's own server, not a link or room claim. */
export const useConnectionsServerOrigins = (): string[] => {
  const mx = useMatrixClient();
  const userId = mx.getUserId() ?? '';
  const config = useAuthoritativeClientConfig();
  const preference = useAtomValue(
    useMemo(() => getComputerServicePreferenceAtom(userId), [userId])
  );
  return useMemo(() => nativeConnectionsOrigins(config, preference), [config, preference]);
};

/**
 * Mount the shared surface only with a current transport, keyed by `transport.scopeKey`.
 * A 404 or 405 at token exchange means the browser portal is the down-level fallback, by choice.
 */
export function useConnectionsTransport(origin?: string): ConnectionsTransport | undefined {
  const mx = useMatrixClient();
  const userId = mx.getUserId();
  const active = useActiveSession();
  const sessionId = active?.userId === userId ? active?.sessionId : undefined;
  const store = useStore();
  const trusted = useConnectionsServerOrigins().some((candidate) => candidate === origin);
  const scope = useMemo(
    () => ({ mx, userId, origin, sessionId, store, trusted }),
    [mx, userId, origin, sessionId, store, trusted]
  );
  const [current, setCurrent] = useState<{
    scope: typeof scope;
    transport: ConnectionsTransport;
  }>();

  useLayoutEffect(() => {
    const { mx, userId, origin, sessionId, store, trusted } = scope;
    if (!trusted || !origin || !userId || !sessionId) return undefined;
    const isCurrent = () =>
      mx.clientRunning &&
      !isClientDeactivated(mx) &&
      mx.getUserId() === userId &&
      getActiveSession()?.sessionId === sessionId &&
      nativeConnectionsOrigins(
        getAuthoritativeClientConfig(),
        store.get(getComputerServicePreferenceAtom(userId))
      ).includes(origin);
    const transport = createConnectionsTransport(mx, origin, userId, isCurrent);
    const stopOnSwitch = subscribeToSessionStore(() => {
      if (getActiveSession()?.sessionId !== sessionId) transport.dispose();
    });
    const stopOnClose = onClientClose(mx, transport.dispose);
    setCurrent({ scope, transport });
    return () => {
      stopOnSwitch();
      stopOnClose();
      transport.dispose();
    };
  }, [scope]);

  return current?.scope === scope ? current.transport : undefined;
}
