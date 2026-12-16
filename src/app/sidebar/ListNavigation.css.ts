import { createContainer, createVar, globalStyle, style } from '@vanilla-extract/css';
import { color, config, toRem } from 'folds';
import { SCROLLED_BENEATH_ATTRIBUTE } from '../ui/glass/useScrolledBeneath';
import { LoneTouchTarget } from '../ui/styles/TouchTarget.css';

// Keep secondary copy readable on palettes with softer foregrounds; apply only one tint.
export const quietNavInk = 'color-mix(in srgb, currentColor 89%, transparent)';
export const roomFill = createVar();
export const roomNotch = createVar();
export const menuFill = createVar();
export const listInset = toRem(11);
export const roomListContainer = createContainer();
const notched = '&:has(> [data-live-dock] > [data-live-selection])';

export const ListNavigation = style({
  vars: { [roomFill]: color.Background.ContainerActive },
  selectors: {
    // Match only the adjacent live dock's own category. It knows whether the selected thread
    // actually made it into a shown group; no route or workflow logic is needed in room rows.
    [notched]: {
      vars: {
        [roomFill]: 'transparent',
        [roomNotch]: color.Primary.Main,
        [menuFill]: color.Background.ContainerHover,
      },
    },
  },
  '@media': {
    '(forced-colors: active)': {
      vars: { [roomFill]: 'Highlight' },
      selectors: {
        [notched]: { vars: { [roomNotch]: 'Highlight', [menuFill]: roomFill } },
      },
    },
  },
});

export const ListChrome = style({});
// At rest, even blurring a flat color can shift its rendered pixels. Keep both rows
// the same solid color as the sidebar until there is scrolling content behind them.
globalStyle(`${ListNavigation} ${ListChrome}:not([${SCROLLED_BENEATH_ATTRIBUTE}]) > *`, {
  backgroundColor: color.Background.Container,
  backdropFilter: 'none',
  WebkitBackdropFilter: 'none',
});

/** Let the header's background show through idle actions. */
export const ListHeaderActionIdle = style({
  selectors: {
    '&&[aria-expanded=false]:not(:is(:hover, :focus-visible, :active))': {
      backgroundColor: 'transparent',
    },
  },
});

export const ListHeaderAction = style([LoneTouchTarget, ListHeaderActionIdle]);

export const ListInset = style({
  containerName: roomListContainer,
  containerType: 'inline-size',
  selectors: { '&&': { paddingInlineStart: listInset } },
});

/** Quiet unread dot for folded sidebar sections (>= 3:1 contrast across all 23 palettes). */
export const QuietUnreadDot = style({
  display: 'block',
  width: toRem(5),
  height: toRem(5),
  borderRadius: config.radii.Pill,
  backgroundColor: 'color-mix(in srgb, currentColor 72%, transparent)',
  '@media': {
    '(forced-colors: active)': {
      border: '2px solid CanvasText',
    },
  },
});

/** Accent dot for folded sidebar sections with highlights (no outer ring). */
export const QuietHighlightDot = style({
  display: 'block',
  width: toRem(6),
  height: toRem(6),
  borderRadius: config.radii.Pill,
  backgroundColor: color.Primary.Main,
  '@media': {
    '(forced-colors: active)': {
      border: '2px solid Highlight',
    },
  },
});
