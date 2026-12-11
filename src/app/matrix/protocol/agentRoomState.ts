import {
  RoomEvent,
  RoomStateEvent,
  type MatrixEvent,
  type Room,
  type RoomMember,
  type RoomState,
} from 'matrix-js-sdk';
import { useEffect, useLayoutEffect, useMemo, useRef } from 'react';
import { useForceUpdate } from '../../lib/hooks/useForceUpdate';
import { isMindroomAgentUserIdForViewer } from './agentIdentity';
import { isTrustedMindroomAgent, subscribeAgentTrust } from './agentTrustStore';
import {
  isAgentTrustStateEvent,
  isMemberJoinedOrUnloaded,
  roomBoundRoster,
} from './roomAgentTrust';

export { isAgentTrustStateEvent, roomBoundRoster } from './roomAgentTrust';

/** Display-only roster recognition, including departed senders. Not an anchored trust check. */
export const isRoomBoundAgent = (room: Room, userId: string): boolean => {
  const bound = roomBoundRoster(room);
  return !!bound && (bound.boundUserId === userId || bound.roster.has(userId));
};

export type AgentRoomStateOptions = {
  /** Use viewer-authenticated and anchored trust for room-scoped agent self-state. */
  useRoomAwareTrust?: boolean;
};

/**
 * The state agents published about themselves, from agents still in the room. An agent known to have
 * left cannot clear its state, so it is ignored; one whose membership is not loaded yet, as with
 * lazy-loaded members, counts as joined until its member event says otherwise.
 */
export const selectAgentSelfState = (
  events: MatrixEvent[],
  viewerUserId: string | undefined,
  isJoined: (userId: string) => boolean
): MatrixEvent[] =>
  events.filter((event) => {
    const sender = event.getSender();
    return (
      !!sender &&
      event.getStateKey() === sender &&
      isMindroomAgentUserIdForViewer(sender, viewerUserId) &&
      isJoined(sender)
    );
  });

/** The room's current state of one type that its agents published about themselves. */
export const agentRoomState = (
  room: Room,
  eventType: string,
  { useRoomAwareTrust = false }: AgentRoomStateOptions = {}
): MatrixEvent[] => {
  const events = room.currentState.getStateEvents(eventType);
  if (useRoomAwareTrust)
    return events.filter((event) => {
      const sender = event.getSender();
      return (
        !!sender &&
        event.getStateKey() === sender &&
        isMemberJoinedOrUnloaded(room, sender) &&
        isTrustedMindroomAgent(sender, room.myUserId, room)
      );
    });
  return selectAgentSelfState(events, room.myUserId, (userId) =>
    isMemberJoinedOrUnloaded(room, userId)
  );
};

const sameEvents = (a: MatrixEvent[], b: MatrixEvent[]): boolean =>
  a.length === b.length && a.every((event, index) => event === b[index]);

/**
 * The room's agent state of this type, read again when it, an agent's membership, or the live state
 * changes. A room the client does not know (null) has none.
 */
const useAgentRoomStateEvents = (
  room: Room | null,
  eventType: string,
  { useRoomAwareTrust = false }: AgentRoomStateOptions = {}
): MatrixEvent[] => {
  const [version, refresh] = useForceUpdate();
  const events = useMemo(() => {
    void version;
    return room ? agentRoomState(room, eventType, { useRoomAwareTrust }) : [];
  }, [room, eventType, useRoomAwareTrust, version]);
  const renderedEvents = useRef(events);
  // Synchronously with the commit, so an event that lands before passive effects compares with what is shown.
  useLayoutEffect(() => {
    renderedEvents.current = events;
  }, [events]);
  useEffect(() => {
    if (!room) return undefined;
    const onState = (event: MatrixEvent) => {
      const type = event.getType();
      if (type === eventType || (useRoomAwareTrust && isAgentTrustStateEvent(type))) refresh();
    };
    // Sync hands an agent's member event over again with every batch it sends in, unchanged, so
    // render again only when a membership change adds or drops state.
    const onMember = (_event: MatrixEvent, _state: RoomState, member: RoomMember) => {
      const { userId } = member;
      if (
        !isMindroomAgentUserIdForViewer(userId, room.myUserId) &&
        !renderedEvents.current.some((e) => e.getSender() === userId) &&
        !(useRoomAwareTrust && isTrustedMindroomAgent(userId, room.myUserId, room))
      )
        return;
      if (
        !sameEvents(agentRoomState(room, eventType, { useRoomAwareTrust }), renderedEvents.current)
      )
        refresh();
    };
    room.on(RoomStateEvent.Events, onState);
    room.on(RoomStateEvent.Members, onMember);
    room.on(RoomEvent.CurrentStateUpdated, refresh);
    const stopTrust = useRoomAwareTrust
      ? subscribeAgentTrust((id) => {
          if (!id || id === room.roomId) refresh();
        }, room.client)
      : undefined;
    // Catch state or membership updates that landed between render and passive effect attachment.
    if (!sameEvents(agentRoomState(room, eventType, { useRoomAwareTrust }), renderedEvents.current))
      refresh();
    return () => {
      stopTrust?.();
      room.removeListener(RoomStateEvent.Events, onState);
      room.removeListener(RoomStateEvent.Members, onMember);
      room.removeListener(RoomEvent.CurrentStateUpdated, refresh);
    };
  }, [room, eventType, useRoomAwareTrust, refresh]);
  return events;
};

/** What `select` makes of the room's agent state of this type, read again only when that state could have changed. */
export const useAgentRoomState = <T>(
  room: Room | null,
  eventType: string,
  select: (events: MatrixEvent[]) => T,
  options?: AgentRoomStateOptions
): T => {
  const events = useAgentRoomStateEvents(room, eventType, options);
  return useMemo(() => select(events), [select, events]);
};
