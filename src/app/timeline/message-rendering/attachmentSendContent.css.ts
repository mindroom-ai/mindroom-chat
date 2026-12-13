import { style } from '@vanilla-extract/css';

export const content = style({ display: 'grid', gap: 8, minInlineSize: 0 });
export const gallery = style({
  display: 'grid',
  gap: 6,
  gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 9rem), 1fr))',
  inlineSize: 'min(100%, 28rem)',
  alignItems: 'start',
});
export const file = style({ minInlineSize: 0 });
