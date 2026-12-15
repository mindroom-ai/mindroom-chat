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
import { hasRedactedActionTarget, useObserveAgentActionTargets } from './useAgentActionJump';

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
  detail?: AgentAction
) => {
  const mx = useMatrixClient();
  const actions = useMemo(() => (detail ? [...items, detail] : items), [detail, items]);
  useObserveAgentActionTargets(actions);
  const session = useActiveSession();
  const sessionId =
    session?.userId === mx.getUserId() && session?.baseUrl === mx.getHomeserverUrl()
      ? session.sessionId
      : undefined;
  const [, update] = useForceUpdate();
  const unplaced = useMemo(
    () => ({ sessionId, byRoom: new Map<string, Set<string>>() }),
    [sessionId]
  );
  const relevantRooms = useMemo(() => {
    const result = new Map<Room, boolean>();
    for (const action of actions) {
      const roomId = visibleActionRoomId(action);
      const room = roomId ? rooms.get(roomId) : undefined;
      if (room) result.set(room, !!action.thread_id || result.get(room) === true);
    }
    return result;
  }, [actions, rooms]);
  useEffect(() => {
    if (!sessionId) return undefined;
    const stops = Array.from(relevantRooms, ([room, hasThreads]) => {
      const { roomId } = room;
      const stop = subscribeToThreadSummaryState(
        sessionId,
        roomId,
        (ids) => {
          if (ids) {
            const targets = unplaced.byRoom.get(roomId) ?? new Set<string>();
            // Loaded targets stay SDK-owned, including cancellation of local redactions.
            for (const id of ids)
              if (!room.findEventById(id) && !room.getThread(id)?.rootEvent) targets.add(id);
            if (targets.size) unplaced.byRoom.set(roomId, targets);
          }
          update();
        },
        { includeUnchangedRedactions: true }
      );
      if (hasThreads && !isThreadSummaryStateLoaded(sessionId, roomId))
        void ensureThreadSummaryStateLoaded(sessionId, roomId);
      return stop;
    });
    return () => stops.forEach((stop) => stop());
  }, [relevantRooms, sessionId, unplaced, update]);
  const isTargetRedacted: typeof hasRedactedActionTarget = (action, room) => {
    const targets = unplaced.byRoom.get(room.roomId);
    return (
      (!!action.thread_id && targets?.has(action.thread_id) === true) ||
      (!!action.event_id && targets?.has(action.event_id) === true) ||
      hasRedactedActionTarget(action, room)
    );
  };
  const getContext = (action: AgentAction) => {
    const roomId = visibleActionRoomId(action);
    const room = roomId ? rooms.get(roomId) : undefined;
    const canJump = !!room && !isTargetRedacted(action, room);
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
  return { getContext, isTargetRedacted };
};
