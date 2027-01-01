import {
  captureCacheStoreWriteLease,
  isCacheStoreWriteLeaseCurrent,
  getAllThreadsRoomRevision,
  isAllThreadsEventRemoved,
  subscribeAllThreadsInvalidation,
} from '../../event-store/cache/eventRepository';
import { hasTrackedPendingThreadEvents } from '../../event-store/cache/pendingThreadEvents';
import { roomThreadListIsListed } from '../../event-store/threads/roomThreadList';
import { getRoomPinnedEventIds } from '../../event-store/threads/threadPinning';
import { arePlainValuesEqual } from '../../lib/arePlainValuesEqual';
import {
  bindRoomAccessRevocation,
  isClientDeactivated,
  onClientDeactivate,
} from '../../matrix/client/closeClient';
import { getRoomTimelineCoverageVersion } from '../../matrix/client/threadListGaps';
import {
  isReplayingActiveRuns,
  peekRoomActiveRuns,
  roomActiveRuns,
} from '../../matrix/protocol/activeRunsContract';
import { getAgentTrustVersion } from '../../matrix/protocol/agentTrustStore';
import { roomThreadBackgroundJobs } from '../../matrix/protocol/threadBackgroundJobs';
import { receiptEventsVersion } from '../../matrix/receiptReadTs';
import { getSeenThreadRoots } from '../../matrix/seenThreadRoots';
import { isJoined } from '../../matrix/state/roomList';
import { createSessionId } from '../../matrix/session/sessions';
import { isRoomArchivedOnClient } from '../../matrix/state/archivedRooms';
import { isRoomReplacedOnClient } from '../../matrix/state/replacedRooms';
import { isSilentRunAuditCandidate } from '../../matrix/protocol/silentScheduleRun';
import {
  getStandaloneSignalVersion,
  getThreadSignalChangeReader,
} from '../cross-room/threadSignalsReader';
import { getPendingThreadTagsVersion } from '../tags/threadTagPending';
import {
  getRoomThreadTagSnapshotMap,
  peekRoomThreadTagSnapshotMap,
} from '../tags/threadTagSnapshots';
import {
  getRoomThreadSchedules,
  type ThreadScheduledStatus,
} from '../../event-store/threads/threadScheduledStatus';
import { MatrixClient, Room, type MatrixEvent } from 'matrix-js-sdk';
import { isZeroReplyStandaloneThreadRootEvent } from '../../event-store/threads/compactThreadRootData';
import {
  areCrossRoomThreadIndexEntriesEquivalent,
  buildCrossRoomThreadIndexEntry,
  createCrossRoomThreadEntrySnapshot,
  getCrossRoomThreadIndexKey,
  type CrossRoomThreadIndexEntry,
} from '../cross-room/crossRoomThreadIndex';

export type StandaloneRoomEntries = Readonly<{
  room: Room;
  entries: readonly Readonly<CrossRoomThreadIndexEntry>[];
  nextExpiryTs?: number | undefined;
}>;

/** Values and producer revisions, not the index's last change batch or a view's counters. */
export type StandaloneEvidence = {
  timeline: {
    live: number;
    length: number;
    first: string | undefined;
    last: string | undefined;
    signals: number;
    coverage: number | undefined;
    redactions: number;
    editTombstones: readonly string[];
  };
  thread: {
    listed: boolean;
    bundles: number;
    sdk: number;
    all: number | undefined;
    pendingSupport: boolean;
    unstable: boolean;
  };
  reads: { receipts: number; seen: number | null };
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
  authority: { room: number; userId: string; trust: number; interrupted: boolean };
  clock: { now: number; nextExpiryTs: number | undefined };
};

// Identity stamps do not retain a replaced RoomState or timeline in accepted evidence.
const identities = new WeakMap<object, number>();
let nextIdentity = 0;
const identity = (value: object, peek: boolean) => {
  const current = identities.get(value);
  if (current !== undefined) return current;
  if (peek) return 0; // No accepted evidence has an unassigned identity.
  identities.set(value, ++nextIdentity);
  return nextIdentity;
};

const isCurrentRoom = (room: Room, userId: string, now: number) =>
  room instanceof Room &&
  room.client instanceof MatrixClient &&
  !isClientDeactivated(room.client) &&
  room.client.getUserId() === userId &&
  room.myUserId === userId &&
  room.client.getRoom(room.roomId) === room &&
  isJoined(room) &&
  !isRoomArchivedOnClient(room) &&
  !isRoomReplacedOnClient(room, room.client) &&
  Number.isFinite(now);

const hasReusableEvidence = ({ authority, timeline, thread }: StandaloneEvidence) =>
  !authority.interrupted &&
  timeline.coverage !== undefined &&
  !thread.pendingSupport &&
  !thread.unstable &&
  Number.isSafeInteger(thread.sdk);

// Even if a room cannot be certified, track known changes across its one-shot scan.
const captureEvidence = (room: Room, userId: string, now: number, peek = false) => {
  const mx = room.client;
  const signals = getStandaloneSignalVersion(room);
  if (!signals) return undefined;
  const coverage = getRoomTimelineCoverageVersion(room);
  const pendingSupport = !!mx.threadSupportPending;
  const unstable = room.hasUnstablePendingThreadActivity() || hasTrackedPendingThreadEvents(room);
  const sdk = room.standaloneThreadVersion;
  const live = room.getLiveTimeline();
  const events = live.getEvents();
  const runs = peek ? peekRoomActiveRuns(room, now) : roomActiveRuns(room, now);
  const tags = peek ? peekRoomThreadTagSnapshotMap(room) : getRoomThreadTagSnapshotMap(room);
  const jobs = roomThreadBackgroundJobs(room, peek);
  const seen = getSeenThreadRoots(userId, room.roomId, peek);
  if (!runs || !tags || !jobs || seen === undefined) return undefined;
  const schedules = getRoomThreadSchedules(room, now, !peek);
  const expiry = Math.min(runs.nextExpiryTs ?? Infinity, schedules.nextExpiryTs ?? Infinity);
  const evidence: StandaloneEvidence = {
    timeline: {
      live: identity(live, peek),
      length: events.length,
      first: events[0]?.getId(),
      last: events.at(-1)?.getId(),
      signals: signals.version,
      coverage,
      redactions: room.redactionVersion,
      editTombstones: [...room.redactedBundledEdits],
    },
    thread: {
      listed: roomThreadListIsListed(room),
      bundles: room.threadBundleVersion,
      sdk,
      all: room.threadsTimelineSets[0] && identity(room.threadsTimelineSets[0], peek),
      pendingSupport,
      unstable,
    },
    reads: {
      // Receipt arrivals are in signals; hydration, stored proof and failed echoes can be silent.
      receipts: receiptEventsVersion(room),
      seen: seen ? identity(seen, peek) : null,
    },
    metadata: {
      state: identity(room.currentState, peek),
      name: room.name,
      membersLoaded: room.membersLoaded(),
      encrypted: room.hasEncryptionStateEvent(),
    },
    workflow: {
      tags: identity(tags, peek),
      pendingTags: getPendingThreadTagsVersion(room),
      pins: getRoomPinnedEventIds(room),
      runs: identity(runs.threads, peek),
      replaying: isReplayingActiveRuns(mx),
      jobs: identity(jobs, peek),
      schedules: [...schedules.statusMap],
    },
    authority: {
      room: identity(room, peek),
      userId,
      trust: getAgentTrustVersion(room.roomId),
      interrupted: signals.interrupted,
    },
    clock: { now, nextExpiryTs: expiry === Infinity ? undefined : expiry },
  };
  return peek && !hasReusableEvidence(evidence) ? undefined : evidence;
};

export const readStandaloneEvidence = (room: Room, userId: string, now: number) => {
  if (!isCurrentRoom(room, userId, now)) return undefined;
  const capture = captureEvidence(room, userId, now);
  return capture && hasReusableEvidence(capture) ? capture : undefined;
};

export const canReuseStandalone = (
  before: StandaloneEvidence,
  after: StandaloneEvidence
): boolean => {
  const { clock, ...facts } = before;
  const { clock: current, ...latest } = after;
  // No standalone can read a held thread's bundle when there are no live events to visit.
  // Keep both timeline proofs and every other stamp, including the thread-list identity.
  if (facts.timeline.length === 0 && latest.timeline.length === 0) {
    facts.thread = { ...facts.thread, bundles: latest.thread.bundles, sdk: latest.thread.sdk };
  }
  return (
    current.now >= clock.now &&
    current.now < (clock.nextExpiryTs ?? Infinity) &&
    current.nextExpiryTs === clock.nextExpiryTs &&
    arePlainValuesEqual(facts, latest)
  );
};

/** Reference scan for the forced-scan oracle. */
export const scanStandaloneThreadEntries = (
  room: Room,
  userId: string,
  onRoot?: (root: MatrixEvent) => void,
  now?: number,
  isEventRemoved?: (id: string) => boolean
): StandaloneRoomEntries => {
  const entries = new Map<string, CrossRoomThreadIndexEntry>();
  const revisionPage = isEventRemoved && { isRemoved: isEventRemoved };
  let snapshot: ReturnType<typeof createCrossRoomThreadEntrySnapshot> | undefined;
  (room.getLiveTimeline?.()?.getEvents?.() ?? []).forEach((event) => {
    const eventId = event.getId?.();
    if (
      !eventId ||
      event.messageVisibility?.().visible === false ||
      !isZeroReplyStandaloneThreadRootEvent(event, now, room) ||
      isEventRemoved?.(eventId)
    )
      return;
    const key = getCrossRoomThreadIndexKey(room.roomId, eventId);
    if (entries.has(key)) return;
    snapshot ??= createCrossRoomThreadEntrySnapshot(
      room,
      getRoomThreadSchedules(room, now).statusMap,
      {
        activeRuns: roomActiveRuns(room, now).threads,
        tags: getRoomThreadTagSnapshotMap(room),
        jobs: roomThreadBackgroundJobs(room),
      }
    );
    const entry = buildCrossRoomThreadIndexEntry({
      room,
      threadRootId: eventId,
      threadRootEvent: event,
      currentUserId: userId,
      revisionPage,
      ...snapshot(eventId),
    });
    if (!entry) return;
    entries.set(key, entry);
    onRoot?.(event);
  });
  return { room, entries: [...entries.values()] };
};

type Accepted = {
  result: StandaloneRoomEntries;
  evidence: StandaloneEvidence;
  checkedAt: number;
  storageRevision: number;
  lease: ReturnType<typeof captureCacheStoreWriteLease>;
};
type RoomDemand = { accepted?: Accepted };
type ClientDemand = {
  userId: string;
  sessionId: string;
  rooms: WeakMap<Room, RoomDemand>;
  hasAccepted: boolean;
  dispose: () => void;
};
const demands = new WeakMap<MatrixClient, ClientDemand>();
const hotData = import.meta.hot?.data as { disposeDemands?: () => void } | undefined;
const hotDisposers = hotData ? new Set<() => void>() : undefined;
const disposeHotDemands = () => {
  if (hotData?.disposeDemands === disposeHotDemands) delete hotData.disposeDemands;
  hotDisposers?.forEach((dispose) => dispose());
};
// Vite can reevaluate this dependency while only disposing the accepting React boundary.
if (hotData) {
  const previous = hotData.disposeDemands;
  hotData.disposeDemands = disposeHotDemands;
  previous?.();
}
import.meta.hot?.dispose(disposeHotDemands);

/** Revocation releases the previous rows and any scan running under the revoked room token. */
export const invalidateStandaloneRoom = (room: Room): void => {
  demands.get(room.client)?.rooms.delete(room);
};

const startDemand = (mx: MatrixClient, userId: string): ClientDemand => {
  const existing = demands.get(mx);
  if (existing?.userId === userId) return existing;
  existing?.dispose();
  const sessionId = createSessionId(mx.getHomeserverUrl(), userId);
  const revoke = (room?: Room) => {
    if (room) invalidateStandaloneRoom(room);
    else generation.rooms = new WeakMap();
  };
  getThreadSignalChangeReader(mx);
  const stopRoomAccess = bindRoomAccessRevocation(mx, revoke);
  const stopStorage = subscribeAllThreadsInvalidation(sessionId, (id) => {
    if (id === undefined) revoke();
    else {
      const room = mx.getRoom(id);
      if (room) revoke(room);
    }
  });
  let stopDeactivate = () => {};
  const dispose = () => {
    hotDisposers?.delete(dispose);
    revoke();
    if (demands.get(mx) === generation) demands.delete(mx);
    stopRoomAccess();
    stopStorage();
    stopDeactivate();
  };
  const generation: ClientDemand = {
    userId,
    sessionId,
    rooms: new WeakMap(),
    hasAccepted: false,
    dispose,
  };
  demands.set(mx, generation);
  hotDisposers?.add(dispose);
  stopDeactivate = onClientDeactivate(mx, dispose);
  return generation;
};

/** A non-content marker, not evidence for a compatible checkpoint visit or storage placement. */
export const hasAcceptedStandaloneDemand = (mx: MatrixClient, userId: string): boolean => {
  const generation = demands.get(mx);
  return generation?.userId === userId && mx.getUserId() === userId && generation.hasAccepted;
};

const readReusable = (
  room: Room,
  generation: ClientDemand,
  now: number,
  accepted: Accepted
): boolean => {
  if (
    now < accepted.checkedAt ||
    now >= (accepted.result.nextExpiryTs ?? Infinity) ||
    !isCacheStoreWriteLeaseCurrent(accepted.lease) ||
    accepted.storageRevision !== getAllThreadsRoomRevision(generation.sessionId, room.roomId)
  )
    return false;
  const latest = captureEvidence(room, generation.userId, now, true);
  return (
    !!latest &&
    generation.rooms.get(room)?.accepted === accepted &&
    canReuseStandalone(accepted.evidence, latest)
  );
};

/** Render-safe: no subscriptions, producer cache writes, scans, clock advances or audit work. */
export const peekStandaloneRoom = (
  room: Room,
  userId: string,
  now: number
): StandaloneRoomEntries | undefined => {
  if (!isCurrentRoom(room, userId, now)) return undefined;
  const generation = demands.get(room.client);
  if (generation?.userId !== userId) return undefined;
  const accepted = generation.rooms.get(room)?.accepted;
  return accepted && readReusable(room, generation, now, accepted) ? accepted.result : undefined;
};

/** Recheck after the caller subscribes, from its current committed activation only. */
export const reconcileStandaloneRoom = (
  room: Room,
  userId: string,
  now: number,
  onRoot: (event: MatrixEvent, isCurrent: () => boolean) => void
): StandaloneRoomEntries | undefined => {
  if (hotData && hotData.disposeDemands !== disposeHotDemands) return undefined;
  if (!isCurrentRoom(room, userId, now)) return undefined;
  const mx = room.client;
  const generation = startDemand(mx, userId);
  const demand = generation.rooms.get(room) ?? {};
  generation.rooms.set(room, demand);
  const previous = demand.accepted;
  if (previous && readReusable(room, generation, now, previous)) {
    previous.checkedAt = now;
    return previous.result;
  }
  const lease = captureCacheStoreWriteLease(generation.sessionId, room.roomId);
  const storageRevision = getAllThreadsRoomRevision(generation.sessionId, room.roomId);
  const isCurrent = () =>
    demands.get(mx) === generation &&
    generation.rooms.get(room) === demand &&
    isCurrentRoom(room, userId, now) &&
    isCacheStoreWriteLeaseCurrent(lease) &&
    storageRevision === getAllThreadsRoomRevision(generation.sessionId, room.roomId);
  const startedAt = Date.now();
  const before = captureEvidence(room, userId, now);
  if (!before || !isCurrent() || demand.accepted !== previous) return undefined;
  const candidates: MatrixEvent[] = [];
  const scanned = scanStandaloneThreadEntries(
    room,
    userId,
    (event) => {
      if (isSilentRunAuditCandidate(event.event)) candidates.push(event);
    },
    now,
    // Confirmed removals can precede SDK repair. The checkpoint still resolves saved preview and reply evidence.
    (id) => isAllThreadsEventRemoved(generation.sessionId, room.roomId, id)
  );
  if (!isCurrent() || demand.accepted !== previous) return undefined;
  const after = captureEvidence(room, userId, now + Date.now() - startedAt);
  if (!after || !isCurrent() || demand.accepted !== previous || !canReuseStandalone(before, after))
    return undefined;

  let entries = scanned.entries;
  if (previous) {
    const previousByKey = new Map(previous.result.entries.map((entry) => [entry.key, entry]));
    entries = entries.map((entry) => {
      const prior = previousByKey.get(entry.key);
      return prior && areCrossRoomThreadIndexEntriesEquivalent(prior, entry) ? prior : entry;
    });
  }
  const result = Object.freeze({
    room,
    entries: Object.freeze(entries),
    nextExpiryTs: before.clock.nextExpiryTs,
  });
  if (hasReusableEvidence(before)) {
    generation.hasAccepted = true;
    demand.accepted = { result, evidence: before, checkedAt: now, storageRevision, lease };
  } else {
    // This valid demand can display the result, but it is not reusable evidence.
    delete demand.accepted;
  }
  for (const event of candidates) {
    if (!isCurrent()) return undefined;
    // The visible effect can run after another commit, revocation or SDK update.
    onRoot(event, () => isCurrent() && !event.isRedacted() && event.messageVisibility().visible);
  }
  return isCurrent() ? result : undefined;
};

export const mergeMultiRoomThreadEntries = (
  indexed: ReadonlyMap<string, CrossRoomThreadIndexEntry>,
  standalone: ReadonlyMap<string, StandaloneRoomEntries>,
  roomById: ReadonlyMap<string, Room>
): CrossRoomThreadIndexEntry[] => {
  const entries: CrossRoomThreadIndexEntry[] = [];
  indexed.forEach((entry) => {
    if (roomById.has(entry.roomId)) entries.push(entry);
  });
  standalone.forEach(({ room, entries: roomEntries }, roomId) => {
    if (roomById.get(roomId) !== room) return;
    roomEntries.forEach((entry) => {
      if (!indexed.has(entry.key)) entries.push(entry);
    });
  });
  return entries;
};
