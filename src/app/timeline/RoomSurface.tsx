import { useThreadListFind } from '../threads/overview/useThreadListFind';
import {
  useCallback,
  useContext,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type MutableRefObject,
  type SetStateAction,
} from 'react';
import { Box, Spinner } from 'folds';
import { UNSAFE_LocationContext } from 'react-router-dom';
import { joinPathComponent } from '../routes/pathUtils';
import {
  getRoutedPendingThreadOrigin,
  withoutPendingThreadOriginState,
} from '../routes/roomNavigateState';
import { FilterBarSlot } from '../ui/FilterBarSlot';
import { ThreadActivityFilterBarHeightContext } from '../ui/ThreadActivity';
import { roomThreadFilterBarHidden } from '../navigation/roomViewMode';
import { useLatestRef } from '../lib/hooks/useLatestRef';
import { usePanePaused } from '../lib/hooks/usePaneCollapsed';
import { useThreadListGapReady } from '../matrix/client/threadListGaps';
import { useClientSyncReadiness } from '../matrix/hooks/useInitialClientCatchup';
import { isRestrictedTriState } from '../event-store/threads/threadCrossRoomFilters';
import { threadFreeTextTerms } from '../event-store/threads/threadFreeText';
import type { ThreadSortFreezeState } from '../event-store/threads/roomThreadOverviewModel';
import { RoomThreadOverview } from '../threads/overview/RoomThreadOverview';
import { useThreadSortFreezeController } from '../threads/overview/threadSortFreezeController';
import {
  NATURAL_ROOM_TIMELINE_FILTER_STATE,
  listedThreadFilterState,
  resolveRoomTimelineViewState,
} from '../event-store/timeline/roomTimelineViewState';
import {
  getInitialTimeline,
  getLiveTimeline,
  type RecalibrateFilterOpts,
  type Timeline,
} from '../event-store/timeline/timelinePagination';
import { useTimelinePagination } from './timelinePaginationController';
import { useRoomPaginationCommandController } from './roomPaginationCommandController';
import { useRoomCacheHydrationController } from './roomCacheHydrationController';
import { useRoomCachedBackState } from './useRoomCachedBackState';
import { useRoomTimelineResetRelink } from './roomTimelineResetRelink';
import { useCachedRoomPermalinkRecovery } from './roomCachedPermalink';
import { useRoomTimelineWindowController } from './roomTimelineWindowController';
import { type BottomFollowOwner, type ScrollToBottomState } from './bottomFollowOwner';
import { useRoomLiveRenderController } from './roomLiveRenderController';
import type { RoomTimelineFocusItem } from './roomFocusScrollController';
import {
  useRoomEventOpenController,
  useRoomEventRouteOpenController,
} from './roomEventOpenController';
import { useThreadAwareTimelineRefresh } from './useThreadAwareTimelineRefresh';
import { useCompactRootEditBackfillController } from '../threads/overview/compactRootEditBackfillController';
import { useThreadOverviewResumeController } from '../threads/overview/threadOverviewResumeController';
import {
  useThreadOverviewListenedFirst,
  useThreadOverviewRefreshCounter,
  type ThreadOverviewRefresh,
} from '../threads/overview/threadOverviewRefreshCounter';
import { useRoomTimelineDebugTraceId } from './timelineDebugController';
import { useThreadIndex } from '../threads/overview/useThreadIndex';
import { useReusedRoomOverview } from '../threads/overview/roomOverviewReuse';
import { useStaleCleanupDialog } from '../threads/overview/useStaleCleanupDialog';
import {
  useCanToggleThreadTags,
  useRoomThreadResolutionMap,
} from '../threads/tags/useRoomThreadTags';
import { useThreadSeedPrewarmController } from '../threads/open/threadSeedPrewarmController';
import { useThreadSummaryPublishController } from '../threads/summary/threadSummaryPublishController';
import { ROOM_TIMELINE_INTERACTIVE_BATCH_SIZE } from '../event-store/cache/preloadSettings';
import { useViewScopedState } from './roomTimelineViewScope';
import type { ScrollToElement, ScrollToItem } from './useVirtualPaginator';
import {
  useRelinkKeepingRows,
  useRoomRowRemoval,
  useRoomThreadDeleted,
} from './roomTimelinePaginationWindow';
import { useRoomUnreadInfo } from './roomTimelineUnread';
import { useRoomRowEntries } from './roomTimelineRows';
import { collectThreadWriterIds, recordThreadWriters } from '../event-store/threads/threadWriters';
import { useEncryptedThreadTitles } from '../threads/overview/useEncryptedThreadTitles';
import { useThreadWritersBackfill } from '../threads/overview/useThreadWritersBackfill';
import type { FetchedRelationOverviewUpdateOptions } from '../threads/overview/threadOverviewCacheHydration';
import { countsRoomRows } from './roomTimelineClassicRows';
import { roomViewStyleUnder } from './RoomTimelineOverlays';
import { useTimelineEnvironment, useTrustedRoomAccounts } from './TimelineViewport';
import { useTimelineExpansionState } from './message-rendering/useTimelineMessageFeature';
import { useThreadReturnPlace, type RoomRowsPlace } from './roomTimelineScroll';
import type { TimelineLiveEndViewState } from './timelineLiveEnd';
import { useWarmThreadForkIndex } from '../threads/fork/useThreadForks';
import { CompactRoomSurface } from './CompactRoomSurface';
import { RoomRowsTimeline } from './RoomRowsTimeline';
import type { RoomTimelineProps } from './RoomTimeline';

const NOOP = () => undefined;
const EMPTY_THREAD_RECORD_MAP: ReadonlyMap<string, never> = new Map<string, never>();
const NOOP_THREAD_ID_REF: MutableRefObject<string | undefined> = { current: undefined };
const ignoreSortFreeze: Dispatch<SetStateAction<ThreadSortFreezeState | null>> = NOOP;

type RoomRowsViewportApi = {
  scrollToItem: ScrollToItem;
  scrollToElement: ScrollToElement;
  followOwnSend: () => void;
  isFollowing: BottomFollowOwner['isFollowing'];
};

function useRoomSurfaceState(props: RoomTimelineProps, listenedOverview?: ThreadOverviewRefresh) {
  const { room, eventId, threadFilterState, viewMode, uncommittedBackPeek = false } = props;
  const threadSortFreezeState = props.threadSortFreezeState ?? null;
  const hasMindroomAgents = props.hasMindroomAgents ?? true;
  const isAgentDm = props.isAgentDm ?? false;
  const paused = usePanePaused();
  const env = useTimelineEnvironment();
  const { mx, alive, engine, sessionId, settings, filters } = env;
  const compactViewRequested = viewMode === 'compact';
  const plainConversation = viewMode === 'threaded' && !hasMindroomAgents;
  const listedFilterState = useMemo(
    () => listedThreadFilterState(threadFilterState, props.threadSections === true),
    [props.threadSections, threadFilterState]
  );
  const viewState = resolveRoomTimelineViewState({
    eventId,
    focusEventInRoom: props.focusEventInRoom,
    threadFilterState: plainConversation ? NATURAL_ROOM_TIMELINE_FILTER_STATE : listedFilterState,
    threadId: undefined,
    viewMode,
  });
  const clientSyncReadiness = useClientSyncReadiness(
    compactViewRequested || viewState.showRoomThreadOverviewControls ? mx : undefined
  );
  const clientCatchingUp = !compactViewRequested || clientSyncReadiness === 'catching-up';
  const showThreadRepliesInRoom = viewMode === 'classic';
  const roomIdRef = useLatestRef(room.roomId);
  const prefetchDepthRef = useLatestRef(settings.prefetchDepth);
  const windowLimit = Math.min(settings.prefetchDepth, ROOM_TIMELINE_INTERACTIVE_BATCH_SIZE);
  const windowLimitRef = useLatestRef(windowLimit);
  const roomPaginatingBackRef = useRef(false);
  const roomDebugTraceId = useRoomTimelineDebugTraceId(room.roomId, eventId);

  const filterOpts = useMemo<RecalibrateFilterOpts>(
    () => ({ room, threadId: undefined, ...filters, showThreadRepliesInRoom }),
    [room, filters, showThreadRepliesInRoom]
  );
  const filterOptsRef = useLatestRef(filterOpts);
  const buildInitialTimeline = useCallback((): Timeline => {
    const { room: filterRoom, ...opts } = filterOptsRef.current;
    return countsRoomRows(getInitialTimeline(filterRoom, windowLimitRef.current, opts));
  }, [filterOptsRef, windowLimitRef]);

  const [timeline, setTimeline] = useViewScopedState<Timeline>(room.roomId, buildInitialTimeline);
  const [roomHasMoreCachedBack, setRoomHasMoreCachedBack] = useState(false);
  const [roomInitialCacheHydratedKey, setRoomInitialCacheHydratedKey] = useState<string>();
  const [atBottom, setAtBottom] = useState(true);
  const atBottomRef = useLatestRef(atBottom);
  const [focusItem, setFocusItem] = useViewScopedState<RoomTimelineFocusItem | undefined>(
    room.roomId,
    () => undefined
  );
  const focusItemRef = useLatestRef(focusItem);
  const scrollToBottomRef = useRef<ScrollToBottomState>({ count: 0, smooth: false });
  const [unreadInfo, setUnreadInfo] = useRoomUnreadInfo(room, !!eventId);
  const readUptoEventIdRef = useLatestRef(unreadInfo?.readUptoEventId);

  const { overviewRefreshCounter, setOverviewRefreshCounter, overviewChanges } =
    useThreadOverviewRefreshCounter(room, undefined, listenedOverview);
  const rederiveRoomRows = useCallback(() => setTimeline((c) => ({ ...c })), [setTimeline]);
  useRoomThreadDeleted(room, rederiveRoomRows);
  useCachedRoomPermalinkRecovery(
    room,
    eventId,
    timeline,
    engine.subscribeRoomRecovery,
    rederiveRoomRows,
    buildInitialTimeline,
    setTimeline,
    setFocusItem
  );

  const { renderableEventEntries, renderableEvents, windowTimeline } = useRoomRowEntries({
    ...filters,
    room,
    timeline,
    setTimeline,
    showThreadRepliesInRoom,
  });
  const threadResolutionMap = useRoomThreadResolutionMap(room);
  const threadIndex = useThreadIndex({
    ...filters,
    roomOverviewReuse: props.roomOverviewReuse,
    room,
    isAgentDm,
    uncommittedBackPeek,
    threadId: undefined,
    eventId,
    focusEventInRoom: props.focusEventInRoom,
    focusedRoomOverviewRequested: viewState.focusedRoomOverviewRequested,
    compactViewRequested,
    effectiveViewMode: viewMode,
    linkedTimelines: timeline.linkedTimelines,
    renderableEventEntries,
    summaryMap: props.summaryMap,
    threadResolutionMap,
    currentUserId: mx.getUserId() ?? undefined,
    requestedThreadFilterState: viewState.requestedThreadFilterState,
    threadSortFreezeState,
    overviewRefreshCounter,
    overviewChanges,
    sessionId,
    mx,
    onStoreThreadSummary: props.onStoreThreadSummary,
  });
  const compactCards = compactViewRequested && !threadIndex.focusedRoomOverviewBypass;
  const hydrating = roomInitialCacheHydratedKey !== room.roomId || clientCatchingUp;
  const rowsTimelineMounted = !(
    compactCards &&
    (hydrating || threadIndex.standaloneRoots.loading || threadIndex.showCompactRoomView)
  );
  const { sortBy, sortDirection } = threadIndex.effectiveThreadFilterState;
  const sortedNewestFirst = sortBy === 'lastReply' && sortDirection === 'desc';
  const latestAtTop =
    !compactViewRequested && threadIndex.roomThreadFilterActive && sortedNewestFirst;
  const latestAtTopRef = useLatestRef(latestAtTop);

  useThreadSortFreezeController({
    activeLiveOverviewThreadRootIds: threadIndex.activeLiveOverviewThreadRootIds,
    setThreadSortFreezeState: props.setThreadSortFreezeState ?? ignoreSortFreeze,
    threadId: undefined,
    threadSortControlSignature: threadIndex.threadSortControlSignature,
    threadSortFreezeState,
  });

  const windowState = useRoomTimelineWindowController({
    // Empty Compact rooms can fall back to real rows, and event routes look up loaded rows
    // even when the cards render the target. Neither needs speculative seeds in Compact.
    mode:
      !rowsTimelineMounted && !eventId
        ? 'none'
        : paused || compactCards
          ? 'rows'
          : 'rows-and-prewarm',
    currentUserId: mx.getUserId(),
    eventId,
    threadFilterState: threadIndex.effectiveThreadFilterState,
    normalThreadRecordMap: threadIndex.normalThreadRecordMap,
    filteredRoomThreadActive: threadIndex.roomThreadFilterActive,
    filteredRoomOverviewOrderActive: threadIndex.roomOverviewOrderActive,
    overviewRefreshCounter,
    overviewThreadRootIds: threadIndex.overviewThreadRootIds,
    renderableEventEntries,
    renderableEvents,
    room,
    roomSurfaceEventEntries: threadIndex.roomSurfaceEventEntries,
    roomThreadListThreads: threadIndex.roomThreadListThreads,
    prefetchDepth: windowLimit,
    threadReplyCountMap: threadIndex.threadReplyCountMap,
    threadResolutionMap,
    timeline: windowTimeline,
    unreadInfo,
  });
  const { threadFilteredEvents: loadedRoomRows, activeTimelineRange: stateRange } = windowState;
  const loadedRoomRowsRef = useLatestRef(loadedRoomRows);
  const timelineRef = useLatestRef(timeline);
  const windowFollowsRowsRef = useLatestRef(!threadIndex.roomThreadFilterActive);
  const loadedWindowRows = useMemo(
    () => loadedRoomRows.slice(stateRange.start, stateRange.end),
    [loadedRoomRows, stateRange.end, stateRange.start]
  );
  const loadedWindowRowsRef = useLatestRef(loadedWindowRows);
  const classicRows = useMemo(
    () => (showThreadRepliesInRoom ? () => loadedWindowRowsRef.current : undefined),
    [loadedWindowRowsRef, showThreadRepliesInRoom]
  );

  const liveTimelineLinked = timeline.linkedTimelines.includes(getLiveTimeline(room));

  useThreadSeedPrewarmController({
    room,
    mx,
    sessionId,
    prefetchDepthRef,
    priorityTargets: windowState.priorityThreadSeedPrewarmRoots,
    debugTraceId: roomDebugTraceId,
  });
  const beginThreadCacheWrite = useCallback(
    () => engine.persist.forRoom(room).persistThreadEventCache,
    [engine, room]
  );
  const beginRoomCacheWrite = useCallback(
    () => engine.persist.forRoom(room).persistRoomEventCache,
    [engine, room]
  );
  const trusted = useTrustedRoomAccounts(room, env.ignoredUsersSet);

  const handleTimelinePagination = useTimelinePagination(
    mx,
    timeline,
    setTimeline,
    ROOM_TIMELINE_INTERACTIVE_BATCH_SIZE,
    filterOptsRef
  );
  const paginateRoom = useRoomPaginationCommandController({
    alive,
    handleTimelinePagination,
    mx,
    beginRoomCacheWrite,
    recalibrateFilterOptsRef: filterOptsRef,
    room,
    roomIdRef,
    roomPaginatingBackRef,
    prefetchDepthRef,
    sessionId,
    setRoomHasMoreCachedBack,
    setTimeline,
    timeline,
  });

  // Shared refs published by RoomRowsTimeline when mounted; fall back while Compact/Spinner shows.
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const fallbackReturnPlaceRef = useRef<RoomRowsPlace>(undefined);
  const threadReturnPlace = useThreadReturnPlace({
    memoryRef: props.threadReturnPlaceRef ?? fallbackReturnPlaceRef,
    roomId: room.roomId,
    eventId,
    roomRowsShown: !compactViewRequested,
    latestAtTop,
    scrollRef,
  });
  const returnedRef = useRef(false);
  const requestedSort = viewState.requestedThreadFilterState;
  const committedView = `${room.roomId}||${viewMode}||${requestedSort.sortBy}:${requestedSort.sortDirection}`;
  const liveEndViewStateRef = useRef<TimelineLiveEndViewState>({
    view: committedView,
    roomId: room.roomId,
  });
  // Read during render, before the rows' live-end layout effect advances the ref, so both
  // surfaces see the same committed view transition.
  const sameRoomViewChanged =
    liveEndViewStateRef.current.roomId === room.roomId &&
    liveEndViewStateRef.current.view !== committedView;
  const opensAtLatestRef = useRef(true);
  useLayoutEffect(() => {
    if (sameRoomViewChanged && !eventId) {
      setFocusItem(undefined);
      if (threadReturnPlace) returnedRef.current = true;
      // Keep an already-live window intact, including any expanded folds that extend its range.
      if (rowsTimelineMounted && (!liveTimelineLinked || stateRange.end < loadedRoomRows.length)) {
        setTimeline(buildInitialTimeline());
      }
    }
    if (!rowsTimelineMounted) {
      liveEndViewStateRef.current = { view: committedView, roomId: room.roomId };
      opensAtLatestRef.current = true;
    }
  }, [
    buildInitialTimeline,
    committedView,
    eventId,
    liveTimelineLinked,
    loadedRoomRows.length,
    room.roomId,
    rowsTimelineMounted,
    sameRoomViewChanged,
    setFocusItem,
    setTimeline,
    stateRange.end,
    threadReturnPlace,
  ]);
  const expansionState = useTimelineExpansionState();
  const membershipOpenState = useState<ReadonlySet<string>>(() => new Set());
  const atLiveEndRef = useRef(false);
  const loadedRangeRef = useRef(stateRange);
  const roomRowsRef = useRef(loadedRoomRows);
  const foldedRowsRef = useRef<ReadonlyMap<string, number> | undefined>(undefined);
  const viewportApiRef = useRef<RoomRowsViewportApi | null>(null);
  if (!viewportApiRef.current) {
    atLiveEndRef.current = liveTimelineLinked && stateRange.end >= loadedRoomRows.length;
    loadedRangeRef.current = stateRange;
    roomRowsRef.current = loadedRoomRows;
    foldedRowsRef.current = undefined;
  }
  const viewportApi = useMemo<RoomRowsViewportApi>(
    () => ({
      scrollToItem: (i, o) => viewportApiRef.current?.scrollToItem(i, o) ?? false,
      scrollToElement: (el, o) => viewportApiRef.current?.scrollToElement(el, o) ?? false,
      followOwnSend: () => viewportApiRef.current?.followOwnSend(),
      isFollowing: (element, atTop) => viewportApiRef.current?.isFollowing(element, atTop) ?? false,
    }),
    []
  );

  const readViewportFollowing = useCallback(
    () => viewportApiRef.current?.isFollowing(scrollRef.current, latestAtTopRef.current),
    [latestAtTopRef]
  );

  const location = useContext(UNSAFE_LocationContext)?.location;
  const pendingOrigin = location && getRoutedPendingThreadOrigin(location);
  const hasPendingThreadOrigin = (targetEventId: string) =>
    pendingOrigin?.roomId === room.roomId && pendingOrigin.eventId === targetEventId;

  const effectiveThreadFilterStateRef = useLatestRef(threadIndex.effectiveThreadFilterState);
  const eventOpen = useRoomEventOpenController({
    ...filters,
    alive,
    effectiveViewMode: viewMode,
    eventId,
    focusEventInRoom: props.focusEventInRoom,
    hasMindroomAgents,
    hasPendingThreadOrigin,
    clearPendingThreadOrigin: (targetEventId) => {
      if (!location || !hasPendingThreadOrigin(targetEventId)) return;
      env.navigatePath(joinPathComponent(location), {
        replace: true,
        state: withoutPendingThreadOriginState(location.state),
      });
    },
    mx,
    navigateRoomThread: env.navigateRoomThread,
    overviewThreadRootIds: threadIndex.overviewThreadRootIds,
    readUptoEventIdRef,
    recalibrateFilterOptsRef: filterOptsRef,
    room,
    roomOverviewOrderActive: threadIndex.roomOverviewOrderActive,
    roomThreadListThreads: threadIndex.roomThreadListThreads,
    prefetchDepth: windowLimit,
    prefetchDepthRef: windowLimitRef,
    scheduledStatusMap: threadIndex.scheduledStatusMap,
    scrollRef,
    scrollToBottomRef,
    scrollToElement: viewportApi.scrollToElement,
    scrollToItem: viewportApi.scrollToItem,
    searchQuery: threadIndex.searchQuery,
    sessionId,
    setFocusItem,
    setTimeline,
    threadFilteredEventsRef: roomRowsRef,
    foldedRowsRef,
    threadFilterStateRef: effectiveThreadFilterStateRef,
    threadParticipantMap: threadIndex.threadParticipantMap,
    threadReplyCountMap: threadIndex.threadReplyCountMap,
    threadResolutionMap,
    threadSortControlSignature: threadIndex.threadSortControlSignature,
    threadSortFreezeState,
    threadSummaryInfoMap: threadIndex.threadSummaryInfoMap,
  });
  const { handleOpenEvent, openRoomEventRoute } = eventOpen;
  useRoomEventRouteOpenController({
    effectiveViewMode: viewMode,
    entryReturned: props.entryReturned,
    eventId,
    focusEventInRoom: props.focusEventInRoom,
    hasMindroomAgents,
    openRoomEventRoute,
    roomId: room.roomId,
    roomOverviewOrderActive: threadIndex.roomOverviewOrderActive,
  });

  useRoomCacheHydrationController({
    alive,
    buildInitialTimeline,
    eventId,
    focusItemRef,
    isViewportAtLatestNow: readViewportFollowing,
    mx,
    opensAtLatestRef,
    paused,
    recalibrateFilterOptsRef: filterOptsRef,
    room,
    roomDebugTraceId,
    roomIdRef,
    scrollToBottomRef,
    sessionId,
    setAtBottom,
    setFocusItem,
    setRoomInitialCacheHydratedKey,
    setTimeline,
  });
  useRoomCachedBackState({
    alive,
    eventId,
    eventsLength: renderableEvents.length,
    paused,
    room,
    roomDebugTraceId,
    roomIdRef,
    sessionId,
    setRoomHasMoreCachedBack,
    setTimeline,
    timeline,
  });
  const setRelinkedTimeline = useRelinkKeepingRows({
    alive,
    mx,
    filterOptsRef,
    rebuildTimeline: buildInitialTimeline,
    setTimeline,
  });
  useRoomTimelineResetRelink({
    room,
    eventId,
    timeline,
    liveTimelineLinked,
    focusItemRef,
    applyLoadedEventTimeline: eventOpen.applyLoadedEventTimeline,
    rebuildTimeline: buildInitialTimeline,
    setRelinkedTimeline,
    isViewportAtBottomNow: readViewportFollowing,
    scrollToBottomRef,
  });
  const handleRoomRefresh = useCallback(
    () => setTimeline(buildInitialTimeline()),
    [buildInitialTimeline, setTimeline]
  );
  useThreadAwareTimelineRefresh({ room, liveTimelineLinked, onRoomRefresh: handleRoomRefresh });
  useThreadSummaryPublishController({
    onStoreThreadSummary: props.onStoreThreadSummary,
    room,
    sessionId,
    threadSummaryInfoMap: threadIndex.threadSummaryInfoMap,
  });

  useCompactRootEditBackfillController({
    enabled: !paused && (compactViewRequested || threadIndex.roomThreadFilterActive),
    mx,
    overviewThreadRootIds: threadIndex.overviewThreadRootIds,
    beginRoomCacheWrite,
    room,
    roomSurfaceEventEntries: threadIndex.roomSurfaceEventEntries,
    roomThreadListThreads: threadIndex.roomThreadListThreads,
    setOverviewRefreshCounter,
  });
  const { applyThreadOverviewRelationEvents } = threadIndex;
  const applyThreadRelations = useCallback(
    (o: FetchedRelationOverviewUpdateOptions) => {
      recordThreadWriters(
        o.room,
        o.rootId,
        collectThreadWriterIds(o.events, o.rootId, o.room),
        o.relationSnapshotComplete === true
      );
      applyThreadOverviewRelationEvents(o);
    },
    [applyThreadOverviewRelationEvents]
  );
  const [peopleListOpened, setPeopleListOpened] = useState<string>();
  const onPeopleListShown = useCallback(() => setPeopleListOpened(room.roomId), [room.roomId]);
  useThreadWritersBackfill({
    room,
    mx,
    sessionId,
    records: paused
      ? EMPTY_THREAD_RECORD_MAP
      : compactViewRequested
        ? threadIndex.compactThreadRecordMap
        : threadIndex.normalThreadRecordMap,
    fetchMissing:
      !paused &&
      (peopleListOpened === room.roomId ||
        (threadFilterState.people?.length ?? 0) > 0 ||
        (hasMindroomAgents &&
          !isAgentDm &&
          isRestrictedTriState(viewState.requestedThreadFilterState.agent))),
    onApplyThreadRelations: applyThreadRelations,
    beginThreadCacheWrite,
  });
  const showingCompactCards = compactCards && threadIndex.showCompactRoomView;
  const overviewThreadRootIds = showingCompactCards
    ? threadIndex.compactOverviewOrdering.displayOrderedIds
    : threadIndex.normalOverviewOrdering.displayOrderedIds;
  const overviewActive = !paused && !uncommittedBackPeek;
  const titleRecords = showingCompactCards
    ? threadIndex.compactThreadRecordMap
    : threadIndex.normalThreadRecordMap;
  const showTitles = overviewActive && (showingCompactCards || viewMode === 'threaded');
  const titleIds = useMemo(
    () =>
      showTitles
        ? overviewThreadRootIds.filter((id) => (titleRecords.get(id)?.status.replyCount ?? 0) > 0)
        : undefined,
    [showTitles, overviewThreadRootIds, titleRecords]
  );
  useEncryptedThreadTitles(room, titleIds);
  useThreadOverviewResumeController({
    alive,
    enabled: overviewActive,
    activeTimelineRange: stateRange,
    compactViewRequested,
    debugTraceId: roomDebugTraceId,
    mx,
    onApplyThreadRelations: applyThreadRelations,
    beginThreadCacheWrite,
    newestFirst: threadIndex.roomOverviewOrderActive && sortedNewestFirst,
    overviewThreadRootIds,
    refreshCompactThreadList: threadIndex.refreshRoomThreadList,
    room,
    sessionId,
    setOverviewRefreshCounter,
    // Compact cards already have their own display order and may not build timeline rows.
    threadFilteredEventEntries: showingCompactCards
      ? undefined
      : windowState.threadFilteredEventEntries,
    threadId: undefined,
    threadIdRef: NOOP_THREAD_ID_REF,
    threadReplyCountMap: threadIndex.threadReplyCountMap,
    threadResolutionMap,
  });

  useRoomRowRemoval({
    room,
    timelineRef,
    roomRowsRef: loadedRoomRowsRef,
    activeRangeRef: loadedRangeRef,
    windowFollowsRowsRef,
    paginatingBackRef: roomPaginatingBackRef,
    setTimeline,
  });

  // Live rows. Registered LAST so its timeline listener runs after every other one.
  useRoomLiveRenderController({
    ...filters,
    atBottomRef,
    atLiveEndRef,
    effectiveThreadFilterState: threadIndex.effectiveThreadFilterState,
    hideActivity: settings.hideActivity,
    readsMainTimeline: !compactCards,
    markLiveExpansionCandidate: expansionState.liveExpansion.mark,
    latestAtTopRef,
    onOwnSend: viewportApi.followOwnSend,
    bottomFollow: viewportApi,
    mx,
    normalThreadRecordMap: threadIndex.normalThreadRecordMap,
    onStoreThreadSummary: props.onStoreThreadSummary,
    paginatingBackRef: roomPaginatingBackRef,
    room,
    roomTimelines: timeline.linkedTimelines,
    roomThreadFilterActive: threadIndex.roomThreadFilterActive,
    scrollRef,
    scrollToBottomRef,
    setTimeline,
    setUnreadInfo,
    classicRows,
    threadResolutionMap,
    timelineAtLiveEnd: atLiveEndRef.current,
    unreadInfo,
  });

  const offersOverview = viewState.showRoomThreadOverviewControls && !plainConversation;
  const hiddenToolbar = roomThreadFilterBarHidden(viewMode, settings.hideThreadFilterBar);
  const canFind = !paused && props.findEnabled !== false && !props.uncommittedBackPeek;
  const overviewHighlightTerms = useMemo(
    () =>
      canFind && offersOverview && !compactCards
        ? threadFreeTextTerms(threadFilterState.freeText)
        : undefined,
    [canFind, compactCards, offersOverview, threadFilterState.freeText]
  );
  const defaultFindPaneRef = useRef<HTMLDivElement>(null);
  const sectionsOffered = compactCards && hasMindroomAgents;
  const threadSectionsShown = sectionsOffered && props.threadSections === true;
  const columnsOffered = sectionsOffered && props.threadColumnsAvailable === true;
  const threadColumnsShown = threadSectionsShown && columnsOffered && props.threadColumns === true;
  const overviewOrdering = compactCards
    ? threadIndex.compactOverviewOrdering
    : threadIndex.normalOverviewOrdering;
  const overviewRecords = compactCards
    ? threadIndex.compactThreadRecordMap
    : threadIndex.normalThreadRecordMap;
  const { onOpenThread } = props;
  const { navigateRoomThread } = env;
  const openThread = useCallback(
    (id: string, _summary?: string, compactOrder?: readonly string[]) => {
      if (!onOpenThread) navigateRoomThread(room.roomId, id);
      else if (compactOrder) onOpenThread(id, compactOrder);
      else onOpenThread(id);
    },
    [navigateRoomThread, onOpenThread, room.roomId]
  );
  const liveFindIds = useLatestRef(overviewOrdering.displayOrderedIds);
  const find = useThreadListFind({
    containerRef: props.findPaneRef ?? defaultFindPaneRef,
    fallbackFocusRef: defaultFindPaneRef,
    enabled: canFind && offersOverview,
    hidden: hiddenToolbar,
    scopeKey: props.filterBarReveal?.scopeKey ?? `${room.roomId}:${viewMode}`,
    reveal: props.filterBarReveal,
    flushSearch: props.onSearchQueryFlush,
    openFallback: (preferred) => {
      const ids = liveFindIds.current;
      const preferredId = preferred?.dataset.messageId;
      const id = preferredId && ids.includes(preferredId) ? preferredId : ids[0];
      if (id) openThread(id);
    },
  });
  const filterBarShown = offersOverview && (!hiddenToolbar || find.findSearchRevealed);
  const canToggle = useCanToggleThreadTags(room);
  const threadListGapReady = useThreadListGapReady(room);
  const { staleCleanup, staleDialog } = useStaleCleanupDialog({
    room,
    records: overviewRecords,
    pinnedEventIds: threadIndex.pinnedEventIds,
    enabled:
      canToggle &&
      !paused &&
      !plainConversation &&
      viewState.showRoomThreadOverviewControls &&
      clientSyncReadiness === 'live' &&
      threadListGapReady &&
      threadIndex.threadListReady &&
      (!compactCards || threadIndex.standaloneRoots.settled) &&
      threadIndex.triggersReady,
    triggersFetching: threadIndex.triggersFetching,
    snoozeNow: threadIndex.snoozeNow,
  });
  const filterBarView = compactCards ? 'compact' : 'threads';
  const reuseCacheRef = props.roomOverviewReuse?.reuseCacheRef;
  const [measurement, setMeasurement] = useState<{
    room: typeof room;
    view: typeof filterBarView;
    height: number;
  }>();
  const setFilterBarHeight = useCallback(
    (height: number) => {
      const cache = reuseCacheRef?.current;
      if (cache) {
        const heights = (cache.filterBarHeights ??= {});
        // A remount already drew with this inset. Don't schedule another layout commit for it.
        if (heights[filterBarView] === height) return;
        heights[filterBarView] = height;
      }
      setMeasurement({ room, view: filterBarView, height });
    },
    [filterBarView, reuseCacheRef, room]
  );
  const filterBar = filterBarShown && (
    <FilterBarSlot onHeight={setFilterBarHeight}>
      <RoomThreadOverview
        key={`${room.roomId}:${filterBarView}`}
        searchRef={find.searchRef}
        onSearchSubmit={find.submitSearch}
        onSearchToggleCollapse={find.concealSearch}
        temporarilyRevealed={hiddenToolbar}
        onSearchEscape={find.escapeSearch}
        view={filterBarView}
        staleCleanup={staleCleanup}
        hasMindroomAgents={hasMindroomAgents}
        threadCount={overviewOrdering.displayOrderedIds.length}
        totalThreadCount={threadIndex.totalThreadCount}
        statusCounts={threadIndex.statusCounts}
        ignoredCount={threadIndex.ignoredCount}
        tagCounts={threadIndex.tagCounts}
        state={threadFilterState}
        availableTags={threadIndex.availableRoomTags}
        isThreadSortFrozen={!!threadSortFreezeState}
        onSortDirectionChange={props.onSortDirectionChange ?? NOOP}
        onToggleThreadSortFreeze={props.onToggleThreadSortFreeze ?? NOOP}
        onUpdateFilters={props.onUpdateFilters}
        onToggleForMe={props.onToggleForMe}
        showAgentsOnlyToggle={hasMindroomAgents && !isAgentDm}
        onReset={props.onReset ?? NOOP}
        onAddTag={props.onAddTag ?? NOOP}
        onRemoveTag={props.onRemoveTag ?? NOOP}
        onSearchQueryChange={props.onSearchQueryChange ?? NOOP}
        savedViewsControls={props.savedViewsControls}
        searchResetKey={props.searchResetKey}
        layout={threadColumnsShown ? 'columns' : threadSectionsShown ? 'group' : 'list'}
        onSelectLayout={sectionsOffered ? props.onSelectLayout : undefined}
        showColumns={columnsOffered}
        hideEmptyState={compactCards && threadIndex.showCompactRoomView}
        peopleFacet={
          props.onTogglePerson
            ? {
                room,
                records: overviewRecords,
                selected: threadFilterState.people,
                onShown: onPeopleListShown,
                onToggle: props.onTogglePerson,
              }
            : undefined
        }
      />
    </FilterBarSlot>
  );
  const filterBarHeight = !filterBar
    ? null
    : measurement?.room === room && measurement.view === filterBarView
      ? measurement.height
      : (reuseCacheRef?.current.filterBarHeights?.[filterBarView] ?? null);

  return {
    env,
    timeline,
    setTimeline,
    overviewRefreshCounter,
    windowLimit,
    roomHasMoreCachedBack,
    liveTimelineLinked,
    paginateRoom,
    threadIndex,
    windowState,
    renderableEvents,
    loadedWindowRows,
    classicRows,
    compactCards,
    latestAtTop,
    trusted,
    unreadInfo,
    setUnreadInfo,
    focusItem: sameRoomViewChanged && !eventId ? undefined : focusItem,
    setFocusItem,
    atBottom,
    setAtBottom,
    handleOpenEvent,
    filterBar,
    findListRef: find.listRef,
    defaultFindPaneRef,
    // Overview Find filters threads, including previews of replies, even in Natural order.
    timelineFindEnabled: canFind && !offersOverview,
    overviewHighlightTerms,
    staleCleanup,
    staleDialog,
    filterBarShown,
    filterBarHeight,
    roomStyle: roomViewStyleUnder(filterBarHeight),
    hydrating,
    clientCatchingUp,
    threadSectionsShown,
    threadColumnsShown,
    committedView,
    sameRoomViewChanged,
    // A pending return row may become visible in this commit, before the parent layout effect.
    threadReturnPlace: sameRoomViewChanged && !eventId ? undefined : threadReturnPlace,
    returnedRef,
    liveEndViewStateRef,
    expansionState,
    membershipOpenState,
    scrollRef,
    atLiveEndRef,
    opensAtLatestRef,
    loadedRangeRef,
    roomRowsRef,
    foldedRowsRef,
    viewportApiRef,
    atBottomRef,
    readUptoEventIdRef,
    scrollToBottomRef,
    roomPaginatingBackRef,
    openThread,
  };
}

export type RoomSurfaceState = ReturnType<typeof useRoomSurfaceState>;

/**
 * Mount-time gate for Compact mode: when a room list mounts in Compact, listeners start in commit 1
 * and the overview builds once before paint (`useThreadOverviewListenedFirst`).
 */
export function RoomSurface(props: RoomTimelineProps) {
  useWarmThreadForkIndex(props.room);
  const compact = props.viewMode === 'compact';
  const paused = usePanePaused();
  const reuse = useReusedRoomOverview(props.roomOverviewReuse);
  const listened = useThreadOverviewListenedFirst(props.room, undefined, compact && !reuse);
  if (listened === 'waiting' || (reuse && compact && !paused && !reuse.overviewChanges.listened)) {
    return null;
  }
  return <RoomSurfaceContent {...props} listenedOverview={reuse ?? listened} />;
}

function RoomSurfaceContent(
  props: RoomTimelineProps & { listenedOverview?: ThreadOverviewRefresh }
) {
  const state = useRoomSurfaceState(props, props.listenedOverview);
  if (
    state.compactCards &&
    !state.threadIndex.showCompactRoomView &&
    (state.hydrating || state.threadIndex.standaloneRoots.loading)
  ) {
    return (
      <Box grow="Yes" alignItems="Center" justifyContent="Center">
        <Spinner size="400" variant="Secondary" />
      </Box>
    );
  }
  return (
    <>
      {state.compactCards && state.threadIndex.showCompactRoomView ? (
        <CompactRoomSurface props={props} state={state} />
      ) : (
        <ThreadActivityFilterBarHeightContext value={state.filterBarHeight}>
          <RoomRowsTimeline props={props} state={state} />
        </ThreadActivityFilterBarHeightContext>
      )}
      {state.staleDialog}
    </>
  );
}
