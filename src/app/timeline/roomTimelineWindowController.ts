import type { ThreadSessionSnapshot } from '../threads/open/threadSessionTypes';
import { useMemo } from 'react';
import { hasLoadedFirstThreadPage } from '../event-store/sdk/threadBootstrapSdk';
import {
  confirmedSdkThreadReplyCount,
  reconcileThreadReplyCount,
} from '../matrix/client/threadReplyCounts';
import {
  getAuthoritativeCachedThreadReplyCount,
  resolveExpectedThreadReplyCount,
} from '../event-store/cache/threadCacheSnapshot';
import type { MatrixEvent, Room, Thread } from 'matrix-js-sdk';
import {
  resolveTimelineWindow,
  getLinkedTimelinesEventAbsoluteIndex,
  type Timeline,
} from '../event-store/timeline/timelinePagination';
import type { TimelineEventEntry } from '../event-store/timeline/roomTimelineEvents';
import {
  effectiveIgnoredFilter,
  type ThreadFilterState,
} from '../event-store/threads/roomThreadOverviewModel';
import type { ThreadRecord } from '../event-store/threads/types';
import { getCurrentThreadIgnoreEntry } from '../event-store/threads/threadIgnoreLookup';
import { useRoomIgnoredThreads } from '../preferences/roamingIgnoredThreads';
import { getRoomEventThreadOpenTarget } from '../routes/roomDeepLink';
import { resolveOrderedRoomOverviewEvents } from '../threads/threadRoomFocus';
import {
  getEventEntryIndex,
  getNextRenderableEntryIndex,
} from '../event-store/timeline/timelineScrollUtils';
import { collectPriorityThreadSeedPrewarmRoots } from '../threads/open/threadBootstrap';
import { hasUnloadedOlderThreadSlice } from '../event-store/cache/threadCacheCoverage';

type ThreadOlderHistoryCheck = {
  token: string | null;
  history: ThreadSessionSnapshot['history'];
  thread: Thread | null;
  liveRoot?: MatrixEvent;
  cachedRoot?: MatrixEvent;
  loadedReplyCount: number;
  targetedOpen: boolean;
};

const expectedOlderHistoryReplyCount = (o: ThreadOlderHistoryCheck): number | undefined => {
  const knownReplyCount = getAuthoritativeCachedThreadReplyCount({
    rootEvent: o.liveRoot,
    cachedRootEvent: o.cachedRoot,
    expectedReplyCount: o.history.cacheCoverage?.expectedReplyCount,
  });
  return resolveExpectedThreadReplyCount(
    knownReplyCount,
    o.history.confirmedSdkReplyCount ?? confirmedSdkThreadReplyCount(o.thread)
  );
};

const hasMissingOlderThreadSlice = (
  o: ThreadOlderHistoryCheck,
  expectedReplyCount: number | undefined,
  firstPageLoaded: boolean
): boolean =>
  hasUnloadedOlderThreadSlice({
    coverage: o.history.cacheCoverage,
    loadedReplyCount: o.loadedReplyCount,
    expectedReplyCount,
    firstPageLoaded,
    targetedOpen: o.targetedOpen,
  });

/** Count-, cache-, or sync-gap-proven older replies, independent of an unconfirmed transport cursor. */
export const hasKnownOlderThreadReplies = (o: ThreadOlderHistoryCheck): boolean => {
  if (o.history.backwardBoundaryConfirmed) return false;
  if (o.history.hasOlderCachedPages) return true;
  const serverSummaryReplyCount = o.thread?.room
    ? reconcileThreadReplyCount(o.thread)?.count
    : o.thread?.serverThreadSummary?.count;
  const expectedReplyCount = resolveExpectedThreadReplyCount(
    expectedOlderHistoryReplyCount(o),
    serverSummaryReplyCount
  );
  // An initial SDK page can be partial, so its arrival alone does not settle alignment.
  return hasMissingOlderThreadSlice(o, expectedReplyCount, false);
};

/** Transport cursors and a count-proven missing slice are independent reasons to paginate. */
export const showThreadLoadOlderMessages = (o: ThreadOlderHistoryCheck): boolean => {
  const { backwardBoundaryConfirmed, loadError, hasMoreCachedBack } = o.history;
  if (backwardBoundaryConfirmed) return false;
  if (loadError)
    return o.history.hasOlderCachedPages || (!!o.history.retryableLoadError && o.token !== null);
  if (o.token !== null) return true;
  const expectedReplyCount = expectedOlderHistoryReplyCount(o);
  if (expectedReplyCount === 0 && o.loadedReplyCount === 0) return false;
  return (
    hasMoreCachedBack ||
    hasMissingOlderThreadSlice(
      o,
      expectedReplyCount,
      !!o.thread && hasLoadedFirstThreadPage(o.thread)
    )
  );
};

const EMPTY_ROOT_IDS: ReadonlySet<string> = new Set();
const SHOW_IGNORED_THREADS = {
  naturalHiddenThreadRootIds: EMPTY_ROOT_IDS,
  isPinThreadHidden: (_id: string, _threadRootId?: string) => false,
};
const EMPTY_EVENTS: MatrixEvent[] = [];
const EMPTY_ENTRIES: TimelineEventEntry[] = [];
const EMPTY_WINDOW = { start: 0, end: 0 };
const EMPTY_PREWARM_TARGETS: ReturnType<typeof collectPriorityThreadSeedPrewarmRoots> = [];

export const useRoomTimelineWindowController = (o: {
  mode: 'none' | 'rows' | 'rows-and-prewarm';
  currentUserId: string | null;
  eventId: string | undefined;
  threadFilterState: ThreadFilterState;
  normalThreadRecordMap: ReadonlyMap<string, ThreadRecord>;
  filteredRoomThreadActive: boolean;
  filteredRoomOverviewOrderActive: boolean;
  overviewRefreshCounter: number;
  overviewThreadRootIds: string[];
  renderableEventEntries: TimelineEventEntry[];
  renderableEvents: MatrixEvent[];
  room: Room;
  roomSurfaceEventEntries: TimelineEventEntry[];
  roomThreadListThreads: Thread[];
  prefetchDepth: number;
  classic: boolean;
  roomEntryCount: number;
  liveTimelineLinked: boolean;
  threadReplyCountMap: Map<string, number>;
  threadResolutionMap: Map<string, { isResolved: boolean }>;
  timeline: Timeline;
  unreadInfo?: { readUptoEventId?: string };
}) => {
  const skipRows = o.mode === 'none';
  const prewarm = o.mode === 'rows-and-prewarm';
  const threadFilteredEvents = useMemo(() => {
    if (skipRows) return EMPTY_EVENTS;
    return o.filteredRoomOverviewOrderActive
      ? resolveOrderedRoomOverviewEvents({
          orderedRootIds: o.overviewThreadRootIds,
          renderableEvents: o.roomSurfaceEventEntries.map(({ event }) => event),
          room: o.room,
          roomThreads: o.roomThreadListThreads,
        })
      : o.renderableEvents;
  }, [
    o.filteredRoomOverviewOrderActive,
    o.overviewThreadRootIds,
    o.renderableEvents,
    o.room,
    o.roomSurfaceEventEntries,
    o.roomThreadListThreads,
    skipRows,
  ]);

  const threadFilteredEventEntries = useMemo(() => {
    if (skipRows) return EMPTY_ENTRIES;
    if (!o.filteredRoomOverviewOrderActive) return o.renderableEventEntries;
    const byId = new Map(
      o.roomSurfaceEventEntries.flatMap((e) => {
        const id = e.event.getId();
        return id ? [[id, e] as const] : [];
      })
    );
    return threadFilteredEvents.flatMap((e) => {
      const entry = byId.get(e.getId() ?? '');
      return entry ? [entry] : [];
    });
  }, [
    o.filteredRoomOverviewOrderActive,
    o.renderableEventEntries,
    o.roomSurfaceEventEntries,
    skipRows,
    threadFilteredEvents,
  ]);

  const roomIgnored = useRoomIgnoredThreads(o.room.roomId);
  const { eventId } = o;
  const hideIgnoredThreads =
    !skipRows &&
    !o.filteredRoomOverviewOrderActive &&
    effectiveIgnoredFilter(o.threadFilterState) === 'exclude';
  // Keep the natural window in its loaded-row coordinates. Only pins need an ignore lookup
  // for missing records: their anchors and targets can be off-page or deleted.
  const { naturalHiddenThreadRootIds, isPinThreadHidden } = useMemo(() => {
    if (!hideIgnoredThreads) return SHOW_IGNORED_THREADS;
    const ids = new Set<string>();
    for (const [id, { status }] of o.normalThreadRecordMap) {
      if (status.isIgnored) ids.add(id);
    }
    if (!ids.size && !Object.keys(roomIgnored).length) return SHOW_IGNORED_THREADS;
    const revealedRoot = eventId
      ? getRoomEventThreadOpenTarget({
          eventId,
          room: o.room,
          linkedTimelines: o.timeline.linkedTimelines,
          roomThreads: o.roomThreadListThreads,
        })?.threadId
      : undefined;
    if (eventId) ids.delete(eventId);
    if (revealedRoot) ids.delete(revealedRoot);
    return {
      naturalHiddenThreadRootIds: ids.size ? ids : EMPTY_ROOT_IDS,
      isPinThreadHidden: (id: string, threadRootId?: string) => {
        const rootId = threadRootId ?? o.room.findEventById(id)?.threadRootId ?? id;
        if (id === eventId || rootId === eventId || rootId === revealedRoot) return false;
        return (
          ids.has(rootId) ||
          (!o.normalThreadRecordMap.has(rootId) &&
            !!getCurrentThreadIgnoreEntry(o.room, rootId, o.currentUserId, roomIgnored[rootId]))
        );
      },
    };
  }, [
    hideIgnoredThreads,
    o.currentUserId,
    eventId,
    o.normalThreadRecordMap,
    o.room,
    o.roomThreadListThreads,
    o.timeline.linkedTimelines,
    roomIgnored,
  ]);

  const readUptoEventId = skipRows ? undefined : o.unreadInfo?.readUptoEventId;
  const readUptoAbsoluteIndex = useMemo(
    () =>
      readUptoEventId
        ? getLinkedTimelinesEventAbsoluteIndex(o.timeline.linkedTimelines, readUptoEventId)
        : undefined,
    [o.timeline.linkedTimelines, readUptoEventId]
  );

  const unreadScrollAnchorIndex = useMemo(() => {
    if (!readUptoEventId) return undefined;
    const visibleIndex = getEventEntryIndex(threadFilteredEventEntries, readUptoEventId);
    if (visibleIndex !== -1) return visibleIndex;
    return readUptoAbsoluteIndex === undefined
      ? undefined
      : getNextRenderableEntryIndex(threadFilteredEventEntries, readUptoAbsoluteIndex);
  }, [threadFilteredEventEntries, readUptoEventId, readUptoAbsoluteIndex]);

  const { classic, filteredRoomThreadActive, liveTimelineLinked, prefetchDepth, roomEntryCount } =
    o;
  const { window } = o.timeline;
  const limit = classic ? Math.min(prefetchDepth, roomEntryCount || prefetchDepth) : prefetchDepth;
  const activeTimelineRange = useMemo(
    () =>
      skipRows
        ? EMPTY_WINDOW
        : filteredRoomThreadActive
          ? { start: 0, end: threadFilteredEvents.length }
          : resolveTimelineWindow(window, threadFilteredEvents, liveTimelineLinked, limit, classic),
    [
      classic,
      filteredRoomThreadActive,
      limit,
      liveTimelineLinked,
      skipRows,
      threadFilteredEvents,
      window,
    ]
  );

  const priorityThreadSeedPrewarmRoots = useMemo(() => {
    if (!prewarm) return EMPTY_PREWARM_TARGETS;
    void o.overviewRefreshCounter;
    return collectPriorityThreadSeedPrewarmRoots({
      room: o.room,
      threadFilteredEventEntries,
      threadReplyCountMap: o.threadReplyCountMap,
      threadResolutionMap: o.threadResolutionMap,
      rangeEnd: activeTimelineRange.end,
      rangeStart: activeTimelineRange.start,
    });
  }, [
    activeTimelineRange.end,
    activeTimelineRange.start,
    o.overviewRefreshCounter,
    o.room,
    prewarm,
    threadFilteredEventEntries,
    o.threadReplyCountMap,
    o.threadResolutionMap,
  ]);

  return {
    activeTimelineRange,
    priorityThreadSeedPrewarmRoots,
    readUptoAbsoluteIndex,
    naturalHiddenThreadRootIds,
    isPinThreadHidden,
    threadFilteredEventEntries,
    threadFilteredEvents,
    unreadScrollAnchorIndex,
  };
};
