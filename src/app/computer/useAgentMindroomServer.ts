import { useMemo } from 'react';
import { useAtomValue } from 'jotai';
import type { MatrixClient } from 'matrix-js-sdk';
import {
  getAuthoritativeClientConfig,
  useAuthoritativeClientConfig,
  useClientConfig,
  type ClientConfig,
  type ClientConfigAuthority,
} from '../config/useClientConfig';
import { resolveComputerApiUrl } from './api';
import {
  chosenServerComputers,
  isLoopbackOrigin,
  trustedServerOrigins,
  trustedServers,
  type AgentServer,
} from './agentServer';
import {
  currentChosenServerComputers,
  getComputerServicePreferenceAtom,
  loadComputerServicePreference,
} from './computerServiceSettings';
import { isMindroomAgentUserIdForViewer } from '../matrix/protocol/agentIdentity';
import { directMindroomTransport, mindroomTransport } from './mindroomTransport';
import { roomAgentServers, useOpenIdBinding, useRoomAgentServers } from './useAgentServers';
import { useLatestRef } from '../lib/hooks/useLatestRef';

const agentOrigin = (
  computers: NonNullable<ClientConfig['mindroom']>['computers'],
  preference: string | null,
  publishedServer: AgentServer | undefined,
  trust: 'chosen' | 'room'
) => {
  const personal = preference ? resolveComputerApiUrl(preference) : undefined;
  let origin = resolveComputerApiUrl(computers?.apiUrl) ?? personal;
  const published = publishedServer?.apiUrl;
  if (published) {
    const trusted = trustedServerOrigins(computers);
    origin =
      trust === 'room' && trusted === undefined
        ? trustedServers([publishedServer], undefined)[0]?.apiUrl
        : trusted?.has(published) || published === personal
          ? published
          : undefined;
  }
  return trust === 'chosen' && origin?.startsWith('http:') && !isLoopbackOrigin(origin)
    ? undefined
    : origin;
};

const chosenOriginReady = (
  authority: ClientConfigAuthority,
  origin: string | undefined,
  preference: string | null
) =>
  authority !== 'pending' ||
  (!!origin && origin === resolveComputerApiUrl(preference ?? undefined));

/**
 * One agent's MindRoom server in a room, for requests that must reach that agent's own server
 * rather than the room's newest server or another agent's.
 *
 * - The chosen origins: the deployment's `mindroom.computers.apiUrl` and `trustedApiUrls`, and the
 *   account's own server on this device (Settings, Agents & servers; empty turns computers off and
 *   names none).
 * - While the homeserver binds tokens and the agent published a server about itself:
 *   - `trust: 'chosen'` (the default, used for secret-bearing writes such as keys): that server
 *     only if it is a chosen origin, else none. Any `mindroom_` account can publish an origin, and
 *     while a token bound to it is useless elsewhere, a key is not, so a published origin counts
 *     here only when chosen, even in a client without a trusted list.
 *   - `trust: 'room'` (used for read-only agent routes such as its profile): matches the
 *     room-server trust rule (`useRoomMindroomServer`). When the deployment sets neither a usable
 *     `apiUrl` nor `trustedApiUrls`, the agent's own published server is accepted unchecked (with
 *     the once-per-session warning); when a trust list is configured, the published server must be
 *     on that list or match the person's own server, else none.
 * - Otherwise (no published server from this agent, or tokens are not bound) the deployment's
 *   server, else the person's.
 *
 * `pending` until the homeserver answers on binding tokens, which can change it.
 */
export const useAgentMindroomServer = (
  mx: MatrixClient,
  roomId: string,
  agentUserId: string,
  options?: { trust?: 'chosen' | 'room'; httpsOnly?: boolean }
) => {
  const trust = options?.trust ?? 'chosen';
  const binding = useOpenIdBinding();
  const shown = useClientConfig();
  const authority = useAuthoritativeClientConfig();
  const computers =
    trust === 'chosen' ? chosenServerComputers(shown, authority) : shown.mindroom?.computers;
  const userId = mx.getUserId() ?? '';
  const preference = useAtomValue(
    useMemo(() => getComputerServicePreferenceAtom(userId), [userId])
  );
  const room = mx.getRoom(roomId);
  const publishedServer = useRoomAgentServers(room).find(
    (server) => server.agentUserId === agentUserId
  );
  const currentBinding = useLatestRef(binding);
  const apiUrl = agentOrigin(computers, preference, binding ? publishedServer : undefined, trust);
  const configPending = trust === 'chosen' && !chosenOriginReady(authority, apiUrl, preference);
  const isCurrentOrigin = (origin: string) => {
    const binds = currentBinding.current;
    if (binds === undefined || trust !== 'chosen') return false;
    const currentPreference = loadComputerServicePreference(userId);
    if (!chosenOriginReady(getAuthoritativeClientConfig(), origin, currentPreference)) return false;
    const currentRoom = mx.getRoom(roomId);
    const published =
      binds && currentRoom
        ? roomAgentServers(currentRoom).find((server) => server.agentUserId === agentUserId)
        : undefined;
    return (
      agentOrigin(currentChosenServerComputers(), currentPreference, published, 'chosen') === origin
    );
  };
  const matrix =
    trust === 'room' &&
    isMindroomAgentUserIdForViewer(agentUserId, userId) &&
    room?.getMyMembership?.() === 'join' &&
    room.getMember(agentUserId)?.membership === 'join';
  // Native Chat can strip a localhost origin but keep its Matrix hint. For a secure job read,
  // do not shadow that Matrix target with an unrelated deployment's HTTPS origin.
  const mismatchedOrigin = publishedServer?.matrixHttp && publishedServer.apiUrl !== apiUrl;
  const directOrigin =
    options?.httpsOnly && (mismatchedOrigin || !apiUrl?.startsWith('https:')) ? undefined : apiUrl;
  return {
    apiUrl: configPending ? undefined : apiUrl,
    isCurrentOrigin,
    transport: matrix
      ? mindroomTransport(mx, {
          directOrigin,
          matrix: {
            scope: 'agent',
            roomId,
            agentUserId,
            hintedDeviceId: publishedServer?.matrixHttp?.deviceId,
            advertised: publishedServer?.matrixHttp !== undefined,
          },
        })
      : trust === 'room'
        ? directMindroomTransport(mx, directOrigin)
        : undefined,
    pending: binding === undefined || configPending,
  };
};
