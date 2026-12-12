import { globalStyle, style } from '@vanilla-extract/css';
import { color, config } from 'folds';

export const Indicator = style({
  color: color.Primary.Main,
  position: 'relative',
  flexShrink: 0,
  inlineSize: 0,
  blockSize: 0,
  pointerEvents: 'none',
});

globalStyle(`${Indicator} > *`, {
  position: 'absolute',
  display: 'flex',
  insetBlockStart: 0,
  insetInlineStart: config.space.S100,
  translate: '0 -50%',
});

/** Follow-up rows without a sender header have no in-flow metadata slot. */
export const Floating = style({
  position: 'absolute',
  insetBlockStart: '0.65em',
  insetInlineEnd: config.space.S100,
});

globalStyle(`${Floating} > *`, { insetInlineStart: 'auto', insetInlineEnd: 0 });
