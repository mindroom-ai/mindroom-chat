import { useCallback, useSyncExternalStore } from 'react';
import {
  Direction,
  EventType,
  RoomEvent,
  RoomStateEvent,
  type Room,
  type RoomMember,
  type RoomStateEventHandlerMap,
} from 'matrix-js-sdk';
import {
  LIVE_TIMELINE_CHAIN_CHANGED,
  type EventTimelineSetHandlerMap,
} from 'matrix-js-sdk/lib/models/event-timeline-set';
import { matchesEnum } from '../../lib/matchesEnum';
import { memberMayUseHistoricalName } from '../room';

const observers = new WeakMap<Room, ReturnType<typeof observeMembers>>();
let version = 0;

export const memberPresentation = (member: RoomMember) => {
  const membershipEvent = member.events.member;
  const eventName: unknown = membershipEvent?.getContent().displayname;
  const previousName: unknown = membershipEvent?.getPrevContent().displayname;
  return [
    member.membership,
    member.rawDisplayName,
    member.disambiguate,
    member.getMxcAvatarUrl(),
    member.isOutOfBand(),
    // A departure with no name can use the history or previous content of its membership event.
    membershipEvent?.getId(),
    eventName,
    previousName,
  ] as const;
};

type Presentation = ReturnType<typeof memberPresentation>;
export const samePresentation = (a: Presentation | undefined, b: Presentation) =>
  a !== undefined && b.every((value, index) => value === a[index]);

type Version = { version: number };
const nextVersion = (): Version => ({ version: ++version });

type Reading = {
  state: Room['currentState'];
  count: number;
  members: WeakMap<RoomMember, Presentation>;
  historyUsers: Set<string>;
};

function readMembers(room: Room, previous?: Reading) {
  const all = room.getMembers();
  const historyUsers = new Set<string>();
  const members = new WeakMap<RoomMember, Presentation>();
  let unchanged = previous?.state === room.currentState && previous.count === all.length;
  for (const member of all) {
    const presentation = memberPresentation(member);
    members.set(member, presentation);
    if (unchanged && !samePresentation(previous?.members.get(member), presentation))
      unchanged = false;
    if (memberMayUseHistoricalName(member)) historyUsers.add(member.userId);
  }
  return {
    reading: { state: room.currentState, count: all.length, members, historyUsers },
    unchanged,
  };
}

// Only needed without an observer, when pagination or a link can change history before subscribe.
// Compare segment boundaries without scanning their events.
function historyBoundary(room: Room, reading: Reading) {
  const boundary: unknown[] = [];
  if (!reading.historyUsers.size) return boundary;
  for (
    let timeline: ReturnType<Room['getLiveTimeline']> | null = room.getLiveTimeline();
    timeline;
    timeline = timeline.getNeighbouringTimeline(Direction.Backward)
  ) {
    const events = timeline.getEvents();
    boundary.push(timeline, timeline.getBaseIndex(), events.length, events[0], events.at(-1));
  }
  return boundary;
}

// React holds the cold token from render through subscribe, even across a yielded render.
// An abandoned render installs no SDK callbacks and leaves no strongly held reading.
const coldTokens = new WeakMap<Room, WeakRef<Version>>();
const coldReadings = new WeakMap<Version, { reading: Reading; boundary: unknown[] }>();

function readUnobserved(room: Room) {
  const previous = coldTokens.get(room)?.deref();
  if (previous) return previous;
  const token = nextVersion();
  const { reading } = readMembers(room);
  coldTokens.set(room, new WeakRef(token));
  coldReadings.set(token, { reading, boundary: historyBoundary(room, reading) });
  return token;
}

function observeMembers(room: Room) {
  const cold = coldTokens.get(room)?.deref();
  const rendered = cold && coldReadings.get(cold);
  coldTokens.delete(room);
  if (cold) coldReadings.delete(cold);
  const initial = readMembers(room, rendered?.reading);
  let { reading } = initial;
  let token = nextVersion();
  if (initial.unchanged && cold && rendered) {
    const boundary = historyBoundary(room, reading);
    if (
      boundary.length === rendered.boundary.length &&
      boundary.every((value, index) => value === rendered.boundary[index])
    ) {
      token = cold;
    }
  }
  let dirty = false;
  const listeners = new Set<() => void>();
  const timelineSet = room.getUnfilteredTimelineSet();
  const publish = () => {
    dirty = false;
    token = nextVersion();
    listeners.forEach((notify) => notify());
  };
  // Lazy-loaded sync can resupply the unchanged sender state with every message or edit.
  const onMembers: RoomStateEventHandlerMap[RoomStateEvent.Members] = (_event, state, member) => {
    if (room.currentState !== state) return;
    const next = memberPresentation(member);
    if (samePresentation(reading.members.get(member), next)) return;
    reading.members.set(member, next);
    if (memberMayUseHistoricalName(member)) reading.historyUsers.add(member.userId);
    else reading.historyUsers.delete(member.userId);
    dirty = true;
  };
  // Publish after the SDK applies the full batch, including its name disambiguation updates.
  const onUpdate: RoomStateEventHandlerMap[RoomStateEvent.Update] = (state) => {
    if (room.currentState === state && dirty) publish();
  };
  const onState = () => {
    ({ reading } = readMembers(room));
    publish();
  };
  const onTimeline: EventTimelineSetHandlerMap[RoomEvent.Timeline] = (
    event,
    _room,
    _start,
    _removed,
    data
  ) => {
    if (
      matchesEnum(event.getType(), EventType.RoomMember) &&
      reading.historyUsers.has(event.getStateKey() ?? '') &&
      data?.timeline &&
      timelineSet.isTimelineInLiveChain(data.timeline)
    ) {
      publish();
    }
  };
  const onHistoryLink = () => {
    if (reading.historyUsers.size) publish();
  };
  room.on(RoomStateEvent.Members, onMembers);
  room.on(RoomStateEvent.Update, onUpdate);
  room.on(RoomEvent.CurrentStateUpdated, onState);
  timelineSet.on(RoomEvent.Timeline, onTimeline);
  timelineSet.on(LIVE_TIMELINE_CHAIN_CHANGED, onHistoryLink);
  timelineSet.on(RoomEvent.TimelineReset, onHistoryLink);
  return {
    getSnapshot: () => token,
    listeners,
    stop: () => {
      room.removeListener(RoomStateEvent.Members, onMembers);
      room.removeListener(RoomStateEvent.Update, onUpdate);
      room.removeListener(RoomEvent.CurrentStateUpdated, onState);
      timelineSet.removeListener(RoomEvent.Timeline, onTimeline);
      timelineSet.removeListener(LIVE_TIMELINE_CHAIN_CHANGED, onHistoryLink);
      timelineSet.removeListener(RoomEvent.TimelineReset, onHistoryLink);
    },
  };
}

const canObserve = (room: Room | undefined | null): room is Room =>
  !!room?.currentState &&
  typeof room.on === 'function' &&
  typeof room.getUnfilteredTimelineSet === 'function';

/** Invalidate titles, names and avatars only when the room's member presentation may change. */
export function useRoomMemberPresentationVersion(room?: Room | null): number | undefined {
  const subscribe = useCallback(
    (notify: () => void) => {
      if (!canObserve(room)) return () => undefined;
      const observer = observers.get(room) ?? observeMembers(room);
      observers.set(room, observer);
      observer.listeners.add(notify);
      return () => {
        if (!observer.listeners.delete(notify) || observer.listeners.size) return;
        observer.stop();
        observers.delete(room);
      };
    },
    [room]
  );
  const snapshot = useCallback(
    () =>
      canObserve(room) ? (observers.get(room)?.getSnapshot() ?? readUnobserved(room)) : undefined,
    [room]
  );
  return useSyncExternalStore(subscribe, snapshot, snapshot)?.version;
}
