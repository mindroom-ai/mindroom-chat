import type { Virtualizer } from '@tanstack/react-virtual';
import { readableScrollBounds } from '../ui/styles/threadHeaderInset';
import { readVirtualizerMeasurements } from './virtualizerPort';

/** Align to the measured divider, or clamp to the end without losing the start of the unread row. */
export const threadUnreadOpeningTop = (root: HTMLElement, divider: HTMLElement): number => {
  const end = Math.max(0, root.scrollHeight - root.clientHeight);
  const { top } = readableScrollBounds(root);
  return Math.min(end, Math.max(0, root.scrollTop + divider.getBoundingClientRect().top - top));
};

/** A range can contain the forced divider tile without containing its viewport. */
export const hasMeasuredThreadOpeningWindow = (
  scroller: HTMLElement,
  divider: HTMLElement,
  virtualizer: Pick<
    Virtualizer<HTMLDivElement, Element>,
    'elementsCache' | 'getVirtualItemForOffset' | 'measurementsCache'
  >
): boolean => {
  const inner = divider.closest('[data-index]')?.parentElement;
  if (!inner || scroller.clientHeight === 0) return false;
  const origin = inner.getBoundingClientRect().top;
  const { top, bottom } = readableScrollBounds(scroller);
  const marker = divider.getBoundingClientRect();
  if (marker.bottom <= top || marker.top >= bottom) return false;
  const start = Math.max(0, top - origin);
  const first = virtualizer.getVirtualItemForOffset(start);
  const rows = readVirtualizerMeasurements(virtualizer);
  for (let index = first?.index ?? 0; index < rows.length; index += 1) {
    const row = rows[index]!;
    if (row.start >= bottom - origin) break;
    if (row.end <= start || row.size === 0) continue;
    const tile = virtualizer.elementsCache.get(row.key) as HTMLElement | undefined;
    if (
      tile?.parentElement !== inner ||
      Math.abs(tile.offsetTop - row.start) > 1 ||
      tile.offsetHeight !== row.size
    )
      return false;
  }
  return true;
};
