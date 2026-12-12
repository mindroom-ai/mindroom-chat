import { createVar, style } from '@vanilla-extract/css';
import { color, toRem } from 'folds';
import { surfaceContainer } from '../ui/styles/Glass.css';

const paper = `light-dark(${color.Surface.ContainerHover}, color-mix(in srgb, ${color.Background.Container} 90%, ${color.Primary.Container}))`;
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

export const ListInset = style({
  selectors: { '&&': { paddingInline: toRem(11) } },
});

/** The existing flat glass samples the list, but tints to the same paper as the viewport. */
export const ListChrome = style({
  selectors: { '&&&': { vars: { [surfaceContainer]: paper } } },
});
