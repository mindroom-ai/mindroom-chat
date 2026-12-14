import { useMatrixClient } from '../matrix/hooks/useMatrixClient';
import { isJoinedRoom } from '../navigation/routeVisibility';
import { useRoomNavigate } from '../navigation/useRoomNavigate';
import { isRedactedAction } from './agentActionTimeline';
import type { AgentAction } from './agentAuditTypes';

export const actionJumpLabel = (action: AgentAction) => {
  if (action.category === 'approval' && action.status === 'running' && action.event_id)
    return 'featureUi.agentAudit.timeline.review';
  if (action.thread_id) return 'thread.chip';
  if (action.event_id) return 'featureUi.savedMessages.message';
  return 'featureUi.agentAudit.room';
};

export const useAgentActionJump = () => {
  const mx = useMatrixClient();
  const { navigateRoom, navigateRoomFocusEvent, navigateRoomThreadDirect } = useRoomNavigate();
  return (action: AgentAction, beforeJump?: () => void) => {
    const { room_id: roomId, thread_id: threadId, event_id: eventId } = action;
    if (!roomId || isRedactedAction(action) || !isJoinedRoom(mx.getRoom(roomId))) return;
    beforeJump?.();
    if (threadId) navigateRoomThreadDirect(roomId, threadId, eventId || undefined);
    else if (eventId) navigateRoomFocusEvent(roomId, eventId);
    else navigateRoom(roomId);
  };
};
