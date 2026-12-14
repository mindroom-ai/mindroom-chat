import { createVar, style } from '@vanilla-extract/css';
import { color, toRem } from 'folds';
import { LoneTouchTarget } from '../ui/styles/TouchTarget.css';

// Keep secondary copy readable on palettes with softer foregrounds; apply only one tint.
export const quietNavInk = 'color-mix(in srgb, currentColor 89%, transparent)';
export const roomFill = createVar();
export const roomNotch = createVar();
export const menuFill = createVar();
export const listInset = toRem(11);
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

/** Let the header's background show through idle actions. */
export const ListHeaderActionIdle = style({
  selectors: {
    '&&[aria-expanded=false]:not(:is(:hover, :focus-visible, :active))': {
      backgroundColor: 'transparent',
    },
  },
});

export const ListHeaderAction = style([LoneTouchTarget, ListHeaderActionIdle]);

export const ListInset = style({ selectors: { '&&': { paddingInlineStart: listInset } } });
