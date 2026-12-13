import { style } from '@vanilla-extract/css';
import { color, config } from 'folds';

export const List = style({
  display: 'grid',
  gap: config.space.S100,
  margin: 0,
  minInlineSize: 0,
  containerType: 'inline-size',
});
export const Row = style({
  display: 'grid',
  gridTemplateColumns: 'minmax(5.5rem, 7.5rem) minmax(0, 1fr)',
  alignItems: 'center',
  columnGap: config.space.S300,
  rowGap: config.space.S100,
  '@container': { '(inline-size < 320px)': { gridTemplateColumns: 'minmax(0, 1fr)' } },
});
export const Term = style({ color: color.SurfaceVariant.OnContainer, overflowWrap: 'anywhere' });
export const Value = style({ margin: 0, minInlineSize: 0, overflowWrap: 'anywhere' });
export const Actions = style({
  display: 'flex',
  justifyContent: 'end',
  flexWrap: 'wrap',
  gap: config.space.S200,
});
