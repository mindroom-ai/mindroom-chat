import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  type MutableRefObject,
  type RefObject,
} from 'react';
import type { VirtualItem, Virtualizer } from '@tanstack/react-virtual';
import { shouldPinThreadToBottomOnOpen } from '../event-store/threads/threadRenderUtils';
import {
  isAtLatestEdge,
  TIMELINE_FOLLOW_BOTTOM_THRESHOLD_PX,
} from '../event-store/timeline/timelineScrollUtils';
import {
  createBottomFollowOwner,
  type BottomFollowOwner,
  type ScrollToBottomState,
} from './bottomFollowOwner';
import { scrollToBottom } from '../lib/dom';
import { useLatestRef } from '../lib/hooks/useLatestRef';
import type { LiveReplyStore } from '../messages/live/liveReplyStore';
import { isDisclosureRevealActive } from '../ui/disclosureReveal';
import type {
  RoomFocusScrollControllerOptions,
  RoomTimelineFocusItem,
} from './roomFocusScrollController';
import { READER_INTENT_EVENTS } from './scrollQuiescence';
import { listShrinkNotRendered } from './timelineListShrink';
import type {
  DirectLiveEndPinFollow,
  TimelineScrollLedgerController,
  WidthReflowControl,
} from './timelineScrollLedgerController';
import {
  clearVirtualizerHoldOffset,
  hasPendingVirtualizerAnchor,
  readLiveClassificationOffset,
  readVirtualizerHoldOffset,
} from './virtualizerPort';

/** How near the end a held list will have a reader counts as there (rows measure in whole px). */
const AT_HELD_LIST_END_PX = 2;

const distanceBelowView = (element: HTMLElement): number =>
  element.scrollHeight - element.scrollTop - element.clientHeight;

/**
 * Whether `element` already rests where a held list will end after pending row shrink renders.
 * Scrolling to the held list's current end would open a one-frame blank band above the composer.
 */
export const isAtHeldListEnd = (
  element: HTMLElement | null,
  listHeightHeld: boolean | undefined,
  pendingListShrinkPx: (() => number) | undefined
): boolean => {
  if (!listHeightHeld || !element) return false;
  const heldPx = pendingListShrinkPx?.() ?? 0;
  if (heldPx < 1) return false;
  const heldEnd = Math.max(0, element.scrollHeight - element.clientHeight - heldPx);
  return Math.abs(element.scrollTop - heldEnd) < AT_HELD_LIST_END_PX;
};

/** Net scroll growth to expose outside `contentRef` while `heldList` freezes its height. */
export const computeHeldEndSpacer = (
  lastEnd: number | undefined,
  listHeight: number,
  inner: HTMLElement | null,
  content: HTMLElement | null,
  startAligned: boolean
): number => {
  const growth =
    lastEnd !== undefined && Number.isFinite(lastEnd) && Number.isFinite(listHeight)
      ? Math.max(0, lastEnd - listHeight)
      : 0;
  if (
    growth <= 0 ||
    !inner ||
    !content ||
    typeof inner.getBoundingClientRect !== 'function' ||
    typeof content.getBoundingClientRect !== 'function'
  ) {
    return growth;
  }
  const contentRect = content.getBoundingClientRect();
  const innerRect = inner.getBoundingClientRect();
  const style = getComputedStyle(content);
  const rawSlack = startAligned
    ? contentRect.bottom - innerRect.bottom - (Number.parseFloat(style.paddingBottom) || 0)
    : innerRect.top - contentRect.top - (Number.parseFloat(style.paddingTop) || 0);
  return Number.isFinite(rawSlack) ? Math.max(0, growth - Math.max(0, rawSlack)) : growth;
};

export type HeldRowsLayoutLedger = Pick<
  TimelineScrollLedgerController,
  'unrenderedRowMove' | 'unrenderedRewrap' | 'unrenderedInRowReport' | 'virtualInnerRef'
> & {
  rowReportHoldActive?: () => boolean;
  rowReportWindowMoved?: () => boolean;
  virtualizer: Pick<TimelineScrollLedgerController['virtualizer'], 'measurementsCache'> & {
    getTotalSize: () => number;
    getVirtualItems: () => VirtualItem[];
  };
};

export type HeldRowsLayoutOptions = {
  ledger: HeldRowsLayoutLedger;
  itemCount: number;
  contentRef: RefObject<HTMLElement | null>;
  latestAtTop: boolean;
  startAligned: boolean;
  forceRender: () => void;
};

export type HeldRowsLayout = {
  virtualItems: VirtualItem[];
  listHeight: number;
  listHeightHeld: boolean;
  heldEndSpacer: number;
  holdOffset: number;
  pendingListShrinkPx: () => number;
};

/**
 * Holds the list height during a ResizeObserver row-report commit to avoid WebKit
 * undelivered-notification errors. Stationary passes also defer newly admitted rows;
 * a moving viewport needs those rows even while the sizer is still held.
 */
export const useHeldRowsLayout = ({
  ledger,
  itemCount,
  contentRef,
  latestAtTop,
  startAligned,
  forceRender,
}: HeldRowsLayoutOptions): HeldRowsLayout => {
  const { virtualizer, virtualInnerRef } = ledger;
  const virtualizerRef = useLatestRef(virtualizer);
  const pendingListShrinkPx = useCallback(
    () => listShrinkNotRendered(virtualInnerRef.current, virtualizerRef.current.measurementsCache),
    [virtualInnerRef, virtualizerRef]
  );

  const prevItemCountRef = useRef(itemCount);
  const itemCountChanged = prevItemCountRef.current !== itemCount;
  const renderedList = virtualInnerRef.current?.style;
  const inRowReport = ledger.unrenderedRowMove() && ledger.unrenderedInRowReport();
  const deferRowReport =
    !itemCountChanged && !hasPendingVirtualizerAnchor(virtualizer) && inRowReport;
  // A row ResizeObserver flush can also commit a queued item-count or anchor change. In
  // oldest-first lists, keep the sizer held and let `heldEndSpacer` expose the growth
  // outside `contentRef` so resizing the list inside RO delivery never triggers a loop error.
  const canHoldWithSpacer = !latestAtTop && itemCount > 0 && prevItemCountRef.current > 0;
  const heldList =
    (deferRowReport || (inRowReport && canHoldWithSpacer)) &&
    !ledger.unrenderedRewrap() &&
    renderedList?.height
      ? renderedList
      : undefined;
  // Never call `virtualizer.getTotalSize()` while `heldList` is truthy.
  const listHeight = heldList ? Number.parseFloat(heldList.height) : virtualizer.getTotalSize();

  const windowItems = virtualizer.getVirtualItems();
  const mountedRowKeysRef = useRef<ReadonlySet<VirtualItem['key']>>(undefined);
  const mountedRowKeys = mountedRowKeysRef.current;
  const virtualItems =
    deferRowReport && !ledger.rowReportWindowMoved?.() && mountedRowKeys
      ? windowItems.filter((item) => mountedRowKeys.has(item.key))
      : windowItems;
  useLayoutEffect(() => {
    prevItemCountRef.current = itemCount;
    mountedRowKeysRef.current = new Set(virtualItems.map((item) => item.key));
  });

  const deferredRowReportRender = !!heldList || virtualItems.length !== windowItems.length;
  // The ledger releases its own hold outside ResizeObserver delivery. Other deferrals
  // can resolve in a follow-up render, including across consecutive deferred commits.
  useEffect(() => {
    if (deferredRowReportRender && !ledger.rowReportHoldActive?.()) forceRender();
  });

  const holdOffset = readVirtualizerHoldOffset(virtualizer);
  const heldEndSpacer =
    !latestAtTop && heldList && holdOffset === 0 && itemCount > 0
      ? computeHeldEndSpacer(
          virtualizer.measurementsCache[itemCount - 1]?.end,
          listHeight,
          virtualInnerRef.current,
          contentRef.current,
          startAligned
        )
      : 0;

  return {
    virtualItems,
    listHeight,
    listHeightHeld: !!heldList,
    heldEndSpacer,
    holdOffset,
    pendingListShrinkPx,
  };
};

const directTargetSpacer = (
  ctx: Parameters<DirectLiveEndPinFollow>[0],
  content: HTMLElement | null,
  startAligned: boolean
): number | undefined => {
  const { virtualInner, measurements } = ctx;
  const renderedHeight = Number.parseFloat(virtualInner.style.height) || 0;
  if (renderedHeight <= 0 || measurements.length === 0) return undefined;
  return computeHeldEndSpacer(
    measurements[measurements.length - 1]?.end,
    renderedHeight,
    virtualInner,
    content,
    startAligned
  );
};

const followDirectLiveEnd = (
  ctx: Parameters<DirectLiveEndPinFollow>[0],
  targetSpacer: number | undefined
): number | undefined => {
  if (targetSpacer === undefined) return undefined;
  const { scrollElement, virtualInner, measurements, setSpacerHeight, writeScrollTop } = ctx;
  setSpacerHeight(targetSpacer);
  // Direct placement has moved the tiles, but the held sizer still includes any pending shrink.
  const pendingShrink = listShrinkNotRendered(virtualInner, measurements);
  const bottom = Math.max(
    0,
    scrollElement.scrollHeight - scrollElement.clientHeight - pendingShrink
  );
  if (pendingShrink >= 1 && Math.abs(scrollElement.scrollTop - bottom) < AT_HELD_LIST_END_PX) {
    return undefined;
  }
  return writeScrollTop(bottom);
};

export type ThreadOpeningPinOptions = Pick<
  RoomFocusScrollControllerOptions,
  | 'contentRef'
  | 'listHeightHeld'
  | 'pendingListShrinkPx'
  | 'readMeasurementCorrectionPx'
  | 'registerLiveEndPin'
  | 'startAligned'
  | 'isThreadOpenBottomPinSuppressed'
  | 'requestThreadOpenBottomPin'
  | 'scrollRef'
  | 'scrollThreadToEnd'
  | 'setAtBottom'
  | 'threadEventsLength'
  | 'threadId'
  | 'threadInitialRenderMode'
  | 'threadLatestOpenPending'
  | 'threadOpenedAtLatest'
  | 'threadUserScrolled'
  | 'widthReflowRef'
>;

const readThreadOpeningPinArea = (o: ThreadOpeningPinOptions): HTMLElement | null => {
  const scrollArea = o.scrollRef.current;
  if (!o.threadId || !scrollArea) return null;
  const eligible = shouldPinThreadToBottomOnOpen({
    suppressOpenBottomPin: o.isThreadOpenBottomPinSuppressed(),
    threadId: o.threadId,
    threadLatestOpenPending: o.threadLatestOpenPending,
    threadOpenedAtLatest: o.threadOpenedAtLatest,
    hasUserScrollIntent: o.threadUserScrolled,
    threadInitialRenderMode: o.threadInitialRenderMode,
    threadEventCount: o.threadEventsLength,
  });
  return eligible ? scrollArea : null;
};

/**
 * A thread opened at its newest row is held there while its rows arrive and measure, until the
 * reader's first gesture or a jump target suppresses the opening pin.
 */
const tryPinThreadOpening = (o: ThreadOpeningPinOptions, scrollArea: HTMLElement): boolean => {
  if (!o.requestThreadOpenBottomPin()) return false;
  if (o.scrollThreadToEnd) o.scrollThreadToEnd(false);
  else scrollToBottom(scrollArea, 'instant');
  return true;
};

export const useThreadOpeningPin = (o: ThreadOpeningPinOptions): void => {
  const optsRef = useLatestRef(o);
  const pinnedInCommitRef = useRef(false);
  const pinnedPositionRef = useRef<{ top: number; correction: number }>(undefined);
  useLayoutEffect(() => {
    const cur = optsRef.current;
    const scrollArea = readThreadOpeningPinArea(cur);
    if (!scrollArea) return;
    if (
      !isAtHeldListEnd(scrollArea, cur.listHeightHeld, cur.pendingListShrinkPx) &&
      !tryPinThreadOpening(cur, scrollArea)
    ) {
      return;
    }
    cur.widthReflowRef?.current.noteThreadOpeningPin?.();
    cur.setAtBottom(true);
    pinnedInCommitRef.current = true;
    pinnedPositionRef.current = {
      top: scrollArea.scrollTop,
      correction: cur.readMeasurementCorrectionPx?.() ?? 0,
    };
  }, [
    optsRef,
    o.readMeasurementCorrectionPx,
    o.isThreadOpenBottomPinSuppressed,
    o.requestThreadOpenBottomPin,
    o.scrollRef,
    o.scrollThreadToEnd,
    o.setAtBottom,
    o.threadEventsLength,
    o.threadId,
    o.threadInitialRenderMode,
    o.threadLatestOpenPending,
    o.threadOpenedAtLatest,
    o.threadUserScrolled,
  ]);
  // Rows measure after the commit that pinned them; re-pin if still at our corrected position.
  useLayoutEffect(() => {
    if (pinnedInCommitRef.current) {
      pinnedInCommitRef.current = false;
      return;
    }
    const scrollArea = readThreadOpeningPinArea(o);
    if (!scrollArea) return;
    const correction = o.readMeasurementCorrectionPx?.() ?? 0;
    if (
      distanceBelowView(scrollArea) <= 1 ||
      isAtHeldListEnd(scrollArea, o.listHeightHeld, o.pendingListShrinkPx)
    ) {
      pinnedPositionRef.current = { top: scrollArea.scrollTop, correction };
      return;
    }
    const prev = pinnedPositionRef.current;
    if (!prev || scrollArea.scrollTop < prev.top + correction - prev.correction - 1) return;
    if (!tryPinThreadOpening(o, scrollArea)) return;
    pinnedPositionRef.current = { top: scrollArea.scrollTop, correction };
  });
  useLayoutEffect(() => {
    const registerLiveEndPin = o.registerLiveEndPin;
    if (!registerLiveEndPin) return undefined;
    return registerLiveEndPin((ctx) => {
      const cur = optsRef.current;
      const scrollArea = readThreadOpeningPinArea(cur);
      if (!scrollArea) return false;
      const prev = pinnedPositionRef.current;
      if (!prev) return false;
      const correction = cur.readMeasurementCorrectionPx?.() ?? 0;
      if (scrollArea.scrollTop < prev.top + correction - prev.correction - 1) return false;
      const written = followDirectLiveEnd(
        ctx,
        directTargetSpacer(ctx, cur.contentRef?.current ?? null, cur.startAligned ?? true)
      );
      if (written !== undefined) {
        pinnedPositionRef.current = { top: written, correction };
      }
      return true;
    });
  }, [o.registerLiveEndPin, optsRef]);
};

export type TimelineLiveEndViewState = {
  view: string | undefined;
  roomId: string | undefined;
};

export type TimelineLiveEndOptions = {
  /** The rows pinned at the latest end: the room's, an open thread's once scrolled, or none. */
  surface?: 'room' | 'thread';
  itemCount?: number;
  virtualizer?: Pick<Virtualizer<HTMLDivElement, Element>, 'scrollToIndex' | 'cancelScroll'>;
  /** Whether this commit keeps the list's old height over rows that changed size. */
  listHeightHeld?: boolean;
  /** Whether opening this room shows its newest row (not its unread marker or an event). */
  opensAtLatest?: boolean;
  /** Whether a same-room view or sort change opens at latest rather than keeping an event in view. */
  sameRoomOpensAtLatest?: boolean;
  /** Whether the room's newest row is its first (`scrollToLatestEnd`). */
  latestAtTop?: boolean;
  roomId?: string;
  scrollElement: HTMLElement | null;
  /** The bottom pins asked for: each new `count` that a commit sees asks for the newest row. */
  scrollToBottomRef?: MutableRefObject<ScrollToBottomState>;
  widthReflowRef?: RefObject<WidthReflowControl>;
  /** Registers active live-end pin ownership for direct ResizeObserver placement. */
  registerLiveEndPin?: TimelineScrollLedgerController['registerLiveEndPin'];
  /** Whether the list is start-aligned inside `contentRef` (for held spacer slack). */
  startAligned?: boolean;
  committedView?: string;
  /** Persistent committed view/room state across remounts (e.g. RoomSurface ↔ Compact switches). */
  viewStateRef?: MutableRefObject<TimelineLiveEndViewState>;
  focusItem?: RoomTimelineFocusItem;
  /** Runs at each gesture or scroll that hands the position to the reader in the room view. */
  onReaderGesture?: () => void;
  /**
   * The room that rows which shrank still take in the list until React renders it
   * (`listShrinkNotRendered`).
   */
  pendingListShrinkPx?: () => number;
  /** Applied upward row-measurement scroll corrections (`timelineScrollLedgerController`). */
  readMeasurementCorrectionPx?: () => number;
  /** Scroll content container observed for streaming-growth follow and end clamping. */
  contentRef?: RefObject<HTMLElement | null>;
  /** Footer height probe observed alongside `contentRef` to clamp past-end scroll positions. */
  footerProbeRef?: RefObject<HTMLElement | null>;
  bottomFollow?: BottomFollowOwner;
  shouldApplyBottomPin?: (count: number) => boolean;
  matchesReply?: (replyId: string) => boolean;
  /** Whether the timeline is currently at its live end (not scrolled into older history). */
  atLiveEndRef?: MutableRefObject<boolean>;
  /** Live streaming reply frame store for the current client. */
  liveReplies?: LiveReplyStore;
};

type LiveEndPin = {
  count: number;
  followGrowth: boolean;
  pinnedTop?: number;
  pinnedClientHeight?: number;
  pinnedCorrection?: number;
};

const hasPinLeftEdge = (
  pin: LiveEndPin | undefined,
  scrollElement: HTMLElement | null | undefined,
  latestAtTop: boolean,
  pendingListShrinkPx?: () => number,
  readMeasurementCorrectionPx?: () => number
): boolean => {
  if (!pin?.followGrowth || pin.pinnedTop === undefined || !scrollElement) return false;
  if (
    isAtLatestEdge(scrollElement, latestAtTop) ||
    (!latestAtTop && isAtHeldListEnd(scrollElement, true, pendingListShrinkPx))
  ) {
    return false;
  }
  if (
    pin.pinnedClientHeight !== undefined &&
    scrollElement.clientHeight !== pin.pinnedClientHeight
  ) {
    return false;
  }
  const top = scrollElement.scrollTop;
  if (latestAtTop) return top > pin.pinnedTop + 1;
  const correctionDelta = (readMeasurementCorrectionPx?.() ?? 0) - (pin.pinnedCorrection ?? 0);
  return top < pin.pinnedTop + correctionDelta - 1;
};

const recordPinPosition = (
  pin: LiveEndPin | undefined,
  scrollElement: HTMLElement | null | undefined,
  readMeasurementCorrectionPx?: () => number
): void => {
  if (!pin?.followGrowth || !scrollElement) return;
  pin.pinnedTop = scrollElement.scrollTop;
  pin.pinnedClientHeight = scrollElement.clientHeight;
  pin.pinnedCorrection = readMeasurementCorrectionPx?.() ?? 0;
};

/**
 * Owns staying pinned at the timeline's live end across commits and ResizeObserver passes:
 * - pre-paint latest-row pin while a request holds (open, Jump to Latest, send, live follow),
 * - shared reader-intent listeners + capture-phase scroll detection to hand ownership back,
 * - one late passive ResizeObserver that follows live streaming growth and then clamps past-end
 *   scroll positions against unrendered list shrink.
 */
export const useTimelineLiveEnd = ({
  surface,
  itemCount = 0,
  virtualizer,
  listHeightHeld,
  opensAtLatest = false,
  sameRoomOpensAtLatest = true,
  latestAtTop = false,
  roomId,
  scrollElement,
  scrollToBottomRef,
  widthReflowRef,
  registerLiveEndPin,
  startAligned = false,
  committedView,
  viewStateRef,
  focusItem,
  onReaderGesture,
  pendingListShrinkPx,
  readMeasurementCorrectionPx,
  contentRef,
  footerProbeRef,
  bottomFollow: sharedBottomFollow,
  shouldApplyBottomPin,
  matchesReply,
  atLiveEndRef,
  liveReplies,
}: TimelineLiveEndOptions): void => {
  const fallbackOwner = useRef<BottomFollowOwner>(undefined);
  fallbackOwner.current ??= createBottomFollowOwner(() => scrollToBottomRef?.current.count ?? 0);
  const bottomFollow = sharedBottomFollow ?? fallbackOwner.current;
  const canApplyPin = (count: number) => (shouldApplyBottomPin ?? bottomFollow.shouldApply)(count);
  const openingRef = useRef(opensAtLatest && !focusItem?.scrollTo);
  const pinRef = useRef<LiveEndPin>(undefined);
  const initialOpenRef = useRef(true);
  const seenCountRef = useRef(scrollToBottomRef?.current.count ?? 0);
  const seenFocusRef = useRef(focusItem);
  const internalViewStateRef = useRef<TimelineLiveEndViewState>({ view: committedView, roomId });
  const activeViewStateRef = viewStateRef ?? internalViewStateRef;
  const latestRef = useLatestRef({
    surface,
    itemCount,
    virtualizer,
    onReaderGesture,
    latestAtTop,
    pendingListShrinkPx,
    readMeasurementCorrectionPx,
    scrollToBottomRef,
    widthReflowRef,
    matchesReply,
    shouldApplyBottomPin,
    contentRef,
    startAligned,
  });

  useLayoutEffect(() => {
    if (!registerLiveEndPin) return undefined;
    return registerLiveEndPin((ctx) => {
      const cur = latestRef.current;
      if (!cur.surface || cur.latestAtTop || cur.itemCount === 0) return false;
      if (cur.widthReflowRef?.current.ownsHeldOffset?.()) return false;
      if (isDisclosureRevealActive(ctx.scrollElement)) {
        pinRef.current = undefined;
        return false;
      }
      const canApply = cur.shouldApplyBottomPin ?? bottomFollow.shouldApply;
      const pin = pinRef.current;
      let cachedTargetSpacer: number | undefined;
      let hasTargetSpacer = false;
      const readTargetSpacer = () => {
        if (!hasTargetSpacer) {
          hasTargetSpacer = true;
          cachedTargetSpacer = directTargetSpacer(
            ctx,
            cur.contentRef?.current ?? null,
            cur.startAligned
          );
        }
        return cachedTargetSpacer;
      };
      const pendingShrink = () => {
        const listShrink = listShrinkNotRendered(ctx.virtualInner, ctx.measurements);
        const targetSpacer = readTargetSpacer();
        const spacerShrink =
          targetSpacer === undefined
            ? 0
            : Math.max(0, ctx.spacerHeight - Math.max(0, Math.ceil(targetSpacer)));
        return listShrink + spacerShrink;
      };
      const pinLeft =
        !bottomFollow.isArmed() &&
        hasPinLeftEdge(
          pin,
          ctx.scrollElement,
          cur.latestAtTop,
          pendingShrink,
          cur.readMeasurementCorrectionPx
        );
      const pinAllowed = pin !== undefined && !pinLeft && canApply(pin.count);
      if (!pinAllowed) pinRef.current = undefined;
      const pending = cur.scrollToBottomRef?.current;
      const pendingAllowed =
        pending !== undefined &&
        pending.count !== seenCountRef.current &&
        pending.footerPinDeferred === undefined &&
        canApply(pending.count);
      const hasRequest =
        (openingRef.current && bottomFollow.isArmed()) || pinAllowed || pendingAllowed;
      if (!hasRequest) return false;
      followDirectLiveEnd(ctx, readTargetSpacer());
      recordPinPosition(pinRef.current, ctx.scrollElement, cur.readMeasurementCorrectionPx);
      return true;
    });
  }, [bottomFollow, latestRef, registerLiveEndPin]);

  useLayoutEffect(() => {
    if (activeViewStateRef.current.view !== committedView) {
      const sameRoom = activeViewStateRef.current.roomId === roomId;
      activeViewStateRef.current = { view: committedView, roomId };
      openingRef.current =
        ((sameRoom && sameRoomOpensAtLatest) || opensAtLatest) && !focusItem?.scrollTo;
      pinRef.current = undefined;
      if (!openingRef.current) bottomFollow.disarm();
      initialOpenRef.current = true;
    }
    if (initialOpenRef.current && surface === 'room') {
      initialOpenRef.current = false;
      if (openingRef.current) bottomFollow.arm();
    }
  }, [
    activeViewStateRef,
    bottomFollow,
    committedView,
    focusItem,
    opensAtLatest,
    roomId,
    sameRoomOpensAtLatest,
    surface,
  ]);

  // Every commit compares the count as it is then: a render that React bails out of keeps the
  // count it read without running its effects, so effect dependencies would miss that pin.
  useLayoutEffect(() => {
    if (!scrollToBottomRef) return;
    const { count, footerPinDeferred, followGrowth } = scrollToBottomRef.current;
    if (count === seenCountRef.current) return;
    seenCountRef.current = count;
    // Footer requests are one-shot geometry corrections owned by the focus controller.
    if (footerPinDeferred !== undefined) return;
    pinRef.current = canApplyPin(count) ? { count, followGrowth: !!followGrowth } : undefined;
  });

  useLayoutEffect(() => {
    const prevFocus = seenFocusRef.current;
    if (prevFocus === focusItem) return;
    seenFocusRef.current = focusItem;
    // A jump to an event owns the position, but tracking an expired focus does not.
    if (
      focusItem &&
      (prevFocus?.eventId !== focusItem.eventId || focusItem.scrollTo || focusItem.highlight)
    ) {
      openingRef.current = false;
      pinRef.current = undefined;
      bottomFollow.disarm();
    }
  }, [bottomFollow, focusItem]);

  // Switching to a thread must not carry over the room's opening pin.
  const surfaceAtLastCommitRef = useRef(surface);
  useLayoutEffect(() => {
    if (surfaceAtLastCommitRef.current === surface) return;
    surfaceAtLastCommitRef.current = surface;
    if (surface === 'thread') openingRef.current = false;
  });

  useLayoutEffect(() => {
    const pin = pinRef.current;
    const pinLeft =
      !bottomFollow.isArmed() &&
      hasPinLeftEdge(
        pin,
        scrollElement,
        latestAtTop,
        pendingListShrinkPx,
        readMeasurementCorrectionPx
      );
    const requestAllowed = pin !== undefined && !pinLeft && canApplyPin(pin.count);
    if (!requestAllowed) pinRef.current = undefined;
    if (
      !surface ||
      itemCount === 0 ||
      !((openingRef.current && bottomFollow.isArmed()) || requestAllowed)
    )
      return;
    // Do not consume an allowed request or clear a hold owned by reflow or core.
    if (widthReflowRef?.current.ownsHeldOffset?.()) return;
    if (scrollElement && isDisclosureRevealActive(scrollElement)) {
      pinRef.current = undefined;
      return;
    }
    if (!bottomFollow.isArmed() && !pin?.followGrowth) pinRef.current = undefined;
    if (virtualizer) clearVirtualizerHoldOffset(virtualizer);
    if (surface === 'room' && latestAtTop) {
      virtualizer?.cancelScroll();
      scrollElement?.scrollTo({ top: 0 });
      recordPinPosition(pinRef.current, scrollElement, readMeasurementCorrectionPx);
      return;
    }
    // A commit that holds the list's height over rows that shrank ends the list below its newest
    // row (`listShrinkNotRendered`). A reader the correction for those rows left where the list
    // will end is at the newest row: the end the list has now would show a blank band above the
    // composer for a frame. Any other reader is brought to the end the list has.
    if (isAtHeldListEnd(scrollElement, listHeightHeld, pendingListShrinkPx)) {
      recordPinPosition(pinRef.current, scrollElement, readMeasurementCorrectionPx);
      return;
    }
    if (surface === 'room') virtualizer?.scrollToIndex(itemCount - 1, { align: 'end' });
    else if (scrollElement) scrollToBottom(scrollElement, 'instant');
    recordPinPosition(pinRef.current, scrollElement, readMeasurementCorrectionPx);
  });

  useEffect(() => {
    if (!scrollElement) return undefined;
    const listEnd = () =>
      Math.max(
        0,
        scrollElement.scrollHeight -
          scrollElement.clientHeight -
          (latestRef.current.pendingListShrinkPx?.() ?? 0)
      );
    const content = contentRef?.current ?? null;
    const probe = footerProbeRef?.current ?? null;
    const follow = content && liveReplies && atLiveEndRef && roomId !== undefined;
    const roomFrameCount = () =>
      roomId !== undefined ? (liveReplies?.frameCountFor(roomId) ?? 0) : 0;
    const hasNewFrame = () =>
      roomId !== undefined &&
      (liveReplies?.hasFrameSince(roomId, framesAtGesture, latestRef.current.matchesReply) ??
        false);
    const followsNow = () => bottomFollow.isFollowing(scrollElement, latestRef.current.latestAtTop);
    const hasLivePin = () => {
      const cur = latestRef.current;
      const canApply = cur.shouldApplyBottomPin ?? bottomFollow.shouldApply;
      const pin = pinRef.current;
      if (pin?.followGrowth) {
        const pinLeft =
          !bottomFollow.isArmed() &&
          hasPinLeftEdge(
            pin,
            scrollElement,
            cur.latestAtTop,
            cur.pendingListShrinkPx,
            cur.readMeasurementCorrectionPx
          );
        const allowed = !pinLeft && canApply(pin.count);
        if (!allowed) pinRef.current = undefined;
        return allowed;
      }
      const pending = cur.scrollToBottomRef?.current;
      return (
        pending !== undefined &&
        !!pending.followGrowth &&
        pending.count !== seenCountRef.current &&
        pending.footerPinDeferred === undefined &&
        canApply(pending.count)
      );
    };
    let pinned = followsNow();
    let contentHeight: number | undefined;
    let framesAtGesture = roomFrameCount();
    let followRevision = bottomFollow.readRevision();
    let seenScrollHeight = scrollElement.scrollHeight;
    let lastTop = scrollElement.scrollTop;
    let lastViewportHeight = scrollElement.clientHeight;
    const recordScrollGeometry = () => {
      seenScrollHeight = scrollElement.scrollHeight;
      lastViewportHeight = scrollElement.clientHeight;
    };
    let atObservedEdge = isAtLatestEdge(scrollElement, latestRef.current.latestAtTop);
    const resetGrowthFollow = (atEdge = false) => {
      followRevision = bottomFollow.readRevision();
      pinned = false;
      atObservedEdge = atEdge;
      framesAtGesture = roomFrameCount();
    };
    const release = () => {
      const cur = latestRef.current;
      bottomFollow.disarm();
      openingRef.current = false;
      pinRef.current = undefined;
      if (cur.scrollToBottomRef) seenCountRef.current = cur.scrollToBottomRef.current.count;
      cur.virtualizer?.cancelScroll();
      cur.onReaderGesture?.();
      // Cancel explicit ownership, but a gesture clamped at the edge need not emit a scroll.
      resetGrowthFollow(isAtLatestEdge(scrollElement, cur.latestAtTop));
    };
    // Run before the virtualizer's synchronous scroll render can replay a pin. Only an already
    // pinned reader can be clamped by the composer shrinking in the same pass as a live frame.
    const followScroll = () => {
      if (followRevision !== bottomFollow.readRevision()) resetGrowthFollow();
      const { scrollTop: top, scrollHeight, clientHeight } = scrollElement;
      const { latestAtTop: atTop } = latestRef.current;
      const atEdge = isAtLatestEdge({ scrollHeight, scrollTop: top, clientHeight }, atTop);
      const grew = scrollElement.scrollHeight > seenScrollHeight;
      const clampedInGrowth = !atTop && pinned && grew && (hasNewFrame() || hasLivePin());
      const away = atTop ? top > lastTop : top < lastTop;
      const max = scrollHeight - clientHeight;
      // A list/footer shrink or core's correction can move scrollTop away from its previous
      // value without reader intent. A same-layout scroll away has no such explanation.
      const ownedWrite = readLiveClassificationOffset(latestRef.current.virtualizer) === null;
      let pendingShrink = false;
      if (!atTop && !atEdge && (pinned || hasLivePin())) {
        const end = listEnd();
        pendingShrink = max > end && Math.abs(top - end) <= TIMELINE_FOLLOW_BOTTOM_THRESHOLD_PX;
      }
      const layoutScroll = clientHeight !== lastViewportHeight || ownedWrite || pendingShrink;
      if (!atEdge && away && !clampedInGrowth && !layoutScroll) release();
      else if (atEdge || pendingShrink) {
        recordPinPosition(
          pinRef.current,
          scrollElement,
          latestRef.current.readMeasurementCorrectionPx
        );
      }
      if (!grew) atObservedEdge = atEdge;
      lastTop = top;
      lastViewportHeight = clientHeight;
    };
    const onPassiveScroll = () => {
      // Never acquire follow permission from a scroll report (including browser clamps).
      if (pinned && scrollElement.scrollHeight <= seenScrollHeight) pinned = followsNow();
    };

    let observer: ResizeObserver | undefined;
    if (content && (follow || probe) && typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver((entries) => {
        if (followRevision !== bottomFollow.readRevision()) resetGrowthFollow();
        const held = latestRef.current.widthReflowRef?.current.ownsHeldOffset?.();
        if (follow) {
          const entry = entries.find(({ target }) => target === content);
          if (entry) {
            const grew = contentHeight !== undefined && entry.contentRect.height > contentHeight;
            const shrank = contentHeight !== undefined && entry.contentRect.height < contentHeight;
            contentHeight = entry.contentRect.height;
            recordScrollGeometry();
            if (isDisclosureRevealActive(scrollElement)) {
              framesAtGesture = roomFrameCount();
              pinRef.current = undefined;
              pinned = followsNow();
            } else if (grew && atLiveEndRef.current && !held) {
              const explicitPin = bottomFollow.isArmed() || hasLivePin();
              const framed = (explicitPin || pinned || atObservedEdge) && hasNewFrame();
              if (explicitPin || framed) {
                scrollElement.scrollTo({
                  top: latestRef.current.latestAtTop ? 0 : listEnd(),
                  behavior: 'instant',
                });
                recordPinPosition(
                  pinRef.current,
                  scrollElement,
                  latestRef.current.readMeasurementCorrectionPx
                );
                if (framed) {
                  bottomFollow.onSettledAtEnd();
                  openingRef.current = false;
                }
                pinned = true;
              } else {
                pinned = followsNow();
              }
            } else if (shrank || grew) {
              pinned = followsNow();
            }
            atObservedEdge = isAtLatestEdge(scrollElement, latestRef.current.latestAtTop);
          } else {
            recordScrollGeometry();
          }
        }
        if (probe && !held) {
          const end = listEnd();
          if (scrollElement.scrollTop > end) {
            scrollElement.scrollTop = end;
            recordPinPosition(
              pinRef.current,
              scrollElement,
              latestRef.current.readMeasurementCorrectionPx
            );
          }
        }
      });
      observer.observe(content);
      if (probe) observer.observe(probe);
    }

    const releasedEvents = new WeakSet<Event>();
    const onReaderIntent = (event?: Event) => {
      if (event) {
        if (releasedEvents.has(event)) return;
        releasedEvents.add(event);
      }
      release();
    };
    const doc = scrollElement.ownerDocument;
    // Listen on document capture so reader intent releases pins before capture listeners on
    // scrollElement (such as timeline selection) can flush a synchronous React commit mid-click.
    const onDocumentReaderIntent = (event: Event) => {
      const target = event.target as Node | null;
      if (
        target &&
        typeof target.nodeType === 'number' &&
        typeof scrollElement.contains === 'function' &&
        scrollElement.contains(target)
      ) {
        onReaderIntent(event);
      }
    };
    READER_INTENT_EVENTS.forEach((name) => {
      doc?.addEventListener(name, onDocumentReaderIntent, { passive: true, capture: true });
      scrollElement.addEventListener(name, onReaderIntent, { passive: true, capture: true });
    });
    scrollElement.addEventListener('touchmove', onReaderIntent, { passive: true, capture: true });
    scrollElement.addEventListener('scroll', followScroll, { capture: true, passive: true });
    if (follow) {
      scrollElement.addEventListener('scroll', onPassiveScroll, { passive: true });
    }
    return () => {
      observer?.disconnect();
      READER_INTENT_EVENTS.forEach((name) => {
        doc?.removeEventListener(name, onDocumentReaderIntent, true);
        scrollElement.removeEventListener(name, onReaderIntent, true);
      });
      scrollElement.removeEventListener('touchmove', onReaderIntent, true);
      scrollElement.removeEventListener('scroll', followScroll, { capture: true });
      if (follow) scrollElement.removeEventListener('scroll', onPassiveScroll);
    };
  }, [
    atLiveEndRef,
    contentRef,
    footerProbeRef,
    bottomFollow,
    latestRef,
    liveReplies,
    roomId,
    scrollElement,
  ]);
};
