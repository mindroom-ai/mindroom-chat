import type { ScrollToElement, ScrollToItem } from './useVirtualPaginator';

/** Viewport operations, not a list implementation. Requests never write another pane. */
export type TimelineScrollPort = {
  scrollToElement: ScrollToElement;
  scrollToItem?: ScrollToItem;
  revealKey: (key: string, options?: Parameters<ScrollToElement>[1]) => boolean;
  followLatest: (smooth?: boolean) => void;
  isAtLatest: () => boolean;
  cancel: () => void;
  canWrite: () => boolean;
};
