import { style } from '@vanilla-extract/css';
import { color, config, toRem } from 'folds';
import { TouchControl } from './Fields.css';

export const Trigger = style([
  TouchControl,
  {
    display: 'inline-flex',
    alignItems: 'center',
    gap: config.space.S200,
    minInlineSize: 0,
    border: '1px solid transparent',
    borderRadius: config.radii.R300,
    paddingInline: config.space.S200,
    background: 'transparent',
    color: 'inherit',
    font: 'inherit',
    textAlign: 'start',
    selectors: {
      '&:not(:disabled):hover': { backgroundColor: color.Surface.ContainerHover },
      '&:focus-visible': { outline: `2px solid ${color.Primary.Main}`, outlineOffset: -2 },
      '&:disabled': { opacity: 0.6 },
    },
    '@media': {
      '(forced-colors: active)': {
        selectors: { '&:focus-visible': { outlineColor: 'Highlight' } },
      },
    },
  },
]);
export const FieldTrigger = style({ inlineSize: '100%', justifyContent: 'space-between' });
export const Small = style({ minBlockSize: toRem(28) });
export const Medium = style({ minBlockSize: toRem(36) });
export const Label = style({ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' });
export const Menu = style({
  inlineSize: 'min(18rem, calc(100vi - 2rem))',
  padding: config.space.S100,
});
export const Rows = style({ display: 'grid', gap: config.space.S100 });
export const Option = style([
  TouchControl,
  {
    minInlineSize: 0,
    minBlockSize: toRem(32),
    textAlign: 'start',
    selectors: {
      // Folds sets a fixed height; wrapped labels and details need to grow the row.
      '&&': { blockSize: 'auto', paddingBlock: config.space.S100 },
    },
  },
]);
export const OptionText = style({
  display: 'grid',
  flex: 1,
  minInlineSize: 0,
  overflowWrap: 'anywhere',
});
export const Search = style({ padding: config.space.S100 });
export const TokenList = style({
  display: 'flex',
  alignItems: 'center',
  flexWrap: 'wrap',
  gap: config.space.S100,
});
export const Token = style({
  display: 'inline-flex',
  alignItems: 'center',
  gap: config.space.S100,
  borderRadius: config.radii.Pill,
  paddingInline: config.space.S200,
  background: color.Secondary.Container,
  color: color.Secondary.OnContainer,
  minBlockSize: toRem(28),
  maxInlineSize: '100%',
});
export const Initials = style({
  display: 'inline-grid',
  placeItems: 'center',
  inlineSize: toRem(24),
  blockSize: toRem(24),
  borderRadius: '50%',
  fontSize: toRem(10),
  background: color.Secondary.Container,
  color: color.Secondary.OnContainer,
});
