import {
  ClientEvent,
  EventType,
  KnownMembership,
  RoomEvent,
  type MatrixClient,
  type Room,
} from 'matrix-js-sdk';
import { noUnsafeEventProps } from 'matrix-js-sdk/lib/utils';
import { isClientClosed } from './closeClient';

const readers = new WeakMap<Room, Set<() => void>>();
const stale = new WeakSet<Room>();

export const watchMemberList = (room: Room, read: () => void) => {
  const listeners = readers.get(room) ?? new Set<() => void>();
  readers.set(room, listeners);
  listeners.add(read);
  return () => listeners.delete(read);
};

// A candidate lookup is synchronous and may scan rooms we never opened. Only revisit a loaded list.
export const refreshStaleMembers = (room: Room) => {
  if (stale.has(room)) void room.loadMembersIfNeeded().catch(() => undefined);
};

// The SDK remembers a successful load forever, even across a timeline reset. Keep its contract
// for callers (notably encryption waits for the server), but show the saved list while it loads.
export const keepRoomMembersFresh = (mx: MatrixClient) => {
  const { store } = mx;
  const install = (room: Room) => {
    if (room.membersLoaded()) return;
    const { roomId } = room;
    let loading: Promise<boolean> | undefined;
    let generation = 0;
    const publish = () => {
      room.recalculate();
      readers.get(room)?.forEach((read) => read());
    };
    const load = async (started: number) => {
      const map = mx.getEventMapper();
      if (!room.membersLoaded()) {
        const saved = await store.getOutOfBandMembers(roomId);
        if (saved && started === generation) {
          room.currentState.markOutOfBandMembersStarted();
          room.currentState.setOutOfBandMembers(saved.filter(noUnsafeEventProps).map(map));
          publish();
        }
      }
      if (started !== generation || isClientClosed(mx)) throw new Error('Superseded member load');
      const before = new Map(room.getMembers().map((m) => [m.userId, m.events.member]));
      // The saved sync token can itself be hours old when replayed on launch.
      const { chunk } = await mx.members(roomId, undefined, KnownMembership.Leave);
      if (started !== generation || isClientClosed(mx)) throw new Error('Superseded member load');
      if (
        !chunk?.every(
          (e) => e.type === 'm.room.member' && e.room_id === roomId && noUnsafeEventProps(e)
        )
      )
        throw new Error('Invalid member list');
      const state = room.currentState;
      const unchanged = (id: string) => state.getMember(id)?.events.member === before.get(id);
      const fresh = chunk.filter((e) => unchanged(e.state_key));
      const present = new Set(chunk.map((e) => e.state_key));
      if (room.getMyMembership() === 'join' && !present.has(room.myUserId))
        throw new Error('Incomplete member list');
      // Update in place before pruning. Clearing all OOB members first replaces even unchanged
      // RoomMembers and emits membership events while the list is only partially rebuilt.
      const changes = fresh.filter((e) => before.get(e.state_key)?.getId() !== e.event_id);
      if (changes.length) state.setStateEvents(changes.map(map));
      for (const e of changes) state.getMember(e.state_key)?.markOutOfBand();
      for (const [id, event] of before) {
        if (present.has(id) || !unchanged(id) || event?.getContent().membership === 'leave')
          continue;
        delete state.members[id];
        state.events.get(EventType.RoomMember)?.delete(id);
      }
      if (!room.membersLoaded()) {
        state.markOutOfBandMembersStarted();
        state.setOutOfBandMembers([]);
      }
      publish();
      // IndexedDB puts by state key, it doesn't replace a room's snapshot.
      await store.clearOutOfBandMembers(roomId);
      if (started === generation)
        await store.setOutOfBandMembers(
          roomId,
          fresh.filter((e) => state.getMember(e.state_key)?.isOutOfBand())
        );
      return true;
    };
    room.loadMembersIfNeeded = () => {
      if (!loading || stale.has(room)) {
        stale.delete(room);
        const started = generation;
        loading = (loading?.catch(() => false) ?? Promise.resolve(false))
          .then(() => load(started))
          .catch((error: unknown) => {
            if (started === generation) {
              loading = undefined;
              if (room.membersLoaded()) stale.add(room);
            }
            throw error;
          });
      }
      return loading;
    };
    room.clearLoadedMembersIfNeeded = async () => {
      generation++;
      loading = undefined;
      stale.delete(room);
      room.currentState.clearOutOfBandMembers();
      await store.clearOutOfBandMembers(roomId);
    };
    room.on(RoomEvent.TimelineReset, (_, timeline) => {
      if ((!loading && !room.membersLoaded()) || timeline !== room.getUnfilteredTimelineSet())
        return;
      generation++;
      stale.add(room);
      if (readers.get(room)?.size) refreshStaleMembers(room);
    });
  };
  mx.getRooms().forEach(install);
  mx.on(ClientEvent.Room, install);
};
