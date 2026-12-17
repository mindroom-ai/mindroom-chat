import type { Virtualizer } from '@tanstack/react-virtual';
import { LONG_TEXT_PREVIEW_ATTRIBUTE } from '../messages/content/renderableLongText';
import { readableScrollBounds } from '../ui/styles/threadHeaderInset';
import { readVirtualizerMeasurements } from './virtualizerPort';

export const unreadDividerFitsAtEnd = (root: HTMLElement, divider: HTMLElement, gap: number) =>
  divider.getBoundingClientRect().top - gap >= readableScrollBounds(root).top - 1;

/** Align to the measured divider, or clamp to the end without losing the start of the unread row. */
export const threadUnreadOpeningTop = (root: HTMLElement, divider: HTMLElement): number => {
  const end = Math.max(0, root.scrollHeight - root.clientHeight);
  const { top } = readableScrollBounds(root);
  if (unreadDividerFitsAtEnd(root, divider, end - root.scrollTop)) return end;
  return Math.max(0, root.scrollTop + divider.getBoundingClientRect().top - top);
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

/** Receipt checks use the committed body, not an entry that just arrived in the sidecar cache. */
export const hasThreadOpeningPreviewInView = (
  scroller: HTMLElement,
  indices: ReadonlyMap<string, number>,
  firstUnreadIndex: number | undefined,
  alreadyRead?: (index: number) => boolean
): boolean => {
  const previews = scroller.querySelectorAll(`[${LONG_TEXT_PREVIEW_ATTRIBUTE}]`);
  if (!previews.length) return false;
  const { top, bottom } = readableScrollBounds(scroller);
  for (const preview of previews) {
    const row = preview.closest('[data-message-id]');
    const index = indices.get(row?.getAttribute('data-message-id') ?? '');
    if (firstUnreadIndex !== undefined && index !== undefined && index < firstUnreadIndex) continue;
    const box = row?.getBoundingClientRect();
    if (!box || box.bottom <= top || box.top >= bottom) continue;
    if (firstUnreadIndex === undefined && index !== undefined && alreadyRead?.(index)) continue;
    return true;
  }
  return false;
};
