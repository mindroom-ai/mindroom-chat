import { useLayoutEffect, useMemo, useState } from 'react';
import { useAtomValue, useStore } from 'jotai';
import { getClientConfig, useClientConfig, type ClientConfig } from '../config/useClientConfig';
import { isLoopbackOrigin, trustedServerOrigins } from '../computer/agentServer';
import { resolveComputerApiUrl } from '../computer/api';
import {
  getComputerServicePreferenceAtom,
  type ComputerServicePreference,
} from '../computer/computerServiceSettings';
import { isClientDeactivated, onClientClose } from '../matrix/client/closeClient';
import { useMatrixClient } from '../matrix/hooks/useMatrixClient';
import { getActiveSession, subscribeToSessionStore } from '../matrix/session/sessions';
import { useActiveSession } from '../matrix/session/useSessionStore';
import { createConnectionsTransport, type ConnectionsTransport } from './connectionsTransport';

type Computers = NonNullable<ClientConfig['mindroom']>['computers'];

const chosenOrigins = (computers: Computers, preference: ComputerServicePreference): string[] => {
  if (preference === '') return [];
  const personal = resolveComputerApiUrl(preference ?? undefined);
  return [...new Set([personal, ...(trustedServerOrigins(computers) ?? [])])].filter(
    (origin): origin is string =>
      !!origin && (origin.startsWith('https:') || isLoopbackOrigin(origin))
  );
};

/** Select only from operator-trusted origins and this account's own server, not a link or room claim. */
export const useConnectionsServerOrigins = (): string[] => {
  const mx = useMatrixClient();
  const userId = mx.getUserId() ?? '';
  const computers = useClientConfig().mindroom?.computers;
  const preference = useAtomValue(
    useMemo(() => getComputerServicePreferenceAtom(userId), [userId])
  );
  return useMemo(() => chosenOrigins(computers, preference), [computers, preference]);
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
    if (!scope.trusted || !origin || !userId || !sessionId) return undefined;
    const preference = getComputerServicePreferenceAtom(userId);
    const isCurrent = () =>
      mx.clientRunning &&
      !isClientDeactivated(mx) &&
      mx.getUserId() === userId &&
      getActiveSession()?.sessionId === sessionId &&
      chosenOrigins(getClientConfig()?.mindroom?.computers, store.get(preference)).includes(origin);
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
  }, [mx, origin, scope, sessionId, store, userId]);

  return current?.scope === scope ? current.transport : undefined;
}
