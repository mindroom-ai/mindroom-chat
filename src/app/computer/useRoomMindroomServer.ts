import { useEffect, useMemo } from 'react';
import {
  ClientEvent,
  EventType,
  KnownMembership,
  RoomEvent,
  RoomMemberEvent,
  RoomStateEvent,
} from 'matrix-js-sdk';
import type { MatrixClient, MatrixEvent, Room, RoomMember } from 'matrix-js-sdk';
import { joinedModelCandidates } from '../matrix/runtimeDeviceTrust';
import { useMemberListSettled } from '../matrix/hooks/useMemberListSettled';
import { useRoomMembers } from '../matrix/hooks/useRoomMembers';
import { isMindroomAgentUserIdForViewer } from '../matrix/protocol/agentIdentity';
import { isAgentTrustStateEvent, roomBoundRoster } from '../matrix/protocol/roomAgentTrust';
import type { MDirectContent } from '../matrix/types/accountData';
import { useClientConfig } from '../config/useClientConfig';
import {
  roomAgentServers,
  useOpenIdBindingState,
  useRoomAgentServers,
  type OpenIdBindingState,
} from './useAgentServers';
import { resolveComputerApiUrl } from './api';
import {
  MINDROOM_SERVER_EVENT,
  trustedServerOrigins,
  trustedServers,
  type AgentServer,
} from './agentServer';
import {
  directMindroomTransport,
  mindroomTransport,
  type MindroomTransport,
} from './mindroomTransport';
import { useForceUpdate } from '../lib/hooks/useForceUpdate';

const hasJoinedAgent = (members: readonly RoomMember[], viewer: string | null) =>
  members.some(
    (member) =>
      member.membership === 'join' && isMindroomAgentUserIdForViewer(member.userId, viewer)
  );

const roomTransport = (
  mx: MatrixClient,
  roomId: string,
  members: readonly RoomMember[],
  published: AgentServer[],
  apiUrl?: string
) => {
  const viewer = mx.getUserId();
  const agents = new Set(
    members
      .filter(
        (member) =>
          member.membership === 'join' &&
          member.userId !== viewer &&
          isMindroomAgentUserIdForViewer(member.userId, viewer ?? undefined)
      )
      .map((member) => member.userId)
  );
  if (!agents.size) return directMindroomTransport(mx, apiUrl);

  const advertised = published.filter(
    (server) => agents.has(server.agentUserId) && server.matrixHttp
  );
  const hintedDeviceIds = new Map<string, string>();
  for (const server of advertised) {
    if (server.matrixHttp?.deviceId)
      hintedDeviceIds.set(server.agentUserId, server.matrixHttp.deviceId);
  }
  return mindroomTransport(mx, {
    directOrigin: apiUrl,
    matrix: { scope: 'room', roomId, hintedDeviceIds, advertised: advertised.length > 0 },
  });
};

const publishedServerUrl = (
  published: AgentServer[],
  bindingState: OpenIdBindingState,
  trusted: Set<string> | undefined
): string | undefined =>
  bindingState === 'bound' ? trustedServers(published, trusted)[0]?.apiUrl : undefined;

const useRoutingConfig = (enabled = true) => {
  const bindingState = useOpenIdBindingState(enabled);
  const { computers } = useClientConfig().mindroom ?? {};
  const trusted = useMemo(() => trustedServerOrigins(computers), [computers]);
  // An unusable deployment value counts as unset, as it does in Settings.
  const deploymentUrl = resolveComputerApiUrl(computers?.apiUrl);
  return { bindingState, trusted, deploymentUrl };
};

/**
 * The room's MindRoom server: the one the room's agents published while the homeserver binds
 * tokens to it and it is trusted (`trustedServerOrigins`), else the deployment's. Never this
 * device's choice of server for agents' computers: call transcripts and plugin routes use the
 * backend serving the room. None in a room without a joined MindRoom agent. `pending` while
 * the room's member list or the homeserver's answer on binding tokens is still out, which can
 * change it. `unavailable` when only a trusted published server could be used and the binding
 * check failed.
 */
export const useRoomMindroomServer = (mx: MatrixClient, roomId?: string, enabled = true) => {
  const { bindingState, trusted, deploymentUrl } = useRoutingConfig(enabled && !!roomId);
  // A room the client does not know yet has no agent; its members render again once it does.
  const room = enabled && roomId ? mx.getRoom(roomId) : null;
  const published = useRoomAgentServers(room);
  const members = useRoomMembers(mx, enabled ? roomId : undefined);
  const membersSettled = useMemberListSettled(room);
  const hasAgent = useMemo(() => hasJoinedAgent(members, mx.getUserId()), [members, mx]);
  const apiUrl = hasAgent
    ? (publishedServerUrl(published, bindingState, trusted) ?? deploymentUrl)
    : undefined;
  const transport =
    roomId && room?.getMyMembership?.() === 'join'
      ? roomTransport(mx, roomId, members, published, apiUrl)
      : directMindroomTransport(mx, apiUrl);
  return {
    hasAgent,
    apiUrl,
    transport,
    pending: !!roomId && (bindingState === 'pending' || !membersSettled),
    unavailable:
      bindingState === 'unavailable' &&
      hasAgent &&
      !deploymentUrl &&
      trustedServers(published, trusted).length > 0,
  };
};

/** Distinct bound routers can share an HTTPS origin; a room fallback does not identify a peer. */
export const matrixInstallation = (
  mx: MatrixClient,
  room: Room | null | undefined,
  routeKey: string
) => {
  const router = room && roomBoundRoster(room)?.boundUserId;
  const peers = room ? joinedModelCandidates(mx, room) : [];
  const key = peers.length ? peers.sort().join('\0') : routeKey;
  return isMindroomAgentUserIdForViewer(router, mx.getUserId())
    ? { key: `bound:${router}\0${key}`, peers, anchored: true }
    : { key, peers, anchored: false };
};

const EMPTY_ROUTES: ReadonlyMap<string, MindroomTransport> = new Map();

/** Route joined MindRoom rooms without loading their member lists; keep routes while paused. */
export const useRoomMindroomServerMap = (
  mx: MatrixClient,
  enabled: boolean,
  roomIds?: readonly string[],
  distinctAccountPeers = false
) => {
  const { bindingState, trusted, deploymentUrl } = useRoutingConfig(enabled);
  const [version, refresh] = useForceUpdate();
  const ready = bindingState !== 'pending';
  const accountScanPaused = distinctAccountPeers && !enabled;
  useEffect(() => {
    if (!enabled || !ready) return undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const onChange = () => {
      timer ??= setTimeout(() => {
        timer = undefined;
        refresh();
      }, 0);
    };
    const onState = (event: MatrixEvent) => {
      const type = event.getType();
      if (type === MINDROOM_SERVER_EVENT || isAgentTrustStateEvent(type)) onChange();
    };
    const onAccountData = (event: MatrixEvent) => {
      if (event.getType() === (EventType.Direct as string)) onChange();
    };
    const onMember = (_event: MatrixEvent, member: RoomMember) => {
      if (isMindroomAgentUserIdForViewer(member.userId, mx.getUserId())) onChange();
    };
    mx.on(ClientEvent.Room, onChange);
    mx.on(ClientEvent.AccountData, onAccountData);
    mx.on(RoomEvent.MyMembership, onChange);
    mx.on(RoomStateEvent.Events, onState);
    mx.on(RoomMemberEvent.Membership, onMember);
    // Catch changes between reading room state in render and installing the listeners.
    onChange();
    return () => {
      clearTimeout(timer);
      mx.removeListener(ClientEvent.Room, onChange);
      mx.removeListener(ClientEvent.AccountData, onAccountData);
      mx.removeListener(RoomEvent.MyMembership, onChange);
      mx.removeListener(RoomStateEvent.Events, onState);
      mx.removeListener(RoomMemberEvent.Membership, onMember);
    };
  }, [mx, enabled, ready, refresh]);
  const routes = useMemo((): ReadonlyMap<string, MindroomTransport> => {
    void version;
    if (bindingState === 'pending' || accountScanPaused) return EMPTY_ROUTES;
    const directs =
      deploymentUrl && !distinctAccountPeers
        ? mx.getAccountData(EventType.Direct)?.getContent<MDirectContent>()
        : undefined;
    const agentDirects = Object.entries(directs ?? {}).filter(
      ([userId, roomIds]) =>
        isMindroomAgentUserIdForViewer(userId, mx.getUserId()) && Array.isArray(roomIds)
    );
    const routes = new Map<string, MindroomTransport>();
    const peerGroups = new Set<string>();
    const rooms = roomIds ? roomIds.map((id) => mx.getRoom(id)) : mx.getRooms();
    for (const room of rooms) {
      if (room?.getMyMembership() !== 'join') continue;
      const published = roomAgentServers(room);
      const members = room.getJoinedMembers();
      const publishedUrl = publishedServerUrl(published, bindingState, trusted);
      const useDeployment =
        !distinctAccountPeers &&
        deploymentUrl &&
        (published.length > 0 ||
          hasJoinedAgent(members, room.myUserId) ||
          isMindroomAgentUserIdForViewer(roomBoundRoster(room)?.boundUserId, room.myUserId) ||
          agentDirects.some(([userId, roomIds]) => {
            if (!roomIds.includes(room.roomId)) return false;
            const membership = room.getMember(userId)?.membership;
            return membership !== KnownMembership.Leave && membership !== KnownMembership.Ban;
          }));
      const installation = distinctAccountPeers
        ? matrixInstallation(mx, room, room.roomId)
        : undefined;
      // A room-scoped route can elect any eligible peer. Only collapse its offer into HTTPS
      // when every peer actually advertised that trusted origin, not a deployment fallback.
      const origin = installation
        ? publishedUrl &&
          installation.peers.length &&
          installation.peers.every((id) =>
            published.some((server) => server.agentUserId === id && server.apiUrl === publishedUrl)
          )
          ? publishedUrl
          : undefined
        : (publishedUrl ?? (useDeployment ? deploymentUrl : undefined));
      const transport = roomTransport(mx, room.roomId, members, published, origin);
      if (!transport) continue;
      if (installation && transport.hasMatrix) {
        if (peerGroups.has(installation.key)) continue;
        peerGroups.add(installation.key);
      }
      routes.set(room.roomId, transport);
    }
    return routes;
  }, [
    mx,
    bindingState,
    trusted,
    deploymentUrl,
    version,
    roomIds,
    distinctAccountPeers,
    accountScanPaused,
  ]);
  return { routes, pending: enabled && !ready };
};
