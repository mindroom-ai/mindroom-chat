import { EventType, type MatrixEvent, type Room } from 'matrix-js-sdk';
import { isEventOrderedAfter } from '../matrix/editEvent';
import { useClientSyncReadiness } from '../matrix/hooks/useInitialClientCatchup';
import { useRoomActiveRuns } from '../matrix/hooks/useRoomActiveRuns';
import { useStateEvents } from '../matrix/hooks/useStateEvents';
import { MINDROOM_ACTIVE_RUNS_EVENT, type ActiveRun } from '../matrix/protocol/activeRunsContract';
import { isTrustedMindroomAgent } from '../matrix/protocol/agentTrustStore';
import { isMemberJoinedOrUnloaded } from '../matrix/protocol/roomAgentTrust';
import { readRunningSilentRun, type RunningSilentRun } from '../matrix/protocol/silentScheduleRun';
import { getRoomStatePermissions, getStateEvent } from '../matrix/room';

// A newly published empty lease changes the denied-state fallback even if the active set is empty.
export const useSilentRunLeases = (room: Room | undefined) => {
  const { runs: leases } = useRoomActiveRuns(room ?? null);
  const leaseOwners = useStateEvents(room, MINDROOM_ACTIVE_RUNS_EVENT)
    .map((event) => event.getStateKey())
    .join('\0');
  const syncReadiness = useClientSyncReadiness(room?.client);
  return { leases, leaseOwners, syncReadiness };
};

export const isRunningSilentRun = (
  room: Room,
  run: RunningSilentRun,
  leases: readonly ActiveRun[]
) =>
  run.event.getRoomId() === room.roomId &&
  isTrustedMindroomAgent(run.sender, room.myUserId, room) &&
  isMemberJoinedOrUnloaded(room, run.sender) &&
  !room.client.getSyncStateData?.()?.fromCache &&
  (leases.some(({ agentId, threadId }) => agentId === run.sender && threadId === run.threadId) ||
    // Rooms that never allowed this agent to publish Working use durable parent retirement.
    // Never bypass a known empty or expired lease, or guess when a run should expire.
    (!!getStateEvent(room, EventType.RoomPowerLevels) &&
      !getStateEvent(room, MINDROOM_ACTIVE_RUNS_EVENT, run.sender) &&
      !getRoomStatePermissions(room).stateEvent(MINDROOM_ACTIVE_RUNS_EVENT, run.sender)));

/** A responder's reply turns serialize under MessageTarget.lifecycle_key (room and thread). */
export function selectRunningSilentRuns(
  room: Room,
  events: readonly MatrixEvent[],
  leases: readonly ActiveRun[],
  threadId: string | null
): RunningSilentRun[] {
  const newest = new Map<string, RunningSilentRun>();
  for (const event of events) {
    const run = readRunningSilentRun(event);
    if (run?.threadId !== threadId || !isRunningSilentRun(room, run, leases)) continue;
    const previous = newest.get(run.sender);
    if (!previous || isEventOrderedAfter(event, previous.event)) newest.set(run.sender, run);
  }
  return [...newest.values()];
}
