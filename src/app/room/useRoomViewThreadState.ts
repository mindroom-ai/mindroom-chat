import { useAtom, useAtomValue, useSetAtom } from 'jotai';
import type { Room } from 'matrix-js-sdk';
import {
  type Dispatch,
  type RefObject,
  type SetStateAction,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useTranslation } from 'react-i18next';
import { UNSAFE_LocationContext } from 'react-router-dom';
import { isRecord } from '../lib/isRecord';
import { useLatestRef } from '../lib/hooks/useLatestRef';
import { useMatrixClient } from '../matrix/hooks/useMatrixClient';
import {
  resolvePreviousThread,
  resolveRecordedOverviewOrigin,
} from '../navigation/threadNavigation';
import { useRoomNavigate } from '../navigation/useRoomNavigate';
import { createSessionId, getActiveSession } from '../matrix/session/sessions';
import type { ThreadSummaryInfo } from '../matrix/protocol/threadSummary';
import { isIOSStandaloneWebApp, isMobileTouchPlatform, isNativeIOS } from '../native/nativeSso';
import { isInteractiveSwipeActive, SWIPE_PRIORITY } from '../navigation/interactiveSwipe';
import {
  canPlayLiveSlide,
  createLiveBackSwipeScene,
  createLiveForwardSwipeScene,
  getActiveLiveSlideDirection,
  isLiveHandoffActive,
  playLiveSlide,
  registerLiveHistoryBackSlide,
  skipActiveLiveSlide,
  type LiveSlideHandle,
  type LiveThreadBackUnder,
} from '../navigation/phonePageSlide';
import { useSpaceUnderLayer } from '../spaces/spaceUnderLayerContext';
import { useAllThreadsUnderLayer } from '../threads/all/allThreadsUnderLayerContext';
import { useEdgeSwipeBack } from '../navigation/useEdgeSwipeBack';
import { useEdgeSwipeForward } from '../navigation/useEdgeSwipeForward';
import { conversationBehindPanelAtom } from '../navigation/conversationCover';
import type { ThreadStep } from '../threads/ThreadBannerChrome';
import { lastExitedThreadAtom } from '../threads/lastExitedThread';
import {
  getLocationRoomThreadExitTarget,
  getRoomThreadExitTargetFromHistoryState,
  getRouterHistoryIndex,
  type RoomThreadExitTarget,
  withRoomThreadExitTargetState,
} from '../routes/roomNavigateState';
import {
  currentHistoryLocation,
  DESTINATION_RETURN_STATE,
  historyAt,
  historyPageOf,
  isDestinationReturnState,
  isRoomDestinationState,
  isSpaceThreadsPage,
  isThreadOverviewPage,
  OPENED_FROM_OUTSIDE_STATE,
  previousHistoryOrigin,
  requestOverviewCardReturn,
  RETURN_TO_ROOM_STATE,
  ROOM_DESTINATION_STATE,
  roomFocusEventOf,
  showsRoom,
  type HistoryPage,
} from '../routes/historyStack';
import { fillPreviousThreadPreview } from './previousThreadPreview';
import { getCanonicalAliasOrRoomId } from '../matrix/matrix';
import {
  addTagFilter,
  createDefaultRoomThreadFilterState,
  cycleSortMode,
  projectThreadFilterState,
  removeTagFilter,
  type ThreadFilterState,
  type ThreadSortFreezeState,
} from '../event-store/threads/roomThreadOverviewModel';
import { stripCrossRoomFilters } from '../event-store/threads/savedThreadViews';
import type { SavedViewsControls } from '../threads/overview/useSavedViewsFacet';
import { roomThreadFilterAtomFamily } from '../threads/overview/roomThreadFilterState';
import {
  getCompactRoomSectionsAtom,
  type CompactThreadLayout,
} from '../threads/overview/compactRoomSections';
import type { UpdateThreadFilters } from '../threads/overview/threadFilterFacets';
import { useDebouncedThreadSearch } from '../threads/overview/useDebouncedThreadSearch';
import { isRoomTimelineFocus, type RoomViewMode } from '../navigation/roomViewMode';
import { ROUTE_PARAM_SEGMENT, routeSegment } from '../navigation/useRoomRouteParams';
import { useRoomThreadSummaryState } from '../event-store/threads/useRoomThreadSummaryState';
import { toggleThreadPerson } from '../event-store/threads/threadPeopleFilter';
import { useThreadRootEvent } from '../threads/useThreadRootEvent';
import {
  findThreadRoom,
  isConfirmedMatrixEventId,
  isLocalEchoEventId,
} from '../event-store/threads/threadRouteUtils';
import {
  isAllThreadsEventRemoved,
  loadLatestCachedThreadEvents,
} from '../event-store/cache/eventRepository';
import { useViewScopedState } from '../timeline/roomTimelineViewScope';
import { getRoomThreadMode } from '../matrix/protocol/roomThreadMode';
import { useRoomViewMode } from '../navigation/useRoomViewMode';
import { rekeyRoomThreadExitTarget } from './rekeyRoomThreadExitTarget';
import { useRecordRecentThread } from './useRecordRecentThread';
import { getThreadListStep } from './threadListStep';

export type LiveRoomPeekFocus = {
  eventId: string;
  onlyIfUnsaved?: boolean;
  focusRoomTimeline?: boolean;
};

type UseRoomViewThreadStateOptions = {
  columnsAvailable?: boolean;
  enterLiveForwardPeek?: (threadId: string) => LiveThreadBackUnder | null;
  enterLiveRoomPeek?: (peekFocus?: LiveRoomPeekFocus) => LiveThreadBackUnder | null;
  eventId?: string;
  forkAt?: string;
  hasMindroomAgents?: boolean;
  hasPluginPanel?: boolean;
  room: Room;
  preserveOverviewOnOpen?: boolean;
  threadBodySwipeWithin?: RefObject<Element | null>;
  threadId?: string;
  viewOverride?: RoomViewMode;
};

export type RoomViewThreadState = {
  effectiveThreadId?: string;
  getFocusedRoomExit: () => LiveRoomPeekFocus | undefined;
  hasOverviewExit: () => boolean;
  handleAddTag: (tag: string) => void;
  handleShowSnoozed: () => void;
  handleShowIgnored: () => void;
  handleExitThread: (byKey?: true) => void;
  handleOpenThread: (threadId: string, compactOrder?: readonly string[]) => void;
  threadStep?: ThreadStep;
  handleThreadRootDeleted: () => void;
  /** The open thread failed to load in this room (`ThreadView`'s `onThreadLoadError`). */
  handleThreadLoadError: (threadId: string) => void;
  handleRemoveTag: (tag: string) => void;
  handleReset: () => void;
  handleSearchQueryChange: (query: string) => void;
  flushSearch: (query: string, clearFreeText?: boolean) => void;
  handleSortDirectionChange: () => void;
  handleToggleThreadSortFreeze: () => void;
  handleSelectLayout: (layout: CompactThreadLayout) => void;
  handleUpdateFilters: UpdateThreadFilters;
  handleToggleForMe: () => void;
  handleTogglePerson: (userId: string) => void;
  handleRoomMessageSent: (eventId: string) => boolean;
  savedViewsControls: SavedViewsControls;
  searchResetKey: number;
  setThreadSortFreezeState: Dispatch<SetStateAction<ThreadSortFreezeState | null>>;
  storeThreadSummary: ReturnType<typeof useRoomThreadSummaryState>['storeThreadSummary'];
  summaryMap: Map<string, ThreadSummaryInfo>;
  threadFilterState: ThreadFilterState;
  threadSortFreezeState: ThreadSortFreezeState | null;
  /** Compact shows its cards in sections: Open, Working, Later and Done. */
  threadSections: boolean;
  /** Wide Compact views transpose workflow sections into collapsible side-by-side columns. */
  threadColumns: boolean;
  /** The open thread is not in this room, and no joined room the client knows holds it. */
  threadNotFound: boolean;
  viewMode: RoomViewMode;
};

// Room filters are shared, but the persisted sort belongs to Compact.
const withCompactSort = (next: ThreadFilterState, stored: ThreadFilterState | null) => ({
  ...next,
  sortBy: stored?.sortBy ?? 'lastReply',
  sortDirection: stored?.sortDirection ?? 'desc',
});

type ThreadSortPair = Pick<ThreadFilterState, 'sortBy' | 'sortDirection'>;

export const useRoomViewThreadState = ({
  columnsAvailable = false,
  enterLiveForwardPeek,
  enterLiveRoomPeek,
  eventId,
  forkAt,
  hasMindroomAgents = true,
  hasPluginPanel = false,
  preserveOverviewOnOpen,
  room,
  threadBodySwipeWithin,
  threadId,
  viewOverride,
}: UseRoomViewThreadStateOptions): RoomViewThreadState => {
  const { t } = useTranslation();
  const { roomId } = room;
  const mx = useMatrixClient();
  const userId = mx.getSafeUserId();
  const sessionId = useMemo(() => createSessionId(mx.getHomeserverUrl(), userId), [mx, userId]);

  const { viewMode: effectiveViewMode } = useRoomViewMode(roomId, { viewOverride });
  const threadFilterAtom = useMemo(
    () => roomThreadFilterAtomFamily(userId, roomId),
    [roomId, userId]
  );
  const [storedThreadFilterState, setThreadFilterState] = useAtom(threadFilterAtom);
  const defaultFilters = useMemo(
    () =>
      createDefaultRoomThreadFilterState(effectiveViewMode === 'compact' ? 'compact' : 'threads'),
    [effectiveViewMode]
  );
  const [threadsSortOverride, setThreadsSortOverride] = useViewScopedState<ThreadSortPair | null>(
    `${roomId}||${effectiveViewMode}`,
    () => null
  );
  const baseThreadFilterState = storedThreadFilterState ?? defaultFilters;
  const effectiveThreadFilterState = useMemo(() => {
    const { sortBy, sortDirection } = threadsSortOverride ?? defaultFilters;
    const state =
      effectiveViewMode === 'threaded'
        ? { ...baseThreadFilterState, sortBy, sortDirection }
        : baseThreadFilterState;
    return stripCrossRoomFilters(
      projectThreadFilterState(state, hasMindroomAgents),
      hasMindroomAgents
    );
  }, [
    baseThreadFilterState,
    defaultFilters,
    effectiveViewMode,
    hasMindroomAgents,
    threadsSortOverride,
  ]);
  const [compactSections, updateCompactSections] = useAtom(
    useMemo(() => getCompactRoomSectionsAtom(userId), [userId])
  );
  // Only agent rooms have the workflow buckets; a room without agents keeps its cards' sort.
  const threadSections = effectiveViewMode === 'compact' && hasMindroomAgents && compactSections.on;
  const threadColumns = threadSections && columnsAvailable && compactSections.columns;
  const lastExitedThread = useAtomValue(lastExitedThreadAtom);
  const setLastExitedThread = useSetAtom(lastExitedThreadAtom);
  const [threadSortFreezeState, setThreadSortFreezeState] = useState<ThreadSortFreezeState | null>(
    null
  );
  const effectiveThreadSortFreezeState = !threadSections ? threadSortFreezeState : null;
  const { summaryMap, storeThreadSummary } = useRoomThreadSummaryState({
    roomId,
    sessionId,
  });
  const threadRootId = useThreadRootEvent(room, threadId);
  const effectiveThreadId = threadRootId ?? threadId;
  const { navigatePath, navigateRoom, navigateRoomFocusEvent, navigateRoomThread } =
    useRoomNavigate({ currentThreadId: effectiveThreadId });

  // Leaving a thread leads to its room, except when opened from an All Threads overview, where it
  // returns with the overview's selection intact. Opened from the room or an overview, it steps
  // back to that entry (on native iOS and in the iOS home screen app, the origin
  // path replaces the thread instead); from anywhere else (Activity, search, another room's link),
  // `toRoom` puts the room in the thread's place, so the browser's back still returns to where the
  // thread was opened from. An explicit destination return instead restores the source entry.
  const locationContext = useContext(UNSAFE_LocationContext);
  const location = locationContext?.location;
  const navigationType = locationContext?.navigationType;
  const locationKey = location?.key;
  const locationState: unknown = location?.state;
  // Replacing a thread's address with its canonical room or root is still the same visit.
  const destinationState = useMemo(() => {
    if (!isRoomDestinationState(locationState)) return undefined;
    return {
      ...ROOM_DESTINATION_STATE,
      ...(isDestinationReturnState(locationState) && DESTINATION_RETURN_STATE),
      ...(isRecord(locationState) &&
        locationState.openedFromOutside === true &&
        OPENED_FROM_OUTSIDE_STATE),
    };
  }, [locationState]);

  const resolveThreadExit = useCallback(
    (rendering = false) => {
      if (!effectiveThreadId) return { returnsToRoom: false, returnsToSpaceThreads: false };
      const browserHistoryState: unknown =
        typeof window !== 'undefined' ? (window as Partial<Window>).history?.state : undefined;
      const historyExitTarget = location
        ? getLocationRoomThreadExitTarget(location)
        : getRoomThreadExitTargetFromHistoryState(browserHistoryState);
      const addresses = [roomId, getCanonicalAliasOrRoomId(mx, roomId)];
      const threadIds = [threadId, effectiveThreadId].filter((id): id is string => !!id);
      const activeSessionId = getActiveSession()?.sessionId;
      const account = activeSessionId ?? sessionId;
      const stack =
        location && destinationState && isDestinationReturnState(destinationState)
          ? historyAt(location, account, navigationType)
          : undefined;
      const source = stack?.entries[stack.index - 1];
      const returnsToDestinationSource = !!source && source.sessionId === account;
      const validateTarget = (target?: RoomThreadExitTarget) =>
        target?.roomId === roomId &&
        threadIds.includes(target.threadId) &&
        (target.sessionId === undefined || target.sessionId === account)
          ? target
          : undefined;
      const currentTarget = validateTarget(historyExitTarget);
      const isCurrentThread = (page: HistoryPage) => showsRoom(page, addresses, threadIds);
      const currentEntry = currentHistoryLocation();
      const canLookBack =
        !currentTarget?.useRecordedExit && currentEntry && isCurrentThread(currentEntry);
      const threadOrigin = canLookBack
        ? previousHistoryOrigin((page) => !isCurrentThread(page))
        : undefined;

      // A reply permalink can lack its own overview marker. Recover it only from the entry that
      // opened this run of the same thread, never from a different thread further back.
      const recovered =
        location && !historyExitTarget
          ? resolveRecordedOverviewOrigin(
              { mx, location, currentThreadId: effectiveThreadId },
              activeSessionId,
              rendering ? navigationType : undefined
            )
          : undefined;
      const overviewTarget = currentTarget?.returnToOrigin ? currentTarget : recovered?.target;
      const overviewPath = overviewTarget?.exitPath;
      const recordedPage = overviewPath ? historyPageOf(overviewPath) : undefined;
      const overview =
        recordedPage && isThreadOverviewPage(recordedPage) ? recordedPage : undefined;
      const origin =
        recovered?.origin ??
        (overview && canLookBack
          ? previousHistoryOrigin(
              (page) => page.pathname === overview.pathname && page.search === overview.search
            )
          : threadOrigin);
      const originPath = overview ? overviewPath : (origin?.path ?? currentTarget?.exitPath);
      const originPage = overview ?? (originPath ? historyPageOf(originPath) : undefined);
      const returnsToRoom = !!originPage && showsRoom(originPage, addresses, ['']);
      const originFocusEventId = returnsToRoom ? roomFocusEventOf(originPage) : undefined;
      const originTimelineFocus =
        returnsToRoom &&
        isRoomTimelineFocus(
          mx,
          roomId,
          routeSegment(originPage.pathname, ROUTE_PARAM_SEGMENT.roomIdOrAlias),
          new URLSearchParams(originPage.search)
        );
      const originPeekFocus: LiveRoomPeekFocus | undefined = originFocusEventId
        ? {
            eventId: originFocusEventId,
            ...(originTimelineFocus ? { focusRoomTimeline: true } : { onlyIfUnsaved: true }),
          }
        : undefined;
      const returnsToOverview = !!overview;
      const returnsToSpaceThreads = !!overview && isSpaceThreadsPage(overview);
      return {
        exitTarget: returnsToOverview ? overviewTarget : currentTarget,
        origin,
        originPath,
        originPeekFocus,
        returnsToRoom,
        returnsToOverview,
        returnsToSpaceThreads,
        returnsToDestinationSource,
      };
    },
    [destinationState, effectiveThreadId, location, mx, navigationType, roomId, sessionId, threadId]
  );

  const leaveThread = useCallback(
    (toRoom: () => void, byKey?: true) => {
      const {
        exitTarget,
        origin,
        originPath,
        returnsToDestinationSource,
        returnsToRoom,
        returnsToOverview,
      } = resolveThreadExit();
      if (returnsToDestinationSource) {
        // Keep the original entry's URL, state, and composer rather than reconstructing a route.
        window.history.back();
        return;
      }
      // The room itself (with no thread open in it) or the All Threads overview that opened it.
      if (!originPath || (!returnsToRoom && !returnsToOverview)) {
        toRoom();
        return;
      }
      const historyBack =
        (exitTarget?.useHistoryBack ?? !isNativeIOS()) && !isIOSStandaloneWebApp();
      // Legacy overview entries replaced thread hops, so without an index one Back is enough.
      let steps: number | undefined = origin?.steps ?? 1;
      const overviewIndex = returnsToOverview ? exitTarget?.overviewHistoryIndex : undefined;
      if (historyBack && !origin && overviewIndex !== undefined) {
        const currentIndex = getRouterHistoryIndex(window.history.state);
        steps =
          currentIndex !== undefined && currentIndex > overviewIndex
            ? currentIndex - overviewIndex
            : undefined;
      }
      if (byKey === true && returnsToOverview && exitTarget?.overviewCard)
        requestOverviewCardReturn(mx, originPath, exitTarget.overviewCard);
      if (!historyBack || steps === undefined) {
        navigatePath(originPath, {
          replace: true,
          ...(returnsToRoom ? { state: RETURN_TO_ROOM_STATE } : {}),
        });
      } else if (steps === 1) window.history.back();
      else window.history.go(-steps);
    },
    [mx, navigatePath, resolveThreadExit]
  );

  const spaceUnderLayer = useSpaceUnderLayer();
  const spaceUnderLayerRef = useLatestRef(spaceUnderLayer);
  const allThreadsUnderLayerRef = useLatestRef(useAllThreadsUnderLayer());
  const enterLiveRoomPeekRef = useLatestRef(enterLiveRoomPeek);
  const enterLiveForwardPeekRef = useLatestRef(enterLiveForwardPeek);
  const activeBackSlideRef = useRef<LiveSlideHandle | null>(null);

  const commitExitThread = useCallback(
    (byKey?: true) => {
      if (!effectiveThreadId) return;
      setLastExitedThread({ roomId, threadId: effectiveThreadId });
      leaveThread(
        () => navigateRoomFocusEvent(roomId, effectiveThreadId, { replace: true }),
        byKey
      );
    },
    [effectiveThreadId, leaveThread, navigateRoomFocusEvent, roomId, setLastExitedThread]
  );

  // Cancel any in-flight Back slide if the route/thread changes externally before commit.
  useEffect(
    () => () => {
      const pending = activeBackSlideRef.current;
      if (!pending) return;
      activeBackSlideRef.current = null;
      pending.skip(false);
    },
    [effectiveThreadId, locationKey, roomId]
  );

  const resolveBackUnder = useCallback((): LiveThreadBackUnder | null => {
    if (!effectiveThreadId) return null;
    const {
      originPeekFocus,
      returnsToDestinationSource,
      returnsToRoom,
      returnsToOverview,
      returnsToSpaceThreads,
    } = resolveThreadExit();
    // The destination's live timeline is not the source; use the neutral swipe backdrop.
    if (returnsToDestinationSource) return null;
    if (returnsToSpaceThreads) {
      return spaceUnderLayerRef.current?.enterLiveSpaceThreadsPeek() ?? null;
    }
    if (returnsToOverview) {
      return allThreadsUnderLayerRef.current?.enterLiveAllThreadsPeek() ?? null;
    }
    const peekFocus = returnsToRoom ? originPeekFocus : { eventId: effectiveThreadId };
    return enterLiveRoomPeekRef.current?.(peekFocus) ?? null;
  }, [
    allThreadsUnderLayerRef,
    effectiveThreadId,
    enterLiveRoomPeekRef,
    resolveThreadExit,
    spaceUnderLayerRef,
  ]);

  const startAnimatedBack = useCallback(
    (onCommit: () => void): boolean => {
      if (!effectiveThreadId) return false;
      // Ignore duplicate Back taps while a swipe, Back slide or commit handoff is in progress.
      if (
        isInteractiveSwipeActive(true) ||
        getActiveLiveSlideDirection() === 'back' ||
        isLiveHandoffActive()
      ) {
        return true;
      }
      // Do not silently drop Back when a forward push slide is mid-flight: finish it and proceed.
      if (getActiveLiveSlideDirection() === 'forward') skipActiveLiveSlide();
      if (!canPlayLiveSlide()) return false;
      const live = resolveBackUnder();
      if (!live) return false;
      const handle = playLiveSlide({
        direction: 'back',
        ...live,
        onCommit: () => {
          activeBackSlideRef.current = null;
          onCommit();
        },
      });
      activeBackSlideRef.current = handle;
      void handle.finished.finally(() => {
        if (activeBackSlideRef.current === handle) activeBackSlideRef.current = null;
      });
      return true;
    },
    [effectiveThreadId, resolveBackUnder]
  );

  const handleExitThread = useCallback(
    (byKey?: true) => {
      if (!effectiveThreadId) return;
      const commit = () => commitExitThread(byKey);
      if (!startAnimatedBack(commit)) commit();
    },
    [commitExitThread, effectiveThreadId, startAnimatedBack]
  );

  // A deleted unsent root no longer exists, so swipe-forward must not reopen it and the
  // room must not try to focus it.
  const handleThreadRootDeleted = useCallback(
    () => leaveThread(() => navigateRoom(roomId, undefined, { replace: true })),
    [leaveThread, navigateRoom, roomId]
  );

  // An event is its room's, so a thread whose event another joined room holds is that room's:
  // a thread that does not load here opens there, in place of this address. A thread no joined
  // room holds and of which this room's event cache holds nothing either shows as not found.
  // A different permalink target may be readable even without the root, so retry on target changes.
  const [missingThreadId, setMissingThreadId] = useViewScopedState<string | undefined>(
    `${roomId}|${effectiveThreadId ?? ''}|${eventId ?? ''}`,
    () => undefined
  );
  const threadNotFound = !!effectiveThreadId && missingThreadId === effectiveThreadId;
  const handleThreadLoadError = useCallback(
    (failedThreadId: string) => {
      const threadRoom = findThreadRoom(mx.getRooms(), failedThreadId);
      if (threadRoom) {
        navigateRoomThread(threadRoom.roomId, failedThreadId, eventId, {
          replace: true,
          preserveOverviewOrigin: true,
          ...(destinationState && { state: destinationState }),
        });
        return;
      }
      loadLatestCachedThreadEvents(sessionId, roomId, failedThreadId, 1)
        .then((page) => {
          if (!page.rootEvent && page.events.length === 0) setMissingThreadId(failedThreadId);
        })
        .catch(() => setMissingThreadId(failedThreadId));
    },
    [destinationState, eventId, mx, navigateRoomThread, roomId, sessionId, setMissingThreadId]
  );

  const handleOpenThread = useCallback(
    (openedThreadId: string, compactOrder?: readonly string[]) => {
      if (
        !threadId &&
        isConfirmedMatrixEventId(openedThreadId) &&
        compactOrder?.includes(openedThreadId)
      ) {
        navigateRoomThread(roomId, openedThreadId, undefined, {
          preserveOverviewOrigin: preserveOverviewOnOpen,
          listOrder: compactOrder
            .filter(isConfirmedMatrixEventId)
            .map((id) => ({ roomId, threadId: id })),
        });
      } else if (preserveOverviewOnOpen) {
        navigateRoomThread(roomId, openedThreadId, undefined, { preserveOverviewOrigin: true });
      } else navigateRoomThread(roomId, openedThreadId);
    },
    [navigateRoomThread, preserveOverviewOnOpen, roomId, threadId]
  );

  const threadStep = getThreadListStep(
    mx,
    sessionId,
    locationState,
    roomId,
    effectiveThreadId,
    navigateRoomThread,
    hasPluginPanel
  );

  const handleSwipeForwardToThread = useCallback(() => {
    if (effectiveViewMode === 'classic') return;
    if (threadId) return;
    if (!lastExitedThread || lastExitedThread.roomId !== roomId) return;

    const targetThreadId = lastExitedThread.threadId;
    navigateRoomThread(roomId, targetThreadId);
    setLastExitedThread(null);
  }, [
    effectiveViewMode,
    lastExitedThread,
    navigateRoomThread,
    roomId,
    setLastExitedThread,
    threadId,
  ]);

  const previousThreadForSwipe = () => {
    if (!isNativeIOS() || !threadBodySwipeWithin || !effectiveThreadId) return undefined;
    if (resolveThreadExit().returnsToDestinationSource) return undefined;
    const session = getActiveSession()?.sessionId ?? sessionId;
    const frame = resolvePreviousThread(mx, locationState, roomId, effectiveThreadId, session);
    if (frame && isAllThreadsEventRemoved(session, frame.roomId, frame.threadId)) return undefined;
    return frame;
  };
  const swipeBack = (fallback = handleExitThread) => {
    const previous = previousThreadForSwipe();
    if (previous) navigatePath(previous.path, { replace: true, state: previous.state });
    else fallback();
  };

  const beginThreadBackSwipe = ({ dirSign }: { dirSign: 1 | -1 }) => {
    if (!effectiveThreadId) return null;
    const previous = previousThreadForSwipe();
    return createLiveBackSwipeScene({
      dirSign,
      onCommit: previous ? () => swipeBack(commitExitThread) : commitExitThread,
      enterLiveUnder: previous ? () => null : resolveBackUnder,
      fillBackdrop: previous
        ? (backdrop) =>
            fillPreviousThreadPreview(backdrop, mx, previous, t, threadBodySwipeWithin?.current)
        : undefined,
    });
  };

  const beginThreadForwardSwipe = useCallback(
    ({ dirSign }: { dirSign: 1 | -1 }) => {
      if (!lastExitedThread || lastExitedThread.roomId !== roomId) return null;
      const targetThreadId = lastExitedThread.threadId;
      return createLiveForwardSwipeScene({
        dirSign,
        onCommit: handleSwipeForwardToThread,
        enterLiveOver: () => enterLiveForwardPeekRef.current?.(targetThreadId) ?? null,
      });
    },
    [enterLiveForwardPeekRef, handleSwipeForwardToThread, lastExitedThread, roomId]
  );

  // A side panel in the conversation's place leaves the swipes to the page.
  const behindPanel = useAtomValue(conversationBehindPanelAtom);
  const swipes = effectiveViewMode !== 'classic' && !behindPanel;
  useEdgeSwipeBack(swipeBack, swipes && !!threadId, {
    allowBodyStart: !!threadBodySwipeWithin && isMobileTouchPlatform(),
    bodyWithin: threadBodySwipeWithin,
    priority: SWIPE_PRIORITY.PAGE,
    begin: beginThreadBackSwipe,
  });
  useEdgeSwipeForward(
    handleSwipeForwardToThread,
    swipes && !threadId && lastExitedThread?.roomId === roomId,
    {
      priority: SWIPE_PRIORITY.PAGE,
      begin: beginThreadForwardSwipe,
    }
  );

  // Android hardware Back: when a single `window.history.back()` exits this filling phone thread
  // to its live room or overview under-layer, slide out first and preserve exact
  // `window.history.back()` (never substituting `leaveThread()`).
  useEffect(() => {
    if (!swipes || !effectiveThreadId) return undefined;
    return registerLiveHistoryBackSlide(() => {
      const { origin, returnsToRoom, returnsToOverview } = resolveThreadExit();
      if ((!returnsToRoom && !returnsToOverview) || (origin && origin.steps !== 1)) {
        return false;
      }
      return startAnimatedBack(() => window.history.back());
    });
  }, [effectiveThreadId, resolveThreadExit, startAnimatedBack, swipes]);

  const searchContext = useLatestRef({ defaultFilters, effectiveViewMode, hasMindroomAgents });
  const commitFilter = useCallback<UpdateThreadFilters>(
    (update) =>
      setThreadFilterState((stored) => {
        const context = searchContext.current;
        const next = update(stored ?? context.defaultFilters);
        return context.effectiveViewMode === 'compact' ? next : withCompactSort(next, stored);
      }),
    [searchContext, setThreadFilterState]
  );
  // Agent controls can become available while a query is pending.
  const readAgentAvailability = useCallback(
    () => searchContext.current.hasMindroomAgents,
    [searchContext]
  );
  const {
    update: handleUpdateFilters,
    search: handleSearchQueryChange,
    flush: flushSearch,
    clear: clearPendingSearch,
    read: readPendingSearch,
  } = useDebouncedThreadSearch(commitFilter, readAgentAvailability, {
    crossRoom: false,
    delayMs: 300,
  });

  const handleToggleForMe = useCallback(() => {
    handleUpdateFilters((base) => ({ ...base, forMe: !base.forMe }));
  }, [handleUpdateFilters]);

  // The People filter: checks or unchecks one person.
  const handleTogglePerson = useCallback(
    (userId: string) => {
      handleUpdateFilters((base) => ({ ...base, people: toggleThreadPerson(base.people, userId) }));
    },
    [handleUpdateFilters]
  );

  const handleSortDirectionChange = useCallback(() => {
    if (effectiveViewMode === 'threaded') {
      setThreadsSortOverride((override) => cycleSortMode(override ?? defaultFilters));
      return;
    }
    handleUpdateFilters((base) => ({ ...base, ...cycleSortMode(base) }));
  }, [defaultFilters, effectiveViewMode, handleUpdateFilters, setThreadsSortOverride]);

  const handleToggleThreadSortFreeze = useCallback(() => {
    setThreadSortFreezeState((currentState) =>
      currentState
        ? null
        : {
            controlSignature: null,
            orderedRootIds: [],
          }
    );
  }, []);

  const handleSelectLayout = useCallback(
    (layout: CompactThreadLayout) => {
      updateCompactSections({ type: 'SET_LAYOUT', layout });
    },
    [updateCompactSections]
  );

  const [searchResetKey, setSearchResetKey] = useState(0);
  const replaceFilters = useCallback(
    (state: ThreadFilterState, { keepUnset = false } = {}) => {
      clearPendingSearch();
      // An identical committed state still replaces whatever was typed into the draft.
      setSearchResetKey((key) => key + 1);
      setThreadFilterState((stored) => {
        if (effectiveViewMode === 'compact') return state;
        return keepUnset && stored === null ? null : withCompactSort(state, stored);
      });
    },
    [clearPendingSearch, effectiveViewMode, setThreadFilterState]
  );
  const handleReset = useCallback(() => {
    if (effectiveViewMode !== 'compact') setThreadsSortOverride(null);
    replaceFilters(defaultFilters, { keepUnset: true });
  }, [defaultFilters, effectiveViewMode, replaceFilters, setThreadsSortOverride]);

  const handleAddTag = useCallback(
    (tag: string) => {
      handleUpdateFilters((base) => addTagFilter(base, tag));
    },
    [handleUpdateFilters]
  );

  const handleRemoveTag = useCallback(
    (tag: string) => {
      handleUpdateFilters((base) => removeTagFilter(base, tag));
    },
    [handleUpdateFilters]
  );

  const handleShowSnoozed = useCallback(() => {
    handleUpdateFilters((base) => ({ ...base, snoozed: 'any' }));
  }, [handleUpdateFilters]);

  const handleShowIgnored = useCallback(() => {
    handleUpdateFilters((base) => ({ ...base, ignored: 'any' }));
  }, [handleUpdateFilters]);

  const handleRoomMessageSent = useCallback(
    (sentEventId: string): boolean => {
      if (effectiveViewMode !== 'compact' || threadId || effectiveThreadId) return false;
      if (getRoomThreadMode(room) === 'room') return false;
      if (!isConfirmedMatrixEventId(sentEventId) && !isLocalEchoEventId(sentEventId)) return false;

      navigateRoomThread(roomId, sentEventId);
      return true;
    },
    [effectiveThreadId, effectiveViewMode, navigateRoomThread, room, roomId, threadId]
  );

  useEffect(() => {
    setThreadSortFreezeState(null);
  }, [effectiveViewMode, roomId]);

  // A thread that opens ends the record of the one left before it. Only as it opens: leaving
  // records the thread while its address still names it, until the browser has stepped back.
  useEffect(() => {
    if (threadId) setLastExitedThread(null);
  }, [setLastExitedThread, threadId]);
  useEffect(() => {
    if (lastExitedThread && lastExitedThread.roomId !== roomId) {
      setLastExitedThread(null);
    }
  }, [lastExitedThread, roomId, setLastExitedThread]);

  useEffect(() => () => setLastExitedThread(null), [setLastExitedThread]);

  useEffect(() => {
    if (effectiveThreadFilterState.sortBy === 'natural') {
      setThreadSortFreezeState(null);
    }
  }, [effectiveThreadFilterState.sortBy]);

  useEffect(() => {
    if (!threadId || !effectiveThreadId || threadId === effectiveThreadId) return;

    const historyState: unknown = window.history.state;
    const historyExitTarget = location
      ? getLocationRoomThreadExitTarget(location)
      : getRoomThreadExitTargetFromHistoryState(historyState);
    let replacementState: Record<string, unknown> | undefined;
    const activeSessionId = getActiveSession()?.sessionId ?? sessionId;
    if (
      historyExitTarget?.roomId === roomId &&
      historyExitTarget.threadId === threadId &&
      (historyExitTarget.sessionId === undefined || historyExitTarget.sessionId === activeSessionId)
    ) {
      const historyUserState =
        typeof historyState === 'object' && historyState !== null && 'usr' in historyState
          ? historyState.usr
          : undefined;
      replacementState = withRoomThreadExitTargetState(
        locationState ?? historyUserState,
        rekeyRoomThreadExitTarget(historyExitTarget, effectiveThreadId)
      );
    }
    if (destinationState) replacementState = { ...replacementState, ...destinationState };

    navigateRoomThread(roomId, effectiveThreadId, eventId, {
      replace: true,
      ...(replacementState !== undefined ? { state: replacementState } : {}),
    });
  }, [
    destinationState,
    effectiveThreadId,
    eventId,
    location,
    locationState,
    navigateRoomThread,
    roomId,
    sessionId,
    threadId,
  ]);

  useRecordRecentThread(
    room,
    threadId,
    forkAt || effectiveViewMode === 'classic' ? undefined : effectiveThreadId,
    effectiveThreadId ? summaryMap.get(effectiveThreadId) : undefined
  );

  return {
    effectiveThreadId,
    getFocusedRoomExit: () => {
      const { exitTarget, originPath, originPeekFocus } = resolveThreadExit();
      return exitTarget?.exitPath === originPath && originPeekFocus?.focusRoomTimeline
        ? originPeekFocus
        : undefined;
    },
    hasOverviewExit: () => !!resolveThreadExit(true).returnsToOverview,
    handleAddTag,
    handleShowSnoozed,
    handleShowIgnored,
    handleExitThread,
    handleOpenThread,
    threadStep,
    handleThreadRootDeleted,
    handleThreadLoadError,
    handleRemoveTag,
    handleReset,
    handleSearchQueryChange,
    flushSearch,
    handleSortDirectionChange,
    handleToggleThreadSortFreeze,
    handleSelectLayout,
    handleUpdateFilters,
    handleToggleForMe,
    handleTogglePerson,
    handleRoomMessageSent,
    savedViewsControls: {
      onApplyView: (state) => {
        setThreadSortFreezeState(null);
        if (effectiveViewMode === 'threaded') {
          const { sortBy, sortDirection } = state;
          setThreadsSortOverride(
            sortBy === 'natural' && sortDirection === 'desc' ? null : { sortBy, sortDirection }
          );
        }
        replaceFilters(state);
      },
      getCurrentViewState: () => readPendingSearch(effectiveThreadFilterState),
    },
    searchResetKey,
    setThreadSortFreezeState,
    storeThreadSummary,
    summaryMap,
    threadFilterState: effectiveThreadFilterState,
    threadSortFreezeState: effectiveThreadSortFreezeState,
    threadSections,
    threadColumns,
    threadNotFound,
    viewMode: effectiveViewMode,
  };
};
