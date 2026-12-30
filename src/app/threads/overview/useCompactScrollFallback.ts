import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type PointerEvent,
  type RefObject,
  type TouchEvent,
} from 'react';
import { SWIPE_LOCK_SLOP_PX } from '../../navigation/interactiveSwipeMath';

/** Nearby rows and the viewport bottom in the same padding-adjusted coordinates. */
type RowsInView = {
  anchors: { id: string; top: number; segmentStart: number }[];
  scrollTop: number;
  viewTop: number;
  anchorLimit: number;
  order: readonly string[];
  low: number;
  prevBottom: number;
  firstBottom: number;
};

const readAnchorLayout = (view: HTMLElement) => {
  const elements = Array.from(view.querySelectorAll<HTMLElement>(LAYOUT_ROWS));
  const style = elements.length ? getComputedStyle(view) : undefined;
  return {
    elements,
    sections: elements.filter((element) => element.hasAttribute('data-compact-section')),
    scrollPaddingTop: Number.parseFloat(style?.scrollPaddingTop ?? '') || 0,
    // The measured toolbar can update scroll-padding before layout applies the actual padding.
    paddingTop: Number.parseFloat(style?.paddingTop ?? '') || 0,
    scrollHeight: view.scrollHeight,
  };
};
type AnchorLayout = ReturnType<typeof readAnchorLayout>;

type SectionRowKey = (section: string) => string;

/** How many nearby rows are tried, from the top, for one that kept its place. */
const ANCHOR_CANDIDATES = 8;
// Prepended leave rows do not follow the list's layout order.
const LAYOUT_ROWS =
  '[data-scroll-anchor]:not([inert]), [data-compact-section]:not([inert]), [data-compact-spacer]:not([inert])';

const anchorKey = (
  element: HTMLElement,
  sectionRowKey?: SectionRowKey,
  getRowId?: (row: Element) => string | undefined
) => {
  const { scrollAnchor, compactSection } = element.dataset;
  if (scrollAnchor) return getRowId ? getRowId(element) : scrollAnchor;
  return compactSection ? (sectionRowKey?.(compactSection) ?? compactSection) : undefined;
};

const rowsInView = (
  view: HTMLElement,
  { elements, paddingTop, scrollPaddingTop }: AnchorLayout,
  { top: viewTop, bottom: viewBottom }: DOMRect,
  order: readonly string[],
  sectionRowKey?: SectionRowKey,
  getRowId?: (row: Element) => string | undefined,
  hint?: number
) => {
  const anchorLine = viewTop + scrollPaddingTop;
  const bottom = (index: number) =>
    elements[index]?.getBoundingClientRect().bottom ?? (index < 0 ? -Infinity : Infinity);
  // Search the neighbors of the previous first row, or the whole list after a jump.
  const nearby =
    hint !== undefined && bottom(hint - 2) <= anchorLine && bottom(hint + 1) > anchorLine;
  let low = nearby ? Math.max(0, hint - 1) : 0;
  let high = nearby ? Math.min(elements.length, hint + 1) : elements.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (bottom(middle) > anchorLine) high = middle;
    else low = middle + 1;
  }
  const anchors: RowsInView['anchors'] = [];
  const prevBottom = bottom(low - 1);
  let firstBottom = Infinity;
  let segmentStart = 0;
  for (let index = low; index < elements.length && anchors.length < ANCHOR_CANDIDATES; index += 1) {
    const element = elements[index]!;
    const spacer = element.hasAttribute('data-compact-spacer');
    if (spacer) segmentStart = anchors.length;
    const id = spacer ? undefined : anchorKey(element, sectionRowKey, getRowId);
    if (!id && index !== low) continue;
    const rect = element.getBoundingClientRect();
    if (index === low) firstBottom = rect.bottom;
    if (id) anchors.push({ id, top: rect.top - paddingTop, segmentStart });
  }
  return anchors.length > 0
    ? {
        anchors,
        scrollTop: view.scrollTop,
        viewTop,
        anchorLimit: viewBottom - paddingTop,
        order,
        low,
        prevBottom,
        firstBottom,
      }
    : undefined;
};

type OrderLink = { id: string; index: number; previous: OrderLink | undefined };

type SectionOfRow = (key: string) => string | undefined;

/** Find a longest increasing subsequence, excluding cards that switched between sections. */
const stationaryRows = (
  before: readonly string[],
  after: readonly string[],
  sectionOfRow?: SectionOfRow
) => {
  let section: string | undefined;
  const oldRows = new Map(
    before.map((id, index) => {
      section = sectionOfRow?.(id) ?? section;
      return [id, { index, section }] as const;
    })
  );
  section = undefined;
  const tails: OrderLink[] = [];
  for (const id of after) {
    section = sectionOfRow?.(id) ?? section;
    const old = oldRows.get(id);
    // With grouping turned on or off, there is no section on one side to compare.
    if (!old || (old.section && section && old.section !== section)) continue;
    const { index } = old;
    let low = 0;
    let high = tails.length;
    while (low < high) {
      const mid = Math.floor((low + high) / 2);
      if (tails[mid]!.index < index) low = mid + 1;
      else high = mid;
    }
    tails[low] = { id, index, previous: tails[low - 1] };
  }
  const stationary = new Set<string>();
  for (let row = tails.at(-1); row; row = row.previous) stationary.add(row.id);
  return stationary;
};

/**
 * A reader at the top of the list sees new cards arrive there. Further down, changes above a
 * card or section header can push it down unless scroll anchoring compensates. If the offset has
 * not changed, keep the topmost row that kept its relative order in place. If native anchoring,
 * the reader, or another script already scrolled, just record the rows again.
 */
export const useCompactScrollFallback = (
  rows: readonly string[],
  viewRef: RefObject<HTMLElement | null>,
  sectionOfRow?: SectionOfRow,
  sectionRowKey?: SectionRowKey,
  getRowId?: (row: Element) => string | undefined,
  onCompensate?: (before: number, after: number) => void
): void => {
  // The scroll listener needs the latest committed rows. This ref does not decide their order.
  const latestRowsRef = useRef(rows);
  const rowsInViewRef = useRef<RowsInView>(undefined);
  const layoutRef = useRef<AnchorLayout>(undefined);
  // Every commit: a card's thread that loads above the view changes its height without an order
  // change.
  useLayoutEffect(() => {
    latestRowsRef.current = rows;
    const view = viewRef.current;
    if (!view) {
      layoutRef.current = rowsInViewRef.current = undefined;
      return;
    }
    const layout = readAnchorLayout(view);
    const { elements, paddingTop } = layout;
    const before = rowsInViewRef.current;
    if (before && view.scrollTop === before.scrollTop) {
      const stationary =
        before.order === rows ? undefined : stationaryRows(before.order, rows, sectionOfRow);
      // A visible row can hand off to its contiguous neighbors, but not across an unseen gap.
      const anchor = before.anchors
        .filter(
          ({ id, segmentStart }) =>
            before.anchors[segmentStart]!.top < before.anchorLimit && (stationary?.has(id) ?? true)
        )
        .map(({ id, top }) => ({
          top,
          element: elements.find((element) => anchorKey(element, sectionRowKey, getRowId) === id),
        }))
        .find(({ element }) => element);
      // WebKit can parse overflow-anchor without keeping these rows in place. Read the anchor's
      // geometry before checking the offset again so native anchoring can finish first.
      const moved = anchor?.element
        ? anchor.element.getBoundingClientRect().top - paddingTop - anchor.top
        : 0;
      if (Math.abs(moved) >= 0.5 && view.scrollTop === before.scrollTop) {
        view.scrollTop = before.scrollTop + moved;
        onCompensate?.(before.scrollTop, view.scrollTop);
      }
    }
    layoutRef.current = layout;
    rowsInViewRef.current =
      view.scrollTop > 0 && elements.length > 0
        ? rowsInView(
            view,
            layoutRef.current,
            view.getBoundingClientRect(),
            rows,
            sectionRowKey,
            getRowId
          )
        : undefined;
  });
  // The reader's own scrolling moves the rows; the next commit compares from there.
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return undefined;
    const record = () => {
      const { scrollTop } = view;
      if (scrollTop <= 0) {
        rowsInViewRef.current = undefined;
        return;
      }
      const cached = layoutRef.current;
      const usable =
        cached && view.scrollHeight === cached.scrollHeight && cached.elements[0]?.isConnected;
      const layout = usable ? cached : readAnchorLayout(view);
      const viewRect = view.getBoundingClientRect();
      // Unlike the card shells, section headers can themselves glide between commits.
      const moving = layout.sections.some(({ style }) => style.translate || style.scale);
      const before = usable && !moving ? rowsInViewRef.current : undefined;
      if (before) {
        const { top: viewTop, bottom: viewBottom } = viewRect;
        const anchorLine = viewTop + layout.scrollPaddingTop;
        // A sibling can move the view without a list commit; the rows move with it.
        const shift = viewTop - before.viewTop - (scrollTop - before.scrollTop);
        if (before.prevBottom + shift <= anchorLine && before.firstBottom + shift > anchorLine) {
          for (const anchor of before.anchors) anchor.top += shift;
          before.scrollTop = scrollTop;
          before.viewTop = viewTop;
          before.anchorLimit = viewBottom - layout.paddingTop;
          before.prevBottom += shift;
          before.firstBottom += shift;
          return;
        }
      }
      layoutRef.current = moving ? undefined : layout;
      rowsInViewRef.current = rowsInView(
        view,
        layout,
        viewRect,
        latestRowsRef.current,
        sectionRowKey,
        getRowId,
        before?.low
      );
    };
    view.addEventListener('scroll', record, { passive: true });
    return () => view.removeEventListener('scroll', record);
  }, [getRowId, sectionRowKey, viewRef]);
};

export const MOUSE_REST_HOLD_MS = 700;

/** Track a moving mouse separately from a press, which lasts through the click it aims. */
export const usePointerPressOverCards = () => {
  const [pointerPressed, setPointerPressed] = useState(false);
  const [mouseHovering, setMouseHovering] = useState(false);
  const releaseRef = useRef<() => void>(undefined);
  const restTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const clearHover = useCallback(() => {
    clearTimeout(restTimer.current);
    restTimer.current = undefined;
    setMouseHovering(false);
  }, []);
  useLayoutEffect(
    () => () => {
      clearHover();
      releaseRef.current?.();
    },
    [clearHover]
  );

  const holdHover = (event: PointerEvent<HTMLElement>) => {
    if (event.pointerType !== 'mouse' || !event.currentTarget.contains(event.target as Node))
      return;
    clearTimeout(restTimer.current);
    setMouseHovering(true);
    restTimer.current = setTimeout(clearHover, MOUSE_REST_HOLD_MS);
  };

  return {
    pointerPressed,
    mouseHovering,
    onPointerEnter: holdHover,
    onPointerMove: holdHover,
    onPointerUpCapture: holdHover,
    onPointerLeave: (event: PointerEvent<HTMLElement>) => {
      if (event.pointerType === 'mouse') clearHover();
    },
    onPointerDown: (event: PointerEvent<HTMLElement>) => {
      if (event.isPrimary === false || (event.button !== undefined && event.button !== 0)) return;
      releaseRef.current?.();
      const { pointerId, pointerType, clientX: startX, clientY: startY } = event;
      const mouse = pointerType === 'mouse';
      let releaseTimer: ReturnType<typeof setTimeout> | undefined;
      const release = () => {
        window.removeEventListener('pointerup', lift, true);
        window.removeEventListener('pointercancel', cancel, true);
        window.removeEventListener('touchend', finishTouch, true);
        window.removeEventListener('touchcancel', finishTouch, true);
        window.removeEventListener('blur', abort);
        window.removeEventListener('dragend', abort, true);
        window.removeEventListener('click', release);
        clearTimeout(releaseTimer);
        releaseRef.current = undefined;
        setPointerPressed(false);
      };
      const abort = () => {
        if (mouse) clearHover();
        release();
      };
      const moved = ({ clientX, clientY }: { clientX: number; clientY: number }) =>
        Math.hypot(clientX - startX, clientY - startY) >= SWIPE_LOCK_SLOP_PX;
      const waitForClick = () => {
        // Listen only after lift, and in bubble so React's click handler runs first.
        window.addEventListener('click', release);
        // Mouse clicks follow in the same task; allow for the delayed compatibility click on touch.
        releaseTimer = setTimeout(release, mouse ? 0 : 400);
      };
      const lift = (up: globalThis.PointerEvent) => {
        if (up.pointerId !== pointerId || releaseTimer !== undefined) return;
        // Only the list's pointerup capture handler rearms the mouse rest timer.
        if (mouse) clearHover();
        // Let the card commit its swipe in pointerup, as in the touch-only release path.
        if (!mouse && moved(up)) releaseTimer = setTimeout(release, 0);
        else waitForClick();
      };
      const cancel = (cancelled: globalThis.PointerEvent) => {
        if (cancelled.pointerId === pointerId) abort();
      };
      const finishTouch = (end: globalThis.TouchEvent) => {
        if (end.touches.length > 0) return;
        if (end.type === 'touchcancel' || end.defaultPrevented) release();
        else if (releaseTimer === undefined) {
          // WebKit can omit pointerup. The card's earlier window listener queues its swipe commit first.
          if (Array.from(end.changedTouches).some(moved)) releaseTimer = setTimeout(release, 0);
          else waitForClick();
        }
      };
      window.addEventListener('pointerup', lift, true);
      window.addEventListener('pointercancel', cancel, true);
      if (!mouse) {
        window.addEventListener('touchend', finishTouch, true);
        window.addEventListener('touchcancel', finishTouch, true);
      }
      window.addEventListener('blur', abort);
      // WebKit can end a native drag without sending pointerup or pointercancel.
      window.addEventListener('dragend', abort, true);
      releaseRef.current = release;
      setPointerPressed(true);
    },
    onTouchEnd: (event: TouchEvent<HTMLElement>) => {
      // A long press consumes the release click, so there is no click left to wait for.
      if (event.defaultPrevented) releaseRef.current?.();
    },
  };
};
