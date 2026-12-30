import { arePlainValuesEqual } from '../../lib/arePlainValuesEqual';
import { THREAD_CATALOGUE_LIMIT } from '../../event-store/cache/eventRepository';
import {
  getRoomThreadSchedules,
  getThreadScheduledStatus,
  type ThreadScheduledStatus,
} from '../../event-store/threads/threadScheduledStatus';
import { roomActiveRuns } from '../../matrix/protocol/activeRunsContract';
import {
  roomThreadBackgroundJobs,
  type ThreadBackgroundState,
} from '../../matrix/protocol/threadBackgroundJobs';
import { atom } from 'jotai';
import type { MatrixEvent } from 'matrix-js-sdk';
import type { Room } from 'matrix-js-sdk/lib/models/room';
import type { ThreadSummaryInfo } from '../../matrix/protocol/threadSummary';
import { resolveThreadInvolvement } from '../../event-store/threads/threadInvolvement';
import {
  getBundledThreadPreviews,
  type ThreadBundleEvidence,
} from '../../event-store/threads/threadBundledPreviews';
import {
  buildThreadRecord,
  resolveThreadRootRevision,
  type ThreadCardEvidence,
} from '../../event-store/threads/threadRecord';
import { withPendingThreadTags } from '../tags/threadTagPending';
import { getRoomThreadTagSnapshotMap, type ThreadTagSnapshot } from '../tags/threadTagSnapshots';
import {
  getLoadedThreadEvents,
  getPreferredVisibleThreadReplyEvents,
} from '../../event-store/threads/threadUtils';
import type { ThreadRecord } from '../../event-store/threads/types';
import { isThreadPinned } from '../../event-store/threads/threadPinning';
import { isThreadResolved } from '../../event-store/threads/threadTags';
import { getCrossRoomThreadIndexKey } from './crossRoomThreadIndexKey';

export { getCrossRoomThreadIndexKey } from './crossRoomThreadIndexKey';

export const MAX_CROSS_ROOM_INDEX_ENTRIES = THREAD_CATALOGUE_LIMIT;
export const CROSS_ROOM_INDEX_EVICTION_SLACK = 250;

export type CrossRoomThreadIndexEntry = {
  key: string;
  roomId: string;
  roomName: string;
  threadRootId: string;
  indexedEventIds: string[];
  threadRecord: ThreadRecord;
  rootSenderId?: string;
  /** When the root was sent, while it is loaded; unlike `lastActivityTs`, replies leave it. */
  rootTs?: number;
  lastActivityTs: number;
  /** Live SDK history can add a relation that changes Activity signals without changing the card. */
  loadedSdkEventCount?: number;
  /** A view-local checkpoint projection's selected detached sources; absent on the live index. */
  threadBundle?: ThreadBundleEvidence;
  isUnread: boolean;
  isResolved: boolean;
  /** Set whenever the snoozed tag parses, also after its time. */
  snoozedUntilTs?: number;
  /** The snoozed tag's `set_at`. */
  snoozedAtTs?: number;
  /** While resolved: when, by the server's clock (the tag's state event). */
  resolvedTs?: number;
  hasAttention: boolean;
  isInvolved: boolean;
  // For me before any sidebar pin exception.
  isForUser: boolean;
  /** The cached root names the viewer as sender, while the SDK has no root. */
  cachedOwnRoot?: boolean;
  summaryText: string;
  rootPreviewText: string;
  tags: string[];
  generation: number;
};

export type ThreadSignalsEntry = Pick<
  CrossRoomThreadIndexEntry,
  'key' | 'threadRootId' | 'generation' | 'isInvolved'
> &
  Partial<
    Pick<CrossRoomThreadIndexEntry, 'threadBundle' | 'isResolved' | 'resolvedTs' | 'isUnread'>
  >;

export type CrossRoomThreadEventReverseIndex = Map<string, Map<string, Set<string>>>;

export type CrossRoomThreadIndexSnapshot = {
  entries: Map<string, CrossRoomThreadIndexEntry>;
  eventIdToThreadRoots: CrossRoomThreadEventReverseIndex;
  version: number;
  bootstrapped: boolean;
  /** Work covered by one batch, usable only against its immediate predecessor. */
  change?: {
    from: WeakRef<ReadonlyMap<string, CrossRoomThreadIndexEntry>>;
    to: ReadonlyMap<string, CrossRoomThreadIndexEntry>;
    roomIds: ReadonlySet<string>;
  };
};

export const emptyCrossRoomThreadIndexSnapshot = (): CrossRoomThreadIndexSnapshot => ({
  entries: new Map(),
  eventIdToThreadRoots: new Map(),
  version: 0,
  bootstrapped: false,
});

export const crossRoomThreadIndexAtom = atom<CrossRoomThreadIndexSnapshot>(
  emptyCrossRoomThreadIndexSnapshot()
);

/** Whether the index has scanned the rooms once; before, an empty list says nothing. */
export const crossRoomThreadIndexBootstrappedAtom = atom(
  (get) => get(crossRoomThreadIndexAtom).bootstrapped
);

const getEntryIndexedEventIds = (entry: CrossRoomThreadIndexEntry): string[] => {
  const indexedEventIds = (entry as { indexedEventIds?: string[] }).indexedEventIds;
  const eventIds = new Set(indexedEventIds ?? []);
  eventIds.add(entry.threadRootId);

  const rootEventId = entry.threadRecord.rootEventId;
  if (rootEventId) eventIds.add(rootEventId);

  return Array.from(eventIds);
};

/**
 * Copy-on-write view over the reverse index for one batch application.
 * Maps and sets belonging to the previous published snapshot are never
 * mutated; each is cloned at most once per batch, no matter how many
 * entries touch it.
 */
type ReverseIndexDraft = {
  index: CrossRoomThreadEventReverseIndex;
  outerCloned: boolean;
  clonedRoomIds: Set<string>;
  ownedThreadRootSets: Set<Set<string>>;
};

const createReverseIndexDraft = (
  reverseIndex: CrossRoomThreadEventReverseIndex
): ReverseIndexDraft => ({
  index: reverseIndex,
  outerCloned: false,
  clonedRoomIds: new Set(),
  ownedThreadRootSets: new Set(),
});

const getMutableReverseIndex = (draft: ReverseIndexDraft): CrossRoomThreadEventReverseIndex => {
  if (!draft.outerCloned) {
    draft.index = new Map(draft.index);
    draft.outerCloned = true;
  }
  return draft.index;
};

const getMutableRoomIndex = (
  draft: ReverseIndexDraft,
  roomId: string
): Map<string, Set<string>> => {
  const reverseIndex = getMutableReverseIndex(draft);
  const existing = reverseIndex.get(roomId);
  if (existing && draft.clonedRoomIds.has(roomId)) return existing;

  const cloned = new Map(existing ?? []);
  draft.clonedRoomIds.add(roomId);
  reverseIndex.set(roomId, cloned);
  return cloned;
};

const draftAddEntryToEventReverseIndex = (
  draft: ReverseIndexDraft,
  entry: CrossRoomThreadIndexEntry
) => {
  const eventIds = getEntryIndexedEventIds(entry);
  if (eventIds.length === 0) return;

  const roomIndex = getMutableRoomIndex(draft, entry.roomId);
  eventIds.forEach((eventId) => {
    const threadRoots = roomIndex.get(eventId);
    if (!threadRoots) {
      const created = new Set([entry.threadRootId]);
      draft.ownedThreadRootSets.add(created);
      roomIndex.set(eventId, created);
      return;
    }
    if (threadRoots.has(entry.threadRootId)) return;
    if (draft.ownedThreadRootSets.has(threadRoots)) {
      threadRoots.add(entry.threadRootId);
      return;
    }

    const cloned = new Set(threadRoots);
    cloned.add(entry.threadRootId);
    draft.ownedThreadRootSets.add(cloned);
    roomIndex.set(eventId, cloned);
  });
};

const draftRemoveEntryFromEventReverseIndex = (
  draft: ReverseIndexDraft,
  entry: CrossRoomThreadIndexEntry
) => {
  const roomIndex = draft.index.get(entry.roomId);
  if (!roomIndex) return;

  const eventIds = getEntryIndexedEventIds(entry).filter((eventId) =>
    roomIndex.get(eventId)?.has(entry.threadRootId)
  );
  if (eventIds.length === 0) return;

  const mutableRoomIndex = getMutableRoomIndex(draft, entry.roomId);
  eventIds.forEach((eventId) => {
    const threadRoots = mutableRoomIndex.get(eventId);
    if (!threadRoots?.has(entry.threadRootId)) return;
    if (threadRoots.size === 1) {
      mutableRoomIndex.delete(eventId);
      return;
    }
    if (draft.ownedThreadRootSets.has(threadRoots)) {
      threadRoots.delete(entry.threadRootId);
      return;
    }

    const cloned = new Set(threadRoots);
    cloned.delete(entry.threadRootId);
    draft.ownedThreadRootSets.add(cloned);
    mutableRoomIndex.set(eventId, cloned);
  });

  if (mutableRoomIndex.size === 0) {
    getMutableReverseIndex(draft).delete(entry.roomId);
    draft.clonedRoomIds.delete(entry.roomId);
  }
};

const removeRoomFromEventReverseIndex = (
  reverseIndex: CrossRoomThreadEventReverseIndex,
  roomId: string
): CrossRoomThreadEventReverseIndex => {
  if (!reverseIndex.has(roomId)) return reverseIndex;

  const nextReverseIndex = new Map(reverseIndex);
  nextReverseIndex.delete(roomId);
  return nextReverseIndex;
};

export const getCrossRoomThreadRootsForEvent = (
  snapshot: CrossRoomThreadIndexSnapshot,
  roomId: string,
  eventId: string | undefined
): string[] => {
  if (!eventId) return [];

  return Array.from(snapshot.eventIdToThreadRoots.get(roomId)?.get(eventId) ?? []);
};

export const normalizeThreadSearchText = (value: string): string =>
  value.toLowerCase().replace(/\s+/g, ' ').trim();

type ThreadEntryRoomMetadata = {
  tags: ReadonlyMap<string, ThreadTagSnapshot>;
  activeRuns: ReadonlySet<string>;
  jobs: ReadonlyMap<string, ThreadBackgroundState>;
};

/** Room-wide state read once per synchronous batch of entry builds. */
export const createCrossRoomThreadEntrySnapshot = (
  room: Room,
  schedules: ReadonlyMap<string, ThreadScheduledStatus>,
  metadata?: ThreadEntryRoomMetadata
) => {
  const tags = metadata?.tags ?? getRoomThreadTagSnapshotMap(room);
  const activeRunThreads = metadata?.activeRuns ?? roomActiveRuns(room).threads;
  // Standalone and live batches can prepare metadata before an entry needs jobs.
  let jobs = metadata?.jobs;
  const getBackgroundJobs = () => (jobs ??= roomThreadBackgroundJobs(room));
  return (threadRootId: string) => ({
    tagSnapshot: tags.get(threadRootId) ?? null,
    scheduledStatus: getThreadScheduledStatus(schedules, threadRootId),
    activeRunThreads,
    getBackgroundJobs,
  });
};

/** Live signals can be read before the shared index catches up or after it evicts a root. */
export const buildRoomThreadSignalsEntry = (
  room: Room,
  threadRootId: string,
  userId: string | null | undefined,
  record?: ThreadRecord,
  resolvedTs?: number
): ThreadSignalsEntry | undefined => {
  const thread = room.getThread?.(threadRootId);
  const unfilteredTimelineSet = room.getUnfilteredTimelineSet?.();
  // Room.findEventById scans the room's threads on a miss.
  const rootEvent =
    thread?.rootEvent ??
    (unfilteredTimelineSet
      ? unfilteredTimelineSet.findEventById(threadRootId)
      : room.findEventById?.(threadRootId));
  if (!thread && !rootEvent) return undefined;

  const { isInvolved } = resolveThreadInvolvement({
    room,
    threadRootId,
    thread,
    rootEvent: rootEvent ?? null,
    userId: userId ?? undefined,
    replyCount: record?.status.replyCount,
  });
  const isResolved = record?.status.isResolved ?? false;
  return {
    key: getCrossRoomThreadIndexKey(room.roomId, threadRootId),
    threadRootId,
    generation: 0,
    isInvolved,
    isResolved,
    ...(isResolved && resolvedTs !== undefined ? { resolvedTs } : {}),
    isUnread: record?.status.isUnread ?? false,
  };
};

/** Share the room's tag lookup across resolved index misses in one pass. */
export const createRoomThreadSignalsEntryFallback = (room: Room, userId: string) => {
  let tags: ReadonlyMap<string, ThreadTagSnapshot> | undefined;
  return (id: string, record?: ThreadRecord) => {
    if (record?.status.isResolved && typeof room.getLiveTimeline === 'function')
      tags ??= getRoomThreadTagSnapshotMap(room);
    return buildRoomThreadSignalsEntry(room, id, userId, record, tags?.get(id)?.resolvedTs);
  };
};

export const buildCrossRoomThreadIndexEntry = ({
  room,
  threadRootId,
  threadRootEvent,
  summaryInfo,
  currentUserId,
  tagSnapshot,
  scheduledStatus,
  activeRunThreads,
  getBackgroundJobs,
  bundledPreviews: previews,
  evidence,
}: {
  room: Room;
  threadRootId: string;
  threadRootEvent?: MatrixEvent | null;
  summaryInfo?: ThreadSummaryInfo;
  currentUserId?: string;
  /** null is an explicitly untagged root in a shared room snapshot. */
  tagSnapshot?: ThreadTagSnapshot | null;
  scheduledStatus?: ThreadScheduledStatus;
  activeRunThreads?: ReadonlySet<string>;
  getBackgroundJobs?: () => ReadonlyMap<string, ThreadBackgroundState>;
  bundledPreviews?: ReturnType<typeof getBundledThreadPreviews>;
  evidence?: ThreadCardEvidence & { rootTs?: number; involved?: boolean; forUser?: boolean };
}): CrossRoomThreadIndexEntry | undefined => {
  const thread = room.getThread(threadRootId);
  const resolvedRootEvent =
    threadRootEvent === null
      ? undefined
      : (threadRootEvent ?? thread?.rootEvent ?? room.findEventById(threadRootId));
  if (!resolvedRootEvent && !thread && !evidence) return undefined;

  const resolvedTagSnapshot =
    tagSnapshot === undefined ? getRoomThreadTagSnapshotMap(room).get(threadRootId) : tagSnapshot;
  const liveTagContent = resolvedTagSnapshot?.content ?? { tags: {} };
  const tagContent = withPendingThreadTags(room, threadRootId, liveTagContent);
  const bundledPreviews = previews ?? getBundledThreadPreviews(room, resolvedRootEvent);
  const isStreaming = (activeRunThreads ?? roomActiveRuns(room).threads).has(threadRootId);
  const root =
    evidence?.preview?.root ??
    (threadRootEvent === null
      ? undefined
      : resolveThreadRootRevision(room, threadRootId, resolvedRootEvent));
  const record = buildThreadRecord({
    room,
    threadRootId,
    threadRootEvent: resolvedRootEvent ?? (evidence ? null : undefined),
    evidence: root ? { ...evidence, preview: { ...evidence?.preview, root } } : evidence,
    bundledPreviews,
    summaryInfo,
    scheduledStatus: scheduledStatus ?? getRoomThreadSchedules(room).statusMap.get(threadRootId),
    isStreaming,
    // Live records also get a root revision, but only checkpoint evidence suppresses SDK bounds.
    eventBounds: evidence ? {} : undefined,
    threadResolution:
      evidence || resolvedTagSnapshot || tagContent !== liveTagContent
        ? {
            isResolved: isThreadResolved(tagContent, isThreadPinned(room, threadRootId)),
            tags: tagContent.tags,
          }
        : undefined,
    currentUserId,
  });
  const rootPreviewText = record.presentation.rootPreviewText ?? summaryInfo?.summaryText ?? '';
  const visibleReplies = getPreferredVisibleThreadReplyEvents(thread);
  // Checkpoint evidence is only used in view-local projections, never in the shared reverse index.
  // Authorship is on the wire even when no readable revision can supply mentions.
  const rootSenderId = resolvedRootEvent?.getSender?.() ?? evidence?.rootSender;
  const involvement = resolveThreadInvolvement({
    room,
    threadRootId,
    thread,
    rootEvent: root?.event ?? null,
    rootSenderId,
    rootContent: root?.content,
    userId: currentUserId,
    visibleReplies,
    selectedReply: evidence?.preview?.reply,
    bundledPreviews,
    // The badge can already include the pending first reply we're checking for.
    replyCount: evidence?.exactReplyCount ?? record.status.replyCount,
  });
  const { pendingOwnFirstReplyTs } = involvement;
  const threadRecord = {
    ...record,
    status: {
      ...record.status,
      ...(getBackgroundJobs?.() ?? roomThreadBackgroundJobs(room)).get(threadRootId),
      ...(pendingOwnFirstReplyTs !== undefined && { hasPendingSend: true }),
    },
  };
  const summaryText =
    threadRecord.presentation.primarySummaryText ??
    threadRecord.presentation.summaryText ??
    threadRecord.presentation.recentThreadSummaryText ??
    '';
  const baseLastActivityTs =
    threadRecord.status.lastActivityTs ??
    resolvedRootEvent?.getTs?.() ??
    summaryInfo?.generatedTs ??
    0;
  const lastActivityTs =
    pendingOwnFirstReplyTs !== undefined
      ? Math.max(baseLastActivityTs, pendingOwnFirstReplyTs)
      : baseLastActivityTs;
  const rootTs = resolvedRootEvent?.getTs?.() ?? evidence?.rootTs;
  const isResolved = threadRecord.status.isResolved;
  const resolvedTs = isResolved ? resolvedTagSnapshot?.resolvedTs : undefined;
  const hasAttention =
    !isResolved &&
    (threadRecord.status.isUnread ||
      threadRecord.status.isStreaming ||
      threadRecord.status.scheduledTaskCount > 0);
  const indexedEventIds = new Set<string>();
  indexedEventIds.add(threadRootId);
  const rootEventId = resolvedRootEvent?.getId?.() ?? threadRecord.rootEventId;
  if (rootEventId) indexedEventIds.add(rootEventId);
  visibleReplies.forEach((event) => {
    const eventId = event.getId?.();
    if (eventId) indexedEventIds.add(eventId);
  });
  return {
    key: getCrossRoomThreadIndexKey(room.roomId, threadRootId),
    roomId: room.roomId,
    roomName: room.name || room.roomId,
    threadRootId,
    indexedEventIds: Array.from(indexedEventIds),
    threadRecord,
    rootSenderId,
    ...(rootTs !== undefined ? { rootTs } : {}),
    lastActivityTs,
    ...(!evidence && { loadedSdkEventCount: getLoadedThreadEvents(thread)?.length ?? 0 }),
    isUnread: threadRecord.status.isUnread,
    isResolved,
    ...(threadRecord.status.snoozedUntilTs !== undefined
      ? {
          snoozedUntilTs: threadRecord.status.snoozedUntilTs,
          snoozedAtTs: threadRecord.status.snoozedAtTs,
        }
      : {}),
    ...(resolvedTs !== undefined ? { resolvedTs } : {}),
    hasAttention,
    isInvolved: involvement.isInvolved || evidence?.involved === true,
    isForUser: involvement.isForUser || evidence?.involved === true || evidence?.forUser === true,
    summaryText,
    rootPreviewText,
    tags: threadRecord.status.tags,
    generation: 0,
  };
};

const evictOverflowEntries = (
  entries: Map<string, CrossRoomThreadIndexEntry>
): {
  entries: Map<string, CrossRoomThreadIndexEntry>;
  evictedEntries: CrossRoomThreadIndexEntry[];
} => {
  if (entries.size <= MAX_CROSS_ROOM_INDEX_ENTRIES + CROSS_ROOM_INDEX_EVICTION_SLACK) {
    return { entries, evictedEntries: [] };
  }

  const keepKeys = new Set(
    Array.from(entries.values())
      .sort((left, right) => right.lastActivityTs - left.lastActivityTs)
      .slice(0, MAX_CROSS_ROOM_INDEX_ENTRIES)
      .map((entry) => entry.key)
  );

  const nextEntries = new Map<string, CrossRoomThreadIndexEntry>();
  const evictedEntries: CrossRoomThreadIndexEntry[] = [];

  entries.forEach((entry, key) => {
    if (keepKeys.has(key)) {
      nextEntries.set(key, entry);
      return;
    }

    evictedEntries.push(entry);
  });

  return { entries: nextEntries, evictedEntries };
};

export const areCrossRoomThreadIndexEntriesEquivalent = (
  left: CrossRoomThreadIndexEntry,
  right: CrossRoomThreadIndexEntry
): boolean => {
  if (left === right) return true;

  const { generation: leftGeneration, ...leftRest } = left;
  const { generation: rightGeneration, ...rightRest } = right;
  return arePlainValuesEqual(leftRest, rightRest);
};

export type CrossRoomThreadIndexBatchRemoval = { roomId: string; threadRootId: string };

export type CrossRoomThreadIndexBatch = {
  upserts?: CrossRoomThreadIndexEntry[];
  removals?: CrossRoomThreadIndexBatchRemoval[];
};

/**
 * Apply a whole flush of dirty-entry writes as one snapshot transition.
 * The entries map and reverse-index maps are cloned at most once per
 * batch, removed keys that are absent and rebuilt entries that are
 * semantically unchanged are dropped, and when nothing effective
 * remains the input snapshot is returned unchanged (same reference,
 * same version).
 */
export const applyCrossRoomThreadIndexBatch = (
  snapshot: CrossRoomThreadIndexSnapshot,
  { upserts = [], removals = [] }: CrossRoomThreadIndexBatch
): CrossRoomThreadIndexSnapshot => {
  let entries: Map<string, CrossRoomThreadIndexEntry> | undefined;
  const reverseDraft = createReverseIndexDraft(snapshot.eventIdToThreadRoots);
  const readEntries = () => entries ?? snapshot.entries;

  removals.forEach(({ roomId, threadRootId }) => {
    const key = getCrossRoomThreadIndexKey(roomId, threadRootId);
    const current = readEntries().get(key);
    if (!current) return;

    entries ??= new Map(snapshot.entries);
    entries.delete(key);
    draftRemoveEntryFromEventReverseIndex(reverseDraft, current);
  });

  upserts.forEach((entry) => {
    const current = readEntries().get(entry.key);
    if (current && areCrossRoomThreadIndexEntriesEquivalent(current, entry)) return;

    const nextEntry = {
      ...entry,
      generation: current ? current.generation + 1 : entry.generation,
    };
    entries ??= new Map(snapshot.entries);
    entries.set(entry.key, nextEntry);
    if (current) draftRemoveEntryFromEventReverseIndex(reverseDraft, current);
    draftAddEntryToEventReverseIndex(reverseDraft, nextEntry);
  });

  if (!entries) return snapshot;

  const evicted = evictOverflowEntries(entries);
  // Include rooms whose attempted rebuild produced equivalent entries, not just changed rows.
  const roomIds = new Set(upserts.map(({ roomId }) => roomId));
  removals.forEach(({ roomId }) => roomIds.add(roomId));
  evicted.evictedEntries.forEach((evictedEntry) => {
    draftRemoveEntryFromEventReverseIndex(reverseDraft, evictedEntry);
    roomIds.add(evictedEntry.roomId);
  });

  return {
    ...snapshot,
    entries: evicted.entries,
    eventIdToThreadRoots: reverseDraft.index,
    version: snapshot.version + 1,
    change: { from: new WeakRef(snapshot.entries), to: evicted.entries, roomIds },
  };
};

export const removeCrossRoomThreadIndexEntry = (
  snapshot: CrossRoomThreadIndexSnapshot,
  roomId: string,
  threadRootId: string
): CrossRoomThreadIndexSnapshot =>
  applyCrossRoomThreadIndexBatch(snapshot, { removals: [{ roomId, threadRootId }] });

export const removeRoomCrossRoomThreadIndexEntries = (
  snapshot: CrossRoomThreadIndexSnapshot,
  roomId: string
): CrossRoomThreadIndexSnapshot => {
  const entries = new Map(snapshot.entries);
  let removed = false;
  entries.forEach((entry, key) => {
    if (entry.roomId !== roomId) return;
    entries.delete(key);
    removed = true;
  });

  if (!removed) return snapshot;
  return {
    ...snapshot,
    entries,
    eventIdToThreadRoots: removeRoomFromEventReverseIndex(snapshot.eventIdToThreadRoots, roomId),
    version: snapshot.version + 1,
    change: undefined,
  };
};

export type CrossRoomThreadDirtyCoalescer = {
  enqueueDirty: (key: string) => void;
  discardDirty: (key: string) => void;
  flushNow: () => void;
  clear: () => void;
};

const FLUSH_INTERVAL_MS = 200;

/** A scheduled flush; the timer is unset while it waits on a microtask. */
type PendingFlush = { timer?: ReturnType<typeof setTimeout> };

/**
 * Coalesces dirty keys into flushes with a leading edge: an isolated update
 * flushes on the next microtask, while a burst waits until 200 ms
 * after the previous flush ended, measured on the monotonic
 * `performance.now()` clock. SDK thread initialization and streamed edits emit
 * many updates per thread in separate tasks; flushing on every microtask
 * rebuilt each entry a median of 14 times at startup (3,065 flushes for 577
 * threads on a large account). `flushNow` supersedes the pending flush, and a
 * flush that finds no keys leaves the interval untouched.
 */
export const createCrossRoomThreadDirtyCoalescer = (
  flushDirtyKeys: (keys: string[]) => void
): CrossRoomThreadDirtyCoalescer => {
  const dirtyKeys = new Set<string>();
  let lastFlushEndedAt = Number.NEGATIVE_INFINITY;
  let pending: PendingFlush | undefined;

  const cancelPending = () => {
    if (pending?.timer !== undefined) clearTimeout(pending.timer);
    pending = undefined;
  };

  const flushNow = () => {
    cancelPending();
    if (dirtyKeys.size === 0) return;

    const keys = Array.from(dirtyKeys);
    dirtyKeys.clear();
    flushDirtyKeys(keys);
    lastFlushEndedAt = performance.now();
  };

  const schedule = () => {
    const run: PendingFlush = {};
    pending = run;
    // A superseded run (flushNow or clear) must not flush later keys early.
    const fire = () => {
      if (pending === run) flushNow();
    };
    const waitMs = lastFlushEndedAt + FLUSH_INTERVAL_MS - performance.now();
    if (waitMs <= 0) queueMicrotask(fire);
    else run.timer = setTimeout(fire, waitMs);
  };

  return {
    enqueueDirty: (key: string) => {
      dirtyKeys.add(key);
      if (!pending) schedule();
    },
    discardDirty: (key: string) => {
      dirtyKeys.delete(key);
    },
    flushNow,
    clear: () => {
      dirtyKeys.clear();
      cancelPending();
    },
  };
};
