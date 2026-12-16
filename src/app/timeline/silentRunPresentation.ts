import {
  EventType,
  RoomMemberEvent,
  type MatrixEvent,
  type Room,
  type RoomMember,
} from 'matrix-js-sdk';
import { useCallback, useLayoutEffect, useMemo } from 'react';
import { useForceUpdate } from '../lib/hooks/useForceUpdate';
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
import { liveLinkedRoomEvent, useRecoveredRoomSilentRuns } from './useRecoveredRoomSilentRuns';

export const useRunningSilentRuns = (
  room: Room | undefined,
  events: readonly MatrixEvent[],
  threadId: string | null,
  decryptions?: number
) => {
  const { runs: leases } = useRoomActiveRuns(room ?? null);
  const levels = useStateEvents(room, EventType.RoomPowerLevels).find(
    (event) => event.getStateKey() === ''
  );
  const readiness = useClientSyncReadiness(room?.client);
  const fallback = readiness === 'live' ? levels : undefined;
  const trustVersion = useAgentTrustVersion(room?.roomId, room?.client);
  const [membershipRevision, refreshMembership] = useForceUpdate();
  useLayoutEffect(() => {
    if (!room) return undefined;
    // Fallback can change with membership even when the trust and lease snapshots stay the same.
    const onMembership = (_event: MatrixEvent, member: RoomMember, previous?: string) => {
      if (
        member.roomId === room.roomId &&
        (previous === undefined || (member.membership === 'join') !== (previous === 'join')) &&
        isTrustedMindroomAgent(member.userId, room.myUserId, room)
      )
        refreshMembership();
    };
    room.client.on(RoomMemberEvent.Membership, onMembership);
    return () => void room.client.removeListener(RoomMemberEvent.Membership, onMembership);
  }, [refreshMembership, room]);
  const canRecover = useCallback(
    (sender: string) => {
      void trustVersion;
      void membershipRevision;
      void readiness;
      return !!room && isRunningSilentSender(room, sender, leases, null, fallback);
    },
    [fallback, leases, membershipRevision, readiness, room, trustVersion]
  );
  const recovered = useRecoveredRoomSilentRuns(
    threadId === null && (fallback || leases.some((lease) => lease.threadId === null))
      ? room
      : undefined,
    canRecover
  );
  return useMemo(() => {
    void decryptions;
    void membershipRevision;
    void trustVersion;
    // Classic can keep displaying a disconnected segment after the SDK has replaced live.
    const candidates =
      threadId === null && room
        ? [
            ...events.filter((event) => {
              if (event.getType() !== SILENT_SCHEDULE_RUN_EVENT_TYPE) return false;
              const id = event.getId();
              return !!id && liveLinkedRoomEvent(room, id) === event;
            }),
            ...recovered.map((event) => liveLinkedRoomEvent(room, event.getId()!) ?? event),
          ]
        : events;
    return room ? selectRunningSilentRuns(room, candidates, leases, threadId, fallback) : [];
  }, [
    decryptions,
    events,
    fallback,
    leases,
    membershipRevision,
    recovered,
    room,
    threadId,
    trustVersion,
  ]);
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
      room.getMember(sender)?.membership === 'join' &&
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
