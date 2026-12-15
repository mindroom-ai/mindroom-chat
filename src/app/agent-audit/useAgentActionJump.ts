import { useEffect } from 'react';
import { MatrixEventEvent, RoomEvent, type MatrixEvent, type Room } from 'matrix-js-sdk';
import { useForceUpdate } from '../lib/hooks/useForceUpdate';
import { isKnownRedactedEventId } from '../matrix/eventRevision';
import { useMatrixClient } from '../matrix/hooks/useMatrixClient';
import { isJoinedRoom } from '../navigation/routeVisibility';
import { useRoomNavigate } from '../navigation/useRoomNavigate';
import { focusRoomTimelineOptions } from '../routes/roomNavigateState';
import { visibleActionRoomId, type AgentAction } from './agentAuditTypes';

export const hasRedactedActionTarget = (
  { thread_id: threadId, event_id: eventId }: AgentAction,
  room: Room
) =>
  (!!threadId &&
    (isKnownRedactedEventId(room, threadId) ||
      room.getThread(threadId)?.rootEvent?.isRedacted() === true)) ||
  (!!eventId && eventId !== threadId && isKnownRedactedEventId(room, eventId));

export const useObserveAgentActionTargets = (actions: AgentAction[]) => {
  const mx = useMatrixClient();
  const [, repaint] = useForceUpdate();
  useEffect(() => {
    const roomIds = new Set(actions.map(visibleActionRoomId));
    const threadIds = new Set(actions.map((action) => action.thread_id));
    const onRedaction = (_event: MatrixEvent, room: Room | undefined) => {
      if (room && roomIds.has(room.roomId)) repaint();
    };
    // Decrypting or replacing a root (or its edit) can change its title.
    const onTitleChanged = (event: MatrixEvent) => {
      const roomId = event.getRoomId();
      const relation = event.getRelation();
      const id = relation?.rel_type === 'm.replace' ? relation.event_id : event.getId();
      if (roomId && id && roomIds.has(roomId) && threadIds.has(id)) repaint();
    };
    mx.on(RoomEvent.Redaction, onRedaction);
    mx.on(RoomEvent.RedactionCancelled, onRedaction);
    mx.on(MatrixEventEvent.Replaced, onTitleChanged);
    mx.on(MatrixEventEvent.Decrypted, onTitleChanged);
    return () => {
      mx.removeListener(RoomEvent.Redaction, onRedaction);
      mx.removeListener(RoomEvent.RedactionCancelled, onRedaction);
      mx.removeListener(MatrixEventEvent.Replaced, onTitleChanged);
      mx.removeListener(MatrixEventEvent.Decrypted, onTitleChanged);
    };
  }, [mx, actions, repaint]);
};

export const useAgentActionJump = (isTargetRedacted: typeof hasRedactedActionTarget) => {
  const mx = useMatrixClient();
  const { navigateRoom, navigateRoomFocusEvent, navigateRoomThreadDirect } = useRoomNavigate();
  return (action: AgentAction, beforeJump?: () => void) => {
    const roomId = visibleActionRoomId(action);
    if (!roomId) return;
    const room = mx.getRoom(roomId);
    if (!room || !isJoinedRoom(room) || isTargetRedacted(action, room)) return;
    const { thread_id: threadId, event_id: eventId } = action;
    beforeJump?.();
    if (threadId) navigateRoomThreadDirect(roomId, threadId, eventId || undefined);
    else if (eventId && action.category === 'approval')
      navigateRoomFocusEvent(roomId, eventId, focusRoomTimelineOptions);
    else if (eventId) navigateRoomFocusEvent(roomId, eventId);
    else navigateRoom(roomId);
  };
};
