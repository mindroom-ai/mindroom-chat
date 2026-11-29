import { useEffect, useMemo } from 'react';
import { ClientEvent, RoomEvent, RoomMemberEvent, RoomStateEvent } from 'matrix-js-sdk';
import type { MatrixClient, MatrixEvent, RoomMember } from 'matrix-js-sdk';
import { useMemberListSettled } from '../matrix/hooks/useMemberListSettled';
import { useRoomMembers } from '../matrix/hooks/useRoomMembers';
import { isMindroomAgentUserId } from '../matrix/protocol/agentIdentity';
import { useClientConfig } from '../config/useClientConfig';
import { roomAgentServers, useOpenIdBinding, useRoomAgentServers } from './useAgentServers';
import { resolveComputerApiUrl } from './api';
import {
  MINDROOM_SERVER_EVENT,
  trustedServerOrigins,
  trustedServers,
  type AgentServer,
} from './agentServer';
import { useForceUpdate } from '../lib/hooks/useForceUpdate';

const hasJoinedAgent = (members: readonly RoomMember[]) =>
  members.some((member) => member.membership === 'join' && isMindroomAgentUserId(member.userId));

const resolveRoomMindroomServerUrl = (
  hasAgent: boolean,
  published: AgentServer[],
  binding: boolean | undefined,
  trusted: Set<string> | undefined,
  deploymentUrl: string | undefined
): string | undefined => {
  if (!hasAgent) return undefined;
  return (
    (binding === true ? trustedServers(published, trusted)[0]?.apiUrl : undefined) ?? deploymentUrl
  );
};

const useRoutingConfig = (enabled = true) => {
  const binding = useOpenIdBinding(enabled);
  const { computers } = useClientConfig().mindroom ?? {};
  const trusted = useMemo(() => trustedServerOrigins(computers), [computers]);
  // An unusable deployment value counts as unset, as it does in Settings.
  const deploymentUrl = resolveComputerApiUrl(computers?.apiUrl);
  return { binding, trusted, deploymentUrl };
};

/**
 * The room's MindRoom server: the one the room's agents published while the homeserver binds
 * tokens to it and it is trusted (`trustedServerOrigins`), else the deployment's. Never this
 * device's choice of server for agents' computers: call transcripts and plugin routes use the
 * backend serving the room. None in a room without a joined MindRoom agent. `pending` while
 * the room's member list or the homeserver's answer on binding tokens is still out, which can
 * change it.
 */
export const useRoomMindroomServer = (mx: MatrixClient, roomId: string) => {
  const { binding, trusted, deploymentUrl } = useRoutingConfig();
  // A room the client does not know yet has no agent; its members render again once it does.
  const room = mx.getRoom(roomId);
  const published = useRoomAgentServers(room);
  const members = useRoomMembers(mx, roomId);
  const membersSettled = useMemberListSettled(room);
  const hasAgent = useMemo(() => hasJoinedAgent(members), [members]);
  return {
    apiUrl: resolveRoomMindroomServerUrl(hasAgent, published, binding, trusted, deploymentUrl),
    pending: binding === undefined || !membersSettled,
  };
};

const EMPTY_ROUTES: ReadonlyMap<string, string> = new Map();

/** Route only joined rooms with known joined agents, without loading all rooms' member lists. */
export const useRoomMindroomServerMap = (mx: MatrixClient, enabled: boolean) => {
  const { binding, trusted, deploymentUrl } = useRoutingConfig(enabled);
  const [version, refresh] = useForceUpdate();
  const ready = enabled && binding !== undefined;
  useEffect(() => {
    if (!ready) return undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const onChange = () => {
      timer ??= setTimeout(() => {
        timer = undefined;
        refresh();
      }, 0);
    };
    const onState = (event: MatrixEvent) => {
      if (event.getType() === MINDROOM_SERVER_EVENT) onChange();
    };
    const onMember = (_event: MatrixEvent, member: RoomMember) => {
      if (isMindroomAgentUserId(member.userId)) onChange();
    };
    mx.on(ClientEvent.Room, onChange);
    mx.on(RoomEvent.MyMembership, onChange);
    mx.on(RoomStateEvent.Events, onState);
    mx.on(RoomMemberEvent.Membership, onMember);
    // Catch changes between reading room state in render and installing the listeners.
    onChange();
    return () => {
      clearTimeout(timer);
      mx.removeListener(ClientEvent.Room, onChange);
      mx.removeListener(RoomEvent.MyMembership, onChange);
      mx.removeListener(RoomStateEvent.Events, onState);
      mx.removeListener(RoomMemberEvent.Membership, onMember);
    };
  }, [mx, ready, refresh]);
  return useMemo((): ReadonlyMap<string, string> => {
    void version;
    if (!ready) return EMPTY_ROUTES;
    const routes = new Map<string, string>();
    for (const room of mx.getRooms()) {
      if (room.getMyMembership() !== 'join' || !hasJoinedAgent(room.getJoinedMembers())) continue;
      const published = binding === true ? roomAgentServers(room) : [];
      const url = resolveRoomMindroomServerUrl(true, published, binding, trusted, deploymentUrl);
      if (url) routes.set(room.roomId, url);
    }
    return routes;
  }, [mx, ready, binding, trusted, deploymentUrl, version]);
};
