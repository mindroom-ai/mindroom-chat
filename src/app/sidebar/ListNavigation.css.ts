import { createVar, style } from '@vanilla-extract/css';
import { color, toRem } from 'folds';
import { surfaceContainer } from '../ui/styles/Glass.css';
import { PairedTouchTarget } from '../ui/styles/TouchTarget.css';

const paper = `light-dark(${color.Surface.ContainerHover}, color-mix(in srgb, ${color.Background.Container} 90%, ${color.Primary.Container}))`;
// Keep secondary copy readable on palettes with softer foregrounds; apply only one tint.
export const quietNavInk = 'color-mix(in srgb, currentColor 89%, transparent)';
export const roomFill = createVar();
export const roomNotch = createVar();

export const ListNavigation = style({
  backgroundColor: paper,
  vars: { [roomFill]: color.Background.ContainerActive },
  selectors: {
    // Match only the adjacent live dock's own category. It knows whether the selected thread
    // actually made it into a shown group; no route or workflow logic is needed in room rows.
    '&:has(> [data-live-dock] > [data-live-selection])': {
      vars: { [roomFill]: 'transparent', [roomNotch]: color.Primary.Main },
    },
  },
  '@media': {
    '(forced-colors: active)': {
      vars: { [roomFill]: 'Highlight' },
      selectors: {
        '&:has(> [data-live-dock] > [data-live-selection])': {
          vars: { [roomNotch]: 'Highlight' },
        },
      },
    },
  },
});

/** Keep the masthead's menu targets, but leave the paper visible behind idle actions. */
export const ListHeaderAction = style([
  PairedTouchTarget,
  {
    selectors: {
      '&&[aria-expanded=false]:not([data-active=true]):not(:is(:hover, :focus-visible, :active))': {
        backgroundColor: 'transparent',
      },
    },
  },
]);

export const ListInset = style({
  selectors: { '&&': { paddingInline: toRem(11) } },
});

/** The existing flat glass samples the list, but tints to the same paper as the viewport. */
export const ListChrome = style({
  selectors: { '&&&': { vars: { [surfaceContainer]: paper } } },
});
