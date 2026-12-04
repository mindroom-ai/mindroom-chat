import {
  FIND_BLOCK_SELECTOR,
  timelineFindPattern,
  type TimelineFindOccurrence,
} from './timelineFindIndex';

const ALL = 'mindroom-find';
const ACTIVE = 'mindroom-find-active';
const ACTIVE_ROW = 'data-find-active-row';
const ROW = '[data-message-id]';
const SEARCHABLE = '[data-find-searchable]';
const CLOSED_DETAILS = 'details:not([open])';
const IGNORE = `[data-find-ignore], button:not([data-find-searchable="sender"]), [role="toolbar"], [aria-hidden="true"], ${CLOSED_DETAILS} > :not(summary)`;

const panes = new Map<string, { all: Range[]; active: Range | null }>();
const highlightRegistry = (): HighlightRegistry | undefined =>
  typeof CSS !== 'undefined' && 'highlights' in CSS && typeof Highlight !== 'undefined'
    ? CSS.highlights
    : undefined;

const rebuildHighlights = (): void => {
  const registry = highlightRegistry();
  if (!registry) return;
  const all: Range[] = [];
  const active: Range[] = [];
  for (const pane of panes.values()) {
    for (const range of pane.all) all.push(range);
    if (pane.active) active.push(pane.active);
  }
  if (all.length) registry.set(ALL, new Highlight(...all));
  else registry.delete(ALL);
  if (active.length) {
    const highlight = new Highlight(...active);
    highlight.priority = 1;
    registry.set(ACTIVE, highlight);
  } else registry.delete(ACTIVE);
};

export function setPaneFindHighlights(paneId: string, all: Range[], active: Range | null): void {
  if (all.length || active) panes.set(paneId, { all, active });
  else panes.delete(paneId);
  rebuildHighlights();
}

export function clearPaneFindHighlights(paneId: string): void {
  if (panes.delete(paneId)) rebuildHighlights();
}

type Segment = { node: Text; start: number; end: number };
const subtreeRanges = (root: HTMLElement, pattern: RegExp): Range[] => {
  const doc = root.ownerDocument;
  const walker = doc.createTreeWalker(root, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT, {
    acceptNode: (node) => {
      if (node instanceof Element) {
        if (node.matches(`${IGNORE}, ${SEARCHABLE}, ${ROW}`)) return NodeFilter.FILTER_REJECT;
        return node.tagName === 'BR' || node.tagName === 'HR'
          ? NodeFilter.FILTER_ACCEPT
          : NodeFilter.FILTER_SKIP;
      }
      return node.parentElement?.matches(CLOSED_DETAILS)
        ? NodeFilter.FILTER_REJECT
        : NodeFilter.FILTER_ACCEPT;
    },
  });
  const segments: Segment[] = [];
  let text = '';
  let block: Element | null = null;
  let afterBreak = false;
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (!(node instanceof Text)) {
      afterBreak = true;
      continue;
    }
    if (!node.length) continue;
    const nextBlock = node.parentElement?.closest(FIND_BLOCK_SELECTOR) ?? null;
    if (
      text &&
      (afterBreak || block !== nextBlock) &&
      !/\s$/.test(text) &&
      !/^\s/.test(node.data)
    ) {
      text += ' ';
    }
    const start = text.length;
    text += node.data;
    segments.push({ node, start, end: text.length });
    block = nextBlock;
    afterBreak = false;
  }

  const ranges: Range[] = [];
  let segmentIndex = 0;
  for (const match of text.matchAll(pattern)) {
    const start = match.index;
    const end = start + match[0].length;
    // Synthetic spaces between blocks do not have their own DOM text node.
    while ((segments[segmentIndex]?.end ?? Infinity) <= start) segmentIndex += 1;
    const first = segments[segmentIndex];
    if (!first || first.start >= end) continue;
    while ((segments[segmentIndex + 1]?.start ?? Infinity) < end) segmentIndex += 1;
    const last = segments[segmentIndex] ?? first;
    const range = doc.createRange();
    range.setStart(first.node, Math.max(0, start - first.start));
    range.setEnd(last.node, Math.min(last.end, end) - last.start);
    ranges.push(range);
  }
  return ranges;
};

/** Collects the ranges of this pane's mounted rows without rewriting or wrapping message text. */
export function collectPaneFindRanges(
  root: HTMLElement,
  query: string,
  activeOccurrence: TimelineFindOccurrence | undefined
): { all: Range[]; activeRange: Range | null } {
  root.querySelectorAll(`[${ACTIVE_ROW}]`).forEach((row) => row.removeAttribute(ACTIVE_ROW));
  const pattern = timelineFindPattern(query);
  const all: Range[] = [];
  let activeRange: Range | null = null;
  if (!pattern) return { all, activeRange };

  const fallback = !highlightRegistry();
  for (const row of root.querySelectorAll<HTMLElement>(ROW)) {
    const active =
      activeOccurrence?.eventId === row.dataset.messageId ? activeOccurrence : undefined;
    if (fallback && active) row.setAttribute(ACTIVE_ROW, 'true');
    const counts = new Map<string, number>();
    let eventIndex = 0;
    let closest = Infinity;
    let sameField = false;
    for (const subtree of row.querySelectorAll<HTMLElement>(SEARCHABLE)) {
      if (subtree.closest(IGNORE) || subtree.closest(ROW) !== row) continue;
      const field = subtree.dataset.findSearchable;
      if (field !== 'sender' && field !== 'body' && field !== 'caption' && field !== 'transcript')
        continue;
      let index = counts.get(field) ?? 0;
      for (const range of subtreeRanges(subtree, pattern)) {
        all.push(range);
        if (active) {
          const inField = field === active.field;
          const distance = Math.abs(
            inField ? active.occurrenceInField - index : active.occurrenceInEvent - eventIndex
          );
          if ((inField && !sameField) || (inField === sameField && distance < closest)) {
            activeRange = range;
            closest = distance;
            sameField = inField;
          }
        }
        index += 1;
        eventIndex += 1;
      }
      counts.set(field, index);
    }
  }
  return { all, activeRange };
}

/** Centers a match that is above (including under Find's pill) or below the comfortable band. */
export function scrollActiveRangeIntoView(
  range: Range | null,
  scrollContainer: HTMLElement | null,
  obscuredTop = 72
): boolean {
  if (!range || !scrollContainer) return false;
  const rect = range.getClientRects?.()[0] ?? range.getBoundingClientRect?.();
  if (!rect || (!rect.width && !rect.height)) return false;
  const viewport = scrollContainer.getBoundingClientRect();
  const top = viewport.top + Math.min(obscuredTop, viewport.height * 0.75);
  const bottom = viewport.bottom - Math.min(16, viewport.height / 6);
  if (rect.top >= top && rect.bottom <= bottom) return false;
  const before = scrollContainer.scrollTop;
  scrollContainer.scrollTop = Math.max(0, before + (rect.top + rect.bottom - top - bottom) / 2);
  return scrollContainer.scrollTop !== before;
}
