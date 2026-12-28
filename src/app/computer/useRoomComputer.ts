import { useMemo } from 'react';
import type { useRoomMembers } from '../matrix/hooks/useRoomMembers';
import type { Room } from 'matrix-js-sdk';
import { isTrustedMindroomAgent } from '../matrix/protocol/agentTrustStore';
import { useAgentTrustVersion } from '../matrix/hooks/useAgentTrustVersion';
import type { ComputerAgent } from './types';
import { useComputerApiUrl } from './useComputerApiUrl';
import { useOpenIdBindingState, type useRoomAgentServers } from './useAgentServers';

/** The computer agents of the room and the server each one runs on. */
export const useRoomComputer = (
  members: ReturnType<typeof useRoomMembers>,
  roomServers: ReturnType<typeof useRoomAgentServers>,
  myUserId: string,
  room?: Room
) => {
  const binding = useOpenIdBindingState();
  const publishedComputer = roomServers.find((server) => server.computer && server.apiUrl)?.apiUrl;
  const configuredApiUrl = useComputerApiUrl();
  const availableApiUrl = useComputerApiUrl(publishedComputer);
  const apiUrl = binding === 'bound' ? availableApiUrl : configuredApiUrl;

  const trustVersion = useAgentTrustVersion(room?.roomId);
  const agents = useMemo<ComputerAgent[]>(() => {
    void trustVersion;
    // With no server to reach, as when the user turned computers off, no agent's computer opens.
    if (!apiUrl) return [];
    const joinedAgents = members.filter(
      (member) =>
        member.membership === 'join' &&
        member.userId !== myUserId &&
        isTrustedMindroomAgent(member.userId, myUserId, room)
    );
    return joinedAgents.flatMap((member) => {
      const published = roomServers.find((server) => server.agentUserId === member.userId);
      const name = member.name ?? member.userId;
      if (configuredApiUrl) {
        // A configured server serves every agent but the ones whose MindRoom says it has none.
        return published?.computer === false ? [] : [{ userId: member.userId, name }];
      }
      // Here `apiUrl` is a published computer's server, offered only while the homeserver binds tokens.
      if (!published?.computer || !published.apiUrl) return [];
      return [{ userId: member.userId, name, serverUrl: published.apiUrl }];
    });
  }, [apiUrl, configuredApiUrl, members, myUserId, room, roomServers, trustVersion]);

  return {
    agents,
    apiUrl: agents.length > 0 ? apiUrl : undefined,
    canDiscoverAgents: !!apiUrl,
    pending: binding === 'pending' && !configuredApiUrl && !!availableApiUrl,
  };
};
