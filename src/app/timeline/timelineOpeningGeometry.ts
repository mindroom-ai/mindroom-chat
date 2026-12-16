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
