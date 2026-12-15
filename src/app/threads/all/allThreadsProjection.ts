import { Direction } from 'matrix-js-sdk';
import type { AllThreadsFact } from '../../event-store/cache/eventRepository';
import { hasLoadedFirstThreadPage } from '../../event-store/sdk/threadBootstrapSdk';
import {
  getThreadListRoot,
  hasCompleteServerThreadList,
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

const roomInputs = (
  snapshot: RoomSnapshot,
  userId: string,
  runs: ReturnType<typeof roomActiveRuns>
) => {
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
    tags: getRoomThreadTagSnapshotMap(room),
    activeRuns: runs.threads,
    jobs: roomThreadBackgroundJobs(room),
    fullyListed: hasCompleteServerThreadList(room),
    receipts: receiptEventsVersion(room),
    oldestThreadReceipt: room.getOldestThreadedReceiptTs(),
  };
};

const threadInputs = (room: RoomSnapshot['room'], userId: string, id: string) => {
  const thread = room.getThread(id);
  const timeline = thread?.getUnfilteredTimelineSet().getLiveTimeline();
  const knownRoot = room.findEventById(id);
  return {
    root: thread?.rootEvent,
    knownRoot,
    rootRedacted: knownRoot?.isRedacted(),
    listedRoot: getThreadListRoot(room, id),
    summary: thread?.serverThreadSummary,
    timeline,
    backwardToken: timeline?.getPaginationToken(Direction.Backward),
    initialEventsFetched: thread ? hasLoadedFirstThreadPage(thread) : undefined,
    replyCount: thread?.length,
    loadedEvents: thread?.events.length,
    seen: isSeenThreadRoot(userId, room.roomId, id),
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

const rowInputs = (change: number, live?: CrossRoomThreadIndexEntry, row?: AllThreadsRow) => ({
  change,
  live,
  replies: row?.replies,
  local: row?.local,
});

type Projection = {
  row: ReturnType<typeof rowInputs>;
  inputs: ReturnType<typeof threadInputs>;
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
    before.waiting?.length === after.waiting?.length &&
    before.waiting?.every((event, i) => event === after.waiting?.[i]) !== false &&
    arePlainValuesEqual(before, after));

type RoomProjections = {
  inputs: ReturnType<typeof roomInputs>;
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
      const memoInputs = roomInputs(snapshot, userId, runs);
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
        bucket = { inputs: memoInputs, pins, redactions, rows: new WeakMap() };
        rooms.set(snapshot, bucket);
      }
      const rows = bucket.rows;
      const change = getThreadSignalChangeReader(room.client);
      let reader: ReturnType<typeof createCheckpointRoomReader> | undefined;
      return {
        deadline: Math.min(nextExpiryTs ?? Infinity, runs.nextExpiryTs ?? Infinity),
        read(
          id: string,
          fact?: AllThreadsFact,
          live?: CrossRoomThreadIndexEntry,
          row?: AllThreadsRow
        ) {
          const observed = rowInputs(change(roomId, id), live, row);
          let inputs: ReturnType<typeof threadInputs> | undefined;
          const schedule = getThreadScheduledStatus(statusMap, id);
          const detached = observed.local && detachedRevisions(room, observed.local);
          const reusable = !hasPendingThreadTags(roomId, id);
          const cached = fact && reusable && rows.get(fact);
          const sameDetached =
            cached &&
            (cached.detached === detached ||
              (cached.detached?.length === detached?.length &&
                detached?.every((value, i) => Object.is(value, cached.detached?.[i]))));
          if (
            cached &&
            sameInputs(cached.row, observed) &&
            (!validate || sameInputs(cached.inputs, (inputs = threadInputs(room, userId, id)))) &&
            sameDetached &&
            arePlainValuesEqual(cached.schedule, schedule) &&
            now < (cached.result.waitsUntil ?? Infinity)
          )
            return cached.result;
          inputs ??= threadInputs(room, userId, id);
          reader ??= createCheckpointRoomReader(
            room,
            userId,
            createCrossRoomThreadEntrySnapshot(room, statusMap, memoInputs),
            snapshot.removed
          );
          const result = reader(fact, live, row?.local, row?.replies);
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
            sameInputs(cached.row, { ...observed, live: cached.row.live }) &&
            sameInputs(cached.inputs, inputs) &&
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
            if (result.next) observed.replies = result.next.replies;
            rows.set(key, { row: observed, inputs, schedule, detached, result });
          }
          return result;
        },
      };
    },
  };
};
