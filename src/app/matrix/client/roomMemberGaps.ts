import { ClientEvent, RoomEvent, RoomStateEvent } from 'matrix-js-sdk';
import type { IStateEventWithRoomId, MatrixClient, Room } from 'matrix-js-sdk';
import { noUnsafeEventProps } from 'matrix-js-sdk/lib/utils';
import { isClientClosed } from './closeClient';

const readers = new WeakMap<Room, Set<() => void>>();
const onUse = new WeakMap<Room, () => void>();

export const refreshStaleMembers = (room: Room) => onUse.get(room)?.();

export const watchMemberList = (room: Room, read: () => void) => {
  const listeners = readers.get(room) ?? new Set<() => void>();
  readers.set(room, listeners);
  listeners.add(read);
  refreshStaleMembers(room);
  return () => listeners.delete(read);
};

const joined = (room: Room) =>
  room.client.clientRunning && !isClientClosed(room.client) && room.getMyMembership() === 'join';

// Unlike the SDK's initial request, include departures. Only map known leavers, so a long-lived
// public room's former members don't all become RoomMembers or go into the saved snapshot.
const refreshMembers = async (room: Room) => {
  const { client, roomId } = room;
  const before = new Map(room.getMembers().map((m) => [m.userId, m.events.member]));
  const { chunk } = await client.members(roomId);
  if (!joined(room) || !room.membersLoaded()) return;
  if (!chunk) throw new Error('Missing members');
  const changes = chunk.filter((e) => {
    const id = e.state_key;
    const previous = before.get(id);
    return (
      id !== room.myUserId &&
      e.room_id === roomId &&
      e.type === 'm.room.member' &&
      noUnsafeEventProps(e) &&
      (e.content.membership !== 'leave' || previous) &&
      previous?.getId() !== e.event_id &&
      room.getMember(id)?.events.member === previous
    );
  });
  if (changes.length) {
    room.currentState.setStateEvents(changes.map(client.getEventMapper()));
    for (const e of changes) room.getMember(e.state_key)?.markOutOfBand();
    room.recalculate();
    readers.get(room)?.forEach((read) => read());
  }
  // IndexedDB puts by state key rather than replacing the room.
  await client.store.clearOutOfBandMembers(roomId);
  if (joined(room))
    await client.store.setOutOfBandMembers(
      roomId,
      room
        .getMembers()
        .filter((m) => m.isOutOfBand() && m.membership !== 'leave')
        .map((m) => m.events.member?.event as IStateEventWithRoomId)
    );
};

const install = (room: Room) => {
  if (onUse.has(room)) return;
  let running = false;
  let stale = false;
  let retryAt = 0;
  const refresh = () => {
    if (!stale || running || Date.now() < retryAt || !joined(room) || !room.membersLoaded()) return;
    stale = false;
    running = true;
    void refreshMembers(room)
      .catch(() => {
        if (!stale) retryAt = Date.now() + 30_000;
        stale = true;
      })
      .finally(() => {
        running = false;
        if (stale) refresh();
      });
  };
  const markStale = () => {
    stale = true;
    if (readers.get(room)?.size) refresh();
  };
  onUse.set(room, refresh);
  // The SDK emits Update after installing the whole list. Its memoized promise resolves to
  // fromServer, so observing it here neither starts a load nor changes what callers await.
  const loaded = () => {
    if (!room.currentState.outOfBandMembersReady()) return;
    room.off(RoomStateEvent.Update, loaded);
    const gap = stale;
    const ready = room.loadMembersIfNeeded().then(
      (fromServer) => {
        onUse.set(room, refresh);
        if (!fromServer && !running) markStale();
        else if (gap) refresh();
      },
      () => undefined
    );
    // A caller already awaiting the SDK load can look up candidates before our callback runs.
    onUse.set(room, () => void ready.then(refresh));
  };
  room.on(RoomStateEvent.Update, loaded);
  loaded();
  room.on(RoomEvent.TimelineReset, (_, timeline) => {
    if (timeline !== room.getUnfilteredTimelineSet() || room.currentState.needsOutOfBandMembers())
      return;
    markStale();
  });
};

export const keepRoomMembersFresh = (mx: MatrixClient) => {
  mx.getRooms().forEach(install);
  mx.on(ClientEvent.Room, install);
};
