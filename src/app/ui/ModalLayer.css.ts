import { style } from '@vanilla-extract/css';

const viewportBounds = {
  height: 'var(--app-height, 100%)',
  marginBlockStart: 'var(--app-viewport-offset-top, 0px)',
};

export const ViewportBounds = style({ selectors: { '&&': viewportBounds } });

export const ViewportCenter = style({
  selectors: {
    '&&': viewportBounds,
    // Fullscreen dialogs already apply the safe-area inset on the surface.
    '&&:not([data-fill-frame])': {
      paddingBlockStart: 'var(--app-inset-top, 0px)',
    },
  },
});
