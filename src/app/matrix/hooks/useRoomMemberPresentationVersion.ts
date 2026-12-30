import { useCallback, useSyncExternalStore } from 'react';
import { RoomEvent, RoomStateEvent, type Room, type RoomMember } from 'matrix-js-sdk';

const observers = new WeakMap<Room, ReturnType<typeof observeMembers>>();

const memberPresentation = (member: RoomMember) => {
  const membershipEvent = member.events.member;
  const previousName: unknown = membershipEvent?.getPrevContent().displayname;
  return [
    member.membership,
    member.rawDisplayName,
    member.disambiguate,
    member.getMxcAvatarUrl(),
    member.isOutOfBand(),
    // A departure with no name can use the history or previous content of its membership event.
    membershipEvent?.getId(),
    previousName,
  ] as const;
};

function observeMembers(room: Room) {
  let version = 0;
  let dirty = false;
  const listeners = new Set<() => void>();
  const readMembers = () =>
    new WeakMap(room.getMembers().map((member) => [member, memberPresentation(member)] as const));
  let members = readMembers();
  const publish = () => {
    dirty = false;
    version += 1;
    listeners.forEach((notify) => notify());
  };
  // Lazy-loaded sync can resupply the unchanged sender state with every message or edit.
  room.on(RoomStateEvent.Members, (_event, state, member) => {
    if (room.currentState !== state) return;
    const previous = members.get(member);
    const next = memberPresentation(member);
    if (previous && next.every((value, index) => value === previous[index])) return;
    members.set(member, next);
    dirty = true;
  });
  // Publish after the SDK applies the full batch, including its name disambiguation updates.
  room.on(RoomStateEvent.Update, (state) => {
    if (room.currentState === state && dirty) publish();
  });
  room.on(RoomEvent.CurrentStateUpdated, () => {
    members = readMembers();
    publish();
  });
  return { getVersion: () => version, listeners };
}

const getObserver = (room: Room | undefined | null) => {
  if (!room?.currentState || typeof room.on !== 'function') return undefined;
  let observer = observers.get(room);
  if (!observer) {
    // One source per SDK room, collected with that room, even while no rows are mounted.
    observer = observeMembers(room);
    observers.set(room, observer);
  }
  return observer;
};

/** Invalidate titles, names and avatars only when the room's member presentation may change. */
export function useRoomMemberPresentationVersion(room?: Room | null): number | undefined {
  const subscribe = useCallback(
    (notify: () => void) => {
      const listeners = getObserver(room)?.listeners;
      listeners?.add(notify);
      return () => void listeners?.delete(notify);
    },
    [room]
  );
  const snapshot = useCallback(() => getObserver(room)?.getVersion(), [room]);
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}
