import { useCallback } from 'react';
import { useStore } from 'jotai';
import { getAuthoritativeClientConfig } from '../config/useClientConfig';
import { trustedServerOrigins } from '../computer/agentServer';
import { getComputerServicePreferenceAtom } from '../computer/computerServiceSettings';
import { joinedRoomServerUrls } from '../computer/useAgentServers';
import { isClientDeactivated } from '../matrix/client/closeClient';
import { useMatrixClient } from '../matrix/hooks/useMatrixClient';
import { getActiveSession } from '../matrix/session/sessions';
import { useActiveSession } from '../matrix/session/useSessionStore';
import { requestAudienceOpenIdToken } from '../matrix/openidAudience';
import {
  browserConnectionsPolicy,
  type BrowserConnectionsPolicy,
} from './connectionsServerOrigins';
import {
  ConnectionsGrantRevoked,
  openConnectionsPortal,
  submitConnectionsHandoff,
  type OpenConnectionsPortalOptions,
} from './openConnections';

const useConnectionsGrant = (policy: BrowserConnectionsPolicy) => {
  const mx = useMatrixClient();
  const store = useStore();
  const userId = mx.getUserId();
  const sessionId = useActiveSession()?.sessionId;
  return useCallback(
    (audience: string) => {
      // Read live policy even after the opening component has unmounted.
      const read = () => {
        if (!mx.clientRunning || isClientDeactivated(mx))
          throw new ConnectionsGrantRevoked('Matrix client stopped');
        const session = getActiveSession();
        if (
          !sessionId ||
          !userId ||
          session?.sessionId !== sessionId ||
          session.userId !== userId ||
          mx.getUserId() !== userId
        ) {
          throw new ConnectionsGrantRevoked('Connections account changed');
        }
        const { configured, effective, discover, computers } = browserConnectionsPolicy(
          getAuthoritativeClientConfig(),
          store.get(getComputerServicePreferenceAtom(userId)),
          policy
        );
        if (configured.includes(audience)) return audience === effective ? 'legacy' : 'configured';
        if (
          discover &&
          joinedRoomServerUrls(mx, trustedServerOrigins(computers)).includes(audience)
        )
          return 'discovered';
        throw new ConnectionsGrantRevoked('Connections server is no longer eligible');
      };
      const granted = read();
      const check = () => {
        const current = read();
        if ((current === 'discovered') !== (granted === 'discovered')) {
          throw new ConnectionsGrantRevoked('Connections server grant changed');
        }
        return current;
      };
      return async (signal?: AbortSignal) => {
        const requireBinding = check() !== 'legacy' || granted !== 'legacy';
        const token = await requestAudienceOpenIdToken(mx, audience, { requireBinding, signal });
        return () => {
          if (check() !== 'legacy' && !requireBinding) {
            throw new ConnectionsGrantRevoked('Connections server lost its legacy exemption');
          }
          return token;
        };
      };
    },
    [mx, userId, sessionId, store, policy]
  );
};

/** Open synchronously from a click so popup blockers allow the window. */
export const useOpenConnectionsPortal = (policy: BrowserConnectionsPolicy = 'personal') => {
  const grantFor = useConnectionsGrant(policy);
  return useCallback(
    (backendUrl: string, options?: Pick<OpenConnectionsPortalOptions, 'next' | 'portalPath'>) => {
      try {
        const requestProof = grantFor(new URL(backendUrl).origin);
        return openConnectionsPortal({
          ...options,
          backendUrl,
          getOpenIdToken: () => requestProof(),
        });
      } catch (error) {
        if (error instanceof ConnectionsGrantRevoked) return 'unavailable';
        throw error;
      }
    },
    [grantFor]
  );
};

/** Sign this tab in by form post; leaving before the proof arrives submits nothing. */
export const useConnectionsHandoff = () => {
  const grantFor = useConnectionsGrant('handoff');
  return useCallback(
    async (backendUrl: string, signal: AbortSignal, returnTo?: string) => {
      if (signal.aborted) return;
      const proof = await grantFor(new URL(backendUrl).origin)(signal);
      if (!signal.aborted) submitConnectionsHandoff(backendUrl, proof(), returnTo);
    },
    [grantFor]
  );
};
