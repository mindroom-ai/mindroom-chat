import { globalStyle, style } from '@vanilla-extract/css';
import { color, config } from 'folds';
import { headerInset } from '../ui/styles/RoomOverlay.css';
import {
  HEADER_OUT_OF_PADDING,
  THREAD_HEADER_ATTRIBUTE,
  THREAD_HEADER_BOTTOM_GAP_VAR,
  THREAD_HEADER_SCROLLER_ATTRIBUTE,
  THREAD_HEADER_SELECTION_DRAG_ATTRIBUTE,
} from '../ui/styles/threadHeaderInset';

const headerHeight = 'var(--room-thread-header-height, 0px)';

/**
 * The sticky header that holds a thread's banner.
 *
 * Folds' `<Scroll size="300">` reserves an 8 px (`0.5rem` / `S200`) inline-end gutter when native
 * scrollbars are hidden (`data-y-scrollbar-width="0"`), keeping message rows and hover toolbars
 * clear of `InsetScrollbar`. Because `ThreadTimelineHeader` sits above `InsetScrollbar` (whose
 * track starts below the header), reaching across that gutter makes the banner's inline-start and
 * inline-end gaps symmetric (12 px / `S300` on both sides) and keeps `GapAbove` edge-to-edge in
 * side-panel mode without introducing horizontal overflow (`scrollWidth === clientWidth`).
 */
export const Header = style({
  selectors: {
    '[data-y-scrollbar-width="0"] &': {
      marginInlineEnd: `calc(-1 * ${config.space.S200})`,
    },
  },
});

/**
 * Beside the room's messages no room header sits above the banner, so it keeps the gap it has at
 * its start. The column's own surface (the page's, `ContainerColor` Surface) fills the gap, where
 * the messages scrolling past would otherwise show cut in half. Measured with the banner, it counts
 * in the scroll padding too.
 */
export const GapAbove = style({
  paddingTop: config.space.S300,
  background: `linear-gradient(${color.Surface.Container}, ${color.Surface.Container}) top / 100% ${config.space.S300} no-repeat`,
});

// Without :has(), offset the focus reveal box past the padding while the control stays put.
globalStyle(`${Header} *`, {
  scrollMarginTop: `calc(-1 * ${headerHeight})`,
  scrollMarginBottom: headerHeight,
});

// Chromium treats scroll padding as an autoscroll zone during mouse selection. Leave text in the
// transparent gap below the painted banner outside that zone, without changing the normal inset.
globalStyle(`[${THREAD_HEADER_SCROLLER_ATTRIBUTE}][${THREAD_HEADER_SELECTION_DRAG_ATTRIBUTE}]`, {
  scrollPaddingTop: `calc(${headerInset} + ${headerHeight} - var(${THREAD_HEADER_BOTTOM_GAP_VAR}, 0px)) !important`,
});

/**
 * The scroll padding keeps revealed rows below the sticky header, but it can make a focused
 * control or caret inside the header look obscured. WebKit 27.2 checks the control's box before
 * applying scroll margins, and caret reveals ignore those margins. While focus is within the
 * header, override the inline padding to omit it and keep focus reveals from scrolling.
 * The flag tells inset readers to still count the header when measuring the space for rows.
 */
globalStyle(
  `[${THREAD_HEADER_SCROLLER_ATTRIBUTE}]:has([${THREAD_HEADER_ATTRIBUTE}]:focus-within)`,
  {
    scrollPaddingTop: `${headerInset} !important`,
    vars: { [HEADER_OUT_OF_PADDING]: '1' },
  }
);
