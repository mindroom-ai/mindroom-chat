import { style } from '@vanilla-extract/css';
import { MIN_TARGET } from './touchTarget';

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
        '&&': { minBlockSize: MIN_TARGET, minInlineSize: MIN_TARGET },
        // The anchor owns the hit area in flow, not the bare recipe's reach layer.
        '&&&&::after': { content: 'none' },
      },
    },
  },
});
