import type { MatrixEvent, Room } from 'matrix-js-sdk';
import { useMemo } from 'react';
import { isTrustedMindroomAgent } from '../matrix/protocol/agentTrustStore';
import { useAgentTrustVersion } from '../matrix/hooks/useAgentTrustVersion';
import {
  MINDROOM_SCHEDULED_SLOT_EVENT,
  MINDROOM_SCHEDULED_TASK_EVENT,
} from '../matrix/protocol/scheduledTaskContract';
import { useStateEvents } from '../matrix/hooks/useStateEvents';

/**
 * The room's current schedule state written by trusted MindRoom accounts.
 * State from anyone else is not a schedule, even if they have power to publish it.
 */
export const useScheduledTaskEvents = (room: Room): MatrixEvent[] => {
  const tasks = useStateEvents(room, MINDROOM_SCHEDULED_TASK_EVENT);
  const slots = useStateEvents(room, MINDROOM_SCHEDULED_SLOT_EVENT);
  const trustVersion = useAgentTrustVersion(room.roomId);
  return useMemo(() => {
    void trustVersion;
    return [...tasks, ...slots].filter((event) =>
      isTrustedMindroomAgent(event.getSender(), room.myUserId, room)
    );
  }, [tasks, slots, room, trustVersion]);
};
