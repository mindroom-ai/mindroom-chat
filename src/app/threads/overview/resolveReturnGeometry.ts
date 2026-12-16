import { LONGEST_PLAY_MS, MOST_ROWS_IN_MOTION, motionAllowed } from '../../ui/listMotion';
import { motion } from '../../ui/styles/Motion.css';
import { transition } from '../../ui/styles/transition';
import { compactCardClipBounds, navigationIn } from './compactCardKeys';
import * as css from './resolveReturn.css';

const ROW = 'data-motion-row';
const COLUMN = 'data-compact-column';
const BOARD = '[data-compact-columns-board]';
const STATIC_HOLD_MS = 790;
const delayedEasing = `${motion.easing.Standard} ${css.LEAVE_DELAY_MS}ms`;
const columnTransition = transition(
  ['translate', 'inline-size', 'margin-inline-end'],
  motion.duration.Slower,
  delayedEasing
);
const rowTransition = transition(['translate'], motion.duration.Slower, delayedEasing);
const enterTransition = transition(['opacity'], motion.duration.Normal, delayedEasing);

type Styles = Partial<
  Pick<
    CSSStyleDeclaration,
    | 'translate'
    | 'inlineSize'
    | 'minInlineSize'
    | 'maxInlineSize'
    | 'flex'
    | 'marginInlineEnd'
    | 'opacity'
    | 'zIndex'
  >
>;

const hold = (element: HTMLElement, first: Styles, final: Styles, glide: string) => {
  const initial: Styles & { transition: string } = { transition: element.style.transition };
  for (const key of Object.keys(first) as (keyof Styles)[]) initial[key] = element.style[key];
  const entering = first.opacity === '0';
  if (entering) element.setAttribute(css.ENTERING, '');
  Object.assign(element.style, first, { transition: 'none' });
  return {
    play: () => Object.assign(element.style, final, { transition: glide }),
    freeze: () => {
      const computed = getComputedStyle(element);
      const shown: Styles = {};
      for (const key of Object.keys(final) as (keyof Styles)[]) shown[key] = computed[key];
      return () => Object.assign(element.style, shown, { transition: 'none' });
    },
    finish: (transition = initial.transition) => {
      Object.assign(element.style, { ...initial, transition });
      if (entering) element.removeAttribute(css.ENTERING);
    },
  };
};

const relativeRect = (element: HTMLElement, host: DOMRect) => {
  const { left, top, width, height } = element.getBoundingClientRect();
  return new DOMRect(left - host.left, top - host.top, width, height);
};

const read = (host: HTMLElement, attribute: string) => [
  ...host.querySelectorAll<HTMLElement>(`[${attribute}]`),
];
const measure = (nodes: HTMLElement[], viewport: DOMRect) =>
  nodes.length <= MOST_ROWS_IN_MOTION
    ? nodes.map((element) => ({ element, rect: relativeRect(element, viewport) }))
    : [];

/** Capture geometry, not membership: the live layout remains the source of scroll and focus. */
export const captureResolveDeparture = (
  host: HTMLElement,
  row: HTMLElement,
  view: HTMLElement,
  direct: boolean
) => {
  const id = row.getAttribute(ROW);
  const origin = host.getBoundingClientRect();
  const source = row.getBoundingClientRect();
  const clip = compactCardClipBounds(row, view);
  const x = source.left - origin.left;
  const y = source.top - origin.top;
  const positions = (attribute: string) =>
    new Map(
      measure(read(host, attribute), origin).map(({ element, rect }) => [
        element.getAttribute(attribute),
        rect,
      ])
    );
  const rowsBefore = positions(ROW);
  const columnsBefore = positions(COLUMN);
  const snapshot = row.cloneNode(true) as HTMLElement;
  snapshot.removeAttribute(ROW);
  snapshot.style.cssText = '';
  snapshot.querySelector('[data-compact-card-swipe="action"]')?.remove();
  snapshot
    .querySelector<HTMLElement>('[data-compact-card-swipe="track"]')
    ?.style.removeProperty('transform');
  snapshot.querySelectorAll('[id], [data-thread-root-id]').forEach((node) => {
    node.removeAttribute('id');
    node.removeAttribute('data-thread-root-id');
  });
  snapshot.setAttribute('inert', '');
  snapshot.setAttribute('aria-hidden', 'true');
  snapshot.setAttribute('data-resolve-return-departure', '');
  snapshot.classList.add(css.Departure);
  Object.assign(snapshot.style, {
    position: 'absolute',
    margin: '0',
    pointerEvents: 'none',
    top: `${y - host.clientTop}px`,
    // eslint-disable-next-line no-restricted-syntax -- Bounding rectangles use physical left in RTL too.
    left: `${x - host.clientLeft}px`,
    width: `${source.width}px`,
    height: `${source.height}px`,
  });
  const topCut = Math.max(0, clip.top - source.top);
  const rightCut = Math.max(0, source.right - clip.right);
  const bottomCut = Math.max(0, source.bottom - clip.bottom);
  const leftCut = Math.max(0, clip.left - source.left);
  // The outer clip restores the source viewport; the fold animates the copy's inner content.
  if (topCut || rightCut || bottomCut || leftCut) {
    snapshot.style.clipPath = `inset(${topCut}px ${rightCut}px ${bottomCut}px ${leftCut}px)`;
    const blockOffset = (topCut - bottomCut) / 2;
    const endCut = getComputedStyle(row).direction === 'rtl' ? leftCut : rightCut;
    if (blockOffset)
      snapshot.style.setProperty(css.CHECK_CENTER, `${source.height / 2 + blockOffset}px`);
    if (endCut || blockOffset)
      snapshot.style.setProperty(css.CHECK_GUTTER, `${endCut + css.CHECK_GUTTER_PX}px`);
  }

  return (next: HTMLElement, stop: () => void, returningFocus: boolean, pendingWrite: boolean) => {
    const viewport = next.getBoundingClientRect();
    if (!viewport.width) return undefined;
    if (Math.abs(viewport.width - origin.width) > 2) return null;
    const board = next.querySelector<HTMLElement>(BOARD);
    const rtl = board && getComputedStyle(board).direction === 'rtl';
    const holdLayout = (rows: HTMLElement[], bounds: DOMRect) => {
      const focused = next.ownerDocument.activeElement;
      const parts: ReturnType<typeof hold>[] = [];
      for (const { element, rect } of measure(read(next, COLUMN), bounds)) {
        const was = columnsBefore.get(element.getAttribute(COLUMN));
        if (!was) {
          if (!element.contains(focused))
            parts.push(hold(element, { opacity: '0' }, { opacity: '1' }, enterTransition));
          continue;
        }
        // Let CSS keep the destination's flex footprint while the visible width interpolates.
        // The last open column in a bucket can disappear and another column become full-width.
        const dx = rtl ? was.right - rect.right : was.left - rect.left;
        const dw = rect.width - was.width;
        if (Math.abs(dx) < 0.5 && Math.abs(dw) < 0.5) continue;
        parts.push(
          hold(
            element,
            {
              translate: `${dx}px 0px`,
              inlineSize: `${was.width}px`,
              marginInlineEnd: `${dw}px`,
              flex: 'none',
              minInlineSize: '0',
              maxInlineSize: 'none',
            },
            { translate: 'none', inlineSize: `${rect.width}px`, marginInlineEnd: '0px' },
            columnTransition
          )
        );
      }
      for (const { element, rect } of measure(rows, bounds)) {
        const key = element.getAttribute(ROW);
        const was = rowsBefore.get(key);
        // Unlike cards, section headers aren't virtualized: a new key has no painted source slot.
        const enteringHeader =
          !was && rowsBefore.size > 0 && element.hasAttribute('data-compact-section');
        if (key === id || enteringHeader) {
          if (!element.contains(focused))
            parts.push(hold(element, { opacity: '0' }, { opacity: '1' }, enterTransition));
        } else if (was) {
          const dx = board ? 0 : was.left - rect.left;
          const dy = was.top - rect.top;
          if (Math.abs(dx) >= 0.5 || Math.abs(dy) >= 0.5)
            parts.push(
              // Like a normal list glide, travel above the card shells that stay in place.
              hold(
                element,
                { translate: `${dx}px ${dy}px`, zIndex: '1' },
                { translate: 'none' },
                rowTransition
              )
            );
        }
      }
      return parts;
    };
    const liveRow = (rows: HTMLElement[]) => rows.find((element) => element.getAttribute(ROW) === id);
    const stayed = (live: HTMLElement, bounds: DOMRect) => {
      const { left, top } = relativeRect(live, bounds);
      return Math.abs(left - x) < 0.5 && Math.abs(top - y) < 0.5;
    };
    const rows = read(next, ROW);
    const live = liveRow(rows);
    if (direct && live && stayed(live, viewport)) return null;
    const roomView = next.querySelector<HTMLElement>('[data-compact-room-view]');
    const yieldsToFocus = (live: HTMLElement | undefined) => {
      if (!returningFocus) return false;
      if (!roomView) return !!live; // All Threads and Space focus a mounted card without scrolling.
      // Room Columns place the logical card before focusin, even outside the mounted window.
      return (
        !!board &&
        id !== null &&
        !(live ?? roomView).closest('[inert], [hidden], [aria-hidden="true"]') &&
        navigationIn(roomView)?.ids.includes(id)
      );
    };
    if (!direct && (next.contains(next.ownerDocument.activeElement) || yieldsToFocus(live)))
      return null;
    let parts = holdLayout(rows, viewport);
    const copy = snapshot.cloneNode(true) as HTMLElement;
    next.prepend(copy);
    // Remounts settle toolbar insets and fill the first virtual window before this frame.
    const measureFrame = window.requestAnimationFrame(() => {
      // Keep transitions off through the layout read, including the global 0.01ms reduced reset.
      parts.forEach((part) => part.finish('none'));
      const bounds = next.getBoundingClientRect();
      const rows = read(next, ROW);
      const live = liveRow(rows);
      // Read the real destination before holding columns at their source positions again.
      if ((!direct && yieldsToFocus(live)) || (live && stayed(live, bounds))) return stop();
      parts.forEach((part) => part.finish());
      parts = holdLayout(rows, bounds);
    });
    let timer = pendingWrite ? window.setTimeout(stop, LONGEST_PLAY_MS) : undefined;
    let raf = 0;
    let finished = false;
    let heldForPress = false;
    const revealOnFocus = ({ target }: FocusEvent) => {
      // A visible neighbor may receive focus on pointer-down; keep its hit target in place.
      if (target instanceof Element && target.closest(`[${css.ENTERING}]`)) stop();
    };
    const finish = () => {
      if (finished) return;
      finished = true;
      next.removeEventListener('focusin', revealOnFocus);
      window.clearTimeout(timer);
      window.cancelAnimationFrame(measureFrame);
      window.cancelAnimationFrame(raf);
      copy.remove();
      parts.forEach((part) => part.finish());
    };
    next.addEventListener('focusin', revealOnFocus);
    return {
      finish,
      // A press takes over the deadline to keep geometry still through click, capped
      // at LONGEST_PLAY_MS from the start of the hold for long presses or lost releases.
      holdPress: (pressed: boolean) => {
        if (heldForPress) {
          if (!pressed) stop();
          return true;
        }
        if (!pressed) return false;
        heldForPress = true;
        window.cancelAnimationFrame(measureFrame);
        window.cancelAnimationFrame(raf);
        parts.map((part) => part.freeze()).forEach((apply) => apply());
        window.clearTimeout(timer);
        timer = window.setTimeout(stop, LONGEST_PLAY_MS);
        return true;
      },
      play: () => {
        window.clearTimeout(timer);
        const mark = () => copy.setAttribute('data-resolve-return-playing', '');
        // No intermediate paint or movement for reduced motion. The hold ends in one jump.
        if (!motionAllowed()) {
          mark();
          timer = window.setTimeout(stop, STATIC_HOLD_MS);
          return;
        }
        raf = window.requestAnimationFrame(() => {
          if (!motionAllowed()) return stop();
          void getComputedStyle(copy).opacity;
          mark();
          parts.forEach((part) => part.play());
          timer = window.setTimeout(stop, LONGEST_PLAY_MS);
        });
      },
    };
  };
};
