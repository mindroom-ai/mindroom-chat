import { useEffect } from 'react';
import { RoomEvent, type MatrixEvent, type Room } from 'matrix-js-sdk';
import { useForceUpdate } from '../lib/hooks/useForceUpdate';
import { isKnownRedactedEventId } from '../matrix/eventRevision';
import { useMatrixClient } from '../matrix/hooks/useMatrixClient';
import { isJoinedRoom } from '../navigation/routeVisibility';
import { useRoomNavigate } from '../navigation/useRoomNavigate';
import { isRedactedAction } from './agentActionTimelineModel';
import type { AgentAction } from './agentAuditTypes';

export const actionJumpLabel = (action: AgentAction) => {
  if (action.category === 'approval' && action.status === 'running' && action.event_id)
    return 'featureUi.agentAudit.timeline.review';
  if (action.thread_id) return 'thread.chip';
  if (action.event_id) return 'featureUi.savedMessages.message';
  return 'featureUi.agentAudit.room';
};

export const hasRedactedActionTarget = (action: AgentAction, room: Room) =>
  [action.thread_id, action.event_id].some((id) => id && isKnownRedactedEventId(room, id));

export const useObserveAgentActionRedactions = (actions: AgentAction | AgentAction[]) => {
  const mx = useMatrixClient();
  const [, repaint] = useForceUpdate();
  useEffect(() => {
    const items = Array.isArray(actions) ? actions : [actions];
    const roomIds = new Set(items.map((action) => action.room_id));
    // A redaction can also remove an edit used for the local thread title.
    const onRedaction = (_event: MatrixEvent, room: Room | undefined) => {
      if (room && roomIds.has(room.roomId)) repaint();
    };
    mx.on(RoomEvent.Redaction, onRedaction);
    mx.on(RoomEvent.RedactionCancelled, onRedaction);
    return () => {
      mx.removeListener(RoomEvent.Redaction, onRedaction);
      mx.removeListener(RoomEvent.RedactionCancelled, onRedaction);
    };
  }, [mx, actions, repaint]);
};

export const useAgentActionJump = () => {
  const mx = useMatrixClient();
  const { navigateRoom, navigateRoomFocusEvent, navigateRoomThreadDirect } = useRoomNavigate();
  return (action: AgentAction, beforeJump?: () => void) => {
    const { room_id: roomId, thread_id: threadId, event_id: eventId } = action;
    const room = roomId ? mx.getRoom(roomId) : null;
    if (
      !roomId ||
      !room ||
      !isJoinedRoom(room) ||
      isRedactedAction(action) ||
      hasRedactedActionTarget(action, room)
    )
      return;
    beforeJump?.();
    if (threadId) navigateRoomThreadDirect(roomId, threadId, eventId || undefined);
    else if (eventId) navigateRoomFocusEvent(roomId, eventId);
    else navigateRoom(roomId);
  };
};
