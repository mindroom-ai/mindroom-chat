import type { MatrixEvent, Room } from 'matrix-js-sdk';
import { useMemo } from 'react';
import { isTrustedMindroomAgent } from '../matrix/protocol/agentTrustStore';
import { useAgentTrustVersion } from '../matrix/hooks/useAgentTrustVersion';
import { MINDROOM_SCHEDULED_TASK_EVENT } from '../matrix/protocol/scheduledTaskContract';
import { useStateEvents } from '../matrix/hooks/useStateEvents';

/**
 * The room's scheduled-task state written by MindRoom accounts on the viewer's homeserver.
 * Any member with state power can write this event type, and the backend runs only the
 * tasks its own accounts wrote, so state from anyone else is not a schedule.
 */
export const useScheduledTaskEvents = (room: Room): MatrixEvent[] => {
  const events = useStateEvents(room, MINDROOM_SCHEDULED_TASK_EVENT);
  const trustVersion = useAgentTrustVersion(room.roomId);
  return useMemo(() => {
    void trustVersion;
    return events.filter((event) => isTrustedMindroomAgent(event.getSender(), room.myUserId, room));
  }, [events, room, trustVersion]);
};
