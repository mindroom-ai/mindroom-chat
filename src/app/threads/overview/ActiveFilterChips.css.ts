import { style } from '@vanilla-extract/css';
import { color, config, toRem } from 'folds';
import { Clear } from './ThreadFilterDropdown.css';

const PART_BLOCK_SIZE = toRem(26);
const touchBlockSize = style({ '@media': { '(pointer: coarse)': { minBlockSize: '44px' } } });
export const Row = style({
  display: 'flex',
  flexWrap: 'wrap',
  minInlineSize: 0,
  gap: config.space.S100,
  alignItems: 'center',
});
export const Chip = style({
  display: 'inline-flex',
  flexShrink: 0,
  alignItems: 'center',
  borderRadius: config.radii.Pill,
  border: `${config.borderWidth.B300} solid ${color.Primary.ContainerLine}`,
  backgroundColor: color.Primary.Container,
  color: color.Primary.OnContainer,
});
export const Part = style({
  display: 'inline-flex',
  flexShrink: 0,
  alignItems: 'center',
  gap: config.space.S100,
  minBlockSize: PART_BLOCK_SIZE,
  paddingInline: config.space.S200,
  whiteSpace: 'nowrap',
});
export const Action = style([
  Clear,
  Part,
  touchBlockSize,
  {
    color: 'inherit',
    paddingBlock: 0,
    borderRadius: config.radii.Pill,
    '@media': { '(pointer: coarse)': { minInlineSize: '44px', justifyContent: 'center' } },
    selectors: { '&&:hover': { backgroundColor: color.Primary.ContainerHover } },
  },
]);
export const Label = style({ maxInlineSize: toRem(180) });
export const Trailing = style([Clear, Part, touchBlockSize]);
