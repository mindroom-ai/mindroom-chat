import { useRoomRootSubmissionHydration } from './useRoomRootSubmissionHydration';
import {
  editableSubmissionCaptions,
  projectSubmissionEvidence,
  submissionMemberTimeline,
  submissionSlideMembers,
  useSubmissionAnchorMeasurements,
  useSubmissionMessageGroups,
} from './submissionMessageGroups';
import { readSubmissionMarker } from '../matrix/protocol/submission';
import { hasOwnTerminalStreamMetadata } from '../matrix/protocol/aiRun';
import { useTimelineFind } from './find/useTimelineFind';
import { timelineFindEntries } from './find/timelineFindEntries';
import { MessageLayout } from '../preferences/settings';
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
  type MouseEvent,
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
import { useRoomFocusScrollController } from './roomFocusScrollController';
import { useTimelineLiveEnd } from './timelineLiveEnd';
import { useRoomAutomaticFill } from './roomAutomaticFill';
import {
  useThreadApprovalRowMeasurements,
  useThreadApprovalTimeline,
} from '../approvals/useThreadApprovalTimeline';
import { useVoiceTranscriptPlan } from '../messages/voiceTranscripts';
import { usePasteAttachmentPlan } from '../messages/pasteAttachments';
import { useWorkflowRunShelfPlan } from '../messages/workflow-run/workflowRunShelves';
import { hasGroupRenderers } from '../plugins/messageRenderers';
import { usePluginClientConfig } from '../plugins/pluginConfig';
import {
  collectRoomSilentWakeBreaks,
  isSilentScheduledWake,
  usePluginGroupAnchorMeasurements,
  usePluginGroupPlan,
} from './pluginMessageGroups';
import { isSilentScheduledEvent } from '../matrix/protocol/silentScheduleRun';
import { isTimelineAtLiveEnd } from '../event-store/timeline/timelineScrollUtils';
import { getHistoryReplies } from '../event-store/timeline/classicHistoryReplies';
import { THREAD_BACK_AUTO_PAGINATE_TRIGGER_ROWS } from '../event-store/cache/preloadSettings';
import { getKnownThreadReplyCount } from '../event-store/threads/threadRecord';
import { createRoomSubmissionMemberLookup } from '../event-store/threads/submissionGroups';
import { hasIndependentThreadControls } from '../event-store/threads/threadRecordOverview';
import { isThreadReplyEvent } from '../event-store/threads/threadUtils';
import { classicRepliesForReceipt, sentBefore } from './roomTimelineClassicRows';
import { isIgnoredFilterActive } from '../event-store/threads/roomThreadOverviewModel';
import { useViewScopedFlag, useViewScopedState } from './roomTimelineViewScope';
import { isNearLatestEnd, useLatestPinAsked, useTimelineRowJumps } from './roomTimelineScroll';
import {
  useRetryAfterPageWithoutRows,
  useRoomWindowPaginator,
  useWindowHoldsWholeFolds,
  useWindowKeepsNewestRow,
} from './roomTimelinePaginationWindow';
import {
  offersJumpToUnread,
  UnreadActions,
  useMarkRoomAsRead,
  useRoomTimelineUnread,
  useShownInScrollArea,
} from './roomTimelineUnread';
import { loadedRangeOfRows, rowIndexOfLoaded, type RenderedRoomRows } from './membershipFolds';
import {
  NO_RENDERED_ROOM_ROWS,
  forgetFormedFoldHeights,
  useMembershipFoldRowSizes,
  useMembershipFolds,
  useRoomRowWindow,
} from './useMembershipFolds';
import { useToolCallsShown } from '../messages/toolCallVisibility';
import { isTimelineRowHidden, pasteFileOwnsRow, timelineRowSizing } from './roomTimelineRows';
import { columnWrapCharsForWidth } from './timelineRowEstimate';
import type { Timeline } from '../event-store/timeline/timelinePagination';
import { ExpandAllLine, listTopSentinelStyle } from './RoomTimelineOverlays';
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
  getLatestMessageContent(event, getEditedEvent(event.getId() ?? '', event, undefined)) as Record<
    string,
    unknown
  >;

export function RoomRowsTimeline({
  props,
  state,
}: {
  props: RoomTimelineProps;
  state: RoomSurfaceState;
}) {
  const { room, eventId, viewMode } = props;
  const { env, threadIndex, windowState, latestAtTop, compactCards, trusted } = state;
  const { mx, alive, phone, ignoredUsersSet, settings } = env;
  const compactViewRequested = viewMode === 'compact';
  const showThreadRepliesInRoom = viewMode === 'classic';
  const { loadedWindowRows } = state;
  const loadedWindowRowsRef = useLatestRef(loadedWindowRows);
  const {
    threadFilteredEvents: loadedRoomRows,
    threadFilteredEventEntries: loadedRoomEntries,
    overviewTransportEvents,
    readUptoAbsoluteIndex,
    activeTimelineRange: stateRange,
    naturalHiddenThreadRootIds,
  } = windowState;
  const isHiddenByThreadIgnoreId = useCallback(
    (id: string) => naturalHiddenThreadRootIds.has(id),
    [naturalHiddenThreadRootIds]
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
  const { scrollRef, scrollElement, getScrollElement, latestAtTopRef } = scroll;
  const unreadMarkerShown = useShownInScrollArea(unreadMarker, scrollElement);
  const readerScrolledRef = useViewScopedFlag(viewKey);

  const submissionChildrenRef = useRef<readonly MatrixEvent[]>([]);
  const feature = useTimelineMessageFeature({
    room,
    forkTargetRoom: props.forkTargetRoom?.roomId !== room.roomId ? props.forkTargetRoom : undefined,
    editor: props.editor,
    scrollRef,
    showThreadRepliesInRoom,
    submissionChildrenRef,
    messageLayout: settings.messageLayout,
    messageSpacing: settings.messageSpacing,
    hideActivity: settings.hideActivity,
    expansionState: state.expansionState,
  });

  const revealedIdsRef = useRef(new Set<string>());
  const focusEventId = state.focusItem?.eventId;
  if (eventId) revealedIdsRef.current.add(eventId);
  if (focusEventId) revealedIdsRef.current.add(focusEventId);

  const rowTimelineSet = room.getUnfilteredTimelineSet();
  const { setTimeline } = state;
  const groupRenderersEnabled = hasGroupRenderers(usePluginClientConfig());
  const wasGroupingRef = useRef(groupRenderersEnabled);
  useEffect(() => {
    const wasGrouping = wasGroupingRef.current;
    wasGroupingRef.current = groupRenderersEnabled;
    // A wake may have decrypted while this listener was off.
    if (groupRenderersEnabled && !wasGrouping) setTimeline((timeline) => ({ ...timeline }));
    // Mounted rows repaint on decryption, but a wake can decrypt offscreen and leave the projection.
    const onDecrypted = (event: MatrixEvent) => {
      const id = event.getId();
      if (!id || event.getRoomId() !== room.roomId) return;
      const { threadRootId } = event;
      if (
        readSubmissionMarker(event) ||
        (showThreadRepliesInRoom && isThreadReplyEvent(id, threadRootId))
      )
        repaintDecrypted();
      if (!groupRenderersEnabled) return;
      if (!showThreadRepliesInRoom && isThreadReplyEvent(id, threadRootId)) return;
      if (!isSilentScheduledWake(event, room)) return;
      if (
        rowTimelineSet.findEventById(id) === event ||
        (showThreadRepliesInRoom &&
          ((!!threadRootId && room.getThread?.(threadRootId)?.findEventById(id) === event) ||
            room.findEventById?.(id) === event ||
            getHistoryReplies(linkedTimelinesRef.current).includes(event)))
      ) {
        setTimeline((timeline) => ({ ...timeline }));
      }
    };
    // An unopened thread can apply a finish to a reply without adding an edit to its timeline.
    const onReplaced = (event: MatrixEvent) => {
      const edit = event.replacingEvent();
      if (
        edit &&
        loadedWindowRowsRef.current.includes(event) &&
        hasOwnTerminalStreamMetadata(edit.getContent())
      )
        repaintDecrypted();
    };
    mx.on(MatrixEventEvent.Decrypted, onDecrypted);
    if (showThreadRepliesInRoom) mx.on(MatrixEventEvent.Replaced, onReplaced);
    return () => {
      mx.removeListener(MatrixEventEvent.Decrypted, onDecrypted);
      if (showThreadRepliesInRoom) mx.removeListener(MatrixEventEvent.Replaced, onReplaced);
    };
  }, [
    groupRenderersEnabled,
    linkedTimelinesRef,
    loadedWindowRowsRef,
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
  const { threadReplyCountMap } = threadIndex;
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
        redactedThreadRootRoom: showThreadRepliesInRoom ? undefined : room,
      }),
    [
      approvalTimeline,
      voiceTranscripts,
      ignoredUsersSet,
      isHiddenByThreadIgnore,
      room,
      settings.showHiddenEvents,
      showThreadRepliesInRoom,
    ]
  );

  const retained = useMemo(() => getHistoryReplies(linkedTimelines), [linkedTimelines]);
  const hydrationWindow = useMemo(() => {
    void rowDataRevision; // An in-place SDK event update can change row visibility.
    return state.loadedWindowRows.filter((event) => !isHiddenWithoutPastes(event));
  }, [state.loadedWindowRows, isHiddenWithoutPastes, rowDataRevision]);
  const { rootChildren, cachedAnnotations } = useRoomRootSubmissionHydration({
    engine: env.engine,
    sessionId: env.sessionId,
    room,
    windowEvents: hydrationWindow,
    retained,
    revision: rowDataRevision,
    enabled: !compactViewRequested,
    fetchMissing: !showThreadRepliesInRoom,
  });
  const detachedBefore = showThreadRepliesInRoom ? sentBefore : undefined;
  const { normalThreadRecordMap, pinnedEventIds } = threadIndex;
  const hasOwnOverviewControls = useCallback(
    (id: string) =>
      pinnedEventIds.includes(id) || hasIndependentThreadControls(normalThreadRecordMap.get(id)),
    [normalThreadRecordMap, pinnedEventIds]
  );
  const submissionEvidence = useMemo(() => {
    if (!overviewTransportEvents)
      return projectSubmissionEvidence(loadedRoomRows, rootChildren, detachedBefore);
    // A filtered overview can show the opening without listing each part as a root.
    const selected = new Set(loadedRoomRows.map((event) => event.getId()));
    const available = new Set(overviewTransportEvents.map((event) => event.getId()));
    const membersFor = createRoomSubmissionMemberLookup(room);
    const peers = loadedRoomRows
      .flatMap((event) => membersFor(event) ?? [])
      .filter((member) => {
        const id = member.getId()!;
        return available.has(id) && !selected.has(id) && !hasOwnOverviewControls(id);
      });
    const transport = projectSubmissionEvidence(
      overviewTransportEvents,
      rootChildren,
      detachedBefore
    );
    return {
      ...projectSubmissionEvidence(loadedRoomRows, [...rootChildren, ...peers], detachedBefore),
      transportEvents: transport.events,
    };
  }, [
    loadedRoomRows,
    overviewTransportEvents,
    rootChildren,
    detachedBefore,
    room,
    hasOwnOverviewControls,
  ]);
  const { pasteAttachments, isHiddenBeforeFolding } = usePasteAttachmentPlan({
    events: submissionEvidence.events,
    // Unlike thread row content, this getter has no revision for in-place SDK changes.
    getContent: (event) => getRoomRowContent(event),
    isHidden: isHiddenWithoutPastes,
    keepFile: pasteFileOwnsRow({
      pinnedIds: revealedIdsRef.current,
      forksByPoint: feature.forksByPoint,
      threadBadges: showThreadRepliesInRoom ? undefined : threadIndex.threadRecordMap,
      timelineSetFor: timelineSetForRow,
    }),
  });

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
  const returnEventId = threadReturnPlace?.eventId;
  const membershipPinnedIds = useMemo(() => {
    for (const id of [eventId, focusEventId, returnEventId]) {
      if (id) membershipRevealedRef.current.add(id);
    }
    return membershipRevealedRef.current.size === 0
      ? EMPTY_IDS
      : new Set(membershipRevealedRef.current);
  }, [eventId, focusEventId, returnEventId]);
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
    membershipPinnedIds,
    findResultId,
    showThreadRepliesInRoom,
    threadIndex.threadRecordMap,
    latestAtTop,
    readUptoAbsoluteIndex,
  ]);
  const workflowRunShelves = useWorkflowRunShelfPlan(shelfRows, !findSearching);
  const membershipFolds = useMembershipFolds({
    mx,
    roomId: room.roomId,
    enabled: true,
    events: loadedRoomRows,
    entries: loadedRoomEntries,
    isSkipped: isHiddenBeforeFolding,
    pinnedIds: membershipPinnedIds,
    openState: state.membershipOpenState,
  });
  const collectBreakBeforeEventIds = useCallback(() => {
    void rowDataRevision;
    return collectRoomSilentWakeBreaks(
      linkedTimelines,
      room,
      loadedWindowRows,
      showThreadRepliesInRoom
    );
  }, [linkedTimelines, loadedWindowRows, room, rowDataRevision, showThreadRepliesInRoom]);
  const hasRoomThreadReplies = useCallback(
    (id: string) =>
      (threadReplyCountMap.get(id) ?? 0) > 0 ||
      (room.getThread(id)?.length ?? 0) > 0 ||
      hasThreadReplies(threadIndex.threadRecordMap.get(id)),
    [threadReplyCountMap, room, threadIndex.threadRecordMap]
  );
  const pluginGroups = usePluginGroupPlan(
    useMemo(
      () => ({
        ...shelfRows,
        approvalTimeline,
        voiceTranscripts,
        pasteAttachments,
        workflowRunShelves,
        forksByPoint: feature.forksByPoint,
        editingEventId: feature.editingEventId,
        isFoldBreak: (id: string) => membershipFolds.view.breaks.get(id)?.open === false,
        hasThreadReplies: hasRoomThreadReplies,
      }),
      [
        shelfRows,
        approvalTimeline,
        voiceTranscripts,
        pasteAttachments,
        workflowRunShelves,
        feature.forksByPoint,
        feature.editingEventId,
        membershipFolds.view,
        hasRoomThreadReplies,
      ]
    ),
    !findSearching && !latestAtTop,
    collectBreakBeforeEventIds
  );
  const membershipFoldsRef = useLatestRef(membershipFolds.view);
  const renderedRoomRowsRef = useRef<RenderedRoomRows>(NO_RENDERED_ROOM_ROWS);
  forgetFormedFoldHeights(renderedRoomRowsRef.current, membershipFolds.view);
  const roomProjection = membershipFolds.rows;
  const roomProjectionRef = useLatestRef(roomProjection);
  const roomRows = roomProjection.rows;
  const roomRowsRef = useLatestRef(roomRows);
  const { rowRange: activeTimelineRange, loadedRange } = useRoomRowWindow(
    roomProjection,
    stateRange
  );
  const activeRangeRef = useLatestRef(activeTimelineRange);
  const loadedRangeOfRef = useRef((rowRange: Timeline['range']) =>
    loadedRangeOfRows(roomProjectionRef.current, rowRange)
  );
  const roomWindowRows = useMemo(
    () => roomRows.slice(activeTimelineRange.start, activeTimelineRange.end),
    [activeTimelineRange.end, activeTimelineRange.start, roomRows]
  );
  const ownsThread = useCallback(
    (event: MatrixEvent) => {
      const id = event.getId();
      if (!id || (event.threadRootId && event.threadRootId !== id)) return false;
      return (
        (getKnownThreadReplyCount(event) ?? 0) > 0 ||
        hasRoomThreadReplies(id) ||
        (!!overviewTransportEvents && hasOwnOverviewControls(id))
      );
    },
    [hasRoomThreadReplies, hasOwnOverviewControls, overviewTransportEvents]
  );
  const submissionGroups = useSubmissionMessageGroups(
    useMemo(
      () => ({
        ...submissionEvidence,
        windowEvents: roomWindowRows,
        ownsThread,
        pasteAttachments,
        viewerId,
        getContent: getRoomRowContent,
        revision: rowDataRevision,
        unavailable: (event: MatrixEvent) => {
          const id = event.getId() ?? '';
          return (
            isHiddenWithoutPastes(event) ||
            membershipFolds.view.breaks.get(id)?.open === false ||
            !!pluginGroups?.hiddenEventIds.has(id) ||
            workflowRunShelves.hiddenEventIds.has(id)
          );
        },
      }),
      [
        submissionEvidence,
        roomWindowRows,
        ownsThread,
        pasteAttachments,
        viewerId,
        rowDataRevision,
        isHiddenWithoutPastes,
        membershipFolds.view,
        pluginGroups,
        workflowRunShelves.hiddenEventIds,
      ]
    )
  );
  submissionChildrenRef.current = editableSubmissionCaptions(submissionGroups);
  const groupedTailIds = useMemo(
    () => new Set([...(pluginGroups?.hiddenEventIds ?? []), ...submissionGroups.hiddenEventIds]),
    [pluginGroups, submissionGroups]
  );
  const getImageSlides = useTimelineImageSlides({
    mx,
    room,
    events: loadedRoomRows,
    rowTimelineSet,
    isHiddenByPlugin: isHiddenByThreadIgnore,
    ignoredUsersSet,
    expandMembers: submissionSlideMembers(submissionGroups),
  });
  useWindowHoldsWholeFolds({
    timeline: state.timeline,
    roomWindow: !threadIndex.roomThreadFilterActive,
    stateRange,
    loadedRange,
    setTimeline: state.setTimeline,
  });
  useWindowKeepsNewestRow({
    activeTimelineRange: loadedRange,
    eventId,
    roomRowCount: loadedRoomRows.length,
    setTimeline: state.setTimeline,
  });
  const timelineAtLiveEnd = isTimelineAtLiveEnd({
    threadId: undefined,
    liveTimelineLinked: state.liveTimelineLinked,
    rangeAtEnd: activeTimelineRange.end >= roomRows.length,
    canPaginateThreadFront: false,
    threadTailLoaded: false,
  });
  const atLiveEndRef = useLatestRef(timelineAtLiveEnd);

  const automaticFill = useRoomAutomaticFill({
    viewKey,
    enabled: roomSurfaceShown && !eventId && !latestAtTop && !isSameRoomViewSwitch,
    latestEventId: loadedRoomRows[loadedRoomRows.length - 1]?.getId(),
    contentKey: `${loadedRange.start}:${loadedRange.end}:${loadedRoomRows.length}`,
    getScrollElement,
    isPaginating: () => state.roomPaginatingBackRef.current,
  });

  // Read live SDK tokens directly so an empty back-page updates showRoomIntro on this render.
  const canPaginateRoomBack =
    typeof firstRoomTimelineRef.current?.getPaginationToken(Direction.Backward) === 'string';
  const canPaginateRoomFront =
    typeof lastRoomTimelineRef.current?.getPaginationToken(Direction.Forward) === 'string';
  const showRoomIntro =
    state.liveTimelineLinked &&
    activeTimelineRange.start === 0 &&
    !canPaginateRoomBack &&
    !state.roomHasMoreCachedBack;
  const hasRoomLeadingIntro = showRoomIntro && !latestAtTop;
  const hasRoomLeadingTile = !latestAtTop && (hasRoomLeadingIntro || roomWindowRows.length > 0);
  const roomLeadingOffset = hasRoomLeadingTile ? 1 : 0;
  const roomLeadingOffsetRef = useLatestRef(roomLeadingOffset);
  const itemCount = roomWindowRows.length + roomLeadingOffset;
  const showRoomBackSentinel =
    activeTimelineRange.start > 0 || canPaginateRoomBack || state.roomHasMoreCachedBack;
  const showRoomFrontSentinel = activeTimelineRange.end < roomRows.length || canPaginateRoomFront;
  const [showToolCalls] = useToolCallsShown(room.roomId);
  const coarsePointer =
    phone || (typeof window !== 'undefined' && !!window.matchMedia?.('(pointer: coarse)')?.matches);
  const wrapChars = columnWrapCharsForWidth(scrollElement?.clientWidth || (phone ? 390 : 960));
  const { estimateSize, getItemKey } = useMemo(() => {
    // The estimates read live refs; a change to their inputs still invalidates cached estimates.
    void roomRows;
    void threadIndex.threadRecordMap;
    void membershipFolds.view;
    void rowDataRevision;
    return timelineRowSizing({
      inlinePastesByCaption: pasteAttachments.byCaption,
      submissionGroups,
      compactLayout: env.compactLayout,
      showThreadRepliesInRoom,
      hasRoomIntro: hasRoomLeadingTile,
      roomWindowRows,
      windowStart: activeTimelineRange.start,
      roomRowsRef,
      activeRangeRef,
      threadRecordMapRef,
      membershipFoldsRef,
      hiddenIds: groupedTailIds,
      renderedRoomRowsRef,
      wrapChars,
      coarsePointer,
      timelineSet: rowTimelineSet,
      showToolCalls,
      expandAll: feature.expandAll,
      longTextCacheOwner: mx,
      urlPreviewCacheOwner: feature.showUrlPreview ? mx : undefined,
      matchMessageLink: feature.matchMessageLink,
    });
  }, [
    activeRangeRef,
    activeTimelineRange.start,
    coarsePointer,
    env.compactLayout,
    feature.expandAll,
    feature.matchMessageLink,
    feature.showUrlPreview,
    hasRoomLeadingTile,
    membershipFolds.view,
    membershipFoldsRef,
    mx,
    pasteAttachments.byCaption,
    submissionGroups,
    groupedTailIds,
    rowDataRevision,
    roomRows,
    roomRowsRef,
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
    return !!scrollArea && !isNearLatestEnd(scrollArea, true);
  }, [getScrollElement]);
  const latestPinAsked = useLatestPinAsked(state.scrollToBottomRef);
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
  useThreadApprovalRowMeasurements(
    virtualizer,
    roomWindowRows,
    groupedTailIds ?? EMPTY_IDS,
    estimateSize,
    roomLeadingOffset
  );
  usePluginGroupAnchorMeasurements(
    virtualizer,
    roomWindowRows,
    pluginGroups,
    groupedTailIds ?? EMPTY_IDS,
    estimateSize,
    roomLeadingOffset
  );
  useSubmissionAnchorMeasurements(
    virtualizer,
    roomWindowRows,
    submissionGroups,
    estimateSize,
    roomLeadingOffset
  );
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
  const { scrollToItem, scrollToElement } = useTimelineRowJumps({
    paginatorScrollToItem: paginator.scrollToItem,
    paginatorScrollToElement: paginator.scrollToElement,
    activeRangeRef,
    virtualizerRef,
    roomLeadingOffsetRef,
    rows: { getScrollElement, getRowElement: getRoomRowElement, roomRowsRef },
  });

  useRoomFocusScrollController({
    ...timelineFocusBase(env, room, scroll, list, feature),
    focusItem: state.focusItem,
    latestAtTopRef,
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
    unreadScrollAnchorIndex:
      isSameRoomViewSwitch || windowState.unreadScrollAnchorIndex === undefined
        ? undefined
        : rowIndexOfLoaded(roomProjection, windowState.unreadScrollAnchorIndex),
  });

  const classicRowsPlaced = showThreadRepliesInRoom && !automaticFill.hideInitialRows;
  const readClassicRows = useMemo(() => {
    void rowDataRevision; // A reply may have decrypted or finished streaming in place.
    if (!classicRowsPlaced) return undefined;
    return () =>
      classicRepliesForReceipt(room, loadedWindowRows, submissionGroups, getScrollElement());
  }, [
    classicRowsPlaced,
    getScrollElement,
    loadedWindowRows,
    room,
    rowDataRevision,
    submissionGroups,
  ]);
  const {
    handleJumpToLatest,
    handleJumpToLatestTap,
    handleJumpToUnread,
    handleOpenReply,
    handleMarkAsRead,
    isViewportAtBottomNow,
  } = useTimelineNavReceipts(env, room, scroll, state.setFocusItem, {
    clearHoldOffset: list.clearHoldOffset,
    eventId,
    prefetchDepth: state.windowLimit,
    setTimeline: state.setTimeline,
    showThreadRepliesInRoom,
    atBottom: state.atBottom,
    atBottomRef: state.atBottomRef,
    atLiveEndRef,
    latestAtTop,
    handleOpenEvent: state.handleOpenEvent,
    readUptoEventIdRef: state.readUptoEventIdRef,
    readsMainTimeline: !compactCards,
    setAtBottom: state.setAtBottom,
    classicRows: readClassicRows,
    timelineAtLiveEnd,
    unreadInfo: state.unreadInfo,
  });
  const markRoomAsRead = useMarkRoomAsRead(handleMarkAsRead, state.setUnreadInfo);

  const followOwnSend = useCallback(() => {
    if (compactViewRequested) return;
    if (!atLiveEndRef.current) return handleJumpToLatest();
    state.scrollToBottomRef.current = {
      count: state.scrollToBottomRef.current.count + 1,
      smooth: false,
    };
  }, [atLiveEndRef, compactViewRequested, handleJumpToLatest, state.scrollToBottomRef]);

  const opensAtLatest =
    !eventId &&
    !threadReturnPlace &&
    (latestAtTop ||
      !(
        state.unreadInfo?.scrollTo &&
        state.unreadInfo.inLiveTimeline &&
        windowState.unreadScrollAnchorIndex !== undefined
      ));
  // Publish live viewport operations to RoomSurface's persistent data controllers.
  state.atLiveEndRef.current = timelineAtLiveEnd;
  state.opensAtLatestRef.current = isSameRoomViewSwitch || opensAtLatest;
  state.loadedRangeRef.current = loadedRange;
  state.roomRowsRef.current = roomRows;
  state.foldedRowsRef.current = roomProjection.foldedRows;
  state.viewportApiRef.current = {
    scrollToItem,
    scrollToElement,
    followOwnSend,
    resolveEventId: (id) => submissionGroups.anchorByMember.get(id) ?? id,
  };
  useLayoutEffect(
    () => () => {
      state.viewportApiRef.current = null;
    },
    [state.viewportApiRef]
  );

  const returnRowIndex = threadReturnPlace
    ? roomRows.findIndex((e) => e.getId() === threadReturnPlace.eventId)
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
    });
  }, [returnRowIndex, returnedRef, setFocusItem, threadReturnPlace]);

  const { expandAll, toggleExpandAll } = feature;
  const handleToggleExpandAll = useCallback(
    (evt: MouseEvent<HTMLButtonElement>) => {
      evt.preventDefault?.();
      toggleExpandAll();
    },
    [toggleExpandAll]
  );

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
    isViewportAtBottomNow,
    atLiveEndRef,
  });

  const showJumpToUnread =
    !latestAtTop &&
    offersJumpToUnread({ unreadInfo: state.unreadInfo, roomUnread, unreadMarkerShown });
  const expandAllToggle = roomWindowRows.length > 0 && (
    <ExpandAllLine
      expanded={expandAll}
      onToggle={handleToggleExpandAll}
      atStart={phone && showJumpToUnread}
    />
  );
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

  const roomSubmissionReplies = useMemo(() => {
    const replies = new Map<string, MatrixEvent[]>();
    for (const event of rootChildren) {
      const id = event.threadRootId!;
      const known = replies.get(id);
      if (known) known.push(event);
      else replies.set(id, [event]);
    }
    for (const [id, events] of replies) {
      events.push(...(threadIndex.cachedSubmissionEventsMap?.get(id) ?? []));
    }
    return replies;
  }, [rootChildren, threadIndex.cachedSubmissionEventsMap]);
  const messageData = useMemo(
    () => ({
      threadRecordMap: threadIndex.threadRecordMap,
      approvalTimeline,
      voiceTranscripts,
      pasteAttachments,
      workflowRunShelves,
      pluginGroups,
      submissionGroups,
      cachedSubmissionAnnotations: cachedAnnotations,
      roomSubmissionReplies,
      handleOpenReply,
    }),
    [
      threadIndex.threadRecordMap,
      approvalTimeline,
      voiceTranscripts,
      pasteAttachments,
      workflowRunShelves,
      pluginGroups,
      submissionGroups,
      cachedAnnotations,
      roomSubmissionReplies,
      handleOpenReply,
    ]
  );

  const findTimelineSet = useCallback(
    (event: MatrixEvent) => submissionMemberTimeline(room, event, timelineSetForRow()),
    [room, timelineSetForRow]
  );
  const makeFindEntries = useCallback(() => {
    void rowDataRevision;
    if (!findSearching) return [];
    return timelineFindEntries({
      events: roomRows,
      submissionGroups,
      isSkipped: isHiddenBeforeFolding,
      isFoldBreak: (event) => membershipFolds.view.breaks.get(event.getId() ?? '')?.open === false,
      roomFor: () => room,
      timelineSetFor: findTimelineSet,
      voiceEchoes: voiceTranscripts.byVoiceId,
      alwaysShowSender: settings.messageLayout === MessageLayout.Compact,
      getAbsoluteIndex: (index) => roomProjection.entries[index]?.absoluteIndex,
      readUptoAbsoluteIndex: latestAtTop ? undefined : windowState.readUptoAbsoluteIndex,
    });
  }, [
    findSearching,
    submissionGroups,
    findTimelineSet,
    isHiddenBeforeFolding,
    latestAtTop,
    membershipFolds.view,
    room,
    roomProjection.entries,
    roomRows,
    rowDataRevision,
    settings.messageLayout,
    voiceTranscripts.byVoiceId,
    windowState.readUptoAbsoluteIndex,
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
    events: submissionEvidence.events,
    timelineSetFor: findTimelineSet,
    mx,
    encrypted: !!room.hasEncryptionStateEvent?.(),
    onDecrypted: repaintDecrypted,
    onSearchActivity: setFindSearching,
    onRevealEvent: setFindResultId,
    scrollToEvent: (id) => {
      const anchor = submissionGroups.anchorByMember.get(id) ?? id;
      const index = roomRows.findIndex((event) => event.getId() === anchor);
      return index >= 0 && scrollToItem(index, { align: 'center' });
    },
    older: {
      hasMore: canPaginateRoomBack || state.roomHasMoreCachedBack,
      pending: state.roomPaginatingBackRef.current,
      load: () => state.paginateRoom(true),
    },
  });

  return (
    <TimelineViewport
      find={find}
      env={env}
      containerStyle={state.roomStyle}
      justifyContent={compactCards || latestAtTop ? 'Start' : 'End'}
      latestAtTop={latestAtTop}
      filterBar={state.filterBar}
      unreadActions={
        showJumpToUnread && (
          <UnreadActions
            onJumpToUnread={handleJumpToUnread}
            onMarkAsRead={markRoomAsRead}
            clearStart={phone}
          />
        )
      }
      contentTop={latestAtTop && expandAllToggle}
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
      virtualInnerTestId="room-virtual-inner"
      getImageSlides={getImageSlides}
      feature={feature}
      atBottom={state.atBottom}
      onJumpToLatest={handleJumpToLatestTap}
      tiles={{
        roomIntroNode: hasRoomLeadingTile ? (
          <>
            {hasRoomLeadingIntro && roomIntro}
            {expandAllToggle}
          </>
        ) : undefined,
        roomWindowRows,
        redactedThreadRootRoom: showThreadRepliesInRoom ? undefined : room,
        roomRowEntries: roomProjection.entries,
        windowStart: activeTimelineRange.start,
        readUptoAbsoluteIndex: latestAtTop ? undefined : windowState.readUptoAbsoluteIndex,
        timelineSet: rowTimelineSet,
        focusItem: state.focusItem,
        // Use the row renderer's hide hook so the loaded window keeps its paging indices.
        isHiddenByPlugin: isHiddenByThreadIgnore,
        isHiddenByPluginId: isHiddenByThreadIgnoreId,
        messageData,
        rowDataRevision,
        membershipFolds,
        unreadMarkerRef: setUnreadMarker,
      }}
    />
  );
}
