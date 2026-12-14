import { useEffect, useMemo } from 'react';
import { ClientEvent, RoomEvent, type Room } from 'matrix-js-sdk';
import {
  ensureThreadSummaryStateLoaded,
  getThreadSummaryStateSnapshot,
  isThreadSummaryStateLoaded,
  subscribeToThreadSummaryState,
} from '../event-store/threads/threadSummaryState';
import { resolveRecentThreadSummaryText } from '../event-store/threads/recentThreadSummaryUtils';
import { useForceUpdate } from '../lib/hooks/useForceUpdate';
import { useMatrixClient } from '../matrix/hooks/useMatrixClient';
import { useActiveSession } from '../matrix/session/useSessionStore';
import { isJoinedRoom } from '../navigation/routeVisibility';
import { visibleActionRoomId, type AgentAction } from './agentAuditTypes';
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

export const useAgentActionContext = (items: AgentAction[], rooms: ReadonlyMap<string, Room>) => {
  const mx = useMatrixClient();
  useObserveAgentActionRedactions(items);
  const session = useActiveSession();
  const sessionId =
    session?.userId === mx.getUserId() && session?.baseUrl === mx.getHomeserverUrl()
      ? session.sessionId
      : undefined;
  const [, update] = useForceUpdate();
  const threadRooms = useMemo(
    () =>
      new Set(
        items.flatMap((action) => {
          const roomId = visibleActionRoomId(action);
          return action.thread_id && roomId && rooms.has(roomId) ? [roomId] : [];
        })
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
  return (action: AgentAction) => {
    const roomId = visibleActionRoomId(action);
    const room = roomId ? rooms.get(roomId) : undefined;
    const canJump = !!room && !hasRedactedActionTarget(action, room);
    const threadId = action.thread_id;
    const title =
      canJump && threadId
        ? resolveRecentThreadSummaryText({
            room,
            threadRootId: threadId,
            summaryInfo: getThreadSummaryStateSnapshot(sessionId, room.roomId).get(threadId),
            rootEvent: room.getThread(threadId)?.rootEvent ?? room.findEventById(threadId),
          })
        : undefined;
    return {
      room: room?.name || roomId,
      title,
      canJump,
    };
  };
};
