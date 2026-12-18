import { style } from '@vanilla-extract/css';
import { color, config, toRem } from 'folds';

export const Divider = style({
  display: 'grid',
  gridTemplateColumns: 'minmax(12px, 1fr) minmax(0, auto) minmax(12px, 1fr)',
  alignItems: 'center',
  columnGap: config.space.S200,
  paddingInline: config.space.S400,
  containerType: 'inline-size',
  selectors: {
    '&::before, &::after': {
      content: '""',
      borderBlockStart: `1px dashed ${color.SurfaceVariant.ContainerLine}`,
    },
  },
});

export const Control = style({
  appearance: 'none',
  display: 'inline-flex',
  alignItems: 'center',
  justifyContent: 'center',
  gap: config.space.S200,
  minInlineSize: 0,
  minBlockSize: '34px',
  padding: config.space.S100,
  border: 0,
  borderRadius: config.radii.R300,
  background: 'transparent',
  color: `color-mix(in srgb, ${color.Surface.OnContainer} 86%, transparent)`,
  fontSize: toRem(13),
  fontWeight: config.fontWeight.W400,
  lineHeight: toRem(16),
  textAlign: 'center',
  selectors: {
    'button&': { cursor: 'pointer' },
    'button&:hover, &[aria-expanded="true"]': { color: color.Surface.OnContainer },
    '&:focus-visible': { outline: `2px solid ${color.Primary.Main}`, outlineOffset: '-2px' },
  },
  '@media': { '(pointer: coarse)': { minBlockSize: '44px' } },
  '@container': { '(max-width: 520px)': { minBlockSize: '44px' } },
});

export const LabelGroup = style({ display: 'inline-flex', alignItems: 'center', minInlineSize: 0 });
export const Label = style({ minInlineSize: 0, overflowWrap: 'anywhere' });
export const TruncatedLabel = style([
  Label,
  { overflow: 'hidden', textOverflow: 'ellipsis', textAlign: 'start', whiteSpace: 'nowrap' },
]);
export const Working = style({ verticalAlign: 'middle', fontWeight: config.fontWeight.W600 });
export const LiveMeta = style({
  flexShrink: 0,
  whiteSpace: 'pre',
  color: color.SurfaceVariant.OnContainer,
  fontVariantNumeric: 'tabular-nums',
});
export const Chevron = style({ flexShrink: 0 });
