import { style } from '@vanilla-extract/css';
import { color, config, toRem } from 'folds';
import { mouseOrHybrid, touchOnly } from './styles/pointerMedia';

/** A scroll container that keeps native scrolling but hides the platform scrollbar. */
export const Viewport = style({
  overflowX: 'hidden',
  overflowY: 'auto',
  // Vertical only: containing the horizontal axis too kept a trackpad's two-finger swipe from
  // reaching Chrome, which then never went back (an open thread to its room).
  overscrollBehaviorY: 'contain',
  scrollbarWidth: 'none',
  selectors: {
    '&::-webkit-scrollbar': { display: 'none' },
  },
});

/**
 * Vertical track at the viewport's end edge, where the platform puts a scrollbar (the left in a
 * right-to-left language); the caller's class places it (top, bottom, z-index) beside it.
 */
export const Track = style({
  position: 'absolute',
  insetInlineEnd: toRem(2),
  width: toRem(12),
  display: 'flex',
  // The thumb is absolutely positioned; centering puts its static position mid-track.
  justifyContent: 'center',
  // Hidden until scrolling, hovering, dragging or keyboard focus reveals it.
  opacity: 0,
  cursor: 'default',
  userSelect: 'none',
  touchAction: 'none',
  outline: 'none',
  selectors: {
    // Hidden but still laid out: the component reads the track's height to find overflow.
    '&[data-overflow="false"]': { visibility: 'hidden' },
    '&[data-active="true"], &:focus-visible': { opacity: 1 },
    '&:focus-visible': {
      boxShadow: `0 0 0 ${config.borderWidth.B300} ${color.Primary.Main}`,
    },
  },
  '@media': {
    // A touch can leave :hover set after the thumb stops accepting hits.
    [mouseOrHybrid]: { transition: 'opacity 200ms ease', selectors: { '&:hover': { opacity: 1 } } },
    // Move the touch thumb out into the gutter rather than taking space from nearby controls.
    [touchOnly]: { insetInlineEnd: 0, width: toRem(8), pointerEvents: 'none' },
    // Keep overflowing scrollbars visible in forced-colors mode where native bars are hidden.
    '(forced-colors: active)': {
      opacity: 1,
      selectors: {
        '&:focus-visible': { outline: '2px solid Highlight' },
      },
    },
  },
});

export const Thumb = style({
  position: 'absolute',
  top: 0,
  width: toRem(4),
  borderRadius: config.radii.Pill,
  // The same theme variable as the patched folds scrollbars (a translucent color per theme).
  backgroundColor: `var(--mr-scrollbar-thumb-color, ${color.SurfaceVariant.ContainerLine})`,
  willChange: 'transform',
  '@media': {
    [mouseOrHybrid]: {
      transition: 'width 120ms ease',
      selectors: {
        [`${Track}[data-active="true"] &, ${Track}:hover &`]: { width: toRem(6) },
      },
    },
    [touchOnly]: {
      // The full hit area must be available as soon as the thumb accepts touches.
      width: toRem(6),
      selectors: {
        [`${Track}[data-overflow="true"]:is([data-active="true"], :focus-visible) &`]: {
          pointerEvents: 'auto',
        },
        // Use the whole gutter at the thumb's height, without reaching into the content.
        '&::before': {
          content: '',
          position: 'absolute',
          insetBlock: 0,
          insetInline: toRem(-1),
        },
      },
    },
    '(forced-colors: active)': {
      forcedColorAdjust: 'none',
      boxSizing: 'border-box',
      backgroundColor: 'ButtonText',
      border: '2px solid ButtonText',
    },
    [`${touchOnly} and (forced-colors: active)`]: {
      selectors: { [`${Track}[data-overflow="true"] &`]: { pointerEvents: 'auto' } },
    },
  },
});
