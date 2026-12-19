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
  threadHeaderInsetOwner,
  THREAD_HEADER_BOTTOM_GAP_ATTRIBUTE,
} from '../ui/styles/threadHeaderInset';
import { MESSAGE_SENDER_TARGET_PX, MESSAGE_TOOLBAR_ROW_END_GAP_PX } from './layout/config';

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
// The unread and bottom action floats sit beside the scroller, over the rows.
const timelineSiblingFloats = (scroller: HTMLElement) =>
  Array.from(
    scroller.parentElement?.querySelectorAll(`:scope > [${TIMELINE_OVERLAY_ATTRIBUTE}]`) ?? []
  );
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
// An overhanging pill must leave preceding controls reachable, just as it leaves controls
// within the reply reachable when it moves down (#1022, #1687, #1762).
const WORKING_TOGGLE = '[data-collapsed-turn] > * > [data-message-disclosure-toggle]';
const PRECEDING_CONTROLS = `[${INLINE_CANVAS_ATTRIBUTE}], ${WORKING_TOGGLE}`;
/**
 * Code block and file actions, and expanded activity headers. They can sit under a toolbar that
 * moves down into a row.
 */
const FILE_ACTIONS = '[data-file-actions]';
const CONTENT_ACTIONS = `[data-code-block-actions], ${FILE_ACTIONS}, [${STICKY_ACTIVITY_HEADER_ATTRIBUTE}], [${INLINE_CANVAS_ATTRIBUTE}]`;
/**
 * The tight wrapper around a message's sender name and timestamp at the start of its header row.
 * When wide enough to reach under the toolbar (narrow viewports or long names), the toolbar keeps
 * clear of it.
 */
const SENDER_LINE = '[data-message-sender-line]';
// Reading pills can cover neighboring text, but not links or other hit targets.
const READING_HIT_TARGETS = `a[href], a[href] img, button, [role="button"], summary, input, textarea, select,
  [contenteditable="true"], audio[controls], video[controls], ${CONTENT_ACTIONS}, [${INLINE_CANVAS_ATTRIBUTE}]`;
// The sender line includes the reading clock, whose own wrapper can be display: contents.
const READING_NEIGHBOR_TARGETS = `${READING_HIT_TARGETS}, ${SENDER_LINE}, [data-user-id]`;
// Space kept between the toolbar and such controls, so a control does not read as part of it.
const CONTROL_GAP_PX = 8;
// Breathing room below the sticky room header or thread banner while a tall row's toolbar travels.
const TRAVEL_GAP_PX = 6;

/** The toolbar can use the transparent gap below the sticky banner. */
const travelInset = (scroller: HTMLElement, usePaintedEdge: boolean): number =>
  (usePaintedEdge ? readVisibleTopInset(scroller) : readTopInset(scroller)) + TRAVEL_GAP_PX;

// The native sticky rail's position, expressed in row coordinates for collision checks.
const travelTop = (usual: number, covered: number, rowHeight: number, height: number) =>
  covered > usual + 0.5
    ? Math.max(usual, Math.min(covered, rowHeight - MESSAGE_TOOLBAR_ROW_END_GAP_PX - height))
    : usual;

/** A control's top and bottom, relative to the top of the toolbar's row. */
type Span = { top: number; bottom: number };

/** A fold button or preceding control, relative to the top of the toolbar's row. */
type FoldSpan = Span & { ownRow: boolean };

/**
 * Where the toolbar's top goes, relative to the top of its row, or `undefined` for its usual
 * place. `usual` is that place, `covered` where what floats over the top of the timeline ends,
 * `height` the toolbar's own height, `folds` the fold buttons and preceding controls under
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
  let top = travelTop(usual, covered, rowHeight, height);
  [...folds]
    .sort((a, b) => a.top - b.top)
    .forEach((fold) => {
      if (nearControl(top, fold)) {
        // A control above the row pushes the toolbar down; the row's own fold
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
      .find((at) => at + height <= rowHeight - MESSAGE_TOOLBAR_ROW_END_GAP_PX && clearAt(at));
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
    const fitsBelow =
      below + height <= rowHeight - MESSAGE_TOOLBAR_ROW_END_GAP_PX && clearAt(below);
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
      const covered = timelineSiblingFloats(scroller).some((element) => {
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

// Measure the inset and choose explicit slots for collisions and phone reading mode,
// where the pill must clear the body without moving it.
export const useToolbarClearance = (
  rowRef: RefObject<HTMLElement | null>,
  toolbarRef: RefObject<HTMLElement | null>,
  shown: boolean,
  focused = false,
  isThreadRoot = false
) => {
  const [clearance, setClearance] = useState<{
    stickyInset?: number;
    shift?: number;
    placement?: 'start' | 'obstructed';
  }>();
  const clearanceRef = useRef<typeof clearance>(undefined);
  clearanceRef.current = clearance;
  useLayoutEffect(() => {
    const row = rowRef.current;
    if (!shown || !row || typeof row.getBoundingClientRect !== 'function') {
      setClearance(undefined);
      return undefined;
    }
    const scroller = findScroller(row);
    const rail = toolbarRef.current;
    const toolbar = rail?.firstElementChild;
    if (!scroller || !rail || !toolbar) return undefined;
    let frame = 0;
    const place = () => {
      frame = 0;
      const rowRect = row.getBoundingClientRect();
      const scroll = scroller.getBoundingClientRect();
      const viewportTop = scroll.top - rowRect.top;
      const bar = toolbar.getBoundingClientRect();
      const usual = rail.getBoundingClientRect().top - rowRect.top;
      const readingBody = row.querySelector('[data-reading-body]');
      const floats = readingBody ? timelineSiblingFloats(scroller) : [];
      const tile = readingBody && row.closest('[data-timeline-rows] > [data-index]');
      const scopes = readingBody
        ? (tile?.parentElement?.querySelectorAll(':scope > [data-index]') ??
          scroller.querySelectorAll('[data-message-id]'))
        : [];
      const previous = clearanceRef.current;
      const bodyTop = readingBody
        ? readingBody.getBoundingClientRect().top - rowRect.top
        : Infinity;
      // Stop at the body, not the row edge: the row's padding joins the pill to the hover area.
      const resting = Math.min(usual, bodyTop - bar.height);
      let obstructed = false;
      let stickyInset: number | undefined;
      const placementAt = (inlineStart: boolean, detached: boolean) => {
        // Both edges use the same inset. Mirror the measured footprint for the other edge,
        // regardless of the writing direction or which edge is currently rendered.
        const currentEdge = inlineStart === (previous?.placement === 'start');
        const [left, right] = currentEdge
          ? [bar.left, bar.right]
          : [rowRect.left + rowRect.right - bar.right, rowRect.left + rowRect.right - bar.left];
        const underBar = (rect: DOMRect, clip?: DOMRect): Span[] => {
          if (!(rect.width > 0 && rect.left < right && rect.right > left)) return [];
          const top = clip ? Math.max(rect.top, clip.top) : rect.top;
          const bottom = clip ? Math.min(rect.bottom, clip.bottom) : rect.bottom;
          if (clip && bottom <= top) return [];
          return [{ top: top - rowRect.top, bottom: bottom - rowRect.top }];
        };
        const controlSpan = (control: Element) => underBar(control.getBoundingClientRect());
        const overlaps = (at: number, span: Span) => at < span.bottom && at + bar.height > span.top;
        const targetsIn = (scope: Element, exclude: Element, selector = READING_HIT_TARGETS) =>
          Array.from(scope.querySelectorAll(selector))
            .filter((target) => !exclude.contains(target))
            .flatMap((target) => {
              // Client rects still include the part hidden by a collapsed message.
              const clip = target.closest('[data-expanded="false"]')?.getBoundingClientRect();
              return Array.from(target.getClientRects()).flatMap((rect) => underBar(rect, clip));
            });
        const folds = Array.from(scroller.querySelectorAll(FOLD_BUTTON)).flatMap((button) =>
          controlSpan(button).map((span) => ({ ...span, ownRow: row.contains(button) }))
        );
        const precedingControls = Array.from(scroller.querySelectorAll(PRECEDING_CONTROLS))
          .filter(
            (control) =>
              !row.contains(control) &&
              Boolean(control.compareDocumentPosition(row) & Node.DOCUMENT_POSITION_FOLLOWING)
          )
          .flatMap((control) => {
            const working = control.matches(WORKING_TOGGLE);
            return controlSpan(control).map((span) => ({ ...span, ownRow: false, working }));
          });
        const foldControls = [...folds, ...precedingControls];
        const contentActions = Array.from(row.querySelectorAll(CONTENT_ACTIONS)).flatMap(
          controlSpan
        );
        const sender = row.querySelector(SENDER_LINE);
        const [senderLine] = sender ? controlSpan(sender) : [];
        // Keep the full inset for a wide root sender line so a small scroll doesn't flip the
        // toolbar from above the line to below it.
        const usePaintedEdge = !!readingBody || (isThreadRoot && !senderLine);
        const inset = travelInset(scroller, usePaintedEdge);
        const covered = viewportTop + inset;
        const placeBelow = (floor: number, controls = foldControls) =>
          toolbarOffset(
            resting,
            floor,
            rowRect.height,
            bar.height,
            controls,
            senderLine,
            contentActions,
            currentEdge && previous?.shift !== undefined ? usual + previous.shift : undefined
          ) ?? resting;
        const placeWithFallback = (controls = foldControls) => {
          const top = placeBelow(covered, controls);
          // If the painted edge leaves a control covered, keep the full-inset placement.
          return !readingBody &&
            usePaintedEdge &&
            contentActions.some((span) => overlaps(top, span))
            ? placeBelow(viewportTop + travelInset(scroller, false), controls)
            : top;
        };
        const top = placeWithFallback();
        if (!readingBody) {
          // CSS owns unobstructed travel, even with controls elsewhere in the row.
          // Only override it when the collision solver picks a different position.
          if (Math.abs(top - travelTop(usual, covered, rowRect.height, bar.height)) <= 0.5) {
            stickyInset = inset;
          }
          // Keep the keyboard position, but don't trade a clear Working button for covered
          // reply controls or let the displaced pointer pill spill into the next row.
          const displacedByWorking =
            top > resting &&
            precedingControls.some(({ working }) => working) &&
            (globalThis.matchMedia?.('(hover: hover)').matches ?? true) &&
            top > placeWithFallback([...folds, ...precedingControls.filter((p) => !p.working)]);
          obstructed =
            Array.from(row.querySelectorAll(`${FILE_ACTIONS}, [${INLINE_CANVAS_ATTRIBUTE}]`))
              .flatMap(controlSpan)
              .some((span) => overlaps(top, span)) ||
            (displacedByWorking &&
              (top + bar.height > rowRect.height ||
                targetsIn(row, toolbar, READING_NEIGHBOR_TARGETS).some((span) =>
                  overlaps(top, span)
                )));
          return top;
        }

        const visibleBottom = Math.min(
          window.innerHeight,
          scroll.bottom - readScrollPadding(scroller).bottom
        );
        // Only focus can keep the pill open beyond pointer reach of the row.
        const firstTop = Math.max(covered, detached ? -rowRect.top : -bar.height);
        const visibleEnd = visibleBottom - rowRect.top - bar.height;
        const lastTop = detached ? visibleEnd : Math.min(rowRect.height, visibleEnd);
        if (firstTop > lastTop) return undefined;
        const firstY = rowRect.top + firstTop;
        const lastY = rowRect.top + lastTop + bar.height;
        // A tile can contain other messages and controls outside the hovered message.
        const neighboringTargets = Array.from(scopes).flatMap((scope) => {
          if (scope === row) return [];
          const rect = scope.getBoundingClientRect();
          return rect.top < lastY && rect.bottom > firstY
            ? targetsIn(scope, row, READING_NEIGHBOR_TARGETS)
            : [];
        });
        const blockers = [
          // Keep toolbarOffset's control gap when using a fallback placement too.
          ...foldControls.map(({ top, bottom }) => ({
            top: top - CONTROL_GAP_PX,
            bottom: bottom + CONTROL_GAP_PX,
          })),
          ...floats.flatMap(controlSpan),
          ...neighboringTargets,
        ];
        // At the opposite edge, the resting pill can reach the row's avatar-side controls.
        if (inlineStart) blockers.push(...targetsIn(row, toolbar));
        const fits = (at: number) =>
          at >= firstTop && at <= lastTop && !blockers.some((span) => overlaps(at, span));
        if (top + bar.height <= bodyTop && fits(top)) return top;

        if (!inlineStart) blockers.push(...targetsIn(row, toolbar));
        if (senderLine) blockers.push(senderLine);
        if (fits(rowRect.height)) return rowRect.height;
        if (fits(top)) return top;
        if (detached) {
          let above = Math.min(resting, lastTop);
          for (const span of blockers.sort((a, b) => b.bottom - a.bottom)) {
            if (overlaps(above, span)) above = span.top - bar.height;
          }
          if (fits(above)) return above;
        }
        const clearTop = blockers
          .sort((a, b) => a.top - b.top)
          .reduce((at, span) => (overlaps(at, span) ? span.bottom : at), firstTop);
        return fits(clearTop) ? clearTop : undefined;
      };

      const fit = (detached: boolean) => {
        const end = placementAt(false, detached);
        if (end !== undefined) return { top: end };
        const start = placementAt(true, detached);
        return start === undefined ? undefined : { top: start, placement: 'start' as const };
      };
      const position = fit(false) ?? (focused ? fit(true) : undefined);
      const top = position?.top;
      const shift =
        stickyInset !== undefined || top === undefined || top === usual ? undefined : top - usual;
      const placement = position && !obstructed ? position.placement : 'obstructed';
      if (
        stickyInset !== previous?.stickyInset ||
        shift !== previous?.shift ||
        placement !== previous?.placement
      ) {
        setClearance({ stickyInset, shift, placement });
      }
    };
    place();
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(place);
    };
    scroller.addEventListener('scroll', schedule, { passive: true, capture: true });
    // Folding or unfolding the row moves its own fold button. A reply's timing or run details
    // arriving with a later edit widen its sender line, which on narrow screens can reach the bar.
    const resize = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(schedule);
    resize?.observe(row);
    // Quick reactions can change the toolbar's width without resizing the row.
    resize?.observe(toolbar);
    resize?.observe(scroller);
    const senderLine = row.querySelector(SENDER_LINE);
    if (senderLine) resize?.observe(senderLine);
    // The measured overlays can change the inset without resizing the scroller.
    const chrome = new MutationObserver(schedule);
    const insetOwner = threadHeaderInsetOwner(scroller);
    if (insetOwner) chrome.observe(insetOwner, { attributeFilter: ['style'] });
    chrome.observe(scroller, { attributeFilter: ['style', THREAD_HEADER_BOTTOM_GAP_ATTRIBUTE] });
    return () => {
      chrome.disconnect();
      scroller.removeEventListener('scroll', schedule, true);
      resize?.disconnect();
      cancelAnimationFrame(frame);
    };
  }, [rowRef, toolbarRef, shown, focused, isThreadRoot]);

  return clearance;
};
