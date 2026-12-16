import { LONGEST_PLAY_MS, MOST_ROWS_IN_MOTION, motionAllowed } from '../../ui/listMotion';
import { motion } from '../../ui/styles/Motion.css';
import { transition } from '../../ui/styles/transition';
import { Departure, LEAVE_DELAY_MS } from './resolveReturn.css';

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
    finish: () => Object.assign(element.style, initial),
  };
};

const relativeRect = (element: HTMLElement, host: DOMRect) => {
  const { left, top, width, height } = element.getBoundingClientRect();
  return new DOMRect(left - host.left, top - host.top, width, height);
};

const read = (host: HTMLElement, attribute: string) => {
  const nodes = [...host.querySelectorAll<HTMLElement>(`[${attribute}]`)];
  return nodes.length <= MOST_ROWS_IN_MOTION ? nodes : [];
};

/** Capture geometry, not membership: the live layout remains the source of scroll and focus. */
export const captureResolveDeparture = (host: HTMLElement, row: HTMLElement) => {
  const id = row.getAttribute(ROW);
  const origin = host.getBoundingClientRect();
  const source = relativeRect(row, origin);
  const column = row.closest(`[${COLUMN}]`);
  const neighbours = new Map(
    read(host, ROW)
      .filter((element) => element !== row && (!column || column.contains(element)))
      .map((element) => [element.getAttribute(ROW), relativeRect(element, origin)])
  );
  const columns = new Map(
    read(host, COLUMN).map((element) => [
      element.getAttribute(COLUMN),
      relativeRect(element, origin),
    ])
  );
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
    top: `${source.top - host.clientTop}px`,
    // eslint-disable-next-line no-restricted-syntax -- Bounding rectangles use physical left in RTL too.
    left: `${source.left - host.clientLeft}px`,
    width: `${source.width}px`,
    height: `${source.height}px`,
  });

  return (next: HTMLElement) => {
    const viewport = next.getBoundingClientRect();
    if (!viewport.width || Math.abs(viewport.width - origin.width) > 2) return undefined;
    const board = next.querySelector<HTMLElement>(BOARD);
    const rtl = board && getComputedStyle(board).direction === 'rtl';
    const parts: ReturnType<typeof hold>[] = [];
    const destinationColumns = read(next, COLUMN).map((element) => ({
      element,
      rect: relativeRect(element, viewport),
    }));
    for (const { element, rect } of destinationColumns) {
      const was = columns.get(element.getAttribute(COLUMN));
      if (!was) {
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
    const rowsHeld = new Set<HTMLElement>();
    const holdRows = () => {
      const rows = read(next, ROW).filter((element) => !rowsHeld.has(element));
      const rects = rows.map((element) => relativeRect(element, viewport));
      rows.forEach((element, index) => {
        rowsHeld.add(element);
        const key = element.getAttribute(ROW);
        const was = neighbours.get(key);
        const rect = rects[index]!;
        if (key === id)
          parts.push(hold(element, { opacity: '0' }, { opacity: '1' }, enterTransition));
        else if (was) {
          const dx = board ? 0 : was.left - rect.left;
          const dy = was.top - rect.top;
          if (Math.abs(dx) >= 0.5 || Math.abs(dy) >= 0.5)
            parts.push(
              hold(element, { translate: `${dx}px ${dy}px` }, { translate: 'none' }, rowTransition)
            );
        }
      });
    };
    holdRows();
    const copy = snapshot.cloneNode(true) as HTMLElement;
    next.prepend(copy);
    let timer: number | undefined;
    let raf = 0;
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      window.clearTimeout(timer);
      window.cancelAnimationFrame(raf);
      copy.remove();
      parts.forEach((part) => part.finish());
    };
    return {
      finish,
      play: () => {
        const animated = motionAllowed();
        const mark = () => copy.setAttribute('data-resolve-return-playing', '');
        // No intermediate paint or movement for reduced motion. The hold ends in one jump.
        if (!animated) {
          mark();
          timer = window.setTimeout(finish, STATIC_HOLD_MS);
        }
        raf = window.requestAnimationFrame(() => {
          // Freshly mounted column virtualizers fill their first window after the parent commit.
          holdRows();
          if (!animated) return;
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
