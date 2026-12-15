import { useCallback } from 'react';
import type { IOpenIDToken } from 'matrix-js-sdk';
import { useMatrixClient } from '../matrix/hooks/useMatrixClient';
import { getActiveSession } from '../matrix/session/sessions';
import { useActiveSession } from '../matrix/session/useSessionStore';
import { requestAudienceOpenIdToken } from '../matrix/openidAudience';
import {
  openConnectionsPortal,
  submitConnectionsHandoff,
  type OpenConnectionsPortalOptions,
} from './openConnections';

/**
 * A Matrix OpenID token for the current user, bound to a backend origin.
 * `discovered` marks backends that agents published, whose token waits for a fresh binding check.
 */
const useConnectionsOpenIdToken = (discovered: boolean) => {
  const mx = useMatrixClient();
  const sessionId = useActiveSession()?.sessionId;
  const checkCurrent = useCallback(() => {
    if (!mx.clientRunning) throw new Error('Matrix client stopped');
    // The session store switches before it necessarily stops the outgoing client.
    if (getActiveSession()?.sessionId !== sessionId) throw new Error('Connections account changed');
  }, [mx, sessionId]);
  const getOpenIdToken = useCallback(
    async (audience: string): Promise<IOpenIDToken> => {
      checkCurrent();
      const token = await requestAudienceOpenIdToken(mx, audience, { requireBinding: discovered });
      checkCurrent();
      return token;
    },
    [mx, discovered, checkCurrent]
  );
  return { getOpenIdToken, checkCurrent };
};

/**
 * Open the backend's Connections portal signed in as the current Matrix user.
 * The destination may be a portal path or a personal OAuth link.
 * Call the returned function synchronously from a click handler so popup blockers allow the window.
 */
export const useOpenConnectionsPortal = (discovered: boolean) => {
  const { getOpenIdToken } = useConnectionsOpenIdToken(discovered);
  return useCallback(
    (backendUrl: string, options?: Pick<OpenConnectionsPortalOptions, 'next' | 'portalPath'>) =>
      openConnectionsPortal({ ...options, backendUrl, getOpenIdToken }),
    [getOpenIdToken]
  );
};

/**
 * Sign this tab in to a backend's Connections portal and open it there, without a pop-up window.
 * An abort before the token arrives submits nothing, so leaving the page never navigates away later.
 */
export const useConnectionsHandoff = (discovered: boolean) => {
  const { getOpenIdToken, checkCurrent } = useConnectionsOpenIdToken(discovered);
  return useCallback(
    async (backendUrl: string, signal: AbortSignal, returnTo?: string) => {
      if (signal.aborted) return;
      const token = await getOpenIdToken(new URL(backendUrl).origin);
      if (signal.aborted) return;
      checkCurrent();
      submitConnectionsHandoff(backendUrl, token, returnTo);
    },
    [getOpenIdToken, checkCurrent]
  );
};
