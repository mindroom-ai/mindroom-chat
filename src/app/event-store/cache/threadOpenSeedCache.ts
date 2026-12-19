import { MatrixEvent, Room } from 'matrix-js-sdk';
import { isDeepTraceRecording } from '../../diagnostics/deepTrace';
import { registerMemoryGauges } from '../../diagnostics/memorySampler';
import {
  getNativeResourceCapture,
  isNativeIOSDiagnosticsAvailable,
} from '../../diagnostics/nativeDiagnosticsBridge';
import { collectKnownRedactedEventIds, createIsKnownRedacted } from '../../matrix/eventRevision';
import { getReleasableEdits } from '../../matrix/room';
import { isStandaloneSameSenderReplace } from './eventCacheEditUtils';

type Seed = { events: MatrixEvent[]; measurement?: { capture: symbol; bodyUnits: number } };
let threadOpenSeedSnapshots = new WeakMap<Room, Map<string, Seed>>();
export const clearRoomThreadOpenSeedSnapshots = (room: Room): void => {
  threadOpenSeedSnapshots.delete(room);
};

/** Count the cached event slots for these rooms, without creating or copying any seeds. */
export const registerThreadSeedMemoryGauge = (getRooms: () => readonly Room[]): (() => void) =>
  registerMemoryGauges('thread_seed', () => {
    let count = 0;
    let bodyUnits: number | undefined;
    const capture = getNativeResourceCapture();
    for (const room of getRooms())
      threadOpenSeedSnapshots.get(room)?.forEach((seed) => {
        count += seed.events.length;
        if (seed.measurement?.capture === capture) {
          bodyUnits = (bodyUnits ?? 0) + seed.measurement.bodyUnits;
        }
      });
    return {
      thread_seed_events: count,
      thread_seed_body_utf16: isNativeIOSDiagnosticsAvailable()
        ? count === 0
          ? 0
          : bodyUnits
        : undefined,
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

const bodySize = (event: MatrixEvent): number => {
  const body: unknown = event.getContent().body;
  return typeof body === 'string' ? body.length : 0;
};

/**
 * Keep the events without the same-sender edits the app can no longer show or borrow from
 * (`getReleasableEdits`): a streamed reply leaves one edit per chunk, which the event cache folds
 * into its target (`isStandaloneSameSenderReplace`).
 */
const buildSeed = (room: Room, events: MatrixEvent[], capture: symbol | undefined): Seed => {
  const measurement = capture === undefined ? undefined : { capture, bodyUnits: 0 };
  const eventsById = new Map<string, MatrixEvent>();
  events.forEach((event) => {
    const eventId = event.getId();
    if (eventId) eventsById.set(eventId, event);
    // Reuse the edit index walk; the usual untraced write never reads bodies here.
    if (measurement) measurement.bodyUnits += bodySize(event);
  });
  const editsByTarget = new Map<MatrixEvent, MatrixEvent[]>();
  events.forEach((event) => {
    const target = eventsById.get(event.getRelation()?.event_id ?? '');
    if (!target || !isStandaloneSameSenderReplace(event, eventsById)) return;
    const edits = editsByTarget.get(target) ?? [];
    edits.push(event);
    editsByTarget.set(target, edits);
  });
  if (editsByTarget.size === 0) return { events: events.slice(), measurement };

  const isKnownRedacted = createIsKnownRedacted(
    room,
    collectKnownRedactedEventIds(
      room,
      events.map((event) => event.event)
    )
  );
  const dropped = new Set(
    [...editsByTarget.values()].flatMap((edits) => getReleasableEdits(edits, isKnownRedacted))
  );
  const kept = events.filter((event) => {
    if (!dropped.has(event)) return true;
    if (measurement) measurement.bodyUnits -= bodySize(event);
    return false;
  });
  return { events: kept, measurement };
};

export const saveThreadOpenSeedSnapshot = (
  room: Room,
  threadId: string,
  events: MatrixEvent[]
): void => {
  if (events.length === 0) return;
  const capture =
    isDeepTraceRecording() && isNativeIOSDiagnosticsAvailable()
      ? getNativeResourceCapture()
      : undefined;
  getRoomThreadOpenSeedStore(room).set(threadId, buildSeed(room, events, capture));
};

export const clearThreadOpenSeedSnapshotsForTests = (): void => {
  threadOpenSeedSnapshots = new WeakMap<Room, Map<string, Seed>>();
};
