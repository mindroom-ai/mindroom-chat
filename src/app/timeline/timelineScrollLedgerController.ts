import {
  useCallback,
  useEffect,
  useInsertionEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type MutableRefObject,
  type RefObject,
} from 'react';
import { flushSync } from 'react-dom';
import {
  defaultRangeExtractor,
  measureElement as measureRowElement,
  observeElementRect,
  useVirtualizer,
  type Range,
  type ReactVirtualizer,
  type VirtualItem,
  type Virtualizer,
} from '@tanstack/react-virtual';
import { threadScrollRange } from './threadScrollRange';
import { readTopInset } from '../ui/styles/threadHeaderInset';
import {
  createBatchedMeasurementRef,
  createScrollMountMeasurement,
  measureMountedRows,
} from './batchedMeasurementRef';
import { planRoomLedgerRender, type RoomLedgerAnchor } from './roomScrollLedger';
import { STATUS_BAR_SCROLL_TOP_EVENT } from '../native/statusBarTapScroll';
import { listShrinkAfterResize, pastEndCorrection } from './timelineListShrink';
import { READER_INTENT_EVENTS } from './scrollQuiescence';
import {
  captureWidthReflowSession,
  evictOffscreenItemSizes,
  solveWidthReflowOffset,
  type PendingClickAnchor,
  type WidthReflowSession,
} from './widthReflowAnchor';

type VirtualItemKey = VirtualItem['key'];
export type WidthReflowControl = {
  session?: WidthReflowSession;
  pendingClick?: PendingClickAnchor;
  onSettled?: (clickOwned: boolean) => void;
};

const widthChangedFrom = (previous: number, next: number) =>
  previous > 0 && next > 0 && previous !== next;
const bottomOffset = (scroll: HTMLElement) =>
  Math.max(0, scroll.scrollHeight - scroll.clientHeight);
const hasSmoothScroll = (virtualizer: unknown) =>
  asInternals(virtualizer)?.scrollState?.phase?.startsWith('smooth');

export type TimelineScrollLedgerControllerOptions = {
  /**
   * The room's rows keep the reader's rows still when rows land above them: in the Threads view
   * sorted by last reply, newest first, whose top is the room's latest end. Asked whenever the
   * reader's row is recorded; a reader it answers false for (at the latest end) sees new rows
   * arrive.
   */
  anchorRoomRows?: () => boolean;
  estimateSize: (index?: number) => number;
  getItemKey: (index: number) => VirtualItemKey;
  getScrollElement: () => HTMLDivElement | null;
  itemCount: number;
  widthReflowRef?: MutableRefObject<WidthReflowControl>;
  /** Whether the room's newest row sits at index 0 (Threads view sorted newest-first). */
  latestAtTop?: boolean;
  roomId: string;
  threadId?: string;
  /** Keep thread virtual item 0 (Load Older) mounted while scrolled down. */
  pinThreadLeadingItem?: boolean;
  /** Stable leading items before prepended content (`anchorTo: 'end'`). */
  anchorSkipLeading?: number;
  /** Whether older history can still prepend above item 0 (keeps clamped negative holds). */
  canLoadOlder?: boolean;
  automaticFill?: {
    geometryReader: MutableRefObject<() => string | undefined>;
  };
};

export type TimelineScrollLedgerController = {
  holdThreadBannerResize: (deltaPx: number, scrollTop: number) => void;
  measureElement: (node: Element | null) => void;
  /** Applied upward measurement corrections, including those whose rows already rendered. */
  readMeasurementCorrectionPx: () => number;
  /** Whether a row changed size in place and the rows after it are not rendered at their new places yet. */
  unrenderedRowMove: () => boolean;
  /**
   * Whether rows that are not rendered at their new sizes yet changed size as the scroll area's
   * width changed: the render that shows them may give the list its new height before the paint.
   */
  unrenderedRewrap: () => boolean;
  /**
   * Whether a size that is not rendered yet came from the rows' observer: the render that shows it
   * before the paint then runs in the browser's ResizeObserver loop.
   */
  unrenderedInRowReport: () => boolean;
  virtualInnerRef: RefObject<HTMLDivElement | null>;
  virtualizer: ReactVirtualizer<HTMLDivElement, Element>;
};

/**
 * virtual-core 3.19.14 releases wheel holds before explicit scroll commands. Touch and overscroll
 * holds still survive commands and `cancelScroll()`. Clear them on jumps, pins, and status-bar taps
 * so quiescence cannot shift the landed scroll position away from the target.
 */
type VirtualizerInternals = {
  getMeasurements?: () => VirtualItem[];
  pendingMin?: number | null;
  itemSizeCacheVersion?: number;
  _holdOffset?: number;
  _canWriteScroll?: () => boolean;
  applyScrollAdjustment?: (delta: number) => boolean;
  pendingScrollAnchor?: unknown;
  scrollState?: { phase?: string } | null;
  notify?: (sync: boolean) => void;
};

const asInternals = (virtualizer: unknown): VirtualizerInternals | undefined =>
  (virtualizer as VirtualizerInternals | null | undefined) ?? undefined;

export const readVirtualizerHoldOffset = (virtualizer: unknown): number =>
  asInternals(virtualizer)?._holdOffset ?? 0;

export const hasPendingVirtualizerAnchor = (virtualizer: unknown): boolean =>
  Boolean(asInternals(virtualizer)?.pendingScrollAnchor);

export const clearVirtualizerHoldOffset = (virtualizer: {
  cancelScroll: () => void;
  scrollElement?: { scrollTop: number } | null;
  scrollOffset?: number | null;
}): void => {
  const internal = asInternals(virtualizer);
  if (!internal?._holdOffset) return;
  internal._holdOffset = 0;
  if (virtualizer.scrollElement) virtualizer.scrollOffset = virtualizer.scrollElement.scrollTop;
  internal.notify?.(false);
};

/**
 * Owns the timeline virtualizer, its resize-observer rewrap coordination,
 * status-bar tap handling, and newest-first Threads-view row anchoring.
 */
export const useTimelineScrollLedgerController = ({
  anchorRoomRows,
  estimateSize,
  getItemKey,
  getScrollElement,
  itemCount,
  latestAtTop = false,
  roomId,
  threadId,
  pinThreadLeadingItem = false,
  anchorSkipLeading = 0,
  canLoadOlder = false,
  automaticFill,
  widthReflowRef,
}: TimelineScrollLedgerControllerOptions): TimelineScrollLedgerController => {
  const virtualInnerRef = useRef<HTMLDivElement>(null);
  const viewKey = `${roomId}|${threadId ?? ''}|${latestAtTop}`;
  const viewKeyRef = useRef(viewKey);
  const resettingView = viewKeyRef.current !== viewKey;
  const [, setCommitTick] = useState(0);
  const virtualizerRef = useRef<ReactVirtualizer<HTMLDivElement, Element>>(null!);
  const committedClientWidthRef = useRef(0);
  const committedListTopRef = useRef(0);
  const lastWrittenScrollTopRef = useRef(0);
  const localReflow = useRef<WidthReflowControl>({});
  const reflow = (widthReflowRef ?? localReflow).current;
  const reflowFrameRef = useRef<number>(undefined);
  const latestAtTopRef = useRef(latestAtTop);
  const cancelReflow = useCallback(() => {
    if (reflowFrameRef.current !== undefined) cancelAnimationFrame(reflowFrameRef.current);
    reflowFrameRef.current = undefined;
    reflow.session = undefined;
    reflow.pendingClick = undefined;
  }, [reflow]);
  const finishReflow = useCallback(() => {
    const clickOwned = reflow.session?.kind === 'row' && !!reflow.session.element;
    cancelReflow();
    reflow.onSettled?.(clickOwned);
  }, [cancelReflow, reflow]);
  const ensureReflowSession = useCallback(
    (scroll: HTMLDivElement) => {
      const v = virtualizerRef.current;
      if (hasSmoothScroll(v)) {
        cancelReflow();
        return;
      }
      if (!reflow.session && v?.measurementsCache?.length) {
        const session = captureWidthReflowSession({
          measurements: v.measurementsCache,
          pendingClickAnchor: reflow.pendingClick,
          latestAtTop: latestAtTopRef.current,
          scrollTop: scroll.scrollTop,
          holdOffset: readVirtualizerHoldOffset(v),
          scrollHeight: scroll.scrollHeight,
          clientHeight: scroll.clientHeight,
          listTop: committedListTopRef.current,
          topInset: readTopInset(scroll),
        });
        reflow.session = session;
        reflow.pendingClick = undefined;
        lastWrittenScrollTopRef.current = scroll.scrollTop;
      }
      if (!reflow.session) return;
      if (reflowFrameRef.current !== undefined) cancelAnimationFrame(reflowFrameRef.current);
      // Eviction can change the list height even when no mounted row changed. Keep it out of RO.
      reflowFrameRef.current = requestAnimationFrame(() => {
        reflowFrameRef.current = requestAnimationFrame(() => {
          reflowFrameRef.current = undefined;
          const session = reflow.session;
          if (!session || scroll.clientWidth <= 0 || hasSmoothScroll(v)) {
            cancelReflow();
            return;
          }
          const evicted = evictOffscreenItemSizes(v.itemSizeCache, v.elementsCache);
          if (evicted > 0) {
            const internal = asInternals(v)!;
            internal.pendingMin = 0;
            internal.itemSizeCacheVersion = (internal.itemSizeCacheVersion ?? 0) + 1;
          }
          session.settled = true;
          if (
            evicted > 0 ||
            widthChangedFrom(committedClientWidthRef.current, scroll.clientWidth) ||
            (session.kind === 'live-end' &&
              !latestAtTopRef.current &&
              bottomOffset(scroll) - scroll.scrollTop > 1)
          )
            flushSync(() => setCommitTick((tick) => tick + 1));
          else finishReflow();
        });
      });
    },
    [cancelReflow, finishReflow, reflow]
  );
  // Pricing for newest-first Threads-view reorders uses the previous committed cache.
  const anchorSizeCacheRef = useRef<Map<VirtualItemKey, number>>(undefined);

  const priceRoomRowForAnchor = useCallback(
    (key: VirtualItemKey, index: number): number =>
      anchorSizeCacheRef.current?.get(key) ?? estimateSize(index),
    [estimateSize]
  );

  // Anchored room rows (newest-first Threads view): rows a render puts above the reader's first
  // visible row shift scrollTop directly on commit so the reader keeps their place.
  const roomLedgerAnchorRef = useRef<RoomLedgerAnchor>(undefined);
  const anchoringRoomRows = !threadId && !!anchorRoomRows;
  const roomRowKeys = anchoringRoomRows
    ? Array.from({ length: itemCount }, (_, index) => getItemKey(index))
    : [];
  const roomAnchorDeltaPx =
    anchoringRoomRows && !resettingView
      ? planRoomLedgerRender(roomLedgerAnchorRef.current, roomRowKeys, priceRoomRowForAnchor)
      : 0;

  // A rewrap or height-only resize can change the pixel buffer without changing the visible indexes.
  const [viewportResizeTick, setViewportResizeTick] = useState(0);
  const observeThreadRectRef = useRef(!!threadId);
  useInsertionEffect(() => {
    observeThreadRectRef.current = !!threadId;
  }, [threadId]);
  // A new width of the scroll area (a splitter's drag, a window's resize) wraps every row anew in
  // the same layout. In the pass of the browser's ResizeObserver loop that reports the scroll
  // area, the scroll content inside it may still change size: its own observers (the scrollbar,
  // the minimap, the follow-growth observer) are reported in the next pass. The render before
  // the paint then gives the list its new height, and the pins of that commit reach the newest
  // row before the browser paints it away from the composer. In any other pass, also a later
  // one of the same frame, that render leaves the content's size alone, or the loop would end
  // with those observers unreported ("ResizeObserver loop completed with undelivered
  // notifications"). The pass is known in two ways, since the browser may call the scroll
  // area's observer before or after the rows':
  // - The scroll area's observer measures the mounted rows itself, inside its own report.
  // - The rows' observer finds a width the scroll area's observer has not been told of yet. The
  //   browser gathers what a pass reports before it calls any observer, so that width is
  //   reported in this pass too.
  // Widths are compared unrounded: a row wraps anew at a change of a fraction of a pixel.
  const reportedWidthRef = useRef<{ scrollElement: Element; width: number }>(undefined);
  const widthUnreportedRef = useRef<boolean>(undefined);
  const rowRewrappedRef = useRef(false);
  const unrenderedRewrapRef = useRef(false);
  const unrenderedInRowReportRef = useRef(false);
  // A row that changes size in view or wraps anew moves sibling rows or the list end, which
  // virtual-core renders in React's next task: render them in a microtask before paint instead.
  const unrenderedRowMoveRef = useRef(false);
  const renderRowMoveBeforePaint = useCallback(() => {
    if (unrenderedRowMoveRef.current) return;
    unrenderedRowMoveRef.current = true;
    queueMicrotask(() => {
      if (unrenderedRowMoveRef.current) flushSync(() => setCommitTick((tick) => tick + 1));
      unrenderedRewrapRef.current = false;
    });
  }, []);
  const measureRow = useCallback(
    (
      element: Element,
      entry: ResizeObserverEntry | undefined,
      instance: Parameters<typeof measureRowElement>[2]
    ): number => {
      const scrollElement = getScrollElement();
      if (entry && scrollElement && widthUnreportedRef.current === undefined) {
        const reported = reportedWidthRef.current;
        widthUnreportedRef.current =
          reported?.scrollElement === scrollElement &&
          widthChangedFrom(reported.width, scrollElement.getBoundingClientRect().width);
        if (widthUnreportedRef.current) ensureReflowSession(scrollElement);
        // The browser runs microtasks when the observer's callback returns.
        queueMicrotask(() => {
          widthUnreportedRef.current = undefined;
          rowRewrappedRef.current = false;
        });
      }
      rowRewrappedRef.current = !!entry && !!widthUnreportedRef.current;
      return measureRowElement(element, entry, instance);
    },
    [ensureReflowSession, getScrollElement]
  );
  const observeTimelineRect = useCallback(
    (
      instance: Virtualizer<HTMLDivElement, Element>,
      onRect: (rect: { width: number; height: number }) => void
    ) => {
      let previousHeight: number | undefined;
      // virtual-core reads the rect once itself, before its observer reports.
      let observing = false;
      const stop = observeElementRect(instance, (rect) => {
        const heightChanged = previousHeight !== rect.height;
        previousHeight = rect.height;
        let widthChanged = false;
        const { scrollElement } = instance;
        if (scrollElement) {
          const width = scrollElement.getBoundingClientRect().width;
          const reported = reportedWidthRef.current;
          reportedWidthRef.current = { scrollElement, width };
          widthChanged =
            reported?.scrollElement === scrollElement && widthChangedFrom(reported.width, width);
          if (observing && widthChanged) {
            ensureReflowSession(scrollElement);
            // Not `measureRow`: without an entry it takes the row as not wrapped anew.
            measureMountedRows(instance, () => {
              rowRewrappedRef.current = true;
            });
            rowRewrappedRef.current = false;
            // An inline link can move within a row whose measured height didn't change.
            if (reflow.session?.kind === 'row' && reflow.session.element) {
              unrenderedRewrapRef.current = true;
              renderRowMoveBeforePaint();
            }
          }
        }
        onRect(rect);
        if (observeThreadRectRef.current && (heightChanged || widthChanged))
          setViewportResizeTick((tick) => tick + 1);
      });
      observing = true;
      return stop;
    },
    [ensureReflowSession, reflow, renderRowMoveBeforePaint]
  );
  // virtual-core caches the range by visible indexes, not by measured or estimated sizes.
  const sizeVersion = asInternals(virtualizerRef.current)?.itemSizeCacheVersion ?? 0;
  const rangeExtractor = useCallback(
    (range: Range): number[] => {
      void sizeVersion;
      void getItemKey;
      void viewportResizeTick;
      return virtualizerRef.current
        ? threadScrollRange(range, virtualizerRef.current, pinThreadLeadingItem)
        : defaultRangeExtractor(range);
    },
    [getItemKey, pinThreadLeadingItem, sizeVersion, viewportResizeTick]
  );
  // Oldest-first rooms/threads use upstream `anchorTo: 'end'` (`scrollEndThreshold: -1`; pin hooks
  // own bottom-following). Newest-first Threads view keeps `anchorTo: 'start'` + `roomScrollLedger`.
  const anchorToEnd = !!threadId || !latestAtTop;
  const scrollElement = getScrollElement();
  const clientWidth = scrollElement?.clientWidth ?? 0;
  const widthChangedInRender = widthChangedFrom(committedClientWidthRef.current, clientWidth);
  // Capture before setOptions can re-estimate unmeasured rows at the new width.
  if (resettingView || hasSmoothScroll(virtualizerRef.current)) cancelReflow();
  else if (scrollElement && widthChangedInRender) {
    ensureReflowSession(scrollElement);
  }
  const virtualizer = useVirtualizer<HTMLDivElement, Element>({
    count: itemCount,
    getScrollElement,
    estimateSize,
    overscan: 10,
    ...(anchorToEnd ? { anchorTo: 'end' as const, scrollEndThreshold: -1, anchorSkipLeading } : {}),
    ...(threadId ? { rangeExtractor } : {}),
    observeElementRect: observeTimelineRect,
    measureElement: measureRow,
    // Stable across scroll renders; row or estimate changes invalidate virtual-core's cache.
    getItemKey,
  });
  virtualizerRef.current = virtualizer;
  const session = reflow.session;
  const replanLiveEnd =
    session?.kind === 'live-end' &&
    (session.settled ||
      (widthChangedInRender && (!unrenderedInRowReportRef.current || unrenderedRewrapRef.current)));
  if (session?.kind === 'row') {
    const internal = asInternals(virtualizer)!;
    const planned = solveWidthReflowOffset(
      session,
      internal.getMeasurements!(),
      committedListTopRef.current
    );
    if (planned !== undefined) {
      virtualizer.scrollOffset = planned;
      internal.pendingScrollAnchor = null;
    }
  } else if (replanLiveEnd && scrollElement) {
    virtualizer.scrollOffset = latestAtTop
      ? 0
      : Math.max(
          0,
          committedListTopRef.current + virtualizer.getTotalSize() - scrollElement.clientHeight
        );
  }
  useLayoutEffect(() => {
    latestAtTopRef.current = latestAtTop;
    const inner = virtualInnerRef.current;
    committedClientWidthRef.current = clientWidth;
    if (!scrollElement || !inner || !clientWidth) return;
    const viewTop = scrollElement.getBoundingClientRect().top;
    const listTop = scrollElement.scrollTop + inner.getBoundingClientRect().top - viewTop;
    committedListTopRef.current = listTop;
    // Now the new row positions and list height are in the DOM; don't clamp to the old sizer.
    let target: number | undefined;
    const held = readVirtualizerHoldOffset(virtualizer);
    if (session?.kind === 'row') {
      target =
        session.element?.isConnected && inner.contains(session.element)
          ? Math.max(
              0,
              scrollElement.scrollTop +
                held +
                session.element.getBoundingClientRect().top -
                viewTop -
                session.anchorY
            )
          : solveWidthReflowOffset(session, virtualizer.measurementsCache, listTop);
    } else if (replanLiveEnd) target = (latestAtTop ? 0 : bottomOffset(scrollElement)) + held;
    if (target !== undefined) {
      const internal = asInternals(virtualizer);
      if (internal?._canWriteScroll?.() === false) {
        // Inertia owns the DOM offset. Replace only the not-yet-applied part of the hold.
        const logicalTop = scrollElement.scrollTop + held;
        virtualizer.scrollOffset = logicalTop;
        if (
          Math.abs(target - logicalTop) > 0.01 &&
          internal.applyScrollAdjustment?.(target - logicalTop)
        ) {
          setCommitTick((tick) => tick + 1);
        }
      } else {
        if (Math.abs(target - scrollElement.scrollTop) > 0.01) scrollElement.scrollTop = target;
        virtualizer.scrollOffset = scrollElement.scrollTop;
      }
    }
    lastWrittenScrollTopRef.current = scrollElement.scrollTop;
    if (session?.settled) finishReflow();
  });
  const measureElement = useMemo(
    () => createBatchedMeasurementRef(createScrollMountMeasurement(virtualizer)),
    [virtualizer]
  );

  // The newest-first Threads view's rows, where the list sits in the scroll content and the
  // headers' inset; the reader's row is recorded at every commit and scroll.
  const roomLedgerViewRef = useRef<{
    keys: readonly (string | number | bigint)[];
    priceRow: RoomLedgerAnchor['priceRow'];
    listTop: number;
    inset: number;
  }>(undefined);
  const anchorRoomRowsRef = useRef(anchorRoomRows);
  useLayoutEffect(() => {
    anchorSizeCacheRef.current = virtualizer.itemSizeCache;
    anchorRoomRowsRef.current = anchorRoomRows;
    // Drop a clamped negative hold once at rest at the true start of the list (no older page left).
    const internal = asInternals(virtualizer);
    if (
      !canLoadOlder &&
      (internal?._holdOffset ?? 0) < 0 &&
      internal?._canWriteScroll?.() !== false &&
      internal?.scrollState?.phase !== 'smooth'
    )
      clearVirtualizerHoldOffset(virtualizer);
  });
  const anchorRoomLedgerAt = useCallback((scrollTop: number) => {
    const view = roomLedgerViewRef.current;
    if (!view || !anchorRoomRowsRef.current?.()) {
      roomLedgerAnchorRef.current = undefined;
      return;
    }
    const offset =
      scrollTop + readVirtualizerHoldOffset(virtualizerRef.current) + view.inset - view.listTop;
    const item = virtualizerRef.current.getVirtualItemForOffset(offset);
    const index = item && item.start <= offset ? item.index : undefined;
    const key = index === undefined ? undefined : view.keys[index];
    roomLedgerAnchorRef.current =
      index === undefined || key === undefined
        ? undefined
        : { key, index, keys: view.keys, priceRow: view.priceRow };
  }, []);
  useLayoutEffect(() => {
    if (!anchoringRoomRows || roomAnchorDeltaPx === 0 || session?.kind === 'row') return;
    const scrollElement = getScrollElement();
    if (!scrollElement) return;
    const internal = asInternals(virtualizerRef.current);
    if (internal?._canWriteScroll?.() === false && internal.applyScrollAdjustment) {
      internal.applyScrollAdjustment.call(virtualizerRef.current, roomAnchorDeltaPx);
    } else {
      const nextTop = Math.max(0, scrollElement.scrollTop + roomAnchorDeltaPx);
      scrollElement.scrollTop = nextTop;
      virtualizerRef.current.scrollOffset = nextTop;
    }
    setCommitTick((tick) => tick + 1);
  }, [anchoringRoomRows, getScrollElement, roomAnchorDeltaPx, session]);
  useLayoutEffect(() => {
    const scrollElement = getScrollElement();
    const inner = virtualInnerRef.current;
    if (!anchoringRoomRows || !scrollElement || !inner || !clientWidth) {
      roomLedgerViewRef.current = undefined;
      roomLedgerAnchorRef.current = undefined;
      return;
    }
    roomLedgerViewRef.current = {
      keys: roomRowKeys,
      priceRow: priceRoomRowForAnchor,
      listTop: committedListTopRef.current,
      inset: readTopInset(scrollElement),
    };
    anchorRoomLedgerAt(scrollElement.scrollTop);
  });
  useEffect(() => {
    const scrollElement = getScrollElement();
    if (!scrollElement || !anchoringRoomRows) return undefined;
    const onScroll = () => anchorRoomLedgerAt(scrollElement.scrollTop);
    scrollElement.addEventListener('scroll', onScroll, { passive: true });
    return () => scrollElement.removeEventListener('scroll', onScroll);
  }, [anchorRoomLedgerAt, anchoringRoomRows, getScrollElement]);

  // The banner above a thread's rows changes height without a timeline commit (tags, resolution,
  // pins, wrapping). A reader in the rows keeps their row in place; a reader at the top stays.
  const holdThreadBannerResize = useCallback(
    (deltaPx: number, scrollTop: number) => {
      const scrollElement = getScrollElement();
      const inner = virtualInnerRef.current;
      if (!scrollElement || !inner || !threadId) return;
      if (reflow.session?.kind === 'row') {
        // The banner writes its height in rAF, outside any observer or timeline commit.
        flushSync(() => setCommitTick((tick) => tick + 1));
        return;
      }
      if (scrollTop <= 0) return;
      if (
        inner.getBoundingClientRect().top - deltaPx >
        scrollElement.getBoundingClientRect().top + readTopInset(scrollElement)
      )
        return;
      scrollElement.scrollTop = scrollTop + deltaPx;
      lastWrittenScrollTopRef.current = scrollElement.scrollTop;
      virtualizerRef.current.scrollOffset = scrollElement.scrollTop;
    },
    [getScrollElement, reflow, threadId]
  );

  const measurementCorrectionPxRef = useRef(0);
  const readMeasurementCorrectionPx = useCallback(() => measurementCorrectionPxRef.current, []);
  const unrenderedRowMove = useCallback(() => unrenderedRowMoveRef.current, []);
  const unrenderedRewrap = useCallback(() => unrenderedRewrapRef.current, []);
  // Whether the rows' observer reported a size since the last commit. A row measured as it
  // mounts (`createScrollMountMeasurement`) is sized outside of the observer's report.
  const unrenderedInRowReport = useCallback(() => unrenderedInRowReportRef.current, []);
  const unrenderedRowMovesPxRef = useRef(0);
  useInsertionEffect(() => {
    unrenderedRowMoveRef.current = false;
    unrenderedInRowReportRef.current = false;
    // The render that showed the rows wrapped anew has committed: a later one asks again.
    unrenderedRewrapRef.current = false;
    unrenderedRowMovesPxRef.current = 0;
  });

  useEffect(() => {
    const scrollElement = getScrollElement();
    if (!scrollElement) return undefined;
    const clearClickAnchor = () => {
      reflow.pendingClick = undefined;
    };
    const onClick = (event: MouseEvent) => {
      const inner = virtualInnerRef.current;
      if (!(event.target instanceof Element) || !inner?.contains(event.target)) return;
      const element = event.target.closest('a, button, [role="link"], [role="button"]');
      const tile = element?.closest('[data-index]');
      if (!element || !tile || !inner.contains(tile)) return;
      const rowIndex = Number(tile.getAttribute('data-index'));
      const rowKey = virtualizerRef.current.options.getItemKey(rowIndex);
      const viewportY =
        element.getBoundingClientRect().top - scrollElement.getBoundingClientRect().top;
      reflow.pendingClick = { element, rowKey, rowIndex, viewportY };
    };
    const onScroll = () => {
      const top = scrollElement.scrollTop;
      if (Math.abs(top - lastWrittenScrollTopRef.current) <= 1.5) return;
      lastWrittenScrollTopRef.current = top;
      // A live-end pin from the footer can write after this ledger's layout effect.
      if (
        reflow.session?.kind === 'live-end' &&
        Math.abs(top - (latestAtTopRef.current ? 0 : bottomOffset(scrollElement))) <= 1.5
      )
        return;
      cancelReflow();
    };
    const onStatusBarScrollTop = (event: Event) => {
      cancelReflow();
      event.preventDefault();
      const v = virtualizerRef.current;
      v.cancelScroll();
      clearVirtualizerHoldOffset(v);
      roomLedgerAnchorRef.current = undefined;
      if (typeof scrollElement.scrollTo === 'function') {
        scrollElement.scrollTo({ top: 0 });
      } else {
        scrollElement.scrollTop = 0;
      }
      v.scrollOffset = scrollElement.scrollTop;
      flushSync(() => setCommitTick((tick) => tick + 1));
    };
    scrollElement.addEventListener(STATUS_BAR_SCROLL_TOP_EVENT, onStatusBarScrollTop);
    scrollElement.addEventListener('click', onClick, true);
    scrollElement.addEventListener('scroll', onScroll, { passive: true, capture: true });
    scrollElement.ownerDocument?.addEventListener('pointerdown', clearClickAnchor, true);
    scrollElement.ownerDocument?.addEventListener('keydown', clearClickAnchor, true);
    READER_INTENT_EVENTS.forEach((name) =>
      scrollElement.addEventListener(name, cancelReflow, { passive: true, capture: true })
    );
    return () => {
      scrollElement.removeEventListener(STATUS_BAR_SCROLL_TOP_EVENT, onStatusBarScrollTop);
      scrollElement.removeEventListener('click', onClick, true);
      scrollElement.removeEventListener('scroll', onScroll, true);
      scrollElement.ownerDocument?.removeEventListener('pointerdown', clearClickAnchor, true);
      scrollElement.ownerDocument?.removeEventListener('keydown', clearClickAnchor, true);
      READER_INTENT_EVENTS.forEach((name) =>
        scrollElement.removeEventListener(name, cancelReflow, true)
      );
      cancelReflow();
    };
  }, [cancelReflow, getScrollElement, reflow]);

  useLayoutEffect(() => {
    if (!automaticFill) return;
    automaticFill.geometryReader.current = () => {
      const root = getScrollElement();
      const inner = virtualInnerRef.current;
      const holdOffset = readVirtualizerHoldOffset(virtualizer);
      if (!root || !inner || holdOffset !== 0) return undefined;
      const items = virtualizer.getVirtualItems();
      if (items.some((item) => !virtualizer.itemSizeCache.has(item.key))) return undefined;
      return `${root.clientHeight}|${root.scrollTop}|${root.scrollHeight}|${items
        .map((item) => `${item.key}:${item.start}:${item.size}`)
        .join(',')}`;
    };
  }, [automaticFill, getScrollElement, virtualizer]);

  // Configure only the committed virtualizer; abandoned renders must not mutate it.
  useInsertionEffect(() => {
    if (resettingView) {
      viewKeyRef.current = viewKey;
      roomLedgerAnchorRef.current = undefined;
    }
    virtualizer.shouldAdjustScrollPositionOnItemSizeChange = (item, delta, instance) => {
      if (widthUnreportedRef.current !== undefined) unrenderedInRowReportRef.current = true;
      const offset = instance.scrollOffset ?? 0;
      const above = instance.itemSizeCache?.has(item.key)
        ? item.end <= offset
        : item.start < offset;
      const rewrapped = rowRewrappedRef.current;
      rowRewrappedRef.current = false;
      if (rewrapped) unrenderedRewrapRef.current = true;
      if (reflow.session?.kind === 'row') {
        renderRowMoveBeforePaint();
        return false;
      }
      if (above) {
        if (delta < 0) measurementCorrectionPxRef.current += delta;
        if (readVirtualizerHoldOffset(instance) === 0) unrenderedRowMovesPxRef.current += delta;
        renderRowMoveBeforePaint();
        return true;
      }
      let endCorrection = 0;
      let shownPx: number | undefined;
      if (
        delta < 0 &&
        asInternals(instance)?._canWriteScroll?.() !== false &&
        readVirtualizerHoldOffset(instance) === 0
      ) {
        shownPx =
          item.index !== undefined
            ? listShrinkAfterResize(
                virtualInnerRef.current,
                instance.measurementsCache,
                item.index,
                delta
              )
            : undefined;
        if (!threadId || shownPx !== undefined) {
          const scrollElement = instance.scrollElement;
          const liveOffset = scrollElement?.scrollTop ?? offset;
          const rowMovesPx = unrenderedRowMovesPxRef.current;
          endCorrection = pastEndCorrection(
            delta,
            liveOffset,
            liveOffset - rowMovesPx,
            scrollElement,
            shownPx,
            rowMovesPx
          );
        }
      }
      if (endCorrection < 0 && (instance.scrollElement?.scrollTop ?? offset) + endCorrection >= 0) {
        measurementCorrectionPxRef.current += endCorrection;
        if (shownPx === undefined) unrenderedRowMovesPxRef.current += endCorrection;
        renderRowMoveBeforePaint();
        const applyAdjustment = asInternals(instance)?.applyScrollAdjustment;
        if (endCorrection !== delta && typeof applyAdjustment === 'function') {
          applyAdjustment.call(instance, endCorrection);
          return false;
        }
        return true;
      }
      if (rewrapped || (item.index ?? itemCount) < itemCount - 1) renderRowMoveBeforePaint();
      return false;
    };
  }, [itemCount, renderRowMoveBeforePaint, resettingView, threadId, viewKey, virtualizer]);

  return {
    holdThreadBannerResize,
    measureElement,
    unrenderedRowMove,
    unrenderedRewrap,
    unrenderedInRowReport,
    virtualInnerRef,
    virtualizer,
    readMeasurementCorrectionPx,
  };
};
