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
  /** Explicit line reveal after Find has measured its current range. */
  revealBy?: (delta: number) => boolean;
  /** A delayed reveal must not land after a newer request or a reader gesture. */
  readGeneration?: () => number;
};
