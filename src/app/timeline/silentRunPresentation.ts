import {
  EventType,
  RoomStateEvent,
  type MatrixEvent,
  type Room,
  type RoomStateEventHandlerMap,
} from 'matrix-js-sdk';
import { useEffect, useMemo, useReducer } from 'react';
import { isEventOrderedAfter } from '../matrix/editEvent';
import { useAgentTrustVersion } from '../matrix/hooks/useAgentTrustVersion';
import { useClientSyncReadiness } from '../matrix/hooks/useInitialClientCatchup';
import { useRoomActiveRuns } from '../matrix/hooks/useRoomActiveRuns';
import { useStateEvents } from '../matrix/hooks/useStateEvents';
import { MINDROOM_ACTIVE_RUNS_EVENT, type ActiveRun } from '../matrix/protocol/activeRunsContract';
import { isTrustedMindroomAgent } from '../matrix/protocol/agentTrustStore';
import { isMemberJoinedOrUnloaded } from '../matrix/protocol/roomAgentTrust';
import {
  readRunningSilentRun,
  SILENT_SCHEDULE_RUN_EVENT_TYPE,
  type RunningSilentRun,
} from '../matrix/protocol/silentScheduleRun';
import { getRoomStatePermissions } from '../matrix/room';

export const useRunningSilentRuns = (
  room: Room | undefined,
  events: readonly MatrixEvent[],
  threadId: string | null,
  decryptions?: number
) => {
  const { leases, fallbackPowerLevels } = useSilentRunLeases(room);
  const trustVersion = useAgentTrustVersion(room?.roomId, room?.client);
  const [membershipVersion, refreshMembership] = useReducer((n: number) => n + 1, 0);
  useEffect(() => {
    if (!room || !events.length) return undefined;
    // Prefix trust and an empty lease can both stay unchanged when a fallback sender leaves.
    const onMember: RoomStateEventHandlerMap[RoomStateEvent.Members] = (_event, state, member) => {
      if (
        state === room.currentState &&
        events.some(
          (event) =>
            event.getType() === SILENT_SCHEDULE_RUN_EVENT_TYPE &&
            event.getSender() === member.userId
        )
      ) {
        refreshMembership();
      }
    };
    room.on(RoomStateEvent.Members, onMember);
    return () => void room.off(RoomStateEvent.Members, onMember);
  }, [events, room]);
  return useMemo(() => {
    void decryptions;
    void membershipVersion;
    void trustVersion;
    return room ? selectRunningSilentRuns(room, events, leases, threadId, fallbackPowerLevels) : [];
  }, [
    decryptions,
    events,
    fallbackPowerLevels,
    leases,
    membershipVersion,
    room,
    threadId,
    trustVersion,
  ]);
};

const useSilentRunLeases = (room: Room | undefined) => {
  const { runs: leases } = useRoomActiveRuns(room ?? null);
  const powerLevels = useStateEvents(room, EventType.RoomPowerLevels).find(
    (event) => event.getStateKey() === '' && !event.isRedacted()
  );
  const caughtUp = useClientSyncReadiness(room?.client) === 'live';
  return { leases, fallbackPowerLevels: caughtUp ? powerLevels : undefined };
};

const isRunningSilentRun = (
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
