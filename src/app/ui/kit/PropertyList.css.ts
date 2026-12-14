import { globalStyle, style } from '@vanilla-extract/css';
import { color, config, toRem } from 'folds';
import { touchBlockReach } from './Button.css';

export const List = style({
  display: 'grid',
  gap: toRem(6),
  margin: 0,
  minInlineSize: 0,
  containerType: 'inline-size',
});
export const Row = style({
  display: 'grid',
  gridTemplateColumns: 'minmax(5rem, 6.25rem) minmax(0, 1fr)',
  minBlockSize: toRem(32),
  alignItems: 'center',
  columnGap: config.space.S300,
  rowGap: config.space.S100,
  '@container': { '(inline-size < 320px)': { gridTemplateColumns: 'minmax(0, 1fr)' } },
});
export const Term = style({
  fontSize: toRem(12.5),
  fontWeight: config.fontWeight.W500,
  color: `color-mix(in srgb, ${color.Surface.OnContainer} 62%, transparent)`,
  overflowWrap: 'anywhere',
});
export const Value = style({ margin: 0, minInlineSize: 0, overflowWrap: 'anywhere' });
export const SectionLabel = style({
  margin: 0,
  fontSize: toRem(11),
  letterSpacing: '0.06em',
  fontWeight: config.fontWeight.W600,
  textTransform: 'uppercase',
  color: `color-mix(in srgb, ${color.Surface.OnContainer} 56%, transparent)`,
});
// Bound reach to half the row gap only when there is another action to wrap or stack with.
const actionSpacing = {
  gap: toRem(8),
  selectors: { '&:has(> :nth-child(2))': { vars: { [touchBlockReach]: toRem(4) } } },
};
export const Actions = style({
  display: 'flex',
  justifyContent: 'end',
  flexWrap: 'wrap',
  ...actionSpacing,
});
export const ActionsStacked = style({
  display: 'flex',
  flexDirection: 'column',
  alignItems: 'stretch',
  ...actionSpacing,
});
globalStyle(`${ActionsStacked} > button`, {
  '@media': { '(pointer: fine)': { minBlockSize: toRem(36) } },
});
