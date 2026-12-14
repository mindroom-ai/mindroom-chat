import { globalStyle, style } from '@vanilla-extract/css';
import { color, config, toRem } from 'folds';
import { touchBlockReach, touchInlineReach } from '../ui/kit/Button.css';

const rim = `${config.borderWidth.B300} solid ${color.Surface.ContainerLine}`;

// Center within the usable viewport, clear of the macOS title bar and safe-area insets.
export const Sheet = style({
  selectors: {
    '&&': {
      maxBlockSize:
        'calc(100dvb - 2rem - var(--app-inset-top, env(safe-area-inset-top, 0px)) - env(safe-area-inset-bottom, 0px))',
      marginBlockStart: 'var(--app-inset-top, env(safe-area-inset-top, 0px))',
      marginBlockEnd: 'env(safe-area-inset-bottom, 0px)',
    },
  },
});

export const Content = style({
  display: 'grid',
  gridTemplateColumns: 'minmax(0, 1fr)',
  gap: config.space.S300,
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
  vars: { [touchInlineReach]: '0px', [touchBlockReach]: '0px' },
  display: 'flex',
  flexWrap: 'wrap',
  justifyContent: 'flex-end',
  maxInlineSize: '100%',
  marginInlineStart: 'auto',
});
// A gapless row has no room for a touch layer outside the button.
globalStyle(`${RowActions} > button`, {
  '@media': { '(pointer: coarse)': { minBlockSize: `max(44px, ${toRem(44)})` } },
});
// Keep longer translations inside the sheet, even with zoom.
export const Control = style({
  selectors: {
    '&&': {
      lineHeight: 1.25,
      whiteSpace: 'normal',
      overflowWrap: 'anywhere',
      paddingBlock: config.space.S100,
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
  display: 'block',
  padding: 0,
  border: 0,
  background: 'transparent',
  cursor: 'pointer',
  borderRadius: config.radii.R400,
  selectors: {
    '&[aria-checked="true"]': {
      boxShadow: `0 0 0 ${config.borderWidth.B400} ${color.Primary.Main}`,
    },
    '&:focus-visible': {
      outline: `${config.borderWidth.B400} solid ${color.Other.FocusRing}`,
      outlineOffset: toRem(3),
    },
    '&:disabled': { opacity: 0.6, cursor: 'not-allowed' },
  },
});
