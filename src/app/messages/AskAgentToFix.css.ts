import { style } from '@vanilla-extract/css';
import { color } from 'folds';

export const FixAction = style({
  marginInline: 4,
  maxInlineSize: '100%',
});

export const FixAlert = style({
  flexBasis: '100%',
  padding: '0.375rem 0.75rem',
  color: color.Critical.Main,
});
