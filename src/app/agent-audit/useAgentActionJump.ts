import { useEffect } from 'react';
import { RoomEvent, type MatrixEvent, type Room } from 'matrix-js-sdk';
import { useForceUpdate } from '../lib/hooks/useForceUpdate';
import { isKnownRedactedEventId } from '../matrix/eventRevision';
import { useMatrixClient } from '../matrix/hooks/useMatrixClient';
import { isJoinedRoom } from '../navigation/routeVisibility';
import { useRoomNavigate } from '../navigation/useRoomNavigate';
import { visibleActionRoomId, type AgentAction } from './agentAuditTypes';

export const hasRedactedActionTarget = (
  { thread_id: threadId, event_id: eventId }: AgentAction,
  room: Room
) =>
  (!!threadId &&
    (isKnownRedactedEventId(room, threadId) ||
      room.getThread(threadId)?.rootEvent?.isRedacted() === true)) ||
  (!!eventId && eventId !== threadId && isKnownRedactedEventId(room, eventId));

export const useObserveAgentActionRedactions = (actions: AgentAction | AgentAction[]) => {
  const mx = useMatrixClient();
  const [, repaint] = useForceUpdate();
  useEffect(() => {
    const items = Array.isArray(actions) ? actions : [actions];
    const roomIds = new Set(items.map(visibleActionRoomId));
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
    const roomId = visibleActionRoomId(action);
    if (!roomId) return;
    const room = mx.getRoom(roomId);
    if (!room || !isJoinedRoom(room) || hasRedactedActionTarget(action, room)) return;
    const { thread_id: threadId, event_id: eventId } = action;
    beforeJump?.();
    if (threadId) navigateRoomThreadDirect(roomId, threadId, eventId || undefined);
    else if (eventId) navigateRoomFocusEvent(roomId, eventId);
    else navigateRoom(roomId);
  };
};
