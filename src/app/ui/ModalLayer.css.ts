import { style } from '@vanilla-extract/css';

export const ViewportCenter = style({
  selectors: {
    '&&': {
      height: 'var(--app-height, 100%)',
      marginBlockStart: 'var(--app-viewport-offset-top, 0px)',
    },
    // Fullscreen dialogs already apply the safe-area inset on the surface.
    '&&:not([data-fill-frame])': {
      paddingBlockStart: 'var(--app-inset-top, 0px)',
    },
  },
});
