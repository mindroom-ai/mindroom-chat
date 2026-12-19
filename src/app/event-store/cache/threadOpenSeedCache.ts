import { MatrixEvent, Room } from 'matrix-js-sdk';
import { registerMemoryGauges } from '../../diagnostics/memorySampler';
import { isNativeIOSDiagnosticsAvailable } from '../../diagnostics/nativeDiagnosticsBridge';
import { collectKnownRedactedEventIds, createIsKnownRedacted } from '../../matrix/eventRevision';
import { getReleasableEdits } from '../../matrix/room';
import { isStandaloneSameSenderReplace } from './eventCacheEditUtils';

type Seed = { events: MatrixEvent[]; bodyUnits: number };
let threadOpenSeedSnapshots = new WeakMap<Room, Map<string, Seed>>();
export const clearRoomThreadOpenSeedSnapshots = (room: Room): void => {
  threadOpenSeedSnapshots.delete(room);
};

/** Count the cached event slots for these rooms, without creating or copying any seeds. */
export const registerThreadSeedMemoryGauge = (getRooms: () => readonly Room[]): (() => void) =>
  registerMemoryGauges('thread_seed', () => {
    let count = 0;
    let bodyUnits = 0;
    for (const room of getRooms())
      threadOpenSeedSnapshots.get(room)?.forEach((seed) => {
        count += seed.events.length;
        bodyUnits += seed.bodyUnits;
      });
    return {
      thread_seed_events: count,
      thread_seed_body_utf16: isNativeIOSDiagnosticsAvailable() ? bodyUnits : undefined,
    };
  });

const getRoomThreadOpenSeedStore = (room: Room): Map<string, Seed> => {
  let roomStore = threadOpenSeedSnapshots.get(room);
  if (!roomStore) {
    roomStore = new Map<string, Seed>();
    threadOpenSeedSnapshots.set(room, roomStore);
  }
  return roomStore;
};

export const getThreadOpenSeedSnapshot = (room: Room, threadId: string): MatrixEvent[] =>
  getRoomThreadOpenSeedStore(room).get(threadId)?.events.slice() ?? [];

/**
 * The events without the same-sender edits the app can no longer show or borrow from
 * (`getReleasableEdits`): a streamed reply leaves one edit per chunk, which the event cache folds
 * into its target (`isStandaloneSameSenderReplace`).
 */
const findSupersededEdits = (room: Room, events: MatrixEvent[]): Set<MatrixEvent> | undefined => {
  const eventsById = new Map<string, MatrixEvent>();
  events.forEach((event) => {
    const eventId = event.getId();
    if (eventId) eventsById.set(eventId, event);
  });
  const editsByTarget = new Map<MatrixEvent, MatrixEvent[]>();
  events.forEach((event) => {
    const target = eventsById.get(event.getRelation()?.event_id ?? '');
    if (!target || !isStandaloneSameSenderReplace(event, eventsById)) return;
    const edits = editsByTarget.get(target) ?? [];
    edits.push(event);
    editsByTarget.set(target, edits);
  });
  if (editsByTarget.size === 0) return undefined;

  const isKnownRedacted = createIsKnownRedacted(
    room,
    collectKnownRedactedEventIds(
      room,
      events.map((event) => event.event)
    )
  );
  return new Set(
    [...editsByTarget.values()].flatMap((edits) => getReleasableEdits(edits, isKnownRedacted))
  );
};

export const saveThreadOpenSeedSnapshot = (
  room: Room,
  threadId: string,
  events: MatrixEvent[]
): void => {
  if (events.length === 0) return;
  const dropped = findSupersededEdits(room, events);
  const countBody = isNativeIOSDiagnosticsAvailable();
  let bodyUnits = 0;
  const kept =
    !dropped && !countBody
      ? events.slice()
      : events.filter((event) => {
          if (dropped?.has(event)) return false;
          if (countBody) {
            const body: unknown = event.getContent().body;
            if (typeof body === 'string') bodyUnits += body.length;
          }
          return true;
        });
  getRoomThreadOpenSeedStore(room).set(threadId, { events: kept, bodyUnits });
};

export const clearThreadOpenSeedSnapshotsForTests = (): void => {
  threadOpenSeedSnapshots = new WeakMap<Room, Map<string, Seed>>();
};
