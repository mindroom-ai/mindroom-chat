import {
  type CSSProperties,
  type RefObject,
  memo,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { flushSync } from 'react-dom';
import { NavigationType, UNSAFE_LocationContext } from 'react-router-dom';
import { useAtomValue, useSetAtom, useStore } from 'jotai';
import { useTranslation } from 'react-i18next';
import type { MatrixClient, Room } from 'matrix-js-sdk';
import { ReactEditor } from 'slate-react';
import { KitButton } from '../ui/kit/Button';
import { useEditor } from '../editor/Editor';
import { Icon, Icons, Text } from 'folds';
import { Page, PageHero, PageHeroSection } from '../ui/page/Page';
import { ScreenSize, useScreenSizeContext } from '../lib/hooks/useScreenSize';
import { desktopBridge } from '../lib/nativeShell';
import { isNativeIOS } from '../native/nativeSso';
import { getRoomThreadExitTargetFromHistoryState } from '../routes/roomNavigateState';
import { useMatrixClient } from '../matrix/hooks/useMatrixClient';
import { usePowerLevelsContext } from '../matrix/hooks/usePowerLevels';
import { useRoomCreators } from '../matrix/hooks/useRoomCreators';
import { useRoomPermissions } from '../matrix/hooks/useRoomPermissions';
import { useStateEvent } from '../matrix/hooks/useStateEvent';
import { StateEvent } from '../matrix/types/room';
import { PendingSubmissionPane, usePendingThread } from '../composer/PendingSubmissionPane';
import { useRoomThreadMode } from '../matrix/hooks/useRoomThreadMode';
import { RoomInput, type RoomInputProps } from '../composer/RoomInput';
import { moveMessageDraft } from '../composer/roomInputDrafts';
import { useTypeToCompose } from '../composer/typeToCompose';
import { useSyncEngine } from '../event-store/engine/engineContext';
import type { ScrollAnchorMemory, ScrollAnchorSnapshot } from '../ui/scrollAnchorMemory';
import type { RoomRowsPlace } from '../timeline/roomTimelineScroll';
import { RoomTimeline, type RoomTimelineProps } from '../timeline/RoomTimeline';
import { RoomViewHeader, type RoomViewHeaderProps } from './RoomViewHeader';
import { PersonalStatusBar } from '../account/status/PersonalStatusBar';
import { MeetingCaptureStatus } from '../calls/transcription/MeetingCaptureStatus';
import { RoomHeaderSlot } from './RoomHeaderSlot';
import { ConversationCover } from './ConversationCover';
import {
  conversationBehindPanelAtom,
  conversationCoveredAtom,
  conversationUnderThreadAtom,
} from '../navigation/conversationCover';
import { useLatestRef } from '../lib/hooks/useLatestRef';
import { useInert } from '../lib/hooks/useInert';
import { usePanePaused } from '../lib/hooks/usePaneCollapsed';
import { ROOM_MESSAGES_VIEW, useShownConversationView } from '../navigation/conversationView';
import { focusedRoomViewMode } from '../navigation/roomViewMode';
import { type ThreadOverviewIdentity } from '../navigation/threadNavigation';
import {
  CONVERSATION_MIN_WIDTH,
  ResizablePanel,
  SIDE_PANEL_MAX_WIDTH,
} from '../ui/panels/ResizablePanel';
import { ThreadContextBanner } from '../threads/ThreadContextBanner';
import { CrossRoomForkDraftBanner } from '../threads/fork/CrossRoomForkDraftBanner';
import { isConfirmedMatrixEventId } from '../event-store/threads/threadRouteUtils';
import { isEventId } from '../lib/matrixIds';
import {
  canPlayLiveSlide,
  completeLiveSlideHandoff,
  isLiveSlideSyncExit,
  playLiveSlide,
  SWIPE_THREAD_STAGE,
  SWIPE_UNDER_THREAD,
  type LiveThreadBackUnder,
} from '../navigation/phonePageSlide';
import { phoneLayerOpenAtom } from '../navigation/phoneNavDrawer';
import { useSpaceUnderLayer } from '../spaces/spaceUnderLayerContext';
import { useAllThreadsUnderLayer } from '../threads/all/allThreadsUnderLayerContext';
import { useRoomViewThreadState, type LiveRoomPeekFocus } from './useRoomViewThreadState';
import { ThreadView } from './ThreadView';
import { ComposerNotice, ConversationLayout } from './ConversationLayout';
import { useLocalEchoRoot } from './useLocalEchoRoot';
import { isThreadColumnKey, noteThreadColumnKey } from './useRoomEscapeReadReceipts';
import { useThreadKeys } from './useThreadKeys';
import { useCompactColumnsAvailable } from '../threads/overview/useCompactColumnsAvailable';
import { useRoomOverviewReuse } from '../threads/overview/roomOverviewReuse';
import { COLUMN_STYLE, THREAD_COLUMN_WIDTH_KEY, useThreadLayout } from './threadLayout';

const BACKGROUND_JOB_CANCEL_EVENT = 'io.mindroom.background_job_cancel';
const ForegroundThreadView = memo(ThreadView);
const NOOP = () => undefined;
// Spaces can remount the room under a thread. Keep only its saved scroll, not the view.
type RoomScrollPlace = { compact?: ScrollAnchorSnapshot; rows?: RoomRowsPlace };
const roomScrollAcrossSwipes = new WeakMap<MatrixClient, Map<string, RoomScrollPlace>>();
/** The thread column opens this wide, and may take what the messages beside it can spare. */
const THREAD_COLUMN_DEFAULT_WIDTH = 480;
// The page's own style (Page), and with the thread column beside the room area.
const PAGE_STYLE: CSSProperties = { minHeight: 0, minWidth: 0 };
const PAGE_ROW_STYLE: CSSProperties = { ...PAGE_STYLE, flexDirection: 'row' };

export type RoomViewProps = Omit<
  RoomViewHeaderProps,
  'threadId' | 'threadFilterState' | 'passive' | 'openPoll' | 'onDismissFilterBarReveal'
> & {
  room: Room;
  isAgentDm?: boolean;
  eventId?: string;
  threadId?: string;
  mainThreadDraftRef?: RoomInputProps['draftAppendRef'];
  /** The open thread is a fork draft from this message of it (`ThreadView`). */
  forkAt?: string;
  /** Validated cross-room fork draft to show in the thread column (`ThreadView`). */
  crossRoomFork?: { sourceRoom: Room; threadId: string; forkAt: string };
  /** Back action for an open cross-room fork draft. */
  onExitCrossRoomFork?: () => void;
  /** The route asks to show `eventId` in the room timeline rather than in its thread. */
  focusEventInRoom?: boolean;
  /** The router's key of the history entry whose address this is. */
  entryKey?: string;
  /** Whether the router pushed that entry (a link followed), not replaced or returned to it. */
  entryPushed?: boolean;
  /** Whether the app's Back put that entry in a thread's place (`RETURN_TO_ROOM_STATE`). */
  entryReturned?: boolean;
  onThreadLoadError?: (threadId: string) => void;
  onKeepThread?: (exit: () => void) => void;
  hasKeptThread?: boolean;
  hasPluginPanel?: boolean;
  keepThreadOverview?: ThreadOverviewIdentity;
  allowKeepDrag?: boolean;
  onSwapThreads?: () => void;
};

/**
 * The main area of a room: the room's own messages (Compact cards or the Full timeline) under a
 * floating header and footer, with background jobs above the composer (`ConversationLayout`), and
 * the open thread in a column of its own (`ThreadView`, with its own composer), beside the
 * messages where the person chose it and the page has room (`useThreadLayout`), else filling the
 * page. Filling it, the column shows the room's header and the room's conversation goes from under
 * it; its rows keep their place for the way back. Show beside and Show in full change only the
 * column's width, so a thread never moves between composers.
 */
export function RoomView(props: RoomViewProps) {
  const {
    room,
    eventId,
    threadId,
    forkAt,
    crossRoomFork,
    mainThreadDraftRef,
    onExitCrossRoomFork,
    focusEventInRoom,
    entryKey,
    entryPushed,
    entryReturned,
    hasMindroomAgents,
    isAgentDm = false,
    onThreadLoadError,
    onKeepThread,
    hasKeptThread,
    hasPluginPanel,
    keepThreadOverview,
    allowKeepDrag,
    onSwapThreads,
    ...headerProps
  } = props;
  // A local peek changes state, not incoming props. Keep the header passed to the thread stable.
  const headerPropsRef = useRef<{ source: RoomViewProps; value: typeof headerProps }>(undefined);
  if (headerPropsRef.current?.source !== props)
    headerPropsRef.current = { source: props, value: headerProps };
  const stableHeaderProps = headerPropsRef.current.value;
  const { t } = useTranslation();
  const client = useMatrixClient();
  const editor = useEditor();
  const engine = useSyncEngine();
  const { roomId } = room;
  const areaRef = useRef<HTMLDivElement>(null);
  const columnRef = useRef<HTMLDivElement>(null);
  const conversationRef = useRef<HTMLDivElement>(null);
  const pageRef = useRef<HTMLDivElement>(null);
  const compactRoomScrollStateRef = useRef<ScrollAnchorMemory>(new Map());
  const threadReturnPlaceRef = useRef<RoomRowsPlace>(undefined);

  const myUserId = client.getSafeUserId();
  const permissions = useRoomPermissions(useRoomCreators(room), usePowerLevelsContext());
  const canMessage = permissions.event('m.room.message', myUserId);
  // Cancelling a background job sends an event, so it takes that event's power level.
  const canCancelJobs = permissions.event(BACKGROUND_JOB_CANCEL_EVENT, myUserId);

  const phone = useScreenSizeContext() === ScreenSize.Mobile;
  const phoneLayerOpen = useAtomValue(phoneLayerOpenAtom);
  const spaceUnderLayer = useSpaceUnderLayer();
  const allThreadsUnderLayer = useAllThreadsUnderLayer();
  type LiveLayerState =
    | null
    | { kind: 'back-peek' | 'forward-push'; focus?: LiveRoomPeekFocus }
    | { kind: 'forward-peek'; threadId: string };
  const [liveLayer, setLiveLayer] = useState<LiveLayerState>(null);
  const phoneRef = useRef(phone);
  phoneRef.current = phone;
  const columnOpenRef = useRef(false);
  const columnFillsRef = useRef(false);
  const crossRoomForkRef = useRef(Boolean(crossRoomFork));
  crossRoomForkRef.current = Boolean(crossRoomFork);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const enterLiveRoomPeek = useCallback(
    (peekFocus?: LiveRoomPeekFocus): LiveThreadBackUnder | null => {
      const stage = pageRef.current;
      const under = areaRef.current;
      if (!columnFillsRef.current || crossRoomForkRef.current || !stage || !under) return null;
      const over = stage.querySelector<HTMLElement>(':scope > [data-testid="thread-column"]');
      if (!over) return null;

      const savedReturnPlace = threadReturnPlaceRef.current;
      const savedCompactScroll = compactRoomScrollStateRef.current.get(roomId);
      const hasSavedReturnPlace = savedReturnPlace?.roomId === roomId;
      const focus =
        peekFocus && (!peekFocus.onlyIfUnsaved || (!savedCompactScroll && !hasSavedReturnPlace))
          ? peekFocus
          : undefined;

      stage.setAttribute(SWIPE_THREAD_STAGE, '');
      under.setAttribute(SWIPE_UNDER_THREAD, '');
      try {
        flushSync(() => setLiveLayer({ kind: 'back-peek', focus }));
      } catch (error) {
        stage.removeAttribute(SWIPE_THREAD_STAGE);
        under.removeAttribute(SWIPE_UNDER_THREAD);
        throw error;
      }

      return {
        stage,
        over,
        under,
        exit(committed) {
          if (mountedRef.current && pageRef.current) {
            const restore = !committed || columnFillsRef.current;
            const clear = () => setLiveLayer((prev) => (prev?.kind === 'back-peek' ? null : prev));
            // Commit collapse synchronously before removing layer markers and before restoring
            // scroll refs so preview effect cleanups cannot clobber the saved room position.
            if (restore) {
              if (isLiveSlideSyncExit()) flushSync(clear);
              else clear();
              threadReturnPlaceRef.current = savedReturnPlace;
              if (savedCompactScroll) {
                compactRoomScrollStateRef.current.set(roomId, savedCompactScroll);
              } else {
                compactRoomScrollStateRef.current.delete(roomId);
              }
            }
          }
          stage.removeAttribute(SWIPE_THREAD_STAGE);
          under.removeAttribute(SWIPE_UNDER_THREAD);
        },
      };
    },
    [roomId]
  );

  const enterLiveForwardPeek = useCallback((targetThreadId: string): LiveThreadBackUnder | null => {
    const stage = pageRef.current;
    const under = areaRef.current;
    if (
      !phoneRef.current ||
      columnOpenRef.current ||
      crossRoomForkRef.current ||
      !stage ||
      !under
    ) {
      return null;
    }

    stage.setAttribute(SWIPE_THREAD_STAGE, '');
    under.setAttribute(SWIPE_UNDER_THREAD, '');
    try {
      flushSync(() => setLiveLayer({ kind: 'forward-peek', threadId: targetThreadId }));
    } catch (error) {
      stage.removeAttribute(SWIPE_THREAD_STAGE);
      under.removeAttribute(SWIPE_UNDER_THREAD);
      throw error;
    }

    const over = stage.querySelector<HTMLElement>(':scope > [data-testid="thread-column"]');
    if (!over) {
      if (mountedRef.current) {
        flushSync(() => setLiveLayer((prev) => (prev?.kind === 'forward-peek' ? null : prev)));
      }
      stage.removeAttribute(SWIPE_THREAD_STAGE);
      under.removeAttribute(SWIPE_UNDER_THREAD);
      return null;
    }

    return {
      stage,
      over,
      under,
      exit() {
        if (mountedRef.current) {
          const clear = () => setLiveLayer((prev) => (prev?.kind === 'forward-peek' ? null : prev));
          if (isLiveSlideSyncExit()) flushSync(clear);
          else clear();
        }
        stage.removeAttribute(SWIPE_THREAD_STAGE);
        under.removeAttribute(SWIPE_UNDER_THREAD);
      },
    };
  }, []);

  const columnsAvailable = useCompactColumnsAvailable(areaRef);
  const threadLayout = useThreadLayout(pageRef);
  const threadFillsPage = !threadLayout.roomy || threadLayout.layout === 'full';
  const threadState = useRoomViewThreadState({
    columnsAvailable,
    room,
    threadId,
    forkAt,
    eventId,
    hasMindroomAgents,
    hasPluginPanel,
    preserveOverviewOnOpen: !phone && !!keepThreadOverview,
    viewOverride: stableHeaderProps.viewOverride?.viewMode,
    enterLiveForwardPeek,
    enterLiveRoomPeek,
    threadBodySwipeWithin: phone && threadFillsPage && !crossRoomFork ? columnRef : undefined,
  });
  const { effectiveThreadId: openThreadId, viewMode, handleExitThread } = threadState;
  const handleExitCrossRoomFork = useCallback(() => {
    onExitCrossRoomFork?.();
  }, [onExitCrossRoomFork]);
  const exitThreadColumn = crossRoomFork ? handleExitCrossRoomFork : handleExitThread;
  const columnOpen = !!openThreadId || !!crossRoomFork;
  // An upgraded room takes no more messages; its notice leads to the replacement.
  const tombstone = useStateEvent(room, StateEvent.RoomTombstone);
  const composerShown = canMessage && !tombstone;
  // Under a plugin's cover, behind a side panel or under the thread column filling the page, the
  // composer takes no keys.
  const covered = useAtomValue(conversationCoveredAtom);
  // A side panel in the page's place hides the thread column too; a plugin's cover leaves it.
  const behindPanel = useAtomValue(conversationBehindPanelAtom);
  // A Compact send whose root opens its thread: the focus, in the room's composer as it went, goes
  // on in the thread's composer, also where the column fills the page and the room's goes.
  const focusOpenedThread = useRef(false);
  const { handleRoomMessageSent } = threadState;
  const onRoomMessageSent = useCallback(
    (eventId: string) => {
      const opened = handleRoomMessageSent(eventId);
      const focused = areaRef.current?.ownerDocument.activeElement;
      focusOpenedThread.current = opened && !!focused && !!areaRef.current?.contains(focused);
      return opened;
    },
    [handleRoomMessageSent]
  );
  const roomMode = useRoomThreadMode(roomId, true);
  const pendingThread = usePendingThread(
    viewMode === 'compact' &&
      roomMode !== 'room' &&
      !columnOpen &&
      !liveLayer &&
      !covered &&
      !behindPanel &&
      composerShown
      ? `${roomId}:${entryKey ?? ''}`
      : undefined,
    onRoomMessageSent
  );
  const pendingFills = !!pendingThread.selected && threadFillsPage;
  const { handleThreadLoadError } = threadState;
  const threadLoadFailed = useCallback(
    (failedThreadId: string) => {
      onThreadLoadError?.(failedThreadId);
      handleThreadLoadError(failedThreadId);
    },
    [handleThreadLoadError, onThreadLoadError]
  );
  // Every open thread (or cross-room fork draft) shows in the column: beside the room's messages
  // while the person chose that and the page has room, else filling
  // the page, over the room's conversation. Only the vertical phone Compact overview stays mounted under it.
  columnOpenRef.current = columnOpen;
  const columnFills = columnOpen && threadFillsPage;
  columnFillsRef.current = columnFills;
  const roomOverviewReuse = useRoomOverviewReuse(room, true, columnFills);
  const previousOverviewThread = useRef({ room, openThreadId, columnFills });
  useLayoutEffect(() => {
    const previous = previousOverviewThread.current;
    if (previous.room === room && previous.openThreadId !== openThreadId) {
      // The retained listener records reads and replies even while a filling thread covers
      // the overview. On return the overview catches up without another close mark.
      const returnedToOverview = previous.columnFills && !columnFills && !openThreadId;
      if (previous.openThreadId && !returnedToOverview) {
        roomOverviewReuse?.markThreadChanged(previous.openThreadId);
      }
      if (openThreadId) roomOverviewReuse?.markThreadChanged(openThreadId);
    }
    previousOverviewThread.current = { room, openThreadId, columnFills };
  }, [columnFills, openThreadId, room, roomOverviewReuse]);

  // Detect same-room forward push (Room -> Thread) synchronously during render so
  // ConversationLayout stays uncollapsed as the live under-layer during the 280 ms slide.
  const route = useContext(UNSAFE_LocationContext);
  const navigationType = route?.navigationType;
  const nativePhoneThread = phone && columnFills && isNativeIOS();
  const returnedThread =
    nativePhoneThread && route?.navigationType === NavigationType.Replace
      ? getRoomThreadExitTargetFromHistoryState({ usr: route.location.state })
      : undefined;
  const swipeReturn =
    returnedThread?.useRecordedExit === true &&
    returnedThread.roomId === roomId &&
    returnedThread.threadId === openThreadId;
  useLayoutEffect(() => {
    if (!nativePhoneThread) return undefined;
    const compactMemory = compactRoomScrollStateRef.current;
    return () => {
      const compact = compactMemory.get(roomId);
      const place = threadReturnPlaceRef.current;
      const rows = place?.roomId === roomId ? place : undefined;
      let places = roomScrollAcrossSwipes.get(client);
      // Latest has no anchor, but still supersedes a saved place from an earlier visit.
      places?.delete(roomId);
      if (!compact && !rows) return;
      places ??= new Map<string, RoomScrollPlace>();
      places.set(roomId, { compact, rows });
      if (places.size > 20) places.delete(places.keys().next().value!);
      roomScrollAcrossSwipes.set(client, places);
    };
  }, [client, nativePhoneThread, roomId]);
  useLayoutEffect(() => {
    if (!swipeReturn) return;
    const places = roomScrollAcrossSwipes.get(client);
    const saved = places?.get(roomId);
    if (!saved) return;
    places?.delete(roomId);
    if (saved.compact && !compactRoomScrollStateRef.current.has(roomId)) {
      compactRoomScrollStateRef.current.set(roomId, saved.compact);
    }
    if (threadReturnPlaceRef.current?.roomId !== roomId) threadReturnPlaceRef.current = saved.rows;
  }, [client, roomId, swipeReturn]);
  const [prevRoomColumn, setPrevRoomColumn] = useState({ roomId, columnFills });
  if (prevRoomColumn.roomId !== roomId || prevRoomColumn.columnFills !== columnFills) {
    const sameRoom = prevRoomColumn.roomId === roomId;
    const entering = sameRoom && !prevRoomColumn.columnFills && columnFills;
    setPrevRoomColumn({ roomId, columnFills });
    if (
      entering &&
      navigationType !== NavigationType.Replace &&
      phone &&
      !crossRoomFork &&
      liveLayer?.kind !== 'forward-peek' &&
      !spaceUnderLayer?.isSpaceSlideOwningThread() &&
      !allThreadsUnderLayer?.isAllThreadsSlideOwningThread() &&
      canPlayLiveSlide()
    ) {
      setLiveLayer({ kind: 'forward-push', focus: threadState.getFocusedRoomExit() });
    } else if (!sameRoom && liveLayer !== null) {
      setLiveLayer(null);
    } else if (!columnFills && liveLayer?.kind === 'forward-push') {
      setLiveLayer(null);
    }
  } else if (!phone && liveLayer?.kind === 'forward-push') {
    setLiveLayer(null);
  }

  const pendingBackHandoff = useRef<Room>(undefined);
  if (!columnFills && liveLayer?.kind === 'back-peek' && prevRoomColumn.roomId === roomId) {
    // Commit the live overview directly, but release the slide markers only after its DOM lands.
    pendingBackHandoff.current = room;
    setLiveLayer(null);
  }
  const peekingBack = liveLayer?.kind === 'back-peek';
  const slidingForward = liveLayer?.kind === 'forward-push';
  const peekingForwardThreadId = liveLayer?.kind === 'forward-peek' ? liveLayer.threadId : null;
  const peekingForwardOnly = peekingForwardThreadId !== null && !columnOpen;
  const renderedThreadId = openThreadId ?? peekingForwardThreadId ?? undefined;
  const renderColumn = !!pendingThread.selected || columnOpen || peekingForwardThreadId !== null;
  const columnFillsOrPeeks = pendingFills || columnFills || peekingForwardOnly;
  const peekingOnly = columnFills && (peekingBack || slidingForward);
  const peekFocus = peekingOnly ? liveLayer.focus : undefined;
  const peekFocusEventId = peekFocus?.eventId;
  const roomTimelineViewMode = focusedRoomViewMode(viewMode, peekFocus?.focusRoomTimeline);

  useLayoutEffect(() => {
    const committedBack = pendingBackHandoff.current === room && !columnFills;
    pendingBackHandoff.current = undefined;
    if (swipeReturn || committedBack || (columnFills && peekingForwardThreadId !== null)) {
      completeLiveSlideHandoff();
    }
  }, [columnFills, openThreadId, peekingForwardThreadId, room, route?.location.key, swipeReturn]);

  useLayoutEffect(() => {
    if (!phone || !slidingForward) return undefined;
    const stage = pageRef.current;
    const under = areaRef.current;
    const over = stage?.querySelector<HTMLElement>(':scope > [data-testid="thread-column"]');
    if (!stage || !under || !over) {
      setLiveLayer((prev) => (prev?.kind === 'forward-push' ? null : prev));
      return undefined;
    }

    stage.setAttribute(SWIPE_THREAD_STAGE, '');
    under.setAttribute(SWIPE_UNDER_THREAD, '');
    const slide = playLiveSlide({
      direction: 'forward',
      stage,
      over,
      under,
      exit() {
        if (mountedRef.current) {
          const clear = () => setLiveLayer((prev) => (prev?.kind === 'forward-push' ? null : prev));
          if (isLiveSlideSyncExit()) flushSync(clear);
          else clear();
        }
        stage.removeAttribute(SWIPE_THREAD_STAGE);
        under.removeAttribute(SWIPE_UNDER_THREAD);
      },
    });
    return () => {
      slide.skip(false);
    };
  }, [phone, slidingForward]);
  // The unsent root deleted while its thread showed (onColumnGone).
  const deletedRoot = useRef<string>(undefined);
  useLocalEchoRoot(room, openThreadId, () => {
    deletedRoot.current = openThreadId;
    threadState.handleThreadRootDeleted();
  });
  const hidden = covered || behindPanel || columnFills || pendingFills;
  // Under the column that fills the page, or with focus inside the beside thread column,
  // typing and Escape go to the column's composer instead.
  const focusColumn = useRef<() => void>(undefined);
  const focusComposer = useCallback(
    (evt: KeyboardEvent): boolean => {
      const inColumn =
        isThreadColumnKey(evt) ||
        (!!columnRef.current &&
          columnRef.current.contains(columnRef.current.ownerDocument.activeElement));
      if (columnFills || inColumn) {
        if (behindPanel || !focusColumn.current) return false;
        focusColumn.current();
        return true;
      }
      if (hidden) return false;
      ReactEditor.focus(editor);
      return true;
    },
    [behindPanel, columnFills, editor, hidden]
  );
  useTypeToCompose(focusComposer, composerShown && !behindPanel);

  // The open room (and thread) keeps its history downloads; leaving the room ends them.
  const focusedThreadId = isConfirmedMatrixEventId(openThreadId) ? openThreadId : undefined;
  useEffect(() => {
    engine.noteRoomFocused(roomId, focusedThreadId);
  }, [engine, roomId, focusedThreadId]);
  useEffect(() => () => engine.clearRoomFocus(roomId), [engine, roomId]);

  const focusConversation = useCallback(() => {
    areaRef.current
      ?.querySelector<HTMLElement>('[data-room-footer="true"] [contenteditable="true"]')
      ?.focus();
  }, []);
  const isForkDraft = !!crossRoomFork || (!!openThreadId && isEventId(forkAt));
  const panePaused = usePanePaused();
  // A step may replace the kept view, not just the addressed thread.
  const threadStep =
    columnFills &&
    !hasKeptThread &&
    !peekingOnly &&
    !isForkDraft &&
    !behindPanel &&
    !covered &&
    !phoneLayerOpen &&
    !panePaused
      ? threadState.threadStep
      : undefined;
  // Before the effect below that sends the focus of a closed thread column to the composer: the
  // card of a thread the keys left takes it first.
  const unlessCardTakesFocus = useThreadKeys({
    roomId,
    areaRef,
    openThreadId: openThreadId ?? crossRoomFork?.threadId,
    viewMode,
    onOpenThread: threadState.handleOpenThread,
    onExitThread: exitThreadColumn,
    onFocusComposer: focusConversation,
    onFocusThread: () => focusColumn.current?.(),
  });

  // Beside its thread, the page shows the room's messages too, which its address does not name:
  // notifications count the room as on screen, as they do while the page shows only the room.
  useShownConversationView(columnOpen && !hidden, ROOM_MESSAGES_VIEW, roomId);
  // A reply drafted under an unsent root that is deleted goes to the room's composer, as the page's
  // own composer takes it (useUnconfirmedRootSends); the column's composer has saved it as it went.
  const store = useStore();
  const onColumnGone = useCallback(
    (columnThread: string) => {
      if (deletedRoot.current !== columnThread) return;
      moveMessageDraft(store, myUserId, roomId, columnThread);
    },
    [myUserId, roomId, store]
  );
  // The column filling the page hides the room's messages and their composer under it.
  useInert(areaRef, columnFills || pendingFills);
  useInert(columnRef, peekingForwardOnly);
  const setUnderThread = useSetAtom(conversationUnderThreadAtom);
  useEffect(() => {
    if (!columnFills) return undefined;
    setUnderThread(true);
    return () => setUnderThread(false);
  }, [columnFills, setUnderThread]);
  useLayoutEffect(() => {
    if (!columnFills && !pendingFills) return;
    // Focus left there goes, as behind a side panel (Room.tsx): a browser need not move it off an
    // element that turns inert, and keys would reach it.
    const area = areaRef.current;
    const focused = area?.ownerDocument.activeElement;
    if (focused && area?.contains(focused)) (focused as HTMLElement).blur();
  }, [columnFills, pendingFills]);
  useEffect(() => {
    focusOpenedThread.current = false;
  }, [openThreadId]);
  // Show beside and Show in full change only the column's width: the thread and its composer stay.
  const { setLayout } = threadLayout;
  const showBeside = useCallback(() => setLayout('beside'), [setLayout]);
  const showFull = useCallback(() => setLayout('full'), [setLayout]);
  // Focus left in a thread column that closed goes to the room's composer; not on a phone, where
  // that would raise the keyboard over the room's messages.
  const hadColumn = useRef(false);
  useEffect(() => {
    const closed = hadColumn.current && !columnOpen;
    hadColumn.current = columnOpen;
    if (!closed || phone) return;
    // Not before the card of a thread the keys left had its pass to show: the focus moves once.
    unlessCardTakesFocus(() => {
      const doc = areaRef.current?.ownerDocument;
      if (doc && (!doc.activeElement || doc.activeElement === doc.body)) focusConversation();
    });
  }, [columnOpen, focusConversation, phone, unlessCardTakesFocus]);

  const onShowBeside = columnFills && threadLayout.roomy ? showBeside : undefined;
  const onShowFull = columnFills ? undefined : showFull;
  const [pollOpener, setPollOpener] = useState<() => void>();
  const publishPollOpener = useCallback((open: (() => void) | undefined) => {
    setPollOpener(() => open);
  }, []);
  // Only one composer publishes at a time. A fork does not take polls, but the room's own
  // composer can still take one if the fork is beside it rather than over it.
  const useThreadPollOpener = columnOpen && !isForkDraft;
  const canOfferPoll =
    !(phone && phoneLayerOpen) && !covered && !behindPanel && !panePaused && !peekingForwardOnly;
  const offerRoomPoll = canOfferPoll && !useThreadPollOpener && composerShown && !hidden;
  const offerThreadPoll = canOfferPoll && useThreadPollOpener;
  const openPoll = offerRoomPoll || offerThreadPoll ? pollOpener : undefined;
  // The open thread's banner (or read-only draft banner for same-room and cross-room fork drafts).
  const { threadFilterState } = threadState;
  const canMoveThread = !phone && !peekingForwardOnly && !panePaused && !behindPanel;
  // An explicit exit can still lead to an overview that does not support kept threads.
  const canKeep =
    canMoveThread && !!onKeepThread && (!!keepThreadOverview || !threadState.hasOverviewExit());
  const currentKeep = useLatestRef(canKeep ? () => onKeepThread(exitThreadColumn) : undefined);
  const keepThread = useCallback(() => currentKeep.current?.(), [currentKeep]);
  const summaryInfo = renderedThreadId ? threadState.summaryMap.get(renderedThreadId) : undefined;
  const threadBanner = useMemo(
    () =>
      isForkDraft ? (
        <CrossRoomForkDraftBanner
          sourceRoom={crossRoomFork ? crossRoomFork.sourceRoom : room}
          targetRoom={room}
          canCompose={composerShown}
          onBack={exitThreadColumn}
          onShowBeside={onShowBeside}
          onShowFull={onShowFull}
        />
      ) : (
        renderedThreadId && (
          <ThreadContextBanner
            room={room}
            threadId={renderedThreadId}
            summaryInfo={summaryInfo}
            onExitThread={peekingForwardOnly ? NOOP : exitThreadColumn}
            threadStep={threadStep}
            onShowBeside={peekingForwardOnly ? undefined : onShowBeside}
            onShowFull={peekingForwardOnly ? undefined : onShowFull}
            onKeepOnSide={canKeep ? keepThread : undefined}
            allowKeepDrag={allowKeepDrag}
            onSwap={canMoveThread ? onSwapThreads : undefined}
          />
        )
      ),
    [
      crossRoomFork,
      isForkDraft,
      room,
      composerShown,
      exitThreadColumn,
      onShowBeside,
      onShowFull,
      canMoveThread,
      allowKeepDrag,
      canKeep,
      keepThread,
      onSwapThreads,
      renderedThreadId,
      summaryInfo,
      threadStep,
      peekingForwardOnly,
    ]
  );
  const meetingCapture = !!desktopBridge()?.meetingCapture;
  const roomHeader = useCallback(
    (headerRef: RefObject<HTMLDivElement | null>) => (
      <>
        <RoomViewHeader
          hasMindroomAgents={hasMindroomAgents}
          threadId={renderedThreadId}
          passive={peekingForwardOnly}
          threadFilterState={threadFilterState}
          openPoll={columnFills ? openPoll : undefined}
          {...stableHeaderProps}
        />
        {meetingCapture && !peekingForwardOnly && columnFills && (
          <MeetingCaptureStatus roomId={room.roomId} />
        )}
        {!peekingForwardOnly && <PersonalStatusBar room={room} />}
        {!peekingForwardOnly && <RoomHeaderSlot room={room} headerRef={headerRef} />}
      </>
    ),
    [
      columnFills,
      hasMindroomAgents,
      meetingCapture,
      openPoll,
      stableHeaderProps,
      peekingForwardOnly,
      renderedThreadId,
      room,
      threadFilterState,
    ]
  );
  // The header and timeline share the one temporary reveal, not a saved Show choice.
  const [revealedScope, setRevealedScope] = useState<string>();
  const scopeKey = `${roomId}:${roomTimelineViewMode}`;
  const keyboardActive = !hidden && !peekingOnly && !panePaused;
  const timelineProps: RoomTimelineProps = {
    room,
    onOpenThread: threadState.handleOpenThread,
    findEnabled: keyboardActive,
    findPaneRef: areaRef,
    filterBarReveal: { scopeKey, revealedScope, setRevealedScope },
    roomOverviewReuse,
    uncommittedBackPeek: columnFills && peekingBack,
    // The event the address names is the thread's, unless it asks for it in the room or the
    // live slide shows a focused event underneath.
    eventId: peekFocusEventId ?? (openThreadId && !focusEventInRoom ? undefined : eventId),
    focusEventInRoom: peekFocusEventId ? true : focusEventInRoom,
    entryKey: peekFocusEventId ? undefined : entryKey,
    entryPushed: peekFocusEventId ? false : entryPushed,
    entryReturned: peekFocusEventId ? false : entryReturned,
    hasMindroomAgents,
    isAgentDm,
    summaryMap: threadState.summaryMap,
    onStoreThreadSummary: threadState.storeThreadSummary,
    threadFilterState: threadState.threadFilterState,
    threadSortFreezeState: threadState.threadSortFreezeState,
    setThreadSortFreezeState: threadState.setThreadSortFreezeState,
    onSortDirectionChange: threadState.handleSortDirectionChange,
    onToggleThreadSortFreeze: threadState.handleToggleThreadSortFreeze,
    onUpdateFilters: threadState.handleUpdateFilters,
    onToggleForMe: threadState.handleToggleForMe,
    onTogglePerson: threadState.handleTogglePerson,
    onReset: threadState.handleReset,
    onAddTag: threadState.handleAddTag,
    onRemoveTag: threadState.handleRemoveTag,
    onShowSnoozed: threadState.handleShowSnoozed,
    onShowIgnored: threadState.handleShowIgnored,
    onSearchQueryChange: threadState.handleSearchQueryChange,
    onSearchQueryFlush: threadState.flushSearch,
    savedViewsControls: threadState.savedViewsControls,
    searchResetKey: threadState.searchResetKey,
    threadSections: threadState.threadSections,
    onSelectLayout: threadState.handleSelectLayout,
    threadColumns: threadState.threadColumns,
    threadColumnsAvailable: columnsAvailable,
    viewMode: roomTimelineViewMode,
    compactRoomScrollStateRef,
    threadReturnPlaceRef,
    editor,
    onThreadLoadError,
  };

  return (
    <Page ref={pageRef} style={renderColumn ? PAGE_ROW_STYLE : PAGE_STYLE}>
      <ConversationLayout
        room={room}
        threadOverview={viewMode !== 'classic'}
        areaRef={areaRef}
        keyboardActive={keyboardActive}
        // The plugins' slot shows under the header people see: the column's as it fills.
        header={(headerRef) => (
          <>
            <RoomViewHeader
              hasMindroomAgents={hasMindroomAgents}
              openThreadId={peekingOnly ? undefined : openThreadId}
              passive={peekingOnly}
              threadFilterState={threadState.threadFilterState}
              threadSections={threadState.threadSections}
              openPoll={columnFills ? undefined : openPoll}
              {...stableHeaderProps}
              onDismissFilterBarReveal={
                keyboardActive && revealedScope === scopeKey
                  ? () => setRevealedScope(undefined)
                  : undefined
              }
              viewOverride={
                roomTimelineViewMode === viewMode
                  ? stableHeaderProps.viewOverride
                  : {
                      ...stableHeaderProps.viewOverride,
                      viewMode: roomTimelineViewMode,
                      setViewMode: NOOP,
                    }
              }
            />
            {meetingCapture && !peekingOnly && !columnFills && !pendingFills && (
              <MeetingCaptureStatus roomId={roomId} />
            )}
            {!peekingOnly && <PersonalStatusBar room={room} />}
            {!peekingOnly && <RoomHeaderSlot room={room} headerRef={headerRef} />}
          </>
        )}
        timeline={<RoomTimeline {...timelineProps} />}
        focusConversation={focusConversation}
        canCancelJobs={canCancelJobs}
        notice={<ComposerNotice room={room} tombstone={tombstone} canMessage={canMessage} />}
        composer={
          composerShown && (
            <RoomInput
              room={room}
              roomId={roomId}
              threadingEnabled={viewMode !== 'classic'}
              editor={editor}
              fileDropContainerRef={areaRef}
              onRoomMessageSent={onRoomMessageSent}
              pendingThread={pendingThread}
              compact={viewMode === 'compact'}
              passive={peekingOnly}
              onPollOpenerChange={offerRoomPoll ? publishPollOpener : undefined}
            />
          )
        }
        passive={peekingOnly}
        bottomNotice={!hidden}
        collapsed={pendingFills || (columnFills && liveLayer === null)}
        keepComposerMounted={pendingFills}
        keepAliveOnCollapse={
          pendingFills || (phone && viewMode === 'compact' && !threadState.threadColumns)
        }
        conversationRef={conversationRef}
      >
        <ConversationCover key={roomId} room={room} conversationRef={conversationRef} />
      </ConversationLayout>
      {renderColumn && (
        <ResizablePanel
          side="end"
          storageKey={THREAD_COLUMN_WIDTH_KEY}
          defaultWidth={THREAD_COLUMN_DEFAULT_WIDTH}
          minContentWidth={CONVERSATION_MIN_WIDTH}
          maxPanelWidth={SIDE_PANEL_MAX_WIDTH}
          fullWidth={columnFillsOrPeeks}
          resizeLabel={t('thread.resize')}
          onExpand={showFull}
          expandLabel={t('thread.showFull')}
          testId="thread-column"
          onKeyDown={noteThreadColumnKey}
        >
          <div ref={columnRef} style={COLUMN_STYLE}>
            {pendingThread.selected ? (
              <>
                {meetingCapture && pendingFills && <MeetingCaptureStatus roomId={roomId} />}
                <PendingSubmissionPane pending={pendingThread.selected} back={pendingThread.back} />
              </>
            ) : !crossRoomFork && !peekingForwardOnly && threadState.threadNotFound ? (
              // A thread that is not this room's, nor of any joined room the client knows. Filling
              // the page, the column has the room's header the room area hides.
              <>
                {columnFills && (
                  <RoomViewHeader
                    hasMindroomAgents={hasMindroomAgents}
                    threadId={openThreadId}
                    threadFilterState={threadState.threadFilterState}
                    {...stableHeaderProps}
                  />
                )}
                {meetingCapture && columnFills && <MeetingCaptureStatus roomId={roomId} />}
                <PageHeroSection>
                  <PageHero
                    icon={<Icon size="600" src={Icons.Thread} />}
                    title={t('thread.notFound')}
                  >
                    <KitButton onClick={threadState.handleThreadRootDeleted}>
                      <Text as="span" size="B300">
                        {t('thread.back')}
                      </Text>
                    </KitButton>
                  </PageHero>
                </PageHeroSection>
              </>
            ) : (
              <ForegroundThreadView
                room={room}
                sourceRoom={crossRoomFork?.sourceRoom}
                appOwned={!peekingForwardOnly && !isForkDraft}
                restoreReadingPlace={swipeReturn}
                draftAppendRef={peekingForwardOnly || isForkDraft ? undefined : mainThreadDraftRef}
                hasMindroomAgents={crossRoomFork ? undefined : hasMindroomAgents}
                threadId={crossRoomFork ? crossRoomFork.threadId : renderedThreadId!}
                eventId={
                  crossRoomFork
                    ? crossRoomFork.forkAt
                    : peekingForwardOnly || focusEventInRoom
                      ? undefined
                      : eventId
                }
                forkAt={
                  crossRoomFork ? crossRoomFork.forkAt : peekingForwardOnly ? undefined : forkAt
                }
                header={threadBanner}
                // The banner's title follows the summaries the thread's own events bring.
                summaryMap={crossRoomFork ? undefined : timelineProps.summaryMap}
                onStoreThreadSummary={
                  crossRoomFork ? undefined : timelineProps.onStoreThreadSummary
                }
                // Filling the page, the column has the room's header the room area hides.
                roomHeader={columnFillsOrPeeks ? roomHeader : undefined}
                // Beside the messages, where typing goes to the room's composer, it takes the focus,
                // and from the room's composer whose send opened it. ThreadView reads it as the
                // thread opens, in the effects of the commit that opens it, before this view's reset.
                autoFocus={(!columnFills || focusOpenedThread.current) && !peekingForwardOnly}
                hidden={behindPanel || peekingForwardOnly}
                passive={peekingForwardOnly}
                bottomNotice={columnFills}
                onThreadLoadError={
                  crossRoomFork || peekingForwardOnly ? undefined : threadLoadFailed
                }
                onUnmount={crossRoomFork || peekingForwardOnly ? undefined : onColumnGone}
                focusRef={peekingForwardOnly ? undefined : focusColumn}
                onPollOpenerChange={offerThreadPoll ? publishPollOpener : undefined}
                // Files dropped anywhere on the column, its header too, go to the thread's composer.
                fileDropContainerRef={columnRef}
              />
            )}
          </div>
        </ResizablePanel>
      )}
    </Page>
  );
}
