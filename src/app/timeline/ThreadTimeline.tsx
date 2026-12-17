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
import { getFinishingEdit } from '../event-store/threads/streamFinish';
import { exactThreadReceiptState, isAfterThreadReceipt } from '../matrix/receiptReadTs';
import { isMainTimelineMessageUnread } from '../matrix/mainTimelineRead';
import { useServerSyncApplied } from '../matrix/hooks/useServerSyncApplied';
import { markThreadFinishAsRead, onThreadMarkedRead } from '../notifications/readReceipts';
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
import { createThreadOpeningVisit, needsThreadHistory } from './threadOpeningVisit';
import { useRoomTimelineMinimap } from './useRoomTimelineMinimap';
import { useThreadAwareTimelineRefresh } from './useThreadAwareTimelineRefresh';
import { useTimelineDebugTraceIds } from './timelineDebugController';
import { isDeepTraceRecording } from '../diagnostics/deepTrace';
import { createThreadViewportTrace, type ThreadViewportTrace } from './threadViewportTrace';
import { useThreadTimelineState } from './useThreadTimelineState';
import { usePinnedEventIds } from '../event-store/threads/useThreadPinning';
import { useCachedThreadRoot } from '../event-store/sdk/cachedThreadRoots';
import { useThreadForkPrefix } from '../threads/fork/useThreadForkPrefix';
import { useRoomThreadForks } from '../threads/fork/useThreadForks';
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
import { useThreadGapRecovery } from '../threads/open/useThreadGapRecovery';
import { useThreadEditBackfillController } from '../threads/open/threadEditBackfillController';
import { useThreadSummaryPublishController } from '../threads/summary/threadSummaryPublishController';
import { useThreadSummaryTimeline } from '../threads/summary/useThreadSummaryTimeline';
import type { ReadConversationCost } from '../event-store/threads/useThreadConversationCost';
import { useThreadApprovalTimeline } from '../approvals/useThreadApprovalTimeline';
import { useInlineSecretRequestPlan } from '../messages/useInlineSecretRequestPlan';
import { useVoiceTranscriptPlan } from '../messages/voiceTranscripts';
import { usePasteAttachmentPlan } from '../messages/pasteAttachments';
import {
  attachmentSendRows,
  EMPTY_ATTACHMENT_SEND_ROWS,
  expandAttachmentSendRows,
  hiddenBeforeAttachmentSendFolding,
  loadedRoomAttachmentSiblings,
} from './attachmentSendRows';
import { useWorkflowRunShelfPlan } from '../messages/workflow-run/workflowRunShelves';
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
} from '../event-store/timeline/timelineScrollUtils';
import { isLocalEchoEventId } from '../event-store/threads/threadRouteUtils';
import {
  eventBelongsToThread,
  getKnownThreadReplyCount,
  getThreadReplyEventsForRoot,
  getThreadRootCandidate,
} from '../event-store/threads/threadUtils';
import { getThreadTimelineEvents } from '../event-store/timeline/linkedTimelines';
import { relatedAttachmentIdentity } from '../event-store/timeline/completeAttachmentSends';
import { useRoomBackgroundJobs } from '../matrix/hooks/useRoomBackgroundJobs';
import { roomTrustContextFor } from '../matrix/protocol/agentTrustStore';
import { isSilentScheduledWakeCandidate } from '../matrix/protocol/silentScheduleRun';
import { indexThreadBackgroundJobs } from '../matrix/protocol/threadBackgroundJobs';
import { subscribeLongTextHydration } from '../matrix/protocol/longText';
import { readThreadOpeningEvidence, resolveThreadOpening } from './threadOpeningUnread';
import {
  hasMeasuredThreadOpeningWindow,
  hasThreadOpeningPreviewInView,
} from './timelineOpeningGeometry';
import { useThreadOpeningReveal } from './useThreadOpeningReveal';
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
import { useRelatedAttachmentKeys } from '../plugins/relatedAttachments';
import { isPluginHiddenRow } from './pluginHiddenRows';
import {
  collectThreadSilentWakeBreaks,
  createGroupedReplyAboveVirtualizer,
  createGroupedTurnContentLookup,
  isSilentScheduledWake,
  usePluginGroupPlan,
} from './pluginMessageGroups';
import { isTurnAnswer, useThreadTurnFolds } from './useThreadTurnFolds';
import { isTimelineRowHidden, pasteFileOwnsRow, threadTimelineRowSizing } from './roomTimelineRows';
import { resolveTimelineLayoutMetrics } from './timelineRowEstimate';
import { useTimelineRowMeasurementResets } from './timelineRowMeasurements';
import { showThreadLoadOlderMessages } from './roomTimelineWindowController';
import {
  focusReplyAboveTarget,
  ReplyAboveAction,
  ThreadLoadOlderLine,
  ThreadLoadingLines,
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
  const [handoff, clearReadingPlace] = useInitialThreadReadingPlace(
    viewKey,
    eventId,
    threadReadingMemory
  );
  const restore = handoff && !('latest' in handoff) ? handoff : undefined;
  const readerScrolledRef = useViewScopedFlag(viewKey);
  const threadUserScrolled = readerScrolledRef.current.value;
  const restoring = !!restore && !threadUserScrolled;
  const readingPlace = useRef<InitialThreadPlace>(undefined);
  const finishReadingPlace = useCallback(() => {
    readingPlace.current = undefined;
    clearReadingPlace();
  }, [clearReadingPlace]);
  readingPlace.current = useMemo(
    () =>
      restore && {
        ...restore,
        finish: finishReadingPlace,
        resumeLatestHistory: needsThreadHistory(restore.readProtection),
      },
    [finishReadingPlace, restore]
  );
  const initialDestination = eventId
    ? 'target'
    : handoff
      ? restore
        ? 'restore'
        : 'latest'
      : isLocalEchoEventId(threadId)
        ? 'none'
        : forkAt
          ? 'latest'
          : 'pending';
  const crossRoomForkTarget =
    props.forkTargetRoom?.roomId !== room.roomId ? props.forkTargetRoom : undefined;
  const env = useTimelineEnvironment();
  const { mx, alive, engine, sessionId, phone, navigateRoomThread, ignoredUsersSet, settings } =
    env;
  const findScopeKey = `${viewKey}|${forkAt ?? ''}`;
  const threadIdRef = useLatestRef<string | undefined>(threadId);
  const [layoutRevision, forceLayoutRender] = useReducer((v: number) => v + 1, 0);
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
  const { threadDebugTraceId } = useTimelineDebugTraceIds({ eventId, room, threadId });

  const route = useMemo<ThreadRoute>(
    () => ({ roomId: room.roomId, threadId, eventId }),
    [room.roomId, threadId, eventId]
  );
  const session = useThreadSession(route);
  const { notifyEventsChanged } = session.commands;

  const [findSearching, setFindSearching] = useState(false);
  // Keep the last Find result standalone when grouping resumes.
  const [findResultId, setFindResultId] = useViewScopedState<string | undefined>(
    findScopeKey,
    () => undefined
  );
  const [atBottom, setAtBottom] = useState(true);
  const atBottomRef = useLatestRef(atBottom);
  const [focusItem, setFocusItem] = useState<RoomTimelineFocusItem>();
  const focusEventId = focusItem?.eventId;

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
  });
  const threadStateRef = useLatestRef(threadState);
  const {
    threadEvents,
    thread,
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
  const showThreadLoadOlder = showThreadLoadOlderMessages({
    token: threadState.threadBackwardPaginationToken,
    history: session.snapshot.history,
    thread: threadState.thread,
    liveRoot: liveThreadRoot,
    cachedRoot: cachedThreadRoot,
    loadedReplyCount: threadState.loadedReplyCount,
    targetedOpen: !!eventId,
  });
  const threadLoadOlderAt = showThreadLoadOlder
    ? (threadEventIndexMap.get(threadId) ?? -1)
    : undefined;
  const threadLeadingOffset = threadLoadOlderAt === -1 ? 1 : 0;
  const initialBackwardLoading = session.snapshot.history.initialBackwardLoading;
  const threadLeadingOffsetRef = useLatestRef(threadLeadingOffset);

  const threadVisitKey = (target?: string) => JSON.stringify([viewKey, target, forkAt]);
  const visit = threadVisitKey(eventId);
  // Completing a restored place does not open the same visit at the bottom. Fork previews
  // can place their last row, but do not seed the parent viewport at the end.
  const carryLatest = useRef<string>(undefined);
  const [opening] = useViewScopedState(visit, () =>
    createThreadOpeningVisit(
      bottomFollow,
      visit,
      carryLatest.current === visit ? 'latest' : initialDestination,
      handoff?.readProtection
    )
  );
  const hasOpeningPreview = useLatestRef((scroller: HTMLElement) => {
    const viewerId = mx.getUserId();
    return hasThreadOpeningPreviewInView(scroller, threadEventIndexMap, (index) => {
      const event = threadEvents[index];
      if (!viewerId || !event) return false;
      if (event.getId() === threadId) return !isMainTimelineMessageUnread(room, event, viewerId);
      if (event.threadRootId !== threadId || event.getSender() === viewerId) return true;
      const finish = getFinishingEdit(event, thread ?? undefined);
      const state = exactThreadReceiptState(room, viewerId, threadId, {
        thread,
        knownEvents: [event, finish],
        includeUnresolvedUnthreaded: false,
        realOnly: true,
      });
      return !isAfterThreadReceipt(state, event, finish);
    });
  });
  useLayoutEffect(() => {
    opening.commit(() => !scrollRef.current || !hasOpeningPreview.current(scrollRef.current));
    carryLatest.current = undefined;
  }, [hasOpeningPreview, opening, scrollRef]);
  const openingDestination = opening.destination();
  const placement = opening.placement();
  const unreadOpening = typeof openingDestination === 'object' ? openingDestination : undefined;
  const unreadMarkerRef = useRef<HTMLDivElement>(null);
  const unreadIndex = unreadOpening && threadEventIndexMap.get(unreadOpening.eventId);
  const readProtection = opening.protection();
  const incompleteOpening = opening.incomplete();
  const needsOpeningEvidence = needsThreadHistory(readProtection);
  const edgeReadAllowed = opening.canRead();
  const opensAtLatest = placement === 'latest' && !forkAt;
  const [openingTrace] = useViewScopedState<ThreadViewportTrace | undefined>(visit, () => {
    if (forkAt || !threadDebugTraceId || !isDeepTraceRecording()) return undefined;
    if (openingDestination !== 'latest' && openingDestination !== 'pending') return undefined;
    const trace = createThreadViewportTrace(threadDebugTraceId);
    // Sample the visit at trace time: layout may have chosen Latest in this commit.
    return (...sample) => {
      const destination = opening.destination();
      if (destination === 'latest' || destination === 'pending') trace(...sample);
    };
  });
  const renderPort = useMemo<ThreadRenderPort>(
    () => ({
      reset: (id) => {
        const wakes = supplementalSilentWakesRef.current;
        if (wakes?.room === room && wakes.byId.size) {
          wakes.byId.clear();
          if (groupRenderersEnabledRef.current) refreshSilentWakes();
        }
        threadStateRef.current.resetThreadRenderState(id);
      },
      append: (id, events) => {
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
              wakes.byId.set(eventId, event);
              changed = true;
            }
          }
          if (changed && groupRenderersEnabledRef.current) refreshSilentWakes();
        }
        threadStateRef.current.setSupplementalThreadEvents(id, events);
      },
      getEvents: (id) => threadStateRef.current.getThreadRenderEvents(id),
    }),
    [groupRenderersEnabledRef, room, threadStateRef]
  );
  const beginThreadCacheWrite = useCallback(
    () => engine.persist.forRoom(room).persistThreadEventCache,
    [engine, room]
  );
  const threadDebugTraceIdRef = useLatestRef(threadDebugTraceId);
  const onThreadLoadErrorRef = useLatestRef(props.onThreadLoadError);
  const { onThreadHistoryUnavailable } = props;
  const runtime = useMemo<ThreadOpenRuntime>(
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
          debugTraceId: threadDebugTraceIdRef.current,
        }),
      render: renderPort,
      debugTraceId: threadDebugTraceId,
      isForkDraft: !!forkAt,
      onThreadLoadError: (id) => onThreadLoadErrorRef.current?.(id),
      onThreadHistoryUnavailable,
      readInitialPlace: () => (readerScrolledRef.current.value ? undefined : readingPlace.current),
    }),
    [
      beginThreadCacheWrite,
      engine.scheduler,
      forkAt,
      mx,
      onThreadHistoryUnavailable,
      onThreadLoadErrorRef,
      readerScrolledRef,
      renderPort,
      room,
      sessionId,
      threadDebugTraceId,
      threadDebugTraceIdRef,
    ]
  );
  useThreadOpenLifecycleController({ route, commands: session.commands, runtime });

  const onStartEdit = useCallback(() => {
    if (bottomFollow.isOpeningThread(visit)) bottomFollow.disarm();
  }, [bottomFollow, visit]);
  const feature = useTimelineMessageFeature({
    room,
    forkTargetRoom: crossRoomForkTarget,
    editor: props.editor,
    threadId,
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
  const pluginRevealedRef = useRef<ReadonlySet<string>>(EMPTY_IDS);
  const newlyRevealed = [eventId ?? restore?.eventId, focusEventId].filter(
    (id): id is string => !!id && !pluginRevealedRef.current.has(id)
  );
  if (newlyRevealed.length)
    pluginRevealedRef.current = new Set([...pluginRevealedRef.current, ...newlyRevealed]);
  const revealed = pluginRevealedRef.current;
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
  const { trustedAccountIds, trustedAccountIdsForRoom, viewerId, membershipRevision } =
    useTrustedRoomAccounts(room, ignoredUsersSet);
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
  const secretRequestTimeline = useMemo(
    () => ({ hiddenEventIds: drawnSecretRequestIds }),
    [drawnSecretRequestIds]
  );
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
  const { forksByPoint } = feature;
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
  const isHiddenWithoutPastes = useCallback(
    (event: MatrixEvent) =>
      isTimelineRowHidden(event, {
        messageData: { approvalTimeline, voiceTranscripts, replyCards, modelChanges },
        ignoredUsersSet,
        showHiddenEvents: settings.showHiddenEvents,
        isHiddenByPlugin,
      }),
    [
      approvalTimeline,
      voiceTranscripts,
      replyCards,
      modelChanges,
      ignoredUsersSet,
      settings.showHiddenEvents,
      isHiddenByPlugin,
    ]
  );
  const roomPins = usePinnedEventIds(room);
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
  // Keep the chosen unread row as a grouping boundary even when a workflow finishes.
  const openingRowPins = useMemo(
    () => (unreadOpening ? new Set([...pinnedRowIds, unreadOpening.eventId]) : pinnedRowIds),
    [pinnedRowIds, unreadOpening]
  );
  const shelfRows = useMemo(() => {
    void rowDataRevision; // An edit can change the effective status without replacing the row.
    return {
      roomId: room.roomId,
      events: threadEvents,
      viewerId,
      timelineSetFor: timelineSetForRow,
      pinnedIds: openingRowPins,
      findResultId,
      forkPrefixEventIds,
      forkStartId,
      forksByPoint,
      shownForkPoint,
      isHidden: (event: MatrixEvent) =>
        threadSummaryTimeline.hiddenEventIds.has(event.getId() ?? '') ||
        secretRequestTimeline.hiddenEventIds.has(event.getId() ?? '') ||
        isHiddenBeforeFolding(event),
    };
  }, [
    rowDataRevision,
    room.roomId,
    threadEvents,
    viewerId,
    timelineSetForRow,
    openingRowPins,
    findResultId,
    forkPrefixEventIds,
    forkStartId,
    forksByPoint,
    shownForkPoint,
    threadSummaryTimeline.hiddenEventIds,
    secretRequestTimeline.hiddenEventIds,
    isHiddenBeforeFolding,
  ]);
  const timelineAtLiveEnd = isTimelineAtLiveEnd({
    threadId,
    liveTimelineLinked: true,
    rangeAtEnd: true,
    canPaginateThreadFront: threadState.canPaginateThreadFront,
    threadTailLoaded,
  });
  const { open, history } = session.snapshot;
  const serverSyncApplied = useServerSyncApplied(mx);
  const connectedTail = threadTailLoaded && !threadState.canPaginateThreadFront;
  const decideOpening = useLatestRef((deadline = false) => {
    const proof = opening.protection();
    if (!needsThreadHistory(proof) || !viewerId || !threadEvents.length) return false;
    if (!deadline && !serverSyncApplied) return false;
    // A missing forward cursor before bootstrap does not prove the tail is loaded.
    const preview = typeof proof === 'object' ? proof.preview : undefined;
    if (!threadTailLoaded && (proof === 'gap' || preview)) return false;
    const evidence = readThreadOpeningEvidence({
      room,
      thread,
      threadId,
      viewerId,
      events: ownThreadEvents,
      backwardBoundaryConfirmed: history.backwardBoundaryConfirmed,
      tailComplete: threadTailLoaded,
      connectedTail: thread && connectedTail ? getThreadTimelineEvents(thread) : [],
      previewTailTs: preview?.tailTs,
      checkPreviewWindow: !!preview || !serverSyncApplied,
      pendingEdit,
    });
    if (proof === 'gap') {
      // A prepend can leave the reader at an inherited edge. Retire only the warning.
      if (!evidence.incomplete && opening.confirmCoverage()) forceLayoutRender();
      return false;
    }
    if (evidence.pendingRepair && !deadline) return false;
    const choice = resolveThreadOpening({
      evidence,
      requireReceiptInTail: !deadline && !open.settled,
      visibleRow: (id, event) => {
        const anchor = attachmentSends.anchorByTail.get(id);
        if (anchor && threadEventIndexMap.has(anchor)) return anchor;
        if (silentRuns?.breaks.has(id) || shelfRows.isHidden(event)) return undefined;
        // A new reply may precede its row projection. It still invalidates a saved landing.
        return preview || threadEventIndexMap.has(id) ? id : undefined;
      },
    });
    if (!choice) return false;
    const provisional =
      !serverSyncApplied ||
      evidence.pendingRepair ||
      (deadline && choice === 'gap' && evidence.tailAlreadyRead);
    if (!opening.resolve(choice, provisional ? ownThreadEvents.at(-1)?.getTs() : undefined))
      return false;
    forceLayoutRender();
    return true;
  });
  useLayoutEffect(() => {
    if (typeof readProtection === 'object') decideOpening.current();
  });
  const workflowRunShelves = useWorkflowRunShelfPlan(shelfRows, !findSearching);
  const isHiddenBeforeTurnFolds = useCallback(
    (event: MatrixEvent) =>
      !!silentRuns?.breaks.has(event.getId() ?? '') ||
      threadSummaryTimeline.hiddenEventIds.has(event.getId() ?? '') ||
      workflowRunShelves.hiddenEventIds.has(event.getId() ?? '') ||
      isHiddenBeforeFolding(event),
    [isHiddenBeforeFolding, silentRuns, threadSummaryTimeline, workflowRunShelves.hiddenEventIds]
  );
  const isReplyAboveRowHidden = useCallback(
    (event: MatrixEvent) =>
      isHiddenBeforeTurnFolds(event) ||
      secretRequestTimeline.hiddenEventIds.has(event.getId() ?? ''),
    [isHiddenBeforeTurnFolds, secretRequestTimeline.hiddenEventIds]
  );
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
    const breaks = collectThreadSilentWakeBreaks(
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
    return unreadOpening ? new Set([...(breaks ?? []), unreadOpening.eventId]) : breaks;
  }, [
    unreadOpening,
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
  const pluginGroups = usePluginGroupPlan(
    useMemo(
      () => ({
        ...shelfRows,
        pinnedIds: pinnedRowIds,
        threadId,
        approvalTimeline,
        voiceTranscripts,
        pasteAttachments,
        attachmentSends,
        replyCards,
        secretRequestPlan,
        workflowRunShelves,
        editingEventId: feature.editingEventId,
        isQuietMarker: isTurnQuietMarker,
        isFoldBreak: (id: string) => {
          // Even an inlined secret request can own a closed TurnBreak.
          return silentRuns?.breaks.has(id) || secretRequestTimeline.hiddenEventIds.has(id);
        },
        hasThreadReplies: (id: string) => (room.getThread(id)?.length ?? 0) > 0,
      }),
      [
        secretRequestTimeline.hiddenEventIds,
        shelfRows,
        pinnedRowIds,
        threadId,
        approvalTimeline,
        voiceTranscripts,
        pasteAttachments,
        attachmentSends,
        replyCards,
        secretRequestPlan,
        workflowRunShelves,
        feature.editingEventId,
        isTurnQuietMarker,
        silentRuns,
        room,
      ]
    ),
    !findSearching,
    collectBreakBeforeEventIds
  );
  const getTurnRowContent = useMemo(
    () => createGroupedTurnContentLookup(getRowContent, pluginGroups),
    [getRowContent, pluginGroups]
  );
  const groupedTailIds = pluginGroups?.hiddenEventIds;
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
  const turnFolds = useThreadTurnFolds({
    room,
    threadId,
    events: threadEvents,
    viewerId,
    getContent: getTurnRowContent,
    timelineSet: rowTimelineSet,
    isSkipped: isTurnRowSkipped,
    isQuietMarker: isTurnQuietMarker,
    pinnedIds: openingRowPins,
    backgroundState,
  });
  const closedBreakKeys = useMemo(
    () => new Set([...turnFolds.view.breaks].flatMap(([key, { open }]) => (open ? [] : [key]))),
    [turnFolds.view.breaks]
  );
  const atLiveEndRef = useLatestRef(timelineAtLiveEnd);
  const placingUnread = placement === 'divider';
  const watchBodies = placingUnread || (atBottom && edgeReadAllowed);
  useEffect(
    () => (watchBodies ? subscribeLongTextHydration(mx, forceLayoutRender) : undefined),
    [watchBodies, mx]
  );
  const itemCount = threadEvents.length + threadLeadingOffset;
  const threadHiddenIds = useMemo(() => {
    const extra = [
      voiceTranscripts.hiddenEventIds,
      attachmentSends.hiddenEventIds,
      attachmentSends.byAnchor.size
        ? new Set(
            [...pasteAttachments.hiddenEventIds].filter((id) => !attachmentSends.byAnchor.has(id))
          )
        : pasteAttachments.hiddenEventIds,
      replyCards.hiddenEventIds,
      modelChanges.hiddenEventIds,
      pluginHiddenThreadIds,
      workflowRunShelves.hiddenEventIds,
      groupedTailIds ?? EMPTY_IDS,
      turnFolds.view.hiddenIds,
    ];
    if (secretRequestTimeline.hiddenEventIds.size === 0 && extra.every((s) => s.size === 0)) {
      return approvalTimeline.hiddenEventIds;
    }
    const ids = new Set(approvalTimeline.hiddenEventIds);
    secretRequestTimeline.hiddenEventIds.forEach((id) => {
      if (!turnFolds.view.breaks.has(id)) ids.add(id);
    });
    extra.forEach((set) => set.forEach((id) => ids.add(id)));
    return ids;
  }, [
    approvalTimeline.hiddenEventIds,
    secretRequestTimeline.hiddenEventIds,
    voiceTranscripts.hiddenEventIds,
    pasteAttachments.hiddenEventIds,
    attachmentSends,
    replyCards.hiddenEventIds,
    modelChanges.hiddenEventIds,
    pluginHiddenThreadIds,
    workflowRunShelves.hiddenEventIds,
    groupedTailIds,
    turnFolds.view,
  ]);
  useLayoutEffect(() => {
    if (secretRequestPlan.byReply.size === 0 || drawnSecretRequestIds.size === 0) return;
    const staleCardIds: string[] = [];
    for (const [replyId, calls] of secretRequestPlan.byReply) {
      if (threadHiddenIds.has(replyId) || turnFolds.view.breaks.get(replyId)?.open === false) {
        calls.forEach(({ eventId: id }) => staleCardIds.push(id));
      }
    }
    secretRequestPlan.drawn.reconcile(staleCardIds);
  }, [secretRequestPlan, drawnSecretRequestIds, threadHiddenIds, turnFolds.view.breaks]);

  const [showToolCalls] = useToolCallsShown(room.roomId, threadId);
  const readingLayout = usePhoneReadingLayout(settings.messageLayout);
  const { coarsePointer, wrapChars } = resolveTimelineLayoutMetrics(
    scrollElement?.clientWidth,
    phone,
    { readingLayout }
  );
  const { estimateSize, getItemKey } = useMemo(() => {
    void rowDataRevision; // SDK events and relations can change in place.
    return threadTimelineRowSizing({
      attachmentSendsByAnchor: attachmentSends.byAnchor,
      pasteAttachments,
      compactLayout: env.compactLayout,
      threadEvents,
      threadLoadOlderAt,
      turnFolds: turnFolds.view,
      silentRuns,
      hiddenIds: threadHiddenIds,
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
    env.compactLayout,
    env.foldedBodyPx,
    feature.manualExpansionState,
    feature.matchMessageLink,
    feature.showUrlPreview,
    mx,
    attachmentSends.byAnchor,
    pasteAttachments,
    readingLayout,
    threadLoadOlderAt,
    rowDataRevision,
    timelineSetForRow,
    showToolCalls,
    silentRuns,
    threadEvents,
    threadHiddenIds,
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
    threadOpeningIndex:
      unreadIndex !== undefined && placingUnread ? unreadIndex + threadLeadingOffset : undefined,
    editingRowKey: attachmentEditId
      ? (attachmentSends.anchorByTail.get(attachmentEditId) ?? attachmentEditId)
      : feature.editingEventId,
    suspendThreadHistoryAnchor: !!focusItem?.scrollTo || !!session.targets.getPending(),
    foldedRowKeys: threadHiddenIds,
    closedBreakKeys,
    explicitFoldIntent: turnFolds.foldIntent,
    inlineBoundaryKey:
      threadLoadOlderAt !== undefined && threadLoadOlderAt >= 0 ? threadId : undefined,
    // Keep the control attached offscreen, even when it shares the first tile with the root.
    pinThreadLeadingItem: threadLoadOlderAt === -1 || threadLoadOlderAt === 0,
    minSelectableIndex: threadLeadingOffset,
    anchorSkipLeading: threadLeadingOffset + (threadEvents[0]?.getId() === threadId ? 1 : 0),
    canLoadOlder: showThreadLoadOlder,
    startAligned: true,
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
    hiddenIds: threadHiddenIds,
    turnBreaks: turnFolds.view.breaks,
    pluginAnchors: pluginGroups?.byAnchor,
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
  useRoomFocusScrollController({
    ...timelineFocusBase(env, room, scroll, list, feature),
    cancelRowJump,
    cancelThreadBottomSettle,
    focusItem,
    threadTargets: session.targets,
    pendingThreadOpenTick: session.snapshot.targetRevision,
    scrollThreadToEnd,
    scrollThreadEventIntoView,
    scrollToElement,
    setAtBottom,
    setFocusItem,
    threadEventIndexMapRef,
    threadId,
    threadTimelineTick: session.snapshot.timelineRevision,
    threadUserScrolled,
    timelineAtLiveEnd,
  });
  const openingRevealed = (): boolean => !hideOpeningThreadRows;
  const followRepairedEdits = useTimelineLiveEnd({
    ...timelineLiveEndBase(mx, scroll, list),
    roomId: room.roomId,
    surface: 'thread',
    threadOpening: {
      visit,
      trace: openingTrace,
      hasRows: threadEvents.length > 0,
      placement: () => {
        const next = opening.placement(openingRevealed());
        if (next !== 'latest' || !openingRevealed() || bottomFollow.canFollowEdge()) return next;
        bottomFollow.finishPlacement(visit);
        return undefined;
      },
      scrollThreadToEnd,
      setAtBottom: (value) => {
        setAtBottom(value);
        if (unreadOpening) forceLayoutRender();
      },
      onReaderReachedEdge: () => {
        if (readerScrolledRef.current.value && opening.reachedEdge()) forceLayoutRender();
      },
      unread: unreadOpening && {
        divider: unreadMarkerRef,
        revealed: () => openingRevealed() || opening.rechecking(),
        measured: opening.measured,
        hasPreview: hasOpeningPreview.current,
        windowMeasured: (scroller, divider) =>
          hasMeasuredThreadOpeningWindow(scroller, divider, virtualizer),
        scrollToOffset: (top) => virtualizer.scrollToOffset(top, { behavior: 'auto' }),
        anchorMeasurements: ledger.anchorUnreadLanding,
      },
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
  const openingInactive = useCallback(
    () => !bottomFollow.isOpeningThread(visit) || (!!unreadOpening && unreadIndex === undefined),
    [bottomFollow, unreadOpening, unreadIndex, visit]
  );
  const hideOpeningThreadRows = useThreadOpeningReveal({
    viewKey: visit,
    placement,
    onDeadline: forkAt
      ? undefined
      : () => {
          // A choice made in this commit still needs its own render to place the viewport.
          if (
            openingDestination === 'pending' &&
            (opening.destination() !== 'pending' || decideOpening.current(true))
          )
            return true;
          if (placement === 'latest' || placement === 'wait') bottomFollow.disarm();
          return false;
        },
    rows: threadEvents,
    foldedIds: turnFolds.view.hiddenIds,
    indexOffset: threadLeadingOffset,
    scrollRef,
    readerTookOver: openingInactive,
    readerScrolled: threadUserScrolled,
    scrollOffset: virtualizer.scrollOffset,
    contentSize: heldLayout.listHeight + heldLayout.heldEndSpacer,
    viewportSize: virtualizer.scrollRect?.height,
    rangeEnd: heldLayout.virtualItems.at(-1)?.index,
    trace: openingTrace,
  });
  useLayoutEffect(() => {
    if (hideOpeningThreadRows || readProtection !== 'gap') return;
    if (placement === 'end') bottomFollow.finishPlacement(visit);
    decideOpening.current();
  }, [
    bottomFollow,
    decideOpening,
    hideOpeningThreadRows,
    history.backwardBoundaryConfirmed,
    layoutRevision,
    ownThreadEvents,
    placement,
    readProtection,
    serverSyncApplied,
    thread,
    threadTailLoaded,
    connectedTail,
    viewerId,
    visit,
  ]);
  const showsReadableRows = edgeReadAllowed && !hideOpeningThreadRows;
  const canReadOpening = useCallback(() => {
    // A body can commit without changing the row count or moving the end anchor.
    void layoutRevision;
    void threadEvents;
    return showsReadableRows && bottomFollow.canFollowEdge();
  }, [bottomFollow, layoutRevision, showsReadableRows, threadEvents]);
  const protectedLiveView =
    !edgeReadAllowed && !hideOpeningThreadRows && connectedTail && !restoring;
  useLayoutEffect(() => {
    if (!protectedLiveView) return;
    return onThreadMarkedRead((readRoom, rootId) => {
      const area = scrollRef.current;
      if (readRoom !== room || rootId !== threadId || !area || !isAtLatestEdge(area)) return;
      opening.markedReadAtEdge();
      forceLayoutRender();
    });
  }, [opening, protectedLiveView, room, scrollRef, threadId]);
  useThreadReadingPlace(
    threadReadingMemory,
    scrollElement,
    restoring || hideOpeningThreadRows,
    () => atLiveEndRef.current && canReadOpening(),
    opening.protection
  );
  const replyAboveVirtualizer = useMemo(
    () => createGroupedReplyAboveVirtualizer(virtualizer, pluginGroups, scrollElement),
    [virtualizer, pluginGroups, scrollElement]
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
    isHidden: isReplyAboveRowHidden,
    folds: turnFolds.view,
    displayOnlyEvent,
    canReadFinish: canReadOpening,
    onReceiptEvidenceChanged: needsOpeningEvidence ? forceLayoutRender : undefined,
    requiresUnreadEnd: () => !!opening.protection(),
    onVisibleFinish: (finish) => {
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
      threadTailLoaded: threadTailLoaded && !restoring,
      timelineAtLiveEnd: timelineAtLiveEnd && !restoring,
      canReadThreadEnd: canReadOpening,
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
    timelineAtLiveEnd,
  });

  const loadingOlderHistory = threadPagination.isPending() || initialBackwardLoading;
  const makeFindEntries = useCallback(() => {
    void rowDataRevision;
    void membershipRevision;
    if (!findSearching) return [];
    return timelineFindEntries({
      events: threadEvents,
      isSkipped: isReplyAboveRowHidden,
      isFoldBreak: (event) => silentRuns?.breaks.has(event.getId() ?? '') === true,
      isQuietMarker: isTurnQuietMarker,
      roomFor: (event) =>
        rowEventRoom(
          mx,
          room,
          event,
          forkPrefixThreadId(event, event.getId() ?? '', forkPrefixEventIds)
        ),
      timelineSetFor: timelineSetForRow,
      voiceEchoes: voiceTranscripts.byVoiceId,
      alwaysShowSender: settings.messageLayout === MessageLayout.Compact,
      groupStartIndex: forkPrefix.parent ? threadEventIndexMap.get(forkStartId ?? '') : undefined,
    });
  }, [
    findSearching,
    timelineSetForRow,
    forkPrefix.parent,
    forkPrefixEventIds,
    forkStartId,
    isTurnQuietMarker,
    isReplyAboveRowHidden,
    membershipRevision,
    mx,
    room,
    rowDataRevision,
    silentRuns,
    threadEventIndexMap,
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
  useThreadAutoPaginateBack({
    scrollElement,
    virtualizerRef,
    threadId,
    paginatingBack: loadingOlderHistory,
    showLoadOlder: showThreadLoadOlder && !hideOpeningThreadRows && !find.open,
    hasUserScrollIntent: threadUserScrolled,
    readerTookOver: openingInactive,
    allowShortWheel: opening.automatic && !forkAt && open.settled,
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

  const onEditsApplied = useCallback(() => {
    followRepairedEdits();
    forceDataRender();
  }, [followRepairedEdits]);
  const pendingEdit = useThreadEditBackfillController({
    eventId,
    onOpeningRepairSettled: typeof readProtection === 'object' ? forceLayoutRender : undefined,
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
  const ownStartIndex = threadEventIndexMap.get(forkStartId ?? '');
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
      threadSummaryTimeline,
      secretRequestTimeline,
      voiceTranscripts,
      pasteAttachments,
      attachmentSends,
      replyCards,
      modelChanges,
      workflowRunShelves,
      pluginGroups,
      handleOpenReply,
      forkPrefixEventIds,
    }),
    [
      approvalTimeline,
      threadSummaryTimeline,
      secretRequestTimeline,
      voiceTranscripts,
      pasteAttachments,
      attachmentSends,
      replyCards,
      modelChanges,
      workflowRunShelves,
      pluginGroups,
      handleOpenReply,
      forkPrefixEventIds,
    ]
  );

  const threadUnreadIndex =
    unreadOpening?.incomplete && !incompleteOpening ? undefined : unreadIndex;
  // Clear the latest replies at the fallback edge; keep the older boundary clear away from it.
  const gapNoticePlacement =
    incompleteOpening && !unreadOpening && !hideOpeningThreadRows
      ? atBottom && !find.open
        ? 'top'
        : 'bottom'
      : undefined;
  return (
    <TimelineViewport
      find={find}
      env={env}
      room={room}
      containerStyle={threadViewStyle}
      justifyContent="Start"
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
      hideRows={hideOpeningThreadRows}
      threadConversationCost={threadConversationCost}
      imageSlideSource={imageSlideSource}
      feature={feature}
      runErrorReceiptEvents={readThreadEvents}
      secretRequestPlan={secretRequestPlan}
      minimap={minimap}
      atBottom={atBottom && edgeReadAllowed}
      incompleteUnread={gapNoticePlacement}
      replyAbove={
        replyAbove.shown && (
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
        )
      }
      onJumpToLatest={() => {
        const target = session.targets.getPending();
        if (target?.restoreOffset !== undefined) session.targets.discard(target.requestId);
        readingPlace.current?.finish();
        opening.jumpToLatest();
        if (eventId && !forkAt) carryLatest.current = threadVisitKey();
        handleJumpToLatestTap();
        forceLayoutRender();
      }}
      tiles={{
        threadId,
        threadEvents,
        readUptoAbsoluteIndex: threadUnreadIndex === undefined ? undefined : threadUnreadIndex - 1,
        incompleteUnread: unreadOpening?.incomplete,
        unreadMarkerRef,
        threadLoadOlderAt,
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
        isHiddenByPluginId,
        forkDivider,
        forkingDivider,
        forkDraftPrefixClassName: forkAt ? ForkDraftPrefixRow : undefined,
        turnFolds,
        silentRuns,
      }}
    />
  );
}
