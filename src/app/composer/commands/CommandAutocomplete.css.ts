import { style } from '@vanilla-extract/css';
import { config, toRem } from 'folds';

export const Row = style({
  containerType: 'inline-size',
  minBlockSize: toRem(40),
  selectors: {
    // Let the standard 40px MenuItem grow while keeping the original row insets.
    '&&': {
      blockSize: 'auto',
      paddingBlock: config.space.S100,
      paddingInlineEnd: config.space.S300,
    },
  },
});

export const Content = style({
  display: 'flex',
  flex: 1,
  minInlineSize: 0,
  alignItems: 'center',
  gap: config.space.S200,
  textAlign: 'start',
  whiteSpace: 'normal',
  overflowWrap: 'anywhere',
  // Follow the space inside the row, including in narrow side-by-side conversations.
  '@container': {
    '(inline-size < 30rem)': {
      flexDirection: 'column',
      alignItems: 'stretch',
      gap: config.space.S100,
    },
  },
});

export const Syntax = style({ flexGrow: 1, fontFamily: 'var(--font-mono)' });
