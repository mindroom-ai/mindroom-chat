import { readScrollPadding, readVisibleTopInset } from '../ui/styles/threadHeaderInset';

export const COLLAPSED_MESSAGE_SELECTOR = '[data-expanded="false"]';
export const FLOW_ROW_ATTRIBUTE = 'data-flow-row';

export const elementOffset = (element: Element, scroller: HTMLElement) =>
  element.getBoundingClientRect().top - scroller.getBoundingClientRect().top;

export const clickedAnchorTarget = (target: EventTarget | null) =>
  target instanceof Element ? target.closest('a, button, [role="link"], [role="button"]') : null;

/** Read DOM geometry only before a width change and only within the one tall reading row. */
export function findVisibleBlockInRow(rowEl: Element, scrollEl: HTMLElement, headerInset: number) {
  const viewport = scrollEl.getBoundingClientRect();
  const row = rowEl.getBoundingClientRect();
  const line = Math.max(viewport.top + headerInset, row.top);
  const rowBottom = Math.min(viewport.bottom, row.bottom);
  let intersecting: { element: Element; viewportY: number } | undefined;
  for (const element of rowEl.querySelectorAll(
    'p, li, tr, h1, h2, h3, h4, h5, h6, pre, blockquote, hr'
  )) {
    // A block can move under the fold's clip even when the row stays the same height.
    const clip = element.closest(COLLAPSED_MESSAGE_SELECTOR);
    if (clip && rowEl.contains(clip)) continue;
    // Chromium can report nonzero boxes in a closed details body; only its first summary shows.
    const closedBody = element.closest('details:not([open]) > :not(summary:first-of-type)');
    if (closedBody && rowEl.contains(closedBody.parentElement)) continue;
    const { top, bottom } = element.getBoundingClientRect();
    if (bottom <= top || rowBottom <= line || bottom <= line + 1 || top >= rowBottom) continue;
    const block = { element, viewportY: top - viewport.top };
    if (top >= line - 1) return block;
    intersecting ??= block;
  }
  return intersecting;
}

export type FlowAnchor = {
  key: string;
  blockPath: ReadonlyArray<{ index: number; tag: string }>;
  offset: number;
  rowOffset: number;
};

export const findFlowRow = (rows: HTMLElement, key: string): HTMLElement | null => {
  if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') {
    return rows.querySelector(`:scope > [${FLOW_ROW_ATTRIBUTE}="${CSS.escape(key)}"]`);
  }
  for (const row of rows.children) {
    if (row instanceof HTMLElement && row.getAttribute(FLOW_ROW_ATTRIBUTE) === key) return row;
  }
  return null;
};

/** Normal-flow rows are ordered by geometry. Don't measure the full thread on each scroll. */
export function firstFlowRowPast(rows: HTMLElement, line: number): number {
  let low = 0;
  let high = rows.children.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (rows.children[mid]!.getBoundingClientRect().bottom <= line) low = mid + 1;
    else high = mid;
  }
  return low;
}

export function captureFlowAnchor(
  scroller: HTMLElement,
  rows: HTMLElement,
  clicked: Element | undefined,
  dragging: boolean
): FlowAnchor | undefined {
  const view = scroller.getBoundingClientRect();
  const padding = readScrollPadding(scroller);
  // During a drag the painted header, not its transparent bottom gap, covers the rows.
  const inset = dragging ? readVisibleTopInset(scroller) : padding.top;
  const line = view.top + inset;
  let row = clicked?.closest(`[${FLOW_ROW_ATTRIBUTE}]`);
  let block = row?.parentElement === rows ? clicked : undefined;
  if (!block) {
    const index = firstFlowRowPast(rows, line);
    row = rows.children[index] ?? rows.lastElementChild;
    if (!row) return undefined;
    const box = row.getBoundingClientRect();
    if (box.top < line - 1) {
      const next = rows.children[index + 1];
      // Keep the row the reader is dragging into view, even if only a sliver has emerged.
      // Anchoring its successor would scroll backward if a preview grows inside the row.
      if (
        !dragging &&
        next &&
        next.getBoundingClientRect().top < (line + view.bottom - padding.bottom) / 2
      ) {
        row = next;
      } else {
        block = findVisibleBlockInRow(row, scroller, inset)?.element;
      }
    }
  }
  const key = row?.getAttribute(FLOW_ROW_ATTRIBUTE);
  if (key == null || !row) return undefined;
  const path: Array<{ index: number; tag: string }> = [];
  for (let node = block; node && node !== row; node = node.parentElement) {
    if (!node.parentElement) return undefined;
    path.unshift({
      index: Array.from(node.parentElement.children).indexOf(node),
      tag: node.tagName,
    });
  }
  return {
    key,
    blockPath: path,
    offset: (block ?? row).getBoundingClientRect().top - view.top,
    rowOffset: row.getBoundingClientRect().top - view.top,
  };
}

export function flowAnchorResidual(scroller: HTMLElement, row: HTMLElement, anchor: FlowAnchor) {
  let block: Element = row;
  for (const { index, tag } of anchor.blockPath) {
    const child = block.children[index];
    if (child?.tagName !== tag) return elementOffset(row, scroller) - anchor.rowOffset;
    block = child;
  }
  if (block !== row && !block.getBoundingClientRect().height) {
    return elementOffset(row, scroller) - anchor.rowOffset;
  }
  return elementOffset(block, scroller) - anchor.offset;
}
