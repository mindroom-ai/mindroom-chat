import { readVisibleTopInset } from '../ui/styles/threadHeaderInset';
import type { SelectionRowKey } from './timelineSelectionEndpoints';

type EdgeDrag = {
  inner: HTMLDivElement;
  selection: Selection;
  resolveRowKey: (node: Node, offset?: number) => SelectionRowKey | undefined;
};

const extendSelectionAtPoint = (
  { inner, selection, resolveRowKey }: EdgeDrag,
  x: number,
  y: number
) => {
  const doc = inner.ownerDocument;
  const hit = doc.elementFromPoint(x, y);
  // A hit on padding can make WebKit return a caret in a distant, pinned row.
  if (!hit || hit === inner || !inner.contains(hit)) return;
  const hitKey = resolveRowKey(hit);
  if (hitKey === undefined) return;
  const caret = doc.caretPositionFromPoint?.(x, y);
  const range = caret ? undefined : doc.caretRangeFromPoint?.(x, y);
  const node = caret?.offsetNode ?? range?.startContainer;
  const offset = caret?.offset ?? range?.startOffset ?? 0;
  if (
    node &&
    node !== inner &&
    inner.contains(node) &&
    resolveRowKey(node, offset) === hitKey &&
    (node !== selection.focusNode || offset !== selection.focusOffset)
  ) {
    selection.extend(node, offset);
  }
};

/** The sticky header and composer put the readable edges inside the native scrollport. */
export const selectionEdgeScroll = (
  scroll: HTMLElement,
  win: Window,
  readDrag: () => EdgeDrag | undefined
) => {
  const edge = 24;
  let pending: number | undefined;
  let paused = false;
  let x = 0;
  let y = 0;
  let previousTop: number | undefined;
  const suspend = (atLimit: boolean) => {
    if (pending !== undefined) win.cancelAnimationFrame(pending);
    pending = undefined;
    previousTop = undefined;
    paused = atLimit;
  };
  const stop = () => suspend(false);
  const tick = () => {
    pending = undefined;
    const active = readDrag();
    if (!active) return stop();
    const rect = scroll.getBoundingClientRect();
    if (x < rect.left || x > rect.right || y < rect.top || y > rect.bottom) return stop();
    const top = rect.top + readVisibleTopInset(scroll);
    // Match native selection's composer edge, not the full footer used for reveal and paging.
    const bottom =
      rect.bottom - (Number.parseFloat(win.getComputedStyle(scroll).scrollPaddingBottom) || 0);
    if (bottom - top < 2) return stop();
    const offset = y < top ? y - top : Math.max(0, y - bottom);
    const delta = Math.max(-edge, Math.min(edge, offset)) * 0.75;
    if (!delta) return stop();
    // Messages can also be visible in gaps alongside the banner or dock controls.
    if (active.inner.contains(scroll.ownerDocument.elementFromPoint(x, y))) return stop();
    const current = scroll.scrollTop;
    const rows = active.inner.getBoundingClientRect();
    const pointerY = Math.max(top + 1, Math.min(y, bottom - 1));
    if (previousTop === current) {
      // The previous scroll has landed and the virtualizer has mounted the rows under the
      // pointer.
      const firstY = Math.max(top, rows.top) + 1;
      const lastY = Math.min(bottom, rows.bottom) - 1;
      if (firstY <= lastY) {
        extendSelectionAtPoint(active, x, Math.max(firstY, Math.min(pointerY, lastY)));
      }
    }
    // Pause at the end of the loaded rows, not the far edge of the scroller's empty padding.
    // Scrolling the list past a stationary pointer can make WebKit snap the focus back.
    const remaining = delta > 0 ? rows.bottom - 1 - pointerY : pointerY - rows.top - 1;
    const step = Math.sign(delta) * Math.min(Math.abs(delta), Math.max(0, remaining));
    const next = Math.max(0, Math.min(current + step, scroll.scrollHeight - scroll.clientHeight));
    if (next === current) return suspend(true);
    // Do not add to any native autoscroll already moving the viewport.
    if (previousTop === undefined || current === previousTop) {
      scroll.scrollTop = next;
      if (scroll.scrollTop === current) return suspend(true);
    }
    previousTop = scroll.scrollTop;
    pending = win.requestAnimationFrame(tick);
  };
  const move = (event: PointerEvent) => {
    if (event.pointerType !== 'mouse' || !(event.buttons & 1)) return stop();
    paused = false;
    x = event.clientX;
    y = event.clientY;
    pending ??= win.requestAnimationFrame(tick);
  };
  const wake = () => {
    if (!paused || pending !== undefined) return;
    paused = false;
    pending = win.requestAnimationFrame(tick);
  };
  return { move, stop, wake };
};
