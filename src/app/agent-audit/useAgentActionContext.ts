import { useEffect, useMemo } from 'react';
import { ClientEvent, RoomEvent, RoomStateEvent } from 'matrix-js-sdk';
import type { MatrixEvent, Room, RoomMember, RoomState } from 'matrix-js-sdk';
import { MINDROOM_SERVER_EVENT } from '../computer/agentServer';
import { roomAgentServers } from '../computer/useAgentServers';
import {
  ensureThreadSummaryStateLoaded,
  getThreadSummaryStateSnapshot,
  isThreadSummaryStateLoaded,
  subscribeToThreadSummaryState,
} from '../event-store/threads/threadSummaryState';
import { resolveRecentThreadSummaryText } from '../event-store/threads/recentThreadSummaryUtils';
import { useForceUpdate } from '../lib/hooks/useForceUpdate';
import { getMxIdLocalPart } from '../lib/matrixIds';
import { useMatrixClient } from '../matrix/hooks/useMatrixClient';
import {
  AGENT_USERNAME_PREFIX,
  isMindroomAgentUserIdForViewer,
} from '../matrix/protocol/agentIdentity';
import { useActiveSession } from '../matrix/session/useSessionStore';
import { isJoinedRoom } from '../navigation/routeVisibility';
import { isRedactedAction } from './agentActionTimelineModel';
import type { AgentAction } from './agentAuditTypes';
import { hasRedactedActionTarget, useObserveAgentActionRedactions } from './useAgentActionJump';

export const useAuditRooms = () => {
  const mx = useMatrixClient();
  const [version, update] = useForceUpdate();
  useEffect(() => {
    mx.on(ClientEvent.Room, update);
    mx.on(ClientEvent.DeleteRoom, update);
    mx.on(RoomEvent.MyMembership, update);
    mx.on(RoomEvent.Name, update);
    return () => {
      mx.removeListener(ClientEvent.Room, update);
      mx.removeListener(ClientEvent.DeleteRoom, update);
      mx.removeListener(RoomEvent.MyMembership, update);
      mx.removeListener(RoomEvent.Name, update);
    };
  }, [mx, update]);
  return useMemo(() => {
    void version;
    return new Map(
      mx
        .getRooms()
        .filter((room) => isJoinedRoom(room) && !room.isSpaceRoom())
        .map((room) => [room.roomId, room])
    );
  }, [mx, version]);
};

export const useAgentActionContext = (
  items: AgentAction[],
  rooms: ReadonlyMap<string, Room>,
  origin: string | undefined
) => {
  const mx = useMatrixClient();
  useObserveAgentActionRedactions(items);
  const session = useActiveSession();
  const sessionId =
    session?.userId === mx.getUserId() && session?.baseUrl === mx.getHomeserverUrl()
      ? session.sessionId
      : undefined;
  const [, update] = useForceUpdate();
  useEffect(() => {
    if (!origin) return undefined;
    const onState = (event: MatrixEvent, state: RoomState) => {
      if (event.getType() === MINDROOM_SERVER_EVENT && rooms.has(state.roomId)) update();
    };
    const onMember = (_event: MatrixEvent, state: RoomState, member: RoomMember) => {
      if (rooms.has(state.roomId) && isMindroomAgentUserIdForViewer(member.userId, mx.getUserId()))
        update();
    };
    mx.on(RoomStateEvent.Events, onState);
    mx.on(RoomStateEvent.Members, onMember);
    return () => {
      mx.removeListener(RoomStateEvent.Events, onState);
      mx.removeListener(RoomStateEvent.Members, onMember);
    };
  }, [mx, origin, rooms, update]);
  const threadRooms = useMemo(
    () =>
      new Set(
        items.flatMap((action) =>
          action.thread_id &&
          action.room_id &&
          rooms.has(action.room_id) &&
          !isRedactedAction(action)
            ? [action.room_id]
            : []
        )
      ),
    [items, rooms]
  );
  useEffect(() => {
    if (!sessionId) return undefined;
    // One local summary subscription and cache read per room, independent of the number of calls.
    const stops = Array.from(threadRooms, (roomId) => {
      const stop = subscribeToThreadSummaryState(sessionId, roomId, update);
      if (!isThreadSummaryStateLoaded(sessionId, roomId))
        void ensureThreadSummaryStateLoaded(sessionId, roomId);
      return stop;
    });
    return () => stops.forEach((stop) => stop());
  }, [sessionId, threadRooms, update]);
  // Read each room's local bindings at most once per render, not once per action.
  const agentsByRoom = new Map<string, RoomMember[]>();
  const agentDisplayName = (room: Room, agent: string) => {
    if (!origin) return undefined;
    let members = agentsByRoom.get(room.roomId);
    if (!members) {
      members = roomAgentServers(room).flatMap(({ apiUrl, agentUserId }) => {
        const member = apiUrl === origin ? room.getMember(agentUserId) : null;
        return member?.membership === 'join' ? [member] : [];
      });
      agentsByRoom.set(room.roomId, members);
    }
    // An apparent namespace suffix can be part of a different agent's name.
    const localpart = `${AGENT_USERNAME_PREFIX}${agent.toLowerCase()}`;
    return members.find((member) => getMxIdLocalPart(member.userId) === localpart)?.name;
  };
  return (action: AgentAction) => {
    const redacted = isRedactedAction(action);
    const room = !redacted && action.room_id ? rooms.get(action.room_id) : undefined;
    const canJump = !!room && !hasRedactedActionTarget(action, room);
    const threadId = action.thread_id;
    const title =
      canJump && threadId
        ? resolveRecentThreadSummaryText({
            room,
            threadRootId: threadId,
            summaryInfo: getThreadSummaryStateSnapshot(sessionId, room.roomId).get(threadId),
            rootEvent: room.findEventById(threadId),
          })
        : undefined;
    return {
      agent: (room && agentDisplayName(room, action.agent_name)) || action.agent_name,
      room: room?.name || (!redacted ? action.room_id : undefined),
      title,
      canJump,
    };
  };
};
