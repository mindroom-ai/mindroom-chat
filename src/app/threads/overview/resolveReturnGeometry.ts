import { LONGEST_PLAY_MS, MOST_ROWS_IN_MOTION, motionAllowed } from '../../ui/listMotion';
import { motion } from '../../ui/styles/Motion.css';
import { transition } from '../../ui/styles/transition';
import { compactCardClipBounds } from './compactCardKeys';
import { CHECK_GUTTER, CHECK_GUTTER_PX, Departure, LEAVE_DELAY_MS } from './resolveReturn.css';

const ROW = 'data-motion-row';
const COLUMN = 'data-compact-column';
const BOARD = '[data-compact-columns-board]';
const STATIC_HOLD_MS = 790;
const delayedEasing = `${motion.easing.Standard} ${LEAVE_DELAY_MS}ms`;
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
  >
>;

const hold = (element: HTMLElement, first: Styles, final: Styles, glide: string) => {
  const initial: Styles & { transition: string } = { transition: element.style.transition };
  for (const key of Object.keys(first) as (keyof Styles)[]) initial[key] = element.style[key];
  Object.assign(element.style, first, { transition: 'none' });
  return {
    play: () => Object.assign(element.style, final, { transition: glide }),
    finish: (transition = initial.transition) =>
      Object.assign(element.style, { ...initial, transition }),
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
export const captureResolveDeparture = (host: HTMLElement, row: HTMLElement, view: HTMLElement) => {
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
  snapshot.querySelectorAll('[id], [data-thread-root-id]').forEach((node) => {
    node.removeAttribute('id');
    node.removeAttribute('data-thread-root-id');
  });
  snapshot.setAttribute('inert', '');
  snapshot.setAttribute('aria-hidden', 'true');
  snapshot.setAttribute('data-resolve-return-departure', '');
  snapshot.classList.add(Departure);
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
  const insets = [
    clip.top - source.top,
    source.right - clip.right,
    source.bottom - clip.bottom,
    clip.left - source.left,
  ] as const;
  // The outer clip restores the source viewport; the fold animates the copy's inner content.
  if (insets.some((inset) => inset > 0)) {
    snapshot.style.clipPath = `inset(${insets.map((inset) => `${Math.max(0, inset)}px`).join(' ')})`;
    const endCut = insets[getComputedStyle(row).direction === 'rtl' ? 3 : 1];
    if (endCut > 0) snapshot.style.setProperty(CHECK_GUTTER, `${endCut + CHECK_GUTTER_PX}px`);
  }

  return (next: HTMLElement, stop: () => void, keepLiveCardVisible: boolean) => {
    const viewport = next.getBoundingClientRect();
    if (!viewport.width) return undefined;
    if (Math.abs(viewport.width - origin.width) > 2) return null;
    const board = next.querySelector<HTMLElement>(BOARD);
    const rtl = board && getComputedStyle(board).direction === 'rtl';
    const holdLayout = (rows: HTMLElement[], bounds: DOMRect) => {
      const parts: ReturnType<typeof hold>[] = [];
      const focusRow = keepLiveCardVisible && rows.find((row) => row.getAttribute(ROW) === id);
      const fadeIn = (element: HTMLElement) => {
        if (!focusRow || !element.contains(focusRow))
          parts.push(hold(element, { opacity: '0' }, { opacity: '1' }, enterTransition));
      };
      for (const { element, rect } of measure(read(next, COLUMN), bounds)) {
        const was = columnsBefore.get(element.getAttribute(COLUMN));
        if (!was) {
          fadeIn(element);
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
        if (key === id) fadeIn(element);
        else if (was) {
          const dx = board ? 0 : was.left - rect.left;
          const dy = was.top - rect.top;
          if (Math.abs(dx) >= 0.5 || Math.abs(dy) >= 0.5)
            parts.push(
              hold(element, { translate: `${dx}px ${dy}px` }, { translate: 'none' }, rowTransition)
            );
        }
      }
      return parts;
    };
    let parts = holdLayout(read(next, ROW), viewport);
    const copy = snapshot.cloneNode(true) as HTMLElement;
    next.prepend(copy);
    // Remounts settle toolbar insets and fill the first virtual window before this frame.
    const measureFrame = window.requestAnimationFrame(() => {
      // Keep transitions off through the layout read, including the global 0.01ms reduced reset.
      parts.forEach((part) => part.finish('none'));
      const bounds = next.getBoundingClientRect();
      const rows = read(next, ROW);
      const live = rows.find((element) => element.getAttribute(ROW) === id);
      if (live) {
        // Read the real destination before holding columns at their source positions again.
        const { left, top } = relativeRect(live, bounds);
        if (Math.abs(left - x) < 0.5 && Math.abs(top - y) < 0.5) return stop();
      }
      parts.forEach((part) => part.finish());
      parts = holdLayout(rows, bounds);
    });
    let timer: number | undefined;
    let raf = 0;
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      window.clearTimeout(timer);
      window.cancelAnimationFrame(measureFrame);
      window.cancelAnimationFrame(raf);
      copy.remove();
      parts.forEach((part) => part.finish());
    };
    return {
      finish,
      play: () => {
        const mark = () => copy.setAttribute('data-resolve-return-playing', '');
        // No intermediate paint or movement for reduced motion. The hold ends in one jump.
        if (!motionAllowed()) {
          mark();
          timer = window.setTimeout(finish, STATIC_HOLD_MS);
          return;
        }
        raf = window.requestAnimationFrame(() => {
          if (!motionAllowed()) return finish();
          void getComputedStyle(copy).opacity;
          mark();
          parts.forEach((part) => part.play());
          timer = window.setTimeout(finish, LONGEST_PLAY_MS);
        });
      },
    };
  };
};
