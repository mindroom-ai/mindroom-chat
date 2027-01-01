import { useTimelineFind } from './find/useTimelineFind';
import { timelineFindEntries } from './find/timelineFindEntries';
import { usePhoneReadingLayout } from '../messages/layout/usePhoneReadingLayout';
import { MessageLayout } from '../preferences/settings';
import {
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
} from 'react';
import {
  anySignal,
  EventStatus,
  MatrixEventEvent,
  ThreadEvent,
  type MatrixEvent,
  type Room,
  type Thread,
} from 'matrix-js-sdk';
import { useLatestRef } from '../lib/hooks/useLatestRef';
import { markThreadFinishAsRead } from '../notifications/readReceipts';
import { getEditedEvent, getLatestMessageContent, getMemberDisplayName } from '../matrix/room';
import { scheduleReconcile } from '../event-store/engine';
import { ThreadTimelineHeader } from '../threads/ThreadTimelineHeader';
import { useTimelineMessageFeature } from './message-rendering/useTimelineMessageFeature';
import { useRoomLiveRenderController } from './roomLiveRenderController';
import {
  useRoomFocusScrollController,
  type RoomTimelineFocusItem,
} from './roomFocusScrollController';
import {
  useRoomEventOpenController,
  useRoomEventRouteOpenController,
  type OpenRoomEventHandler,
} from './roomEventOpenController';
import { useTimelineLiveEnd } from './timelineLiveEnd';
import { useRoomTimelineMinimap } from './useRoomTimelineMinimap';
import { useThreadAwareTimelineRefresh } from './useThreadAwareTimelineRefresh';
import { isDeepTraceRecording } from '../diagnostics/deepTrace';
import { createTimelineDebugTrace } from '../diagnostics/timelineDebug';
import { createThreadViewportTrace } from './threadViewportTrace';
import { useThreadTimelineState } from './useThreadTimelineState';
import { usePinnedEventIds } from '../event-store/threads/useThreadPinning';
import { matchesServerThreadSummary } from '../event-store/cache/threadCacheSnapshot';
import { useCachedThreadRoot } from '../event-store/sdk/cachedThreadRoots';
import { useThreadForkPrefix } from '../threads/fork/useThreadForkPrefix';
import { useRoomThreadForks, useThreadForks } from '../threads/fork/useThreadForks';
import { ThreadForkDivider } from '../threads/fork/ThreadForkDivider';
import { ForkDraftPrefixRow } from './RoomTimeline.css';
import { useStore } from 'jotai';
import { LoadedThreadRowsContext } from '../threads/loadedThreadRows';
import { useThreadSession } from '../threads/open/useThreadSession';
import { useThreadPagination } from '../threads/open/useThreadPagination';
import type {
  InitialThreadPlace,
  ThreadOpenRuntime,
  ThreadRenderPort,
  ThreadRoute,
} from '../threads/open/threadSessionTypes';
import { useThreadPrependViewport } from './useThreadPrependViewport';
import { useThreadOpenLifecycleController } from '../threads/open/threadOpenLifecycleController';
import { threadSeedMayMissReplies } from '../threads/open/threadOpenFirstPaint';
import { useThreadGapRecovery } from '../threads/open/useThreadGapRecovery';
import { useThreadEditBackfillController } from '../threads/open/threadEditBackfillController';
import { useThreadSummaryPublishController } from '../threads/summary/threadSummaryPublishController';
import { useThreadSummaryTimeline } from '../threads/summary/useThreadSummaryTimeline';
import type { ReadConversationCost } from '../event-store/threads/useThreadConversationCost';
import { useThreadApprovalTimeline } from '../approvals/useThreadApprovalTimeline';
import { useInlineSecretRequestPlan } from '../messages/useInlineSecretRequestPlan';
import { useInlineCanvasPlacement } from '../messages/canvas/inlineCanvasPlacement';
import { useVoiceTranscriptPlan } from '../messages/voiceTranscripts';
import { usePasteAttachmentPlan } from '../messages/pasteAttachments';
import {
  attachmentSendRows,
  EMPTY_ATTACHMENT_SEND_ROWS,
  expandAttachmentSendRows,
  hiddenBeforeAttachmentSendFolding,
  loadedRoomAttachmentSiblings,
} from './attachmentSendRows';
import {
  useGroupedWorkflowRunShelves,
  useWorkflowRunLookup,
} from '../messages/workflow-run/workflowRunShelves';
import { EMPTY_QUIET_PLAN, useQuietUpdatePlanner } from './quietUpdateFolds';
import { useReplyCardPlan } from './replyCards';
import { useModelChangePlan } from '../messages/modelChanges';
import {
  inlineSecretRequestCardIds,
  useDrawnSecretRequestIds,
} from '../messages/inlineSecretRequests';
import { useToolCallsShown } from '../messages/toolCallVisibility';
import { forkPrefixThreadId, rowEditTimelineSet, rowEventRoom } from './forkPrefixTimelineSet';
import {
  getEventElementById,
  isAtLatestEdge,
  isTimelineAtLiveEnd,
  TIMELINE_FOLLOW_BOTTOM_THRESHOLD_PX,
} from '../event-store/timeline/timelineScrollUtils';
import { isLocalEchoEventId } from '../event-store/threads/threadRouteUtils';
import {
  eventBelongsToThread,
  getKnownThreadReplyCount,
  getThreadReplyEventsForRoot,
  getThreadRootCandidate,
} from '../event-store/threads/threadUtils';
import { getThreadTimelineEvents } from '../event-store/timeline/linkedTimelines';
import { isRowlessTimelineEvent } from '../event-store/timeline/timelineRowTypes';
import { relatedAttachmentIdentity } from '../event-store/timeline/completeAttachmentSends';
import { useRoomBackgroundJobs } from '../matrix/hooks/useRoomBackgroundJobs';
import { roomTrustContextFor } from '../matrix/protocol/agentTrustStore';
import { isSilentScheduledWakeCandidate } from '../matrix/protocol/silentScheduleRun';
import { indexThreadBackgroundJobs } from '../matrix/protocol/threadBackgroundJobs';
import { readableScrollBounds } from '../ui/styles/threadHeaderInset';
import { UnreadActions } from './roomTimelineUnread';
import { useThreadJumpToUnread } from './threadJumpToUnread';
import { projectThreadUnreadAtOpen, useThreadUnreadAtOpen } from './threadUnreadAtOpen';
import { getUnreadThreadOpeningRow } from './threadOpeningReply';
import { useThreadOpeningReveal } from './useThreadOpeningReveal';
import { useRoomActiveRuns } from '../matrix/hooks/useRoomActiveRuns';
import { useThreadReplyAbove } from './useThreadReplyAbove';
import { useViewScopedFlag, useViewScopedState } from './roomTimelineViewScope';
import {
  useThreadReadingPlace,
  useTimelineRowJumps,
  useInitialThreadReadingPlace,
} from './roomTimelineScroll';
import { useThreadAutoPaginateBack } from './roomTimelinePaginationWindow';
import { hasGroupRenderers, useMessageRowHidden } from '../plugins/messageRenderers';
import { usePluginClientConfig } from '../plugins/pluginConfig';
import { canvasesEnabled } from '../config/canvases';
import { useOptionalClientConfig } from '../config/useClientConfig';
import {
  HeldInlineCanvasFramingContext,
  useHeldInlineCanvasFraming,
} from '../messages/canvas/useHeldInlineCanvasFraming';
import { ChatUiActionContext } from '../ui-actions/ChatUiActionProvider';
import { threadInlineCanvasGroup } from './threadInlineCanvasGroup';
import { useRelatedAttachmentKeys } from '../plugins/relatedAttachments';
import { isPluginHiddenRow } from './pluginHiddenRows';
import {
  collectThreadSilentWakeBreaks,
  createGroupedReplyAboveVirtualizer,
  createGroupedTurnContentLookup,
  isSilentScheduledWake,
  usePluginGroupPlan,
  keepsGroupedSourceRow,
} from './pluginMessageGroups';
import { isTurnAnswer, useThreadTurnFolds } from './useThreadTurnFolds';
import {
  isTimelineRowHidden,
  pasteFileOwnsRow,
  plannedHiddenTimelineRowIds,
  threadTimelineRowSizing,
} from './roomTimelineRows';
import { resolveTimelineLayoutMetrics } from './timelineRowEstimate';
import { useTimelineRowMeasurementResets } from './timelineRowMeasurements';
import {
  hasKnownOlderThreadReplies,
  showThreadLoadOlderMessages,
} from './roomTimelineWindowController';
import {
  focusReplyAboveTarget,
  ReplyAboveAction,
  ThreadLoadOlderLine,
  ThreadLoadingLines,
  TopActions,
  threadViewStyle,
} from './RoomTimelineOverlays';
import {
  TimelineViewport,
  roomExpectsVoiceAnswer,
  timelineFocusBase,
  timelineLiveEndBase,
  useTimelineEnvironment,
  useTimelineImageSlides,
  useTimelineListLedger,
  useTimelineNavReceipts,
  useTimelineScrollSetup,
  useTrustedRoomAccounts,
} from './TimelineViewport';
import type { RoomTimelineProps } from './RoomTimeline';
import {
  canWriteScroll,
  deferVirtualizerResizeBatch,
  readVirtualizerHoldOffset,
} from './virtualizerPort';

let loadedCostModule: typeof import('../threads/loadFullThreadConversationCost') | undefined;

const EMPTY_IDS: ReadonlySet<string> = new Set();
export function ThreadTimeline(props: Omit<RoomTimelineProps, 'threadId'> & { threadId: string }) {
  const {
    room,
    eventId,
    threadReadingMemory,
    threadId,
    summaryMap,
    onStoreThreadSummary,
    viewMode,
    forkAt,
    canCompose: canComposeDraft = true,
  } = props;
  const viewKey = `${room.roomId}|${threadId}`;
  const [restore, clearReadingPlace] = useInitialThreadReadingPlace(
    viewKey,
    eventId,
    threadReadingMemory
  );
  const visit = JSON.stringify([room.roomId, threadId, eventId, forkAt]);
  const visitRef = useLatestRef(visit);
  const readerScrolledRef = useViewScopedFlag(viewKey);
  const [focusItem, updateFocusItem] = useState<RoomTimelineFocusItem>();
  const focusToken = useRef<{ item: RoomTimelineFocusItem; visit: string; gesture?: number }>(
    undefined
  );
  const setFocusItem = useCallback<typeof updateFocusItem>(
    (next) => {
      // Expiry and clearing a highlight do not start another jump.
      if (next && typeof next !== 'function')
        focusToken.current = {
          item: next,
          visit: visitRef.current,
          gesture: readerScrolledRef.current.generation,
        };
      updateFocusItem(next);
    },
    [readerScrolledRef, visitRef]
  );
  const threadUserScrolled = readerScrolledRef.current.value;
  const restoring = !!restore && !threadUserScrolled;
  const readingPlace = useRef<InitialThreadPlace>(undefined);
  const finishReadingPlace = useCallback(() => {
    readingPlace.current = undefined;
    clearReadingPlace();
  }, [clearReadingPlace]);
  readingPlace.current = useMemo(
    () => restore && { ...restore, finish: finishReadingPlace },
    [finishReadingPlace, restore]
  );
  const visitOpensAtLatest = !eventId && !restore && !isLocalEchoEventId(threadId);
  const crossRoomForkTarget =
    props.forkTargetRoom?.roomId !== room.roomId ? props.forkTargetRoom : undefined;
  const env = useTimelineEnvironment();
  const { mx, alive, engine, sessionId, phone, navigateRoomThread, ignoredUsersSet, settings } =
    env;
  const findScopeKey = `${viewKey}|${forkAt ?? ''}`;
  const threadIdRef = useLatestRef<string | undefined>(threadId);
  const [, forceLayoutRender] = useReducer((v: number) => v + 1, 0);
  const [dataRevision, forceDataRender] = useReducer((v: number) => v + 1, 0);
  const groupRenderersEnabledRef = useLatestRef(hasGroupRenderers(usePluginClientConfig()));
  const [silentWakeRevision, refreshSilentWakes] = useReducer((v: number) => v + 1, 0);
  const supplementalSilentWakesRef = useRef<{
    room: Room;
    threadId: string;
    byId: Map<string, MatrixEvent>;
  }>(undefined);
  if (
    supplementalSilentWakesRef.current?.room !== room ||
    supplementalSilentWakesRef.current.threadId !== threadId
  ) {
    supplementalSilentWakesRef.current = { room, threadId, byId: new Map() };
  }
  const route = useMemo<ThreadRoute>(
    () => ({ roomId: room.roomId, threadId, eventId }),
    [room.roomId, threadId, eventId]
  );
  const session = useThreadSession(route);
  const { notifyEventsChanged } = session.commands;

  const threadStateRef = useRef<ReturnType<typeof useThreadTimelineState>>(null);
  const renderPort = useMemo<ThreadRenderPort>(
    () => ({
      reset: (id) => {
        const wakes = supplementalSilentWakesRef.current;
        if (wakes?.room === room && wakes.byId.size) {
          wakes.byId.clear();
          if (groupRenderersEnabledRef.current) refreshSilentWakes();
        }
        threadStateRef.current?.resetThreadRenderState(id);
      },
      append: (...args) => {
        const [id, events, adopt] = args;
        const wakes = supplementalSilentWakesRef.current;
        if (wakes?.room === room && wakes.threadId === id) {
          let changed = false;
          for (const event of events) {
            const eventId = event.getId();
            if (!eventId) continue;
            if (event.status === EventStatus.CANCELLED) {
              if (wakes.byId.delete(eventId)) changed = true;
            } else if (
              (event.threadRootId === undefined || eventBelongsToThread(event, id)) &&
              isSilentScheduledWakeCandidate(event) &&
              wakes.byId.get(eventId) !== event
            ) {
              adopt?.(event);
              wakes.byId.set(eventId, event);
              changed = true;
            }
          }
          if (changed && groupRenderersEnabledRef.current) refreshSilentWakes();
        }
        threadStateRef.current?.setSupplementalThreadEvents(...args);
      },
      getEvents: (id) => threadStateRef.current?.getThreadRenderEvents(id) ?? [],
    }),
    [groupRenderersEnabledRef, room]
  );
  const beginThreadCacheWrite = useCallback(
    () => engine.persist.forRoom(room).persistThreadEventCache,
    [engine, room]
  );
  const onThreadLoadErrorRef = useLatestRef(props.onThreadLoadError);
  const { onThreadHistoryUnavailable } = props;
  // The runtime and trace change together, before the opening layout effects run.
  const runtime = useMemo<ThreadOpenRuntime & { debugTraceId: string }>(
    () => ({
      room,
      mx,
      sessionId,
      beginCacheWrite: beginThreadCacheWrite,
      reconcile: (args) =>
        scheduleReconcile({
          ...args,
          mx,
          sessionId,
          scheduler: engine.scheduler,
        }),
      render: renderPort,
      debugTraceId: createTimelineDebugTrace('thread-open', route.roomId, route.threadId),
      isForkDraft: !!forkAt,
      onThreadLoadError: (id) => onThreadLoadErrorRef.current?.(id),
      onThreadHistoryUnavailable,
      subscribeRoomRecovery: engine.subscribeRoomRecovery,
      onDetachedTargetWithdrawn: (id) =>
        setFocusItem((current) => (current?.eventId === id ? undefined : current)),
      readInitialPlace: () => (readerScrolledRef.current.value ? undefined : readingPlace.current),
      readGestureGeneration: () => readerScrolledRef.current.generation ?? 0,
      readFocusToken: () => focusToken.current?.item,
    }),
    [
      beginThreadCacheWrite,
      engine.scheduler,
      engine.subscribeRoomRecovery,
      forkAt,
      mx,
      onThreadHistoryUnavailable,
      onThreadLoadErrorRef,
      readerScrolledRef,
      renderPort,
      room,
      route,
      sessionId,
      setFocusItem,
    ]
  );
  const threadDebugTraceId = runtime.debugTraceId;

  const [findSearching, setFindSearching] = useState(false);
  // Keep the last Find result standalone when grouping resumes.
  const [findResultId, setFindResultId] = useViewScopedState<string | undefined>(
    findScopeKey,
    () => undefined
  );
  const [atBottom, setAtBottom] = useState(true);
  const atBottomRef = useLatestRef(atBottom);
  const focusEventId = focusItem?.eventId;

  const pluginRevealedRef = useRef<ReadonlySet<string>>(EMPTY_IDS);
  const pendingTarget = session.targets.getPending();
  // Keep the saved native source out of audit absorption for the visit without pinning it.
  const savedId = restore?.eventId;
  const [savedNativeId] = useViewScopedState(visit, () => {
    if (restore?.closedActivity) return restore.closedActivity === 'native' ? savedId : undefined;
    return savedId && threadReadingMemory?.recalledTurnEventIds?.has(savedId) ? savedId : undefined;
  });
  const preserveRestoreFold = !!restore?.closedActivity || savedNativeId !== undefined;
  const newlyRevealed = [
    eventId ?? (preserveRestoreFold ? undefined : savedId),
    focusEventId,
    pendingTarget?.restoreOffset === undefined ? pendingTarget?.eventId : undefined,
  ].filter((id): id is string => !!id && !pluginRevealedRef.current.has(id));
  if (newlyRevealed.length)
    pluginRevealedRef.current = new Set([...pluginRevealedRef.current, ...newlyRevealed]);
  const revealed = pluginRevealedRef.current;
  const forksByPoint = useThreadForks(room, threadId);
  const roomPins = usePinnedEventIds(room);
  const keepAuditWakeIds = useMemo(() => {
    const ids = new Set([...revealed, ...forksByPoint.keys(), ...roomPins]);
    if (savedNativeId) ids.add(savedNativeId);
    return ids;
  }, [revealed, forksByPoint, roomPins, savedNativeId]);

  const liveThreadRoot = getThreadRootCandidate(room, threadId);
  const cachedThreadRoot = useCachedThreadRoot(room, threadId, liveThreadRoot);
  const forkPrefix = useThreadForkPrefix(room, liveThreadRoot ?? cachedThreadRoot);
  const threadState = useThreadTimelineState({
    onSyncGapRecovered: session.commands.confirmBackwardRecovery,
    room,
    threadId,
    threadInitialCacheHydrated: session.snapshot.open.initialCacheHydrated,
    threadInitialSdkLoaded: session.snapshot.open.sdkReady,
    threadFirstPaintHeld: session.snapshot.open.firstPaintHeld,
    timelineRevision: session.snapshot.timelineRevision,
    detachedTarget: session.snapshot.open.detachedTarget,
    debugTraceId: threadDebugTraceId,
    prefixEvents: forkPrefix.events,
    forkAt,
    ignoredUsersSet,
    showHiddenEvents: settings.showHiddenEvents,
    keepIds: keepAuditWakeIds,
  });
  threadStateRef.current = threadState;
  const {
    threadEvents,
    silentRuns,
    ownThreadEvents,
    ownThreadRows,
    forkPointIndex,
    ownThreadEventIndexMapRef,
    threadEventIndexMapRef,
    threadInitialRenderMode,
  } = threadState;
  const dockRows = useContext(LoadedThreadRowsContext);
  const store = useStore();
  useEffect(() => {
    if (dockRows && !forkAt) store.set(dockRows, { room, threadId, rows: ownThreadEvents });
  }, [dockRows, forkAt, ownThreadEvents, room, store, threadId]);
  const displayOnlyEvent =
    ownThreadRows === ownThreadEvents ? undefined : session.snapshot.open.detachedTarget;
  const ownThreadEventsRef = useLatestRef(ownThreadEvents);
  const forkPoint = forkPointIndex !== undefined ? threadEvents[forkPointIndex] : undefined;
  const shownForkPoint = forkPoint?.getId();
  const forkPrefixEventIds = useMemo(
    () => new Set((forkAt ? threadEvents : forkPrefix.events).flatMap((e) => e.getId() ?? [])),
    [forkAt, forkPrefix.events, threadEvents]
  );
  const readThreadEvents = useMemo(
    () =>
      forkPoint
        ? ownThreadEvents.slice(0, ownThreadEvents.indexOf(forkPoint) + 1)
        : ownThreadEvents,
    [forkPoint, ownThreadEvents]
  );
  const threadEventIndexMap = threadState.threadEventIndexMap ?? threadEventIndexMapRef.current;
  const { tailLoaded: threadTailLoaded, hasMoreCachedBack: threadHasMoreCachedBack } =
    session.snapshot.history;

  // Scroll setup installs useFooterBottomPin BEFORE useTimelineScrollLedgerController.
  const scroll = useTimelineScrollSetup({ threadViewport: true });
  const {
    scrollRef,
    contentRef,
    scrollElement,
    getScrollElement,
    scrollToBottomRef,
    bottomFollow,
  } = scroll;
  const ownReplies = useMemo(
    () => getThreadReplyEventsForRoot(ownThreadEvents, threadId),
    [ownThreadEvents, threadId]
  );
  const threadOlderHistoryCheck = {
    token: threadState.threadBackwardPaginationToken,
    history: session.snapshot.history,
    thread: threadState.thread,
    liveRoot: liveThreadRoot,
    cachedRoot: cachedThreadRoot,
    loadedReplyCount: threadState.loadedReplyCount,
    targetedOpen: !!eventId,
  };
  const showThreadLoadOlder = showThreadLoadOlderMessages(threadOlderHistoryCheck);
  const gapThread = session.snapshot.history.cacheCoverage?.hasSyncGap ? threadState.thread : null;
  const { threadLoadOlderAt, activitySyncGap } = useMemo(() => {
    if (!showThreadLoadOlder) return {};
    // Replies missing after a sync gap load below the cached history and above the SDK replies.
    // Keep the source boundary too: the row index can point to a later audit that absorbed it.
    for (const event of gapThread ? getThreadTimelineEvents(gapThread) : []) {
      const id = event.getId() ?? '';
      const index = id === threadId ? undefined : threadEventIndexMap.get(id);
      if (index !== undefined) return { threadLoadOlderAt: index - 1, activitySyncGap: event };
    }
    return { threadLoadOlderAt: threadEventIndexMap.get(threadId) ?? -1 };
  }, [showThreadLoadOlder, gapThread, threadEventIndexMap, threadId]);
  const threadLeadingOffset = threadLoadOlderAt === -1 ? 1 : 0;
  const initialBackwardLoading = session.snapshot.history.initialBackwardLoading;
  const threadLeadingOffsetRef = useLatestRef(threadLeadingOffset);

  // Completing a restored place does not open the same visit at the bottom. Fork previews
  // can place their last row, but do not seed the parent viewport at the end.
  const openingAtLatest = bottomFollow.isOpeningThread(visit, visitOpensAtLatest);
  const opensAtLatest = openingAtLatest && !forkAt;
  const openingAlignment = useRef<{ visit: string; startAligned?: boolean }>(undefined);
  const [{ renderTrace, openingTrace }] = useViewScopedState(threadDebugTraceId, () => {
    const trace = isDeepTraceRecording()
      ? createThreadViewportTrace(threadDebugTraceId)
      : undefined;
    return { renderTrace: trace, openingTrace: opensAtLatest ? trace : undefined };
  });
  useLayoutEffect(() => {
    bottomFollow.commitThreadVisit(visit, visitOpensAtLatest);
    if (openingAlignment.current?.visit !== visit) openingAlignment.current = { visit };
  }, [bottomFollow, visit, visitOpensAtLatest]);
  useThreadOpenLifecycleController({ route, commands: session.commands, runtime });

  const onStartEdit = useCallback(() => {
    if (bottomFollow.isOpeningThread(visit)) bottomFollow.disarm();
  }, [bottomFollow, visit]);
  const feature = useTimelineMessageFeature({
    room,
    forkTargetRoom: crossRoomForkTarget,
    editor: props.editor,
    threadId,
    ownThreadEvents,
    showThreadRepliesInRoom: false,
    onStartEdit,
    messageLayout: settings.messageLayout,
    messageSpacing: settings.messageSpacing,
    hideActivity: settings.hideActivity,
  });
  const { threadTimelineSet } = threadState;
  // The feature revision includes trust changes in this room and cross-room fork prefixes.
  const rowDataRevision = `${session.snapshot.timelineRevision}|${feature.rowRepaintRevision}|${dataRevision}`;
  const relatedKeys = useRelatedAttachmentKeys();
  // Find the root by ID rather than assuming it is the first own event.
  const roomRoot = relatedKeys.length
    ? ownThreadEvents.find(
        (event) =>
          event.getId() === threadId && (!event.threadRootId || event.threadRootId === threadId)
      )
    : undefined;
  const rootPeers = useMemo(() => {
    void rowDataRevision;
    return roomRoot && loadedRoomAttachmentSiblings(room, [roomRoot], relatedKeys);
  }, [relatedKeys, room, roomRoot, rowDataRevision]);
  const matchesRootPeer = useMemo(() => {
    const identity = roomRoot && relatedAttachmentIdentity(roomRoot, relatedKeys);
    if (!identity) return undefined;
    const ids = new Set(rootPeers?.map((event) => event.getId()));
    ids.delete(undefined);
    return (event: MatrixEvent) =>
      event.getRoomId() === room.roomId &&
      ((event.getSender() === identity.sender && event.getTs() === identity.ts) ||
        ids.has(event.getAssociatedId()) ||
        ids.has(event.getId()));
  }, [relatedKeys, room.roomId, roomRoot, rootPeers]);
  const matchesRootPeerRef = useLatestRef(matchesRootPeer);
  // The row renderer watches mounted events and edits; plans also depend on offscreen ones.
  useEffect(() => {
    let queued = false;
    let rebuildRows = false;
    let current = true;
    const onDecrypted = (event: MatrixEvent) => {
      const indexes = threadEventIndexMapRef.current;
      const id = event.getId() ?? '';
      const indexed =
        indexes.has(id) ||
        indexes.has(event.getAssociatedId() ?? '') ||
        matchesRootPeerRef.current?.(event);
      const grouping = groupRenderersEnabledRef.current;
      const wakeCandidate =
        (grouping || indexed) &&
        eventBelongsToThread(event, threadId) &&
        isSilentScheduledWakeCandidate(event);
      const wake = wakeCandidate && isSilentScheduledWake(event, room);
      if (grouping && wake) rebuildRows = true;
      if (wakeCandidate) {
        // A detached supplemental event can decrypt after it first enters the projection.
        const wakes = supplementalSilentWakesRef.current;
        if (
          id &&
          wakes?.room === room &&
          wakes.threadId === threadId &&
          ownThreadEventIndexMapRef.current.has(id) &&
          !threadTimelineSet?.findEventById?.(id) &&
          !room.getUnfilteredTimelineSet().findEventById(id)
        ) {
          wakes.byId.set(id, event);
        }
      }
      if (queued || (!indexed && !(grouping && wake))) return;
      queued = true;
      queueMicrotask(() => {
        queued = false;
        if (!current) return;
        // A known wake can leave the row projection after decryption, not just change content.
        if (rebuildRows && groupRenderersEnabledRef.current) notifyEventsChanged();
        else forceDataRender();
        rebuildRows = false;
      });
    };
    const onThreadUpdate = (thread: Thread) => {
      if (
        thread.id !== threadId &&
        (threadEventIndexMapRef.current.has(thread.id) ||
          (thread.rootEvent && matchesRootPeerRef.current?.(thread.rootEvent)))
      )
        forceDataRender();
    };
    mx.on(MatrixEventEvent.Decrypted, onDecrypted);
    room.on(ThreadEvent.Update, onThreadUpdate);
    return () => {
      current = false;
      mx.removeListener(MatrixEventEvent.Decrypted, onDecrypted);
      room.removeListener(ThreadEvent.Update, onThreadUpdate);
    };
  }, [
    groupRenderersEnabledRef,
    matchesRootPeerRef,
    mx,
    notifyEventsChanged,
    ownThreadEventIndexMapRef,
    room,
    threadEventIndexMapRef,
    threadId,
    threadTimelineSet,
  ]);
  const rowTimelineSet = threadTimelineSet || room.getUnfilteredTimelineSet();
  const timelineSetForRow = useCallback(
    (event: MatrixEvent) => {
      const prefix = forkPrefixThreadId(event, event.getId() ?? '', forkPrefixEventIds);
      return prefix
        ? rowEditTimelineSet(rowEventRoom(mx, room, event, prefix), prefix, rowTimelineSet)
        : rowTimelineSet;
    },
    [forkPrefixEventIds, mx, room, rowTimelineSet]
  );
  const { isScheduledPromptRow: readsScheduledPrompt } = feature;
  const isScheduledPromptRow = useCallback(
    (event: MatrixEvent) =>
      readsScheduledPrompt(
        event,
        forkPrefixThreadId(event, event.getId() ?? '', forkPrefixEventIds),
        timelineSetForRow(event)
      ),
    [forkPrefixEventIds, readsScheduledPrompt, timelineSetForRow]
  );
  const getRowContent = useMemo(() => {
    void rowDataRevision;
    void threadEvents; // SDK replacements and timeline resets also rebuild the rows.
    const contentByEvent = new Map<MatrixEvent, Record<string, unknown>>();
    return (event: MatrixEvent) => {
      let content = contentByEvent.get(event);
      if (!content) {
        content = getLatestMessageContent(
          event,
          getEditedEvent(event.getId() ?? '', event, timelineSetForRow(event))
        );
        contentByEvent.set(event, content);
      }
      return content;
    };
  }, [rowDataRevision, threadEvents, timelineSetForRow]);
  const threadRowHidden = useMessageRowHidden(mx.getUserId() ?? undefined);
  const isHiddenByPlugin = useCallback(
    (event: MatrixEvent) => isPluginHiddenRow(event, getRowContent, threadRowHidden, revealed),
    [getRowContent, threadRowHidden, revealed]
  );
  const isHiddenByPluginId = useCallback(
    (id: string) => {
      const event = threadRowHidden ? threadState.threadEventMap?.get(id) : undefined;
      return !!event && isHiddenByPlugin(event);
    },
    [threadRowHidden, threadState.threadEventMap, isHiddenByPlugin]
  );
  const pluginHiddenThreadIds = useMemo(
    () =>
      threadRowHidden
        ? new Set(threadEvents.filter(isHiddenByPlugin).flatMap((e) => e.getId() ?? []))
        : EMPTY_IDS,
    [threadRowHidden, threadEvents, isHiddenByPlugin]
  );
  const threadHistory = {
    sdkLoaded: session.snapshot.open.sdkReady,
    canPaginateBack: threadState.canPaginateThreadBack,
    hasMoreCachedBack: threadHasMoreCachedBack,
  };
  const {
    trustedAccountIds,
    trustedAccountIdsForRoom,
    viewerId,
    membershipRevision,
    trustVersion,
  } = useTrustedRoomAccounts(room, ignoredUsersSet);
  const costRows = useLatestRef(readThreadEvents);
  const threadConversationCost = useMemo(() => {
    const args = {
      mx,
      room,
      threadId,
      cutoffEventId: forkAt,
      scheduler: engine.scheduler,
      viewerId,
      ignoredUserIds: ignoredUsersSet,
    };
    const read: ReadConversationCost = (signal, publish, options) => {
      const { signal: lifetime, cleanup } = anySignal([signal, engine.scheduler.abortSignal()]);
      if (lifetime.aborted) return cleanup();
      lifetime.addEventListener('abort', cleanup, { once: true });
      const start = (module: NonNullable<typeof loadedCostModule>) => {
        loadedCostModule = module;
        if (!lifetime.aborted)
          module.watchConversationCost(
            { ...args, liveEvents: costRows.current },
            lifetime,
            publish,
            options
          );
      };
      const onError = () => {
        lifetime.removeEventListener('abort', cleanup);
        cleanup();
        if (!lifetime.aborted) publish({ status: 'failed' });
      };
      if (loadedCostModule) {
        try {
          start(loadedCostModule);
        } catch {
          onError();
        }
      } else {
        publish({ status: 'loading' });
        void import('../threads/loadFullThreadConversationCost').then(start).catch(onError);
      }
    };
    return { read, peek: () => loadedCostModule?.peekCachedConversationCost(args) };
  }, [costRows, engine.scheduler, forkAt, ignoredUsersSet, mx, room, threadId, viewerId]);
  const approvalTimeline = useThreadApprovalTimeline(
    ownThreadRows,
    ignoredUsersSet,
    threadId,
    eventId,
    focusEventId
  );
  const secretRequestPlan = useInlineSecretRequestPlan({
    room,
    events: ownThreadRows,
    getContent: getRowContent,
    ignored: ignoredUsersSet,
    viewerId,
    threadId,
    routeId: eventId,
    focusId: focusEventId,
  });
  const drawnSecretRequestIds = useDrawnSecretRequestIds(secretRequestPlan);
  const foldPlanBase = useMemo(() => {
    void membershipRevision;
    return {
      events: threadEvents,
      getContent: getRowContent,
      room,
      trustedAccountIds,
      trustedAccountIdsForRoom,
      ignored: ignoredUsersSet,
      viewerId,
    };
  }, [
    threadEvents,
    getRowContent,
    room,
    trustedAccountIds,
    trustedAccountIdsForRoom,
    ignoredUsersSet,
    viewerId,
    membershipRevision,
  ]);
  const voiceTranscripts = useVoiceTranscriptPlan(
    useMemo(() => {
      const { room, viewerId, ignored } = foldPlanBase;
      return {
        ...foldPlanBase,
        revealed,
        expectsAnswer: () => roomExpectsVoiceAnswer(room, viewerId, ignored),
        hasThreadReplies: (event: MatrixEvent) => {
          const id = event.getId();
          return (
            (getKnownThreadReplyCount(event) ?? 0) > 0 ||
            (!!id && (room.getThread(id)?.length ?? 0) > 0)
          );
        },
      };
    }, [foldPlanBase, revealed])
  );
  const modelChanges = useModelChangePlan(
    useMemo(
      () => ({
        ...foldPlanBase,
        keeps: (id: string) => revealed.has(id) || isHiddenByPluginId(id) || forksByPoint.has(id),
      }),
      [foldPlanBase, revealed, isHiddenByPluginId, forksByPoint]
    )
  );
  const replyCards = useReplyCardPlan(
    room,
    useMemo(
      () => ({
        threadId,
        events: ownThreadRows,
        viewerId,
        isHidden: (event: MatrixEvent) =>
          isHiddenByPlugin(event) || modelChanges.byMarkerId.has(event.getId() ?? ''),
        revealed,
      }),
      [threadId, ownThreadRows, viewerId, isHiddenByPlugin, modelChanges, revealed]
    ),
    membershipRevision
  );
  const baseRowPlans = useMemo(
    () => ({ approvalTimeline, voiceTranscripts, replyCards, modelChanges }),
    [approvalTimeline, voiceTranscripts, replyCards, modelChanges]
  );
  const isHiddenWithoutPastes = useCallback(
    (event: MatrixEvent) =>
      isTimelineRowHidden(event, {
        messageData: baseRowPlans,
        ignoredUsersSet,
        showHiddenEvents: settings.showHiddenEvents,
        isHiddenByPlugin,
      }),
    [baseRowPlans, ignoredUsersSet, settings.showHiddenEvents, isHiddenByPlugin]
  );
  const forkStartId = forkPrefix.parent ? ownThreadRows[0]?.getId() : undefined;
  const pinnedRowIds = useMemo(() => {
    const ids = new Set(revealed);
    if (forkStartId) ids.add(forkStartId);
    if (shownForkPoint) ids.add(shownForkPoint);
    return ids;
  }, [forkStartId, revealed, shownForkPoint]);
  const { pasteAttachments, isHiddenBeforeFolding: isHiddenWithPastes } = usePasteAttachmentPlan({
    events: threadEvents,
    getContent: getRowContent,
    isHidden: isHiddenWithoutPastes,
    keepFile: pasteFileOwnsRow({
      pinnedIds: pinnedRowIds,
      forksByPoint,
      timelineSetFor: timelineSetForRow,
    }),
  });

  const forksByThread = useRoomThreadForks(room, mx, relatedKeys.length > 0);
  const attachmentPins = relatedKeys.length ? roomPins : undefined;
  const attachmentEditId = relatedKeys.length ? feature.editingEventId : undefined;
  const attachmentSends = useMemo(() => {
    void [attachmentPins, rowDataRevision];
    if (findSearching) return EMPTY_ATTACHMENT_SEND_ROWS;
    return attachmentSendRows({
      room,
      rows: threadEvents,
      timelineSet: rowTimelineSet,
      relatedAttachments: relatedKeys.length ? { keys: relatedKeys, forksByThread } : undefined,
      loadedPeers: rootPeers,
      isHidden: (event) => {
        const id = event.getId() ?? '';
        return (
          isHiddenWithoutPastes(event) ||
          voiceTranscripts.byVoiceId.has(id) ||
          voiceTranscripts.pendingVoiceIds.has(id) ||
          replyCards.byReply.has(id) ||
          secretRequestPlan.byReply.has(id) ||
          forkPrefixEventIds.has(id)
        );
      },
      editingEventId: attachmentEditId,
      keepIds: findResultId ? new Set([...pinnedRowIds, findResultId]) : pinnedRowIds,
      forksByPoint,
    });
  }, [
    attachmentEditId,
    attachmentPins,
    findResultId,
    findSearching,
    forkPrefixEventIds,
    forksByPoint,
    forksByThread,
    isHiddenWithoutPastes,
    pinnedRowIds,
    relatedKeys,
    replyCards,
    room,
    rootPeers,
    rowDataRevision,
    rowTimelineSet,
    secretRequestPlan.byReply,
    threadEvents,
    voiceTranscripts,
  ]);
  const threadRowsWithAttachmentMembers = useMemo(
    () => expandAttachmentSendRows(threadEvents, attachmentSends),
    [attachmentSends, threadEvents]
  );
  const imageSlideSource = useTimelineImageSlides({
    room,
    events: threadRowsWithAttachmentMembers,
    timelineSetForRow,
    attachmentSends,
    forkPrefixEventIds,
    isHiddenByPlugin,
    ignoredUsersSet,
  });
  const isHiddenBeforeFolding = useMemo(
    () => hiddenBeforeAttachmentSendFolding(attachmentSends, isHiddenWithPastes),
    [attachmentSends, isHiddenWithPastes]
  );

  const isTitleRowHidden = useMemo(() => {
    const inlineCardIds = inlineSecretRequestCardIds(secretRequestPlan.byReply);
    return (event: MatrixEvent) =>
      isHiddenBeforeFolding(event) || inlineCardIds.has(event.getId() ?? '');
  }, [isHiddenBeforeFolding, secretRequestPlan.byReply]);
  const threadSummaryTimeline = useThreadSummaryTimeline(threadEvents, {
    history: threadHistory,
    getContent: getRowContent,
    isHidden: isTitleRowHidden,
    routeId: eventId,
    focusId: focusEventId,
  });
  const { isQuietMarkerRow } = feature;
  const isTurnQuietMarker = useCallback(
    (event: MatrixEvent) =>
      isQuietMarkerRow(
        event,
        { threadSummaryTimeline, modelChanges, forkPrefixEventIds },
        rowTimelineSet
      ),
    [forkPrefixEventIds, isQuietMarkerRow, modelChanges, rowTimelineSet, threadSummaryTimeline]
  );
  const { history } = session.snapshot;
  const hasSyncGap =
    history.cacheCoverage?.hasSyncGap === true && !history.backwardBoundaryConfirmed;
  const openingUnread = useThreadUnreadAtOpen({
    viewKey: findScopeKey,
    room,
    threadId,
    thread: threadState.thread,
    viewerId: forkAt || isLocalEchoEventId(threadId) ? undefined : viewerId,
    tail:
      !threadState.canPaginateThreadFront &&
      (hasSyncGap
        ? threadTailLoaded && 'sdk'
        : threadTailLoaded || matchesServerThreadSummary(threadState.thread, ownThreadEvents)),
    hasOlder: showThreadLoadOlder || (history.loadError && !history.backwardBoundaryConfirmed),
    ownEvents: ownThreadEvents,
    replies: ownReplies,
    revision: rowDataRevision,
  });
  const shelfRows = useMemo(() => {
    void rowDataRevision; // An edit can change the effective status without replacing the row.
    return {
      roomId: room.roomId,
      events: threadEvents,
      viewerId,
      timelineSetFor: timelineSetForRow,
      pinnedIds: pinnedRowIds,
      findResultId,
      forkPrefixEventIds,
      forkStartId,
      forksByPoint,
      shownForkPoint,
      splitGroupBefore: openingUnread?.splitGroupBefore,
      isHidden: (event: MatrixEvent) =>
        threadSummaryTimeline.hiddenEventIds.has(event.getId() ?? '') ||
        drawnSecretRequestIds.has(event.getId() ?? '') ||
        isHiddenBeforeFolding(event),
    };
  }, [
    rowDataRevision,
    room.roomId,
    threadEvents,
    viewerId,
    timelineSetForRow,
    pinnedRowIds,
    findResultId,
    forkPrefixEventIds,
    forkStartId,
    forksByPoint,
    shownForkPoint,
    openingUnread?.splitGroupBefore,
    threadSummaryTimeline.hiddenEventIds,
    drawnSecretRequestIds,
    isHiddenBeforeFolding,
  ]);
  const workflowLookup = useWorkflowRunLookup(shelfRows, !findSearching);
  const sourceRows = useMemo(
    () => ({
      ...shelfRows,
      ...baseRowPlans,
      threadId,
      pasteAttachments,
      attachmentSends,
      secretRequestPlan,
      editingEventId: feature.editingEventId,
      isQuietMarker: isTurnQuietMarker,
      hasThreadReplies: (id: string) => (room.getThread(id)?.length ?? 0) > 0,
    }),
    [
      shelfRows,
      baseRowPlans,
      threadId,
      pasteAttachments,
      attachmentSends,
      secretRequestPlan,
      feature.editingEventId,
      isTurnQuietMarker,
      room,
    ]
  );
  const isThreadSeam = useCallback(
    (event: MatrixEvent, index: number) => {
      const id = event.getId();
      return index - 1 === threadLoadOlderAt || id === forkStartId || id === shownForkPoint;
    },
    [forkStartId, shownForkPoint, threadLoadOlderAt]
  );
  const activityUnreadBoundary = openingUnread?.candidates.values().next().value?.row;
  const planQuiet = useQuietUpdatePlanner(threadEvents, mx, room, !findSearching);
  const activityPlan = useMemo(() => {
    if (findSearching) return EMPTY_QUIET_PLAN;
    return planQuiet({
      room,
      timelineSetFor: sourceRows.timelineSetFor,
      pinnedIds: sourceRows.pinnedIds,
      activityUnreadBoundary,
      activitySyncGap,
      activityPinnedIds: new Set(roomPins),
      isSkipped: sourceRows.isHidden,
      breakBefore: isThreadSeam,
      audits: silentRuns,
      protects: (event, id) =>
        sourceRows.forkPrefixEventIds.has(id) || keepsGroupedSourceRow(sourceRows, event, id),
      completedWorkflowIds: workflowLookup.completedIds,
      activityOnly: true,
    });
  }, [
    activitySyncGap,
    activityUnreadBoundary,
    findSearching,
    isThreadSeam,
    planQuiet,
    room,
    roomPins,
    silentRuns,
    sourceRows,
    workflowLookup.completedIds,
  ]);
  const workflowRunShelves = useGroupedWorkflowRunShelves(
    workflowLookup,
    activityPlan.claimedWorkflowIds,
    savedNativeId
  );
  const activityEventIds = activityPlan.claimedActivityIds;
  const collectBreakBeforeEventIds = useCallback(() => {
    void rowDataRevision;
    void silentWakeRevision;
    if (threadEvents.length < 2) return undefined;
    const wakes = supplementalSilentWakesRef.current;
    const supplemental = wakes?.threadId === threadId ? wakes.byId.values() : [];
    const rawEvents = threadState.thread
      ? getThreadTimelineEvents(threadState.thread)
      : (room.getUnfilteredTimelineSet().getTimelines?.() ?? []).flatMap((timeline) =>
          timeline.getEvents().filter((event) => eventBelongsToThread(event, threadId))
        );
    return collectThreadSilentWakeBreaks(
      forkPoint ? readThreadEvents : ownThreadRows,
      forkPrefix.events,
      threadEvents,
      [...supplemental, ...rawEvents],
      room,
      (event) => {
        const roomId = event.getRoomId();
        return roomId && roomId !== room.roomId ? (mx.getRoom(roomId) ?? undefined) : room;
      },
      threadId
    );
  }, [
    forkPoint,
    forkPrefix.events,
    mx,
    ownThreadRows,
    readThreadEvents,
    room,
    rowDataRevision,
    silentWakeRevision,
    threadEvents,
    threadId,
    threadState.thread,
  ]);
  const groupRows = useMemo(
    () => ({
      ...sourceRows,
      workflowRunShelves,
      isFoldBreak: (id: string) => {
        // Even an inlined secret request can own a closed TurnBreak.
        return (
          activityEventIds.has(id) || silentRuns?.breaks.has(id) || drawnSecretRequestIds.has(id)
        );
      },
    }),
    [sourceRows, activityEventIds, drawnSecretRequestIds, silentRuns, workflowRunShelves]
  );
  const pluginGroups = usePluginGroupPlan(groupRows, !findSearching, collectBreakBeforeEventIds);
  const getTurnRowContent = useMemo(
    () => createGroupedTurnContentLookup(getRowContent, pluginGroups),
    [getRowContent, pluginGroups]
  );
  const groupedTailIds = pluginGroups?.hiddenEventIds;
  const isHiddenBeforeTurnFolds = useCallback(
    (event: MatrixEvent) =>
      !!silentRuns?.breaks.has(event.getId() ?? '') ||
      threadSummaryTimeline.hiddenEventIds.has(event.getId() ?? '') ||
      workflowRunShelves.hiddenEventIds.has(event.getId() ?? '') ||
      isHiddenBeforeFolding(event),
    [isHiddenBeforeFolding, silentRuns, threadSummaryTimeline, workflowRunShelves.hiddenEventIds]
  );
  const isTurnRowSkipped = useMemo(
    () =>
      groupedTailIds
        ? (event: MatrixEvent) =>
            isHiddenBeforeTurnFolds(event) ||
            (groupedTailIds.has(event.getId() ?? '') &&
              !isTurnAnswer(
                event,
                getTurnRowContent,
                isTurnQuietMarker,
                viewerId,
                roomTrustContextFor(event.getRoomId(), room)
              ))
        : isHiddenBeforeTurnFolds,
    [getTurnRowContent, groupedTailIds, isHiddenBeforeTurnFolds, isTurnQuietMarker, room, viewerId]
  );
  const { jobs: backgroundJobs } = useRoomBackgroundJobs(room);
  const backgroundState = useMemo(
    () => indexThreadBackgroundJobs(backgroundJobs).get(threadId),
    [backgroundJobs, threadId]
  );
  const scheduledTurns = useMemo(
    () => ({
      qualifies: isScheduledPromptRow,
      isSkipped: (event: MatrixEvent) => {
        const id = event.getId() ?? '';
        return (
          isHiddenBeforeTurnFolds(event) ||
          !!groupedTailIds?.has(id) ||
          drawnSecretRequestIds.has(id)
        );
      },
      breakBefore: (event: MatrixEvent, index: number) => {
        const id = event.getId() ?? '';
        return (
          isThreadSeam(event, index) || activityEventIds.has(id) || !!silentRuns?.breaks.has(id)
        );
      },
    }),
    [
      activityEventIds,
      isScheduledPromptRow,
      isThreadSeam,
      isHiddenBeforeTurnFolds,
      groupedTailIds,
      drawnSecretRequestIds,
      silentRuns,
    ]
  );
  const { quietFolds } = useMemo(() => {
    return planQuiet({
      room,
      thread: true,
      timelineSetFor: groupRows.timelineSetFor,
      pinnedIds: groupRows.pinnedIds,
      isSkipped: scheduledTurns.isSkipped,
      breakBefore: (_event, index) => index - 1 === threadLoadOlderAt,
      audits: silentRuns,
      protects: (event, id) =>
        groupRows.forkPrefixEventIds.has(id) ||
        !!pluginGroups?.byAnchor.has(id) ||
        keepsGroupedSourceRow(groupRows, event, id),
      claimedActivityIds: activityEventIds,
    });
  }, [
    activityEventIds,
    groupRows,
    planQuiet,
    pluginGroups,
    room,
    scheduledTurns,
    silentRuns,
    threadLoadOlderAt,
  ]);
  const routeFoldTarget = useMemo(() => ({ eventId }), [eventId]);
  const turnFolds = useThreadTurnFolds({
    room,
    threadId,
    events: threadEvents,
    viewerId,
    getContent: getTurnRowContent,
    timelineSet: rowTimelineSet,
    isSkipped: isTurnRowSkipped,
    isQuietMarker: isTurnQuietMarker,
    pinnedIds: pinnedRowIds,
    backgroundState,
    readingMemory: threadReadingMemory,
    scheduled: scheduledTurns,
    quietFolds,
    activityPlan,
    revealTarget: focusToken.current?.item ?? routeFoldTarget,
  });
  const timelineAtLiveEnd = isTimelineAtLiveEnd({
    threadId,
    liveTimelineLinked: true,
    rangeAtEnd: true,
    canPaginateThreadFront: threadState.canPaginateThreadFront,
    threadTailLoaded,
  });
  const atLiveEndRef = useLatestRef(timelineAtLiveEnd);
  useThreadReadingPlace(threadReadingMemory, scrollElement, restoring, atLiveEndRef);
  const itemCount = threadEvents.length + threadLeadingOffset;
  // Decryption can change the caption matches without changing which file rows are hidden.
  const hiddenPasteIds = pasteAttachments.hiddenEventIds;
  const rowHidingPlans = useMemo(
    () => ({
      ...baseRowPlans,
      pasteAttachments: { hiddenEventIds: hiddenPasteIds },
      attachmentSends,
      workflowRunShelves,
      pluginGroups,
    }),
    [baseRowPlans, hiddenPasteIds, attachmentSends, workflowRunShelves, pluginGroups]
  );
  const [threadHiddenIds, nonTurnHiddenIds] = useMemo(() => {
    const planned = plannedHiddenTimelineRowIds(rowHidingPlans);
    let extra: Set<string> | undefined;
    for (const id of pluginHiddenThreadIds) (extra ??= new Set(planned)).add(id);
    for (const id of drawnSecretRequestIds) {
      if (!turnFolds.view.breaks.has(id)) (extra ??= new Set(planned)).add(id);
    }
    const ids = extra ?? planned;
    const folded = turnFolds.view.hiddenIds;
    return [folded.size ? new Set([...ids, ...folded]) : ids, ids] as const;
  }, [rowHidingPlans, pluginHiddenThreadIds, drawnSecretRequestIds, turnFolds.view]);
  useLayoutEffect(() => {
    if (secretRequestPlan.byReply.size === 0 || drawnSecretRequestIds.size === 0) return;
    const staleCardIds: string[] = [];
    for (const [replyId, calls] of secretRequestPlan.byReply) {
      if (threadHiddenIds.has(replyId) || turnFolds.view.closedBreakKeys.has(replyId)) {
        calls.forEach(({ eventId: id }) => staleCardIds.push(id));
      }
    }
    secretRequestPlan.drawn.reconcile(staleCardIds);
  }, [secretRequestPlan, drawnSecretRequestIds, threadHiddenIds, turnFolds.view.closedBreakKeys]);

  const isCanvasRowHidden = useCallback(
    (event: MatrixEvent) =>
      threadHiddenIds.has(event.getId() ?? '') || isHiddenBeforeTurnFolds(event),
    [isHiddenBeforeTurnFolds, threadHiddenIds]
  );
  const canvasRowBlocked = useCallback(
    (event: MatrixEvent) => {
      // Draft rows are read-only and cannot draw a Canvas inside the answer.
      if (forkAt) return true;
      const id = event.getId() ?? '';
      return (
        isCanvasRowHidden(event) ||
        turnFolds.view.closedBreakKeys.has(id) ||
        feature.editingEventId === id
      );
    },
    [feature.editingEventId, forkAt, isCanvasRowHidden, turnFolds.view.closedBreakKeys]
  );
  const {
    placement: canvasPlacement,
    hiddenCanvasIds,
    canvasTitlesFor,
  } = useInlineCanvasPlacement({
    events: ownThreadRows,
    room,
    threadId,
    ignored: ignoredUsersSet,
    revealId: eventId,
    focusId: focusEventId,
    membershipRevision,
    trustVersion,
    blocked: canvasRowBlocked,
    timelineSetFor: timelineSetForRow,
    revision: rowDataRevision,
  });
  const rowHiddenIds = useMemo(
    () =>
      hiddenCanvasIds.size ? new Set([...threadHiddenIds, ...hiddenCanvasIds]) : threadHiddenIds,
    [threadHiddenIds, hiddenCanvasIds]
  );

  const isHiddenOutsideTurn = useCallback(
    (event: MatrixEvent, id: string) =>
      nonTurnHiddenIds.has(id) ||
      hiddenCanvasIds.has(id) ||
      ignoredUsersSet.has(event.getSender() ?? '') ||
      isHiddenBeforeTurnFolds(event) ||
      // Quiet markers do not take the opening unread divider, even as activity anchors.
      isTurnQuietMarker(event),
    [nonTurnHiddenIds, hiddenCanvasIds, ignoredUsersSet, isHiddenBeforeTurnFolds, isTurnQuietMarker]
  );
  const isOpeningRowHidden = useCallback(
    (event: MatrixEvent, id: string) =>
      !turnFolds.view.breaks.get(id)?.fold.activity &&
      (isRowlessTimelineEvent(event) ||
        turnFolds.view.closedAnchorById.has(id) ||
        isHiddenOutsideTurn(event, id)),
    [turnFolds.view, isHiddenOutsideTurn]
  );
  const committedAlignment =
    openingAlignment.current?.visit === visit ? openingAlignment.current.startAligned : undefined;
  const hasOpeningReply =
    committedAlignment === undefined &&
    opensAtLatest &&
    ownReplies.some((event) => !isOpeningRowHidden(event, event.getId() ?? ''));
  const displayedThreadRoot =
    liveThreadRoot || cachedThreadRoot
      ? undefined
      : ownThreadEvents.find((event) => event.getId() === threadId);
  const canCommitOpeningAlignment =
    hasOpeningReply ||
    (committedAlignment === undefined &&
      opensAtLatest &&
      threadEvents.some((event) => !isOpeningRowHidden(event, event.getId() ?? '')) &&
      !hasKnownOlderThreadReplies({
        ...threadOlderHistoryCheck,
        cachedRoot: cachedThreadRoot ?? displayedThreadRoot,
      }));
  const { initialCacheHydrated } = session.snapshot.open;
  const choosingTailAlignment = hasOpeningReply && !threadState.canPaginateThreadFront;
  const missingOpeningReplies =
    choosingTailAlignment &&
    !history.backwardBoundaryConfirmed &&
    (showThreadLoadOlder ||
      threadSeedMayMissReplies(
        threadState.thread,
        initialCacheHydrated ? (history.cacheCoverage ?? null) : undefined,
        threadState.loadedReplyCount
      )) &&
    !matchesServerThreadSummary(threadState.thread, ownThreadEvents);
  // A terminal replies page does not rule out a root still arriving from the cache.
  const missingOpeningRoot =
    choosingTailAlignment &&
    (!history.backwardBoundaryConfirmed || !initialCacheHydrated) &&
    !ownThreadEvents.some((event) => event.getId() === threadId);
  const startAligned = committedAlignment ?? !(missingOpeningReplies || missingOpeningRoot);
  const unreadAtOpen = useMemo(
    () => projectThreadUnreadAtOpen(openingUnread, isHiddenOutsideTurn, turnFolds.view),
    [openingUnread, isHiddenOutsideTurn, turnFolds.view]
  );
  const unreadMarkerRef = useRef<HTMLDivElement>(null);
  const unreadId = unreadAtOpen?.covered
    ? (unreadAtOpen.dividerId ?? unreadAtOpen.candidateId)
    : undefined;
  // An absorbed wake has no native message row. Its open Checked row owns the divider.
  const threadUnreadId =
    unreadId && activityEventIds.has(unreadId)
      ? (threadEvents[threadEventIndexMap.get(unreadId) ?? -1]?.getId() ?? unreadId)
      : unreadId;

  const canvasEnabled = canvasesEnabled(useOptionalClientConfig());
  const openCanvasId = useContext(ChatUiActionContext)?.openCanvasId;
  const { heldFraming, reportHeldFraming } = useHeldInlineCanvasFraming();
  const continuesAfterMetadata = useMemo(
    () =>
      canvasEnabled && viewerId && !forkAt
        ? threadInlineCanvasGroup({
            events: threadEvents,
            room,
            threadId,
            viewerId,
            openCanvasId,
            heldFraming,
            hiddenCanvasIds,
            loadOlderAt: threadLoadOlderAt,
            getContent: getRowContent,
            isSeparate: (event) => {
              const id = event.getId() ?? '';
              return (
                event === displayOnlyEvent ||
                forkPrefixEventIds.has(id) ||
                turnFolds.view.breaks.has(id) ||
                isCanvasRowHidden(event) ||
                isTurnQuietMarker(event) ||
                !!pluginGroups?.byAnchor.has(id) ||
                workflowRunShelves.byAnchor.has(id)
              );
            },
          })
        : undefined,
    [
      canvasEnabled,
      viewerId,
      forkAt,
      threadEvents,
      room,
      threadId,
      openCanvasId,
      heldFraming,
      hiddenCanvasIds,
      threadLoadOlderAt,
      getRowContent,
      displayOnlyEvent,
      forkPrefixEventIds,
      turnFolds.view.breaks,
      isCanvasRowHidden,
      isTurnQuietMarker,
      pluginGroups,
      workflowRunShelves,
    ]
  );

  const [showToolCalls] = useToolCallsShown(room.roomId, threadId);
  const readingLayout = usePhoneReadingLayout(settings.messageLayout);
  const { coarsePointer, disclosureMinPx, wrapChars } = resolveTimelineLayoutMetrics(
    scrollElement?.clientWidth,
    phone,
    { readingLayout, rootFontPx: env.rootFontPx }
  );
  const ownStartIndex = threadEventIndexMap.get(forkStartId ?? '');
  const groupStartIndex = forkPrefix.parent ? ownStartIndex : undefined;
  const replyPolicy = useMemo(
    () => ({
      voiceTranscripts,
      pasteAttachments,
      attachmentSends,
      workflowRunShelves,
      pluginGroups,
      threadEventMap: threadState.threadEventMap,
      isScheduledPromptRow,
      isHiddenByPluginId,
    }),
    [
      voiceTranscripts,
      pasteAttachments,
      attachmentSends,
      workflowRunShelves,
      pluginGroups,
      threadState.threadEventMap,
      isScheduledPromptRow,
      isHiddenByPluginId,
    ]
  );
  const { estimateSize, getItemKey } = useMemo(() => {
    void rowDataRevision; // SDK events and relations can change in place.
    return threadTimelineRowSizing({
      compactLayout: env.compactLayout,
      threadEvents,
      threadLoadOlderAt,
      threadUnreadId,
      continuesAfterMetadata,
      replyPolicy,
      groupStartIndex,
      disclosureMinPx,
      isHiddenForContext: isHiddenBeforeTurnFolds,
      turnFolds: turnFolds.view,
      silentRuns,
      hiddenIds: rowHiddenIds,
      wrapChars,
      foldedBodyPx: env.foldedBodyPx,
      readingLayout,
      coarsePointer,
      getRowTimelineSet: timelineSetForRow,
      showToolCalls,
      manualExpansionState: feature.manualExpansionState,
      longTextCacheOwner: mx,
      urlPreviewCacheOwner: feature.showUrlPreview ? mx : undefined,
      matchMessageLink: feature.matchMessageLink,
    });
  }, [
    coarsePointer,
    continuesAfterMetadata,
    disclosureMinPx,
    groupStartIndex,
    isHiddenBeforeTurnFolds,
    replyPolicy,
    env.compactLayout,
    env.foldedBodyPx,
    feature.manualExpansionState,
    feature.matchMessageLink,
    feature.showUrlPreview,
    mx,
    readingLayout,
    threadLoadOlderAt,
    threadUnreadId,
    rowDataRevision,
    timelineSetForRow,
    showToolCalls,
    silentRuns,
    threadEvents,
    rowHiddenIds,
    turnFolds.view,
    wrapChars,
  ]);
  const list = useTimelineListLedger(scroll, {
    estimateSize,
    getItemKey,
    itemCount,
    latestAtTop: false,
    roomId: room.roomId,
    threadId,
    opensAtLatest,
    threadOpeningVisit: visit,
    editingRowKey: attachmentEditId
      ? (attachmentSends.anchorByTail.get(attachmentEditId) ?? attachmentEditId)
      : feature.editingEventId,
    suspendThreadHistoryAnchor: !!focusItem?.scrollTo || !!session.targets.getPending(),
    foldedRowKeys: rowHiddenIds,
    closedBreakKeys: turnFolds.view.closedBreakKeys,
    explicitFoldIntent: turnFolds.foldIntent,
    inlineBoundaryKey:
      threadLoadOlderAt === undefined ? undefined : threadEvents[threadLoadOlderAt]?.getId(),
    // Keep the control attached offscreen, even when it shares the first tile with the root.
    pinThreadLeadingItem: threadLoadOlderAt === -1 || threadLoadOlderAt === 0,
    minSelectableIndex: threadLeadingOffset,
    anchorSkipLeading: threadLeadingOffset + (threadEvents[0]?.getId() === threadId ? 1 : 0),
    canLoadOlder: showThreadLoadOlder,
    startAligned,
    forceRender: forceLayoutRender,
    readerScrolledRef,
  });
  const { ledger, virtualizer, virtualizerRef, heldLayout, clearHoldOffset } = list;
  const prependViewport = useThreadPrependViewport({
    scrollRef,
    bottomFollow,
    virtualizer,
  });
  const threadPagination = useThreadPagination(session.commands, route, {
    mx,
    room,
    sessionId,
    beginThreadCacheWrite,
    thread: threadState.thread,
    threadEvents: ownThreadEvents,
    loadError: session.snapshot.history.loadError,
    retryableLoadError: session.snapshot.history.retryableLoadError,
    viewport: prependViewport,
  });
  useTimelineRowMeasurementResets({
    virtualizer,
    events: threadEvents,
    estimate: estimateSize,
    indexOffset: threadLeadingOffset,
    hiddenIds: rowHiddenIds,
    turnBreaks: turnFolds.view.breaks,
    pluginAnchors: pluginGroups?.byAnchor,
    threadUnreadId,
  });

  const { scrollToElement, scrollThreadEventIntoView, cancelRowJump } = useTimelineRowJumps({
    getScrollElement,
    virtualizerRef,
    threadEventIndexMapRef,
    threadLeadingOffsetRef,
  });
  const cancelThreadBottomSettle = bottomFollow.disarm;
  const scrollThreadToEnd = useCallback(
    (smooth = false) => {
      clearHoldOffset();
      virtualizerRef.current.scrollToEnd({ behavior: smooth ? 'smooth' : 'auto' });
    },
    [clearHoldOffset, virtualizerRef]
  );

  const { handleOpenEvent, openRoomEventRoute } = useRoomEventOpenController({
    ...env.filters,
    alive,
    cancelThreadBottomSettle,
    effectiveViewMode: viewMode,
    focusEventInRoom: props.focusEventInRoom,
    mx,
    navigateRoomThread,
    threadTargets: session.targets,
    room,
    scrollRef,
    scrollThreadEventIntoView,
    scrollToBottomRef,
    scrollToElement,
    setFocusItem,
    notifyThreadEventsChanged: notifyEventsChanged,
    setTimeline: forceDataRender,
    threadEventIndexMapRef,
    threadId,
  });
  useRoomEventRouteOpenController({
    effectiveViewMode: viewMode,
    entryReturned: props.entryReturned,
    eventId,
    focusEventInRoom: props.focusEventInRoom,
    openRoomEventRoute,
    roomId: room.roomId,
    roomOverviewOrderActive: false,
    threadId,
  });
  // Checked projects absorbed wakes into its tile; the current turn fold may own that tile.
  const projectedRestoreId = restore?.closedActivity
    ? threadEvents[threadEventIndexMap.get(restore.eventId) ?? -1]?.getId()
    : undefined;
  const restoreActivityId = projectedRestoreId
    ? (turnFolds.view.closedAnchorById.get(projectedRestoreId) ?? projectedRestoreId)
    : undefined;
  const restoreActivityIndex = threadEventIndexMap.get(restoreActivityId ?? '');
  const { placingThreadRestore } = useRoomFocusScrollController({
    ...timelineFocusBase(env, room, scroll, list, feature),
    cancelRowJump,
    focusItem,
    threadTargets: session.targets,
    pendingThreadOpenTick: session.snapshot.targetRevision,
    preserveRestoreFold,
    restoreActivityId,
    restoreActivityTile:
      restoreActivityIndex === undefined ? undefined : restoreActivityIndex + threadLeadingOffset,
    scrollThreadToEnd,
    scrollThreadEventIntoView,
    scrollToElement,
    setAtBottom,
    setFocusItem,
    threadEventIndexMapRef,
    threadId,
    threadTimelineTick: session.snapshot.timelineRevision,
    threadFocusDivider:
      eventId && focusEventId === eventId
        ? {
            unreadId: threadUnreadId,
            commitTileSize: (tile) => {
              // This layout effect schedules the commit instead of core's resize notification.
              deferVirtualizerResizeBatch(
                virtualizer,
                { sync: false },
                () => virtualizer.resizeItem(virtualizer.indexFromElement(tile), tile.offsetHeight),
                () => undefined
              );
              forceLayoutRender();
            },
            canPreserve: () => {
              const token = focusToken.current;
              return (
                token?.item === focusItem &&
                token?.visit === visit &&
                token.gesture === readerScrolledRef.current.generation &&
                canWriteScroll(virtualizerRef.current) &&
                readVirtualizerHoldOffset(virtualizerRef.current) === 0
              );
            },
          }
        : undefined,
    threadUserScrolled,
    timelineAtLiveEnd,
  });
  const readerTookOver = useCallback(
    () => !bottomFollow.isOpeningThread(visit),
    [bottomFollow, visit]
  );
  const renderedRows = threadEvents.length;
  useLayoutEffect(() => {
    if (renderedRows) renderTrace?.('render', null, { eventCount: renderedRows });
  }, [renderTrace, renderedRows]);
  const holdFinishUntilLatest = useViewScopedFlag(visit);
  const commitOpeningAlignment = useCallback(() => {
    // Keep the revealed layout once a reply or a root without known older replies is visible.
    const alignment = openingAlignment.current;
    if (
      alignment?.visit === visit &&
      alignment.startAligned === undefined &&
      canCommitOpeningAlignment
    )
      alignment.startAligned = startAligned;
  }, [canCommitOpeningAlignment, startAligned, visit]);
  const hideOpeningThreadRows = useThreadOpeningReveal({
    viewKey,
    opensAtLatest: openingAtLatest,
    rows: threadEvents,
    hiddenIds: turnFolds.view.hiddenIds,
    loadOlderAt: threadLoadOlderAt,
    indexOffset: threadLeadingOffset,
    scrollRef,
    readerTookOver,
    beforeReveal: () => {
      const scroller = scrollRef.current;
      if (!scroller || !visitOpensAtLatest || forkAt || session.targets.getPending()) return;
      const row = getUnreadThreadOpeningRow(
        threadState.thread,
        viewerId,
        scroller,
        isOpeningRowHidden
      );
      if (!row) return;
      const { top } = readableScrollBounds(scroller);
      if (row.getBoundingClientRect().top >= top - TIMELINE_FOLLOW_BOTTOM_THRESHOLD_PX) return;
      commitOpeningAlignment();
      bottomFollow.disarm();
      holdFinishUntilLatest.current.value = scrollToElement(row, {
        align: 'start',
        behavior: 'instant',
      });
    },
    readerScrolled: threadUserScrolled,
    scrollOffset: virtualizer.scrollOffset,
    contentSize: heldLayout.listHeight + heldLayout.heldEndSpacer,
    viewportSize: virtualizer.scrollRect?.height,
    rangeEnd: heldLayout.virtualItems.at(-1)?.index,
    trace: openingTrace,
  });
  useLayoutEffect(() => {
    if (!hideOpeningThreadRows) commitOpeningAlignment();
  }, [commitOpeningAlignment, hideOpeningThreadRows]);
  const isHiddenForDiscovery = useCallback(
    (event: MatrixEvent) => {
      const id = event.getId() ?? '';
      return (
        isHiddenBeforeTurnFolds(event) || drawnSecretRequestIds.has(id) || hiddenCanvasIds.has(id)
      );
    },
    [isHiddenBeforeTurnFolds, drawnSecretRequestIds, hiddenCanvasIds]
  );
  const replyAboveVirtualizer = useMemo(
    () => createGroupedReplyAboveVirtualizer(virtualizer, pluginGroups, scrollElement),
    [virtualizer, pluginGroups, scrollElement]
  );
  const { runs } = useRoomActiveRuns(room);
  const runningAgents = useMemo(
    () => new Set(runs.filter((run) => run.threadId === threadId).map((run) => run.agentId)),
    [runs, threadId]
  );
  const replyAbove = useThreadReplyAbove({
    viewKey,
    enabled: !hideOpeningThreadRows && !forkAt && !restoring,
    viewerId,
    scrollElement,
    list:
      replyAboveVirtualizer === virtualizer
        ? list
        : { ...list, virtualizer: replyAboveVirtualizer },
    events: threadEvents,
    threadId,
    thread: threadState.thread ?? undefined,
    timelineSet: rowTimelineSet,
    indexOffset: threadLeadingOffset,
    isHidden: isHiddenForDiscovery,
    folds: turnFolds.view,
    runningAgents,
    displayOnlyEvent,
    // After landing on an unread reply, defer partial-visibility finish receipts until Latest
    // without hiding the reply-above affordance.
    canReadFinish: holdFinishUntilLatest.current.value
      ? () => {
          const scroller = scrollRef.current;
          if (scroller && atLiveEndRef.current && isAtLatestEdge(scroller))
            holdFinishUntilLatest.current.value = false;
          return !holdFinishUntilLatest.current.value;
        }
      : undefined,
    onVisibleFinish: (finish) => {
      const { thread } = threadState;
      if (thread) {
        void markThreadFinishAsRead(
          mx,
          thread,
          finish,
          settings.hideActivity,
          threadTailLoaded ? ownThreadEventsRef.current : undefined
        );
      }
    },
  });

  const { handleJumpToLatestTap, handleOpenReply } = useTimelineNavReceipts(
    env,
    room,
    scroll,
    setFocusItem,
    {
      clearHoldOffset,
      clearReaderChoice: () => ledger.recordReaderChoice(null),
      eventId: forkAt ? undefined : eventId,
      atBottom,
      atBottomRef,
      atLiveEndRef,
      handleOpenEvent,
      readsMainTimeline: true,
      setAtBottom,
      threadId,
      threadInitialRenderMode,
      threadEvents: readThreadEvents,
      threadTailLoaded: threadTailLoaded && !restoring && !hideOpeningThreadRows,
      timelineAtLiveEnd: timelineAtLiveEnd && !restoring,
    }
  );

  const { refreshLatest, readEditResetEpoch, observeLiveTail } = session.commands;
  const refreshLatestThreadSlice = useCallback(
    (id: string) => refreshLatest(id, runtime),
    [refreshLatest, runtime]
  );
  useThreadAwareTimelineRefresh({ room, threadId, refreshLatestThreadSlice });
  const getLoadedThreadEvents = useCallback(() => ownThreadEventsRef.current, [ownThreadEventsRef]);
  useThreadGapRecovery({
    engine,
    room,
    threadId,
    append: renderPort.append,
    getLoadedEvents: getLoadedThreadEvents,
    debugTraceId: threadDebugTraceId,
  });
  useThreadSummaryPublishController({
    onStoreThreadSummary,
    room,
    sessionId,
    thread: threadState.thread,
    threadEvents: ownThreadEvents,
    threadId,
  });
  // Live rows. Local-echo transitions can mutate an already mounted event.
  useRoomLiveRenderController({
    ...env.filters,
    atBottomRef,
    atLiveEndRef,
    hideActivity: settings.hideActivity,
    readsMainTimeline: true,
    markLiveExpansionCandidate: feature.markLiveExpansionCandidate,
    mx,
    onStoreThreadSummary,
    room,
    scrollRef,
    scrollToBottomRef,
    setSupplementalThreadEvents: renderPort.append,
    observeLiveTail,
    notifyThreadEventsChanged: notifyEventsChanged,
    setTimeline: forceDataRender,
    repaintsLoadedPeer: matchesRootPeer,
    threadEventIndexMapRef: ownThreadEventIndexMapRef,
    newestRenderedThreadTs: ownReplies.at(-1)?.getTs(),
    bottomFollow,
    threadId,
  });

  const loadingOlderHistory = threadPagination.isPending() || initialBackwardLoading;
  const makeFindEntries = useCallback(() => {
    void rowDataRevision;
    void membershipRevision;
    if (!findSearching) return [];
    return timelineFindEntries({
      events: threadEvents,
      isSkipped: isHiddenForDiscovery,
      continuesAfterMetadata,
      membershipFolds: silentRuns,
      isQuietMarker: isTurnQuietMarker,
      breaksAuthorGroup: isScheduledPromptRow,
      roomFor: (event) =>
        rowEventRoom(
          mx,
          room,
          event,
          forkPrefixThreadId(event, event.getId() ?? '', forkPrefixEventIds)
        ),
      timelineSetFor: timelineSetForRow,
      voiceEchoes: voiceTranscripts.byVoiceId,
      canvasTitlesFor,
      alwaysShowSender: settings.messageLayout === MessageLayout.Compact,
      groupStartIndex,
    });
  }, [
    canvasTitlesFor,
    continuesAfterMetadata,
    findSearching,
    timelineSetForRow,
    forkPrefixEventIds,
    groupStartIndex,
    isScheduledPromptRow,
    isTurnQuietMarker,
    isHiddenForDiscovery,
    membershipRevision,
    mx,
    room,
    rowDataRevision,
    silentRuns,
    threadEvents,
    settings.messageLayout,
    voiceTranscripts.byVoiceId,
  ]);
  const find = useTimelineFind({
    scopeKey: findScopeKey,
    findEnabled: props.findEnabled,
    paneRef: props.findPaneRef,
    priority: props.findPanePriority ?? 1,
    scrollRef,
    makeEntries: makeFindEntries,
    events: threadEvents,
    timelineSetFor: timelineSetForRow,
    mx,
    encrypted: !!(
      room.hasEncryptionStateEvent?.() ||
      (forkPrefix.parent?.roomId &&
        mx.getRoom(forkPrefix.parent.roomId)?.hasEncryptionStateEvent?.())
    ),
    onDecrypted: forceDataRender,
    onSearchActivity: setFindSearching,
    onRevealEvent: (id) => {
      setFindResultId(id);
      turnFolds.openForEvent(id);
    },
    scrollToEvent: (id) => {
      const target = session.targets.getPending();
      if (target?.restoreOffset !== undefined) session.targets.complete(target.requestId, false);
      cancelThreadBottomSettle();
      return scrollThreadEventIntoView(id);
    },
    older: {
      auto: !forkAt,
      hasMore: !forkAt && showThreadLoadOlder,
      pending: loadingOlderHistory,
      count: ownThreadEvents.length,
      cursor: threadState.threadBackwardPaginationToken,
      load: threadPagination.paginateBackForFind,
    },
  });
  const unreadJump = useThreadJumpToUnread({
    visit: `${visit}|${viewMode}`,
    threadId,
    bare: visitOpensAtLatest && !forkAt,
    active: !hideOpeningThreadRows && threadTailLoaded && !find.open,
    unread: unreadAtOpen,
    unreadMarkerRef,
    scrollElement,
    range: virtualizer.range,
    indexOf: (id) => (threadEventIndexMap.get(id) ?? -Infinity) + threadLeadingOffset,
    loadOlder: showThreadLoadOlder ? threadPagination.paginateBackForFind : undefined,
    queue: session.targets.queue,
  });
  useThreadAutoPaginateBack({
    scrollElement,
    virtualizerRef,
    threadId,
    paginatingBack: loadingOlderHistory,
    showLoadOlder: showThreadLoadOlder && !hideOpeningThreadRows && !find.open,
    hasUserScrollIntent: threadUserScrolled,
    readerTookOver,
    allowShortWheel: visitOpensAtLatest && !forkAt && session.snapshot.open.settled,
    leadingOffset: threadLeadingOffset,
    paginateBack: threadPagination.paginateBack,
  });
  const anchorByTail = pluginGroups?.anchorByTail;
  const openMinimapEvent = useMemo<OpenRoomEventHandler>(() => {
    if (!anchorByTail?.size) return handleOpenEvent;
    // Clicks still focus and reveal the original event. Scrubbing only scrolls to existing rows.
    return (id, highlight, onScroll, options) => {
      const anchor = options?.updateFocus === false ? anchorByTail.get(id) : undefined;
      const target = anchor && !getEventElementById(scrollRef.current, id) ? anchor : id;
      return handleOpenEvent(target, highlight, onScroll, options);
    };
  }, [handleOpenEvent, anchorByTail, scrollRef]);
  const isMinimapRowHidden = useCallback(
    (event: MatrixEvent) => {
      const id = event.getId() ?? '';
      // Plugin group members still have a jump target at their group anchor.
      return isHiddenBeforeTurnFolds(event) || (threadHiddenIds.has(id) && !anchorByTail?.has(id));
    },
    [anchorByTail, isHiddenBeforeTurnFolds, threadHiddenIds]
  );
  const minimap = useRoomTimelineMinimap({
    threadEvents,
    attachmentSends,
    getRowContent,
    isHidden: isMinimapRowHidden,
    scrollRef,
    contentRef,
    handleOpenEvent: openMinimapEvent,
  });
  const { paginateBack: paginateThreadBack } = threadPagination;
  const handleLoadOlderThread = useCallback(() => void paginateThreadBack(), [paginateThreadBack]);

  const followRepairedEdits = useTimelineLiveEnd({
    ...timelineLiveEndBase(mx, scroll, list),
    roomId: room.roomId,
    surface: 'thread',
    threadOpening: {
      visit,
      trace: openingTrace,
      hasRows: threadEvents.length > 0,
      scrollThreadToEnd,
      setAtBottom,
    },
    recordReaderChoice: ledger.recordReaderChoice,
    hasThreadReaderChoice: ledger.hasThreadReaderChoice,
    itemCount,
    latestAtTop: false,
    committedView: `${viewKey}|${viewMode}`,
    focusItem,
    matchesReply: (id) =>
      id !== displayOnlyEvent?.getId() &&
      (ownThreadEventIndexMapRef.current.has(id) ||
        room.findEventById(id)?.threadRootId === threadId),
    atLiveEndRef,
  });

  const onEditsApplied = useCallback(() => {
    followRepairedEdits();
    forceDataRender();
  }, [followRepairedEdits]);
  useThreadEditBackfillController({
    eventId,
    onEditsApplied,
    mx,
    beginThreadCacheWrite,
    room,
    notifyThreadEventsChanged: notifyEventsChanged,
    editResetEpoch: session.snapshot.open.editResetEpoch,
    readEditResetEpoch,
    threadEvents: ownThreadEvents,
    threadId,
    threadIdRef,
    threadTailLoaded,
  });

  const { parent: forkParent } = forkPrefix;
  const isCrossRoomFork = Boolean(forkParent?.roomId && forkParent.roomId !== room.roomId);
  const forkParentRoomId = forkParent?.roomId ?? room.roomId;
  const forkDivider =
    forkParent && ownStartIndex !== undefined && (ownStartIndex > 0 || isCrossRoomFork)
      ? {
          index: ownStartIndex,
          node: (
            <ThreadForkDivider
              room={room}
              parent={forkParent}
              root={forkPrefix.events.find(
                (e) =>
                  e.getId() === forkParent.threadId &&
                  (e.getRoomId() ?? room.roomId) === forkParentRoomId
              )}
              summaryInfo={isCrossRoomFork ? undefined : summaryMap.get(forkParent.threadId)}
            />
          ),
        }
      : undefined;
  const forkingDivider =
    canComposeDraft && shownForkPoint && forkPointIndex !== undefined
      ? {
          index: forkPointIndex,
          node: (
            <ThreadForkDivider
              room={room}
              parent={{ threadId, eventId: shownForkPoint }}
              summaryInfo={summaryMap.get(threadId)}
              variant="forking"
              targetRoomName={crossRoomForkTarget?.name || crossRoomForkTarget?.roomId}
            />
          ),
        }
      : undefined;

  const messageData = useMemo(
    () => ({
      approvalTimeline,
      replyCards,
      modelChanges,
      threadSummaryTimeline,
      secretRequestTimeline: { hiddenEventIds: drawnSecretRequestIds },
      handleOpenReply,
      forkPrefixEventIds,
    }),
    [
      approvalTimeline,
      replyCards,
      modelChanges,
      threadSummaryTimeline,
      drawnSecretRequestIds,
      handleOpenReply,
      forkPrefixEventIds,
    ]
  );

  const viewport = (
    <TimelineViewport
      find={find}
      env={env}
      room={room}
      containerStyle={threadViewStyle}
      justifyContent={startAligned ? 'Start' : 'End'}
      stickyTop={
        props.threadHeader && (
          <ThreadTimelineHeader
            gapAbove={props.threadHeaderGapAbove ?? false}
            onResize={ledger.holdThreadBannerResize}
            scrollRef={scrollRef}
          >
            {props.threadHeader}
          </ThreadTimelineHeader>
        )
      }
      contentTop={
        <ThreadLoadingLines
          loadError={session.snapshot.open.loadError}
          loading={threadEvents.length === 0 && threadInitialRenderMode === 'loading'}
        />
      }
      scroll={scroll}
      list={list}
      hideRows={hideOpeningThreadRows || (!forkAt && placingThreadRestore)}
      threadConversationCost={threadConversationCost}
      imageSlideSource={imageSlideSource}
      feature={feature}
      runErrorReceiptEvents={readThreadEvents}
      secretRequestPlan={secretRequestPlan}
      canvasPlacement={canvasPlacement}
      minimap={minimap}
      atBottom={atBottom}
      topActions={
        (unreadJump.shown || replyAbove.shown) && (
          <TopActions>
            {unreadJump.shown && <UnreadActions onJumpToUnread={() => void unreadJump.jump()} />}
            {replyAbove.shown && (
              <ReplyAboveAction
                kind={replyAbove.shown.kind}
                agent={
                  getMemberDisplayName(room, replyAbove.shown.senderId) ?? replyAbove.shown.senderId
                }
                focusFallback={scrollElement}
                onView={() => {
                  const replyId = replyAbove.shown?.replyId;
                  if (!replyId) return;
                  replyAbove.clear();
                  void handleOpenEvent(replyId, true, (scrolled) => {
                    if (scrolled) focusReplyAboveTarget(scrollElement, replyId);
                  });
                }}
                onDismiss={replyAbove.clear}
              />
            )}
          </TopActions>
        )
      }
      onJumpToLatest={() => {
        unreadJump.dismiss();
        const target = session.targets.getPending();
        if (target?.restoreOffset !== undefined || target?.align === 'start')
          session.targets.discard(target.requestId);
        readingPlace.current?.finish();
        handleJumpToLatestTap();
      }}
      tiles={{
        hiddenCanvasIds,
        threadId,
        threadEvents,
        threadLoadOlderAt,
        threadUnreadId,
        unreadMarkerRef,
        continuesAfterMetadata,
        threadLoadOlderNode: showThreadLoadOlder ? (
          <ThreadLoadOlderLine
            paginatingBack={loadingOlderHistory}
            onLoadOlder={handleLoadOlderThread}
          />
        ) : undefined,
        timelineSet: rowTimelineSet,
        getRowTimelineSet: timelineSetForRow,
        focusItem,
        messageData,
        rowDataRevision,
        isHiddenByPlugin,
        replyPolicy,
        forkDivider,
        forkingDivider,
        forkDraftPrefixClassName: forkAt ? ForkDraftPrefixRow : undefined,
        turnFolds,
        silentRuns,
      }}
    />
  );
  return (
    <HeldInlineCanvasFramingContext value={reportHeldFraming}>
      {viewport}
    </HeldInlineCanvasFramingContext>
  );
}
