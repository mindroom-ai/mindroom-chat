import {
  createContext,
  type Dispatch,
  type RefObject,
  type SetStateAction,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import { STICKY_ACTIVITY_HEADER_ATTRIBUTE } from '../ui/disclosureReveal';
import {
  readScrollPadding,
  readTopInset,
  readVisibleTopInset,
} from '../ui/styles/threadHeaderInset';
import { MESSAGE_SENDER_TARGET_PX, MIN_QUICK_REACTION_WIDTH } from './layout/config';

/**
 * Whether focus that just landed on `target` came from the keyboard. A click on a message gives
 * focus to its row as well; the browser marks only keyboard focus `:focus-visible`.
 */
export const isKeyboardFocus = (target: EventTarget | null): boolean => {
  if (!target || typeof (target as Element).matches !== 'function') return false;
  try {
    return (target as Element).matches(':focus-visible');
  } catch {
    // Engines without the selector: count the focus, as before.
    return true;
  }
};

const scrollsVertically = (element: Element): boolean => {
  const { overflowY } = getComputedStyle(element);
  return overflowY === 'auto' || overflowY === 'scroll' || overflowY === 'overlay';
};

/** The nearest ancestor that scrolls the row. */
const findScroller = (row: HTMLElement): HTMLElement | undefined => {
  for (let node = row.parentElement; node; node = node.parentElement) {
    if (scrollsVertically(node)) return node;
  }
  return undefined;
};

/** Marks controls that message action pills must clear, including timeline sibling floats. */
export const TIMELINE_OVERLAY_ATTRIBUTE = 'data-timeline-overlay';
/** Marks the card of an inline canvas, not its fallback notice. */
export const INLINE_CANVAS_ATTRIBUTE = 'data-inline-canvas';
/** Lets inline cards register with their message row so it can hide the hover toolbar. */
export const MessageInlineCanvasContext = createContext<
  Dispatch<SetStateAction<number>> | undefined
>(undefined);
/**
 * The Show full message / Show less button of a long message (CollapsibleMessage). It sits at the
 * end of the message's bottom edge, the corner the toolbar of the row below floats over.
 */
const FOLD_BUTTON = '[data-message-fold] > * > [data-message-disclosure] > button';
/**
 * Code block and file actions, and expanded activity headers. They can sit under a toolbar that
 * moves down into a row.
 */
const CONTENT_ACTIONS = `[data-code-block-actions], [data-file-actions], [${STICKY_ACTIVITY_HEADER_ATTRIBUTE}]`;
/**
 * The tight wrapper around a message's sender name and timestamp at the start of its header row.
 * When wide enough to reach under the toolbar (narrow viewports or long names), the toolbar keeps
 * clear of it.
 */
const SENDER_LINE = '[data-message-sender-line]';
// Space kept between the toolbar and such controls, so a control does not read as part of it.
const CONTROL_GAP_PX = 8;
// Breathing room below the sticky room header or thread banner while a tall row's toolbar travels.
const TRAVEL_GAP_PX = 6;
// The lowest a toolbar moved into its row goes: this far above the row's bottom.
const ROW_END_GAP_PX = 4;

/**
 * The lowest point of what floats over the top of a scroller where a toolbar spanning `left` to
 * `right` would sit: the scroller's `scroll-padding-top` (room header and sticky thread banner)
 * plus a small breathing gap, and any controls floating right above the rows (`[+all]`).
 */
const coveredUntilY = (scroller: HTMLElement, left: number, right: number): number => {
  let bottom = scroller.getBoundingClientRect().top + readTopInset(scroller) + TRAVEL_GAP_PX;
  scroller.querySelectorAll(`[${TIMELINE_OVERLAY_ATTRIBUTE}]`).forEach((overlay) => {
    const rect = overlay.getBoundingClientRect();
    if (rect.width > 0 && rect.left < right && rect.right > left) {
      bottom = Math.max(bottom, rect.bottom + CONTROL_GAP_PX);
    }
  });
  return bottom;
};

/** A control's top and bottom, relative to the top of the toolbar's row. */
type Span = { top: number; bottom: number };

/** A fold button or preceding inline canvas, relative to the top of the toolbar's row. */
type FoldSpan = Span & { ownRow: boolean };

/**
 * Where the toolbar's top goes, relative to the top of its row, or `undefined` for its usual
 * place. `usual` is that place, `covered` where what floats over the top of the timeline ends,
 * `height` the toolbar's own height, `folds` the fold buttons and preceding inline canvases under
 * its span, `senderLine` the row's sender line where it is under the span, and `contentActions`
 * the row's code block and file actions and sticky activity toggles under the span. `currentOffset`
 * is the clearance already applied to the open toolbar, if any.
 */
export const toolbarOffset = (
  usual: number,
  covered: number,
  rowHeight: number,
  height: number,
  folds: FoldSpan[],
  senderLine?: Span,
  contentActions: Span[] = [],
  currentOffset?: number
): number | undefined => {
  const overlapsControl = (at: number, control: Span) =>
    at < control.bottom && at + height > control.top;
  const nearControl = (at: number, control: Span) =>
    at < control.bottom + CONTROL_GAP_PX && at + height > control.top - CONTROL_GAP_PX;
  const clearAt = (at: number) =>
    ![...folds, ...contentActions].some((control) => nearControl(at, control));
  // Travel smoothly below the sticky header/banner once scrolled past usual, clamping 4 px above
  // the row's bottom so short rows never jump above usual.
  let top =
    covered > usual + 0.5
      ? Math.max(usual, Math.min(covered, rowHeight - ROW_END_GAP_PX - height))
      : usual;
  [...folds]
    .sort((a, b) => a.top - b.top)
    .forEach((fold) => {
      if (nearControl(top, fold)) {
        // A fold button or canvas of a row above pushes the toolbar down; the row's own fold
        // button, at its bottom, pushes it up.
        top = fold.ownRow ? fold.top - CONTROL_GAP_PX - height : fold.bottom + CONTROL_GAP_PX;
      }
    });
  // Where the toolbar would cover the buttons of a code block or file (either when traveling
  // into a row or when its resting edge overlaps them), move to the nearest clear spot below them
  // inside the row; if still at rest and too short below, step above them when clear.
  const movedDown = top > usual + 0.5;
  const blockingActions = contentActions.filter((actions) =>
    movedDown ? nearControl(top, actions) : overlapsControl(top, actions)
  );
  if (blockingActions.length > 0) {
    const below = contentActions
      .map((actions) => actions.bottom + CONTROL_GAP_PX)
      .filter((at) => at > top)
      .sort((a, b) => a - b)
      .find((at) => at + height <= rowHeight - ROW_END_GAP_PX && clearAt(at));
    const above =
      Math.min(...blockingActions.map((actions) => actions.top)) - CONTROL_GAP_PX - height;
    // Keep the open toolbar above the actions if a new reaction chip makes room below.
    if (
      (below === undefined || currentOffset === Math.round(above)) &&
      !movedDown &&
      above >= covered &&
      clearAt(above)
    ) {
      top = above;
    } else if (below !== undefined) {
      top = below;
    }
  }
  // When the tight sender line reaches horizontally under the toolbar (narrow viewport or long
  // name), move below it when that fits cleanly inside the row; otherwise float above the row edge
  // when at rest with room above and clear, or fall back below it when a fold button or sticky
  // header blocks going above so the name and timestamp stay readable and clickable.
  // A pill anchored above the row may graze the sender line only if it has not moved down
  // from its usual spot or reached past the sender line's midpoint.
  if (
    senderLine &&
    senderLine.bottom > covered &&
    (top > usual + 0.5 || usual >= 0 || top + height > (senderLine.top + senderLine.bottom) / 2) &&
    top < senderLine.bottom &&
    top + height > senderLine.top
  ) {
    const below = senderLine.bottom + CONTROL_GAP_PX;
    const above = Math.min(0, senderLine.top) - height;
    const fitsBelow = below + height <= rowHeight - ROW_END_GAP_PX && clearAt(below);
    // Keep the open toolbar under the pointer if a new reaction chip makes room below.
    if (
      (!fitsBelow || currentOffset === Math.round(above)) &&
      top <= usual + 0.5 &&
      above >= covered &&
      clearAt(above)
    ) {
      top = above;
    } else if (clearAt(below)) {
      top = below;
    }
  }
  return Math.abs(top - usual) > 0.5 ? Math.round(top) : undefined;
};

/** The inline pill stays in its own header or goes away; it never travels down the row. */
export const useReadingToolbarFit = (
  rowRef: RefObject<HTMLElement | null>,
  toolbarRef: RefObject<HTMLElement | null>,
  onFit: ((identityWidth?: number) => void) | undefined
) => {
  useLayoutEffect(() => {
    if (!onFit) return undefined;
    const row = rowRef.current;
    const header = row?.querySelector(SENDER_LINE);
    const scroller = row && findScroller(row);
    const toolbar = toolbarRef.current;
    if (!header || !toolbar || !scroller) {
      onFit();
      return undefined;
    }
    const measure = () => {
      const box = header.getBoundingClientRect();
      const bar = toolbar.getBoundingClientRect();
      const scroll = scroller.getBoundingClientRect();
      const minTop = Math.max(0, scroll.top + readVisibleTopInset(scroller));
      const maxBottom = Math.min(
        window.innerHeight,
        scroll.bottom - readScrollPadding(scroller).bottom
      );
      const width = box.width - bar.width - CONTROL_GAP_PX;
      // The unread and bottom action floats sit beside the scroller, over the rows.
      const floats = scroller.parentElement?.querySelectorAll(
        `:scope > [${TIMELINE_OVERLAY_ATTRIBUTE}]`
      );
      const covered = Array.from(floats ?? []).some((element) => {
        const rect = element.getBoundingClientRect();
        return (
          bar.left < rect.right &&
          bar.right > rect.left &&
          bar.top < rect.bottom &&
          bar.bottom > rect.top
        );
      });
      onFit(
        !covered &&
          bar.height <= box.height &&
          width >= MESSAGE_SENDER_TARGET_PX &&
          box.top >= minTop - 0.5 &&
          box.bottom <= maxBottom + 0.5 &&
          box.left >= Math.max(0, scroll.left) - 0.5 &&
          box.right <= Math.min(window.innerWidth, scroll.right) + 0.5
          ? width
          : undefined
      );
    };
    measure();
    scroller.addEventListener('scroll', measure, { passive: true });
    const resize = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(measure);
    for (const element of [header, toolbar, scroller]) resize?.observe(element);
    return () => {
      scroller.removeEventListener('scroll', measure);
      resize?.disconnect();
    };
  }, [rowRef, toolbarRef, onFit]);
};

const OCCUPIED = `button, input, select, textarea, summary, [tabindex], [role="button"], [role="img"], [contenteditable], pre, table, img, svg, video, audio, canvas, iframe`;
const READING_FITS = ['menu', 'compact', 'regular', 'full'] as const;
type Clearance = {
  offset?: number;
  fit?: (typeof READING_FITS)[number] | 'hidden';
  atStart?: boolean;
};

const actionTier = (action: Element) => {
  const kind = action.closest('[data-reading-action]')?.getAttribute('data-reading-action');
  return kind === 'more' ? 0 : kind === 'reply' ? 1 : kind === 'quick' ? 3 : 2;
};

/** Reading pills stay within their own row. Measure free space at its two edges in one band. */
const readingClearance = (
  row: HTMLElement,
  toolbar: HTMLElement,
  scroller: HTMLElement
): Clearance => {
  const actions = toolbar.querySelector('[data-message-toolbar] > *');
  const bar = toolbar.getBoundingClientRect();
  if (!actions || !bar.height) return { fit: 'hidden' };
  const box = row.getBoundingClientRect();
  const viewport = scroller.getBoundingClientRect();
  const sender = row.querySelector(SENDER_LINE)?.getBoundingClientRect();
  const covered = Math.max(0, viewport.top + readVisibleTopInset(scroller));
  const lastTop =
    Math.min(box.bottom, viewport.bottom - readScrollPadding(scroller).bottom) - bar.height;
  const firstTop = Math.max(box.top, sender?.bottom ?? covered, covered);
  if (firstTop > lastTop) return { fit: 'hidden' };
  // Prefer the body's inset, but use the available band if zoom leaves less space.
  const bodyTop = row.querySelector('[data-reading-body]')?.getBoundingClientRect().top ?? firstTop;
  const top = Math.min(lastTop, Math.max(firstTop, bodyTop, covered + TRAVEL_GAP_PX));
  const bottom = top + bar.height;
  const { paddingLeft, paddingRight, direction } = getComputedStyle(row);
  const left = box.left + (parseFloat(paddingLeft) || 0);
  const right = box.right - (parseFloat(paddingRight) || 0);
  const gutterLeft = direction === 'rtl' ? right : box.left;
  const gutterRight = direction === 'rtl' ? box.right : left;
  let gutterClear =
    gutterLeft >= viewport.left && gutterRight <= viewport.right && gutterRight > gutterLeft;
  let firstOccupied = right;
  let lastOccupied = left;
  const inBand = (rect: DOMRect, gap: number) => rect.bottom + gap > top && rect.top - gap < bottom;
  const occupy = (rect: DOMRect, gap = 0) => {
    if (!rect.width || !rect.height || !inBand(rect, gap)) return;
    if (rect.left - gap < gutterRight && rect.right + gap > gutterLeft) gutterClear = false;
    if (rect.right <= left || rect.left >= right) return;
    firstOccupied = Math.min(firstOccupied, rect.left - gap);
    lastOccupied = Math.max(lastOccupied, rect.right + gap);
  };
  const range = document.createRange();
  const scan = (node: Node) => {
    if (node instanceof Text && node.data.trim()) {
      range.selectNodeContents(node);
      Array.from(range.getClientRects()).forEach((rect) => occupy(rect));
    }
    if (!(node instanceof Element) || node === toolbar) return;
    const boxes = Array.from(node.getClientRects());
    const link = node.matches('a, [role="link"]');
    if (link || node.matches(`${OCCUPIED}, ${CONTENT_ACTIONS}`)) {
      const gap = node.matches(`${FOLD_BUTTON}, ${CONTENT_ACTIONS}`) ? CONTROL_GAP_PX : 0;
      boxes.forEach((rect) => occupy(rect, gap));
      // Inline link fragments can miss the image's actual hit area.
      if (link) node.querySelectorAll('img').forEach((img) => occupy(img.getBoundingClientRect()));
    } else if (
      boxes.some((rect) => inBand(rect, CONTROL_GAP_PX)) ||
      (!boxes.length && getComputedStyle(node).display === 'contents')
    ) {
      node.childNodes.forEach(scan);
    }
  };
  row.childNodes.forEach(scan);
  const overlay = `[${TIMELINE_OVERLAY_ATTRIBUTE}]`;
  scroller
    .querySelectorAll(overlay)
    .forEach((element) => occupy(element.getBoundingClientRect(), CONTROL_GAP_PX));
  scroller.parentElement
    ?.querySelectorAll(`:scope > ${overlay}`)
    .forEach((element) => occupy(element.getBoundingClientRect(), CONTROL_GAP_PX));

  const [start, end] =
    direction === 'rtl'
      ? [right - lastOccupied, firstOccupied - left]
      : [firstOccupied - left, right - lastOccupied];
  const gap = parseFloat(getComputedStyle(actions).columnGap) || 0;
  const widths = [0, 0, 0, 0];
  Array.from(actions.children).forEach((action) => {
    const tier = actionTier(action);
    widths[tier] = (widths[tier] ?? 0) + action.getBoundingClientRect().width + gap;
  });
  let width = bar.width - actions.getBoundingClientRect().width - gap;
  const offset = top - box.top;
  let placement: Clearance = gutterClear ? { fit: 'menu', offset } : { fit: 'hidden' };
  for (const [tier, fit] of READING_FITS.entries()) {
    width += widths[tier] ?? 0;
    if (fit === 'menu') continue;
    if (width > Math.max(start, end) || (fit === 'full' && box.width < MIN_QUICK_REACTION_WIDTH))
      break;
    placement = { fit, offset, atStart: width > end };
  }
  return placement;
};

/** Position the floating pill without changing its message's layout. */
export const useToolbarClearance = (
  rowRef: RefObject<HTMLElement | null>,
  toolbarRef: RefObject<HTMLElement | null>,
  shown: boolean,
  reading = false
) => {
  const [clearance, setClearance] = useState<Clearance>();
  const clearanceRef = useRef<typeof clearance>(undefined);
  clearanceRef.current = clearance;
  // The toolbar's usual offset from the top of its row, measured while it sits there.
  const usualOffset = useRef<number>(undefined);

  useLayoutEffect(() => {
    const row = rowRef.current;
    if (!shown || !row || typeof row.getBoundingClientRect !== 'function') {
      setClearance(undefined);
      return undefined;
    }
    const scroller = findScroller(row);
    if (!scroller) return undefined;
    let frame = 0;
    const place = () => {
      frame = 0;
      const toolbar = toolbarRef.current;
      if (!toolbar) return;
      const previous = clearanceRef.current;
      if (reading) {
        const next = readingClearance(row, toolbar, scroller);
        if (
          next.fit !== previous?.fit ||
          next.offset !== previous?.offset ||
          next.atStart !== previous?.atStart
        ) {
          const focused = document.activeElement;
          if (
            focused &&
            toolbar.contains(focused) &&
            (next.fit === 'hidden' ||
              (next.fit && actionTier(focused) > READING_FITS.indexOf(next.fit)))
          ) {
            row.focus({ preventScroll: true });
          }
          setClearance(next);
        }
        return;
      }
      const rowRect = row.getBoundingClientRect();
      const bar = toolbar.getBoundingClientRect();
      const currentOffset = previous?.fit ? undefined : previous?.offset;
      if (currentOffset === undefined) usualOffset.current = bar.top - rowRect.top;
      const underBar = (control: Element): Span[] => {
        const rect = control.getBoundingClientRect();
        if (!(rect.width > 0 && rect.left < bar.right && rect.right > bar.left)) return [];
        const top = rect.top - rowRect.top;
        return [{ top, bottom: top + rect.height }];
      };
      const folds = Array.from(scroller.querySelectorAll(FOLD_BUTTON)).flatMap((button) =>
        underBar(button).map((span) => ({ ...span, ownRow: row.contains(button) }))
      );
      const canvases = Array.from(scroller.querySelectorAll(`[${INLINE_CANVAS_ATTRIBUTE}]`))
        .filter(
          (card) =>
            !row.contains(card) &&
            Boolean(card.compareDocumentPosition(row) & Node.DOCUMENT_POSITION_FOLLOWING)
        )
        .flatMap((card) => underBar(card).map((span) => ({ ...span, ownRow: false })));
      const contentActions = Array.from(row.querySelectorAll(CONTENT_ACTIONS)).flatMap(underBar);
      const sender = row.querySelector(SENDER_LINE);
      const [senderLine] = sender ? underBar(sender) : [];
      const covered = coveredUntilY(scroller, bar.left, bar.right) - rowRect.top;
      const offset = toolbarOffset(
        usualOffset.current ?? 0,
        covered,
        rowRect.height,
        bar.height,
        [...folds, ...canvases],
        senderLine,
        contentActions,
        currentOffset
      );
      if (offset !== previous?.offset || previous?.fit) setClearance({ offset });
    };
    place();
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(place);
    };
    scroller.addEventListener('scroll', schedule, { passive: true });
    // Folding or unfolding the row moves its own fold button. A reply's timing or run details
    // arriving with a later edit widen its sender line, which on narrow screens can reach the bar.
    const resize = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(schedule);
    resize?.observe(row);
    // Quick reactions can change the toolbar's width without resizing the row.
    if (toolbarRef.current) resize?.observe(toolbarRef.current);
    const senderLine = row.querySelector(SENDER_LINE);
    if (senderLine) resize?.observe(senderLine);
    // An edit can change the occupied width without changing the row's height.
    const body = reading && row.querySelector('[data-reading-body]');
    const edits = body ? new MutationObserver(schedule) : undefined;
    if (body) edits?.observe(body, { subtree: true, childList: true, characterData: true });
    edits?.observe(row, { childList: true }); // The floating saved mark is a sibling of the body.
    if (reading) resize?.observe(scroller);
    return () => {
      scroller.removeEventListener('scroll', schedule);
      resize?.disconnect();
      edits?.disconnect();
      cancelAnimationFrame(frame);
    };
  }, [rowRef, toolbarRef, shown, reading]);

  return clearance;
};
