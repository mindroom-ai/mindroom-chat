import { useImportHistory, usePinHistoryRows, hiddenRoomHistoryIds } from './usePinHistoryRows';
import { requestBottomPin } from './bottomFollowOwner';
import { historicalActivityBoundary, useHistoricalActivity } from '../plugins/historicalActivity';
import { useTimelineFind } from './find/useTimelineFind';
import { timelineFindEntries } from './find/timelineFindEntries';
import { usePhoneReadingLayout } from '../messages/layout/usePhoneReadingLayout';
import { MessageLayout } from '../preferences/settings';
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
} from 'react';
import { Direction, MatrixEventEvent, type MatrixEvent } from 'matrix-js-sdk';
import { useLatestRef } from '../lib/hooks/useLatestRef';
import { getEditedEvent, getLatestMessageContent } from '../matrix/room';
import { RoomIntro } from './RoomIntro';
import { CompactRoomWithoutThreads } from './CompactRoomWithoutThreads';
import {
  hasThreadReplies,
  useTimelineMessageFeature,
} from './message-rendering/useTimelineMessageFeature';
import {
  settleShortUnreadOpening,
  useRoomFocusScrollController,
} from './roomFocusScrollController';
import { useTimelineLiveEnd } from './timelineLiveEnd';
import { useRoomAutomaticFill } from './roomAutomaticFill';
import { useThreadApprovalTimeline } from '../approvals/useThreadApprovalTimeline';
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
import { hasGroupRenderers } from '../plugins/messageRenderers';
import { usePluginClientConfig } from '../plugins/pluginConfig';
import {
  collectRoomSilentWakeBreaks,
  isSilentScheduledWake,
  usePluginGroupPlan,
} from './pluginMessageGroups';
import { isSilentScheduledEvent } from '../matrix/protocol/silentScheduleRun';
import { getAiRunInfo } from '../matrix/protocol/aiRun';
import { getLongTextMxcUri } from '../matrix/protocol/longText';
import { isTimelineAtLiveEnd } from '../event-store/timeline/timelineScrollUtils';
import { getHistoryReplies } from '../event-store/timeline/classicHistoryReplies';
import { getThreadTimelineEvents } from '../event-store/timeline/linkedTimelines';
import { THREAD_BACK_AUTO_PAGINATE_TRIGGER_ROWS } from '../event-store/cache/preloadSettings';
import { getKnownThreadReplyCount, isThreadReplyEvent } from '../event-store/threads/threadUtils';
import { isIgnoredFilterActive } from '../event-store/threads/roomThreadOverviewModel';
import { useRoomThreadForks } from '../threads/fork/useThreadForks';
import { useViewScopedFlag, useViewScopedState } from './roomTimelineViewScope';
import { useLatestPinAsked, useTimelineRowJumps } from './roomTimelineScroll';
import { useReaderScrollWait } from './useReaderScrollWait';
import {
  canPageRoom,
  useRetryAfterPageWithoutRows,
  useRoomWindowPaginator,
  useCommitRoomWindow,
} from './roomTimelinePaginationWindow';
import {
  offersJumpToUnread,
  UnreadActions,
  useMarkRoomAsRead,
  useRoomTimelineUnread,
  useShownInScrollArea,
} from './roomTimelineUnread';
import {
  isFoldMember,
  loadedRangeOfRows,
  roomUnreadBoundary,
  type RenderedRoomRows,
} from './membershipFolds';
import {
  NO_RENDERED_ROOM_ROWS,
  forgetFormedFoldHeights,
  useMembershipFoldRowSizes,
  useMembershipFolds,
  useRoomRowWindow,
} from './useMembershipFolds';
import { useToolCallsShown } from '../messages/toolCallVisibility';
import { useInlineCanvasPlacement } from '../messages/canvas/inlineCanvasPlacement';
import { useBodySanitizeOptions } from '../messages/content/useBodySanitizeOptions';
import { isTimelineRowHidden, pasteFileOwnsRow, roomTimelineRowSizing } from './roomTimelineRows';
import { resolveTimelineLayoutMetrics } from './timelineRowEstimate';
import { useTimelineRowMeasurementResets } from './timelineRowMeasurements';
import type { TimelineRange } from '../event-store/timeline/timelinePagination';
import { listTopSentinelStyle, TopActions } from './RoomTimelineOverlays';
import {
  TimelineViewport,
  roomExpectsVoiceAnswer,
  timelineFocusBase,
  timelineLiveEndBase,
  useTimelineImageSlides,
  useTimelineListLedger,
  useTimelineNavReceipts,
  useTimelineScrollSetup,
} from './TimelineViewport';
import type { RoomTimelineProps } from './RoomTimeline';
import type { RoomSurfaceState } from './RoomSurface';

const EMPTY_IDS: ReadonlySet<string> = new Set();
const getRoomRowContent = (event: MatrixEvent) =>
  getLatestMessageContent(event, getEditedEvent(event.getId() ?? '', event, undefined));

export function RoomRowsTimeline({
  props,
  state,
}: {
  props: RoomTimelineProps;
  state: RoomSurfaceState;
}) {
  const { room, eventId, viewMode } = props;
  const { env, threadIndex, windowState, latestAtTop, compactCards, trusted } = state;
  const { renderableEvents, timeline } = state;
  const { mx, alive, phone, ignoredUsersSet, settings } = env;
  const compactViewRequested = viewMode === 'compact';
  const chronologicalRoom =
    !compactViewRequested &&
    (!threadIndex.roomOverviewOrderActive ||
      threadIndex.effectiveThreadFilterState.sortBy === 'natural');
  const showThreadRepliesInRoom = viewMode === 'classic';
  const {
    threadFilteredEvents: loadedRoomRows,
    threadFilteredEventEntries: loadedRoomEntries,
    readUptoAbsoluteIndex,
    activeTimelineRange: stateRange,
    naturalHiddenThreadRootIds,
    isPinThreadHidden,
  } = windowState;
  const chronological = !compactViewRequested && !threadIndex.roomOverviewOrderActive;
  const importHistory = useImportHistory(room, chronological, ignoredUsersSet);
  const hiddenHistory = useMemo(
    () =>
      hiddenRoomHistoryIds(
        room.roomId,
        loadedRoomRows,
        importHistory,
        settings.showHiddenEvents,
        chronological,
        isPinThreadHidden
      ),
    [
      room.roomId,
      loadedRoomRows,
      importHistory,
      settings.showHiddenEvents,
      chronological,
      isPinThreadHidden,
    ]
  );
  const isHiddenByThreadIgnoreId = useCallback(
    (id: string) => naturalHiddenThreadRootIds.has(id) || hiddenHistory.has(id),
    [hiddenHistory, naturalHiddenThreadRootIds]
  );
  const isHiddenByThreadIgnore = useCallback(
    (event: MatrixEvent) => isHiddenByThreadIgnoreId(event.getId() ?? ''),
    [isHiddenByThreadIgnoreId]
  );
  const roomUnread = useRoomTimelineUnread(
    mx,
    room,
    state.unreadInfo,
    showThreadRepliesInRoom || isIgnoredFilterActive(threadIndex.effectiveThreadFilterState)
  );
  const viewKey = `${room.roomId}|`;
  const findScopeKey = `${viewKey}|${viewMode}`;
  const [unreadMarker, setUnreadMarker] = useState<HTMLDivElement | null>(null);
  const unreadMarkerNodeRef = useRef<HTMLDivElement>(null);
  const attachUnreadMarker = useCallback((node: HTMLDivElement | null) => {
    unreadMarkerNodeRef.current = node;
    setUnreadMarker(node);
  }, []);
  const suppressFocusPaginationRef = useRef(false);
  const [decryptRevision, repaintDecrypted] = useReducer((v: number) => v + 1, 0);
  const [findSearching, setFindSearching] = useState(false);
  // Keep the last Find result standalone when grouping resumes.
  const [findResultId, setFindResultId] = useViewScopedState<string | undefined>(
    findScopeKey,
    () => undefined
  );
  const [, forceRender] = useReducer((v: number) => v + 1, 0);
  const threadRecordMapRef = useLatestRef(threadIndex.threadRecordMap);
  const { linkedTimelines } = state.timeline;
  const linkedTimelinesRef = useLatestRef(linkedTimelines);
  const firstRoomTimelineRef = useLatestRef(linkedTimelines[0]);
  const lastRoomTimelineRef = useLatestRef(linkedTimelines[linkedTimelines.length - 1]);

  // Scroll setup installs useFooterBottomPin BEFORE useTimelineScrollLedgerController.
  const scroll = useTimelineScrollSetup({
    latestAtTop,
    scrollRef: state.scrollRef,
    scrollToBottomRef: state.scrollToBottomRef,
  });
  const { scrollRef, scrollElement, getScrollElement, latestAtTopRef, bottomFollow } = scroll;
  const getReaderScrollWait = useReaderScrollWait(showThreadRepliesInRoom ? scrollElement : null, {
    atLiveEndRef: state.atLiveEndRef,
    latestAtTopRef,
    scrollToBottomRef: state.scrollToBottomRef,
  });
  const unreadMarkerShown = useShownInScrollArea(unreadMarker, scrollElement);
  const readerScrolledRef = useViewScopedFlag(viewKey);

  const feature = useTimelineMessageFeature({
    room,
    forkTargetRoom: props.forkTargetRoom?.roomId !== room.roomId ? props.forkTargetRoom : undefined,
    editor: props.editor,
    onOpenThread: state.openThread,
    showThreadRepliesInRoom,
    recommendationShortcut: state.liveTimelineLinked,
    getReaderScrollWait,
    messageLayout: settings.messageLayout,
    messageSpacing: settings.messageSpacing,
    hideActivity: settings.hideActivity,
    expansionState: state.expansionState,
  });

  const revealedIdsRef = useRef(new Set<string>());
  const focusEventId = state.focusItem?.preserveFold ? undefined : state.focusItem?.eventId;
  if (eventId) revealedIdsRef.current.add(eventId);
  if (focusEventId) revealedIdsRef.current.add(focusEventId);

  const rowTimelineSet = room.getUnfilteredTimelineSet();
  const { setTimeline } = state;
  const pluginConfig = usePluginClientConfig();
  const groupRenderersEnabled = hasGroupRenderers(pluginConfig);
  const wasGroupingRef = useRef(groupRenderersEnabled);
  useEffect(() => {
    const wasGrouping = wasGroupingRef.current;
    wasGroupingRef.current = groupRenderersEnabled;
    if (!groupRenderersEnabled) return undefined;
    // A wake may have decrypted while this listener was off.
    if (!wasGrouping) setTimeline((current) => ({ ...current }));
    // Mounted rows repaint on decryption, but a wake can decrypt offscreen and leave the projection.
    const onDecrypted = (event: MatrixEvent) => {
      const id = event.getId();
      if (!id || event.getRoomId() !== room.roomId) return;
      const { threadRootId } = event;
      if (!showThreadRepliesInRoom && isThreadReplyEvent(id, threadRootId)) return;
      if (!isSilentScheduledWake(event, room)) return;
      if (
        rowTimelineSet.findEventById(id) === event ||
        (showThreadRepliesInRoom &&
          ((!!threadRootId && room.getThread?.(threadRootId)?.findEventById(id) === event) ||
            room.findEventById?.(id) === event ||
            getHistoryReplies(linkedTimelinesRef.current).includes(event)))
      ) {
        setTimeline((current) => ({ ...current }));
      }
    };
    mx.on(MatrixEventEvent.Decrypted, onDecrypted);
    return () => {
      mx.removeListener(MatrixEventEvent.Decrypted, onDecrypted);
    };
  }, [
    groupRenderersEnabled,
    linkedTimelinesRef,
    mx,
    room,
    rowTimelineSet,
    setTimeline,
    showThreadRepliesInRoom,
  ]);
  const timelineSetForRow = useCallback(() => rowTimelineSet, [rowTimelineSet]);
  const approvalTimeline = useThreadApprovalTimeline(
    loadedRoomRows,
    ignoredUsersSet,
    undefined,
    eventId,
    focusEventId
  );
  const { trustedAccountIds, viewerId, membershipRevision, trustVersion } = trusted;
  // A Compact room with no cards can still mount these ordinary room rows.
  const readHistoricalActivity = useHistoricalActivity(
    room,
    rowTimelineSet,
    viewerId,
    pluginConfig
  );
  const { threadReplyCountMap, threadRecordMap, pinnedEventIds, relatedAttachments } = threadIndex;
  // The feature revision includes trust changes that can affect grouping without changing a row.
  const rowDataRevision = useMemo(
    () =>
      [
        state.timeline,
        feature.rowRepaintRevision,
        state.overviewRefreshCounter,
        decryptRevision,
      ] as const,
    [state.timeline, feature.rowRepaintRevision, state.overviewRefreshCounter, decryptRevision]
  );
  // Outside Find, a transcript stays readable when its voice message is outside the window.
  const voiceEvents = findSearching ? loadedRoomRows : state.loadedWindowRows;
  const voiceTranscripts = useVoiceTranscriptPlan(
    useMemo(() => {
      // SDK edits, decryptions and explicitly revealed echoes can change the plan in place.
      void [rowDataRevision, membershipRevision, trustVersion];
      void eventId;
      void focusEventId;
      return {
        events: voiceEvents,
        getContent: (event: MatrixEvent) =>
          getLatestMessageContent(
            event,
            getEditedEvent(event.getId() ?? '', event, rowTimelineSet)
          ),
        room,
        trustedAccountIds,
        ignored: ignoredUsersSet,
        revealed: revealedIdsRef.current,
        viewerId,
        expectsAnswer: () => roomExpectsVoiceAnswer(room, viewerId, ignoredUsersSet),
        hasThreadReplies: (event: MatrixEvent) => {
          const id = event.getId();
          return (
            (getKnownThreadReplyCount(event) ?? 0) > 0 ||
            (!!id &&
              ((threadReplyCountMap.get(id) ?? 0) > 0 || (room.getThread(id)?.length ?? 0) > 0))
          );
        },
      };
    }, [
      eventId,
      focusEventId,
      ignoredUsersSet,
      room,
      rowDataRevision,
      rowTimelineSet,
      threadReplyCountMap,
      membershipRevision,
      trustedAccountIds,
      trustVersion,
      viewerId,
      voiceEvents,
    ])
  );
  const isHiddenWithoutPastes = useCallback(
    (event: MatrixEvent) =>
      isHiddenByThreadIgnore(event) ||
      isTimelineRowHidden(event, {
        messageData: { approvalTimeline, voiceTranscripts },
        ignoredUsersSet,
        showHiddenEvents: settings.showHiddenEvents,
      }),
    [
      approvalTimeline,
      voiceTranscripts,
      ignoredUsersSet,
      isHiddenByThreadIgnore,
      settings.showHiddenEvents,
    ]
  );

  // Separate from rows mounted: the 0-thread compact fallback stays start-aligned with no fill.
  const roomSurfaceShown = !compactViewRequested;
  const { threadReturnPlace, returnedRef, setFocusItem } = state;
  const { sameRoomViewChanged } = state;
  const sameRoomSwitchViewRef = useRef(sameRoomViewChanged ? state.committedView : undefined);
  useLayoutEffect(() => {
    if (sameRoomViewChanged) sameRoomSwitchViewRef.current = state.committedView;
    else if (sameRoomSwitchViewRef.current !== state.committedView) {
      sameRoomSwitchViewRef.current = undefined;
    }
  }, [sameRoomViewChanged, state.committedView]);
  const isSameRoomViewSwitch =
    sameRoomViewChanged || sameRoomSwitchViewRef.current === state.committedView;
  const membershipRevealedRef = useRef(new Set<string>());
  const returnEventId = threadReturnPlace?.preserveFold ? undefined : threadReturnPlace?.eventId;
  const membershipPinnedIds = useMemo(() => {
    for (const id of [eventId, focusEventId, returnEventId]) {
      if (id) membershipRevealedRef.current.add(id);
    }
    if (importHistory?.pins.length) {
      return new Set([
        ...membershipRevealedRef.current,
        ...importHistory.pins.map((pin) => pin.after),
      ]);
    }
    return membershipRevealedRef.current.size === 0
      ? EMPTY_IDS
      : new Set(membershipRevealedRef.current);
  }, [eventId, focusEventId, importHistory, returnEventId]);
  const keepIds = useMemo(
    () => (findResultId ? new Set([...membershipPinnedIds, findResultId]) : membershipPinnedIds),
    [findResultId, membershipPinnedIds]
  );
  const attachmentPins = relatedAttachments ? pinnedEventIds : undefined;
  const attachmentThreadRecords = relatedAttachments ? threadIndex.threadRecordMap : undefined;
  const attachmentEditId = relatedAttachments ? feature.editingEventId : undefined;
  const attachmentSends = useMemo(() => {
    void [rowDataRevision, attachmentPins];
    if (findSearching) return EMPTY_ATTACHMENT_SEND_ROWS;
    const rows = state.loadedWindowRows;
    return attachmentSendRows({
      room,
      rows,
      relatedAttachments: relatedAttachments && {
        ...relatedAttachments,
        threadRecords: attachmentThreadRecords,
        // Ordered rows exclude ignored IDs, but the loaded peer scan can still find them.
        keepIgnoredFilesStandalone: threadIndex.roomOverviewOrderActive,
      },
      loadedPeers:
        relatedAttachments &&
        loadedRoomAttachmentSiblings(
          room,
          rows,
          relatedAttachments.keys,
          showThreadRepliesInRoom ? renderableEvents : undefined
        ),
      includeNativeChildren: !showThreadRepliesInRoom,
      isHidden: (event) =>
        isHiddenWithoutPastes(event) ||
        readHistoricalActivity?.(event) !== undefined ||
        voiceTranscripts.byVoiceId.has(event.getId() ?? '') ||
        voiceTranscripts.pendingVoiceIds.has(event.getId() ?? ''),
      editingEventId: attachmentEditId,
      keepIds,
    });
  }, [
    attachmentEditId,
    attachmentPins,
    attachmentThreadRecords,
    findSearching,
    isHiddenWithoutPastes,
    keepIds,
    readHistoricalActivity,
    relatedAttachments,
    renderableEvents,
    room,
    rowDataRevision,
    showThreadRepliesInRoom,
    state.loadedWindowRows,
    threadIndex.roomOverviewOrderActive,
    voiceTranscripts,
  ]);
  const roomRowsWithAttachmentMembers = useMemo(
    () => expandAttachmentSendRows(loadedRoomRows, attachmentSends),
    [attachmentSends, loadedRoomRows]
  );
  const imageSlideSource = useTimelineImageSlides({
    room,
    events: roomRowsWithAttachmentMembers,
    timelineSetForRow,
    attachmentSends,
    isHiddenByPlugin: isHiddenByThreadIgnore,
    ignoredUsersSet,
  });
  const { pasteAttachments, isHiddenBeforeFolding: isHiddenWithPastes } = usePasteAttachmentPlan({
    events: showThreadRepliesInRoom ? loadedRoomRows : roomRowsWithAttachmentMembers,
    // Unlike thread row content, this getter has no revision for in-place SDK changes.
    getContent: (event) => getRoomRowContent(event),
    isHidden: isHiddenWithoutPastes,
    // The notice stays visible but renders literal text, not inline files.
    canRenderInlinePastes:
      readHistoricalActivity && ((event) => readHistoricalActivity(event) === undefined),
    keepFile: pasteFileOwnsRow({
      pinnedIds: revealedIdsRef.current,
      forksByPoint: feature.forksByPoint,
      threadBadges: showThreadRepliesInRoom ? undefined : threadIndex.threadRecordMap,
      timelineSetFor: timelineSetForRow,
    }),
  });
  const isHiddenBeforeFolding = useMemo(
    () => hiddenBeforeAttachmentSendFolding(attachmentSends, isHiddenWithPastes),
    [attachmentSends, isHiddenWithPastes]
  );
  const shelfRows = useMemo(() => {
    void rowDataRevision;
    const { start } = stateRange;
    return {
      roomId: room.roomId,
      // Do not hide a visible member under an anchor outside the current room window.
      events: state.loadedWindowRows,
      viewerId,
      timelineSetFor: timelineSetForRow,
      isHidden: isHiddenBeforeFolding,
      isGroupingBoundary: historicalActivityBoundary(readHistoricalActivity),
      pinnedIds: membershipPinnedIds,
      findResultId,
      hasThreadReplies: (id: string) =>
        !showThreadRepliesInRoom && hasThreadReplies(threadIndex.threadRecordMap.get(id)),
      readUptoAbsoluteIndex: latestAtTop ? undefined : readUptoAbsoluteIndex,
      getAbsoluteIndex: (index: number) => {
        const entry = loadedRoomEntries[start + index];
        return entry && !isSilentScheduledEvent(entry.event, room)
          ? entry.absoluteIndex
          : undefined;
      },
    };
  }, [
    rowDataRevision,
    stateRange,
    room,
    state.loadedWindowRows,
    loadedRoomEntries,
    viewerId,
    timelineSetForRow,
    isHiddenBeforeFolding,
    readHistoricalActivity,
    membershipPinnedIds,
    findResultId,
    showThreadRepliesInRoom,
    threadIndex.threadRecordMap,
    latestAtTop,
    readUptoAbsoluteIndex,
  ]);
  const workflowRunShelves = useWorkflowRunShelfPlan(shelfRows, !findSearching);
  const quietForks = useRoomThreadForks(room, mx, showThreadRepliesInRoom);
  const quietContext = useMemo(
    () => ({
      room,
      timelineSet: rowTimelineSet,
      config: pluginConfig,
      threadRecords: threadRecordMap,
      showThreadRepliesInRoom,
      forksByThread: quietForks,
      relatedAttachmentKeys: relatedAttachments?.keys,
      keepIds: membershipPinnedIds,
      keepWakeId: findResultId,
      keepWakes: findSearching,
    }),
    [
      findResultId,
      findSearching,
      membershipPinnedIds,
      pluginConfig,
      quietForks,
      relatedAttachments?.keys,
      room,
      rowTimelineSet,
      showThreadRepliesInRoom,
      threadRecordMap,
    ]
  );
  const membershipFolds = useMembershipFolds({
    mx,
    roomId: room.roomId,
    enabled: true,
    events: loadedRoomRows,
    entries: loadedRoomEntries,
    isSkipped: isHiddenBeforeFolding,
    pinnedIds: membershipPinnedIds,
    openState: state.membershipOpenState,
    quietContext,
    rowDataRevision,
  });
  const { loadedWindowRows } = state;
  const collectBreakBeforeEventIds = useCallback(() => {
    void rowDataRevision;
    return collectRoomSilentWakeBreaks(
      linkedTimelines,
      room,
      loadedWindowRows,
      showThreadRepliesInRoom
    );
  }, [linkedTimelines, loadedWindowRows, room, rowDataRevision, showThreadRepliesInRoom]);
  const pluginGroups = usePluginGroupPlan(
    useMemo(
      () => ({
        ...shelfRows,
        approvalTimeline,
        voiceTranscripts,
        pasteAttachments,
        attachmentSends,
        workflowRunShelves,
        forksByPoint: feature.forksByPoint,
        editingEventId: feature.editingEventId,
        isFoldBreak: (id: string) => membershipFolds.view.breaks.get(id)?.open === false,
        hasThreadReplies: (id: string) =>
          (threadReplyCountMap.get(id) ?? 0) > 0 ||
          (room.getThread(id)?.length ?? 0) > 0 ||
          hasThreadReplies(threadIndex.threadRecordMap.get(id)),
      }),
      [
        shelfRows,
        approvalTimeline,
        voiceTranscripts,
        pasteAttachments,
        attachmentSends,
        workflowRunShelves,
        feature.forksByPoint,
        feature.editingEventId,
        membershipFolds.view,
        threadReplyCountMap,
        room,
        threadIndex.threadRecordMap,
      ]
    ),
    !findSearching && !latestAtTop,
    collectBreakBeforeEventIds
  );
  const groupedTailIds = useMemo(() => {
    const { hiddenEventIds } = attachmentSends;
    const pluginIds = pluginGroups?.hiddenEventIds;
    if (hiddenHistory.size)
      return new Set([...hiddenHistory, ...hiddenEventIds, ...(pluginIds ?? [])]);
    if (hiddenEventIds.size === 0) return pluginIds;
    return pluginIds?.size ? new Set([...pluginIds, ...hiddenEventIds]) : hiddenEventIds;
  }, [attachmentSends, hiddenHistory, pluginGroups]);
  const roomProjection = membershipFolds.rows;
  const canvasRowBlocked = useCallback(
    (event: MatrixEvent) => {
      const id = event.getId() ?? '';
      return (
        !!groupedTailIds?.has(id) ||
        isHiddenBeforeFolding(event) ||
        workflowRunShelves.hiddenEventIds.has(id) ||
        isFoldMember(roomProjection, id) ||
        feature.editingEventId === id
      );
    },
    [
      feature.editingEventId,
      groupedTailIds,
      isHiddenBeforeFolding,
      roomProjection,
      workflowRunShelves,
    ]
  );
  const {
    placement: canvasPlacement,
    hiddenCanvasIds,
    canvasTitlesFor,
  } = useInlineCanvasPlacement({
    events: loadedRoomRows,
    room,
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
      hiddenCanvasIds.size
        ? new Set([...(groupedTailIds ?? []), ...hiddenCanvasIds])
        : groupedTailIds,
    [groupedTailIds, hiddenCanvasIds]
  );
  const isRowHidden = useCallback(
    (event: MatrixEvent) => {
      const id = event.getId() ?? '';
      return (
        isHiddenBeforeFolding(event) ||
        !!rowHiddenIds?.has(id) ||
        workflowRunShelves.hiddenEventIds.has(id)
      );
    },
    [isHiddenBeforeFolding, rowHiddenIds, workflowRunShelves]
  );
  const { renderEvent, renderAfterRoomRow, hasContentAfterRoomRow, extraHeight } =
    usePinHistoryRows({
      room,
      viewerId,
      history: importHistory,
      classic: showThreadRepliesInRoom,
      chronological,
      entries: roomProjection.entries,
      linkedTimelines,
      ignored: ignoredUsersSet,
      hiddenHistory,
      isPinThreadHidden,
      isHiddenBeforeFolding,
      groupedTailIds,
      renderMessage: feature.renderEvent,
    });
  const membershipFoldsRef = useLatestRef(membershipFolds.view);
  const renderedRoomRowsRef = useRef<RenderedRoomRows>(NO_RENDERED_ROOM_ROWS);
  forgetFormedFoldHeights(renderedRoomRowsRef.current, membershipFolds.view);
  const roomProjectionRef = useLatestRef(roomProjection);
  const roomRows = roomProjection.rows;
  const roomRowsRef = useLatestRef(roomRows);
  const { rowRange: activeTimelineRange, loadedRange } = useRoomRowWindow(
    roomProjection,
    stateRange
  );
  const activeRangeRef = useLatestRef(activeTimelineRange);
  const loadedRangeOfRef = useRef((rowRange: TimelineRange) =>
    loadedRangeOfRows(roomProjectionRef.current, rowRange)
  );
  const roomWindowRows = useMemo(
    () => roomRows.slice(activeTimelineRange.start, activeTimelineRange.end),
    [activeTimelineRange.end, activeTimelineRange.start, roomRows]
  );
  const runErrorReceiptEvents = useMemo(() => {
    void rowDataRevision; // SDK timelines can change in place.
    const events = linkedTimelines.flatMap((timeline) => timeline.getEvents());
    if (showThreadRepliesInRoom) events.push(...getHistoryReplies(linkedTimelines));
    // A room row that is a thread root can recover via replies already loaded in its thread.
    for (const event of roomWindowRows) {
      const id = event.getId();
      if (!id || id !== event.threadRootId) continue;
      const content = getLatestMessageContent(event, getEditedEvent(id, event, rowTimelineSet));
      if (!getAiRunInfo(content)?.error?.action && !getLongTextMxcUri(content)) continue;
      const thread = room.getThread(id);
      if (thread) events.push(...getThreadTimelineEvents(thread));
    }
    return showThreadRepliesInRoom ? events.concat(state.renderableEvents) : events;
  }, [
    linkedTimelines,
    room,
    roomWindowRows,
    rowDataRevision,
    rowTimelineSet,
    showThreadRepliesInRoom,
    state.renderableEvents,
  ]);
  const anchorRows = { ...state.anchorRows, rows: loadedRoomRows };
  useCommitRoomWindow(
    timeline,
    anchorRows,
    threadIndex.roomThreadFilterActive ? undefined : loadedRange,
    stateRange,
    state.liveTimelineLinked,
    showThreadRepliesInRoom,
    setTimeline
  );
  const timelineAtLiveEnd = isTimelineAtLiveEnd({
    liveTimelineLinked: state.liveTimelineLinked,
    rangeAtEnd: activeTimelineRange.end >= roomRows.length,
    canPaginateThreadFront: false,
  });
  const atLiveEndRef = useLatestRef(timelineAtLiveEnd);

  const automaticFill = useRoomAutomaticFill({
    viewKey,
    enabled: roomSurfaceShown && !eventId && !latestAtTop && !isSameRoomViewSwitch,
    latestEventId: loadedRoomRows[loadedRoomRows.length - 1]?.getId(),
    contentKey: `${loadedRange.start}:${loadedRange.end}:${loadedRoomRows.length}`,
    getScrollElement,
    isPaginating: () => state.roomPaginatingBackRef.current,
    settleInitialGeometry,
  });

  // Read the SDK edges directly: empty pages can reach the start, and a relink can add history.
  const hasOlderRoomHistory =
    canPageRoom(firstRoomTimelineRef.current, Direction.Backward) || state.roomHasMoreCachedBack;
  const canPaginateRoomFront = canPageRoom(lastRoomTimelineRef.current, Direction.Forward);
  const showRoomIntro =
    state.liveTimelineLinked && activeTimelineRange.start === 0 && !hasOlderRoomHistory;
  const leadingPinRows = activeTimelineRange.start === 0 ? renderAfterRoomRow() : undefined;
  const hasRoomLeadingTile = !latestAtTop && (showRoomIntro || !!leadingPinRows);
  const roomLeadingOffset = hasRoomLeadingTile ? 1 : 0;
  const roomLeadingOffsetRef = useLatestRef(roomLeadingOffset);
  const itemCount = roomWindowRows.length + roomLeadingOffset;
  const showRoomBackSentinel = activeTimelineRange.start > 0 || hasOlderRoomHistory;
  const showRoomFrontSentinel = activeTimelineRange.end < roomRows.length || canPaginateRoomFront;
  const [showToolCalls] = useToolCallsShown(room.roomId);
  const readingLayout = usePhoneReadingLayout(settings.messageLayout);
  const { coarsePointer, disclosureMinPx, wrapChars } = resolveTimelineLayoutMetrics(
    scrollElement?.clientWidth,
    phone,
    { readingLayout, rootFontPx: env.rootFontPx }
  );
  const replyPolicy = useMemo(
    () => ({
      voiceTranscripts,
      pasteAttachments,
      attachmentSends,
      workflowRunShelves,
      pluginGroups,
      isHiddenByPluginId: isHiddenByThreadIgnoreId,
    }),
    [
      voiceTranscripts,
      pasteAttachments,
      attachmentSends,
      workflowRunShelves,
      pluginGroups,
      isHiddenByThreadIgnoreId,
    ]
  );
  const { estimateSize, getItemKey } = useMemo(() => {
    // The estimates read live refs; a change to their inputs still invalidates cached estimates.
    void roomRows;
    void threadIndex.threadRecordMap;
    void membershipFolds.view;
    void rowDataRevision;
    const sizing = roomTimelineRowSizing({
      replyPolicy,
      compactLayout: env.compactLayout,
      chronologicalRoom,
      showThreadRepliesInRoom,
      hasRoomLeadingTile,
      roomWindowRows,
      windowStart: activeTimelineRange.start,
      roomRowsRef,
      activeRangeRef,
      threadRecordMapRef,
      membershipFoldsRef,
      hiddenIds: rowHiddenIds,
      disclosureMinPx,
      hasContentAfter: hasContentAfterRoomRow,
      isHiddenForContext: isRowHidden,
      renderedRoomRowsRef,
      readHistoricalActivity,
      wrapChars,
      foldedBodyPx: env.foldedBodyPx,
      readingLayout,
      coarsePointer,
      timelineSet: rowTimelineSet,
      showToolCalls,
      manualExpansionState: feature.manualExpansionState,
      longTextCacheOwner: mx,
      urlPreviewCacheOwner: feature.showUrlPreview ? mx : undefined,
      matchMessageLink: feature.matchMessageLink,
    });
    return {
      ...sizing,
      estimateSize: (index?: number) => {
        const event = index === undefined ? undefined : roomWindowRows[index - roomLeadingOffset];
        return (
          sizing.estimateSize(index) +
          (event && !groupedTailIds?.has(event.getId() ?? '') ? extraHeight(event) : 0)
        );
      },
    };
  }, [
    activeRangeRef,
    activeTimelineRange.start,
    chronologicalRoom,
    coarsePointer,
    disclosureMinPx,
    env.compactLayout,
    env.foldedBodyPx,
    extraHeight,
    feature.manualExpansionState,
    feature.matchMessageLink,
    feature.showUrlPreview,
    groupedTailIds,
    hasContentAfterRoomRow,
    hasRoomLeadingTile,
    isRowHidden,
    membershipFolds.view,
    membershipFoldsRef,
    mx,
    replyPolicy,
    rowHiddenIds,
    readingLayout,
    readHistoricalActivity,
    rowDataRevision,
    roomRows,
    roomRowsRef,
    roomLeadingOffset,
    roomWindowRows,
    rowTimelineSet,
    showThreadRepliesInRoom,
    showToolCalls,
    threadIndex.threadRecordMap,
    threadRecordMapRef,
    wrapChars,
  ]);
  const anchorBelowLatestEnd = useCallback(() => {
    const scrollArea = getScrollElement();
    return !!scrollArea && !bottomFollow.isFollowing(scrollArea, true);
  }, [bottomFollow, getScrollElement]);
  const latestPinAsked =
    useLatestPinAsked(state.scrollToBottomRef) &&
    bottomFollow.shouldApply(state.scrollToBottomRef.current.count);
  const list = useTimelineListLedger(scroll, {
    anchorRoomRows: latestAtTop && !latestPinAsked ? anchorBelowLatestEnd : undefined,
    estimateSize,
    getItemKey,
    itemCount,
    latestAtTop,
    roomId: room.roomId,
    threadId: undefined,
    pinThreadLeadingItem: false,
    anchorSkipLeading: roomLeadingOffset,
    minSelectableIndex: roomLeadingOffset,
    canLoadOlder: !latestAtTop && showRoomBackSentinel,
    automaticFill: roomSurfaceShown ? { geometryReader: automaticFill.geometryReader } : undefined,
    startAligned: compactCards,
    forceRender,
    readerScrolledRef,
  });
  const { virtualizer, virtualizerRef, heldLayout } = list;
  useTimelineRowMeasurementResets({
    virtualizer,
    events: roomWindowRows,
    estimate: estimateSize,
    indexOffset: roomLeadingOffset,
    hiddenIds: rowHiddenIds ?? EMPTY_IDS,
    pluginAnchors: pluginGroups?.byAnchor,
  });
  useMembershipFoldRowSizes(
    virtualizer,
    roomWindowRows,
    membershipFolds.view,
    renderedRoomRowsRef,
    roomLeadingOffset
  );

  const { paginator, settledRoomPage, getRoomRowElement } = useRoomWindowPaginator({
    alive,
    roomRows,
    anchorRows,
    timeline,
    liveTimelineLinked: state.liveTimelineLinked,
    classic: showThreadRepliesInRoom,
    roomRowsRef,
    activeTimelineRange,
    activeRangeRef,
    getPinnedRange: () => {
      const pinned = list.ledger.getPinnedSelectionRange();
      if (!pinned) return undefined;
      const offset = activeRangeRef.current.start - roomLeadingOffsetRef.current;
      return { start: pinned.start + offset, end: pinned.end + offset };
    },
    loadedRangeOfRef,
    firstRoomTimelineRef,
    lastRoomTimelineRef,
    scrollRef,
    setTimeline: state.setTimeline,
    paginateRoom: state.paginateRoom,
    suppressFocusPaginationRef,
    windowLimit: state.windowLimit,
    getScrollElement,
    deferAutomaticPagination: automaticFill.defer,
    readAhead: !latestAtTop,
  });
  useRetryAfterPageWithoutRows(settledRoomPage, roomRowsRef, paginator.retryPagination);
  const { scrollToItem, scrollToElement, cancelRowJump } = useTimelineRowJumps({
    paginator,
    activeRangeRef,
    virtualizerRef,
    roomLeadingOffsetRef,
    rows: { getScrollElement, getRowElement: getRoomRowElement, roomRowsRef },
  });

  const { divider: unreadRow, firstSourceQuiet } = useMemo(() => {
    void rowDataRevision;
    return roomUnreadBoundary(
      loadedRoomEntries,
      roomProjection,
      membershipFolds.view,
      latestAtTop ? undefined : readUptoAbsoluteIndex,
      isRowHidden,
      room
    );
  }, [
    isRowHidden,
    latestAtTop,
    loadedRoomEntries,
    membershipFolds.view,
    readUptoAbsoluteIndex,
    room,
    roomProjection,
    rowDataRevision,
  ]);
  const readId = state.unreadInfo?.readUptoEventId;
  const readRowIndex = readId
    ? (roomProjection.foldedRows.get(readId) ??
      roomRows.findIndex((event) => event.getId() === readId))
    : -1;
  const readBreak = membershipFolds.view.breaks.get(roomRows[readRowIndex]?.getId() ?? '')?.fold;
  // Keep an ordinary read anchor; when quiet folding moves the boundary, both jumps use its row.
  const drawnUnreadIndex =
    firstSourceQuiet || (readBreak && 'runs' in readBreak) || readRowIndex === -1
      ? unreadRow?.index
      : undefined;
  const unreadAnchorRowIndex = drawnUnreadIndex ?? (readRowIndex < 0 ? undefined : readRowIndex);
  const { endMarkerOpening } = useRoomFocusScrollController({
    ...timelineFocusBase(env, room, scroll, list, feature),
    focusItem: state.focusItem,
    latestAtTopRef,
    cancelRowJump,
    retryPagination: paginator.retryPagination,
    scrollToElement,
    scrollToItem,
    setAtBottom: state.setAtBottom,
    setFocusItem: state.setFocusItem,
    suppressFocusPaginationRef,
    threadFilteredEvents: roomRows,
    threadFilteredEventsRef: roomRowsRef,
    foldedRows: roomProjection.foldedRows,
    timelineAtLiveEnd,
    unreadInfo: state.unreadInfo,
    unreadScrollAnchorIndex: isSameRoomViewSwitch ? undefined : unreadAnchorRowIndex,
  });

  const {
    handleJumpToLatest,
    handleJumpToLatestTap,
    handleJumpToUnread: jumpToReadAnchor,
    handleOpenReply,
    handleMarkAsRead,
  } = useTimelineNavReceipts(env, room, scroll, state.setFocusItem, {
    clearHoldOffset: list.clearHoldOffset,
    eventId,
    setTimeline: state.setTimeline,
    atBottom: state.atBottom,
    atBottomRef: state.atBottomRef,
    atLiveEndRef,
    latestAtTop,
    handleOpenEvent: state.handleOpenEvent,
    readUptoEventIdRef: state.readUptoEventIdRef,
    readsMainTimeline: !compactCards,
    setAtBottom: state.setAtBottom,
    classicRows: state.classicRows,
    timelineAtLiveEnd,
    unreadInfo: state.unreadInfo,
  });
  const handleJumpToUnread = () => {
    if (drawnUnreadIndex !== undefined) {
      state.setFocusItem(undefined);
      cancelRowJump();
      scrollToItem(drawnUnreadIndex, { behavior: 'instant', align: 'start' });
    } else jumpToReadAnchor();
  };
  const markRoomAsRead = useMarkRoomAsRead(handleMarkAsRead, state.setUnreadInfo);

  const followOwnSend = useCallback(() => {
    if (compactViewRequested) return;
    bottomFollow.arm('own-send');
    if (!atLiveEndRef.current) return handleJumpToLatest();
    requestBottomPin(state.scrollToBottomRef);
  }, [
    atLiveEndRef,
    bottomFollow,
    compactViewRequested,
    handleJumpToLatest,
    state.scrollToBottomRef,
  ]);

  const opensAtLatest =
    !eventId &&
    !threadReturnPlace &&
    (latestAtTop ||
      !(
        state.unreadInfo?.scrollTo &&
        state.unreadInfo.inLiveTimeline &&
        unreadAnchorRowIndex !== undefined
      ));
  // Automatic fill calls this after the hidden rows are mounted and measured.
  function settleInitialGeometry() {
    if (
      !chronologicalRoom ||
      opensAtLatest ||
      !timelineAtLiveEnd ||
      eventId ||
      threadReturnPlace ||
      isSameRoomViewSwitch ||
      state.focusItem?.scrollTo ||
      readerScrolledRef.current.value
    )
      return false;
    const root = getScrollElement();
    if (!root) return false;
    const divider = unreadMarkerNodeRef.current;
    const endMarkerAlignment = () => {
      endMarkerOpening();
      cancelRowJump();
    };
    if (
      hasOlderRoomHistory &&
      root.clientHeight > 0 &&
      root.scrollHeight <= root.clientHeight &&
      root.contains(divider)
    ) {
      // The marker and latest are both visible. Transfer to the live-end owner before
      // the older page (possibly including the room intro) gives this viewport a scroll range.
      endMarkerAlignment();
      requestBottomPin(state.scrollToBottomRef, false, { followGrowth: true });
      return false;
    }
    // Preserve Classic's pre-reveal correction when the list is already scrollable.
    return showThreadRepliesInRoom && settleShortUnreadOpening(root, divider, endMarkerAlignment);
  }
  // Publish live viewport operations to RoomSurface's persistent data controllers.
  state.atLiveEndRef.current = timelineAtLiveEnd;
  state.opensAtLatestRef.current = isSameRoomViewSwitch || opensAtLatest;
  state.roomRowsRef.current = roomRows;
  state.foldedRowsRef.current = roomProjection.foldedRows;
  state.viewportApiRef.current = {
    scrollToItem,
    scrollToElement,
    followOwnSend,
    isFollowing: bottomFollow.isFollowing,
  };
  useLayoutEffect(
    () => () => {
      state.viewportApiRef.current = null;
    },
    [state.viewportApiRef]
  );

  const returnRowIndex = threadReturnPlace
    ? (roomProjection.foldedRows.get(threadReturnPlace.eventId) ??
      roomRows.findIndex((e) => e.getId() === threadReturnPlace.eventId))
    : -1;
  useLayoutEffect(() => {
    if (!threadReturnPlace || returnRowIndex === -1 || returnedRef.current) return;
    returnedRef.current = true;
    setFocusItem({
      eventId: threadReturnPlace.eventId,
      index: returnRowIndex,
      scrollTo: true,
      highlight: false,
      offset: threadReturnPlace.offset,
      preserveFold: threadReturnPlace.preserveFold,
    });
  }, [returnRowIndex, returnedRef, setFocusItem, threadReturnPlace]);

  useTimelineLiveEnd({
    ...timelineLiveEndBase(mx, scroll, list),
    roomId: room.roomId,
    surface: roomSurfaceShown ? 'room' : undefined,
    itemCount,
    opensAtLatest,
    sameRoomOpensAtLatest: !eventId,
    latestAtTop,
    committedView: state.committedView,
    viewStateRef: state.liveEndViewStateRef,
    focusItem: state.focusItem,
    matchesReply: state.classicRows
      ? undefined
      : (id) => {
          const reply = room.findEventById(id);
          return !!reply && (!reply.threadRootId || reply.threadRootId === id);
        },
    atLiveEndRef,
  });

  const showJumpToUnread =
    !latestAtTop &&
    offersJumpToUnread({ unreadInfo: state.unreadInfo, roomUnread, unreadMarkerShown });
  const roomIntro =
    showRoomIntro &&
    (compactCards ? <CompactRoomWithoutThreads room={room} /> : <RoomIntro room={room} />);
  const backHeadroomPx =
    !latestAtTop && readerScrolledRef.current.value
      ? (virtualizer.measurementsCache[
          Math.min(THREAD_BACK_AUTO_PAGINATE_TRIGGER_ROWS, itemCount - 1)
        ]?.start ?? 0)
      : 0;
  const topSentinelStyle =
    heldLayout.holdOffset !== 0 || backHeadroomPx > 1
      ? {
          ...listTopSentinelStyle,
          ...(heldLayout.holdOffset !== 0
            ? { insetBlockStart: -heldLayout.holdOffset }
            : undefined),
          ...(backHeadroomPx > 1 ? { height: backHeadroomPx } : undefined),
        }
      : listTopSentinelStyle;
  const backSentinel = showRoomBackSentinel && (
    <div ref={paginator.observeBackAnchor} style={latestAtTop ? { height: 1 } : topSentinelStyle} />
  );
  const frontSentinel = showRoomFrontSentinel && (
    <div
      ref={paginator.observeFrontAnchor}
      style={latestAtTop ? listTopSentinelStyle : { height: 1 }}
    />
  );

  const openFoldedReplyThread = showThreadRepliesInRoom ? state.openThread : undefined;
  const messageData = useMemo(
    () => ({
      threadRecordMap: threadIndex.threadRecordMap,
      approvalTimeline,
      readHistoricalActivity,
      handleOpenReply,
      openFoldedReplyThread,
    }),
    [
      threadIndex.threadRecordMap,
      approvalTimeline,
      readHistoricalActivity,
      handleOpenReply,
      openFoldedReplyThread,
    ]
  );

  const sanitizeOptions = useBodySanitizeOptions();
  const makeFindEntries = useCallback(() => {
    void rowDataRevision;
    if (!findSearching) return [];
    return timelineFindEntries({
      events: roomRows,
      hasContentAfter: hasContentAfterRoomRow,
      readHistoricalActivity,
      isSkipped: (event) =>
        isHiddenBeforeFolding(event) || hiddenCanvasIds.has(event.getId() ?? ''),
      membershipFolds: membershipFolds.view,
      roomFor: () => room,
      timelineSetFor: timelineSetForRow,
      voiceEchoes: voiceTranscripts.byVoiceId,
      alwaysShowSender: settings.messageLayout === MessageLayout.Compact,
      chronologicalRoom,
      sanitizeOptions,
      canvasTitlesFor,
      unreadDividerId: unreadRow?.id,
    });
  }, [
    canvasTitlesFor,
    chronologicalRoom,
    findSearching,
    timelineSetForRow,
    isHiddenBeforeFolding,
    hiddenCanvasIds,
    hasContentAfterRoomRow,
    membershipFolds.view,
    room,
    roomRows,
    readHistoricalActivity,
    rowDataRevision,
    sanitizeOptions,
    settings.messageLayout,
    voiceTranscripts.byVoiceId,
    unreadRow?.id,
  ]);
  const find = useTimelineFind({
    scopeKey: findScopeKey,
    findEnabled: state.timelineFindEnabled,
    passiveHighlightTerms: state.overviewHighlightTerms,
    containerRef: state.defaultFindPaneRef,
    paneRef: props.findPaneRef,
    priority: 1,
    scrollRef,
    makeEntries: makeFindEntries,
    events: loadedRoomRows,
    timelineSetFor: timelineSetForRow,
    mx,
    encrypted: !!room.hasEncryptionStateEvent?.(),
    onDecrypted: repaintDecrypted,
    onSearchActivity: setFindSearching,
    onRevealEvent: setFindResultId,
    scrollToEvent: (id) => {
      const index = roomRows.findIndex((event) => event.getId() === id);
      if (index < 0) return false;
      bottomFollow.disarm();
      return scrollToItem(index, { align: 'center' });
    },
    older: {
      hasMore: hasOlderRoomHistory,
      pending: state.roomPaginatingBackRef.current,
      load: () => state.paginateRoom(true),
    },
  });

  return (
    <TimelineViewport
      find={find}
      env={env}
      room={room}
      containerStyle={state.roomStyle}
      justifyContent={compactCards || latestAtTop ? 'Start' : 'End'}
      latestAtTop={latestAtTop}
      filterBar={state.filterBar}
      topActions={
        showJumpToUnread && (
          <TopActions>
            <UnreadActions onJumpToUnread={handleJumpToUnread} onMarkAsRead={markRoomAsRead} />
          </TopActions>
        )
      }
      contentBottom={
        latestAtTop ? (
          <>
            {roomIntro}
            {backSentinel}
          </>
        ) : (
          frontSentinel
        )
      }
      topSentinel={latestAtTop ? frontSentinel : backSentinel}
      scroll={scroll}
      list={list}
      hideRows={automaticFill.hideInitialRows}
      chronologicalRoom={chronologicalRoom}
      virtualInnerTestId="room-virtual-inner"
      imageSlideSource={imageSlideSource}
      feature={feature}
      runErrorReceiptEvents={runErrorReceiptEvents}
      canvasPlacement={canvasPlacement}
      atBottom={state.atBottom}
      onJumpToLatest={handleJumpToLatestTap}
      tiles={{
        hiddenCanvasIds,
        roomIntroNode: hasRoomLeadingTile ? (
          <>
            {roomIntro}
            {leadingPinRows}
          </>
        ) : undefined,
        roomWindowRows,
        renderEvent,
        renderAfterRoomRow,
        hasContentAfterRoomRow,
        roomRowEntries: roomProjection.entries,
        windowStart: activeTimelineRange.start,
        unreadDividerId: unreadRow?.id,
        timelineSet: rowTimelineSet,
        focusItem: state.focusItem,
        // Use the row renderer's hide hook so the loaded window keeps its paging indices.
        isHiddenByPlugin: isHiddenByThreadIgnore,
        replyPolicy,
        messageData,
        rowDataRevision,
        membershipFolds,
        unreadMarkerRef: attachUnreadMarker,
      }}
    />
  );
}
