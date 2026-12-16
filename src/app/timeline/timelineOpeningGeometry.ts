import { LONG_TEXT_PREVIEW_ATTRIBUTE } from '../messages/content/renderableLongText';
import { readableScrollBounds } from '../ui/styles/threadHeaderInset';

export const unreadDividerFitsAtEnd = (root: HTMLElement, divider: HTMLElement, gap: number) =>
  divider.getBoundingClientRect().top - gap >= readableScrollBounds(root).top - 1;

/** Align to the measured divider, or clamp to the end without losing the start of the unread row. */
export const threadUnreadOpeningTop = (root: HTMLElement, divider: HTMLElement): number => {
  const end = Math.max(0, root.scrollHeight - root.clientHeight);
  const { top } = readableScrollBounds(root);
  if (unreadDividerFitsAtEnd(root, divider, end - root.scrollTop)) return end;
  return Math.max(0, root.scrollTop + divider.getBoundingClientRect().top - top);
};

/** Receipt checks use the committed body, not an entry that just arrived in the sidecar cache. */
export const hasThreadOpeningPreviewInView = (
  scroller: HTMLElement,
  indices: ReadonlyMap<string, number>,
  firstUnreadIndex: number | undefined
): boolean => {
  const { top, bottom } = readableScrollBounds(scroller);
  for (const preview of scroller.querySelectorAll(`[${LONG_TEXT_PREVIEW_ATTRIBUTE}]`)) {
    const row = preview.closest('[data-message-id]');
    const index = indices.get(row?.getAttribute('data-message-id') ?? '');
    if (firstUnreadIndex !== undefined && index !== undefined && index < firstUnreadIndex)
      continue;
    const box = row?.getBoundingClientRect();
    if (box && box.bottom > top && box.top < bottom) return true;
  }
  return false;
};
