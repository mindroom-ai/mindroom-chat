import type { MatrixClient, Room } from 'matrix-js-sdk';
import { getClientConfig } from '../../config/useClientConfig';
import { resolveComputerApiUrl } from '../../computer/api';
import { trustedServerOrigins } from '../../computer/agentServer';
import { mindroomTransport } from '../../computer/mindroomTransport';
import { DIRECT_HEALTH_PROBE_TIMEOUT_MS } from '../../computer/mindroomTransportLifecycle';
import {
  resolveRoomMindroomTransport,
  roomPublishedMindroomOrigin,
} from '../../computer/useRoomMindroomServer';
import { DEFAULT_TIMEOUT_MS, readMindroomJson, responseTargetKeys } from '../../lib/mindroomHttp';
import { MindroomServerError, untilAborted } from '../../lib/mindroomRequestError';
import { isClientDeactivated } from '../../matrix/client/closeClient';
import { HELLO_TIMEOUT_MS } from '../../matrix/matrixHttpProtocol';
import { readOpenIdBinding } from '../../matrix/openidAudience';
import { createSessionId, getActiveSession } from '../../matrix/session/sessions';
import type { ExternalCallHttp } from './externalCall';

export const MEETING_VERIFICATION_TIMEOUT_MS = 12_000;

export type MeetingDispatch = {
  http: ExternalCallHttp;
  authorize: () => boolean;
  manualRequestTimeoutMs?: number;
};
type Deployment = { origin: string; authorize: () => boolean };

export const meetingRoomEligible = (room: Room | null): room is Room =>
  !!room &&
  room.getMyMembership() === 'join' &&
  !room.isSpaceRoom() &&
  !room.hasEncryptionStateEvent();

const roomRoutePolicy = () => {
  const { homeserverList, mindroom } = getClientConfig() ?? {};
  const trusted = trustedServerOrigins(mindroom?.computers);
  return JSON.stringify([
    homeserverList,
    resolveComputerApiUrl(mindroom?.computers?.apiUrl),
    trusted && [...trusted].sort(),
  ]);
};

export const meetingAccountAuthority = (client: MatrixClient) => {
  const userId = client.getUserId();
  const deviceId = client.getDeviceId();
  const baseUrl = client.getHomeserverUrl();
  const sessionId = userId && createSessionId(baseUrl, userId);
  return () => {
    const account = getActiveSession();
    return (
      !!deviceId &&
      !isClientDeactivated(client) &&
      account?.sessionId === sessionId &&
      account.deviceId === deviceId &&
      client.getHomeserverUrl() === baseUrl &&
      client.getUserId() === userId &&
      client.getDeviceId() === deviceId &&
      !!client.getAccessToken()
    );
  };
};

/** Allow route election only for the first preflight; consent and every later request use its pin. */
export async function resolveMeetingDispatch(
  client: MatrixClient,
  roomId: string,
  signal: AbortSignal,
  deployment: Deployment | undefined,
  explicit: boolean,
  accountStillActive: () => boolean
): Promise<MeetingDispatch | undefined> {
  const room = client.getRoom(roomId);
  if (!meetingRoomEligible(room)) return undefined;
  const accountAndRoomUnchanged = () =>
    accountStillActive() && client.getRoom(roomId) === room && meetingRoomEligible(room);
  const direct = deployment?.authorize() ? deployment : undefined;
  if (!accountAndRoomUnchanged() || (!direct && !explicit)) return undefined;
  // Configuration is not deployment authority. An explicit room route can use its own proof,
  // but consent on that route is not transferable after a change in deployment policy.
  const policy = roomRoutePolicy();
  const competingOrigin = () => {
    // Only the newest trusted publication room calls would elect competes, not superseded entries.
    const origin = direct && roomPublishedMindroomOrigin(room);
    return origin !== direct?.origin ? origin : undefined;
  };
  // Only a definite unbound answer rules out the competing publication. Recheck for consent,
  // but subsequent dispatch only checks current room state, never probes for every chunk.
  let unboundOrigin: string | undefined;
  const checkPublication = async (signal?: AbortSignal) => {
    const origin = competingOrigin();
    if (origin && (await untilAborted(readOpenIdBinding(client), signal)) !== false) return false;
    unboundOrigin = origin;
    return true;
  };
  if (direct && !(await checkPublication(signal))) return undefined;
  const routeUnchanged = () => {
    if (!direct) return roomRoutePolicy() === policy;
    const origin = competingOrigin();
    return direct.authorize() && (!origin || origin === unboundOrigin);
  };
  const route = direct
    ? {
        transport: mindroomTransport(client, { directOrigin: direct.origin }),
        authorizeTarget: (key: string) => key === direct.origin,
      }
    : await resolveRoomMindroomTransport(client, room, signal);
  if (!route) return undefined;
  const { transport, authorizeTarget } = route;
  const matrixPreflight = explicit && transport.hasMatrix;
  const hybridPreflight = matrixPreflight && transport.hasDirect;
  let targetKey: string | undefined;
  const authorize = () => {
    const key = targetKey ?? transport.directOrigin;
    return accountAndRoomUnchanged() && routeUnchanged() && (!key || authorizeTarget(key));
  };
  const denied = () =>
    new MindroomServerError('The meeting destination is no longer trusted.', 403);
  const guarded = async <T>(run: () => Promise<T>): Promise<T> => {
    if (!authorize()) throw denied();
    const value = await run().catch((error: unknown) => {
      if (!authorize()) throw denied();
      throw error;
    });
    if (!authorize()) throw denied();
    return value;
  };
  return {
    authorize,
    // A cold hybrid route can probe first, then use the full HTTPS verification window
    // before falling back to Matrix discovery and the destination read.
    ...(matrixPreflight && {
      manualRequestTimeoutMs:
        HELLO_TIMEOUT_MS +
        DEFAULT_TIMEOUT_MS +
        (hybridPreflight ? DIRECT_HEALTH_PROBE_TIMEOUT_MS + MEETING_VERIFICATION_TIMEOUT_MS : 0),
    }),
    http: {
      request: <T>(path: string, init?: RequestInit) =>
        guarded(async () => {
          if (targetKey) {
            if (
              direct &&
              init?.method === 'GET' &&
              !(await checkPublication(init.signal ?? undefined))
            )
              throw denied();
            return transport.request<T>(path, { ...init, targetKey }, authorize);
          }
          if (init?.method !== 'GET') throw denied();
          const { key, value } = await transport.withResponse(
            path,
            hybridPreflight ? { ...init, directTimeoutMs: MEETING_VERIFICATION_TIMEOUT_MS } : init,
            async (response) => {
              if (!response.ok)
                throw new MindroomServerError(
                  'Could not verify meeting destination.',
                  response.status
                );
              const key = responseTargetKeys.get(response);
              if (!key || !authorizeTarget(key)) throw denied();
              return { key, value: (await readMindroomJson(response)) as T };
            },
            authorize
          );
          // A timed-out direct body must not establish the pin while Matrix takes over.
          targetKey = key;
          return value;
        }),
      send: (path, init) =>
        guarded(() => {
          if (!targetKey) throw denied();
          return transport.send(path, { ...init, targetKey }, authorize);
        }),
    },
  };
}
