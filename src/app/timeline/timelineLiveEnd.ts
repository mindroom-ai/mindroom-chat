import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  type MutableRefObject,
  type RefObject,
} from 'react';
import type { VirtualItem, Virtualizer } from '@tanstack/react-virtual';
import type { MatrixEvent, Room } from 'matrix-js-sdk';
import { hasOwnTerminalStreamMetadata } from '../matrix/protocol/aiRun';
import { exactThreadReceiptState, isAfterThreadReceipt } from '../matrix/receiptReadTs';
import { isReadableEdit } from '../matrix/room';
import {
  isAtLatestEdge,
  TIMELINE_FOLLOW_BOTTOM_THRESHOLD_PX,
} from '../event-store/timeline/timelineScrollUtils';
import {
  requestBottomPin,
  type BottomFollowOwner,
  type ScrollToBottomState,
} from './bottomFollowOwner';
import { IN_MESSAGE_NAVIGATION_EVENT, scrollToBottom } from '../lib/dom';
import { useLatestRef } from '../lib/hooks/useLatestRef';
import { isTextEditor } from '../lib/textEditor';
import type { LiveReplyStore } from '../messages/live/liveReplyStore';
import { isDisclosureRevealActive } from '../ui/disclosureReveal';
import { THREAD_HEADER_ATTRIBUTE } from '../ui/styles/threadHeaderInset';
import type { RoomTimelineFocusItem } from './roomFocusScrollController';
import { READER_INTENT_EVENTS, waitForScrollQuiescence } from './scrollQuiescence';
import type { ThreadViewportTrace } from './threadViewportTrace';
import { listShrinkNotRendered } from './timelineListShrink';
import { hasMeasuredThreadOpeningWindow, threadUnreadOpeningTop } from './timelineOpeningGeometry';
import type {
  DirectLiveEndPinFollow,
  TimelineScrollLedgerController,
  WidthReflowControl,
} from './timelineScrollLedgerController';
import {
  canWriteScroll,
  clearVirtualizerHoldOffset,
  hasAnySmoothScrollPhase,
  hasPendingVirtualizerAnchor,
  readLiveClassificationOffset,
  readPendingVirtualizerLanding,
  readVirtualizerHoldOffset,
} from './virtualizerPort';

/** How near the end a held list will have a reader counts as there (rows measure in whole px). */
const AT_HELD_LIST_END_PX = 2;

const VERTICAL_SCROLL_KEYS = new Set(['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End']);
// Inspect the activated control, not an enclosing disclosure or a popup's aria-expanded state.
// Mark row-owned viewer openers as disclosures so capture can anchor the row before it unmounts.
// The timeline-owned image gallery outlives its row and does not need this handoff.
const CLICK_CONTROL =
  'summary, button, a[href], input, select, textarea, [role="button"], [role="link"], [role="menuitem"]';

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
  targetSpacer: number | undefined,
  trace?: ThreadViewportTrace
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
  const written = writeScrollTop(bottom);
  if (bottom > 1) trace?.('placement', scrollElement, { targetTop: Math.round(bottom) });
  return written;
};

export interface TimelineLiveEndOptions {
  /** Scroll movement owned by row measurement, including already rendered corrections. */
  readMeasurementCorrectionPx?: () => number;
  /** Whether this commit keeps the list's old height over rows that changed size. */
  listHeightHeld?: boolean;
  /** Unrendered row shrink still included in the held list height (`listShrinkNotRendered`). */
  pendingListShrinkPx?: () => number;
  /** Registers an active opening bottom pin for direct ResizeObserver placement. */
  registerLiveEndPin?: TimelineScrollLedgerController['registerLiveEndPin'];
  widthReflowRef?: RefObject<WidthReflowControl>;
  /** Scroll content container used to subtract short-list slack when sizing the held spacer. */
  contentRef?: RefObject<HTMLElement | null>;
  /** Whether the list is start-aligned inside `contentRef`. */
  startAligned?: boolean;
  /** The rows pinned at the latest end: the room's, an open thread's, or none. */
  surface?: 'room' | 'thread';
  threadOpening?: {
    visit: string;
    trace?: ThreadViewportTrace;
    hasRows: boolean;
    hidden?: boolean;
    lastTile?: number | undefined;
    landed?: () => void;
    unread?: {
      divider: RefObject<HTMLElement | null>;
      virtualizer: Parameters<typeof hasMeasuredThreadOpeningWindow>[2] &
        Pick<Virtualizer<HTMLDivElement, Element>, 'scrollToOffset'>;
    };
    room?: Room;
    threadId?: string;
    scrollThreadToEnd: () => void;
    setAtBottom: (value: boolean) => void;
  };
  recordReaderChoice?: TimelineScrollLedgerController['recordReaderChoice'];
  hasThreadReaderChoice?: TimelineScrollLedgerController['hasThreadReaderChoice'];
  itemCount?: number;
  virtualizer?: Pick<Virtualizer<HTMLDivElement, Element>, 'scrollToIndex' | 'cancelScroll'>;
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
  committedView?: string;
  /** Persistent committed view/room state across remounts (e.g. RoomSurface ↔ Compact switches). */
  viewStateRef?: MutableRefObject<TimelineLiveEndViewState>;
  focusItem?: RoomTimelineFocusItem;
  /** Runs at each gesture or scroll that hands the position to the reader. */
  onReaderGesture?: () => void;
  /** Footer height probe observed alongside `contentRef` to clamp past-end scroll positions. */
  footerProbeRef?: RefObject<HTMLElement | null>;
  bottomFollow: BottomFollowOwner;
  matchesReply?: (replyId: string) => boolean;
  /** Whether the timeline is currently at its live end (not scrolled into older history). */
  atLiveEndRef?: MutableRefObject<boolean>;
  /** Live streaming reply frame store for the current client. */
  liveReplies?: LiveReplyStore;
}

export type TimelineLiveEndViewState = {
  view: string | undefined;
  roomId: string | undefined;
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

/**
 * Owns staying pinned at the timeline's live end across commits and ResizeObserver passes:
 * - pre-paint latest-row pin while a request holds (open, Jump to Latest, send, live follow),
 * - shared reader-intent listeners + capture-phase scroll detection to hand ownership back,
 * - one late passive ResizeObserver that follows live streaming growth and then clamps past-end
 *   scroll positions against unrendered list shrink.
 */
export const useTimelineLiveEnd = (options: TimelineLiveEndOptions) => {
  const {
    surface,
    threadOpening,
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
    pendingListShrinkPx,
    contentRef,
    footerProbeRef,
    bottomFollow,
    atLiveEndRef,
    liveReplies,
  } = options;
  const visit = threadOpening?.visit;
  const roomOpeningRef = useRef(surface === 'room' && opensAtLatest && !focusItem?.scrollTo);
  const openingPositionRef = useRef<{ revision: number; top: number; correction: number }>(
    undefined
  );
  const pinRef = useRef<LiveEndPin>(undefined);
  const initialOpenRef = useRef(true);
  const seenCountRef = useRef(scrollToBottomRef?.current.count ?? 0);
  const seenFocusRef = useRef(focusItem);
  const internalViewStateRef = useRef<TimelineLiveEndViewState>({ view: committedView, roomId });
  const activeViewStateRef = viewStateRef ?? internalViewStateRef;
  const latestRef = useLatestRef({ ...options, itemCount, latestAtTop, startAligned });

  const threadWriteSafe = useCallback(
    (element: HTMLElement) => {
      const cur = latestRef.current;
      return (
        bottomFollow.canAutoWrite() &&
        canWriteScroll(cur.virtualizer) &&
        !hasAnySmoothScrollPhase(cur.virtualizer) &&
        readVirtualizerHoldOffset(cur.virtualizer) === 0 &&
        !cur.widthReflowRef?.current.ownsHeldOffset?.() &&
        !isDisclosureRevealActive(element)
      );
    },
    [bottomFollow, latestRef]
  );
  const readOpening = useCallback(
    (element: HTMLElement) => {
      const cur = latestRef.current;
      const opening = cur.threadOpening;
      if (!opening || !bottomFollow.isOpeningThread(opening.visit)) return;
      if (isDisclosureRevealActive(element)) {
        opening.trace?.('loss', element);
        bottomFollow.disarm();
        return;
      }
      if (!opening.hasRows) return;
      if (!threadWriteSafe(element)) {
        opening.trace?.('blocked', element);
        return;
      }
      const prev = openingPositionRef.current;
      const revision = bottomFollow.readRevision();
      const correction = cur.readMeasurementCorrectionPx?.() ?? 0;
      // A divider can supersede the provisional Latest position before rows are revealed.
      if (opening.unread) openingPositionRef.current = undefined;
      else if (prev?.revision === revision) {
        const top = element.scrollTop;
        const expectedTop =
          readPendingVirtualizerLanding(cur.virtualizer, top) ??
          prev.top + correction - prev.correction;
        if (top < expectedTop - 1 && distanceBelowView(element) > 1) {
          opening.trace?.('loss', element, { expectedTop: Math.max(0, Math.round(expectedTop)) });
          bottomFollow.disarm();
          return;
        }
      }
      return { opening, revision, correction };
    },
    [bottomFollow, latestRef, threadWriteSafe]
  );
  const placeThreadOpening = useCallback(
    (element: HTMLElement) => {
      const placement = readOpening(element);
      if (!placement) return false;
      const cur = latestRef.current;
      const { opening, revision, correction } = placement;
      if (opening.unread) {
        const { divider, virtualizer } = opening.unread;
        const marker = divider.current;
        if (!marker || !element.contains(marker)) return true;
        const top = threadUnreadOpeningTop(element, marker);
        if (Math.abs(element.scrollTop - top) > 1)
          virtualizer.scrollToOffset(top, { behavior: 'auto' });
        else if (
          !cur.listHeightHeld &&
          hasMeasuredThreadOpeningWindow(element, marker, virtualizer)
        ) {
          opening.setAtBottom(distanceBelowView(element) <= 1);
          bottomFollow.parkThread();
          opening.landed?.();
        }
        return true;
      }
      const previousTop = element.scrollTop;
      const firstPlacement = openingPositionRef.current?.revision !== revision;
      const needsPlacement =
        distanceBelowView(element) > 1 &&
        !isAtHeldListEnd(element, cur.listHeightHeld, cur.pendingListShrinkPx);
      if (needsPlacement) opening.scrollThreadToEnd();
      cur.widthReflowRef?.current.noteThreadOpeningPin?.();
      openingPositionRef.current = { revision, top: element.scrollTop, correction };
      // A fitting preview can reveal at scrollTop 0; sample the first actual placement write.
      if (needsPlacement) opening.trace?.('placement', element);
      if (firstPlacement || element.scrollTop !== previousTop) opening.setAtBottom(true);
      if (
        opening.landed &&
        opening.lastTile !== undefined &&
        element.clientHeight > 0 &&
        distanceBelowView(element) <= 1 &&
        element.querySelector(`[data-index="${opening.lastTile}"]`) &&
        element.querySelector('[data-message-id]')
      )
        opening.landed();
      return true;
    },
    [bottomFollow, latestRef, readOpening]
  );

  const resolveActivePin = useCallback(
    (
      scrollEl: HTMLElement | null,
      pendingShrink: (() => number) | undefined,
      growthOnly = false
    ): boolean => {
      const cur = latestRef.current;
      const pin = pinRef.current;
      if (pin && (!growthOnly || pin.followGrowth)) {
        const leftEdge =
          !bottomFollow.isArmed() &&
          hasPinLeftEdge(
            pin,
            scrollEl,
            cur.latestAtTop,
            pendingShrink,
            cur.readMeasurementCorrectionPx
          );
        if (!leftEdge && bottomFollow.shouldApply(pin.count)) return true;
        pinRef.current = undefined;
        // Passive growth validates the committed growth pin before considering a newer request.
        if (growthOnly) return false;
      }
      const pending = cur.scrollToBottomRef?.current;
      return (
        pending !== undefined &&
        (!growthOnly || !!pending.followGrowth) &&
        pending.count !== seenCountRef.current &&
        pending.footerPinDeferred === undefined &&
        bottomFollow.shouldApply(pending.count)
      );
    },
    [bottomFollow, latestRef]
  );
  const markPinned = useCallback(
    (scrollEl: HTMLElement | null) => {
      const pin = pinRef.current;
      if (!pin?.followGrowth || !scrollEl) return;
      pin.pinnedTop = scrollEl.scrollTop;
      pin.pinnedClientHeight = scrollEl.clientHeight;
      pin.pinnedCorrection = latestRef.current.readMeasurementCorrectionPx?.() ?? 0;
    },
    [latestRef]
  );

  useLayoutEffect(() => {
    if (!registerLiveEndPin) return undefined;
    return registerLiveEndPin((ctx) => {
      const cur = latestRef.current;
      if (!cur.surface || cur.latestAtTop || cur.itemCount === 0) return false;
      let readTargetSpacer = () => {
        const height = directTargetSpacer(ctx, cur.contentRef?.current ?? null, cur.startAligned);
        readTargetSpacer = () => height;
        return height;
      };
      const opening = readOpening(ctx.scrollElement);
      if (
        opening &&
        !opening.opening.unread &&
        openingPositionRef.current?.revision === opening.revision
      ) {
        const written = followDirectLiveEnd(ctx, readTargetSpacer(), opening.opening.trace);
        if (written !== undefined) {
          openingPositionRef.current = {
            revision: opening.revision,
            top: written,
            correction: opening.correction,
          };
        }
        return true;
      }
      if (cur.surface !== 'thread' && cur.widthReflowRef?.current.ownsHeldOffset?.()) return false;
      if (isDisclosureRevealActive(ctx.scrollElement)) {
        pinRef.current = undefined;
        return false;
      }
      if (cur.surface === 'thread' && !threadWriteSafe(ctx.scrollElement)) return false;
      const pendingShrink = () => {
        const listShrink = listShrinkNotRendered(ctx.virtualInner, ctx.measurements);
        const targetSpacer = readTargetSpacer();
        const spacerShrink =
          targetSpacer === undefined
            ? 0
            : Math.max(0, ctx.spacerHeight - Math.max(0, Math.ceil(targetSpacer)));
        return listShrink + spacerShrink;
      };
      const hasPin = resolveActivePin(ctx.scrollElement, pendingShrink);
      if (!hasPin && !(roomOpeningRef.current && bottomFollow.isArmed())) return false;
      followDirectLiveEnd(ctx, readTargetSpacer());
      markPinned(ctx.scrollElement);
      return true;
    });
  }, [
    bottomFollow,
    latestRef,
    markPinned,
    readOpening,
    registerLiveEndPin,
    resolveActivePin,
    threadWriteSafe,
  ]);

  useLayoutEffect(() => {
    // First-paint holds can empty an already placed preview. Its old offset cannot
    // distinguish a browser clamp from reader motion when rows come back.
    if (threadOpening?.hasRows === false) openingPositionRef.current = undefined;
    if (activeViewStateRef.current.view !== committedView) {
      const sameRoom = activeViewStateRef.current.roomId === roomId;
      activeViewStateRef.current = { view: committedView, roomId };
      roomOpeningRef.current =
        surface === 'room' &&
        ((sameRoom && sameRoomOpensAtLatest) || opensAtLatest) &&
        !focusItem?.scrollTo;
      pinRef.current = undefined;
      if (surface === 'room' && !roomOpeningRef.current) bottomFollow.disarm();
      initialOpenRef.current = true;
    }
    if (initialOpenRef.current && surface === 'room') {
      initialOpenRef.current = false;
      if (roomOpeningRef.current) bottomFollow.arm();
    }

    // A count can change after React renders. Read it at commit, not in effect dependencies.
    const request = scrollToBottomRef?.current;
    if (request && request.count !== seenCountRef.current) {
      const { count, footerPinDeferred, followGrowth } = request;
      seenCountRef.current = count;
      // Footer requests are one-shot geometry corrections owned by the focus controller.
      if (footerPinDeferred === undefined) {
        pinRef.current = bottomFollow.shouldApply(count)
          ? { count, followGrowth: !!followGrowth }
          : undefined;
      }
    }

    const prevFocus = seenFocusRef.current;
    if (prevFocus !== focusItem) {
      seenFocusRef.current = focusItem;
      // A jump to an event owns the position, but tracking an expired focus does not.
      if (
        focusItem &&
        (prevFocus?.eventId !== focusItem.eventId || focusItem.scrollTo || focusItem.highlight)
      ) {
        roomOpeningRef.current = false;
        pinRef.current = undefined;
        bottomFollow.disarm();
      }
    }

    if (surface === 'thread' && scrollElement) {
      // Catch ownership changes outside this hook (e.g. a jump or a row interaction).
      if (threadOpening?.trace && !bottomFollow.isOpeningThread(threadOpening.visit))
        threadOpening.trace('loss', scrollElement);
      if (placeThreadOpening(scrollElement) || !threadWriteSafe(scrollElement)) return;
    }
    const requestAllowed = resolveActivePin(scrollElement, pendingListShrinkPx);
    if (
      !surface ||
      itemCount === 0 ||
      !((roomOpeningRef.current && bottomFollow.isArmed()) || requestAllowed)
    )
      return;
    // Do not consume an allowed request or clear a hold owned by reflow or core.
    if (widthReflowRef?.current.ownsHeldOffset?.()) return;
    if (scrollElement && isDisclosureRevealActive(scrollElement)) {
      pinRef.current = undefined;
      return;
    }
    if (!bottomFollow.isArmed() && !pinRef.current?.followGrowth) pinRef.current = undefined;
    if (virtualizer) clearVirtualizerHoldOffset(virtualizer);
    // At the end of a held list, the row correction has already put the reader where the
    // list will end after shrink renders. Pinning to the current end would reveal a blank band.
    if (surface === 'room' && latestAtTop) {
      virtualizer?.cancelScroll();
      scrollElement?.scrollTo({ top: 0 });
    } else if (!isAtHeldListEnd(scrollElement, listHeightHeld, pendingListShrinkPx)) {
      if (surface === 'room') virtualizer?.scrollToIndex(itemCount - 1, { align: 'end' });
      else if (scrollElement && distanceBelowView(scrollElement) > 1)
        scrollToBottom(scrollElement, 'instant');
    }
    markPinned(scrollElement);
  });

  useLayoutEffect(() => {
    if (!scrollElement) return undefined;
    const doc = scrollElement.ownerDocument;
    const isThread = surface === 'thread';
    const isOpening = () => {
      const visit = latestRef.current.threadOpening?.visit;
      return visit !== undefined && bottomFollow.isOpeningThread(visit);
    };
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
    const heldByContact = () =>
      isThread && (bottomFollow.isContactHeld() || !canWriteScroll(latestRef.current.virtualizer));
    const hasLivePin = () =>
      resolveActivePin(scrollElement, latestRef.current.pendingListShrinkPx, true);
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
    const passiveEdge = () =>
      !bottomFollow.isThreadParked() &&
      isAtLatestEdge(scrollElement, latestRef.current.latestAtTop);
    let atObservedEdge = passiveEdge();
    const resetGrowthFollow = (atEdge = false) => {
      followRevision = bottomFollow.readRevision();
      pinned = false;
      atObservedEdge = atEdge;
      framesAtGesture = roomFrameCount();
    };
    // Sample the actual edge and frame baseline at dismissal, before another frame arrives.
    const stopWatchingRowLayers = bottomFollow.onRowLayersClosed(() =>
      resetGrowthFollow(passiveEdge())
    );
    const release = (keepReaderChoice = false, scrollRelease = false) => {
      const cur = latestRef.current;
      if (cur.threadOpening?.trace && isOpening())
        cur.threadOpening.trace('loss', scrollElement, {
          scrollRelease,
          wasAtEdge: atObservedEdge,
        });
      if (!keepReaderChoice) cur.recordReaderChoice?.(null);
      bottomFollow.disarm();
      roomOpeningRef.current = false;
      pinRef.current = undefined;
      if (cur.scrollToBottomRef) seenCountRef.current = cur.scrollToBottomRef.current.count;
      cur.virtualizer?.cancelScroll();
      cur.onReaderGesture?.();
      // Cancel explicit ownership, but a gesture clamped at the edge need not emit a scroll.
      resetGrowthFollow(!keepReaderChoice && passiveEdge());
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
      const movedDuringContact =
        isThread && bottomFollow.isContactHeld() && Math.abs(top - lastTop) > 1;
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
      const opening = openingPositionRef.current;
      if ((layoutScroll || atEdge) && top !== lastTop && opening?.revision === followRevision) {
        // Remember the landed layout correction, not just the measured height deltas.
        opening.top = top;
        opening.correction = latestRef.current.readMeasurementCorrectionPx?.() ?? 0;
      }
      if (!atEdge && (away || movedDuringContact) && !clampedInGrowth && !layoutScroll)
        release(false, true);
      else if (atEdge || pendingShrink) {
        if (atEdge && top !== lastTop && !layoutScroll && !grew) bottomFollow.returnToThreadEnd();
        markPinned(scrollElement);
      }
      if (!grew && (top !== lastTop || !heldByContact()))
        atObservedEdge = atEdge && !bottomFollow.isThreadParked();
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
          recordScrollGeometry();
          if (entry) {
            const grew = contentHeight !== undefined && entry.contentRect.height > contentHeight;
            const shrank = contentHeight !== undefined && entry.contentRect.height < contentHeight;
            contentHeight = entry.contentRect.height;
            if (isDisclosureRevealActive(scrollElement)) {
              framesAtGesture = roomFrameCount();
              pinRef.current = undefined;
              if (isThread && isOpening()) bottomFollow.disarm();
              pinned = followsNow();
            } else if (
              grew &&
              heldByContact() &&
              atObservedEdge &&
              scrollElement.scrollTop === lastTop
            ) {
              // Growth during a clamped contact did not move the reader. Keep edge eligibility,
              // but consume the blocked frame: only fresh matching growth may follow at rest.
              framesAtGesture = roomFrameCount();
              return;
            } else if (
              grew &&
              atLiveEndRef.current &&
              !held &&
              (!isThread || threadWriteSafe(scrollElement))
            ) {
              const explicitPin = bottomFollow.isArmed() || hasLivePin();
              const stayedAtEdge =
                atObservedEdge && (!isThread || scrollElement.scrollTop === lastTop);
              const framed = (explicitPin || pinned || stayedAtEdge) && hasNewFrame();
              if (explicitPin || framed) {
                scrollElement.scrollTo({
                  top: latestRef.current.latestAtTop ? 0 : listEnd(),
                  behavior: 'instant',
                });
                markPinned(scrollElement);
                if (framed) {
                  bottomFollow.onSettledAtEnd();
                  roomOpeningRef.current = false;
                }
                pinned = true;
              } else {
                pinned = followsNow();
              }
            } else if (shrank || grew) {
              pinned = followsNow();
            }
            if (!isThread || grew || shrank || scrollElement.scrollTop !== lastTop)
              atObservedEdge = passiveEdge();
          }
        }
        if (probe && !held && (!isThread || threadWriteSafe(scrollElement))) {
          const end = listEnd();
          if (scrollElement.scrollTop > end) {
            scrollElement.scrollTop = end;
            markPinned(scrollElement);
          }
        }
      });
      observer.observe(content);
      if (probe) observer.observe(probe);
    }

    const hasSelection = () => {
      const selection = doc?.getSelection();
      return (
        !!selection &&
        !selection.isCollapsed &&
        (scrollElement.contains(selection.anchorNode) ||
          scrollElement.contains(selection.focusNode))
      );
    };
    const onSelection = () => {
      if (isOpening() && hasSelection()) release();
    };
    let contact:
      | {
          pointerId: number;
          touch: boolean;
          waitsForTouchEnd?: boolean;
          ending?: boolean;
        }
      | undefined;
    const listeners = new AbortController();
    const capture = { passive: true, capture: true, signal: listeners.signal };
    let tab: KeyboardEvent | undefined;
    const endContact = (event: Event) => {
      const active = contact;
      if (!active || active.ending) return;
      if (event.type.startsWith('pointer')) {
        if (active.pointerId !== (event as PointerEvent).pointerId) return;
        if (event.type === 'pointercancel') release();
        if (active.waitsForTouchEnd) return;
      } else if ((event as TouchEvent).touches?.length) return;
      active.ending = true;
      if (event.type === 'touchcancel' || event.type === 'blur') release();
      // Start native settling after the virtualizer's touchend handler. For a mouse, wait
      // past click: a trusted pointerup can run microtasks before its click is dispatched.
      queueMicrotask(() => {
        if (listeners.signal.aborted) return;
        const reconcile = () => {
          if (contact === active) contact = undefined;
          if (listeners.signal.aborted || !bottomFollow.endContact(active)) return;
          if (!isOpening()) return;
          if (hasSelection()) release();
          else placeThreadOpening(scrollElement);
        };
        if (active.touch || !canWriteScroll(latestRef.current.virtualizer)) {
          void waitForScrollQuiescence(scrollElement, {
            maxWaitMs: Infinity,
            signal: listeners.signal,
            isAtRest: () => {
              const v = latestRef.current.virtualizer;
              return !isOpening() || (canWriteScroll(v) && readVirtualizerHoldOffset(v) === 0);
            },
          }).then(reconcile);
        } else requestAnimationFrame(reconcile);
      });
    };
    const handledEvents = new WeakSet<Event>();
    const onReaderIntent = (event?: Event) => {
      if (event) {
        if (handledEvents.has(event)) return;
        handledEvents.add(event);
        // Let focus and scroll qualify intent while the row's layer handles the keys.
        if (event.type === 'keydown' && bottomFollow.hasActiveRowLayer()) return;
        const target =
          typeof Element !== 'undefined' && event.target instanceof Element ? event.target : null;
        const header = target?.closest(`[${THREAD_HEADER_ATTRIBUTE}]`);
        const editable = isThread && isTextEditor(target);
        const threadIsOpening = isThread && isOpening();
        const press = event.type === 'pointerdown' || event.type === 'touchstart';
        // Reveal and placement can both describe a preview. Sample again before the first press.
        if (press && isThread)
          latestRef.current.threadOpening?.trace?.('contact', scrollElement, {
            openingActive: threadIsOpening,
          });
        const pointer = event as PointerEvent;
        const touch = event.type === 'touchstart' || pointer.pointerType === 'touch';
        // A native menu may swallow pointerup; a custom row menu claims its row when it opens.
        if (
          threadIsOpening &&
          event.type === 'pointerdown' &&
          (!pointer.pointerType || pointer.pointerType === 'mouse') &&
          (pointer.button === 2 || (pointer.button === 0 && pointer.ctrlKey))
        )
          return;
        // Touch on a neutral control can still hold the native scroller until release.
        if (press && threadIsOpening && (touch || !(header || editable))) {
          if (!contact || contact.ending || !bottomFollow.isContactHeld()) {
            contact = {
              pointerId: pointer.pointerId,
              touch,
            };
            bottomFollow.pauseForContact(contact);
            latestRef.current.virtualizer?.cancelScroll();
            resetGrowthFollow();
          }
          if (event.type === 'touchstart') {
            contact.waitsForTouchEnd = true;
            // The origin can unmount during hydration and no longer bubble to the document.
            target?.addEventListener('touchend', endContact, capture);
            target?.addEventListener('touchcancel', endContact, capture);
          }
          return;
        }
        if (press && (header || editable)) return;
        if (event.type === 'keydown' && (editable || header || threadIsOpening)) {
          const { key } = event as KeyboardEvent;
          const button = isThread
            ? 'button, [role="button"], [role="menuitem"]'
            : 'button, [role="button"]';
          const scrolls =
            VERTICAL_SCROLL_KEYS.has(key) || (key === ' ' && !target?.closest(button));
          if (editable || !scrolls) return; // The ledger qualifies the actual destination of Tab.
        }
        if (isThread && event.type === 'wheel') {
          const { ctrlKey, deltaY } = event as WheelEvent;
          if (ctrlKey) return; // Pinch zoom is not reader scroll intent.
          if (
            threadIsOpening &&
            (!deltaY || scrollElement.scrollHeight <= scrollElement.clientHeight)
          )
            return;
        }
      }
      release();
    };
    if (isThread) {
      doc?.addEventListener(
        'focusin',
        ({ target }) => {
          const destination = target instanceof Element ? target : null;
          const readerFocus = (tab && !tab.defaultPrevented) || isTextEditor(destination);
          tab = undefined;
          if (latestRef.current.recordReaderChoice?.(readerFocus ? destination : null, true))
            release(true);
        },
        capture
      );
      const onReaderDestination = ({ target, type }: Event) => {
        // Native controls can consume clicks. Autoplay is not a reader choice.
        const nativePlayer =
          target instanceof Element && target.matches('video[controls]:not([autoplay])');
        if (type !== IN_MESSAGE_NAVIGATION_EVENT && !(nativePlayer && isOpening())) return;
        if (latestRef.current.recordReaderChoice?.(target)) release(true);
      };
      for (const type of [IN_MESSAGE_NAVIGATION_EVENT, 'play', 'seeking'])
        scrollElement.addEventListener(type, onReaderDestination, capture);
      doc?.addEventListener('selectionchange', onSelection, capture);
      doc?.addEventListener(
        'click',
        (event) => {
          const target = event.target;
          if (!(target instanceof Element) || !scrollElement.contains(target)) return;
          // The UA's default summary retargets to the details element, not its children.
          const control = target.matches('details') ? target : target.closest(CLICK_CONTROL);
          if (
            control?.matches(
              'details:not(:has(> summary)), details > summary:first-of-type, [data-message-disclosure-toggle]'
            ) &&
            latestRef.current.recordReaderChoice?.(control)
          )
            release(true);
        },
        capture
      );
      for (const type of ['pointerup', 'pointercancel', 'touchend', 'touchcancel']) {
        doc?.addEventListener(type, endContact, capture);
      }
      doc?.defaultView?.addEventListener('blur', endContact, { signal: listeners.signal });
    }
    // Listen on document capture so reader intent releases pins before capture listeners on
    // scrollElement (such as timeline selection) can flush a synchronous React commit mid-click.
    const onDocumentReaderIntent = (event: Event) => {
      if (isThread && event.type === 'keydown') {
        const key = event as KeyboardEvent;
        tab = key.key === 'Tab' && !key.altKey && !key.ctrlKey && !key.metaKey ? key : undefined;
        // Only the native default-action turn can qualify its actual focus destination.
        if (tab)
          setTimeout(() => {
            if (tab === event) tab = undefined;
          }, 0);
      } else if (event.type === 'pointerdown') tab = undefined;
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
      stopWatchingRowLayers();
      listeners.abort();
      if (contact) bottomFollow.endContact(contact);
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
    markPinned,
    placeThreadOpening,
    resolveActivePin,
    roomId,
    scrollElement,
    surface,
    threadWriteSafe,
    visit,
  ]);

  return useCallback(
    (reply: MatrixEvent, edit: MatrixEvent) => {
      const cur = latestRef.current;
      const area = cur.scrollElement;
      const opening = cur.threadOpening;
      if (!area || !opening?.hasRows || !cur.atLiveEndRef?.current || cur.hasThreadReaderChoice?.())
        return;
      if (bottomFollow.isOpeningThread(opening.visit)) {
        const { room, threadId } = opening;
        if (
          !opening.hidden &&
          room &&
          threadId &&
          cur.matchesReply?.(reply.getId() ?? '') &&
          reply.getSender() !== room.myUserId &&
          hasOwnTerminalStreamMetadata(edit.getContent()) &&
          isReadableEdit(edit) &&
          isAfterThreadReceipt(
            exactThreadReceiptState(room, room.myUserId, threadId, {
              knownEvents: [reply, edit],
              evidence: 'accepted',
            }),
            reply,
            edit
          )
        )
          bottomFollow.parkThread();
        return;
      }
      // Decide before the replacement changes the geometry, including for a deliberate return.
      if (cur.scrollToBottomRef && bottomFollow.isFollowing(area) && threadWriteSafe(area))
        requestBottomPin(cur.scrollToBottomRef, false, { followGrowth: true });
    },
    [bottomFollow, latestRef, threadWriteSafe]
  );
};
