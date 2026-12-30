import { style } from '@vanilla-extract/css';

// Inline padding moves with the first word instead of letting the image wrap on its own.
export const Adornment = style({
  position: 'relative',
  paddingInlineStart: '1.25em',
  userSelect: 'none',
});

export const Icon = style({
  position: 'absolute',
  insetInlineStart: 0,
  insetBlockStart: '50%',
  transform: 'translateY(-50%)',
  inlineSize: '1em',
  blockSize: '1em',
  objectFit: 'contain',
  backgroundColor: '#fff',
  borderRadius: '0.15em',
  padding: '1px',
  boxSizing: 'border-box',
});
