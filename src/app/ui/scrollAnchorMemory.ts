import {
  type RefObject,
  useCallback,
  useInsertionEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';

const SCROLL_ANCHOR_ATTRIBUTE = 'data-scroll-anchor';
const SCROLL_ANCHOR_SELECTOR = `[${SCROLL_ANCHOR_ATTRIBUTE}]`;

export type ScrollAnchor = {
  key: string;
  /** The row's top relative to the viewport's top when the list was left. */
  offset: number;
  /** Zero-based position in logical card order when saved, if available. */
  index?: number;
};

export type ColumnViewport = {
  left: number;
  panels: {
    id: string;
    top: number;
    limit?: number;
    /** Zero-based card ordinal (excluding controls) and tile top relative to the panel. */
    row?: { index: number; offset: number };
  }[];
};

export type ScrollAnchorSnapshot = {
  scrollTop: number;
  /** Applied padding when saved. Explicit destinations omit this to keep their viewport offset. */
  paddingTop?: number;
  /** The rows that were in view, so the list can reopen on them after rows reorder. */
  anchors: ScrollAnchor[];
  columns?: ColumnViewport;
};

/** Saved positions by memory key; the owner decides how long they live. */
export type ScrollAnchorMemory = Map<string, ScrollAnchorSnapshot>;

type RowKey = (row: Element) => string | undefined;
type RowIndex = (key: string) => number | undefined;
export const isScrollAnchorIndex = (index: number | undefined): index is number =>
  index !== undefined && Number.isSafeInteger(index) && index >= 0;
const getAnchorKey: RowKey = (row) => row.getAttribute(SCROLL_ANCHOR_ATTRIBUTE) ?? undefined;
const readPaddingTop = (view: HTMLElement) =>
  Number.parseFloat(getComputedStyle(view).paddingTop) || 0;

export const scrollAnchorPaddingDelta = (view: HTMLElement, snapshot?: ScrollAnchorSnapshot) =>
  snapshot?.paddingTop === undefined ? 0 : readPaddingTop(view) - snapshot.paddingTop;

// Rows render top to bottom, so the rows in view end at the first one below it.
export const captureScrollAnchors = (
  view: HTMLElement,
  getRowId: RowKey = getAnchorKey,
  getRowIndex?: RowIndex
): ScrollAnchorSnapshot => {
  const { top, bottom } = view.getBoundingClientRect();
  const anchors: ScrollAnchor[] = [];
  for (const row of view.querySelectorAll(SCROLL_ANCHOR_SELECTOR)) {
    const key = getRowId(row);
    const rect = row.getBoundingClientRect();
    if (rect.top >= bottom) break;
    if (key !== undefined && rect.bottom > top) {
      const index = getRowIndex?.(key);
      anchors.push({ key, offset: rect.top - top, ...(isScrollAnchorIndex(index) && { index }) });
    }
  }
  if (anchors.length === 0) return { scrollTop: view.scrollTop, anchors };
  return { scrollTop: view.scrollTop, paddingTop: readPaddingTop(view), anchors };
};

type RowPlacement = {
  scrollTop: number;
  /** The saved rows that sit where they were at this scroll position. */
  rows: string[];
  pixelTie?: boolean;
  ordinalFallback?: ScrollAnchor;
};

// Rows that kept their order agree on one scroll position. A row that moved,
// such as the thread just opened now sorting first, points somewhere else, so
// take the position most rows agree on, then prefer the least movement in
// logical order (or the nearest saved pixel without complete ranks). Once a
// write has placed rows, later steps keep those rows, or none if they no
// longer agree; until then (no saved row rendered yet), each step votes.
const placeRows = (
  view: HTMLElement,
  snapshot: ScrollAnchorSnapshot,
  placedRows: string[],
  getRowId: RowKey,
  getRowIndex: RowIndex | undefined,
  ordinalFallback?: ScrollAnchor
): RowPlacement | undefined => {
  const fallback = { scrollTop: snapshot.scrollTop, rows: [] };
  if (snapshot.anchors.length === 0) return fallback;

  const saved = new Map(
    snapshot.anchors.map((anchor, order) => [anchor.key, { ...anchor, order }])
  );
  const viewTop = view.getBoundingClientRect().top;
  const paddingDelta = scrollAnchorPaddingDelta(view, snapshot);
  const candidates: RowPlacement[] = [];
  let ordinalPlacement: RowPlacement | undefined;
  view.querySelectorAll(SCROLL_ANCHOR_SELECTOR).forEach((row) => {
    const key = getRowId(row);
    if (ordinalFallback && key === ordinalFallback.key && !row.hasAttribute('inert')) {
      const rect = row.getBoundingClientRect();
      // Clamp the viewport offset, but let later resizes start from the first placement.
      const offset = Math.max(ordinalFallback.offset + paddingDelta, -Math.max(0, rect.height - 1));
      ordinalPlacement = {
        scrollTop: view.scrollTop + rect.top - viewTop - offset,
        rows: [key],
        ordinalFallback: placedRows.length
          ? ordinalFallback
          : { key, offset: offset - paddingDelta },
      };
    }
    const anchor = key === undefined ? undefined : saved.get(key);
    if (key === undefined || !anchor) return;
    const scrollTop =
      view.scrollTop + row.getBoundingClientRect().top - viewTop - anchor.offset - paddingDelta;
    const candidate = candidates.find((entry) => Math.abs(entry.scrollTop - scrollTop) <= 1);
    if (candidate) candidate.rows.push(key);
    else candidates.push({ scrollTop, rows: [key] });
  });

  if (placedRows.length > 0 && placedRows[0] !== ordinalFallback?.key) {
    return candidates.find((candidate) => placedRows.every((key) => candidate.rows.includes(key)));
  }
  const votes = Math.max(0, ...candidates.map(({ rows }) => rows.length));
  const tied = candidates.filter(({ rows }) => rows.length === votes);
  if (tied.length < 2) return tied[0] ?? (ordinalFallback ? ordinalPlacement : fallback);

  // Missing evidence on any participating row makes the whole vote pixel-based.
  const ranked =
    getRowIndex &&
    candidates.map((candidate) => {
      let drift = Infinity;
      let order = Infinity;
      for (const key of candidate.rows) {
        const anchor = saved.get(key)!;
        const current = getRowIndex(key);
        if (!isScrollAnchorIndex(anchor.index) || !isScrollAnchorIndex(current)) return undefined;
        drift = Math.min(drift, Math.abs(anchor.index - current));
        order = Math.min(order, anchor.order);
      }
      return { candidate, drift, order };
    });
  if (ranked?.every((rank) => rank !== undefined)) {
    return ranked
      .filter(({ candidate }) => candidate.rows.length === votes)
      .reduce((best, rank) =>
        rank.drift < best.drift || (rank.drift === best.drift && rank.order < best.order)
          ? rank
          : best
      ).candidate;
  }
  const distance = ({ scrollTop }: RowPlacement) => Math.abs(scrollTop - snapshot.scrollTop);
  const best = tied.reduce((best, candidate) =>
    distance(candidate) < distance(best) ? candidate : best
  );
  return { ...best, pixelTie: true };
};

const getRowKeys = (view: HTMLElement, getRowId: RowKey): string[] =>
  Array.from(view.querySelectorAll(SCROLL_ANCHOR_SELECTOR), getRowId).filter(
    (key): key is string => key !== undefined
  );

// Rows rendering late or added and removed around the others keep the others'
// order; a row sorting past them changes it.
const keepsRowOrder = (before: string[], after: string[]): boolean => {
  const beforeKeys = new Set(before);
  const afterKeys = new Set(after);
  const kept = after.filter((key) => beforeKeys.has(key));
  return before.filter((key) => afterKeys.has(key)).every((key, index) => key === kept[index]);
};

type RestoreState = {
  memoryKey: string;
  /** Cleared once the restore is done following late layout. */
  snapshot?: ScrollAnchorSnapshot;
  /** The rows the last write put back in place. */
  placedRows: string[];
  /** Every row's key, in order, at the last write. */
  rowOrder: string[];
  lastAppliedScrollTop: number;
  restore?: () => void;
};

export type ReportScrollViewport = (snapshot: ScrollAnchorSnapshot, departing?: boolean) => void;

/** The scroll owner coalesces reads. It can deliver an exact final position before parking. */
export const watchScrollViewport = (
  view: HTMLElement,
  read: () => void,
  content?: HTMLElement | null
) => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const schedule = () => {
    timer ??= setTimeout(() => {
      timer = undefined;
      read();
    }, 150);
  };
  const observer = new ResizeObserver(schedule);
  observer.observe(view);
  if (content) observer.observe(content);
  view.addEventListener('scroll', schedule, { capture: true, passive: true });
  schedule();
  return {
    schedule,
    stop: () => {
      clearTimeout(timer);
      observer.disconnect();
      view.removeEventListener('scroll', schedule, true);
    },
  };
};

type ScrollAnchorMemoryOptions = {
  memory: ScrollAnchorMemory;
  /** Must stay the same for the component's lifetime. */
  memoryKey: string;
  /** The scroll container, rendered for the component's whole lifetime. */
  scrollRef: RefObject<HTMLElement | null>;
  /** The rows' container, so rows that render or resize late are followed. */
  contentRef: RefObject<HTMLElement | null>;
  /** False until the rows to restore against have rendered. */
  ready: boolean;
  /** A projected input can render before layout has accepted it for placement. */
  canRestore?: () => boolean;
  /** Opt in to saving on departure into a live passive layer, before Activity hides it. */
  passive?: boolean;
  /** Optional handoff for a window that waits for the first write. */
  progress?: {
    placed?: boolean;
    left?: boolean;
    onWrite?: () => void;
    /** The window offers a fallback; only a successful placement keeps it. */
    ordinalFallback?: ScrollAnchor;
    /** True when exact geometry must be discovered before writing a legacy pixel tie. */
    onPixelTie?: () => boolean;
  };
  getRowId?: RowKey;
  getRowIndex?: RowIndex;
  /** Reconcile the handoff to a late saved row, including the next projected layout. */
  namedAfterFallback?: boolean;
  /** Read the actual visible rows as the reader scrolls or the list resizes. */
  onViewport?: ReportScrollViewport;
  /** Content can change without changing the layout, e.g. an edit to a fixed-height card. */
  viewportRevision?: unknown;
};

/**
 * A plain scroll list that reopens where the reader left it.
 * Rows carry a stable key in `data-scroll-anchor`. On unmount the list saves
 * the rows in view; the next mount scrolls so those rows sit where they were,
 * even if rows above them were added, removed, or reordered meanwhile.
 * Until the reader scrolls or the rows move apart or change order, it keeps
 * them there as late layout resizes the list. The place command puts the
 * mounted list at a place of its own in the same way.
 */
export function useScrollAnchorMemory({
  memory,
  memoryKey,
  scrollRef,
  contentRef,
  ready,
  canRestore,
  passive,
  progress,
  getRowId = getAnchorKey,
  getRowIndex,
  namedAfterFallback,
  onViewport,
  viewportRevision,
}: ScrollAnchorMemoryOptions) {
  const restoreRef = useRef<RestoreState>(undefined);
  const [restarts, setRestarts] = useState(0);
  const readyRef = useRef(ready);
  const progressRef = useRef(progress);
  const rowIndexRef = useRef(getRowIndex);
  const savedOnDeparture = useRef(false);
  // Publish the rendered order in the mutation phase, before this component's layout cleanup
  // can save a departure in the same commit as a DOM reorder.
  useInsertionEffect(() => {
    rowIndexRef.current = getRowIndex;
  }, [getRowIndex]);
  useLayoutEffect(() => {
    readyRef.current = ready && canRestore?.() !== false;
    progressRef.current = progress;
  }, [canRestore, progress, ready]);

  useLayoutEffect(() => {
    const view = scrollRef.current;
    if (!view || !readyRef.current || (passive && savedOnDeparture.current)) return undefined;
    if (restoreRef.current?.memoryKey !== memoryKey) {
      restoreRef.current = {
        memoryKey,
        snapshot: progress?.placed ? undefined : memory.get(memoryKey),
        placedRows: [],
        rowOrder: [],
        lastAppliedScrollTop: view.scrollTop,
      };
    }
    const state = restoreRef.current;

    const stopFollowing = () => {
      state.snapshot = state.restore = undefined;
      if (progress) {
        progress.placed = progress.left = true;
        progress.ordinalFallback = undefined;
      }
      observer?.disconnect();
      view.removeEventListener('scroll', handleScroll);
    };
    const handleScroll = () => {
      if (view.scrollTop !== state.lastAppliedScrollTop) stopFollowing();
    };
    const restore = () => {
      const { snapshot } = state;
      if (!snapshot || canRestore?.() === false) return;
      const placement = placeRows(
        view,
        snapshot,
        state.placedRows,
        getRowId,
        rowIndexRef.current,
        progress?.ordinalFallback
      );
      const rowOrder = getRowKeys(view, getRowId);
      // A reader who left at the top stays at the top, where rows that moved
      // up show; one who scrolled since the last write keeps their place.
      // Late layout moves the placed rows together (cards loading above).
      // Rows that move apart or change order
      // are the list changing under the reader, such as a card leaving or a
      // thread sorting first, and stay where they land.
      if (
        snapshot.scrollTop <= 0 ||
        view.scrollTop !== state.lastAppliedScrollTop ||
        !placement ||
        !keepsRowOrder(state.rowOrder, rowOrder)
      ) {
        stopFollowing();
        return;
      }
      if (placement.pixelTie && progress?.onPixelTie?.()) return;
      view.scrollTop = placement.scrollTop;
      state.placedRows = placement.rows;
      state.rowOrder = rowOrder;
      state.lastAppliedScrollTop = view.scrollTop;
      if (progress) {
        progress.placed = true;
        progress.ordinalFallback = placement.ordinalFallback;
      }
      progress?.onWrite?.();
    };
    const observer = state.snapshot ? new ResizeObserver(restore) : undefined;
    restore();
    if (!state.snapshot || !observer) return undefined;
    state.restore = restore;
    observer.observe(view);
    if (contentRef.current) observer.observe(contentRef.current);
    view.addEventListener('scroll', handleScroll);
    return () => {
      state.restore = undefined;
      observer.disconnect();
      view.removeEventListener('scroll', handleScroll);
    };
  }, [
    canRestore,
    contentRef,
    getRowId,
    memory,
    memoryKey,
    namedAfterFallback,
    passive,
    progress,
    ready,
    restarts,
    scrollRef,
  ]);

  // Keep following the ordinal placement, or retire it if the rows changed order.
  // A list commit can change the placed rows without changing the size ResizeObserver sees.
  useLayoutEffect(() => {
    if (progress?.placed && !progress.left && progress.ordinalFallback)
      restoreRef.current?.restore?.();
  });

  const scheduleViewport = useRef<() => void>(undefined);
  useLayoutEffect(() => {
    const view = scrollRef.current;
    if (!onViewport || !view || !ready || passive) return undefined;
    const { schedule, stop } = watchScrollViewport(
      view,
      () => {
        if (view.clientHeight > 0)
          onViewport(captureScrollAnchors(view, getRowId, rowIndexRef.current));
      },
      contentRef.current
    );
    scheduleViewport.current = schedule;
    return () => {
      scheduleViewport.current = undefined;
      stop();
    };
  }, [contentRef, getRowId, onViewport, passive, ready, scrollRef]);
  useLayoutEffect(() => scheduleViewport.current?.(), [viewportRevision]);

  const saveAndReset = useCallback(
    (view: HTMLElement | null, report?: ReportScrollViewport) => {
      // A list without its rows, before they render or after they all went,
      // keeps the position saved before it. Also skip a zero-height hidden
      // element (`<Activity mode="hidden">` sets `display: none`) while still
      // accepting partial test rects whose `height` is omitted.
      const rect = view?.getBoundingClientRect();
      const hidden = typeof rect?.height === 'number' && rect.height <= 0;
      if (view && readyRef.current && !hidden) {
        const snapshot = captureScrollAnchors(view, getRowId, rowIndexRef.current);
        memory.set(memoryKey, snapshot);
        report?.(snapshot, true);
      }
      // Reset restore and placement progress so subsequent `<Activity>` reveals (which preserve
      // refs and progress state) re-read the saved anchors and track rows shifted while hidden.
      restoreRef.current = undefined;
      if (progressRef.current) {
        progressRef.current.placed = false;
        progressRef.current.left = false;
        progressRef.current.ordinalFallback = undefined;
      }
    },
    [getRowId, memory, memoryKey]
  );

  useLayoutEffect(() => {
    if (passive !== false) return undefined;
    savedOnDeparture.current = false;
    const view = scrollRef.current;
    return () => {
      saveAndReset(view, onViewport);
      savedOnDeparture.current = true;
    };
  }, [onViewport, passive, saveAndReset, scrollRef]);

  useLayoutEffect(() => {
    const view = scrollRef.current;
    return () => {
      // Keep the departure snapshot when the slide settles. A passive Back peek that
      // reconnects through Activity can restore normally, without a live departure.
      if (!savedOnDeparture.current) saveAndReset(view);
      savedOnDeparture.current = false;
    };
  }, [saveAndReset, scrollRef]);

  const place = useCallback(
    (snapshot: ScrollAnchorSnapshot) => {
      if (progressRef.current) progressRef.current.ordinalFallback = undefined;
      const lastAppliedScrollTop = scrollRef.current?.scrollTop ?? 0;
      restoreRef.current = {
        memoryKey,
        snapshot,
        placedRows: [],
        rowOrder: [],
        lastAppliedScrollTop,
      };
      setRestarts((count) => count + 1);
    },
    [memoryKey, scrollRef]
  );

  // Attribute only the list's synchronous compensation, never an earlier scroll by the reader.
  const acceptCompensation = useCallback(
    (before: number, after: number) => {
      const state = restoreRef.current;
      if (
        before !== after &&
        state?.memoryKey === memoryKey &&
        state.snapshot &&
        state.lastAppliedScrollTop === before &&
        progress?.placed &&
        !progress.left &&
        progress.ordinalFallback
      )
        state.lastAppliedScrollTop = after;
    },
    [memoryKey, progress]
  );
  return { place, acceptCompensation };
}
