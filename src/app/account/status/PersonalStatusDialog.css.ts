import { globalStyle, style } from '@vanilla-extract/css';
import { color, config, toRem } from 'folds';

// Close within a group, clearly apart between the two.
export const Groups = style({ selectors: { '&&': { gap: config.space.S500 } } });
export const Group = style({ display: 'grid', gap: config.space.S200 });
export const Failed = style({ color: color.Critical.Main });
export const Actions = style({
  display: 'flex',
  flexWrap: 'wrap',
  justifyContent: 'space-between',
  gap: config.space.S200,
  // Clear's word, not its hidden face, lines up with the fields.
  marginInlineStart: toRem(-13),
});
globalStyle(`${Actions} > :only-child`, { marginInlineStart: 'auto' });
