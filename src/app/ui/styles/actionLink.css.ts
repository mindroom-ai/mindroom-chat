import { style } from '@vanilla-extract/css';

/** Geometry for a native or router anchor painted by the Quiet Glass Button recipe. */
export const flowActionLink = style({
  maxInlineSize: '100%',
  overflowWrap: 'anywhere',
  textAlign: 'center',
  textDecoration: 'none',
  selectors: { '&&': { whiteSpace: 'normal' } },
  '@media': {
    '(pointer: coarse)': {
      selectors: {
        '&&': { minBlockSize: '44px', minInlineSize: '44px' },
        // The anchor owns the hit area in flow, not the bare recipe's reach layer.
        '&&&&::after': { content: 'none' },
      },
    },
  },
});
