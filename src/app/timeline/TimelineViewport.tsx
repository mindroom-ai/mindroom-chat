import { TimelineFindBar } from './find/TimelineFindBar';
import type { useTimelineFind } from './find/useTimelineFind';
import {
  FindRevealContext,
  type FindRevealConsumer,
  type FindRevealRequest,
} from '../messages/findReveal';
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
  type CSSProperties,
  type Dispatch,
  type MutableRefObject,
  type ReactNode,
  type SetStateAction,
} from 'react';
import { useTranslation } from 'react-i18next';
import {
  RoomMemberEvent,
  type EventTimelineSet,
  type MatrixClient,
  type MatrixEvent,
  type Room,
  type RoomMember,
} from 'matrix-js-sdk';
import { Box, Scroll, config } from 'folds';
import { useMatrixClient } from '../matrix/hooks/useMatrixClient';
import { getEditedEvent, getLatestMessageContent } from '../matrix/room';
import { useAlive } from '../lib/hooks/useAlive';
import { useForceUpdate } from '../lib/hooks/useForceUpdate';
import { useLatestRef } from '../lib/hooks/useLatestRef';
import { useIgnoredUsers } from '../matrix/hooks/useIgnoredUsers';
import { useRoomNavigate } from '../navigation/useRoomNavigate';
import { useReportUnsavedAnswer } from '../navigation/unsavedMessageAnswers';
import { ScreenSize, useScreenSizeContext } from '../lib/hooks/useScreenSize';
import { useSyncEngine } from '../event-store/engine';
import { useSettingValue } from '../preferences/useSettingValue';
import { MessageLayout, settingsAtom } from '../preferences/settings';
import { MESSAGE_COLLAPSED_MAX_HEIGHT_EM } from '../messages/layout/config';
import { prefetchSettingsAtom } from '../event-store/engine/prefetchSettings';
import { sanitizePrefetchDepth } from '../event-store/engine/prefetchPolicy';
import { useStateEvent } from '../matrix/hooks/useStateEvent';
import { StateEvent } from '../matrix/types/room';
import { usePowerLevelsContext } from '../matrix/hooks/usePowerLevels';
import { useRoomCreators } from '../matrix/hooks/useRoomCreators';
import { useRoomPermissions } from '../matrix/hooks/useRoomPermissions';
import {
  isTrustedMindroomAgent,
  isTrustedMindroomResponder,
} from '../matrix/protocol/agentTrustStore';
import { useAgentTrustVersion } from '../matrix/hooks/useAgentTrustVersion';
import { roomBoundRoster } from '../matrix/protocol/roomAgentTrust';
import { trustedRoomAccountIds } from '../matrix/protocol/routerBinding';
import {
  MediaEditScope,
  TimelineEditInProgress,
  useMediaEditScope,
} from '../messages/edit/mediaEditScope';
import { ImageGallery } from '../messages/content/ImageGallery';
import { TimelineRowsPositioning } from '../messages/url-preview/TimelineRowsPositioning';
import { imageAttachmentKey, readImageAttachment } from '../messages/content/MsgTypeRenderers';
import {
  buildImageSlides,
  ImageSlidesContext,
  type ImageSlide,
} from '../messages/content/imageSlides';
import { memberTimelineSet } from '../event-store/timeline/attachmentSendPresentation';
import type { AttachmentSendRows } from './attachmentSendRows';
import { ThreadConversationCostProvider } from '../event-store/threads/useThreadConversationCost';
import {
  InlineSecretRequestsContext,
  NO_INLINE_SECRET_REQUESTS,
  type InlineSecretRequestPlan,
} from '../messages/inlineSecretRequests';
import { NO_MODEL_CHANGES } from '../messages/modelChanges';
import {
  RunErrorReceiptsContext,
  useRunErrorReceipts,
} from '../messages/agent-run/runErrorReceipts';
import { NO_REPLY_CARDS } from './replyCards';
import { getLiveReplyStore } from '../messages/live/liveReplyStore';
import { InsetScrollbar } from '../ui/InsetScrollbar';
import * as overlay from '../ui/styles/RoomOverlay.css';
import { TimelineMinimap } from './TimelineMinimap';
import { notifyTimelineRowsChanged } from './typing/RoomViewTyping';
import type { useRoomTimelineMinimap } from './useRoomTimelineMinimap';
import {
  createBottomFollowOwner,
  type ScrollToBottomState,
  requestBottomPin,
} from './bottomFollowOwner';
import { useFooterBottomPin } from './useFooterBottomPin';
import {
  useFlickStop,
  useReaderGestureNotification,
  useTimelineScrollElement,
} from './roomTimelineScroll';
import { useViewScopedState, type ViewScopedFlag } from './roomTimelineViewScope';
import {
  useTimelineScrollLedgerController,
  type WidthReflowControl,
} from './timelineScrollLedgerController';
import { clearVirtualizerHoldOffset } from './virtualizerPort';
import { useHeldRowsLayout } from './timelineLiveEnd';
import type { RoomTimelineFocusItem } from './roomFocusScrollController';
import { useRoomTimelineNavigationController } from './roomTimelineNavigationController';
import { useTimelineReadReceiptController } from './timelineReadReceiptController';
import { renderTimelineTiles } from './roomTimelineRows';
import type { TimelineReplyPolicy } from './timelineReply';
import { InlineCanvasPlacementContext } from '../messages/canvas/inlineCanvasPlacement';
import { InlineCanvasOwners } from '../messages/canvas/InlineCanvasFrame';
import type { useTimelineMessageFeature } from './message-rendering/useTimelineMessageFeature';
import type { TimelineMessageData } from './message-rendering/types';
import type { ThreadRecord } from '../event-store/threads/types';
import type { Timeline } from '../event-store/timeline/timelinePagination';
import { ChronologicalRoom } from '../messages/layout/chronologicalRoom';
import { ChronologicalRows, VirtualGeometry } from './RoomTimeline.css';
import classNames from 'classnames';
import { JumpToLatestAction, footerProbeStyle } from './RoomTimelineOverlays';

const FIND_CLEARANCE = '--timeline-find-clearance';
const EMPTY_IDS: ReadonlySet<string> = new Set();
const EMPTY_MESSAGE_DATA = {
  threadRecordMap: new Map<string, ThreadRecord>(),
  threadSummaryTimeline: { hiddenEventIds: EMPTY_IDS, markersByEventId: new Map() },
  secretRequestTimeline: { hiddenEventIds: EMPTY_IDS },
  replyCards: NO_REPLY_CARDS,
  modelChanges: NO_MODEL_CHANGES,
};

/** Shared client, engine, navigation, screen size, ignored users, and display settings. */
export const useTimelineEnvironment = () => {
  const mx = useMatrixClient();
  const alive = useAlive();
  const engine = useSyncEngine();
  const phone = useScreenSizeContext() === ScreenSize.Mobile;
  const { navigatePath, navigateRoom, navigateRoomThread } = useRoomNavigate();
  const ignoredUsers = useIgnoredUsers();
  const ignoredUsersSet = useMemo(() => new Set(ignoredUsers), [ignoredUsers]);
  const zoomSetting = useSettingValue(settingsAtom, 'pageZoom');
  const pageZoom = Number.isFinite(zoomSetting) && zoomSetting > 0 ? zoomSetting : 100;
  const rootFontPx = useMemo(() => {
    const root = typeof document === 'undefined' ? undefined : document.documentElement;
    const computed = root && getComputedStyle(root).fontSize;
    const inlineSize = root?.style.fontSize;
    // The fold inherits the root font. Back out the applied zoom, which may still be
    // the previous setting until usePageZoom's effect runs.
    const appliedZoom = (inlineSize?.endsWith('%') && parseFloat(inlineSize)) || 100;
    const pxPerPercent = computed?.endsWith('px') ? parseFloat(computed) / appliedZoom : 16 / 100;
    return pxPerPercent * pageZoom;
  }, [pageZoom]);
  const settings = {
    hideActivity: !!useSettingValue(settingsAtom, 'hideActivity'),
    hideMembershipEvents: !!useSettingValue(settingsAtom, 'hideMembershipEvents'),
    hideNickAvatarEvents: !!useSettingValue(settingsAtom, 'hideNickAvatarEvents'),
    messageLayout: useSettingValue(settingsAtom, 'messageLayout'),
    messageSpacing: useSettingValue(settingsAtom, 'messageSpacing'),
    showHiddenEvents: !!useSettingValue(settingsAtom, 'showHiddenEvents'),
    hideThreadFilterBar: useSettingValue(settingsAtom, 'hideThreadFilterBar'),
    prefetchDepth: sanitizePrefetchDepth(useSettingValue(prefetchSettingsAtom, 'prefetchDepth')),
  };
  const { showHiddenEvents, hideMembershipEvents, hideNickAvatarEvents } = settings;
  const filters = useMemo(
    () => ({ ignoredUsersSet, showHiddenEvents, hideMembershipEvents, hideNickAvatarEvents }),
    [ignoredUsersSet, showHiddenEvents, hideMembershipEvents, hideNickAvatarEvents]
  );
  return {
    mx,
    alive,
    engine,
    sessionId: engine.sessionId,
    phone,
    navigatePath,
    navigateRoom,
    navigateRoomThread,
    ignoredUsersSet,
    settings,
    rootFontPx,
    foldedBodyPx: MESSAGE_COLLAPSED_MAX_HEIGHT_EM * rootFontPx,
    compactLayout: settings.messageLayout === MessageLayout.Compact,
    filters,
  };
};

export type TimelineEnvironment = ReturnType<typeof useTimelineEnvironment>;

const readTrustedRoomAccounts = (
  room: Room,
  bound: ReturnType<typeof roomBoundRoster>,
  ignored: ReadonlySet<string>
): ReadonlySet<string> => {
  if (!bound) return EMPTY_IDS;
  const joined = new Set(room.getJoinedMembers().map(({ userId }) => userId));
  return trustedRoomAccountIds(bound.boundUserId, bound.roster, joined, ignored);
};

/** Bound-roster fold trust, plus the viewer and compose permission. */
export const useTrustedRoomAccounts = (room: Room, ignoredUsersSet: ReadonlySet<string>) => {
  const mx = useMatrixClient();
  const viewerId = mx.getUserId() ?? undefined;
  const trustVersion = useAgentTrustVersion(); // Fork prefixes may use another room's responder trust.
  const [membershipRevision, refreshMembership] = useForceUpdate();
  const bound = useMemo(() => {
    void trustVersion;
    return roomBoundRoster(room);
  }, [room, trustVersion]);
  const trustedAccountIds = useMemo(() => {
    void membershipRevision;
    return readTrustedRoomAccounts(room, bound, ignoredUsersSet);
  }, [room, bound, membershipRevision, ignoredUsersSet]);
  const trustedAccountIdsForRoom = useMemo(() => {
    void trustVersion;
    const byRoomId = new Map([[room.roomId, trustedAccountIds]]);
    return (roomId: string): ReadonlySet<string> => {
      const cached = byRoomId.get(roomId);
      if (cached) return cached;
      const source = mx.getRoom(roomId);
      const ids = source
        ? readTrustedRoomAccounts(source, roomBoundRoster(source), ignoredUsersSet)
        : EMPTY_IDS;
      byRoomId.set(roomId, ids);
      return ids;
    };
  }, [ignoredUsersSet, mx, room.roomId, trustedAccountIds, trustVersion]);
  const roomPermissions = useRoomPermissions(useRoomCreators(room), usePowerLevelsContext());
  const tombstone = useStateEvent(room, StateEvent.RoomTombstone);
  const canCompose = !!viewerId && roomPermissions.event('m.room.message', viewerId) && !tombstone;
  useLayoutEffect(() => {
    const onMembership = (_event: MatrixEvent, member: RoomMember, previous?: string) => {
      if (
        member.roomId === room.roomId &&
        (member.membership === 'join') !== (previous === 'join') &&
        (member.userId === viewerId ||
          bound?.roster.has(member.userId) ||
          isTrustedMindroomAgent(member.userId, viewerId, room))
      )
        refreshMembership();
    };
    mx.on(RoomMemberEvent.Membership, onMembership);
    return () => void mx.removeListener(RoomMemberEvent.Membership, onMembership);
  }, [mx, room, bound, refreshMembership, viewerId]);
  return {
    trustedAccountIds,
    trustedAccountIdsForRoom,
    viewerId,
    canCompose,
    membershipRevision,
    trustVersion,
  };
};

export const roomExpectsVoiceAnswer = (
  room: Room,
  viewerId: string | undefined,
  ignored: ReadonlySet<string>
) =>
  room
    .getJoinedMembers()
    .some(
      ({ userId }) => !ignored.has(userId) && isTrustedMindroomResponder(userId, viewerId, room)
    );

type TimelineImageSlideOptions = {
  room: Room;
  /** Loaded rows with attachment members already expanded in display order. */
  events: readonly MatrixEvent[];
  timelineSetForRow: (event: MatrixEvent) => EventTimelineSet;
  attachmentSends: AttachmentSendRows;
  forkPrefixEventIds?: ReadonlySet<string>;
  isHiddenByPlugin: (event: MatrixEvent) => boolean;
  ignoredUsersSet: ReadonlySet<string>;
};

const imageTimelineSet = (s: TimelineImageSlideOptions, event: MatrixEvent) => {
  const id = event.getId() ?? '';
  const timelineSet = s.timelineSetForRow(event);
  return !s.forkPrefixEventIds?.has(id) &&
    (s.attachmentSends.byAnchor.has(id) || s.attachmentSends.hiddenEventIds.has(id))
    ? memberTimelineSet(s.room, event, timelineSet)
    : timelineSet;
};

/** Stable readers for gallery navigation and the attachment that owns the open session. */
export const useTimelineImageSlides = (opts: TimelineImageSlideOptions) => {
  const sourceRef = useLatestRef(opts);
  return useMemo(
    () => ({
      getSlides: () => {
        const s = sourceRef.current;
        return buildImageSlides(
          s.events,
          (event) => imageTimelineSet(s, event),
          s.isHiddenByPlugin,
          s.ignoredUsersSet
        );
      },
      getAttachmentKey: (id: string) => {
        const s = sourceRef.current;
        const event = s.events.find((candidate) => candidate.getId() === id);
        if (!event || event.isRedacted()) return undefined;
        const content = getLatestMessageContent(
          event,
          getEditedEvent(id, event, imageTimelineSet(s, event))
        );
        // Revealed spoilers and stickers can open viewers without joining the gallery list.
        if (event.getType() !== 'm.sticker') {
          if (event.getType() !== 'm.room.message' || content.msgtype !== 'm.image')
            return undefined;
          const image = readImageAttachment(content);
          if (!image || image === 'file') return undefined;
        }
        return imageAttachmentKey(content);
      },
    }),
    [sourceRef]
  );
};

/**
 * Sets up shared viewport refs and installs `useFooterBottomPin`. Call BEFORE
 * `useTimelineScrollLedgerController` so footer resize pins run before the ledger's layout pass.
 */
export const useTimelineScrollSetup = ({
  latestAtTop = false,
  threadViewport = false,
  scrollRef: externalScrollRef,
  scrollToBottomRef: externalScrollToBottomRef,
}: {
  latestAtTop?: boolean;
  threadViewport?: boolean;
  scrollRef?: MutableRefObject<HTMLDivElement | null>;
  scrollToBottomRef?: MutableRefObject<ScrollToBottomState>;
} = {}) => {
  const scroll = useTimelineScrollElement(externalScrollRef);
  const footerProbeRef = useRef<HTMLDivElement>(null);
  const [topSpacer, attachTopSpacer] = useState<HTMLDivElement | null>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const atBottomAnchorRef = useRef<HTMLElement | null>(null);
  const internalScrollToBottomRef = useRef<ScrollToBottomState>({ count: 0, smooth: false });
  const scrollToBottomRef = externalScrollToBottomRef ?? internalScrollToBottomRef;
  const latestAtTopRef = useLatestRef(latestAtTop);
  const requestsRef = useLatestRef(scrollToBottomRef);
  const [bottomFollow] = useState(() =>
    createBottomFollowOwner(() => requestsRef.current.current.count)
  );
  const followLatestRows = useCallback(
    (deferredForHold: boolean) => {
      if (latestAtTopRef.current) return;
      requestBottomPin(scrollToBottomRef, false, { footerPinDeferred: deferredForHold });
    },
    [latestAtTopRef, scrollToBottomRef]
  );
  const widthReflowRef = useRef<WidthReflowControl>({});
  useFooterBottomPin(
    scroll.scrollElement,
    footerProbeRef,
    followLatestRows,
    widthReflowRef,
    bottomFollow,
    latestAtTop,
    topSpacer,
    threadViewport
  );
  return {
    ...scroll,
    attachTopSpacer,
    bottomFollow,
    footerProbeRef,
    contentRef,
    atBottomAnchorRef,
    scrollToBottomRef,
    latestAtTopRef,
    widthReflowRef,
  };
};

export type TimelineScrollSetup = ReturnType<typeof useTimelineScrollSetup>;

/** Shared ledger -> held layout -> reader gesture setup for virtualized timeline rows. */
export const useTimelineListLedger = (
  scroll: TimelineScrollSetup,
  {
    startAligned,
    forceRender,
    readerScrolledRef,
    ...ledgerOptions
  }: Omit<
    Parameters<typeof useTimelineScrollLedgerController>[0],
    'getScrollElement' | 'widthReflowRef' | 'bottomFollow'
  > & {
    startAligned: boolean;
    forceRender: () => void;
    readerScrolledRef: MutableRefObject<ViewScopedFlag>;
  }
) => {
  const ledger = useTimelineScrollLedgerController({
    ...ledgerOptions,
    getScrollElement: scroll.getScrollElement,
    widthReflowRef: scroll.widthReflowRef,
    bottomFollow: scroll.bottomFollow,
  });
  const virtualizerRef = useLatestRef(ledger.virtualizer);
  const heldLayout = useHeldRowsLayout({
    ledger,
    itemCount: ledgerOptions.itemCount,
    contentRef: scroll.contentRef,
    latestAtTop: ledgerOptions.latestAtTop ?? false,
    startAligned,
    forceRender,
  });
  const onReaderGesture = useReaderGestureNotification({
    readerScrolledRef,
    onFirstGesture: forceRender,
  });
  const clearHoldOffset = useCallback(
    () => clearVirtualizerHoldOffset(virtualizerRef.current),
    [virtualizerRef]
  );
  return {
    ledger,
    virtualizer: ledger.virtualizer,
    virtualizerRef,
    heldLayout,
    onReaderGesture,
    clearHoldOffset,
    startAligned,
  };
};

export type TimelineListLedger = ReturnType<typeof useTimelineListLedger>;

const timelinePinBase = (scroll: TimelineScrollSetup, list: TimelineListLedger) => ({
  listHeightHeld: list.heldLayout.listHeightHeld,
  pendingListShrinkPx: list.heldLayout.pendingListShrinkPx,
  readMeasurementCorrectionPx: list.ledger.readMeasurementCorrectionPx,
  registerLiveEndPin: list.ledger.registerLiveEndPin,
  contentRef: scroll.contentRef,
  startAligned: list.startAligned,
  scrollToBottomRef: scroll.scrollToBottomRef,
  widthReflowRef: scroll.widthReflowRef,
  bottomFollow: scroll.bottomFollow,
});

/** Shared base fields for `useRoomFocusScrollController` from viewport setup. */
export const timelineFocusBase = (
  env: TimelineEnvironment,
  room: Room,
  scroll: TimelineScrollSetup,
  list: TimelineListLedger,
  feature: Pick<ReturnType<typeof useTimelineMessageFeature>, 'editingEventId'>
) => ({
  ...timelinePinBase(scroll, list),
  alive: env.alive,
  atBottomAnchorRef: scroll.atBottomAnchorRef,
  editId: feature.editingEventId,
  focusScrollResetToken: room.roomId,
  roomId: room.roomId,
  scrollRef: scroll.scrollRef,
  onBottomPin: list.clearHoldOffset,
  ownsHeldOffset: () => scroll.widthReflowRef.current.ownsHeldOffset?.() ?? false,
});

/** Shared base fields for `useTimelineLiveEnd` from viewport setup. */
export const timelineLiveEndBase = (
  mx: MatrixClient,
  scroll: TimelineScrollSetup,
  list: TimelineListLedger
) => ({
  ...timelinePinBase(scroll, list),
  virtualizer: list.virtualizer,
  scrollElement: scroll.scrollElement,
  onReaderGesture: list.onReaderGesture,
  footerProbeRef: scroll.footerProbeRef,
  liveReplies: getLiveReplyStore(mx),
});

type ReadReceiptInput = Parameters<typeof useTimelineReadReceiptController>[0];

/** Shared Jump-to-Latest / reply navigation, read receipts, and live viewport bottom check. */
export const useTimelineNavReceipts = (
  env: TimelineEnvironment,
  room: Room,
  scroll: TimelineScrollSetup,
  setFocusItem: Dispatch<SetStateAction<RoomTimelineFocusItem | undefined>>,
  opts: Omit<
    ReadReceiptInput,
    'atBottomAnchorRef' | 'getScrollElement' | 'hideActivity' | 'mx' | 'room' | 'threadEventsLength'
  > & {
    clearHoldOffset: () => void;
    clearReaderChoice?: () => void;
    eventId?: string;
    setTimeline?: Dispatch<SetStateAction<Timeline>>;
  }
) => {
  const {
    handleJumpToLatest: showLatestRows,
    handleJumpToUnread,
    handleOpenReply,
  } = useRoomTimelineNavigationController({
    eventId: opts.eventId,
    handleOpenEvent: opts.handleOpenEvent,
    navigateRoom: env.navigateRoom,
    navigateRoomThread: env.navigateRoomThread,
    room,
    scrollToBottomRef: scroll.scrollToBottomRef,
    setAtBottom: opts.setAtBottom,
    setTimeline: opts.setTimeline,
    threadId: opts.threadId,
    readUptoEventId: opts.unreadInfo?.readUptoEventId,
  });
  const { widthReflowRef, bottomFollow } = scroll;
  const { clearHoldOffset, clearReaderChoice } = opts;
  const handleJumpToLatest = useCallback(() => {
    widthReflowRef.current.reset?.();
    clearHoldOffset();
    setFocusItem(undefined);
    showLatestRows();
  }, [clearHoldOffset, setFocusItem, showLatestRows, widthReflowRef]);
  const stopFlick = useFlickStop(scroll.getScrollElement);
  const handleJumpToLatestTap = useCallback(() => {
    stopFlick();
    clearReaderChoice?.();
    bottomFollow.arm();
    handleJumpToLatest();
  }, [bottomFollow, clearReaderChoice, handleJumpToLatest, stopFlick]);
  const { handleMarkAsRead } = useTimelineReadReceiptController({
    ...opts,
    room,
    mx: env.mx,
    hideActivity: env.settings.hideActivity,
    threadEventsLength: opts.threadEvents?.length,
    atBottomAnchorRef: scroll.atBottomAnchorRef,
    getScrollElement: scroll.getScrollElement,
  });
  return {
    handleJumpToLatest,
    handleJumpToLatestTap,
    handleJumpToUnread,
    handleOpenReply,
    handleMarkAsRead,
  };
};

export type TimelineViewportProps = {
  env: Pick<TimelineEnvironment, 'ignoredUsersSet' | 'settings'>;
  room: Room;
  containerStyle?: CSSProperties;
  justifyContent: 'Start' | 'End';
  latestAtTop?: boolean;
  filterBar?: ReactNode;
  find?: ReturnType<typeof useTimelineFind>;
  topActions?: ReactNode;
  stickyTop?: ReactNode;
  contentTop?: ReactNode;
  contentBottom?: ReactNode;
  topSentinel?: ReactNode;
  scroll: TimelineScrollSetup;
  list: TimelineListLedger;
  hideRows?: boolean;
  chronologicalRoom?: boolean;
  virtualInnerTestId?: string;
  threadConversationCost?: ComponentProps<typeof ThreadConversationCostProvider>['value'];
  imageSlideSource: ReturnType<typeof useTimelineImageSlides>;
  feature: Pick<
    ReturnType<typeof useTimelineMessageFeature>,
    | 'renderEvent'
    | 'editingEventId'
    | 'captureRowEvents'
    | 'isLiveExpansionCandidate'
    | 'isQuietMarkerRow'
    | 'joinsQuietMarkerRun'
    | 'wrapExpansion'
    | 'forkToRoomDialog'
  >;
  secretRequestPlan?: InlineSecretRequestPlan;
  canvasPlacement?: ComponentProps<typeof InlineCanvasPlacementContext>['value'];
  runErrorReceiptEvents: readonly MatrixEvent[];
  minimap?: ReturnType<typeof useRoomTimelineMinimap>;
  atBottom: boolean;
  onJumpToLatest: () => void;
  tiles: Omit<
    Parameters<typeof renderTimelineTiles>[0],
    | 'virtualItems'
    | 'ignoredUsersSet'
    | 'showHiddenEvents'
    | 'renderEvent'
    | 'captureRowEvents'
    | 'isLiveExpansionCandidate'
    | 'isQuietMarkerRow'
    | 'joinsQuietMarkerRun'
    | 'measureElement'
    | 'beginRowInteraction'
    | 'messageData'
  > & {
    renderEvent?: Parameters<typeof renderTimelineTiles>[0]['renderEvent'];
    replyPolicy: TimelineReplyPolicy & Pick<TimelineMessageData, 'voiceTranscripts'>;
    messageData: Pick<TimelineMessageData, 'approvalTimeline' | 'handleOpenReply'> &
      Partial<Omit<TimelineMessageData, keyof TimelineReplyPolicy>>;
  };
};

export function TimelineViewport(p: TimelineViewportProps) {
  const { t } = useTranslation();
  const mx = useMatrixClient();
  const mousePoint = useRef<{ x: number; y: number } | null>(null);
  useLayoutEffect(() => {
    notifyTimelineRowsChanged();
  }, []);
  useEffect(() => () => notifyTimelineRowsChanged(), []);
  const { env, room, scroll, list, feature, find, minimap, latestAtTop = false } = p;
  const { threadId } = p.tiles;
  const runErrorReceipts = useRunErrorReceipts(
    room,
    mx.getUserId(),
    p.runErrorReceiptEvents,
    p.tiles.rowDataRevision
  );
  const { scope: mediaEditScope, hasPendingSaves } = useMediaEditScope(
    mx,
    room,
    threadId,
    list.ledger.retainRow
  );
  const editInProgress = !!feature.editingEventId || hasPendingSaves;
  useReportUnsavedAnswer(editInProgress);
  // Rows can be replaced by late attachment grouping while the conversation stays open.
  const [gallery, setGallery] = useViewScopedState<
    { slide: ImageSlide; attachmentKey: string } | undefined
  >(`${room.roomId}|${threadId ?? ''}`, () => undefined);
  const openGallery = useCallback(
    (slide: ImageSlide, attachmentKey: string) =>
      setGallery((open) => open ?? { slide, attachmentKey }),
    [setGallery]
  );
  const closeGallery = useCallback(() => setGallery(undefined), [setGallery]);
  const { getSlides, getAttachmentKey } = p.imageSlideSource;
  // Check the opening attachment, not the row that drew it or the edit's revision ID.
  const gallerySlide =
    gallery && getAttachmentKey(gallery.slide.eventId) === gallery.attachmentKey
      ? gallery.slide
      : undefined;
  if (gallery && !gallerySlide) closeGallery();
  const openingEventId = gallerySlide?.eventId;
  const imageSlides = useMemo(
    () => ({ getSlides, openViewer: openGallery, openingEventId }),
    [getSlides, openGallery, openingEventId]
  );
  const hasStickyTop = Boolean(p.stickyTop);
  const findBarRef = useRef<HTMLDivElement>(null);
  const findOpen = find?.open ?? false;
  const { contentRef, scrollRef } = scroll;
  useLayoutEffect(() => {
    const bar = findBarRef.current;
    const content = contentRef.current;
    if (!findOpen || !bar || !content) return undefined;
    const scroller = scrollRef.current;
    const applyClearance = (clearance: string) => {
      if (content.style.getPropertyValue(FIND_CLEARANCE) === clearance) return;
      const top = scroller?.scrollTop ?? 0;
      const previous = top > 0 ? parseFloat(getComputedStyle(content).paddingTop) : 0;
      if (clearance) content.style.setProperty(FIND_CLEARANCE, clearance);
      else content.style.removeProperty(FIND_CLEARANCE);
      // Native scroll anchoring is off. Keep the same rows in place, unless already at the top.
      if (scroller && top > 0) {
        const delta = parseFloat(getComputedStyle(content).paddingTop) - previous;
        if (delta !== 0) scroller.scrollTop = Math.max(0, top + delta);
      }
    };
    // Scrolling alone cannot clear the floating bar when the first match is at scrollTop 0.
    // Reserve its height plus a gap on either side, also when Load older adds a row.
    const measure = () => applyClearance(`calc(${bar.offsetHeight}px + 2 * ${config.space.S300})`);
    measure();
    const observer =
      typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(measure);
    observer?.observe(bar, { box: 'border-box' });
    return () => {
      observer?.disconnect();
      applyClearance('');
    };
  }, [contentRef, findOpen, scrollRef]);
  const consumedReveal = useRef<Partial<Record<FindRevealConsumer, number>>>({});
  const request = find?.revealRequest;
  const reveal = useMemo(
    () =>
      request && {
        request,
        consume: ({ nonce }: FindRevealRequest, consumer: FindRevealConsumer) => {
          if (nonce <= (consumedReveal.current[consumer] ?? 0)) return false;
          consumedReveal.current[consumer] = nonce;
          return true;
        },
      },
    [request]
  );
  const latestEndAnchor = (
    <span ref={scroll.atBottomAnchorRef} style={{ display: 'block', height: 0 }} />
  );
  const { virtualItems } = list.heldLayout;
  const { captureRowEvents } = feature;
  const mergedMessageData = useMemo(
    () => ({ ...EMPTY_MESSAGE_DATA, ...p.tiles.messageData, ...p.tiles.replyPolicy }),
    [p.tiles.messageData, p.tiles.replyPolicy]
  );
  // Rows call captureRowEvents.run() during render. Commit and prune their buckets here
  // before the parent useDecryptionRepaint effect reconciles its event subscriptions.
  useLayoutEffect(() => {
    captureRowEvents.prune(new Set(virtualItems.map((item) => item.key)));
  });
  const tiles = renderTimelineTiles({
    ...p.tiles,
    showFirstDate: p.chronologicalRoom,
    messageData: mergedMessageData,
    captureRowEvents,
    virtualItems,
    ignoredUsersSet: env.ignoredUsersSet,
    showHiddenEvents: env.settings.showHiddenEvents,
    renderEvent: p.tiles.renderEvent ?? feature.renderEvent,
    isLiveExpansionCandidate: feature.isLiveExpansionCandidate,
    isQuietMarkerRow: feature.isQuietMarkerRow,
    joinsQuietMarkerRun: feature.joinsQuietMarkerRun,
    measureElement: list.ledger.measureElement,
    beginRowInteraction: list.ledger.beginRowInteraction,
  });

  return (
    <Box
      ref={find?.containerRef}
      tabIndex={find ? -1 : undefined}
      grow="Yes"
      direction="Column"
      style={p.containerStyle}
    >
      <div ref={scroll.footerProbeRef} aria-hidden style={footerProbeStyle} />
      {p.filterBar}
      {find?.open && <TimelineFindBar {...find.bar} ref={findBarRef} />}
      {p.topActions}
      <Scroll
        ref={scroll.attachScroll}
        data-message-scrollport={!find?.open ? '' : undefined}
        onPointerMoveCapture={({ pointerType, clientX: x, clientY: y }) => {
          mousePoint.current = pointerType === 'mouse' ? { x, y } : null;
        }}
        onWheelCapture={({ clientX: x, clientY: y }) => {
          mousePoint.current = { x, y };
        }}
        onPointerLeave={() => {
          mousePoint.current = null;
        }}
        tabIndex={p.tiles.threadId || find ? -1 : undefined}
        className={overlay.Scroll}
        style={hasStickyTop ? { display: 'flex', flexDirection: 'column' } : undefined}
        visibility="Hover"
        size="300"
      >
        {latestAtTop && latestEndAnchor}
        {/* Keep the sticky containing block spanning the held-end spacer, not just contentRef. */}
        {hasStickyTop && (
          <>
            <div
              ref={scroll.attachTopSpacer}
              aria-hidden
              style={{ height: overlay.topInset, flexShrink: 0 }}
            />
            <TimelineEditInProgress value={editInProgress}>{p.stickyTop}</TimelineEditInProgress>
          </>
        )}
        <Box
          ref={contentRef}
          direction="Column"
          justifyContent={p.justifyContent}
          style={{
            ...(hasStickyTop
              ? {
                  // Fill short threads without letting the held spacer take space from contentRef.
                  flex: '0 0 auto',
                  minHeight: `calc(100% - ${overlay.controlsTopInset})`,
                }
              : { minHeight: '100%' }),
            paddingTop: `calc(${hasStickyTop ? '0px' : overlay.topInset} + var(${FIND_CLEARANCE}, 0px))`,
            paddingBottom: `calc(${overlay.footerInset} + ${config.space.S400})`,
          }}
        >
          {p.contentTop}
          <ThreadConversationCostProvider value={p.threadConversationCost}>
            <ImageSlidesContext value={imageSlides}>
              {feature.wrapExpansion(
                <div
                  ref={list.ledger.virtualInnerRef}
                  className={classNames(VirtualGeometry, p.chronologicalRoom && ChronologicalRows)}
                  // This timeline's rows, for a row that looks for another (SecretRequestCard.tsx).
                  data-timeline-rows=""
                  data-thread-count={p.tiles.threadEvents?.length}
                  data-testid={p.virtualInnerTestId}
                  style={{
                    ...overlay.overviewInsetStop,
                    position: 'relative',
                    overflowAnchor: 'none',
                    height: list.heldLayout.listHeight,
                    visibility: p.hideRows ? 'hidden' : undefined,
                  }}
                >
                  {p.topSentinel}
                  <InlineSecretRequestsContext.Provider
                    value={p.secretRequestPlan ?? NO_INLINE_SECRET_REQUESTS}
                  >
                    <FindRevealContext value={reveal}>
                      <RunErrorReceiptsContext value={runErrorReceipts}>
                        <MediaEditScope value={mediaEditScope}>
                          <ChronologicalRoom value={!!p.chronologicalRoom}>
                            <InlineCanvasPlacementContext value={p.canvasPlacement}>
                              <TimelineRowsPositioning value={!!p.hideRows}>
                                {tiles}
                              </TimelineRowsPositioning>
                              <InlineCanvasOwners />
                            </InlineCanvasPlacementContext>
                          </ChronologicalRoom>
                        </MediaEditScope>
                      </RunErrorReceiptsContext>
                    </FindRevealContext>
                  </InlineSecretRequestsContext.Provider>
                </div>
              )}
              {gallerySlide && <ImageGallery slide={gallerySlide} requestClose={closeGallery} />}
            </ImageSlidesContext>
          </ThreadConversationCostProvider>
          {p.contentBottom}
        </Box>
        {/* Keep the spacer mounted at 0px on release. Unmounting detaches it before WebKit
            applies the new rows height, so an interleaved container-query layout can clamp scrollTop. */}
        {!latestAtTop && (
          <div
            ref={list.ledger.heldEndSpacerRef}
            className={VirtualGeometry}
            aria-hidden
            data-held-end-spacer={list.heldLayout.heldEndSpacer > 0 ? '' : undefined}
            style={{ height: list.heldLayout.heldEndSpacer, flexShrink: 0 }}
          />
        )}
        {!latestAtTop && latestEndAnchor}
        <InsetScrollbar
          scrollRef={scroll.scrollRef}
          contentRef={contentRef}
          className={overlay.Scrollbar}
          label={t('threadNav.messages')}
        />
        {minimap && minimap.minimapItems.length > 0 && (
          <TimelineMinimap
            items={minimap.minimapItems}
            getContent={minimap.getRowContent}
            stripMap={minimap.minimapStripMap}
            scrollRef={scroll.scrollRef}
            onSelect={minimap.handleMinimapSelect}
            onScrub={minimap.handleMinimapScrub}
          />
        )}
      </Scroll>
      {!p.atBottom && (
        <JumpToLatestAction
          onSelect={p.onJumpToLatest}
          up={latestAtTop}
          mousePoint={mousePoint}
          scrollRef={scroll.scrollRef}
        />
      )}
      {feature.forkToRoomDialog}
    </Box>
  );
}
