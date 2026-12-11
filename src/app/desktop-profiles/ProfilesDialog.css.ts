import { style } from '@vanilla-extract/css';
import { color, config, toRem } from 'folds';

export const Content = style({
  display: 'grid',
  gap: config.space.S200,
  paddingBlock: config.space.S200,
  paddingInline: config.space.S400,
});
export const Row = style({
  display: 'flex',
  alignItems: 'center',
  gap: config.space.S200,
  padding: config.space.S100,
});
export const Name = style({ flex: 1, minInlineSize: 0 });
export const Icon = style({ display: 'block', inlineSize: toRem(36), blockSize: toRem(36) });
export const Panel = style({
  display: 'grid',
  gap: config.space.S200,
  paddingBlock: config.space.S300,
  borderBlockStart: `1px solid ${color.Surface.ContainerLine}`,
});
export const Actions = style({
  display: 'flex',
  flexWrap: 'wrap',
  alignItems: 'center',
  gap: config.space.S200,
});
export const Swatch = style({
  position: 'relative',
  cursor: 'pointer',
  borderRadius: config.radii.R400,
  selectors: {
    '&:has(input:checked)': { boxShadow: `0 0 0 2px ${color.Primary.Main}` },
    '&:has(input:focus-visible)': { outline: `2px solid ${color.Primary.Main}`, outlineOffset: 3 },
  },
});
export const Radio = style({
  position: 'absolute',
  inset: 0,
  inlineSize: '100%',
  blockSize: '100%',
  opacity: 0,
  margin: 0,
  cursor: 'pointer',
});
