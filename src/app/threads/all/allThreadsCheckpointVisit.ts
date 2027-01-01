import type { MatrixClient, Room } from 'matrix-js-sdk';
import {
  ALL_THREADS_LOCATION_ROOM,
  captureCacheStoreWriteLease,
  isCacheStoreWriteLeaseCurrent,
  type ThreadFactCursor,
} from '../../event-store/cache/eventRepository';
import type { SyncEngine } from '../../event-store/engine/types';
import { isJoined } from '../../matrix/state/roomList';
import { setRetainedThreadEditOwner } from '../cross-room/threadSignalsReader';
import { createCheckpointProjections } from './allThreadsProjection';
import { createCheckpointWindow, type RoomSnapshot } from './allThreadsCheckpointWindow';

export const joined = (mx: MatrixClient, room: Room) =>
  isJoined(room) && mx.getRoom(room.roomId) === room;

export const holdsRoom = (
  mx: MatrixClient,
  held: RoomSnapshot | undefined,
  room: Room
): held is RoomSnapshot => held?.room === room && held.current() && joined(mx, room);

const createVisit = (engine: SyncEngine | undefined) => ({
  engine,
  dirty: new Set<string>(),
  timer: undefined as ReturnType<typeof setTimeout> | undefined,
  ...createCheckpointWindow(),
  projections: createCheckpointProjections(),
  next: undefined as ThreadFactCursor | undefined,
  placement: undefined as { priority: readonly string[]; coldPosition: boolean } | undefined,
  locationLease: engine?.isStarted()
    ? captureCacheStoreWriteLease(engine.sessionId, ALL_THREADS_LOCATION_ROOM)
    : undefined,
});

type Visit = ReturnType<typeof createVisit>;
// Global retains its visit; Space keeps only its most recent completed first page.
const globalVisits = new WeakMap<MatrixClient, Visit>();
const spaceVisits = new WeakMap<MatrixClient, { space: Room; visit: Visit }>();

const valid = (visit: Visit | undefined): visit is Visit =>
  !!visit?.engine?.isStarted() &&
  !!visit.locationLease &&
  isCacheStoreWriteLeaseCurrent(visit.locationLease);

const matchesSpace = (visit: Visit, space: Room, rooms: ReadonlyMap<string, Room>) =>
  valid(visit) &&
  joined(space.client, space) &&
  visit.rooms.size === rooms.size &&
  [...rooms.values()].every((room) => holdsRoom(space.client, visit.rooms.get(room.roomId), room));

export const openCheckpointVisit = (
  mx: MatrixClient,
  engine: SyncEngine | undefined,
  global: boolean | undefined,
  space: Room | undefined,
  rooms: ReadonlyMap<string, Room>,
  searchRooms?: ReadonlySet<string>
) => {
  if (global) {
    const visit = globalVisits.get(mx);
    if (valid(visit) && visit.engine === engine) return visit;
  } else if (space) {
    const held = spaceVisits.get(mx);
    if (
      held?.space === space &&
      held.visit.engine === engine &&
      matchesSpace(held.visit, space, rooms) &&
      [...(searchRooms ?? [])].every(
        (id) =>
          !rooms.get(id)?.hasEncryptionStateEvent() || held.visit.completedSearchRooms?.has(id)
      )
    ) {
      held.visit.rooms.forEach((room) => room.retainEdits());
      return held.visit;
    }
  }
  return createVisit(engine);
};

export const editTargetRoot = (room: Room, targetId: string, visit: Visit | undefined) => {
  if (!valid(visit)) return undefined;
  const held = visit.rooms.get(room.roomId);
  return holdsRoom(room.client, held, room) ? held.editTargetRoot(targetId) : undefined;
};

const retainedEditTargetRoot = (room: Room, targetId: string) =>
  editTargetRoot(room, targetId, globalVisits.get(room.client));

export const retainGlobalVisit = (mx: MatrixClient, visit: Visit) => {
  globalVisits.set(mx, visit);
  setRetainedThreadEditOwner(mx, retainedEditTargetRoot);
};

export const retainsSpaceVisit = (mx: MatrixClient, visit: Visit) =>
  spaceVisits.get(mx)?.visit === visit;

export const retainSpaceVisit = (
  mx: MatrixClient,
  space: Room,
  visit: Visit,
  rooms: ReadonlyMap<string, Room>
) => {
  if (matchesSpace(visit, space, rooms)) spaceVisits.set(mx, { space, visit });
};

export const forgetSpaceVisit = (
  mx: MatrixClient,
  space: Room,
  visit: Visit,
  rooms?: ReadonlyMap<string, Room>
) => {
  if (retainsSpaceVisit(mx, visit) && (!rooms || !matchesSpace(visit, space, rooms)))
    spaceVisits.delete(mx);
};
