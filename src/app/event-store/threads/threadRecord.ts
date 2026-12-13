import { pendingThreadReplyCount } from '../../matrix/client/threadReplyCounts';
import type { MatrixEvent } from 'matrix-js-sdk';
import type { Room } from 'matrix-js-sdk/lib/models/room';
import type { Thread } from 'matrix-js-sdk/lib/models/thread';
import { type ThreadSummaryInfo } from '../../matrix/protocol/threadSummary';
import { getThreadStreamingState } from './useThreadStreamingState';
import { withRoomActiveRunsSnapshot } from '../../matrix/protocol/activeRunsContract';
import type { getBundledThreadPreviews } from './threadBundledPreviews';
import { getThreadLastActivityTs } from './useThreadLastActivityTs';
import { truncateRecentThreadSummaryText } from './recentThreadSummaryUtils';
import { isZeroReplyStandaloneThreadRootEvent } from './compactThreadRootData';
import { getThreadListRoot, getThreadUnread, roomThreadListIsListed } from './roomThreadList';
import { getMainTimelineReadTs, isMainTimelineMessageUnread } from '../../matrix/mainTimelineRead';
import { getEffectiveThreadRootActivityTs } from './threadRouteUtils';
import {
  getThreadPrimarySummaryText,
  resolveThreadPresentationSnapshot,
  type ThreadPreviewEvidence,
} from './threadPresentation';
import {
  buildVisibleThreadParticipantMap,
  buildVisibleThreadReplyCountMap,
  getKnownThreadReplyCount,
  getPreferredVisibleThreadReplyEvents,
  getThreadParticipantSenderId,
  getVisibleThreadMessageCount,
  getVisibleThreadParticipantIds,
  hasLoadedEveryThreadReply,
} from './threadUtils';
import { EMPTY_THREAD_SCHEDULED_STATUS, type ThreadScheduledStatus } from './threadScheduledStatus';
import {
  isFailedLocalEchoEvent,
  isPendingLocalEchoEvent,
} from '../../matrix/protocol/pendingLocalEcho';
import {
  getPendingThreadEvents,
  getPendingThreadEventsByThread,
} from '../cache/pendingThreadEvents';
import type { ThreadCacheCoverage, ThreadRecord } from './types';
import { collectThreadPeopleIds, currentUserTookPart } from './threadPeopleFilter';
import { RESOLVED_TAG, SNOOZED_TAG, type TagMetadata } from './threadTags';
import { parseThreadSnooze } from './threadSnooze';
import { isSeenThreadRoot } from '../../matrix/seenThreadRoots';
import { receiptEventsVersion, type RoomReceiptLookup } from '../../matrix/receiptReadTs';
import { getAgentTrustVersion } from '../../matrix/protocol/agentTrustStore';
import { relatedAttachmentIdentity } from '../timeline/completeAttachmentSends';
import {
  projectAttachmentSends,
  type RelatedAttachmentContext,
} from '../timeline/attachmentSendPresentation';
import { getThreadTimelineEvents } from '../timeline/linkedTimelines';
import { getRoomPinnedEventIds } from './threadPinning';
import { mergeThreadSources, resolveThreadRevision, type ThreadSource } from './threadRevision';

const THREAD_PARTICIPANT_LIMIT = 3;

type ThreadResolutionLike = {
  isResolved?: boolean;
  tags?: Record<string, unknown> | null;
};

/** Value-only observations of a history page. Coverage belongs to that page, not a card. */
export type ThreadHistory = {
  removed?: readonly string[];
  root?: ThreadSource;
  reply?: ThreadSource;
  activity?: number;
  messageCount?: number;
  coverage?: ThreadCacheCoverage;
};

type BuildThreadRecordOptions = {
  relatedAttachments?: RelatedAttachmentContext;
  retainedAttachmentReplies?: readonly MatrixEvent[];
  room: Room;
  threadRootId: string;
  threadRootEvent?: MatrixEvent | null;
  evidence?: ThreadCardEvidence;
  /** Reuse the bundle if the caller already read it. */
  bundledPreviews?: ReturnType<typeof getBundledThreadPreviews>;
  summaryInfo?: ThreadSummaryInfo;
  fallbackSummaryInfo?: ThreadSummaryInfo;
  ignoreReplyFallback?: boolean;
  fallbackReplyCount?: number;
  history?: ThreadHistory;
  fallbackParticipantIds?: string[];
  threadResolution?: ThreadResolutionLike;
  currentUserId?: string;
  scheduledStatus?: ThreadScheduledStatus;
  /** Reuse the thread's streaming state if the caller already read `roomActiveRuns(room)`. */
  isStreaming?: boolean;
  cacheCoverage?: ThreadCacheCoverage;
  absoluteIndex?: number;
};

export type ThreadCardEvidence = {
  visibleReplies?: MatrixEvent[];
  preview?: ThreadPreviewEvidence;
  rootSender?: string;
  indexed?: boolean;
  replyCount?: number;
  exactReplyCount?: number;
  people?: readonly string[];
  participants?: readonly string[];
  unread?: boolean;
  activity?: number;
};

export type ThreadRecordBuildStats = NonNullable<RoomReceiptLookup['stats']> & {
  /** Candidate roots visited, including reused records and overlap between maps. */
  root_count: number;
  /** Total time in presentation snapshot construction for newly built records. */
  presentation_ms: number;
};

type ThreadRecordLookup = RoomReceiptLookup & { stats?: ThreadRecordBuildStats };

type BuildThreadRecordMapOptions = {
  relatedAttachments?: RelatedAttachmentContext;
  retainedAttachmentReplies?: readonly MatrixEvent[];
  room: Room;
  threadRootIds: string[];
  threadRootEventMap?: ReadonlyMap<string, MatrixEvent>;
  summaryMap?: ReadonlyMap<string, ThreadSummaryInfo>;
  fallbackSummaryMap?: ReadonlyMap<string, ThreadSummaryInfo>;
  ignoreReplyFallback?: ((id: string) => boolean) | undefined;
  fallbackReplyCountMap?: ReadonlyMap<string, number>;
  historyMap?: ReadonlyMap<string, ThreadHistory>;
  fallbackParticipantMap?: ReadonlyMap<string, string[]>;
  threadResolutionMap?: ReadonlyMap<string, ThreadResolutionLike>;
  currentUserId?: string;
  scheduledStatusMap?: ReadonlyMap<string, ThreadScheduledStatus>;
  absoluteIndexMap?: ReadonlyMap<string, number>;
  receiptLookup?: ThreadRecordLookup;
  /** The records of the last build and what changed in the room since: see `ThreadRecordReuse`. */
  reuse?: ThreadRecordReuse;
};

/**
 * What changed in a room's threads, for whoever keeps thread records or unread marks
 * (`buildThreadUnreadMap`): a record reads its thread's events, receipts and streaming state from
 * the SDK, which change in place. The listener of the room's events marks each change
 * (`markThreadRecordChange`) as one thread's or as the room's.
 */
export type ThreadRecordChanges = {
  /** Counts the marks. */
  count: number;
  /** The count at the last change that any thread's record may show. */
  room: number;
  /** The count at the last change of each thread, by root, since the room's last. */
  threads: Map<string, number>;
  /**
   * Whether the listener hears the room now. Without it nothing is marked, so no unread mark may
   * be kept.
   */
  listened: boolean;
};

export const createThreadRecordChanges = (): ThreadRecordChanges => ({
  count: 0,
  room: 0,
  threads: new Map(),
  listened: false,
});

/** Marks a change of one thread, or without `threadRootId` one that any thread's record may show. */
export const markThreadRecordChange = (
  changes: ThreadRecordChanges,
  threadRootId?: string
): void => {
  changes.count += 1;
  if (threadRootId) {
    changes.threads.set(threadRootId, changes.count);
    return;
  }
  changes.room = changes.count;
  changes.threads.clear();
};

/** Whether nothing was marked for the thread or for the room after the count `builtAt`. */
const unchangedSince = (
  changes: ThreadRecordChanges,
  threadRootId: string,
  builtAt: number
): boolean =>
  // A mark of the room drops the threads' marks, so a thread's mark is the newer one.
  builtAt >= (changes.threads.get(threadRootId) ?? changes.room);

/**
 * Lets a build keep the records of the build before it (`previous`) for the threads that did not
 * change: no mark in `changes` for the thread or the room since its record was built, the same
 * values given for it, and the same answers of the room that every record reads (`roomSources`).
 *
 * `beside` is a map built just before this one, in the same pass, under the same `changes` and
 * with no `previous` of its own, so that all its records are new (the normal map, for the Compact
 * one). A record this build would build is taken from it instead when it stands by the same
 * rule: the two maps then build the record of a thread they list with the same values once.
 * Nothing of `beside` is kept beyond the records taken.
 */
export type ThreadRecordReuse = {
  previous: ReadonlyMap<string, ThreadRecord> | undefined;
  changes: ThreadRecordChanges;
  beside?: ReadonlyMap<string, ThreadRecord>;
  /**
   * Identifies a single synchronous build pass shared between a map and its `beside` sibling so
   * `beside` only reuses records freshly built in this pass (never older records kept from `previous`).
   */
  pass?: symbol;
};

type RoomSources = readonly [
  listed: boolean,
  receiptVersion: number,
  trustVersion: number,
  attachmentPins?: readonly string[],
];

type ThreadRecordSources = {
  options: BuildThreadRecordOptions;
  builtAt: number;
  roomSources: RoomSources;
  seenOnDevice: boolean;
  pass?: symbol;
};

/** Per-pass room snapshots computed lazily at most once per `buildThreadRecordMap` call. */
type BuildThreadRecordContext = {
  room: Room;
  currentUserId: string | undefined;
  serverListed: boolean;
  mainTimelineReadTs?: number;
  pendingByThread?: ReadonlyMap<string, MatrixEvent[]> | null;
  memberDisplayNames: Map<string, string | undefined>;
  receiptLookup: ThreadRecordLookup;
};

const EMPTY_PENDING_EVENTS: MatrixEvent[] = [];
let activeBuildContext: BuildThreadRecordContext | undefined;

/** What each kept record was built from. */
const recordSources = new WeakMap<ThreadRecord, ThreadRecordSources>();

/** Reproject a Compact record with the same raw inputs, never its formatted text. */
export const threadRecordInputs = (record: ThreadRecord) => recordSources.get(record)?.options;

/**
 * What every record of a room reads that changes without an event of its thread: whether the
 * room's thread list is in (it decides whose reply count is used), the receipt events the room
 * holds, which senders are trusted (which affects reply visibility and previews), and pins
 * when enabled external attachment groups need to keep pinned rows visible.
 */
const getRoomSources = (room: Room, relatedAttachmentKeys?: readonly string[]): RoomSources => [
  roomThreadListIsListed(room),
  receiptEventsVersion(room),
  getAgentTrustVersion(room.roomId),
  relatedAttachmentKeys?.length ? getRoomPinnedEventIds(room) : undefined,
];

const sameRoomSources = (left: RoomSources, right: RoomSources): boolean =>
  left[0] === right[0] &&
  left[1] === right[1] &&
  left[2] === right[2] &&
  sameOption(left[3], right[3]);

/** The same value, or two lists or objects that hold the same values. */
const sameOption = (left: unknown, right: unknown): boolean => {
  if (Object.is(left, right)) return true;
  if (Array.isArray(left) && Array.isArray(right)) {
    return left.length === right.length && left.every((value, i) => Object.is(value, right[i]));
  }
  if (
    !isRecordOrList(left) ||
    !isRecordOrList(right) ||
    Array.isArray(left) ||
    Array.isArray(right)
  ) {
    return false;
  }
  const keys = Object.keys(left);
  return (
    keys.length === Object.keys(right).length &&
    keys.every((key) => Object.is(left[key], right[key]))
  );
};

const isRecordOrList = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null;

/** The same values but for the place in the list, which a build only copies into its record. */
const sameOptions = (left: BuildThreadRecordOptions, right: BuildThreadRecordOptions): boolean =>
  left.room === right.room &&
  left.threadRootId === right.threadRootId &&
  left.threadRootEvent === right.threadRootEvent &&
  left.currentUserId === right.currentUserId &&
  left.ignoreReplyFallback === right.ignoreReplyFallback &&
  left.history === right.history &&
  Object.is(left.fallbackReplyCount, right.fallbackReplyCount) &&
  left.isStreaming === right.isStreaming &&
  left.bundledPreviews === right.bundledPreviews &&
  sameOption(left.relatedAttachments?.keys, right.relatedAttachments?.keys) &&
  sameOption(left.retainedAttachmentReplies, right.retainedAttachmentReplies) &&
  left.relatedAttachments?.threadRecords === right.relatedAttachments?.threadRecords &&
  left.relatedAttachments?.forksByThread?.get(left.threadRootId) ===
    right.relatedAttachments?.forksByThread?.get(right.threadRootId) &&
  sameOption(left.summaryInfo, right.summaryInfo) &&
  sameOption(left.fallbackSummaryInfo, right.fallbackSummaryInfo) &&
  sameOption(left.fallbackParticipantIds, right.fallbackParticipantIds) &&
  sameOption(left.threadResolution, right.threadResolution) &&
  sameOption(left.scheduledStatus, right.scheduledStatus) &&
  sameOption(left.cacheCoverage, right.cacheCoverage);

const getLoadedThreadEvents = (thread: ReturnType<Room['getThread']>): MatrixEvent[] | undefined =>
  thread?.events && thread.events.length > 0
    ? thread.events
    : thread?.timeline && thread.timeline.length > 0
      ? thread.timeline
      : undefined;

const isPendingThreadEvent = (event: MatrixEvent | undefined): boolean =>
  isPendingLocalEchoEvent(event) || isPendingLocalEchoEvent(event?.replacingEvent?.());

const isFailedThreadEvent = (event: MatrixEvent | undefined): boolean =>
  isFailedLocalEchoEvent(event) || isFailedLocalEchoEvent(event?.replacingEvent?.());

const getThreadPendingSend = (
  threadRootEvent: MatrixEvent | undefined,
  replyEvents: MatrixEvent[],
  pendingReplyEvents: MatrixEvent[]
): boolean =>
  isPendingThreadEvent(threadRootEvent) ||
  replyEvents.some(isPendingThreadEvent) ||
  pendingReplyEvents.some(isPendingThreadEvent);

const getThreadFailedSend = (
  threadRootEvent: MatrixEvent | undefined,
  replyEvents: MatrixEvent[],
  pendingReplyEvents: MatrixEvent[]
): boolean =>
  isFailedThreadEvent(threadRootEvent) ||
  replyEvents.some(isFailedThreadEvent) ||
  pendingReplyEvents.some(isFailedThreadEvent);

export const getThreadReplyCount = (
  room: Room,
  mEvent: MatrixEvent,
  fallbackReplyCount?: number,
  allowZeroReplyCount = false
): number | undefined => {
  const eventId = mEvent.getId();
  if (!eventId) return undefined;

  const replyCount = getVisibleThreadMessageCount(
    room.getThread(eventId),
    Math.max(getKnownThreadReplyCount(mEvent) ?? 0, fallbackReplyCount ?? 0)
  );
  return replyCount > 0 || allowZeroReplyCount ? replyCount : undefined;
};

export const shouldRenderZeroReplyThreadBadge = (room: Room, mEvent: MatrixEvent): boolean => {
  const eventId = mEvent.getId();
  if (eventId) {
    const loadedThreadEvents = getLoadedThreadEvents(room.getThread(eventId));
    if (loadedThreadEvents && loadedThreadEvents.length > 0) {
      const visibleThreadReplyCount =
        buildVisibleThreadReplyCountMap(loadedThreadEvents, room).get(eventId) ?? 0;
      return visibleThreadReplyCount === 0;
    }

    const threadLength = room.getThread(eventId)?.length;
    if (typeof threadLength === 'number') return threadLength === 0;
  }

  const threadReplyCount = getKnownThreadReplyCount(mEvent);
  if (typeof threadReplyCount === 'number') return threadReplyCount === 0;

  return isZeroReplyStandaloneThreadRootEvent(mEvent, undefined, room);
};

export const getThreadReplyParticipantIds = (
  room: Room,
  mEvent: MatrixEvent | undefined,
  fallbackParticipantIds?: string[],
  replies?: MatrixEvent[]
): string[] => {
  const eventId = mEvent?.getId();
  if (eventId) {
    const loadedThreadEvents = replies ?? getLoadedThreadEvents(room.getThread(eventId));
    if (loadedThreadEvents && loadedThreadEvents.length > 0) {
      const participants =
        buildVisibleThreadParticipantMap(loadedThreadEvents, THREAD_PARTICIPANT_LIMIT, room).get(
          eventId
        ) ?? [];
      if (participants.length > 0) return participants;
    }
  }

  return fallbackParticipantIds?.slice(0, THREAD_PARTICIPANT_LIMIT) ?? [];
};

const getThreadStatusTags = (threadResolution: ThreadResolutionLike | undefined): string[] =>
  Object.keys(threadResolution?.tags ?? {}).filter(
    (tagName) => tagName !== RESOLVED_TAG && tagName !== SNOOZED_TAG
  );

const getThreadResolverUserId = (
  threadResolution: ThreadResolutionLike | undefined
): string | undefined => {
  const resolvedTag = threadResolution?.tags?.[RESOLVED_TAG];
  if (typeof resolvedTag !== 'object' || resolvedTag === null) return undefined;

  const userId = (resolvedTag as { set_by?: unknown }).set_by;
  return typeof userId === 'string' && userId.trim().length > 0 ? userId.trim() : undefined;
};

const getThreadResolutionStatus = (resolution?: ThreadResolutionLike) => {
  const isResolved = resolution?.isResolved ?? false;
  const snooze = parseThreadSnooze(resolution?.tags?.[SNOOZED_TAG] as TagMetadata | undefined);
  return {
    isResolved,
    resolvedByUserId: isResolved ? getThreadResolverUserId(resolution) : undefined,
    tags: getThreadStatusTags(resolution),
    snoozedUntilTs: snooze?.untilTs,
    snoozedAtTs: snooze?.setAtTs,
  };
};

const buildDefaultThreadCacheCoverage = (
  thread: ReturnType<Room['getThread']>,
  expectedReplyCount: number | undefined
): ThreadCacheCoverage => {
  const loadedThreadEvents = getLoadedThreadEvents(thread) ?? [];
  const timestamps = loadedThreadEvents
    .map((event) => event.getTs())
    .filter((ts): ts is number => typeof ts === 'number');
  const oldestTs = timestamps.length > 0 ? Math.min(...timestamps) : undefined;
  const newestTs = timestamps.length > 0 ? Math.max(...timestamps) : undefined;
  const zeroReplyComplete = expectedReplyCount === 0;

  return {
    eventCount: loadedThreadEvents.length,
    oldestTs,
    newestTs,
    backwardToken: zeroReplyComplete ? null : undefined,
    hasMoreBackward: zeroReplyComplete ? false : undefined,
    snapshotComplete: zeroReplyComplete ? true : undefined,
    relationSnapshotComplete: zeroReplyComplete,
    tailLoaded: zeroReplyComplete,
    expectedReplyCount,
  };
};

/** Real root copies only. A saved revision can supply text but never an SDK event. */
export const resolveThreadRootRevision = (
  room: Room,
  id: string,
  root?: MatrixEvent,
  saved?: ThreadSource,
  history?: ThreadHistory
) =>
  resolveThreadRevision(
    room,
    id,
    [room.getThread(id)?.rootEvent, room.findEventById?.(id), getThreadListRoot(room, id), root],
    saved,
    room.getUnfilteredTimelineSet?.(),
    history
  );

export const buildThreadRecord = ({
  relatedAttachments,
  retainedAttachmentReplies,
  room,
  threadRootId,
  threadRootEvent,
  bundledPreviews,
  summaryInfo,
  fallbackSummaryInfo,
  fallbackReplyCount,
  ignoreReplyFallback,
  history,
  fallbackParticipantIds,
  threadResolution,
  currentUserId,
  evidence,
  scheduledStatus = EMPTY_THREAD_SCHEDULED_STATUS,
  isStreaming: providedIsStreaming,
  cacheCoverage,
  absoluteIndex,
}: BuildThreadRecordOptions): ThreadRecord => {
  if (ignoreReplyFallback) fallbackReplyCount = fallbackParticipantIds = undefined;
  const fallbackMessageCount = ignoreReplyFallback ? undefined : history?.messageCount;
  const historyReply = ignoreReplyFallback ? undefined : history?.reply;
  const thread = room.getThread(threadRootId);
  // Share this snapshot only within this synchronous build; SDK events can
  // change in place between updates through edits, decryption and redaction.
  const loaded = evidence?.visibleReplies ?? getPreferredVisibleThreadReplyEvents(thread);
  const removed = history?.removed;
  const visibleReplyEvents = removed
    ? loaded.filter((event) => !removed.includes(event.getId()!))
    : loaded;
  const resolvedThreadRootEvent =
    threadRootEvent === null || removed?.includes(threadRootId)
      ? undefined
      : (threadRootEvent ?? thread?.rootEvent ?? room.findEventById(threadRootId));
  const selected = evidence?.preview?.root;
  const rootRevision =
    selected && ((!history?.root && !removed) || threadRootEvent === null)
      ? selected
      : threadRootEvent === null
        ? undefined
        : resolveThreadRootRevision(
            room,
            threadRootId,
            selected?.event ?? resolvedThreadRootEvent,
            selected && !selected.event
              ? mergeThreadSources(room, selected.source, history?.root, history)
              : history?.root,
            history
          );
  const zeroReplyThreadRoot = resolvedThreadRootEvent
    ? shouldRenderZeroReplyThreadBadge(room, resolvedThreadRootEvent)
    : false;
  // Once the room's whole thread list is in, the SDK thread holds the server's count and every
  // change since. The cache and older copies of the root may still count a reply redacted since.
  const context =
    activeBuildContext?.room === room && activeBuildContext.currentUserId === currentUserId
      ? activeBuildContext
      : undefined;
  const serverCounted = !!thread && (context ? context.serverListed : roomThreadListIsListed(room));
  const resolvedFallbackReplyCount =
    serverCounted || (fallbackReplyCount === undefined && fallbackMessageCount === undefined)
      ? undefined
      : Math.max(fallbackReplyCount ?? 0, fallbackMessageCount ?? 0);
  let pendingReplyEvents: MatrixEvent[];
  if (context) {
    if (context.pendingByThread === undefined) {
      context.pendingByThread = getPendingThreadEventsByThread(room) ?? null;
    }
    pendingReplyEvents = context.pendingByThread?.get(threadRootId) ?? EMPTY_PENDING_EVENTS;
  } else {
    pendingReplyEvents = getPendingThreadEvents(room, threadRootId);
  }
  let recordReplyCount: number | undefined;
  if (evidence?.exactReplyCount !== undefined) {
    // Chronological rooms keep pending thread replies outside the SDK's thread timeline.
    recordReplyCount =
      evidence.exactReplyCount +
      Math.max(
        pendingThreadReplyCount(thread),
        pendingReplyEvents.filter(isPendingLocalEchoEvent).length
      );
  } else if (serverCounted) {
    const serverReplyCount = getVisibleThreadMessageCount(thread, undefined, visibleReplyEvents);
    recordReplyCount = serverReplyCount > 0 || zeroReplyThreadRoot ? serverReplyCount : undefined;
  } else {
    recordReplyCount =
      (resolvedThreadRootEvent
        ? getThreadReplyCount(
            room,
            resolvedThreadRootEvent,
            resolvedFallbackReplyCount,
            zeroReplyThreadRoot
          )
        : undefined) ?? resolvedFallbackReplyCount;
  }
  if (evidence?.replyCount !== undefined && evidence.exactReplyCount === undefined)
    recordReplyCount = Math.max(recordReplyCount ?? 0, evidence.replyCount);
  const isKnownThreadRoot =
    evidence?.indexed === true ||
    (typeof recordReplyCount === 'number' && (recordReplyCount > 0 || zeroReplyThreadRoot)) ||
    typeof fallbackReplyCount === 'number' ||
    typeof fallbackMessageCount === 'number';
  const replyParticipantIds = getThreadReplyParticipantIds(
    room,
    resolvedThreadRootEvent,
    fallbackParticipantIds,
    evidence?.visibleReplies
  );
  const stats = context?.receiptLookup.stats;
  const presentationStartedAt = stats ? performance.now() : 0;
  const keys = relatedAttachments?.keys;
  const linkedPeers =
    keys?.length && thread
      ? getThreadTimelineEvents(thread).filter(
          (event) =>
            event.isRedacted() ||
            (event.threadRootId === threadRootId && relatedAttachmentIdentity(event, keys))
        )
      : [];
  // A complete SDK history supersedes older retained Classic copies.
  const peers =
    keys?.length && retainedAttachmentReplies && !hasLoadedEveryThreadReply(thread)
      ? linkedPeers.concat(retainedAttachmentReplies)
      : linkedPeers;
  const { sends, originalTextByFile } = projectAttachmentSends(
    room,
    [
      ...(resolvedThreadRootEvent ? [resolvedThreadRootEvent] : []),
      ...visibleReplyEvents,
      ...peers,
    ],
    relatedAttachments,
    thread?.timelineSet,
    (event, set) => {
      const id = event.getId()!;
      // Saved text can revise an owner or caption, but cannot validate a loaded media slot.
      const root = id === threadRootId;
      return (
        resolveThreadRevision(
          room,
          id,
          [event, root ? selected?.event : evidence?.preview?.reply?.event],
          undefined,
          root ? room.getUnfilteredTimelineSet?.() : set,
          history
        )?.content ?? {}
      );
    }
  );
  const foldedReplyIds = new Set(originalTextByFile.keys());
  let rootCaptionId = evidence?.preview?.caption?.eventId;
  let rootMemberIds: ReadonlySet<string> | undefined;
  for (const send of sends) {
    if (send.anchor === send.caption) continue;
    const children = send.members.slice(1).map((event) => event.getId()!);
    for (const id of children) foldedReplyIds.add(id);
    if (send.anchor.getId() === threadRootId) {
      rootCaptionId = send.caption?.getId();
      rootMemberIds = new Set(children);
    }
  }
  // A partial listing can prove only the retained caption's membership in the root send.
  if (rootCaptionId && !rootMemberIds) {
    foldedReplyIds.add(rootCaptionId);
    rootMemberIds = new Set([rootCaptionId]);
  }
  const presentation = resolveThreadPresentationSnapshot({
    room,
    threadRootId,
    thread,
    rootEvent: resolvedThreadRootEvent,
    bundledPreviews,
    preferredSummaryInfo: summaryInfo,
    fallbackSummaryInfo,
    rootCaptionId,
    rootMemberIds,
    historyReply,
    page: history,
    relatedReplies: originalTextByFile.size ? { originalTextByFile, peers } : undefined,
    fallbackMessageCount: serverCounted
      ? recordReplyCount
      : Math.max(fallbackMessageCount ?? 0, recordReplyCount ?? 0),
    fallbackParticipantIds,
    exactMessageCount: evidence?.exactReplyCount === undefined ? undefined : recordReplyCount,
    minimumMessageCount: evidence?.replyCount,
    visibleReplyEvents,
    memberDisplayNameCache: context?.memberDisplayNames,
    evidence: { ...evidence?.preview, root: rootRevision },
  });
  if (stats) stats.presentation_ms += performance.now() - presentationStartedAt;
  // The newest reply's sender (the server's bundled reply counts), the loaded repliers, the
  // other known writers, then the root's sender.
  const rootSenderId = resolvedThreadRootEvent?.getSender() ?? evidence?.rootSender;
  const participantIds = collectThreadPeopleIds(undefined, [
    presentation.lastSenderId,
    ...getVisibleThreadParticipantIds(
      thread,
      undefined,
      THREAD_PARTICIPANT_LIMIT,
      visibleReplyEvents
    ),
    ...(fallbackParticipantIds ?? []),
    ...(evidence?.participants ?? []),
    rootSenderId,
  ]).slice(0, THREAD_PARTICIPANT_LIMIT);
  const resolvedScheduledTaskCount = scheduledStatus.scheduledTaskCount;
  const resolvedNextScheduledTs =
    resolvedScheduledTaskCount > 0 ? scheduledStatus.nextScheduledTs : undefined;
  const resolvedCronDescription =
    resolvedScheduledTaskCount > 0 ? scheduledStatus.cronDescription : undefined;
  const liveLastActivityTs =
    getThreadLastActivityTs(room, threadRootId, bundledPreviews?.source) ?? 0;
  const lastActivityTs =
    Math.max(
      liveLastActivityTs,
      ignoreReplyFallback ? 0 : (history?.activity ?? 0),
      evidence?.activity ?? 0,
      getEffectiveThreadRootActivityTs(resolvedThreadRootEvent)
    ) || undefined;
  // An unread root counts toward the room's unread badge, so its thread is unread too.
  let isUnread = evidence?.unread;
  if (isUnread === undefined && currentUserId) {
    if (thread) isUnread = getThreadUnread(thread, currentUserId, context?.receiptLookup);
    if (!isUnread && resolvedThreadRootEvent) {
      if (context) {
        context.mainTimelineReadTs ??= getMainTimelineReadTs(
          room,
          currentUserId,
          context.receiptLookup
        );
      }
      isUnread = isMainTimelineMessageUnread(
        room,
        resolvedThreadRootEvent,
        currentUserId,
        context?.mainTimelineReadTs
      );
    }
  }
  const isStreaming = providedIsStreaming ?? getThreadStreamingState(room, threadRootId);
  const hasPendingSend = getThreadPendingSend(
    resolvedThreadRootEvent,
    visibleReplyEvents,
    pendingReplyEvents
  );
  const hasFailedSend = getThreadFailedSend(
    resolvedThreadRootEvent,
    visibleReplyEvents,
    pendingReplyEvents
  );
  const currentUserParticipated =
    !!currentUserId &&
    currentUserTookPart(currentUserId, thread, resolvedThreadRootEvent, bundledPreviews?.source);

  return {
    roomId: room.roomId,
    threadRootId,
    rootEventId: resolvedThreadRootEvent?.getId(),
    ...(foldedReplyIds.size > 0 && { foldedAttachmentReplies: foldedReplyIds.size }),
    presentation: {
      ...presentation,
      primarySummaryText: getThreadPrimarySummaryText(presentation),
      recentThreadSummaryText:
        presentation.summaryText ??
        presentation.captionSource?.text ??
        (presentation.rootPreviewText &&
          truncateRecentThreadSummaryText(presentation.rootPreviewText)),
      participantIds,
      replyParticipantIds,
      peopleIds: collectThreadPeopleIds(rootSenderId, [
        ...visibleReplyEvents.map(getThreadParticipantSenderId),
        ...(fallbackParticipantIds ?? []),
        presentation.lastSenderId,
        currentUserParticipated ? currentUserId : undefined,
        ...(evidence?.people ?? []),
      ]),
    },
    status: {
      isKnownThreadRoot,
      replyCount: recordReplyCount ?? 0,
      ...getThreadResolutionStatus(threadResolution),
      isUnread: isUnread ?? false,
      isStreaming,
      hasPendingSend,
      hasFailedSend,
      scheduledTaskCount: resolvedScheduledTaskCount,
      nextScheduledTs: resolvedNextScheduledTs,
      cronDescription: resolvedCronDescription,
      lastActivityTs,
    },
    cache:
      cacheCoverage ??
      history?.coverage ??
      buildDefaultThreadCacheCoverage(thread, recordReplyCount),
    absoluteIndex: absoluteIndex ?? 0,
  };
};

export const buildThreadRecordMap = ({
  relatedAttachments,
  retainedAttachmentReplies,
  room,
  threadRootIds,
  threadRootEventMap,
  summaryMap,
  fallbackSummaryMap,
  fallbackReplyCountMap,
  ignoreReplyFallback,
  historyMap,
  fallbackParticipantMap,
  threadResolutionMap,
  currentUserId,
  scheduledStatusMap,
  absoluteIndexMap,
  receiptLookup = { room, targets: new Map() },
  reuse,
}: BuildThreadRecordMapOptions): Map<string, ThreadRecord> => {
  if (receiptLookup.stats) receiptLookup.stats.root_count += threadRootIds.length;
  const retainedByRoot = new Map<string, MatrixEvent[]>();
  if (relatedAttachments?.keys.length) {
    for (const event of retainedAttachmentReplies ?? []) {
      const root = event.threadRootId;
      if (!root || !relatedAttachmentIdentity(event, relatedAttachments.keys)) continue;
      const replies = retainedByRoot.get(root);
      if (replies) replies.push(event);
      else retainedByRoot.set(root, [event]);
    }
  }
  const records = new Map<string, ThreadRecord>();
  const roomSources = getRoomSources(room, relatedAttachments?.keys);
  const builtAt = reuse?.changes.count ?? 0;
  const pass = reuse?.pass;
  const standing = (
    held: ThreadRecord | undefined,
    threadRootId: string,
    options: BuildThreadRecordOptions,
    seenOnDevice: boolean,
    fromBeside: boolean
  ): ThreadRecord | undefined => {
    const heldFrom = held && recordSources.get(held);
    if (
      !reuse ||
      !held ||
      !heldFrom ||
      (fromBeside && pass !== undefined && heldFrom.pass !== pass) ||
      !unchangedSince(reuse.changes, threadRootId, heldFrom.builtAt) ||
      !sameRoomSources(heldFrom.roomSources, roomSources) ||
      heldFrom.seenOnDevice !== seenOnDevice ||
      !sameOptions(heldFrom.options, options)
    ) {
      return undefined;
    }
    // The room's threads trade places with every reply; a thread that only moved keeps its
    // record, with its new place.
    const index = options.absoluteIndex ?? 0;
    if (held.absoluteIndex === index) return held;
    const moved = { ...held, absoluteIndex: index };
    recordSources.set(moved, heldFrom);
    return moved;
  };

  const prevContext = activeBuildContext;
  activeBuildContext = {
    room,
    currentUserId,
    serverListed: roomSources[0],
    memberDisplayNames: new Map(),
    receiptLookup,
  };
  try {
    return withRoomActiveRunsSnapshot(room, () => {
      threadRootIds.forEach((threadRootId) => {
        const options: BuildThreadRecordOptions = {
          relatedAttachments,
          retainedAttachmentReplies: retainedByRoot.get(threadRootId),
          room,
          threadRootId,
          threadRootEvent: threadRootEventMap?.get(threadRootId),
          summaryInfo: summaryMap?.get(threadRootId),
          fallbackSummaryInfo: fallbackSummaryMap?.get(threadRootId),
          ignoreReplyFallback: ignoreReplyFallback?.(threadRootId),
          fallbackReplyCount: fallbackReplyCountMap?.get(threadRootId),
          history: historyMap?.get(threadRootId),
          fallbackParticipantIds: fallbackParticipantMap?.get(threadRootId),
          threadResolution: threadResolutionMap?.get(threadRootId),
          currentUserId,
          scheduledStatus: scheduledStatusMap?.get(threadRootId),
          absoluteIndex: absoluteIndexMap?.get(threadRootId),
        };
        const seenOnDevice =
          currentUserId !== undefined && isSeenThreadRoot(currentUserId, room.roomId, threadRootId);
        let record =
          standing(
            reuse?.previous?.get(threadRootId),
            threadRootId,
            options,
            seenOnDevice,
            false
          ) ??
          standing(reuse?.beside?.get(threadRootId), threadRootId, options, seenOnDevice, true);
        if (!record) {
          record = buildThreadRecord(options);
          if (reuse)
            recordSources.set(record, { options, builtAt, roomSources, seenOnDevice, pass });
        }
        records.set(threadRootId, record);
      });
      return records;
    });
  } finally {
    activeBuildContext = prevContext;
  }
};

/** What a map of unread marks was built from. */
type ThreadUnreadSources = {
  builtAt: number;
  userId: string;
  roomSources: RoomSources;
  threads: ReadonlyMap<string, Thread>;
};

const unreadSources = new WeakMap<ReadonlyMap<string, boolean>, ThreadUnreadSources>();

/**
 * Whether each of `threads` is unread for `userId` (`getThreadUnread`), by root. With `reuse`, the
 * marks of `previous` are kept as `buildThreadRecordMap` keeps records: for the same thread, with
 * no mark in `changes` for it or the room since, for the same reader and the same answers of the
 * room. Only while the listener hears the room (`listened`). A build that changes no mark gives
 * `previous` itself.
 */
export const buildThreadUnreadMap = (
  room: Room,
  threads: readonly Thread[],
  userId: string,
  reuse?: { previous: ReadonlyMap<string, boolean> | undefined; changes: ThreadRecordChanges }
): ReadonlyMap<string, boolean> => {
  const roomSources = getRoomSources(room);
  const previous = reuse?.changes.listened ? reuse.previous : undefined;
  const from = previous && unreadSources.get(previous);
  const keptFrom =
    from && from.userId === userId && sameRoomSources(from.roomSources, roomSources)
      ? from
      : undefined;
  const receiptLookup: RoomReceiptLookup = { room, targets: new Map() };
  const unreads = new Map<string, boolean>();
  const checked = new Map<string, Thread>();
  let changed = false;
  threads.forEach((thread) => {
    checked.set(thread.id, thread);
    const kept = previous?.get(thread.id);
    if (
      reuse &&
      keptFrom &&
      kept !== undefined &&
      keptFrom.threads.get(thread.id) === thread &&
      unchangedSince(reuse.changes, thread.id, keptFrom.builtAt)
    ) {
      unreads.set(thread.id, kept);
      return;
    }
    const unread = getThreadUnread(thread, userId, receiptLookup);
    if (unread !== kept) changed = true;
    unreads.set(thread.id, unread);
  });
  const built = !previous || changed || previous.size !== unreads.size ? unreads : previous;
  if (reuse) {
    unreadSources.set(built, {
      builtAt: reuse.changes.count,
      userId,
      roomSources,
      threads: checked,
    });
  }
  return built;
};
