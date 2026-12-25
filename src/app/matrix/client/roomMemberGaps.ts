import { ClientEvent, Method, RoomEvent, RoomStateEvent } from 'matrix-js-sdk';
import type { IStateEventWithRoomId, MatrixClient, Room } from 'matrix-js-sdk';
import { noUnsafeEventProps } from 'matrix-js-sdk/lib/utils';
import { isClientClosed } from './closeClient';

const REFRESH_TIMEOUT_MS = 30_000;
type Members = { chunk: IStateEventWithRoomId[] };
const readers = new WeakMap<Room, number>();
const onUse = new WeakMap<Room, () => void>();

export const refreshStaleMembers = (room: Room | null) => room && onUse.get(room)?.();

export const watchMemberList = (room: Room) => {
  readers.set(room, (readers.get(room) ?? 0) + 1);
  refreshStaleMembers(room);
  return () => readers.set(room, (readers.get(room) ?? 1) - 1);
};

const joined = (room: Room) =>
  room.client.clientRunning && !isClientClosed(room.client) && room.getMyMembership() === 'join';

// Unlike the SDK's initial request, include departures. Only map known leavers, so a long-lived
// public room's former members don't all become RoomMembers.
const refreshMembers = async (room: Room) => {
  const { client, roomId } = room;
  // The SDK reports loaded before emitting the first cached member, not after the last.
  await room.loadMembersIfNeeded();
  if (!joined(room) || !room.membersLoaded()) return;
  const before = new Map(room.getMembers().map((m) => [m.userId, m.events.member]));
  const path = `/rooms/${encodeURIComponent(roomId)}/members`;
  const opts = { localTimeoutMs: REFRESH_TIMEOUT_MS };
  const { chunk } = await client.http.authedRequest<Members>(Method.Get, path, {}, undefined, opts);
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
  if (!changes.length) return;
  room.currentState.setStateEvents(changes.map(client.getEventMapper()));
  // Let the SDK clear refresh-only members on leave, just like other lazy-loaded members.
  for (const e of changes) room.getMember(e.state_key)?.markOutOfBand();
  room.recalculate();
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
        retryAt = Date.now() + REFRESH_TIMEOUT_MS;
        stale = true;
      })
      .finally(() => {
        running = false;
        if (stale) refresh();
      });
  };
  const markStale = () => {
    stale = true;
    if (readers.get(room)) refresh();
  };
  onUse.set(room, refresh);
  // At Update the SDK has installed the list and memoized its fromServer promise.
  const loaded = () => {
    if (!room.currentState.outOfBandMembersReady()) return;
    room.off(RoomStateEvent.Update, loaded);
    const ready = room.loadMembersIfNeeded().then(
      (fromServer) => {
        if ((!fromServer || stale) && !running) markStale();
      },
      () => undefined
    );
    // A discovery already awaiting the SDK load may resume before our callback.
    onUse.set(room, () => void ready.then(refresh));
  };
  room.on(RoomStateEvent.Update, loaded);
  loaded();
  room.on(RoomEvent.TimelineReset, (_, timeline) => {
    if (timeline === room.getUnfilteredTimelineSet() && !room.currentState.needsOutOfBandMembers())
      markStale();
  });
};

export const keepRoomMembersFresh = (mx: MatrixClient) => {
  mx.getRooms().forEach(install);
  mx.on(ClientEvent.Room, install);
};
