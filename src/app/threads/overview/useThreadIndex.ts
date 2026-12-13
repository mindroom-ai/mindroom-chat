import type { CrossRoomThreadIndexEntry } from '../cross-room/crossRoomThreadIndex';
import { useAllThreadsCheckpoint } from '../all/useAllThreadsCheckpoint';
import type { ScrollAnchorMemory } from '../../ui/scrollAnchorMemory';
import type { RelatedAttachmentContext } from '../../event-store/timeline/attachmentSendPresentation';
import { useRelatedAttachmentKeys } from '../../plugins/relatedAttachments';
import { useRoomThreadForks } from '../fork/useThreadForks';
import { getHistoryReplies } from '../../event-store/timeline/classicHistoryReplies';
import { useAgentTrustVersion } from '../../matrix/hooks/useAgentTrustVersion';
import { useRoomActiveRuns } from '../../matrix/hooks/useRoomActiveRuns';
import { useRoomBackgroundJobs } from '../../matrix/hooks/useRoomBackgroundJobs';
import {
  indexThreadBackgroundJobs,
  type ThreadBackgroundState,
} from '../../matrix/protocol/threadBackgroundJobs';
import { useCallback, useLayoutEffect, useMemo, useRef } from 'react';
import { usePanePaused } from '../../lib/hooks/usePaneCollapsed';
import type { EventTimeline, MatrixClient, MatrixEvent, Room, Thread } from 'matrix-js-sdk';
import { buildThreadSummaryMap, type ThreadSummaryInfo } from '../../matrix/protocol/threadSummary';
import { getRoomEventThreadOpenTarget } from '../../routes/roomDeepLink';
import {
  buildRoomSurfaceEventEntries,
  getLinkedTimelineEvents,
  isRenderableEvent,
  isVisibleThreadRootEvent,
  type TimelineEventEntry,
} from '../../event-store/timeline/roomTimelineEvents';
import {
  createThreadSortControlSignature,
  collectAvailableRoomTags,
  effectiveIgnoredFilter,
  isRoomThreadOverviewActive,
  needsEncryptedThreadEvidence,
  type StatusCounts,
  type ThreadFilterState,
  type ThreadSortFreezeState,
} from '../../event-store/threads/roomThreadOverviewModel';
import type { RoomViewMode } from '../../navigation/roomViewMode';
import {
  computeThreadRecordStatusCounts,
  countIgnoredThreadRecords,
  getThreadRecordActivityTs,
  computeThreadRecordTagCounts,
  resolveThreadRecordOverviewRootIds,
} from '../../event-store/threads/threadRecordOverview';
import {
  useThreadOverviewCacheHydration,
  useThreadOverviewRelationUpdates,
  type FetchedRelationOverviewUpdateOptions,
} from './threadOverviewCacheHydration';
import { createThreadForMeMatcher } from '../../event-store/threads/threadInvolvement';
import type { ThreadRecord } from '../../event-store/threads/types';
import type { ThreadRecordChanges } from '../../event-store/threads/threadRecord';
import type { ThreadSummaryWriter } from '../../event-store/threads/threadSummaryState';
import {
  buildVisibleThreadParticipantMap,
  buildVisibleThreadReplyCountMap,
} from '../../event-store/threads/threadUtils';
import {
  DIRECT_ROOM_TIMELINE_FILTER_STATE,
  THREAD_OVERVIEW_METADATA_CACHE_LIMIT,
} from '../../event-store/timeline/roomTimelineViewState';
import {
  buildCompactThreadRootData,
  buildCompactZeroReplyRootData,
  type CompactThreadRootData,
  listedThreadRoots,
  mergeCompactThreadRootData,
} from '../../event-store/threads/compactThreadRootData';
import { useScheduledTaskEvents } from '../../schedules/useScheduledTaskEvents';
import { useForceUpdate } from '../../lib/hooks/useForceUpdate';
import { useWorkflowDeadline } from '../cross-room/useWorkflowDeadline';
import { usePinnedEventIds } from '../../event-store/threads/useThreadPinning';
import { usePinnedThreadEvents } from '../usePinnedThreadEvents';
import { mergeThreadWriterIds, useThreadWriters } from '../../event-store/threads/threadWriters';
import { useRoomThreadList } from './useRoomThreadList';
import { isKnownRedactedEventId } from '../../matrix/eventRevision';
import { useRoomStandaloneRoots } from './useRoomStandaloneRoots';
import type { RoomOverviewReuse } from './roomOverviewReuse';
import {
  buildRoomThreadSchedules,
  type ThreadScheduledStatus,
} from '../../event-store/threads/threadScheduledStatus';
import { useThreadOverviewCachedMetadata } from './threadOverviewCacheMetadata';
import { buildThreadIndexRecordMaps, type ThreadIndexRecordMaps } from './threadIndexRecords';
import { isDeepTraceRecording, measureDeepTracePhase } from '../../diagnostics/deepTrace';
import { useThreadTimeNow } from './useThreadTimeNow';
import { useRoomTriggers } from '../../triggers/useRoomTriggers';
import type { RoomSignalProjection } from '../cross-room/useWaitingSignals';
import { useRoomWorkflowOverlay } from '../cross-room/useRoomWorkflowOverlay';
import {
  useRoomIgnoredThreads,
  type IgnoredThreadEntry,
} from '../../preferences/roamingIgnoredThreads';

const EMPTY_MEMORY: ScrollAnchorMemory = new Map();

type ThreadResolutionLike = {
  isResolved: boolean;
  tags: Record<string, unknown> | null;
};

type ThreadIndexOrdering = {
  filteredIds: string[];
  liveOrderedIds: string[];
  displayOrderedIds: string[];
};

const EMPTY_RECORD_MAPS: ThreadIndexRecordMaps = {
  normalThreadRecordMap: new Map(),
  compactThreadRecordMap: new Map(),
};
const EMPTY_ROOT_DATA = {
  ids: [] as string[],
  indexMap: new Map<string, number>(),
  eventMap: new Map<string, MatrixEvent>(),
};
type WarmThreadIndexEntry = {
  room: Room;
  key: string;
  freeze: ThreadSortFreezeState | null;
  ignored: Set<string>;
  roomIgnored: Readonly<Record<string, IgnoredThreadEntry>>;
  relatedAttachmentForksByThread: ReturnType<typeof useRoomThreadForks>;
  result: Omit<
    UseThreadIndexResult,
    | 'onViewport'
    | 'standaloneRoots'
    | 'threadListLoading'
    | 'threadListReady'
    | 'threadListSettled'
    | 'pinnedEventIds'
    | 'relatedAttachments'
    | 'triggersReady'
    | 'triggersFetching'
    | 'refreshRoomThreadList'
    | 'applyThreadOverviewRelationEvents'
  >;
};
let lastWarmThreadIndex: WarmThreadIndexEntry | null = null;
const sameSet = (a: Set<string>, b: Set<string>) =>
  a === b || (a.size === b.size && [...a].every((id) => b.has(id)));

const EMPTY_ORDERING: ThreadIndexOrdering = {
  filteredIds: [],
  liveOrderedIds: [],
  displayOrderedIds: [],
};

export type ThreadIndexSnapshot = {
  showCompactRoomView: boolean;
  normalThreadRecordMap: Map<string, ThreadRecord>;
  compactThreadRecordMap: Map<string, ThreadRecord>;
  threadRecordMap: Map<string, ThreadRecord>;
  normalOverviewOrdering: ThreadIndexOrdering;
  compactOverviewOrdering: ThreadIndexOrdering;
  focusedRoomOverviewBypass: boolean;
  effectiveThreadFilterState: ThreadFilterState;
  roomThreadFilterActive: boolean;
  roomOverviewOrderActive: boolean;
  activeLiveOverviewThreadRootIds: string[];
  overviewThreadRootIds: string[];
  statusCounts: StatusCounts;
  ignoredCount: number;
  totalThreadCount: number;
  tagCounts: Record<string, number>;
  searchQuery: string;
  threadSortControlSignature: string;
};

export type UseThreadIndexResult = ThreadIndexSnapshot & {
  /** Frozen with the records so paused sections read the same visit’s detached events. */
  compactSignals?: RoomSignalProjection;
  relatedAttachments?: RelatedAttachmentContext;
  roomSurfaceEventEntries: TimelineEventEntry[];
  visibleThreadRootData: CompactThreadRootData;
  compactThreadRootData: CompactThreadRootData;
  onViewport?: ReturnType<typeof useAllThreadsCheckpoint>['onViewport'];
  standaloneRoots: ReturnType<typeof useRoomStandaloneRoots>;
  threadReplyCountMap: Map<string, number>;
  threadParticipantMap: Map<string, string[]>;
  threadSummaryInfoMap: Map<string, ThreadSummaryInfo>;
  scheduledStatusMap: Map<string, ThreadScheduledStatus>;
  availableRoomTags: string[];
  roomThreadListThreads: Thread[];
  /** Cleanup's list prerequisite: no server list is used, or every page loaded successfully. */
  threadListReady: boolean;
  /**
   * The room's thread list is on, loaded, and not loading again, so its counts change by new
   * events from here on, not page by page. False while the list is off (Threads view, natural
   * order, no filter), whose counts grow as history loads, including the render that turns it off,
   * which still reads the list's last load.
   */
  threadListSettled: boolean;
  threadListLoading: boolean;
  refreshRoomThreadList: () => Promise<void>;
  applyThreadOverviewRelationEvents: (options: FetchedRelationOverviewUpdateOptions) => void;
  /** The time the list was filtered at, renewed when a snooze ends (Compact's sections use it). */
  snoozeNow: number;
  /** Each thread's live background jobs and approvals, as the jobs bar lists them. */
  threadBackgroundStates: ReadonlyMap<string, ThreadBackgroundState>;
  pinnedEventIds: readonly string[];
  /** Whether room triggers have loaded, or the room is unjoined or has no MindRoom server. */
  triggersReady: boolean;
  /** Whether the applicable trigger query is in flight, even if cached rows can still be shown. */
  triggersFetching: boolean;
};

export type ResolveThreadIndexSnapshotOptions = {
  room: Room;
  isAgentDm?: boolean;
  pinnedThreadRootIds?: string[];
  threadId: string | undefined;
  compactViewRequested: boolean;
  visibleThreadRootIds: string[];
  compactThreadRootIds: string[];
  canPageCheckpoint?: boolean;
  projectedEntries?: ReadonlyMap<string, CrossRoomThreadIndexEntry>;
  compactThreadRootEventMap?: ReadonlyMap<string, MatrixEvent>;
  normalThreadRecordMap: Map<string, ThreadRecord>;
  compactThreadRecordMap: Map<string, ThreadRecord>;
  threadFilterState: ThreadFilterState;
  fallbackThreadFilterState: ThreadFilterState;
  threadSortFreezeState: ThreadSortFreezeState | null;
  threadSortControlSignature: string;
  focusedRoomOverviewRequested: boolean;
  focusedRoomOverviewRootId: string | undefined;
  /** The clock the snoozed filter reads. */
  now?: number;
};

/**
 * The overview's rows (`entries`) and before them the roots of the room's listed threads they lack
 * that `isShown` takes: older than the loaded history, so first, oldest first.
 */
export const withListedThreadRoots = (
  entries: TimelineEventEntry[],
  room: Room,
  threads: Thread[],
  isShown: (rootEvent: MatrixEvent) => boolean
): TimelineEventEntry[] => {
  const known = new Set(entries.map(({ event }) => event.getId() ?? ''));
  const listed = listedThreadRoots(room, threads, known)
    .flatMap(({ rootEvent }) => (rootEvent && isShown(rootEvent) ? [rootEvent] : []))
    .sort((a, b) => a.getTs() - b.getTs());
  return [
    ...listed.map((event, index) => ({ event, absoluteIndex: index - listed.length })),
    ...entries,
  ];
};

/** New pages add older roots without renumbering the roots already shown. */
export const withStandaloneThreadRoots = (
  entries: TimelineEventEntry[],
  room: Room,
  pins: readonly MatrixEvent[],
  roots: readonly MatrixEvent[],
  isShown: (event: MatrixEvent) => boolean
): TimelineEventEntry[] => {
  const seen = new Set(entries.map(({ event }) => event.getId()));
  const detached: TimelineEventEntry[] = [];
  [...pins, ...roots].forEach((root, rank) => {
    const id = root.getId();
    if (!id || seen.has(id) || isKnownRedactedEventId(room, id)) return;
    seen.add(id);
    const event = room.findEventById(id) ?? root;
    if (isShown(event)) detached.push({ event, absoluteIndex: -(rank + 1) });
  });
  return [...detached, ...entries];
};

export const resolveFocusedRoomOverviewRootId = ({
  eventId,
  room,
  roomThreads = [],
  threadResolutionMap,
  threadReplyCountMap,
}: {
  eventId: string;
  room: Room;
  roomThreads?: Array<Pick<Thread, 'id' | 'rootEvent'>>;
  threadResolutionMap: Map<string, { isResolved: boolean }>;
  threadReplyCountMap?: Map<string, number>;
}): string | undefined => {
  const threadTarget = getRoomEventThreadOpenTarget({
    eventId,
    room,
    roomThreads,
  });
  if (threadTarget?.threadId) return threadTarget.threadId;

  const targetEvent =
    room.findEventById(eventId) ?? roomThreads.find((thread) => thread.id === eventId)?.rootEvent;
  if (
    targetEvent &&
    isVisibleThreadRootEvent(targetEvent, room, threadResolutionMap, threadReplyCountMap)
  ) {
    return eventId;
  }

  return undefined;
};

export const resolveThreadIndexSnapshot = ({
  room,
  isAgentDm = false,
  pinnedThreadRootIds,
  threadId,
  compactViewRequested,
  visibleThreadRootIds,
  compactThreadRootIds,
  canPageCheckpoint = false,
  compactThreadRootEventMap,
  projectedEntries,
  normalThreadRecordMap,
  compactThreadRecordMap,
  threadFilterState,
  fallbackThreadFilterState,
  threadSortFreezeState,
  threadSortControlSignature,
  focusedRoomOverviewRequested,
  focusedRoomOverviewRootId,
  now = Date.now(),
}: ResolveThreadIndexSnapshotOptions): ThreadIndexSnapshot => {
  const isForUser =
    !threadId && threadFilterState.forMe
      ? createThreadForMeMatcher(room, undefined, compactThreadRootEventMap)
      : undefined;
  const agentContext = { viewerUserId: room.myUserId, isAgentDm, room };
  const searchQuery = threadFilterState.freeText;
  const overviewOptions = {
    threadFilterState,
    searchQuery,
    displayName: (id: string) => room.getMember?.(id)?.name,
    isForUser,
    agentContext,
    threadSortFreezeState,
    threadSortControlSignature,
    now,
  };
  // The first saved page can contain only ignored senders. Keep the end gesture available.
  const showCompactRoomView =
    compactViewRequested && (compactThreadRootIds.length > 0 || canPageCheckpoint);
  const threadRecordMap = showCompactRoomView ? compactThreadRecordMap : normalThreadRecordMap;
  const normalOverviewOrdering = threadId
    ? EMPTY_ORDERING
    : resolveThreadRecordOverviewRootIds({
        ...overviewOptions,
        threadRootIds: visibleThreadRootIds,
        recordMap: normalThreadRecordMap,
      });

  const focusedRoomOverviewBypass =
    focusedRoomOverviewRequested &&
    (!focusedRoomOverviewRootId ||
      !normalOverviewOrdering.filteredIds.includes(focusedRoomOverviewRootId));
  const effectiveThreadFilterState = focusedRoomOverviewBypass
    ? fallbackThreadFilterState
    : threadFilterState;
  const roomThreadFilterRequested =
    isRoomThreadOverviewActive(threadId, threadFilterState) || focusedRoomOverviewRequested;
  const roomThreadFilterActive = roomThreadFilterRequested && !focusedRoomOverviewBypass;
  const compactOverviewOrdering =
    threadId || !compactViewRequested
      ? normalOverviewOrdering
      : resolveThreadRecordOverviewRootIds({
          ...overviewOptions,
          isForUser:
            isForUser && ((id: string) => projectedEntries?.get(id)?.isForUser ?? isForUser(id)),
          threadRootIds: compactThreadRootIds,
          pinnedThreadRootIds,
          recordMap: compactThreadRecordMap,
        });
  const roomOverviewOrderActive = roomThreadFilterActive || showCompactRoomView;
  const activeLiveOverviewThreadRootIds = showCompactRoomView
    ? compactOverviewOrdering.liveOrderedIds
    : normalOverviewOrdering.liveOrderedIds;
  const overviewThreadRootIds = showCompactRoomView
    ? compactOverviewOrdering.displayOrderedIds
    : roomThreadFilterActive
      ? normalOverviewOrdering.displayOrderedIds
      : [];
  const rootIds = showCompactRoomView ? compactThreadRootIds : visibleThreadRootIds;
  const ignoredCount = countIgnoredThreadRecords(rootIds, threadRecordMap);
  const countThreadRootIds =
    ignoredCount > 0 && effectiveIgnoredFilter(threadFilterState) === 'exclude'
      ? rootIds.filter((id) => !threadRecordMap.get(id)?.status.isIgnored)
      : rootIds;

  return {
    showCompactRoomView,
    normalThreadRecordMap,
    compactThreadRecordMap,
    threadRecordMap,
    normalOverviewOrdering,
    compactOverviewOrdering,
    focusedRoomOverviewBypass,
    effectiveThreadFilterState,
    roomThreadFilterActive,
    roomOverviewOrderActive,
    activeLiveOverviewThreadRootIds,
    overviewThreadRootIds,
    ignoredCount,
    totalThreadCount: countThreadRootIds.length,
    statusCounts: computeThreadRecordStatusCounts(countThreadRootIds, threadRecordMap, now),
    tagCounts: computeThreadRecordTagCounts(countThreadRootIds, threadRecordMap),
    searchQuery,
    threadSortControlSignature,
  };
};

export type UseThreadIndexOptions = {
  room: Room;
  isAgentDm?: boolean;
  roomOverviewReuse?: RoomOverviewReuse;
  scrollMemory?: ScrollAnchorMemory;
  uncommittedBackPeek?: boolean;
  threadId: string | undefined;
  eventId: string | undefined;
  focusEventInRoom?: boolean;
  focusedRoomOverviewRequested: boolean;
  compactViewRequested: boolean;
  effectiveViewMode: RoomViewMode;
  linkedTimelines: EventTimeline[];
  renderableEventEntries: TimelineEventEntry[];
  ignoredUsersSet: Set<string>;
  readonly hideMembershipEvents: boolean;
  readonly hideNickAvatarEvents: boolean;
  readonly showHiddenEvents: boolean;
  summaryMap: ReadonlyMap<string, ThreadSummaryInfo>;
  threadResolutionMap: Map<string, ThreadResolutionLike>;
  currentUserId: string | undefined;
  requestedThreadFilterState: ThreadFilterState;
  threadSortFreezeState: ThreadSortFreezeState | null;
  overviewRefreshCounter: number;
  /** What each count of `overviewRefreshCounter` may have changed (`ThreadRecordChanges`). */
  overviewChanges: ThreadRecordChanges;
  sessionId: string;
  mx: MatrixClient;
  onStoreThreadSummary: ThreadSummaryWriter;
};

export const useThreadIndex = ({
  room,
  isAgentDm = false,
  roomOverviewReuse,
  scrollMemory = EMPTY_MEMORY,
  uncommittedBackPeek = false,
  threadId,
  eventId,
  focusEventInRoom,
  focusedRoomOverviewRequested,
  compactViewRequested,
  effectiveViewMode,
  linkedTimelines,
  renderableEventEntries,
  ignoredUsersSet,
  showHiddenEvents,
  hideMembershipEvents,
  hideNickAvatarEvents,
  summaryMap,
  threadResolutionMap,
  currentUserId,
  requestedThreadFilterState,
  threadSortFreezeState,
  overviewRefreshCounter,
  overviewChanges,
  sessionId,
  mx,
  onStoreThreadSummary,
}: UseThreadIndexOptions): UseThreadIndexResult => {
  const paused = usePanePaused() || uncommittedBackPeek;
  const trustVersion = useAgentTrustVersion(room.roomId);
  const roomIgnored = useRoomIgnoredThreads(room.roomId);
  const threadSortControlSignature = useMemo(
    () =>
      createThreadSortControlSignature({
        state: requestedThreadFilterState,
        viewMode: effectiveViewMode,
      }),
    [requestedThreadFilterState, effectiveViewMode]
  );
  const relatedAttachmentKeys = useRelatedAttachmentKeys();
  const relatedAttachmentForksByThread = useRoomThreadForks(
    room,
    mx,
    relatedAttachmentKeys.length > 0 && !threadId
  );
  const cachedMetadata = useThreadOverviewCachedMetadata(room, sessionId);
  const { generation, roomGeneration } = cachedMetadata.lease;
  const warmKey = `${sessionId}\0${generation}\0${roomGeneration}\0${
    currentUserId ?? ''
  }\0${compactViewRequested}\0${isAgentDm}\0${trustVersion}\0${threadSortControlSignature}\0${
    requestedThreadFilterState.unsupportedQuery
  }\0${showHiddenEvents}\0${hideMembershipEvents}\0${hideNickAvatarEvents}\0${JSON.stringify(relatedAttachmentKeys)}`;
  const bypassWarmPeek = focusedRoomOverviewRequested || Boolean(focusEventInRoom && eventId);
  const cachedWarm =
    paused && !threadId && !bypassWarmPeek && lastWarmThreadIndex?.room === room
      ? lastWarmThreadIndex
      : undefined;
  const warmPeek =
    cachedWarm &&
    cachedWarm.key === warmKey &&
    cachedWarm.freeze === threadSortFreezeState &&
    cachedWarm.roomIgnored === roomIgnored &&
    cachedWarm.relatedAttachmentForksByThread === relatedAttachmentForksByThread &&
    sameSet(cachedWarm.ignored, ignoredUsersSet)
      ? cachedWarm.result
      : undefined;
  const skipBuild = Boolean(threadId || warmPeek);
  const loadedTimelineEvents = useMemo(() => {
    if (skipBuild) return [] as MatrixEvent[];
    return getLinkedTimelineEvents(linkedTimelines);
  }, [skipBuild, linkedTimelines]);
  const retainedAttachmentReplies = useMemo(() => {
    // Retained replies can arrive on the same timeline chain and only repaint its row projection.
    void renderableEventEntries;
    return !skipBuild && relatedAttachmentKeys.length
      ? getHistoryReplies(linkedTimelines)
      : undefined;
  }, [linkedTimelines, relatedAttachmentKeys, renderableEventEntries, skipBuild]);
  const threadReplyCountMap = useMemo(() => {
    void trustVersion;
    return skipBuild
      ? new Map<string, number>()
      : buildVisibleThreadReplyCountMap(loadedTimelineEvents, room);
  }, [skipBuild, loadedTimelineEvents, room, trustVersion]);
  const relatedAttachments = useMemo<RelatedAttachmentContext | undefined>(
    () =>
      relatedAttachmentKeys.length
        ? {
            keys: relatedAttachmentKeys,
            forksByThread: relatedAttachmentForksByThread,
          }
        : undefined,
    [relatedAttachmentKeys, relatedAttachmentForksByThread]
  );
  const threadWriters = useThreadWriters(room);
  const threadParticipantMap = useMemo(() => {
    void trustVersion;
    return skipBuild
      ? new Map<string, string[]>()
      : mergeThreadWriterIds(
          buildVisibleThreadParticipantMap(loadedTimelineEvents, Infinity, room),
          threadWriters
        );
  }, [skipBuild, loadedTimelineEvents, room, threadWriters, trustVersion]);
  const threadSummaryInfoMap = useMemo(
    () =>
      skipBuild
        ? new Map<string, ThreadSummaryInfo>()
        : buildThreadSummaryMap(loadedTimelineEvents),
    [skipBuild, loadedTimelineEvents]
  );
  const scheduledTaskEvents = useScheduledTaskEvents(room);
  const [scheduleVersion, wakeScheduleExpiry] = useForceUpdate();
  const { statusMap: scheduledStatusMap, nextExpiryTs } = useMemo(() => {
    void scheduleVersion;
    return skipBuild
      ? { statusMap: new Map<string, ThreadScheduledStatus>(), nextExpiryTs: undefined }
      : buildRoomThreadSchedules(scheduledTaskEvents);
  }, [skipBuild, scheduledTaskEvents, scheduleVersion]);
  useWorkflowDeadline(wakeScheduleExpiry, nextExpiryTs);
  const availableRoomTags = useMemo(
    () => (warmPeek ? warmPeek.availableRoomTags : collectAvailableRoomTags(threadResolutionMap)),
    [warmPeek, threadResolutionMap]
  );
  // The Threads view lists the room's threads as Compact does: those of the room's thread list
  // too, not only those whose roots the loaded history holds, which pages of history full of
  // replies and edits brought in a few at a time.
  const threadsViewListed =
    !compactViewRequested && isRoomThreadOverviewActive(threadId, requestedThreadFilterState);
  const listEnabled = compactViewRequested || threadsViewListed;
  const {
    threads: roomThreadListThreads,
    loading: roomThreadListLoading,
    loadedSuccessfully: roomThreadListLoadedSuccessfully,
    fullyLoaded: roomThreadListFullyLoaded,
    retry: refreshRoomThreadList,
  } = useRoomThreadList(
    room,
    listEnabled,
    overviewChanges,
    overviewRefreshCounter,
    paused,
    Boolean(warmPeek),
    threadId ? undefined : roomOverviewReuse?.reuseCacheRef
  );
  const threadListLoadedSuccessfully = listEnabled && roomThreadListLoadedSuccessfully;
  const isRenderableRoot = useCallback(
    (rootEvent: MatrixEvent) => {
      void trustVersion;
      return isRenderableEvent(
        rootEvent,
        room,
        undefined,
        ignoredUsersSet,
        showHiddenEvents,
        hideMembershipEvents,
        hideNickAvatarEvents
      );
    },
    [
      room,
      ignoredUsersSet,
      showHiddenEvents,
      hideMembershipEvents,
      hideNickAvatarEvents,
      trustVersion,
    ]
  );
  const roomSurfaceEventEntries = useMemo(() => {
    if (warmPeek) return [] as TimelineEventEntry[];
    // Mutable SDK/event metadata can change without changing the timeline array identity.
    void overviewRefreshCounter;
    void trustVersion;
    if (threadId) return renderableEventEntries;
    const entries = buildRoomSurfaceEventEntries({
      renderableEventEntries,
      linkedTimelines,
      room,
      ignoredUsersSet,
      showHiddenEvents,
      hideMembershipEvents,
      hideNickAvatarEvents,
      threadReplyCountMap,
      threadResolutionMap,
    });
    if (!threadsViewListed) return entries;
    return withListedThreadRoots(entries, room, roomThreadListThreads, isRenderableRoot);
  }, [
    warmPeek,
    threadId,
    renderableEventEntries,
    linkedTimelines,
    room,
    ignoredUsersSet,
    showHiddenEvents,
    hideMembershipEvents,
    hideNickAvatarEvents,
    threadReplyCountMap,
    threadResolutionMap,
    overviewRefreshCounter,
    threadsViewListed,
    roomThreadListThreads,
    isRenderableRoot,
    trustVersion,
  ]);
  const visibleThreadRootData = useMemo(() => {
    void trustVersion;
    if (warmPeek) return EMPTY_ROOT_DATA;
    const ids: string[] = [];
    const indexMap = new Map<string, number>();
    const eventMap = new Map<string, MatrixEvent>();
    roomSurfaceEventEntries.forEach(({ event, absoluteIndex }) => {
      const evtId = event.getId();
      if (!evtId) return;
      if (isVisibleThreadRootEvent(event, room, threadResolutionMap, threadReplyCountMap)) {
        ids.push(evtId);
        indexMap.set(evtId, absoluteIndex);
        eventMap.set(evtId, event);
      }
    });
    return { ids, indexMap, eventMap };
  }, [
    warmPeek,
    roomSurfaceEventEntries,
    room,
    threadResolutionMap,
    threadReplyCountMap,
    trustVersion,
  ]);
  const pinnedEventIds = usePinnedEventIds(room);
  const attachmentPins = relatedAttachmentKeys.length ? pinnedEventIds : undefined;
  const compactDiscovery = compactViewRequested && !threadId && !paused;
  const pinnedThreadEvents = usePinnedThreadEvents(room, compactDiscovery);
  const standalone = useRoomStandaloneRoots(room, compactDiscovery);
  const compactRoomSurfaceEntries = useMemo(
    () =>
      !compactViewRequested
        ? roomSurfaceEventEntries
        : warmPeek
          ? []
          : withStandaloneThreadRoots(
              roomSurfaceEventEntries,
              room,
              pinnedThreadEvents,
              standalone.standaloneRoots,
              isRenderableRoot
            ),
    [
      compactViewRequested,
      warmPeek,
      pinnedThreadEvents,
      standalone.standaloneRoots,
      room,
      roomSurfaceEventEntries,
      isRenderableRoot,
    ]
  );
  const compactThreadRootData = useMemo(() => {
    void trustVersion;
    if (skipBuild || !compactViewRequested) return visibleThreadRootData;

    const baseCompactThreadRootData = buildCompactThreadRootData({
      room,
      visibleIds: visibleThreadRootData.ids,
      visibleIndexMap: visibleThreadRootData.indexMap,
      visibleEventMap: visibleThreadRootData.eventMap,
      threads: roomThreadListThreads,
    });
    // Opening a detached root can create an empty SDK Thread. Keep the standalone card
    // until the real-thread builder can supply it instead.
    const knownRealThreadRootIds = new Set(
      baseCompactThreadRootData.ids.filter((id) => !visibleThreadRootData.indexMap.has(id))
    );
    visibleThreadRootData.ids.forEach((rootId) => {
      if (room.getThread(rootId) || (threadReplyCountMap.get(rootId) ?? 0) > 0) {
        knownRealThreadRootIds.add(rootId);
      }
    });
    const compactZeroReplyRootData = buildCompactZeroReplyRootData({
      room,
      roomSurfaceEntries: compactRoomSurfaceEntries,
      knownThreadRootIds: knownRealThreadRootIds,
    });

    return mergeCompactThreadRootData(baseCompactThreadRootData, compactZeroReplyRootData);
  }, [
    skipBuild,
    compactViewRequested,
    room,
    compactRoomSurfaceEntries,
    visibleThreadRootData,
    roomThreadListThreads,
    threadReplyCountMap,
    trustVersion,
  ]);

  const compactThreadRootEventMap = compactThreadRootData.eventMap;
  const { jobs } = useRoomBackgroundJobs(room);
  const { triggers: roomTriggers, triggersReady, triggersFetching } = useRoomTriggers(room);
  const jobStates = useMemo(
    () => (warmPeek ? warmPeek.threadBackgroundStates : indexThreadBackgroundJobs(jobs)),
    [warmPeek, jobs]
  );
  const { threads: activeRunThreads } = useRoomActiveRuns(room);
  // Keep base records only: live overlays never become reuse inputs.
  const reuseCacheRef = roomOverviewReuse?.reuseCacheRef;
  const builtRecordMapsRef = useRef(threadId ? undefined : reuseCacheRef?.current.baseRecordMaps);
  const baseRecordMaps = useMemo(() => {
    if (warmPeek) return EMPTY_RECORD_MAPS;
    // Hydration and trust changes can affect records without changing any input maps.
    void attachmentPins;
    void overviewRefreshCounter;
    void trustVersion;
    const stats = isDeepTraceRecording()
      ? {
          root_count: 0,
          receipt_ms: 0,
          presentation_ms: 0,
          receipt_lookups: 0,
          receipt_cache_hits: 0,
        }
      : undefined;
    const build = () =>
      buildThreadIndexRecordMaps({
        threadId,
        compactViewRequested,
        room,
        visibleThreadRootData,
        compactThreadRootData,
        summaryMap,
        fallbackSummaryMap: threadSummaryInfoMap,
        fallbackReplyCountMap: threadReplyCountMap,
        cachedMetadata,
        fallbackParticipantMap: threadParticipantMap,
        threadResolutionMap,
        currentUserId,
        scheduledStatusMap,
        relatedAttachments,
        retainedAttachmentReplies,
        previous: builtRecordMapsRef.current,
        changes: overviewChanges,
        stats,
      });
    const built = measureDeepTracePhase('roomOverview.threadIndex', build, stats);
    // An open thread has no records, so nothing is kept from before it.
    builtRecordMapsRef.current = built;
    return built;
  }, [
    warmPeek,
    trustVersion,
    threadId,
    compactViewRequested,
    room,
    visibleThreadRootData,
    compactThreadRootData,
    summaryMap,
    threadSummaryInfoMap,
    threadReplyCountMap,
    cachedMetadata,
    threadParticipantMap,
    threadResolutionMap,
    currentUserId,
    scheduledStatusMap,
    relatedAttachments,
    retainedAttachmentReplies,
    attachmentPins,
    overviewRefreshCounter,
    overviewChanges,
  ]);
  useLayoutEffect(() => {
    if (reuseCacheRef && !paused && !threadId)
      reuseCacheRef.current.baseRecordMaps = baseRecordMaps;
  }, [reuseCacheRef, paused, threadId, baseRecordMaps]);
  // Keep reusable room inputs separate. Saved cards neither manufacture timeline events
  // nor count as real roots for cleanup, metadata adoption or downloaded coverage.
  const roomById = useMemo(() => new Map([[room.roomId, room]]), [room]);
  const { rows: history } = cachedMetadata;
  const { threads: revisions } = overviewChanges;
  const compact = useMemo(
    () => ({
      records: baseRecordMaps.compactThreadRecordMap,
      history,
      summaries: summaryMap,
      revisions,
      resolutions: threadResolutionMap,
      schedules: scheduledStatusMap,
    }),
    [baseRecordMaps, history, summaryMap, revisions, threadResolutionMap, scheduledStatusMap]
  );
  const needsEvidence = needsEncryptedThreadEvidence(requestedThreadFilterState);
  const searchRoomIds = useMemo(
    () => (needsEvidence ? new Set([room.roomId]) : undefined),
    [needsEvidence, room]
  );
  const checkpoint = useAllThreadsCheckpoint({
    mx,
    roomById,
    compact,
    paused,
    global: compactViewRequested && !threadId ? false : undefined,
    scopeKey: room.roomId,
    scrollMemory,
    searchRoomIds,
    roomsVersion: { metadata: trustVersion + overviewChanges.room },
  });
  const projected = useMemo(() => {
    const base = compact.records;
    if (!checkpoint.entries.length) return { records: base, ids: compactThreadRootData.ids };
    const records = new Map(base);
    const entries = new Map<string, CrossRoomThreadIndexEntry>();
    for (const entry of checkpoint.entries) {
      const { threadRootId: id, rootSenderId } = entry;
      if (rootSenderId && ignoredUsersSet.has(rootSenderId)) continue;
      records.set(id, entry.threadRecord);
      entries.set(id, entry);
    }
    return { records, ids: [...records.keys()], signals: { entries, roots: checkpoint.roots } };
  }, [compact, compactThreadRootData, checkpoint.entries, checkpoint.roots, ignoredUsersSet]);
  const { records, compactRecords, snoozeNow } = useRoomWorkflowOverlay({
    room,
    mx,
    userId: currentUserId,
    records: baseRecordMaps.normalThreadRecordMap,
    compactRecords: projected.records,
    projected: projected.signals,
    triggers: roomTriggers,
    roomIgnored,
    activeRunThreads,
    jobStates,
    refreshVersion: overviewRefreshCounter,
    disabled: Boolean(warmPeek),
  });
  const normalThreadRecordMap = warmPeek?.normalThreadRecordMap ?? records;
  const compactThreadRecordMap = warmPeek?.compactThreadRecordMap ?? compactRecords;
  const focusedRoomOverviewRootId = useMemo(() => {
    void trustVersion;
    return focusedRoomOverviewRequested && eventId
      ? resolveFocusedRoomOverviewRootId({
          eventId,
          room,
          roomThreads: roomThreadListThreads,
          threadResolutionMap,
          threadReplyCountMap,
        })
      : undefined;
  }, [
    eventId,
    threadReplyCountMap,
    focusedRoomOverviewRequested,
    room,
    roomThreadListThreads,
    threadResolutionMap,
    trustVersion,
  ]);

  const time = requestedThreadFilterState.time;
  const hasTime = time !== undefined;
  const timeRecordMap =
    compactViewRequested && projected.ids.length > 0
      ? compactThreadRecordMap
      : normalThreadRecordMap;
  const timeActivity = useMemo(
    () => (hasTime && !paused ? Array.from(timeRecordMap.values(), getThreadRecordActivityTs) : []),
    [hasTime, paused, timeRecordMap]
  );
  const timeNow = useThreadTimeNow(time, timeActivity, paused);

  const canPageCheckpoint = !paused && !eventId && checkpoint.hasMore;
  const snapshot = useMemo<ThreadIndexSnapshot>(() => {
    void trustVersion;
    return (
      warmPeek ??
      resolveThreadIndexSnapshot({
        room,
        isAgentDm,
        pinnedThreadRootIds: [...pinnedEventIds].reverse(),
        threadId,
        compactViewRequested,
        visibleThreadRootIds: visibleThreadRootData.ids,
        compactThreadRootIds: projected.ids,
        canPageCheckpoint,
        projectedEntries: projected.signals?.entries,
        compactThreadRootEventMap,
        normalThreadRecordMap,
        compactThreadRecordMap,
        threadFilterState: requestedThreadFilterState,
        fallbackThreadFilterState: DIRECT_ROOM_TIMELINE_FILTER_STATE,
        threadSortFreezeState,
        threadSortControlSignature,
        focusedRoomOverviewRequested,
        focusedRoomOverviewRootId,
        now: Math.max(snoozeNow, timeNow),
      })
    );
  }, [
    warmPeek,
    trustVersion,
    room,
    isAgentDm,
    pinnedEventIds,
    threadId,
    compactViewRequested,
    visibleThreadRootData.ids,
    canPageCheckpoint,
    projected,
    compactThreadRootEventMap,
    normalThreadRecordMap,
    compactThreadRecordMap,
    requestedThreadFilterState,
    threadSortFreezeState,
    threadSortControlSignature,
    focusedRoomOverviewRequested,
    focusedRoomOverviewRootId,
    snoozeNow,
    timeNow,
  ]);

  const data: WarmThreadIndexEntry['result'] = warmPeek ?? {
    ...snapshot,
    compactSignals: projected.signals,
    roomSurfaceEventEntries,
    visibleThreadRootData,
    compactThreadRootData,
    threadReplyCountMap,
    threadParticipantMap,
    threadSummaryInfoMap,
    scheduledStatusMap,
    availableRoomTags,
    roomThreadListThreads,
    snoozeNow,
    threadBackgroundStates: jobStates,
  };

  useThreadOverviewCacheHydration({
    paused,
    threadId,
    overviewThreadRootIds: data.overviewThreadRootIds,
    overviewThreadMetadataCacheLimit: THREAD_OVERVIEW_METADATA_CACHE_LIMIT,
    room,
    sessionId,
    mx,
    showCompactRoomView: data.showCompactRoomView,
    threadRecordMap: data.threadRecordMap,
    projected: projected.signals,
    cachedMetadata,
    onStoreThreadSummary,
  });

  const applyThreadOverviewRelationEvents = useThreadOverviewRelationUpdates({
    projected: projected.signals,
    sessionId,
    threadId,
    cachedMetadata,
    onStoreThreadSummary,
  });
  useLayoutEffect(() => {
    if (paused || threadId || focusedRoomOverviewRequested) return;
    lastWarmThreadIndex = {
      room,
      key: warmKey,
      freeze: threadSortFreezeState,
      ignored: ignoredUsersSet,
      roomIgnored,
      relatedAttachmentForksByThread,
      result: data,
    };
  });

  return {
    ...data,
    relatedAttachments,
    // A frozen index does not prove the server list finished paging.
    threadListLoading: roomThreadListLoading,
    threadListReady:
      !listEnabled || (roomThreadListLoadedSuccessfully && roomThreadListFullyLoaded),
    threadListSettled: threadListLoadedSuccessfully && !roomThreadListLoading,
    pinnedEventIds,
    triggersReady,
    triggersFetching,
    refreshRoomThreadList,
    applyThreadOverviewRelationEvents,
    onViewport: checkpoint.onViewport,
    standaloneRoots: checkpoint.hasMore
      ? {
          ...standalone,
          hasMore: true,
          loadMore: async () => {
            // Each end approach can advance both cursors, even if the saved page is all duplicates.
            await Promise.allSettled([standalone.loadMore(), checkpoint.loadMore()]);
          },
        }
      : standalone,
  };
};
