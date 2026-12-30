import { createVar, fallbackVar, style } from '@vanilla-extract/css';
import { color, config, toRem } from 'folds';

export const touchOnly = '(pointer: coarse) and (not (any-pointer: fine))';
const mouseOrHybrid = 'not all and (pointer: coarse), (any-pointer: fine)';
export const thumbTouchInset = createVar();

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
  transition: 'opacity 200ms ease',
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
    [mouseOrHybrid]: { selectors: { '&:hover': { opacity: 1 } } },
    [touchOnly]: { pointerEvents: 'none' },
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
  transition: 'width 120ms ease',
  selectors: {
    [`${Track}[data-active="true"] &`]: { width: toRem(6) },
  },
  '@media': {
    [mouseOrHybrid]: { selectors: { [`${Track}:hover &`]: { width: toRem(6) } } },
    [touchOnly]: {
      selectors: {
        [`${Track}[data-overflow="true"][data-active="true"] &`]: { pointerEvents: 'auto' },
        // Only the thumb's height intercepts touch, even in the transparent area inward of it.
        '&::before': {
          content: '',
          position: 'absolute',
          insetBlock: 0,
          insetInlineStart: fallbackVar(thumbTouchInset, toRem(-16)),
          insetInlineEnd: 0,
        },
      },
    },
    '(forced-colors: active)': {
      forcedColorAdjust: 'none',
      boxSizing: 'border-box',
      backgroundColor: 'ButtonText',
      border: '2px solid ButtonText',
    },
  },
});
