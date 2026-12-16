import { EventType, type MatrixEvent, type Room } from 'matrix-js-sdk';
import { useMemo } from 'react';
import { isEventOrderedAfter } from '../matrix/editEvent';
import { useAgentTrustVersion } from '../matrix/hooks/useAgentTrustVersion';
import { useClientSyncReadiness } from '../matrix/hooks/useInitialClientCatchup';
import { useRoomActiveRuns } from '../matrix/hooks/useRoomActiveRuns';
import { useStateEvents } from '../matrix/hooks/useStateEvents';
import { MINDROOM_ACTIVE_RUNS_EVENT, type ActiveRun } from '../matrix/protocol/activeRunsContract';
import { isTrustedMindroomAgent } from '../matrix/protocol/agentTrustStore';
import { isMemberJoinedOrUnloaded } from '../matrix/protocol/roomAgentTrust';
import { readRunningSilentRun, type RunningSilentRun } from '../matrix/protocol/silentScheduleRun';
import { getRoomStatePermissions } from '../matrix/room';

export const useRoomRunningSilentRuns = (
  room: Room | undefined,
  events: readonly MatrixEvent[],
  decryptions?: number
) => {
  const { leases, fallbackPowerLevels } = useSilentRunLeases(room);
  const trustVersion = useAgentTrustVersion(room?.roomId, room?.client);
  return useMemo(() => {
    void decryptions;
    void trustVersion;
    return room ? selectRunningSilentRuns(room, events, leases, null, fallbackPowerLevels) : [];
  }, [decryptions, events, fallbackPowerLevels, leases, room, trustVersion]);
};

export const useSilentRunLeases = (room: Room | undefined) => {
  const { runs: leases } = useRoomActiveRuns(room ?? null);
  const powerLevels = useStateEvents(room, EventType.RoomPowerLevels).find(
    (event) => event.getStateKey() === '' && !event.isRedacted()
  );
  const caughtUp = useClientSyncReadiness(room?.client) === 'live';
  return { leases, fallbackPowerLevels: caughtUp ? powerLevels : undefined };
};

export const isRunningSilentRun = (
  room: Room,
  run: RunningSilentRun,
  leases: readonly ActiveRun[],
  fallbackPowerLevels: MatrixEvent | undefined
) =>
  run.event.getRoomId() === room.roomId &&
  isTrustedMindroomAgent(run.sender, room.myUserId, room) &&
  isMemberJoinedOrUnloaded(room, run.sender) &&
  !room.client.getSyncStateData?.()?.fromCache &&
  (leases.some(({ agentId, threadId }) => agentId === run.sender && threadId === run.threadId) ||
    // When current power levels deny Working, even a retained empty lease cannot describe the
    // current run. Use durable parent retirement instead, but only after catching up with sync.
    (!!fallbackPowerLevels &&
      !fallbackPowerLevels.isRedacted() &&
      !getRoomStatePermissions(room).stateEvent(MINDROOM_ACTIVE_RUNS_EVENT, run.sender)));

/** A responder's reply turns serialize under MessageTarget.lifecycle_key (room and thread). */
export function selectRunningSilentRuns(
  room: Room,
  events: readonly MatrixEvent[],
  leases: readonly ActiveRun[],
  threadId: string | null,
  fallbackPowerLevels?: MatrixEvent
): RunningSilentRun[] {
  const newest = new Map<string, RunningSilentRun>();
  for (const event of events) {
    const run = readRunningSilentRun(event);
    if (run?.threadId !== threadId || !isRunningSilentRun(room, run, leases, fallbackPowerLevels))
      continue;
    const previous = newest.get(run.sender);
    if (!previous || isEventOrderedAfter(event, previous.event)) newest.set(run.sender, run);
  }
  return [...newest.values()];
}
