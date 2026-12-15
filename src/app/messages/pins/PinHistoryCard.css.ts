import { style } from '@vanilla-extract/css';
import { color, config } from 'folds';

export const Card = style({
  display: 'grid',
  gridTemplateColumns: 'auto minmax(0, 1fr) auto',
  alignItems: 'center',
  columnGap: config.space.S200,
  maxInlineSize: 'calc(100% - 2rem)',
  inlineSize: 'max-content',
  marginBlock: config.space.S100,
  marginInline: '1rem',
  paddingBlock: config.space.S100,
  paddingInline: config.space.S200,
  border: `1px solid ${color.Surface.ContainerLine}`,
  borderRadius: config.radii.R300,
  background: color.Surface.Container,
  color: color.Surface.OnContainer,
  textAlign: 'start',
  selectors: {
    '&:not([aria-disabled="true"]):hover': { background: color.Surface.ContainerHover },
    '&:focus-visible': { outline: `2px solid ${color.Primary.Main}`, outlineOffset: 2 },
  },
});
export const Line = style({ minInlineSize: 0, fontWeight: 600 });
export const Preview = style({ gridColumn: '2 / -1', minInlineSize: 0 });
