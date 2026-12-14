import { useEffect } from 'react';
import { MatrixEventEvent, RoomEvent, type MatrixEvent, type Room } from 'matrix-js-sdk';
import { useForceUpdate } from '../lib/hooks/useForceUpdate';
import { isKnownRedactedEventId } from '../matrix/eventRevision';
import { useMatrixClient } from '../matrix/hooks/useMatrixClient';
import { isJoinedRoom } from '../navigation/routeVisibility';
import { useRoomNavigate } from '../navigation/useRoomNavigate';
import { focusRoomTimelineOptions } from '../routes/roomNavigateState';
import { isPendingApprovalAction, visibleActionRoomId, type AgentAction } from './agentAuditTypes';

export const hasRedactedActionTarget = (
  { thread_id: threadId, event_id: eventId }: AgentAction,
  room: Room
) =>
  (!!threadId &&
    (isKnownRedactedEventId(room, threadId) ||
      room.getThread(threadId)?.rootEvent?.isRedacted() === true)) ||
  (!!eventId && eventId !== threadId && isKnownRedactedEventId(room, eventId));

export const useObserveAgentActionTargets = (actions: AgentAction | AgentAction[]) => {
  const mx = useMatrixClient();
  const [, repaint] = useForceUpdate();
  useEffect(() => {
    const items = Array.isArray(actions) ? actions : [actions];
    const roomIds = new Set(items.map(visibleActionRoomId));
    const threadIds = new Set(items.map((action) => action.thread_id));
    const onRedaction = (_event: MatrixEvent, room: Room | undefined) => {
      if (room && roomIds.has(room.roomId)) repaint();
    };
    // Withdrawing a bundled edit replaces the root's effective text without a room redaction.
    const onReplaced = (event: MatrixEvent) => {
      const roomId = event.getRoomId();
      const id = event.getId();
      if (roomId && id && roomIds.has(roomId) && threadIds.has(id)) repaint();
    };
    mx.on(RoomEvent.Redaction, onRedaction);
    mx.on(RoomEvent.RedactionCancelled, onRedaction);
    mx.on(MatrixEventEvent.Replaced, onReplaced);
    return () => {
      mx.removeListener(RoomEvent.Redaction, onRedaction);
      mx.removeListener(RoomEvent.RedactionCancelled, onRedaction);
      mx.removeListener(MatrixEventEvent.Replaced, onReplaced);
    };
  }, [mx, actions, repaint]);
};

export const useAgentActionJump = () => {
  const mx = useMatrixClient();
  const { navigateRoom, navigateRoomFocusEvent, navigateRoomThreadDirect } = useRoomNavigate();
  return (action: AgentAction, beforeJump?: () => void) => {
    const roomId = visibleActionRoomId(action);
    if (!roomId) return;
    const room = mx.getRoom(roomId);
    if (!room || !isJoinedRoom(room) || hasRedactedActionTarget(action, room)) return;
    const { thread_id: threadId, event_id: eventId } = action;
    beforeJump?.();
    if (threadId) navigateRoomThreadDirect(roomId, threadId, eventId || undefined);
    else if (eventId && isPendingApprovalAction(action))
      navigateRoomFocusEvent(roomId, eventId, focusRoomTimelineOptions);
    else if (eventId) navigateRoomFocusEvent(roomId, eventId);
    else navigateRoom(roomId);
  };
};
