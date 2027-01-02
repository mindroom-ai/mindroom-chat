import { Direction, type MatrixEvent } from 'matrix-js-sdk';
import type { AllThreadsFact } from '../../event-store/cache/eventRepository';
import { hasLoadedFirstThreadPage } from '../../event-store/sdk/threadBootstrapSdk';
import {
  getThreadListRoot,
  hasReadWholeThreadList,
  hasCompleteServerThreadList,
  isListedThread,
} from '../../event-store/threads/roomThreadList';
import { getRoomPinnedEventIds } from '../../event-store/threads/threadPinning';
import {
  getRoomThreadSchedules,
  getThreadScheduledStatus,
} from '../../event-store/threads/threadScheduledStatus';
import { arePlainValuesEqual } from '../../lib/arePlainValuesEqual';
import { getSyncedEdit } from '../../matrix/client/syncedEdits';
import { roomActiveRuns } from '../../matrix/protocol/activeRunsContract';
import { getAgentTrustVersion } from '../../matrix/protocol/agentTrustStore';
import { roomThreadBackgroundJobs } from '../../matrix/protocol/threadBackgroundJobs';
import { receiptEventsVersion } from '../../matrix/receiptReadTs';
import { isSeenThreadRoot } from '../../matrix/seenThreadRoots';
import {
  areCrossRoomThreadIndexEntriesEquivalent,
  createCrossRoomThreadEntrySnapshot,
  type CrossRoomThreadIndexEntry,
} from '../cross-room/crossRoomThreadIndex';
import { getThreadSignalChangeReader } from '../cross-room/threadSignalsReader';
import type { LocalThreadSignalEvents } from '../cross-room/threadSignals';
import { hasPendingThreadTags } from '../tags/threadTagPending';
import { getRoomThreadTagSnapshotMap } from '../tags/threadTagSnapshots';
import { createCheckpointRoomReader } from './allThreadsCheckpointModel';
import type { RoomSnapshot } from './allThreadsCheckpointWindow';
import type { AllThreadsLocalEvents, AllThreadsRow } from './allThreadsRoomSnapshot';

const sameInputs = <T extends object>(before: T, after: T) => {
  for (const key in after) if (!Object.is(before[key], after[key])) return false;
  return true;
};

const sameItems = (a?: readonly unknown[], b?: readonly unknown[]) =>
  a === b || (a?.length === b?.length && !!a?.every((v, i) => Object.is(v, b?.[i])));

const roomInputs = (snapshot: RoomSnapshot, userId: string) => {
  const { room } = snapshot;
  return {
    userId,
    removalVersion: snapshot.removalVersion(),
    redactionVersion: room.redactionVersion,
    state: room.currentState,
    name: room.name,
    membersLoaded: room.membersLoaded(),
    encrypted: room.hasEncryptionStateEvent(),
    agentTrust: getAgentTrustVersion(room.roomId),
    fullyListed: hasReadWholeThreadList(room),
    receipts: receiptEventsVersion(room),
    oldestThreadReceipt: room.getOldestThreadedReceiptTs(),
  };
};

// The probe is reused during the pass. Only cache misses keep a copy.
const createThreadInputsReader = (room: RoomSnapshot['room'], userId: string) => {
  const probe: unknown[] = [];
  const partlyListed = !hasCompleteServerThreadList(room);
  // This pass is synchronous; an earlier event cannot acquire an already indexed ID mid-pass.
  let timelines: WeakMap<MatrixEvent[], Map<string, number>> | undefined;
  const indexedListedRoot = (id: string) => {
    const events = room.threadsTimelineSets?.[0]?.getTimelineForEvent(id)?.getEvents();
    if (!events) return;
    let index = timelines?.get(events);
    if (!index) {
      index = new Map();
      for (let i = 0; i < events.length; i++) {
        const key = events[i]?.getId();
        if (key !== undefined && !index.has(key)) index.set(key, i);
      }
      (timelines ??= new WeakMap()).set(events, index);
    }
    const event = events[index.get(id) ?? -1];
    return event?.getId() === id ? event : getThreadListRoot(room, id);
  };
  return (id: string, validate = false) => {
    const thread = room.getThread(id);
    const timeline = thread?.getUnfilteredTimelineSet().getLiveTimeline();
    const knownRoot = room.findEventById(id);
    probe[0] = thread?.rootEvent;
    probe[1] = knownRoot;
    probe[2] = knownRoot?.isRedacted();
    probe[3] = validate ? indexedListedRoot(id) : getThreadListRoot(room, id);
    probe[4] = thread?.serverThreadSummary;
    probe[5] = timeline;
    probe[6] = timeline?.getPaginationToken(Direction.Backward);
    probe[7] = thread ? hasLoadedFirstThreadPage(thread) : undefined;
    probe[8] = thread?.length;
    probe[9] = thread?.events.length;
    probe[10] = isSeenThreadRoot(userId, room.roomId, id);
    if (partlyListed) probe[11] = isListedThread(room, id);
    return probe;
  };
};

// Only private copies need this stamp. They are replaced by hydration, but an attached
// edit may finish decrypting in place and the kept synced edit can change while away.
const detachedRevisions = (room: RoomSnapshot['room'], local: AllThreadsLocalEvents) =>
  [local.root, local.reply, local.caption, local.title, ...(local.waiting ?? [])].flatMap(
    (event) => {
      if (!event) return [];
      const edit = event.replacingEvent();
      const id = event.getId();
      const synced = id && getSyncedEdit(id, room.client);
      return [
        event.getClearContent(),
        edit,
        edit?.getClearContent(),
        synced,
        synced ? synced.getClearContent() : undefined,
      ];
    }
  );

const roomMetadata = (room: RoomSnapshot['room'], runs: ReturnType<typeof roomActiveRuns>) => ({
  tags: getRoomThreadTagSnapshotMap(room),
  activeRuns: runs.threads,
  jobs: roomThreadBackgroundJobs(room),
});
type RoomMetadata = ReturnType<typeof roomMetadata>;

// Room metadata is usually identical. On a new snapshot, compare only the named thread.
const sameThreadMetadata = (a: RoomMetadata, b: RoomMetadata, id: string) =>
  a === b ||
  (a.activeRuns.has(id) === b.activeRuns.has(id) &&
    arePlainValuesEqual(a.tags.get(id), b.tags.get(id)) &&
    arePlainValuesEqual(a.jobs.get(id), b.jobs.get(id)));

type Projection = {
  row: Pick<AllThreadsRow, 'local' | 'replies'> & {
    change: number;
    live?: CrossRoomThreadIndexEntry;
  };
  inputs: readonly unknown[];
  metadata: RoomMetadata;
  schedule: ReturnType<typeof getThreadScheduledStatus>;
  detached: readonly unknown[] | undefined;
  result: ReturnType<ReturnType<typeof createCheckpointRoomReader>>;
};

// Compare selected MatrixEvents by identity, and only their plain evidence by value.
const sameLocalSignals = (before?: LocalThreadSignalEvents, after?: LocalThreadSignalEvents) =>
  before === after ||
  (!!before &&
    !!after &&
    before.root?.event === after.root?.event &&
    before.reply === after.reply &&
    before.threadBundle?.sdkReply === after.threadBundle?.sdkReply &&
    sameItems(before.waiting, after.waiting) &&
    arePlainValuesEqual(before, after));

type RoomProjections = {
  inputs: ReturnType<typeof roomInputs>;
  metadata: RoomMetadata;
  pins: readonly string[];
  redactions: readonly string[];
  rows: WeakMap<AllThreadsFact, Projection>;
};

/** One memo for the visit, fenced by its room snapshots, not render notifications. */
export const createCheckpointProjections = () => {
  const rooms = new WeakMap<RoomSnapshot, RoomProjections>();
  return {
    invalidateRoom: (snapshot: RoomSnapshot) => rooms.delete(snapshot),
    invalidateFact: (snapshot: RoomSnapshot, fact: AllThreadsFact) =>
      rooms.get(snapshot)?.rows.delete(fact),
    forRoom(snapshot: RoomSnapshot, userId: string, now: number, validate = true) {
      const { room } = snapshot;
      const { roomId } = room;
      const { statusMap, nextExpiryTs } = getRoomThreadSchedules(room);
      const runs = roomActiveRuns(room);
      const memoInputs = roomInputs(snapshot, userId);
      const metadata = roomMetadata(room, runs);
      const pins = getRoomPinnedEventIds(room);
      // A tombstone can name content only present in an SDK bundle, not in either fact.
      const redactions = [...room.redactedBundledEdits];
      let bucket = rooms.get(snapshot);
      if (
        !bucket ||
        !sameInputs(bucket.inputs, memoInputs) ||
        !arePlainValuesEqual(bucket.pins, pins) ||
        !arePlainValuesEqual(bucket.redactions, redactions)
      ) {
        bucket = { inputs: memoInputs, metadata, pins, redactions, rows: new WeakMap() };
        rooms.set(snapshot, bucket);
      }
      if (!sameInputs(bucket.metadata, metadata)) bucket.metadata = metadata;
      const { rows, metadata: currentMetadata } = bucket;
      const change = getThreadSignalChangeReader(room.client);
      const readInputs = createThreadInputsReader(room, userId);
      let reader: ReturnType<typeof createCheckpointRoomReader> | undefined;
      return {
        deadline: Math.min(nextExpiryTs ?? Infinity, runs.nextExpiryTs ?? Infinity),
        read(
          id: string,
          fact?: AllThreadsFact,
          live?: CrossRoomThreadIndexEntry,
          row?: AllThreadsRow
        ) {
          const revision = change(roomId, id);
          const local = row?.local;
          const replies = row?.replies;
          const schedule = getThreadScheduledStatus(statusMap, id);
          const detached = local && detachedRevisions(room, local);
          const reusable = !hasPendingThreadTags(room, id);
          const cached = fact && reusable ? rows.get(fact) : undefined;
          const sameRow =
            cached?.row.change === revision &&
            cached.row.local === local &&
            cached.row.replies === replies;
          const sameDetached = cached && sameItems(cached.detached, detached);
          let inputs: readonly unknown[] | undefined;
          if (
            cached &&
            sameRow &&
            cached.row.live === live &&
            (!validate || sameItems(cached.inputs, (inputs = readInputs(id, true)))) &&
            sameDetached &&
            sameThreadMetadata(cached.metadata, currentMetadata, id) &&
            arePlainValuesEqual(cached.schedule, schedule) &&
            now < (cached.result.waitsUntil ?? Infinity)
          ) {
            cached.metadata = currentMetadata;
            return cached.result;
          }
          inputs ??= readInputs(id);
          reader ??= createCheckpointRoomReader(
            room,
            userId,
            createCrossRoomThreadEntrySnapshot(room, statusMap, currentMetadata),
            snapshot.removed
          );
          const result = reader(fact, live, local, replies);
          const before = cached && cached.result.entry;
          const { entry } = result;
          // The checkpoint can already have projected the SDK receipt before the index
          // flips its read bit. Keep the published row if the echo adds no new evidence.
          if (
            cached &&
            cached.row.live?.isUnread &&
            live?.isUnread === false &&
            before &&
            before.generation < 0 &&
            entry &&
            entry.generation < 0 &&
            sameRow &&
            sameItems(cached.inputs, inputs) &&
            sameDetached &&
            cached.result.waitsUntil === result.waitsUntil &&
            before.threadBundle?.sdkReply === entry.threadBundle?.sdkReply &&
            areCrossRoomThreadIndexEntriesEquivalent(before, entry) &&
            sameLocalSignals(cached.result.local, result.local)
          ) {
            result.entry = before;
            result.local = cached.result.local;
          }
          const key = result.next?.fact ?? fact;
          if (key && reusable) {
            rows.set(key, {
              row: {
                change: revision,
                live,
                local,
                replies: result.next ? result.next.replies : replies,
              },
              inputs: inputs.slice(),
              metadata: currentMetadata,
              schedule,
              detached,
              result,
            });
          }
          return result;
        },
      };
    },
  };
};
