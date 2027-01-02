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
import { createThreadScrollProjector, threadScrollRange } from './threadScrollRange';
import { useTimelineSelectionRange } from './timelineSelection';
import { useViewScopedState } from './roomTimelineViewScope';
import type { ItemRange } from './useVirtualPaginator';
import { readTopInset, readVisibleTopInset } from '../ui/styles/threadHeaderInset';
import {
  createBatchedMeasurementRef,
  createScrollMountMeasurement,
  measureMountedRows,
} from './batchedMeasurementRef';
import { planRoomLedgerRender, type RoomLedgerAnchor } from './roomScrollLedger';
import {
  boundarySizeEvictions,
  planThreadHistoryAnchor,
  type ThreadHistoryFolds,
} from './threadHistoryAnchorPlan';
import type { BottomFollowOwner } from './bottomFollowOwner';
import { READER_INTENT_EVENTS } from './scrollQuiescence';
import type { BeginRowInteraction } from '../ui/rowInteraction';
import { IOS_SCROLL_WRITE_DROPPED_EVENT } from '../lib/iosScrollWrites';
import { STATUS_BAR_SCROLL_TOP_EVENT } from '../native/statusBarTapScroll';
import { listShrinkAfterResize, pastEndCorrection } from './timelineListShrink';
import { useWidthReflowAnchor, type WidthReflowControl } from './useWidthReflowAnchor';
import {
  adjustPendingAnchorAtNativeClamp,
  applyVirtualizerScrollAdjustment,
  canWriteScroll,
  clearVirtualizerHoldOffset,
  deferVirtualizerResizeBatch,
  hasPendingVirtualizerAnchor,
  isActiveSmoothScroll,
  isAwaitingVirtualizerEndReadback,
  markItemSizeCacheInvalidated,
  measureVirtualizerElement,
  readItemSizeCacheVersion,
  readLiveClassificationOffset,
  readUnseenLiveOffset,
  readVirtualizerClampedDeficit,
  holdVirtualizerOffset,
  readVirtualizerHoldOffset,
  readVirtualizerMeasurements,
  retryVirtualizerClampedAdjustment,
  setPendingVirtualizerAnchor,
} from './virtualizerPort';
import { unshiftedListHeight, widthChangedFrom } from './widthReflowAnchor';

export type { WidthReflowControl } from './useWidthReflowAnchor';

type VirtualItemKey = VirtualItem['key'];

const EMPTY_KEYS: ReadonlySet<VirtualItemKey> = new Set();

type RowReport = {
  fromObserver: boolean;
  visibleInset?: { scroll: HTMLElement; top: number };
  activePass: number;
  held: boolean;
  windowMoved: boolean;
  measureScrolledRows: boolean;
  releaseTimer: ReturnType<typeof setTimeout> | null;
};

const cancelRowReportRelease = (tx: RowReport) => {
  if (tx.releaseTimer === null) return;
  clearTimeout(tx.releaseTimer);
  tx.releaseTimer = null;
};

const clearRowReportMove = (tx: RowReport) => {
  tx.windowMoved = false;
  tx.measureScrolledRows = false;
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
  bottomFollow?: BottomFollowOwner;
  /** Whether the room's newest row sits at index 0 (Threads view sorted newest-first). */
  latestAtTop?: boolean;
  roomId: string;
  threadId?: string;
  opensAtLatest?: boolean;
  suspendThreadHistoryAnchor?: boolean;
  threadOpeningVisit?: string;
  editingRowKey?: string;
  explicitFoldIntent?: object;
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
} & Partial<ThreadHistoryFolds>;

export type DirectLiveEndPinFollow = (ctx: {
  scrollElement: HTMLDivElement;
  virtualInner: HTMLDivElement;
  measurements: readonly VirtualItem[];
  spacerHeight: number;
  setSpacerHeight: (height: number) => void;
  writeScrollTop: (target: number) => number;
}) => boolean;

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
  /** An external scroll advanced the window during this row report. */
  rowReportWindowMoved: () => boolean;
  /** Keep the timeline's active editor mounted outside the normal virtual range. */
  retainRow: (key: VirtualItemKey) => () => void;
  beginRowInteraction?: BeginRowInteraction;
  /** Bounds to keep during room window pagination, including any retained editor row. */
  getPinnedSelectionRange: () => ItemRange | undefined;
  registerLiveEndPin: (follow: DirectLiveEndPinFollow) => () => void;
  recordReaderChoice: (target: EventTarget | null, viaFocus?: boolean) => boolean;
  /** Whether selection, focus, editing or a disclosure owns the thread position. */
  hasThreadReaderChoice: () => boolean;
  heldEndSpacerRef: RefObject<HTMLDivElement | null>;
  virtualInnerRef: RefObject<HTMLDivElement | null>;
  virtualizer: ReactVirtualizer<HTMLDivElement, Element>;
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
  suspendThreadHistoryAnchor = false,
  threadOpeningVisit,
  editingRowKey,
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
  const heldEndSpacerRef = useRef<HTMLDivElement>(null);
  const imperativeTilesRef = useRef(new Set<HTMLElement>());
  const imperativeSpacerRef = useRef(false);
  const liveEndPinRef = useRef<DirectLiveEndPinFollow>(undefined);
  const registerLiveEndPin = useCallback((follow: DirectLiveEndPinFollow) => {
    liveEndPinRef.current = follow;
    return () => {
      if (liveEndPinRef.current === follow) liveEndPinRef.current = undefined;
    };
  }, []);
  const latestAtTopRef = useRef(latestAtTop);
  const viewKey = `${roomId}|${threadId ?? ''}|${latestAtTop}`;
  const viewKeyRef = useRef(viewKey);
  const resettingView = viewKeyRef.current !== viewKey;
  const projector = useMemo(() => {
    // A different list can reuse this scroller but must not inherit motion samples.
    void viewKey;
    return createThreadScrollProjector();
  }, [viewKey]);
  const [, setCommitTick] = useState(0);
  const virtualizerRef = useRef<ReactVirtualizer<HTMLDivElement, Element>>(null!);
  const readerChoice = useMemo(() => {
    void threadOpeningVisit;
    return { current: undefined as { key: VirtualItemKey; focus?: Element } | undefined };
  }, [threadOpeningVisit]);
  const recordReaderChoice = (target: EventTarget | null, viaFocus = false) => {
    if (threadOpeningVisit !== undefined && target && target instanceof Element) {
      const tile = target.closest('[data-index]');
      const v = virtualizerRef.current;
      if (tile && tile.parentElement === virtualInnerRef.current) {
        const row = v.measurementsCache[v.indexFromElement(tile)];
        if (row) {
          readerChoice.current = {
            key: row.key,
            focus: viaFocus ? target : undefined,
          };
          return true;
        }
      }
    }
    if (viaFocus ? readerChoice.current?.focus : target === null) readerChoice.current = undefined;
    return false;
  };
  const readReaderChoiceKey = useCallback(
    (element: HTMLElement | null) => {
      const choice = readerChoice.current;
      return (
        editingRowKey ??
        (choice && (!choice.focus || choice.focus === element?.ownerDocument?.activeElement)
          ? choice.key
          : undefined)
      );
    },
    [editingRowKey, readerChoice]
  );
  const flushScrolledRowsRef = useRef<() => void>(undefined);
  const requestCommit = useCallback(() => setCommitTick((tick) => tick + 1), []);
  const beginRowInteraction = useCallback<BeginRowInteraction>(
    (key) => {
      if (threadOpeningVisit === undefined) return;
      const end = bottomFollow?.beginRowInteraction(threadOpeningVisit);
      if (!end) return;
      readerChoice.current = { key };
      virtualizerRef.current?.cancelScroll();
      return end;
    },
    [bottomFollow, readerChoice, threadOpeningVisit]
  );
  const { reflow, plan, commit } = useWidthReflowAnchor({
    getScrollElement,
    virtualInnerRef,
    virtualizerRef,
    latestAtTop,
    resettingView,
    threadViewport: !!threadId,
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
  const projectorRef = useRef(projector);
  useInsertionEffect(() => {
    observeThreadRectRef.current = !!threadId;
    projectorRef.current = projector;
    latestAtTopRef.current = latestAtTop;
  }, [latestAtTop, projector, threadId]);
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
    windowMoved: false,
    measureScrolledRows: false,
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
    if (tx.activePass !== 0 || (!tx.held && !tx.windowMoved) || tx.releaseTimer !== null) return;
    // The browser runs microtasks within ResizeObserver delivery. Resize the
    // sizer only in a new task, after those notifications have all finished.
    tx.releaseTimer = setTimeout(() => {
      tx.releaseTimer = null;
      if (tx.activePass !== 0) return;
      const wasHeld = tx.held;
      tx.held = false;
      clearRowReportMove(tx);
      if (wasHeld) requestCommit();
    }, 0);
  }, [requestCommit]);
  useEffect(() => {
    const tx = rowReportRef.current;
    return () => cancelRowReportRelease(tx);
  }, []);
  const placeDirectTiles = useCallback((v: ReactVirtualizer<HTMLDivElement, Element>) => {
    if (!v.elementsCache || typeof v.indexFromElement !== 'function') return;
    const holdOffset = readVirtualizerHoldOffset(v);
    const measurements = readVirtualizerMeasurements(v);
    v.elementsCache.forEach((node, key) => {
      if (!(node instanceof HTMLElement) || !node.isConnected) return;
      const item = measurements[v.indexFromElement(node)];
      if (!item || item.key !== key) return;
      const nextTop = `${item.start - holdOffset}px`;
      if (node.style.top !== nextTop) {
        node.style.top = nextTop;
        imperativeTilesRef.current.add(node);
      }
    });
  }, []);
  const setDirectSpacerHeight = useCallback((height: number) => {
    const spacer = !latestAtTopRef.current ? heldEndSpacerRef.current : null;
    if (!spacer) return;
    const next = Math.max(0, Math.ceil(height));
    if (next === 0 && !imperativeSpacerRef.current) return;
    const nextPx = `${next}px`;
    if (spacer.style.height !== nextPx) spacer.style.height = nextPx;
    if (next > 0) spacer.setAttribute('data-held-end-spacer', '');
    else spacer.removeAttribute('data-held-end-spacer');
    imperativeSpacerRef.current = true;
  }, []);
  const growDirectSpacer = useCallback(
    (deficit: number): boolean => {
      const spacer = !latestAtTopRef.current ? heldEndSpacerRef.current : null;
      if (!spacer || deficit <= 0) return false;
      setDirectSpacerHeight((Number.parseFloat(spacer.style.height) || 0) + deficit);
      return true;
    },
    [setDirectSpacerHeight]
  );
  const applyDirectRowMoves = useCallback(() => {
    const v = virtualizerRef.current;
    if (!v) return;
    const reflowOwns = reflow.ownsOffset();
    if (reflowOwns) {
      reflow.applyDirectAnchor(v, (desiredTop, scrollEl, inner) => {
        const spacer = !latestAtTopRef.current ? heldEndSpacerRef.current : null;
        if (!spacer || readVirtualizerHoldOffset(v) !== 0 || hasPendingVirtualizerAnchor(v)) {
          return false;
        }
        const renderedHeight = Number.parseFloat(inner.style.height) || 0;
        if (renderedHeight <= 0) return false;
        const unshiftedHeight = unshiftedListHeight(v.options, readVirtualizerMeasurements(v));
        const currentSpacer = Number.parseFloat(spacer.style.height) || 0;
        const remainingGrowth = Math.max(0, unshiftedHeight - renderedHeight - currentSpacer);
        const deficit = Math.min(
          Math.ceil(desiredTop - scrollEl.scrollTop),
          Math.ceil(remainingGrowth)
        );
        return growDirectSpacer(deficit);
      });
    }
    placeDirectTiles(v);
    if (growDirectSpacer(readVirtualizerClampedDeficit(v))) retryVirtualizerClampedAdjustment(v);
    const follow = liveEndPinRef.current;
    if (
      reflowOwns ||
      latestAtTopRef.current ||
      !follow ||
      !canWriteScroll(v) ||
      readVirtualizerHoldOffset(v) !== 0 ||
      hasPendingVirtualizerAnchor(v)
    ) {
      return;
    }
    const scrollElement = getScrollElement();
    const virtualInner = virtualInnerRef.current;
    if (!scrollElement || !virtualInner) return;
    follow({
      scrollElement,
      virtualInner,
      measurements: readVirtualizerMeasurements(v),
      spacerHeight: Number.parseFloat(heldEndSpacerRef.current?.style.height ?? '') || 0,
      setSpacerHeight: setDirectSpacerHeight,
      writeScrollTop: (target: number) => {
        const written = reflow.writeTop(scrollElement, target);
        v.scrollOffset = written;
        return written;
      },
    });
  }, [getScrollElement, growDirectSpacer, placeDirectTiles, reflow, setDirectSpacerHeight]);
  // A row that changes size in view or wraps anew moves sibling rows or the list end, which
  // virtual-core renders in React's next task: place non-rewrap RO moves directly in the DOM so
  // no root-global flushSync runs inside ResizeObserver delivery, and flushSync genuine rewraps
  // and explicit non-RO resizes before paint.
  const unrenderedRowMoveRef = useRef(false);
  const renderRowMoveBeforePaint = useCallback(() => {
    if (unrenderedRowMoveRef.current) return;
    unrenderedRowMoveRef.current = true;
    queueMicrotask(() => {
      if (unrenderedRowMoveRef.current) {
        const inRowReport = unrenderedInRowReportRef.current;
        if (inRowReport) enterPass();
        try {
          if (inRowReport && !unrenderedRewrapRef.current) {
            applyDirectRowMoves();
            rowReportRef.current.held = true;
            unrenderedRowMoveRef.current = false;
            unrenderedInRowReportRef.current = false;
            unrenderedRowMovesPxRef.current = 0;
          } else {
            flushSync(requestCommit);
          }
        } finally {
          if (inRowReport) leavePass();
        }
      }
      unrenderedRewrapRef.current = false;
    });
  }, [applyDirectRowMoves, enterPass, leavePass, requestCommit]);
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
        const threadGeometryChanged =
          observeThreadRectRef.current && (heightChanged || widthChanged);
        if (threadGeometryChanged) projectorRef.current.reset();
        onRect(rect);
        if (threadGeometryChanged) setViewportResizeTick((tick) => tick + 1);
      });
      observing = true;
      return stop;
    },
    [reflow, renderRowMoveBeforePaint]
  );
  const {
    mergeRange,
    getPinnedSelectionRange: readSelectionRange,
    isSelectionDragging,
  } = useTimelineSelectionRange({
    innerRef: virtualInnerRef,
    getScrollElement,
    viewKey,
    count: itemCount,
    getItemKey,
    minSelectableIndex,
    canLoadOlder,
  });
  const [retainedRow, setRetainedRow] = useViewScopedState<{ key: VirtualItemKey } | undefined>(
    viewKey,
    () => undefined
  );
  const retainRow = useCallback(
    (key: VirtualItemKey) => {
      const row = { key };
      setRetainedRow(row);
      return () => setRetainedRow((current) => (current === row ? undefined : current));
    },
    [setRetainedRow]
  );
  const retainedIndex = useMemo(() => {
    if (retainedRow) {
      for (let index = 0; index < itemCount; index += 1) {
        if (getItemKey(index) === retainedRow.key) return index;
      }
    }
    return undefined;
  }, [retainedRow, itemCount, getItemKey]);
  const getPinnedSelectionRange = useCallback(() => {
    const selection = readSelectionRange();
    if (retainedIndex === undefined) return selection;
    return {
      start: Math.min(selection?.start ?? retainedIndex, retainedIndex),
      end: Math.max(selection?.end ?? retainedIndex + 1, retainedIndex + 1),
    };
  }, [readSelectionRange, retainedIndex]);
  const staleKeysRef = useRef<ReadonlySet<VirtualItemKey> | undefined>(undefined);
  const suppressExternalHoldRef = useRef(false);
  const holdExternalScrollFirstMeasurement = useCallback(() => {
    const suppress = suppressExternalHoldRef.current;
    suppressExternalHoldRef.current = false;
    return !!threadId && !isSelectionDragging() && !suppress;
  }, [threadId, isSelectionDragging]);
  // virtual-core caches the range by visible indexes, not by measured or estimated sizes.
  const sizeVersion = readItemSizeCacheVersion(virtualizerRef.current);
  const threadSizeVersion = threadId ? sizeVersion : 0;
  const threadResizeTick = threadId ? viewportResizeTick : 0;
  const rangeExtractor = useCallback(
    (range: Range): number[] => {
      void threadSizeVersion;
      void threadResizeTick;
      const base =
        threadId && virtualizerRef.current
          ? threadScrollRange(
              range,
              virtualizerRef.current,
              pinThreadLeadingItem,
              projector.distance()
            )
          : defaultRangeExtractor(range);
      const indexes = mergeRange(base, range);
      return retainedIndex === undefined || indexes.includes(retainedIndex)
        ? indexes
        : [...indexes, retainedIndex].sort((a, b) => a - b);
    },
    [
      mergeRange,
      pinThreadLeadingItem,
      projector,
      retainedIndex,
      threadId,
      threadResizeTick,
      threadSizeVersion,
    ]
  );
  // Oldest-first rooms/threads use upstream `anchorTo: 'end'` (`scrollEndThreshold: -1`; pin hooks
  // own bottom-following). Newest-first Threads view keeps `anchorTo: 'start'` + `roomScrollLedger`.
  const anchorToEnd = !!threadId || !latestAtTop;
  const prev = virtualizerRef.current;
  const previousOptions = prev?.options;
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
  const currentFolds = { foldedRowKeys, closedBreakKeys, explicitFoldIntent, inlineBoundaryKey };
  const committedFolds = useRef(currentFolds);
  const survivorAnchorRef = useRef<{ key: VirtualItemKey; index: number } | undefined>(undefined);
  const prependAnchorRef = useRef<{ key: VirtualItemKey; index: number } | undefined>(undefined);
  const clearHistoryAnchors = useCallback(() => {
    survivorAnchorRef.current = undefined;
    prependAnchorRef.current = undefined;
  }, []);
  const before = committedFolds.current;
  const explicitToggle = before.explicitFoldIntent !== explicitFoldIntent;
  const boundaryChanged = before.inlineBoundaryKey !== inlineBoundaryKey;
  let historyPlan: ReturnType<typeof planThreadHistoryAnchor>;
  const openingThread =
    threadOpeningVisit !== undefined &&
    bottomFollow?.isOpeningThread(threadOpeningVisit, opensAtLatest);
  let readerIndex: number | undefined;
  if (
    threadId &&
    !reflowRebuild &&
    !resettingView &&
    !suspendThreadHistoryAnchor &&
    !explicitToggle &&
    prev?.measurementsCache.length &&
    (boundaryChanged ||
      before.foldedRowKeys !== foldedRowKeys ||
      before.closedBreakKeys !== closedBreakKeys ||
      prev.options.count !== itemCount ||
      prev.measurementsCache.length !== itemCount ||
      prev.options.getItemKey !== getItemKey)
  ) {
    const el = prev.scrollElement;
    const baseOffset = readUnseenLiveOffset(prev) ?? prev.scrollOffset ?? el?.scrollTop ?? 0;
    const listTop = el && reflow.readCommittedListTop(el, virtualInnerRef.current);
    const lookupOffset =
      el && listTop != null ? baseOffset + readVisibleTopInset(el) - listTop : baseOffset;
    const firstIndex = prev.getVirtualItemForOffset(Math.max(0, lookupOffset))?.index ?? 0;
    const selection = readSelectionRange('reading');
    if (el) {
      const visible = (index: number) => {
        const row = prev.measurementsCache[index];
        return row?.size && row.end > lookupOffset && row.start < lookupOffset + el.clientHeight;
      };
      const selected = Math.max(firstIndex, selection?.start ?? 0);
      const key = readReaderChoiceKey(el);
      const chosen =
        key === undefined ? -1 : prev.measurementsCache.findIndex((row) => row.key === key);
      // Mounting alone is not a reading anchor. The chosen row has to intersect the viewport.
      if (selection && selected < selection.end && visible(selected)) readerIndex = selected;
      else if (visible(chosen)) readerIndex = chosen;
    }
    if (!openingThread || readerIndex !== undefined)
      historyPlan = planThreadHistoryAnchor({
        before,
        after: currentFolds,
        measurements: prev.measurementsCache,
        cached: prev.itemSizeCache,
        itemCount,
        getItemKey,
        estimateSize,
        firstIndex,
        readerIndex,
        baseOffset,
        viewportHeight: el?.clientHeight ?? 0,
        scrollHeight: el?.scrollHeight ?? 0,
        holdOffset: readVirtualizerHoldOffset(prev),
        anchorSkipLeading,
        prependAnchor: prependAnchorRef.current,
      });
  }
  // Evict a removed/added inline boundary tile's cached size even when history anchoring is
  // suspended (e.g. open-at-latest unpinning the offscreen root once the final page lands).
  const staleKeys =
    historyPlan?.staleKeys ??
    (threadId && !reflowRebuild && !resettingView && prev
      ? boundarySizeEvictions(before, currentFolds, prev.itemSizeCache)
      : undefined);
  const { survivingAnchor, replaceCoreAnchor, savePrependAnchor } = historyPlan ?? {};
  const unrenderedRowMove = useCallback(
    () => unrenderedRowMoveRef.current || rowReportRef.current.held,
    []
  );
  const unrenderedRewrap = useCallback(() => unrenderedRewrapRef.current, []);
  const unrenderedInRowReport = useCallback(
    () => unrenderedInRowReportRef.current || rowReportRef.current.held,
    []
  );
  const prevItemCountRef = useRef(itemCount);
  // Mirror useHeldRowsLayout's `canHoldWithSpacer` hold (including `rowReportRef.current.held`
  // after direct placement clears the raw flags) so a commit that keeps the sizer held with a
  // React-rendered `heldEndSpacer` during an active row report is not clobbered to 0px.
  const heldWithSpacer =
    !latestAtTop &&
    unrenderedRowMove() &&
    unrenderedInRowReport() &&
    !unrenderedRewrap() &&
    itemCount > 0 &&
    prevItemCountRef.current > 0 &&
    Boolean(virtualInnerRef.current?.style.height);
  const forceReleaseSpacer =
    (!heldWithSpacer && prevItemCountRef.current !== itemCount) ||
    unrenderedRewrapRef.current ||
    resettingView;
  useLayoutEffect(() => {
    prevItemCountRef.current = itemCount;
    const v = virtualizerRef.current;
    const touched = imperativeTilesRef.current;
    if (touched.size > 0 && v && typeof v.indexFromElement === 'function') {
      const measurements = readVirtualizerMeasurements(v);
      const holdOffset = readVirtualizerHoldOffset(v);
      touched.forEach((node) => {
        if (!node.isConnected) return;
        const item = measurements[v.indexFromElement(node)];
        if (!item) return;
        const top = `${item.start - holdOffset}px`;
        if (node.style.top !== top) node.style.top = top;
      });
    }
    touched.clear();
    if (
      imperativeSpacerRef.current &&
      ((!heldWithSpacer && (!rowReportRef.current.held || hasPendingVirtualizerAnchor(v))) ||
        forceReleaseSpacer ||
        readVirtualizerHoldOffset(v) !== 0)
    ) {
      const spacer = heldEndSpacerRef.current;
      if (spacer) {
        spacer.style.height = '0px';
        spacer.removeAttribute('data-held-end-spacer');
      }
      imperativeSpacerRef.current = false;
    }
  });
  const readEndOffset = (instance: Virtualizer<HTMLDivElement, Element>) =>
    Math.max(
      0,
      instance.getTotalSize() -
        (getScrollElement()?.clientHeight ||
          (typeof window !== 'undefined' ? window.innerHeight : 640))
    );
  // A list that was empty or only loading fixed its offset at the top before it had rows.
  const firstOpeningRows =
    openingThread &&
    opensAtLatest &&
    bottomFollow?.canAutoWrite() &&
    readerIndex === undefined &&
    !prev?.scrollOffset &&
    itemCount > (previousOptions?.count ?? itemCount);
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
    onExternalScroll(offset, moving, timeMs, direction) {
      const tx = rowReportRef.current;
      tx.measureScrolledRows = moving && (tx.held || tx.activePass > 0);
      const admitRows = tx.measureScrolledRows && !tx.windowMoved;
      if (admitRows) tx.windowMoved = true;
      const projectionChanged = threadId
        ? projector.sample(
            offset,
            timeMs,
            direction,
            virtualizerRef.current.scrollRect?.height ?? 0
          )
        : false;
      return admitRows || projectionChanged;
    },
    deferResizeObserverSync: true,
    onChange: (_instance, sync) => {
      const tx = rowReportRef.current;
      if (
        !sync &&
        tx.activePass > 0 &&
        !unrenderedRewrapRef.current &&
        ((unrenderedRowMoveRef.current && unrenderedInRowReportRef.current) || tx.held)
      ) {
        applyDirectRowMoves();
      }
      if (!sync || !tx.measureScrolledRows) return;
      tx.measureScrolledRows = false;
      // React Virtual just admitted cold rows. Drain their mount sizes before later
      // scroll listeners see the new window at estimated positions.
      flushScrolledRowsRef.current?.();
    },
    activeOffsetSampling: !!threadId,
    holdExternalScrollFirstMeasurement: threadId ? holdExternalScrollFirstMeasurement : false,
    externalScrollKey: threadId ? viewKey : undefined,
    shouldDeferResizeObserve: () =>
      rowReportRef.current.activePass > 0 || rowReportRef.current.held,
    ...(opensAtLatest && itemCount > 0
      ? {
          // Core calls this from getScrollOffset, after setOptions, and reuses its measurements.
          initialOffset: readEndOffset,
        }
      : {}),
    observeElementRect: observeTimelineRect,
    measureElement: measureRow,
    // Stable across scroll renders; row or estimate changes invalidate virtual-core's cache.
    getItemKey,
  });
  virtualizerRef.current = virtualizer;
  if (staleKeys?.size) {
    for (const key of staleKeys) virtualizer.itemSizeCache.delete(key);
    markItemSizeCacheInvalidated(virtualizer);
  }
  if (
    survivingAnchor &&
    (replaceCoreAnchor || survivingAnchor.newIndex !== survivingAnchor.oldIndex)
  ) {
    // Core can preserve the estimated prepend while measurements above that anchor are offscreen
    // relative to the new scroll offset. Keep those deltas anchored too, not just fold evictions.
    // Row measurement refs run before layout effects, so they need this anchor now.
    survivorAnchorRef.current = {
      key: survivingAnchor.key,
      index: survivingAnchor.newIndex,
    };
  }
  // Start at the newest rows, like an open with its rows at hand, or the top ones mount for nothing.
  if (
    firstOpeningRows &&
    canWriteScroll(virtualizer) &&
    readVirtualizerHoldOffset(virtualizer) === 0
  ) {
    const delta = readEndOffset(virtualizer);
    if (delta > 0) {
      virtualizer.scrollOffset = delta;
      setPendingVirtualizerAnchor(virtualizer, { kind: 'anchor', delta });
    }
  }
  // Align before this render's getVirtualItems() so the right rows mount on the first frame.
  if (replaceCoreAnchor && survivingAnchor) {
    const { key, newIndex, oldStart, baseOffset, anchorOffset } = survivingAnchor;
    const measurements = readVirtualizerMeasurements(virtualizer);
    const anchor = measurements[newIndex]?.key === key ? measurements[newIndex] : undefined;
    if (anchor) {
      const newOffset = Math.max(0, anchor.start + anchorOffset);
      const delta = newOffset - baseOffset;
      if (anchor.start !== oldStart && delta !== 0) {
        if (canWriteScroll(virtualizer) && readVirtualizerHoldOffset(virtualizer) === 0) {
          virtualizer.scrollOffset = newOffset;
          setPendingVirtualizerAnchor(virtualizer, { kind: 'anchor', delta });
        } else applyVirtualizerScrollAdjustment(virtualizer, delta);
      }
    }
  }
  useLayoutEffect(() => {
    if (savePrependAnchor && survivingAnchor) {
      prependAnchorRef.current = { key: survivingAnchor.key, index: survivingAnchor.newIndex };
    }
    committedFolds.current = currentFolds;
  });
  useLayoutEffect(() => {
    if (!staleKeys?.size) return;
    // A surviving row may neither reattach its ref nor report a resize. Use core's
    // measurement path (including measureRow and scroll compensation), without the
    // public ref's isScrolling guard or a flushSync notification from this effect.
    // Re-render the corrected positions before paint; core checks holds and clamps on update.
    try {
      deferVirtualizerResizeBatch(
        virtualizer,
        { sync: false },
        () => {
          for (const key of staleKeys) {
            if (virtualizer.itemSizeCache.has(key)) continue; // A newly attached ref measured it.
            const row = virtualizer.elementsCache.get(key);
            if (!row?.isConnected) continue;
            const index = virtualizer.indexFromElement(row);
            if (index >= 0 && index < virtualizer.options.count && getItemKey(index) === key)
              measureVirtualizerElement(virtualizer, row, index);
          }
        },
        requestCommit
      );
    } finally {
      staleKeysRef.current = undefined;
      suppressExternalHoldRef.current = false;
    }
  }, [getItemKey, requestCommit, staleKeys, virtualizer]);
  useLayoutEffect(() => {
    if (survivorAnchorRef.current === undefined) return undefined;
    // First paint and its ResizeObserver cascade can still measure prepended rows.
    let frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(() => {
        survivorAnchorRef.current = undefined;
      });
    });
    return () => cancelAnimationFrame(frame);
  });
  useEffect(() => {
    const element = getScrollElement();
    if (!threadId || !element) return undefined;
    const onScroll = () => {
      if (readLiveClassificationOffset(virtualizer) != null) clearHistoryAnchors();
    };
    for (const name of READER_INTENT_EVENTS)
      element.addEventListener(name, clearHistoryAnchors, { passive: true });
    element.addEventListener('scroll', onScroll, { capture: true, passive: true });
    return () => {
      for (const name of READER_INTENT_EVENTS)
        element.removeEventListener(name, clearHistoryAnchors);
      element.removeEventListener('scroll', onScroll, true);
    };
  }, [clearHistoryAnchors, getScrollElement, threadId, virtualizer]);
  const reflowPlan = plan(
    virtualizer,
    !(unrenderedInRowReportRef.current || rowReportRef.current.held) || unrenderedRewrapRef.current
  );
  useLayoutEffect(() => {
    if (threadId) projector.committed(virtualizer.targetWindow?.performance.now() ?? 0);
    commit(virtualizer, reflowPlan);
  });
  const reflowOwnsOffset = reflow.ownsOffset();
  const mountMeasurement = useMemo(() => createScrollMountMeasurement(virtualizer), [virtualizer]);
  const measureElement = useMemo(
    () => createBatchedMeasurementRef(mountMeasurement),
    [mountMeasurement]
  );
  useInsertionEffect(() => {
    flushScrolledRowsRef.current = mountMeasurement.flushAttached;
  }, [mountMeasurement]);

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
    // Drop a clamped negative hold once at rest at the true start of the list: either no older
    // page remains, or older history lands after an inline boundary rather than above index 0.
    const { scrollElement } = virtualizer;
    if (
      (!canLoadOlder || inlineBoundaryKey !== undefined) &&
      scrollElement &&
      scrollElement.scrollTop <= 0 &&
      readVirtualizerHoldOffset(virtualizer) < 0 &&
      canWriteScroll(virtualizer) &&
      !isActiveSmoothScroll(virtualizer)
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
    const v = virtualizerRef.current;
    // While writes are held, let virtual-core bank the adjustment instead of writing scrollTop.
    if (canWriteScroll(v) || applyVirtualizerScrollAdjustment(v, roomAnchorDeltaPx) === undefined) {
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
          applyVirtualizerScrollAdjustment(virtualizer, remaining);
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
  const rowReportHoldActive = useCallback(() => rowReportRef.current.held, []);
  const rowReportWindowMoved = useCallback(() => rowReportRef.current.windowMoved, []);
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

  useEffect(() => {
    const scrollElement = getScrollElement();
    if (!scrollElement) return undefined;
    const onWriteDropped = (event: Event) =>
      holdVirtualizerOffset(virtualizerRef.current, (event as CustomEvent<number>).detail);
    scrollElement.addEventListener(IOS_SCROLL_WRITE_DROPPED_EVENT, onWriteDropped);
    return () => scrollElement.removeEventListener(IOS_SCROLL_WRITE_DROPPED_EVENT, onWriteDropped);
  }, [getScrollElement]);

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
    staleKeysRef.current = staleKeys?.size ? staleKeys : undefined;
    if (
      resettingView ||
      explicitToggle ||
      suspendThreadHistoryAnchor ||
      (openingThread && readerIndex === undefined)
    )
      clearHistoryAnchors();
    if (resettingView) {
      viewKeyRef.current = viewKey;
      clearRowReportMove(rowReportRef.current);
      roomLedgerAnchorRef.current = undefined;
    }
    virtualizer.shouldAdjustScrollPositionOnItemSizeChange = (item, delta, instance) => {
      suppressExternalHoldRef.current = false;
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
      const holdOffset = readVirtualizerHoldOffset(instance);
      const pendingAnchor = hasPendingVirtualizerAnchor(instance);
      const nativeOffset = readLiveClassificationOffset(instance);
      const offset = (pendingAnchor ? null : nativeOffset) ?? instance.scrollOffset ?? 0;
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
      const survivor = survivorAnchorRef.current;
      let survivorIndex =
        survivor && instance.measurementsCache[survivor.index]?.key === survivor.key
          ? survivor.index
          : -1;
      // Stable-key measurements can move the chosen reply just like a structural row change.
      if (
        survivorIndex < 0 &&
        scrollElement &&
        listTop != null &&
        !suspendThreadHistoryAnchor &&
        !bottomFollow?.isArmed() &&
        !pendingAnchor &&
        nativeOffset == null &&
        holdOffset === 0 &&
        canWriteScroll(instance)
      ) {
        const key = readReaderChoiceKey(scrollElement);
        const tile = key === undefined ? undefined : instance.elementsCache.get(key);
        if (tile && tile.parentElement === virtualInnerRef.current) {
          const row = instance.measurementsCache[instance.indexFromElement(tile)];
          if (
            row?.size &&
            row.key === key &&
            row.end > foldOffset &&
            row.start < offset - listTop + scrollElement.clientHeight
          )
            survivorIndex = row.index;
        }
      }
      const staleKey = Boolean(staleKeysRef.current?.has(item.key));
      suppressExternalHoldRef.current = staleKey;
      const above =
        item.index < survivorIndex ||
        (item.index !== survivorIndex &&
          (staleKey
            ? item.end + delta <= foldOffset
            : instance.itemSizeCache?.has(item.key)
              ? item.end <= foldOffset
              : item.start < foldOffset));
      if (above) {
        if (delta < 0) measurementCorrectionPxRef.current += delta;
        if (holdOffset === 0) unrenderedRowMovesPxRef.current += delta;
        renderRowMoveBeforePaint();
        return !(
          pendingAnchor &&
          nativeOffset != null &&
          canWriteScroll(instance) &&
          adjustPendingAnchorAtNativeClamp(instance, delta)
        );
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
        renderRowMoveBeforePaint();
        // Like core's resize correction, don't apply a delta to the pre-command offset.
        if (
          threadOpeningVisit !== undefined &&
          bottomFollow?.isOpeningThread(threadOpeningVisit) &&
          isAwaitingVirtualizerEndReadback(instance)
        )
          return false;
        measurementCorrectionPxRef.current += endCorrection;
        if (shownPx === undefined) unrenderedRowMovesPxRef.current += endCorrection;
        if (
          endCorrection !== delta &&
          applyVirtualizerScrollAdjustment(instance, endCorrection) !== undefined
        ) {
          return false;
        }
        return true;
      }
      if (rewrapped || (item.index ?? itemCount) < itemCount - 1) renderRowMoveBeforePaint();
      return false;
    };
  }, [
    bottomFollow,
    clearHistoryAnchors,
    explicitToggle,
    itemCount,
    readReaderChoiceKey,
    reflow,
    renderRowMoveBeforePaint,
    resettingView,
    staleKeys,
    suspendThreadHistoryAnchor,
    openingThread,
    readerIndex,
    threadId,
    threadOpeningVisit,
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
    rowReportWindowMoved,
    retainRow,
    beginRowInteraction: threadOpeningVisit === undefined ? undefined : beginRowInteraction,
    getPinnedSelectionRange,
    registerLiveEndPin,
    recordReaderChoice,
    hasThreadReaderChoice: () =>
      readReaderChoiceKey(getScrollElement()) !== undefined ||
      isSelectionDragging() ||
      readSelectionRange('reading') !== undefined,
    heldEndSpacerRef,
    virtualInnerRef,
    virtualizer,
    readMeasurementCorrectionPx,
  };
};
