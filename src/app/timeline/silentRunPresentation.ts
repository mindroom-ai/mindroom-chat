import {
  EventType,
  RoomStateEvent,
  type MatrixEvent,
  type Room,
  type RoomStateEventHandlerMap,
} from 'matrix-js-sdk';
import { useCallback, useEffect, useMemo, useReducer } from 'react';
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
import { useRecoveredRoomSilentRuns } from './useRecoveredRoomSilentRuns';

export const useRunningSilentRuns = (
  room: Room | undefined,
  events: readonly MatrixEvent[],
  threadId: string | null,
  decryptions?: number
) => {
  const { leases, fallbackPowerLevels } = useSilentRunLeases(room);
  const trustVersion = useAgentTrustVersion(room?.roomId, room?.client);
  const canRecover = useCallback(
    (sender: string) => {
      void trustVersion;
      return !!room && isRunningSilentSender(room, sender, leases, null, fallbackPowerLevels);
    },
    [fallbackPowerLevels, leases, room, trustVersion]
  );
  const recovered = useRecoveredRoomSilentRuns(
    threadId === null && (fallbackPowerLevels || leases.some((lease) => lease.threadId === null))
      ? room
      : undefined,
    canRecover
  );
  const candidates = useMemo(() => {
    if (!recovered.length) return events;
    const loadedIds = new Set(events.map((event) => event.getId()));
    return [...events, ...recovered.filter((event) => !loadedIds.has(event.getId()))];
  }, [events, recovered]);
  const [membershipVersion, refreshMembership] = useReducer((n: number) => n + 1, 0);
  useEffect(() => {
    if (!room || !candidates.length) return undefined;
    // Prefix trust and an empty lease can both stay unchanged when a fallback sender leaves.
    const onMember: RoomStateEventHandlerMap[RoomStateEvent.Members] = (_event, state, member) => {
      if (
        state === room.currentState &&
        candidates.some(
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
  }, [candidates, room]);
  return useMemo(() => {
    void decryptions;
    void membershipVersion;
    void trustVersion;
    return room
      ? selectRunningSilentRuns(room, candidates, leases, threadId, fallbackPowerLevels)
      : [];
  }, [
    candidates,
    decryptions,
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

const isRunningSilentSender = (
  room: Room,
  sender: string,
  leases: readonly ActiveRun[],
  scope: string | null,
  fallbackPowerLevels: MatrixEvent | undefined
) =>
  isTrustedMindroomAgent(sender, room.myUserId, room) &&
  isMemberJoinedOrUnloaded(room, sender) &&
  !room.client.isUserIgnored?.(sender) &&
  !room.client.getSyncStateData?.()?.fromCache &&
  (leases.some(({ agentId, threadId }) => agentId === sender && threadId === scope) ||
    // When current power levels deny Working, even a retained empty lease cannot describe the
    // current run. Use durable parent retirement instead, but only after catching up with sync.
    (!!fallbackPowerLevels &&
      !fallbackPowerLevels.isRedacted() &&
      !getRoomStatePermissions(room).stateEvent(MINDROOM_ACTIVE_RUNS_EVENT, sender)));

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
    if (
      run?.threadId !== threadId ||
      event.getRoomId() !== room.roomId ||
      !isRunningSilentSender(room, run.sender, leases, threadId, fallbackPowerLevels)
    ) {
      continue;
    }
    const previous = newest.get(run.sender);
    if (!previous || isEventOrderedAfter(event, previous.event)) newest.set(run.sender, run);
  }
  return [...newest.values()];
}
