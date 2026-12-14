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
import { MESSAGE_SENDER_TARGET_PX } from './layout/config';
import { AvatarColumn, ReadingLayout } from './layout/layout.css';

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

const OCCUPIED_CONTENT = `a, button, input, select, textarea, summary, [tabindex], [role="button"], [role="link"], [contenteditable], pre, table, img, svg, video, audio, canvas, iframe, .${AvatarColumn}`;

type ReadingFit = 'regular' | 'compact' | 'reply' | 'more' | 'hidden';

/** Only measure text fragments in branches that reach the candidate pill. */
const coversContent = (roots: Element[], bar: DOMRect): boolean => {
  const intersects = ({ left, right, top, bottom, width, height }: DOMRect) =>
    width > 0 &&
    height > 0 &&
    left < bar.right &&
    right > bar.left &&
    top < bar.bottom &&
    bottom > bar.top;
  const range = document.createRange();
  const occupied = (node: Node): boolean => {
    if (node instanceof Text) {
      if (!node.data.trim()) return false;
      range.selectNodeContents(node);
      return Array.from(range.getClientRects()).some(intersects);
    }
    if (!(node instanceof Element)) return false;
    const boxes = node.getClientRects();
    if (node.matches(OCCUPIED_CONTENT)) return Array.from(boxes).some(intersects);
    if (
      boxes.length
        ? !Array.from(boxes).some(intersects)
        : getComputedStyle(node).display !== 'contents'
    ) {
      return false;
    }
    return Array.from(node.childNodes).some(occupied);
  };
  return roots.some(occupied);
};

/** The floating pill travels to clear other controls, without changing the message layout. */
export const useToolbarClearance = (
  rowRef: RefObject<HTMLElement | null>,
  toolbarRef: RefObject<HTMLElement | null>,
  shown: boolean,
  reading = false
) => {
  const [clearance, setClearance] = useState<{
    offset?: number;
    fit?: ReadingFit;
    atStart: boolean;
  }>();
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
    const readingBody = reading ? row.querySelector('[data-reading-body]') : null;
    const layout = readingBody?.closest(`.${ReadingLayout}`);
    let frame = 0;
    const place = () => {
      frame = 0;
      const toolbar = toolbarRef.current;
      if (!toolbar) return;
      const rowRect = row.getBoundingClientRect();
      const bar = toolbar.getBoundingClientRect();
      const previous = clearanceRef.current;
      if (previous?.offset === undefined) usualOffset.current = bar.top - rowRect.top;
      const usual = usualOffset.current ?? 0;
      const folds = Array.from(scroller.querySelectorAll(FOLD_BUTTON), (button) => ({
        rect: button.getBoundingClientRect(),
        ownRow: row.contains(button),
      }));
      const canvases = Array.from(scroller.querySelectorAll(`[${INLINE_CANVAS_ATTRIBUTE}]`))
        .filter(
          (card) =>
            !row.contains(card) &&
            Boolean(card.compareDocumentPosition(row) & Node.DOCUMENT_POSITION_FOLLOWING)
        )
        .map((card) => ({ rect: card.getBoundingClientRect(), ownRow: false }));
      const contentActions = Array.from(row.querySelectorAll(CONTENT_ACTIONS), (element) =>
        element.getBoundingClientRect()
      );
      const sender = row.querySelector(SENDER_LINE);
      const senderRect = sender?.getBoundingClientRect();
      const offsetFor = (left: number, right: number, currentOffset?: number) => {
        const underBar = (rect: DOMRect): Span[] =>
          rect.width > 0 && rect.left < right && rect.right > left
            ? [{ top: rect.top - rowRect.top, bottom: rect.bottom - rowRect.top }]
            : [];
        return toolbarOffset(
          usual,
          coveredUntilY(scroller, left, right) - rowRect.top,
          rowRect.height,
          bar.height,
          [...folds, ...canvases].flatMap(({ rect, ownRow }) =>
            underBar(rect).map((span) => ({ ...span, ownRow }))
          ),
          senderRect && underBar(senderRect)[0],
          contentActions.flatMap(underBar),
          currentOffset
        );
      };

      const actions = layout && toolbar.querySelector('[data-message-toolbar] > *');
      let fit: ReadingFit | undefined;
      let offset: number | undefined;
      let atStart = false;
      const wasAtStart = previous?.atStart ?? false;
      if (!layout || !actions || !bar.width) {
        offset = offsetFor(bar.left, bar.right, previous?.offset);
      } else {
        // Hidden actions are still measurable. Both sides use the same inset, recovered from the
        // currently anchored edge so a different width or side never feeds back into the fit.
        const rtl = getComputedStyle(toolbar).direction === 'rtl';
        const inset = rtl !== wasAtStart ? bar.left - rowRect.left : rowRect.right - bar.right;
        const chrome = bar.width - actions.getBoundingClientRect().width;
        const gap = parseFloat(getComputedStyle(actions).columnGap) || 0;
        const slots = Array.from(actions.children, (element) => ({
          width: element.getBoundingClientRect().width,
          action: element.getAttribute('data-reading-action'),
        })).filter(({ width }) => width > 0);
        const tile = row.closest('[data-timeline-rows] > *');
        const preceding = row.previousElementSibling ?? tile?.previousElementSibling;
        const nearby = preceding?.querySelectorAll(`.${ReadingLayout}`);
        const candidates = [undefined, 'regular', 'compact', 'reply', 'more'] as const;
        fit = 'hidden';
        for (const candidate of candidates) {
          const visible = slots.filter(({ action }) => {
            if (candidate === undefined) return true;
            if (candidate === 'regular') return action !== 'quick';
            if (candidate === 'compact') return action === 'reply' || action === 'more';
            return action === candidate;
          });
          if (!visible.length || (candidate !== undefined && visible.length === slots.length))
            continue;
          const width =
            chrome +
            visible.reduce((sum, slot) => sum + slot.width, 0) +
            gap * (visible.length - 1);
          for (const start of [false, true]) {
            const left = rtl !== start ? rowRect.left + inset : rowRect.right - inset - width;
            const right = left + width;
            if (left < rowRect.left - 0.5 || right > rowRect.right + 0.5) continue;
            const currentOffset =
              candidate === previous?.fit && start === wasAtStart ? previous?.offset : undefined;
            const at = offsetFor(left, right, currentOffset);
            const top = rowRect.top + (at ?? usual);
            const content = nearby && top < rowRect.top ? [layout, ...nearby] : [layout];
            if (coversContent(content, new DOMRect(left, top, width, bar.height))) continue;
            fit = candidate;
            offset = at;
            atStart = start;
            break;
          }
          if (fit !== 'hidden') break;
        }
      }
      if (offset !== previous?.offset || fit !== previous?.fit || atStart !== wasAtStart) {
        setClearance({ offset, fit, atStart });
      }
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
    // An edit can move the occupied text and link boxes without resizing the row.
    const edits = readingBody ? new MutationObserver(schedule) : undefined;
    if (readingBody)
      edits?.observe(readingBody, { subtree: true, childList: true, characterData: true });
    return () => {
      scroller.removeEventListener('scroll', schedule);
      resize?.disconnect();
      edits?.disconnect();
      cancelAnimationFrame(frame);
    };
  }, [rowRef, toolbarRef, shown, reading]);

  return clearance;
};
