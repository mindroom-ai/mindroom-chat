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
import { useTimelineSelectionRange } from './timelineSelection';
import type { ItemRange } from './useVirtualPaginator';
import { readTopInset, readVisibleTopInset } from '../ui/styles/threadHeaderInset';
import {
  createBatchedMeasurementRef,
  createScrollMountMeasurement,
  measureMountedRows,
} from './batchedMeasurementRef';
import { planRoomLedgerRender, type RoomLedgerAnchor } from './roomScrollLedger';
import { READER_INTENT_EVENTS } from './scrollQuiescence';
import { STATUS_BAR_SCROLL_TOP_EVENT } from '../native/statusBarTapScroll';
import { listShrinkAfterResize, pastEndCorrection } from './timelineListShrink';
import { useWidthReflowAnchor, type WidthReflowControl } from './useWidthReflowAnchor';
import {
  asInternals,
  canWriteScroll,
  readVirtualizerHoldOffset,
  widthChangedFrom,
} from './widthReflowAnchor';

export type { WidthReflowControl } from './useWidthReflowAnchor';
export { canWriteScroll, readVirtualizerHoldOffset } from './widthReflowAnchor';

type VirtualItemKey = VirtualItem['key'];
const EMPTY_KEYS: ReadonlySet<VirtualItemKey> = new Set();

type RowReport = {
  fromObserver: boolean;
  visibleInset?: { scroll: HTMLElement; top: number };
  activePass: number;
  held: boolean;
  releaseTimer: ReturnType<typeof setTimeout> | null;
};

const cancelRowReportRelease = (tx: RowReport) => {
  if (tx.releaseTimer === null) return;
  clearTimeout(tx.releaseTimer);
  tx.releaseTimer = null;
};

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
  widthReflowRef?: RefObject<WidthReflowControl>;
  bottomFollow?: Parameters<typeof useWidthReflowAnchor>[0]['bottomFollow'];
  /** Whether the room's newest row sits at index 0 (Threads view sorted newest-first). */
  latestAtTop?: boolean;
  roomId: string;
  threadId?: string;
  opensAtLatest?: boolean;
  suspendThreadHistoryAnchor?: boolean;
  foldedRowKeys?: ReadonlySet<VirtualItemKey>;
  closedBreakKeys?: ReadonlySet<VirtualItemKey>;
  explicitFoldIntent?: object;
  inlineBoundaryKey?: VirtualItemKey;
  /** Keep thread virtual item 0 (Load Older) mounted while scrolled down. */
  pinThreadLeadingItem?: boolean;
  /** Skip leading controls when pinning a text selection. */
  minSelectableIndex?: number;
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
  /** Whether the ledger owns releasing a held ResizeObserver commit. */
  rowReportHoldActive: () => boolean;
  getPinnedSelectionRange: () => ItemRange | undefined;
  virtualInnerRef: RefObject<HTMLDivElement | null>;
  virtualizer: ReactVirtualizer<HTMLDivElement, Element>;
};

export const hasPendingVirtualizerAnchor = (virtualizer: unknown): boolean =>
  Boolean(asInternals(virtualizer)?.pendingScrollAnchor);

/**
 * Wheel holds release before explicit commands, but touch and overscroll holds can survive
 * even `cancelScroll()`. Clear those on jumps and pins so quiescence cannot shift the target.
 */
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
  opensAtLatest = false,
  suspendThreadHistoryAnchor = opensAtLatest,
  foldedRowKeys = EMPTY_KEYS,
  closedBreakKeys = EMPTY_KEYS,
  explicitFoldIntent,
  inlineBoundaryKey,
  pinThreadLeadingItem = false,
  minSelectableIndex = pinThreadLeadingItem ? 1 : 0,
  anchorSkipLeading = 0,
  canLoadOlder = false,
  automaticFill,
  widthReflowRef,
  bottomFollow,
}: TimelineScrollLedgerControllerOptions): TimelineScrollLedgerController => {
  const virtualInnerRef = useRef<HTMLDivElement>(null);
  const viewKey = `${roomId}|${threadId ?? ''}|${latestAtTop}`;
  const viewKeyRef = useRef(viewKey);
  const resettingView = viewKeyRef.current !== viewKey;
  const [, setCommitTick] = useState(0);
  const virtualizerRef = useRef<ReactVirtualizer<HTMLDivElement, Element>>(null!);
  const requestCommit = useCallback(() => setCommitTick((tick) => tick + 1), []);
  const { reflow, plan, commit } = useWidthReflowAnchor({
    getScrollElement,
    virtualInnerRef,
    virtualizerRef,
    latestAtTop,
    resettingView,
    widthReflowRef,
    bottomFollow,
    requestCommit,
  });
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
  // Resize the sizer before paint only in the RO pass that reports the scroll area's new
  // width. Its descendants can still be reported in a later pass without a loop error.
  // Either the scroll area's observer measures the rows, or the rows report first and see
  // the unrounded width the outer observer is about to report in this same pass.
  const reportedWidthRef = useRef<{ scrollElement: Element; width: number }>(undefined);
  const widthUnreportedRef = useRef<boolean>(undefined);
  const rowRewrappedRef = useRef(false);
  const unrenderedRewrapRef = useRef(false);
  const unrenderedInRowReportRef = useRef(false);
  const rowReportRef = useRef<RowReport>({
    fromObserver: false,
    activePass: 0,
    held: false,
    releaseTimer: null,
  });
  const enterPass = useCallback(() => {
    const tx = rowReportRef.current;
    tx.activePass += 1;
    cancelRowReportRelease(tx);
  }, []);
  const leavePass = useCallback(() => {
    const tx = rowReportRef.current;
    tx.activePass -= 1;
    if (tx.activePass !== 0 || !tx.held || tx.releaseTimer !== null) return;
    // The browser runs microtasks within ResizeObserver delivery. Resize the
    // sizer only in a new task, after those notifications have all finished.
    tx.releaseTimer = setTimeout(() => {
      tx.releaseTimer = null;
      if (tx.activePass === 0 && tx.held) {
        tx.held = false;
        requestCommit();
      }
    }, 0);
  }, [requestCommit]);
  useEffect(() => {
    const tx = rowReportRef.current;
    return () => cancelRowReportRelease(tx);
  }, []);
  // A row that changes size in view or wraps anew moves sibling rows or the list end, which
  // virtual-core renders in React's next task: render them in a microtask before paint instead.
  const unrenderedRowMoveRef = useRef(false);
  const renderRowMoveBeforePaint = useCallback(() => {
    if (unrenderedRowMoveRef.current) return;
    unrenderedRowMoveRef.current = true;
    queueMicrotask(() => {
      if (unrenderedRowMoveRef.current) {
        const inRowReport = unrenderedInRowReportRef.current;
        if (inRowReport) enterPass();
        try {
          flushSync(requestCommit);
        } finally {
          if (inRowReport) leavePass();
        }
      }
      unrenderedRewrapRef.current = false;
    });
  }, [enterPass, leavePass, requestCommit]);
  const measureRow = useCallback<typeof measureRowElement>(
    (element, entry, instance) => {
      const tx = rowReportRef.current;
      tx.fromObserver = !!entry;
      if (entry && tx.activePass === 0) {
        enterPass();
        queueMicrotask(() => {
          tx.fromObserver = false;
          tx.visibleInset = undefined;
          widthUnreportedRef.current = undefined;
          rowRewrappedRef.current = false;
          leavePass();
        });
      }
      const scrollElement = getScrollElement();
      if (entry && scrollElement && widthUnreportedRef.current === undefined) {
        const reported = reportedWidthRef.current;
        widthUnreportedRef.current =
          reported?.scrollElement === scrollElement &&
          widthChangedFrom(reported.width, scrollElement.getBoundingClientRect().width);
        if (widthUnreportedRef.current) reflow.ensure(scrollElement);
      }
      rowRewrappedRef.current = !!entry && !!widthUnreportedRef.current;
      return measureRowElement(element, entry, instance);
    },
    [enterPass, getScrollElement, leavePass, reflow]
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
            reflow.ensure(scrollElement);
            // Not `measureRow`: without an entry it takes the row as not wrapped anew.
            measureMountedRows(instance, () => {
              rowReportRef.current.fromObserver = false;
              rowRewrappedRef.current = true;
            });
            rowRewrappedRef.current = false;
            // A block or inline link can move even when its row's measured height didn't.
            if (!unrenderedRowMoveRef.current && reflow.elementNeedsCorrection(scrollElement)) {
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
    [reflow, renderRowMoveBeforePaint]
  );
  const { mergeRange, getPinnedSelectionRange } = useTimelineSelectionRange({
    innerRef: virtualInnerRef,
    getScrollElement,
    viewKey,
    count: itemCount,
    getItemKey,
    minSelectableIndex,
    canLoadOlder,
  });
  // virtual-core caches the range by visible indexes, not by measured or estimated sizes.
  const sizeVersion = asInternals(virtualizerRef.current)?.itemSizeCacheVersion ?? 0;
  const threadSizeVersion = threadId ? sizeVersion : 0;
  const threadResizeTick = threadId ? viewportResizeTick : 0;
  const rangeExtractor = useCallback(
    (range: Range): number[] => {
      void threadSizeVersion;
      void threadResizeTick;
      const base =
        threadId && virtualizerRef.current
          ? threadScrollRange(range, virtualizerRef.current, pinThreadLeadingItem)
          : defaultRangeExtractor(range);
      return mergeRange(base, range);
    },
    [mergeRange, pinThreadLeadingItem, threadId, threadResizeTick, threadSizeVersion]
  );
  // Oldest-first rooms/threads use upstream `anchorTo: 'end'` (`scrollEndThreshold: -1`; pin hooks
  // own bottom-following). Newest-first Threads view keeps `anchorTo: 'start'` + `roomScrollLedger`.
  const anchorToEnd = !!threadId || !latestAtTop;
  const previousOptions = virtualizerRef.current?.options;
  // The width session owns same-edge estimate rebuilds, including when core would bank a hold
  // instead of queuing a DOM write. Keep end anchoring for actual prepend/trim outside that case.
  const reflowRebuild =
    anchorToEnd &&
    reflow.getKind() !== undefined &&
    previousOptions?.count === itemCount &&
    previousOptions.getItemKey !== getItemKey &&
    itemCount > 0 &&
    previousOptions.getItemKey(0) === getItemKey(0) &&
    previousOptions.getItemKey(itemCount - 1) === getItemKey(itemCount - 1);
  const committedFolds = useRef({
    foldedRowKeys,
    closedBreakKeys,
    explicitFoldIntent,
    inlineBoundaryKey,
  });
  const survivorAnchorKeyRef = useRef<VirtualItemKey>(undefined);
  const prependAnchorKeyRef = useRef<VirtualItemKey>(undefined);
  const before = committedFolds.current;
  const explicitToggle = before.explicitFoldIntent !== explicitFoldIntent;
  const boundaryChanged = before.inlineBoundaryKey !== inlineBoundaryKey;
  const prev = virtualizerRef.current;
  const staleKeys = new Set<VirtualItemKey>();
  let survivingAnchor:
    | {
        key: VirtualItemKey;
        oldIndex: number;
        oldStart: number;
        anchorOffset: number;
        baseOffset: number;
      }
    | undefined;
  let replaceCoreAnchor = false;
  let prependAnchorKey: VirtualItemKey | undefined;
  if (
    threadId &&
    !reflowRebuild &&
    !resettingView &&
    !suspendThreadHistoryAnchor &&
    !explicitToggle &&
    prev?.measurementsCache.length &&
    (prev.options.getItemKey !== getItemKey ||
      prev.options.count !== itemCount ||
      boundaryChanged ||
      before.foldedRowKeys !== foldedRowKeys ||
      before.closedBreakKeys !== closedBreakKeys)
  ) {
    const cached = prev.itemSizeCache;
    for (const key of foldedRowKeys)
      if (cached.has(key) && cached.get(key) !== 0) staleKeys.add(key);
    for (const key of before.foldedRowKeys)
      if (!foldedRowKeys.has(key) && cached.get(key) === 0) staleKeys.add(key);
    for (const key of closedBreakKeys)
      if (!before.closedBreakKeys.has(key) && cached.has(key)) staleKeys.add(key);
    for (const key of before.closedBreakKeys)
      if (!closedBreakKeys.has(key) && cached.has(key)) staleKeys.add(key);
    if (boundaryChanged) {
      for (const key of [before.inlineBoundaryKey, inlineBoundaryKey]) {
        if (key !== undefined && cached.has(key)) staleKeys.add(key);
      }
    }
    const el = prev.scrollElement;
    const baseOffset = prev.scrollOffset ?? el?.scrollTop ?? 0;
    const first = prev.getVirtualItemForOffset(baseOffset);
    const measurements = prev.measurementsCache;
    const indexes = new Map(
      Array.from({ length: itemCount }, (_, index) => [getItemKey(index), index])
    );
    const newlyCollapsed = (key: VirtualItemKey) =>
      (foldedRowKeys.has(key) && !before.foldedRowKeys.has(key)) ||
      (closedBreakKeys.has(key) && !before.closedBreakKeys.has(key));
    const collapsing = (key: VirtualItemKey) =>
      !indexes.has(key) ||
      foldedRowKeys.has(key) ||
      (closedBreakKeys.has(key) && !before.closedBreakKeys.has(key));
    // Match core's leading-prefix exceptions: a tall root is reading material, and an
    // underfilled stub has no displaced reading position to recover.
    const underfilled =
      el &&
      el.clientHeight > 0 &&
      el.scrollHeight <= el.clientHeight &&
      (measurements.at(-1)?.end ?? 0) <= el.clientHeight + 0.5 &&
      readVirtualizerHoldOffset(prev) === 0;
    let index = first?.index ?? 0;
    while (
      !underfilled &&
      index < anchorSkipLeading &&
      measurements[index]?.key === getItemKey(index) &&
      (measurements[index + 1]?.start ?? Infinity) < baseOffset + (el?.clientHeight ?? 0) / 2
    )
      index += 1;
    const defaultAnchor = measurements[index];
    const prependAnchor = prependAnchorKeyRef.current;
    let relatedFold = false;
    if (prependAnchor !== undefined && !underfilled && index >= anchorSkipLeading) {
      const prependIndex = measurements.findIndex((row) => row.key === prependAnchor);
      // An automatic fold can arrive after the prepend has settled. Skip the inserted rows
      // only when a row at or above the prepend anchor actually folds.
      for (let i = index; i <= prependIndex; i += 1) {
        if (!newlyCollapsed(measurements[i]!.key)) continue;
        index = prependIndex;
        relatedFold = true;
        break;
      }
    }
    for (; index < measurements.length; index += 1) {
      const { key, start, size } = measurements[index]!;
      if (!size || collapsing(key)) continue;
      survivingAnchor = {
        key,
        oldIndex: index,
        oldStart: start,
        anchorOffset: baseOffset - start,
        baseOffset,
      };
      if (relatedFold || (indexes.get(key) ?? index) > index) prependAnchorKey = key;
      break;
    }
    replaceCoreAnchor =
      !!survivingAnchor &&
      (relatedFold || staleKeys.size > 0 || (!!defaultAnchor && collapsing(defaultAnchor.key)));
  }
  const virtualizer = useVirtualizer<HTMLDivElement, Element>({
    count: itemCount,
    getScrollElement,
    estimateSize,
    overscan: 10,
    ...(anchorToEnd
      ? {
          anchorTo: reflowRebuild || replaceCoreAnchor ? 'start' : 'end',
          scrollEndThreshold: -1,
          anchorSkipLeading,
        }
      : {}),
    rangeExtractor,
    ...(opensAtLatest && itemCount > 0
      ? {
          // Core calls this from getScrollOffset, after setOptions, and reuses its measurements.
          initialOffset: (instance: Virtualizer<HTMLDivElement, Element>) =>
            Math.max(
              0,
              instance.getTotalSize() -
                (getScrollElement()?.clientHeight ||
                  (typeof window !== 'undefined' ? window.innerHeight : 640))
            ),
        }
      : {}),
    observeElementRect: observeTimelineRect,
    measureElement: measureRow,
    // Stable across scroll renders; row or estimate changes invalidate virtual-core's cache.
    getItemKey,
  });
  virtualizerRef.current = virtualizer;
  const internal = asInternals(virtualizer)!;
  if (staleKeys.size && internal.itemSizeCacheVersion !== undefined) {
    for (const key of staleKeys) virtualizer.itemSizeCache.delete(key);
    internal.pendingMin = 0;
    internal.itemSizeCacheVersion += 1;
  }
  if (
    survivingAnchor &&
    (replaceCoreAnchor || getItemKey(survivingAnchor.oldIndex) !== survivingAnchor.key)
  ) {
    // Core can preserve the estimated prepend while measurements above that anchor are offscreen
    // relative to the new scroll offset. Keep those deltas anchored too, not just fold evictions.
    survivorAnchorKeyRef.current = survivingAnchor.key;
  }
  if (replaceCoreAnchor && survivingAnchor) {
    const { key, oldStart, baseOffset, anchorOffset } = survivingAnchor;
    const anchor = internal.getMeasurements?.().find((item) => item.key === key);
    if (anchor) {
      const newOffset = Math.max(0, anchor.start + anchorOffset);
      const delta = newOffset - baseOffset;
      if (anchor.start !== oldStart && delta !== 0) {
        if (canWriteScroll(virtualizer) && readVirtualizerHoldOffset(virtualizer) === 0) {
          virtualizer.scrollOffset = newOffset;
          internal.pendingScrollAnchor = { kind: 'anchor', delta };
        } else internal.applyScrollAdjustment?.(delta);
      }
    }
  }
  useLayoutEffect(() => {
    if (prependAnchorKey !== undefined) prependAnchorKeyRef.current = prependAnchorKey;
    committedFolds.current = {
      foldedRowKeys,
      closedBreakKeys,
      explicitFoldIntent,
      inlineBoundaryKey,
    };
  });
  useLayoutEffect(() => {
    if (survivorAnchorKeyRef.current === undefined) return undefined;
    // First paint and its ResizeObserver cascade can still measure prepended rows.
    let frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(() => {
        survivorAnchorKeyRef.current = undefined;
      });
    });
    return () => cancelAnimationFrame(frame);
  });
  useEffect(() => {
    const element = getScrollElement();
    if (!threadId || !element) return undefined;
    const clear = () => {
      survivorAnchorKeyRef.current = undefined;
      prependAnchorKeyRef.current = undefined;
    };
    const onScroll = () => {
      if (asInternals(virtualizer)?._liveClassificationOffset?.() != null) clear();
    };
    for (const name of READER_INTENT_EVENTS)
      element.addEventListener(name, clear, { passive: true });
    element.addEventListener('scroll', onScroll, { capture: true, passive: true });
    return () => {
      for (const name of READER_INTENT_EVENTS) element.removeEventListener(name, clear);
      element.removeEventListener('scroll', onScroll, true);
    };
  }, [getScrollElement, threadId, virtualizer]);
  const reflowPlan = plan(
    virtualizer,
    !(unrenderedInRowReportRef.current || rowReportRef.current.held) || unrenderedRewrapRef.current
  );
  useLayoutEffect(() => commit(virtualizer, reflowPlan));
  const reflowOwnsOffset = reflow.ownsOffset();
  const measureElement = useMemo(
    () => createBatchedMeasurementRef(createScrollMountMeasurement(virtualizer)),
    [virtualizer]
  );

  // Record the reader's row in newest-first Threads view at each commit and scroll.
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
    const { scrollElement } = virtualizer;
    if (
      !canLoadOlder &&
      scrollElement &&
      scrollElement.scrollTop <= 0 &&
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
    if (!anchoringRoomRows || roomAnchorDeltaPx === 0 || reflowOwnsOffset) return;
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
    requestCommit();
  }, [anchoringRoomRows, getScrollElement, reflowOwnsOffset, requestCommit, roomAnchorDeltaPx]);
  useLayoutEffect(() => {
    const scrollElement = getScrollElement();
    const inner = virtualInnerRef.current;
    if (!anchoringRoomRows || !scrollElement?.clientWidth || !inner) {
      roomLedgerViewRef.current = undefined;
      roomLedgerAnchorRef.current = undefined;
      return;
    }
    roomLedgerViewRef.current = {
      keys: roomRowKeys,
      priceRow: priceRoomRowForAnchor,
      listTop: reflow.committedListTopRef.current,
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
      const kind = reflow.getKind();
      if (kind === 'row') {
        // The banner writes its height in rAF, outside any observer or timeline commit.
        flushSync(requestCommit);
        return;
      }
      const listTop = reflow.syncListTop(scrollElement);
      if (kind === 'start' || scrollTop <= 0) return;
      if (listTop - scrollElement.scrollTop - deltaPx > readTopInset(scrollElement)) return;
      const virtualizer = virtualizerRef.current;
      const hold = readVirtualizerHoldOffset(virtualizer);
      if (!canWriteScroll(virtualizer)) {
        const live = scrollElement.scrollTop;
        const remaining = scrollTop + deltaPx - live;
        virtualizer.scrollOffset = live + hold;
        if (Math.abs(remaining) > 0.01) {
          asInternals(virtualizer)?.applyScrollAdjustment?.(remaining);
          flushSync(requestCommit);
        }
        return;
      }
      virtualizer.scrollOffset = reflow.writeTop(scrollElement, scrollTop + deltaPx) + hold;
    },
    [getScrollElement, reflow, requestCommit, threadId]
  );

  const measurementCorrectionPxRef = useRef(0);
  const readMeasurementCorrectionPx = useCallback(() => measurementCorrectionPxRef.current, []);
  const unrenderedRowMove = useCallback(
    () => unrenderedRowMoveRef.current || rowReportRef.current.held,
    []
  );
  const unrenderedRewrap = useCallback(() => unrenderedRewrapRef.current, []);
  const unrenderedInRowReport = useCallback(
    () => unrenderedInRowReportRef.current || rowReportRef.current.held,
    []
  );
  const rowReportHoldActive = useCallback(() => rowReportRef.current.held, []);
  const unrenderedRowMovesPxRef = useRef(0);
  useInsertionEffect(() => {
    const tx = rowReportRef.current;
    // An unchanged entry never calls the adjustment predicate. Don't carry its
    // provenance into explicit resizes in this commit's layout effects.
    if (tx.fromObserver) rowRewrappedRef.current = false;
    tx.fromObserver = false;
    // Sibling effects can commit again before the row report returns. Keep the sizer
    // and mounted range held across those commits, until the release task.
    if (
      tx.activePass > 0 &&
      unrenderedRowMoveRef.current &&
      unrenderedInRowReportRef.current &&
      !unrenderedRewrapRef.current
    ) {
      tx.held = true;
      cancelRowReportRelease(tx);
    }
    unrenderedRowMoveRef.current = false;
    unrenderedInRowReportRef.current = false;
    // The render that showed the rows wrapped anew has committed: a later one asks again.
    unrenderedRewrapRef.current = false;
    unrenderedRowMovesPxRef.current = 0;
  });

  useEffect(() => {
    const scrollElement = getScrollElement();
    if (!scrollElement) return undefined;
    const onStatusBarScrollTop = (event: Event) => {
      reflow.reset();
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
      flushSync(requestCommit);
    };
    scrollElement.addEventListener(STATUS_BAR_SCROLL_TOP_EVENT, onStatusBarScrollTop);
    return () =>
      scrollElement.removeEventListener(STATUS_BAR_SCROLL_TOP_EVENT, onStatusBarScrollTop);
  }, [getScrollElement, reflow, requestCommit]);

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
    if (resettingView || explicitToggle || suspendThreadHistoryAnchor) {
      survivorAnchorKeyRef.current = undefined;
      prependAnchorKeyRef.current = undefined;
    }
    if (resettingView) {
      viewKeyRef.current = viewKey;
      roomLedgerAnchorRef.current = undefined;
    }
    virtualizer.shouldAdjustScrollPositionOnItemSizeChange = (item, delta, instance) => {
      const tx = rowReportRef.current;
      const fromObserver = tx.fromObserver;
      if (fromObserver) unrenderedInRowReportRef.current = true;
      tx.fromObserver = false;
      const rewrapped = rowRewrappedRef.current;
      rowRewrappedRef.current = false;
      if (rewrapped) unrenderedRewrapRef.current = true;
      if (reflow.ownsOffset()) {
        renderRowMoveBeforePaint();
        return false;
      }
      const internal = asInternals(instance);
      const holdOffset = readVirtualizerHoldOffset(instance);
      const offset = !hasPendingVirtualizerAnchor(instance)
        ? (internal?._liveClassificationOffset?.() ?? instance.scrollOffset ?? 0)
        : (instance.scrollOffset ?? 0);
      const { scrollElement } = instance;
      const listTop =
        scrollElement && reflow.readCommittedListTop(scrollElement, virtualInnerRef.current);
      let foldOffset = offset;
      if (scrollElement && listTop != null) {
        // Read computed padding once per row observer batch, not once per tile.
        const visibleTop =
          fromObserver && tx.visibleInset?.scroll === scrollElement
            ? tx.visibleInset.top
            : readVisibleTopInset(scrollElement);
        if (fromObserver) tx.visibleInset = { scroll: scrollElement, top: visibleTop };
        foldOffset += visibleTop - listTop;
      }
      const survivor = survivorAnchorKeyRef.current;
      const survivorIndex =
        survivor === undefined
          ? -1
          : instance.measurementsCache.findIndex((row) => row.key === survivor);
      const above =
        item.index < survivorIndex ||
        (instance.itemSizeCache?.has(item.key) ? item.end <= foldOffset : item.start < foldOffset);
      if (above) {
        if (delta < 0) measurementCorrectionPxRef.current += delta;
        if (holdOffset === 0) unrenderedRowMovesPxRef.current += delta;
        renderRowMoveBeforePaint();
        return true;
      }
      let endCorrection = 0;
      let shownPx: number | undefined;
      if (delta < 0 && canWriteScroll(instance) && holdOffset === 0) {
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
        const applyAdjustment = internal?.applyScrollAdjustment;
        if (endCorrection !== delta && typeof applyAdjustment === 'function') {
          applyAdjustment.call(instance, endCorrection);
          return false;
        }
        return true;
      }
      if (rewrapped || (item.index ?? itemCount) < itemCount - 1) renderRowMoveBeforePaint();
      return false;
    };
  }, [
    explicitToggle,
    itemCount,
    reflow,
    renderRowMoveBeforePaint,
    resettingView,
    suspendThreadHistoryAnchor,
    threadId,
    viewKey,
    virtualizer,
  ]);

  return {
    holdThreadBannerResize,
    measureElement,
    unrenderedRowMove,
    unrenderedRewrap,
    unrenderedInRowReport,
    rowReportHoldActive,
    getPinnedSelectionRange,
    virtualInnerRef,
    virtualizer,
    readMeasurementCorrectionPx,
  };
};
