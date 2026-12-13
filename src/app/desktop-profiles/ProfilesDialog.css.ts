import { style } from '@vanilla-extract/css';
import { color, config, toRem } from 'folds';

const rim = `${config.borderWidth.B300} solid ${color.Surface.ContainerLine}`;

export const Dialog = style({
  selectors: {
    '&&': {
      maxInlineSize: `min(${toRem(390)}, calc(100% - 2 * ${config.space.S400}))`,
      maxBlockSize: `min(${config.size.ModalHeight500}, calc(100% - 2 * ${config.space.S400}))`,
    },
  },
});
export const Title = style({
  overflowWrap: 'anywhere',
  selectors: { '&&': { fontSize: toRem(17), lineHeight: 1.3 } },
});
export const Content = style({
  display: 'grid',
  gridTemplateColumns: 'minmax(0, 1fr)',
  gap: config.space.S300,
  paddingBlock: config.space.S200,
  paddingInline: config.space.S400,
  overflowWrap: 'anywhere',
});
export const Description = style({
  selectors: { '&&': { fontSize: toRem(13), lineHeight: 1.5 } },
});
export const ProfileList = style({
  listStyle: 'none',
  margin: 0,
  padding: 0,
  borderRadius: config.radii.R400,
  border: rim,
  backgroundColor: `color-mix(in srgb, ${color.Background.Container} 72%, transparent)`,
});
export const Row = style({
  display: 'flex',
  flexWrap: 'wrap',
  alignItems: 'center',
  gap: config.space.S200,
  minBlockSize: toRem(52),
  padding: `${toRem(7)} ${config.space.S200}`,
  selectors: { '& + &': { borderBlockStart: rim } },
});
export const Name = style({
  display: 'flex',
  flex: `1 1 ${toRem(90)}`,
  minInlineSize: 0,
  alignItems: 'center',
  flexWrap: 'wrap',
  columnGap: config.space.S100,
});
export const Current = style({
  display: 'inline-flex',
  alignItems: 'center',
  gap: toRem(3),
  maxInlineSize: '100%',
  paddingInline: config.space.S100,
  border: rim,
  borderRadius: config.radii.R300,
});
export const Icon = style({
  display: 'block',
  flexShrink: 0,
  inlineSize: toRem(36),
  blockSize: toRem(36),
});
export const RowActions = style({
  display: 'flex',
  flexWrap: 'wrap',
  justifyContent: 'flex-end',
  maxInlineSize: '100%',
  marginInlineStart: 'auto',
});
// Override folds' fixed button height so translated labels can wrap without clipping.
export const Control = style({
  selectors: {
    '&&': {
      height: 'auto',
      minBlockSize: toRem(32),
      fontSize: config.fontSize.B400,
      fontWeight: config.fontWeight.W500,
      lineHeight: 1.25,
      whiteSpace: 'normal',
      overflowWrap: 'anywhere',
      paddingBlock: config.space.S100,
    },
  },
});
export const RowAction = style([
  Control,
  {
    selectors: {
      '&&': { fontSize: toRem(13), paddingInline: config.space.S200 },
      '&&:not(:hover, :focus-visible, :active)': { backgroundColor: 'transparent' },
    },
  },
]);
export const Footer = style({
  display: 'flex',
  justifyContent: 'flex-end',
  selectors: {
    '&&': {
      paddingBlockStart: config.space.S100,
      borderBlockStart: 0,
      backgroundColor: 'transparent',
    },
  },
});
export const Panel = style({
  display: 'grid',
  gap: config.space.S200,
  paddingBlock: config.space.S300,
  borderBlockStart: rim,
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
    '&:has(input:checked)': { boxShadow: `0 0 0 ${config.borderWidth.B400} ${color.Primary.Main}` },
    '&:has(input:focus-visible)': {
      outline: `${config.borderWidth.B400} solid ${color.Primary.Main}`,
      outlineOffset: toRem(3),
    },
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
