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
import { getClientConfig, useClientConfig } from '../config/useClientConfig';
import {
  roomAgentServers,
  useOpenIdBindingState,
  useRoomAgentServers,
  type OpenIdBindingState,
} from './useAgentServers';
import { pinnedMatrixTarget } from '../lib/mindroomHttp';
import { untilAborted } from '../lib/mindroomRequestError';
import { readOpenIdBinding } from '../matrix/openidAudience';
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

export const hasJoinedRoutingAgent = (members: readonly RoomMember[], viewer: string | null) =>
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

const trustedPublishedServer = (published: AgentServer[], trusted: Set<string> | undefined) =>
  trustedServers(published, trusted)[0];

/** The publication that would take precedence over the deployment with audience binding. */
export const roomPublishedMindroomOrigin = (room: Room) =>
  trustedPublishedServer(
    roomAgentServers(room),
    trustedServerOrigins(getClientConfig()?.mindroom?.computers)
  )?.apiUrl;

const publishedServer = (
  published: AgentServer[],
  bindingState: OpenIdBindingState,
  trusted: Set<string> | undefined
) => (bindingState === 'bound' ? trustedPublishedServer(published, trusted) : undefined);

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
export const useRoomMindroomServer = (
  mx: MatrixClient,
  roomId?: string,
  enabled = true,
  { allowDeploymentFallback = true } = {}
) => {
  const {
    bindingState,
    trusted,
    deploymentUrl: configured,
  } = useRoutingConfig(enabled && !!roomId);
  const deploymentUrl = allowDeploymentFallback ? configured : undefined;
  // A room the client does not know yet has no agent; its members render again once it does.
  const room = enabled && roomId ? mx.getRoom(roomId) : null;
  const published = useRoomAgentServers(room);
  const members = useRoomMembers(mx, enabled ? roomId : undefined);
  const membersSettled = useMemberListSettled(room);
  const hasAgent = useMemo(() => hasJoinedRoutingAgent(members, mx.getUserId()), [members, mx]);
  const apiUrl = hasAgent
    ? (publishedServer(published, bindingState, trusted)?.apiUrl ?? deploymentUrl)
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

/** Resolve an explicit capture route. Unlike ordinary room routing, direct requires configured trust. */
export const resolveRoomMindroomTransport = async (
  mx: MatrixClient,
  room: Room,
  signal: AbortSignal
) => {
  const configuredTrust = () => trustedServerOrigins(getClientConfig()?.mindroom?.computers);
  const [bound] = await untilAborted(
    Promise.all([
      configuredTrust()?.size ? readOpenIdBinding(mx) : false,
      room.membersLoaded() ? undefined : room.loadMembersIfNeeded().catch(() => undefined),
    ]),
    signal
  );
  const published = roomAgentServers(room);
  const trusted = configuredTrust();
  const server = bound && trusted?.size ? trustedPublishedServer(published, trusted) : undefined;
  const { roomId } = room;
  if (room.getMyMembership() !== 'join' || mx.getRoom(roomId) !== room) return undefined;
  const transport = roomTransport(mx, roomId, room.getJoinedMembers(), published, server?.apiUrl);
  if (!transport) return undefined;
  return {
    transport,
    authorizeTarget: (targetKey: string) => {
      const pin = pinnedMatrixTarget(targetKey);
      if (pin)
        return pin.roomId === roomId && room.getMember(pin.agentUserId)?.membership === 'join';
      if (targetKey !== transport.directOrigin || !server) return false;
      // The origin must still be published by the same joined agent and allowed by current config.
      const trusted = configuredTrust();
      return (
        room.getMember(server.agentUserId)?.membership === 'join' &&
        trusted?.has(targetKey) === true &&
        roomAgentServers(room).some(
          (entry) => entry.agentUserId === server.agentUserId && entry.apiUrl === targetKey
        )
      );
    },
  };
};

/** Distinct bound routers can share an HTTPS origin; a room fallback does not identify a peer. */
export const matrixInstallation = (
  mx: MatrixClient,
  room: Room | null | undefined,
  routeKey: string
) => {
  const router = room && roomBoundRoster(room)?.boundUserId;
  const anchored = !!router && isMindroomAgentUserIdForViewer(router, mx.getUserId());
  const peers = room ? joinedModelCandidates(mx, room) : [];
  const key = peers.length ? peers.sort().join('\0') : routeKey;
  return {
    key: anchored ? `bound:${router}\0${peers.includes(router) ? '' : key}` : key,
    anchored,
  };
};

export const MAX_INSTALLATION_ROOMS = 3;

/** Epochs identify deployments for these account-wide reads, never room request authority. */
export const mergeMatrixInstallations = (groups: ReadonlyMap<string, MindroomTransport[]>) => {
  const owners = new Map<string, string>();
  const merged = new Map<string, MindroomTransport[]>();
  for (const [key, routes] of groups) {
    const firstEpoch = routes.find((route) => route.matrixPeerEpoch)?.matrixPeerEpoch;
    for (const route of routes) {
      const epoch = route.matrixPeerEpoch ?? firstEpoch;
      const groupKey =
        (epoch && owners.get(epoch)) ?? (epoch === firstEpoch ? key : `${key}\0epoch:${epoch}`);
      if (epoch) owners.set(epoch, groupKey);
      const group = merged.get(groupKey);
      if (group) group.push(route);
      else merged.set(groupKey, [route]);
    }
  }
  return merged;
};

/** A cheap picker hint from cached room state, not a transport or audience check. */
export const roomMindroomSignals = (mx: MatrixClient) => {
  const directs = mx.getAccountData(EventType.Direct)?.getContent<MDirectContent>();
  const agentDirects = Object.entries(directs ?? {}).filter(
    ([userId, roomIds]) =>
      isMindroomAgentUserIdForViewer(userId, mx.getUserId()) && Array.isArray(roomIds)
  );
  return (room: Room, published = roomAgentServers(room), members = room.getJoinedMembers()) =>
    published.length > 0 ||
    hasJoinedRoutingAgent(members, room.myUserId) ||
    isMindroomAgentUserIdForViewer(roomBoundRoster(room)?.boundUserId, room.myUserId) ||
    agentDirects.some(([userId, roomIds]) => {
      if (!roomIds.includes(room.roomId)) return false;
      const membership = room.getMember(userId)?.membership;
      return membership !== KnownMembership.Leave && membership !== KnownMembership.Ban;
    });
};

/** Re-read routing hints when their in-memory Matrix inputs change, without probing routes. */
export const useRoomRoutingRevision = (
  mx: MatrixClient,
  enabled: boolean,
  trackEligibility = false
) => {
  const [version, refresh] = useForceUpdate();
  useEffect(() => {
    if (!enabled) return undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const onChange = () => {
      timer ??= setTimeout(() => {
        timer = undefined;
        refresh();
      }, 0);
    };
    const onState = (event: MatrixEvent) => {
      const type = event.getType();
      if (
        type === MINDROOM_SERVER_EVENT ||
        isAgentTrustStateEvent(type) ||
        (trackEligibility && type === (EventType.RoomEncryption as string))
      )
        onChange();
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
    if (trackEligibility) mx.on(RoomEvent.TimelineReset, onChange);
    // Catch changes between reading room state in render and installing the listeners.
    onChange();
    return () => {
      clearTimeout(timer);
      if (trackEligibility) mx.removeListener(RoomEvent.TimelineReset, onChange);
      mx.removeListener(ClientEvent.Room, onChange);
      mx.removeListener(ClientEvent.AccountData, onAccountData);
      mx.removeListener(RoomEvent.MyMembership, onChange);
      mx.removeListener(RoomStateEvent.Events, onState);
      mx.removeListener(RoomMemberEvent.Membership, onMember);
    };
  }, [mx, enabled, refresh, trackEligibility]);
  return version;
};

const EMPTY_ROUTES: ReadonlyMap<string, MindroomTransport> = new Map();

/** Route joined MindRoom rooms without loading their member lists; keep routes while paused. */
export const useRoomMindroomServerMap = (
  mx: MatrixClient,
  enabled: boolean,
  roomIds?: readonly string[],
  matrixOnly = false
) => {
  const { bindingState, trusted, deploymentUrl } = useRoutingConfig(enabled);
  const ready = bindingState !== 'pending';
  const accountScanPaused = matrixOnly && !enabled;
  const version = useRoomRoutingRevision(mx, enabled && ready);
  const routes = useMemo((): ReadonlyMap<string, MindroomTransport> => {
    void version;
    if (bindingState === 'pending' || accountScanPaused) return EMPTY_ROUTES;
    const hasSignal = deploymentUrl && !matrixOnly ? roomMindroomSignals(mx) : undefined;
    const routes = new Map<string, MindroomTransport>();
    const rooms = roomIds ? roomIds.map((id) => mx.getRoom(id)) : mx.getRooms();
    for (const room of rooms) {
      if (room?.getMyMembership() !== 'join') continue;
      const published = roomAgentServers(room);
      const members = room.getJoinedMembers();
      const publishedUrl = matrixOnly
        ? undefined
        : publishedServer(published, bindingState, trusted)?.apiUrl;
      const origin =
        publishedUrl ?? (hasSignal?.(room, published, members) ? deploymentUrl : undefined);
      const transport = roomTransport(mx, room.roomId, members, published, origin);
      if (!transport) continue;
      routes.set(room.roomId, transport);
    }
    return routes;
  }, [mx, bindingState, trusted, deploymentUrl, version, roomIds, matrixOnly, accountScanPaused]);
  return { routes, pending: enabled && !ready };
};
