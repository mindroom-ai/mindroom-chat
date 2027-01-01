import { hasTrackedPendingThreadEvents } from '../../event-store/cache/pendingThreadEvents';
import { roomThreadListIsListed } from '../../event-store/threads/roomThreadList';
import { getRoomPinnedEventIds } from '../../event-store/threads/threadPinning';
import { arePlainValuesEqual } from '../../lib/arePlainValuesEqual';
import { isClientDeactivated } from '../../matrix/client/closeClient';
import { getRoomTimelineCoverageVersion } from '../../matrix/client/threadListGaps';
import { getMainTimelineReadTs } from '../../matrix/mainTimelineRead';
import { isReplayingActiveRuns, roomActiveRuns } from '../../matrix/protocol/activeRunsContract';
import { getAgentTrustVersion } from '../../matrix/protocol/agentTrustStore';
import { roomThreadBackgroundJobs } from '../../matrix/protocol/threadBackgroundJobs';
import { receiptEventsVersion } from '../../matrix/receiptReadTs';
import { getSeenThreadRootsVersion } from '../../matrix/seenThreadRoots';
import { getStandaloneSignalVersion } from '../cross-room/threadSignalsReader';
import { getPendingThreadTagsVersion } from '../tags/threadTagPending';
import { getRoomThreadTagSnapshotMap } from '../tags/threadTagSnapshots';
import {
  getRoomThreadSchedules,
  type ThreadScheduledStatus,
} from '../../event-store/threads/threadScheduledStatus';
import { KnownMembership, MatrixClient, Room, type MatrixEvent } from 'matrix-js-sdk';
import { isZeroReplyStandaloneThreadRootEvent } from '../../event-store/threads/compactThreadRootData';
import {
  buildCrossRoomThreadIndexEntry,
  createCrossRoomThreadEntrySnapshot,
  getCrossRoomThreadIndexKey,
  type CrossRoomThreadIndexEntry,
} from '../cross-room/crossRoomThreadIndex';

export type StandaloneRoomEntries = {
  room: Room;
  entries: CrossRoomThreadIndexEntry[];
  nextScheduleExpiryTs?: number | undefined;
};

/** Values and producer revisions, not the index's last change batch or a view's counters. */
export type StandaloneEvidence = {
  timeline: {
    live: number;
    length: number;
    first: string | undefined;
    last: string | undefined;
    signals: number;
    coverage: number;
    redactions: number;
    editTombstones: readonly string[];
  };
  thread: { listed: boolean; bundles: number; sdk: number; all: number | undefined };
  reads: { receipts: number; main: number; oldestThreaded: number; seen: number };
  metadata: { state: number; name: string; membersLoaded: boolean; encrypted: boolean };
  workflow: {
    tags: number;
    pendingTags: number;
    pins: readonly string[];
    runs: number;
    replaying: boolean;
    jobs: number;
    schedules: ReadonlyArray<[string, ThreadScheduledStatus]>;
  };
  authority: { room: number; userId: string; trust: number };
  clock: { now: number; nextExpiryTs: number | undefined };
};

// Identity stamps do not retain a replaced RoomState or timeline in accepted evidence.
const identities = new WeakMap<object, number>();
let nextIdentity = 0;
const identity = (value: object) => {
  const current = identities.get(value);
  if (current !== undefined) return current;
  identities.set(value, ++nextIdentity);
  return nextIdentity;
};

export const readStandaloneEvidence = (
  room: Room,
  userId: string,
  now: number
): StandaloneEvidence | undefined => {
  if (!(room instanceof Room)) return;
  const mx = room.client;
  if (
    !(mx instanceof MatrixClient) ||
    isClientDeactivated(mx) ||
    mx.threadSupportPending ||
    mx.getUserId() !== userId ||
    room.myUserId !== userId ||
    mx.getRoom(room.roomId) !== room ||
    room.getMyMembership() !== KnownMembership.Join ||
    !Number.isFinite(now)
  )
    return;
  const signals = getStandaloneSignalVersion(room);
  const coverage = getRoomTimelineCoverageVersion(room);
  if (
    signals === undefined ||
    coverage === undefined ||
    !Number.isSafeInteger(room.standaloneThreadVersion) ||
    room.hasUnstablePendingThreadActivity() ||
    hasTrackedPendingThreadEvents(room)
  )
    return;
  const live = room.getLiveTimeline();
  const events = live.getEvents();
  const runs = roomActiveRuns(room, now);
  const schedules = getRoomThreadSchedules(room, now);
  const expiry = Math.min(runs.nextExpiryTs ?? Infinity, schedules.nextExpiryTs ?? Infinity);
  return {
    timeline: {
      live: identity(live),
      length: events.length,
      first: events[0]?.getId(),
      last: events.at(-1)?.getId(),
      signals,
      coverage,
      redactions: room.redactionVersion,
      editTombstones: [...room.redactedBundledEdits],
    },
    thread: {
      listed: roomThreadListIsListed(room),
      bundles: room.threadBundleVersion,
      sdk: room.standaloneThreadVersion,
      all: room.threadsTimelineSets[0] && identity(room.threadsTimelineSets[0]),
    },
    reads: {
      receipts: receiptEventsVersion(room),
      main: getMainTimelineReadTs(room, userId),
      oldestThreaded: room.getOldestThreadedReceiptTs(),
      seen: getSeenThreadRootsVersion(userId, room.roomId),
    },
    metadata: {
      state: identity(room.currentState),
      name: room.name,
      membersLoaded: room.membersLoaded(),
      encrypted: room.hasEncryptionStateEvent(),
    },
    workflow: {
      tags: identity(getRoomThreadTagSnapshotMap(room)),
      pendingTags: getPendingThreadTagsVersion(room),
      pins: getRoomPinnedEventIds(room),
      runs: identity(runs.threads),
      replaying: isReplayingActiveRuns(mx),
      jobs: identity(roomThreadBackgroundJobs(room)),
      schedules: [...schedules.statusMap],
    },
    authority: { room: identity(room), userId, trust: getAgentTrustVersion(room.roomId) },
    clock: { now, nextExpiryTs: expiry === Infinity ? undefined : expiry },
  };
};

export const canReuseStandalone = (
  before: StandaloneEvidence,
  after: StandaloneEvidence
): boolean => {
  const { clock, ...facts } = before;
  const { clock: current, ...latest } = after;
  return (
    current.now >= clock.now &&
    current.now < (clock.nextExpiryTs ?? Infinity) &&
    current.nextExpiryTs === clock.nextExpiryTs &&
    arePlainValuesEqual(facts, latest)
  );
};

export const scanStandaloneThreadEntries = (
  room: Room,
  userId: string,
  onRoot?: (root: MatrixEvent) => void
): StandaloneRoomEntries => {
  const entries = new Map<string, CrossRoomThreadIndexEntry>();
  let schedules: ReturnType<typeof getRoomThreadSchedules> | undefined;
  let snapshot: ReturnType<typeof createCrossRoomThreadEntrySnapshot> | undefined;
  (room.getLiveTimeline?.()?.getEvents?.() ?? []).forEach((event) => {
    const eventId = event.getId?.();
    if (!eventId || !isZeroReplyStandaloneThreadRootEvent(event, undefined, room)) return;
    const key = getCrossRoomThreadIndexKey(room.roomId, eventId);
    if (entries.has(key)) return;
    schedules ??= getRoomThreadSchedules(room);
    snapshot ??= createCrossRoomThreadEntrySnapshot(room, schedules.statusMap);
    const entry = buildCrossRoomThreadIndexEntry({
      room,
      threadRootId: eventId,
      threadRootEvent: event,
      currentUserId: userId,
      ...snapshot(eventId),
    });
    if (!entry) return;
    entries.set(key, entry);
    onRoot?.(event);
  });
  const roots = [...entries.values()];
  return {
    room,
    entries: roots,
    nextScheduleExpiryTs: roots.some((entry) => entry.threadRecord.status.scheduledTaskCount)
      ? schedules?.nextExpiryTs
      : undefined,
  };
};

export const mergeMultiRoomThreadEntries = (
  indexed: ReadonlyMap<string, CrossRoomThreadIndexEntry>,
  standalone: ReadonlyMap<string, StandaloneRoomEntries>,
  roomById: Pick<ReadonlyMap<string, Room>, 'has'>,
  ignoredUsers?: ReadonlySet<string>
): CrossRoomThreadIndexEntry[] => {
  const visible = (entry: CrossRoomThreadIndexEntry) =>
    !entry.rootSenderId || !ignoredUsers?.has(entry.rootSenderId);
  const entries: CrossRoomThreadIndexEntry[] = [];
  indexed.forEach((entry) => {
    if (roomById.has(entry.roomId) && visible(entry)) entries.push(entry);
  });
  standalone.forEach(({ entries: roomEntries }, roomId) => {
    if (!roomById.has(roomId)) return;
    roomEntries.forEach((entry) => {
      if (!indexed.has(entry.key) && visible(entry)) entries.push(entry);
    });
  });
  return entries;
};
