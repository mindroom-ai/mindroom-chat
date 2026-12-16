/** Only present while a primary mouse selection gesture is held on the timeline. */
export const TIMELINE_SELECTION_DRAG_ATTRIBUTE = 'data-timeline-selection-drag';

/** Marks the scroller a thread's sticky header (ThreadTimelineHeader) sits in, while it is mounted. */
export const THREAD_HEADER_SCROLLER_ATTRIBUTE = 'data-thread-header-scroller';
/** Measured transparent space between the painted banner and the bottom of its sticky wrapper. */
export const THREAD_HEADER_BOTTOM_GAP_ATTRIBUTE = 'data-thread-header-bottom-gap';
export const THREAD_HEADER_BOTTOM_GAP_VAR = '--thread-header-bottom-gap';
/** Marks that sticky header. */
export const THREAD_HEADER_ATTRIBUTE = 'data-thread-header';
/** Marks the painted banner; `partial` means rows can show beside it. */
export const THREAD_HEADER_BANNER_ATTRIBUTE = 'data-thread-header-banner';
export const THREAD_HEADER_EDGE_ATTRIBUTE = 'data-thread-header-edge';
export const THREAD_STICKY_PROMPT_ATTRIBUTE = 'data-thread-sticky-prompt';
export const ROOM_AREA_ATTRIBUTE = 'data-room-area';
export const ROOM_OVERVIEW_HEIGHT = '--room-overview-height';
export const THREAD_HEADER_HEIGHT = '--room-thread-header-height';
export const THREAD_STICKY_PROMPT_HEIGHT = '--thread-sticky-prompt-height';

// During mouse selection, leave the gap readable and keep both edge scrollers on the old edge.
export const scrollerWithStickyPrompt = `[${THREAD_HEADER_SCROLLER_ATTRIBUTE}]:not([${TIMELINE_SELECTION_DRAG_ATTRIBUTE}]):has(> [${THREAD_HEADER_ATTRIBUTE}] > [${THREAD_STICKY_PROMPT_ATTRIBUTE}])`;

/** The sticky header's inset is shared with its conversation's floating uploads. */
export const threadHeaderInsetOwner = (scroller: Element): HTMLElement | null =>
  scroller.closest<HTMLElement>(`[${ROOM_AREA_ATTRIBUTE}]`) ?? scroller.parentElement;

/**
 * Set when native scroll padding omits the thread header: while focus is inside the header or
 * during a mouse selection around the collapsed banner. App inset readers still count the header.
 * These rules use `:has()`; without it the flag stays unset.
 */
export const HEADER_OUT_OF_PADDING = '--thread-header-out-of-padding';

export const readThreadHeaderBottomGap = (scroller: Element): number => {
  const gap = Number(scroller.getAttribute(THREAD_HEADER_BOTTOM_GAP_ATTRIBUTE));
  return Number.isFinite(gap) ? gap : 0;
};

/** The full top inset for rows, even when focus or mouse selection reduces the native padding. */
export const readTopInset = (scroller: Element): number => {
  const style = getComputedStyle(scroller);
  const padding = Number.parseFloat(style.scrollPaddingTop);
  const top = Number.isFinite(padding) ? padding : 0;
  // Some tests stand in a computed style with the padding alone.
  if (typeof style.getPropertyValue !== 'function') return top;
  if (!style.getPropertyValue(HEADER_OUT_OF_PADDING).trim()) {
    return scroller.hasAttribute?.(TIMELINE_SELECTION_DRAG_ATTRIBUTE)
      ? top + readThreadHeaderBottomGap(scroller)
      : top;
  }
  const banner = Number.parseFloat(
    threadHeaderInsetOwner(scroller)?.style.getPropertyValue(THREAD_HEADER_HEIGHT) ?? ''
  );
  return top + (Number.isFinite(banner) ? banner : 0);
};

/** The bottom of the painted header, excluding transparent thread spacing. */
export const readVisibleTopInset = (scroller: Element): number => {
  return Math.max(0, readTopInset(scroller) - readThreadHeaderBottomGap(scroller));
};

/** The footer plus its floating upload stack, set only while the stack takes up space. */
export const UPLOAD_FOOTER_HEIGHT = '--room-upload-footer-height';

/** Full chrome insets for app scrolling, even when native selection uses less padding. */
export const readScrollPadding = (scrollElement: HTMLElement): { top: number; bottom: number } => {
  if (typeof getComputedStyle !== 'function') return { top: 0, bottom: 0 };
  const style = getComputedStyle(scrollElement);
  const footer = scrollElement.hasAttribute?.(TIMELINE_SELECTION_DRAG_ATTRIBUTE)
    ? style.getPropertyValue?.(UPLOAD_FOOTER_HEIGHT).trim() ||
      style.getPropertyValue?.('--room-footer-height').trim()
    : '';
  const bottom = Number.parseFloat(footer || style.scrollPaddingBottom || '');
  return { top: readTopInset(scrollElement), bottom: Number.isFinite(bottom) ? bottom : 0 };
};

/** The vertical range in which timeline rows are readable, excluding the header and footer. */
export const readableScrollBounds = (scroller: HTMLElement): { top: number; bottom: number } => {
  const rect = scroller.getBoundingClientRect();
  const padding = readScrollPadding(scroller);
  return { top: rect.top + padding.top, bottom: rect.bottom - padding.bottom };
};
