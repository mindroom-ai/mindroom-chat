/** Set on a scroll frame by `useStickyHeaderInset`: the height of its sticky title, if any. */
export const SCROLL_HEADER_HEIGHT_PROPERTY = '--page-scroll-header-height';

/** The sticky title's height where the frame's scrollbar and viewport read it. */
export const scrollHeaderHeight = `var(${SCROLL_HEADER_HEIGHT_PROPERTY}, 0px)`;

export const scrollHeaderInsetOwner = (frame: HTMLElement): HTMLElement =>
  (frame.hasAttribute('data-page-nav-scroll') ? frame.parentElement : undefined) ?? frame;

export function syncScrollHeaderInset(header: HTMLElement | null): void {
  const frame = header?.parentElement?.parentElement;
  if (header && frame) {
    scrollHeaderInsetOwner(frame).style.setProperty(
      SCROLL_HEADER_HEIGHT_PROPERTY,
      `${header.offsetHeight}px`
    );
  }
}
