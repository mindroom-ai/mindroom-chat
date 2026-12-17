import { style } from '@vanilla-extract/css';
import { toRem } from 'folds';

export const content = style({
  display: 'grid',
  gridTemplateColumns: 'minmax(0, 1fr)',
  gap: toRem(8),
  minInlineSize: 0,
});
export const gallery = style({
  display: 'grid',
  gap: toRem(6),
  gridTemplateColumns: 'repeat(2, minmax(0, 1fr))',
  inlineSize: 'min(100%, 28rem)',
});
export const file = style({ minInlineSize: 0 });
export const tile = style([
  file,
  {
    display: 'flex',
    flexDirection: 'column',
    selectors: { [`${gallery}[data-photo-count="3"] > &:first-child`]: { gridRow: 'span 2' } },
  },
]);
