import { style } from '@vanilla-extract/css';

export const ViewportCenter = style({
  selectors: {
    '&&': {
      height: 'var(--app-height, 100%)',
      marginBlockStart: 'var(--app-viewport-offset-top, 0px)',
      paddingBlockStart: 'var(--app-inset-top, 0px)',
    },
  },
});
