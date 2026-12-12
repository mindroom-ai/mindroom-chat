import { createVar, style } from '@vanilla-extract/css';
import { color, config, toRem } from 'folds';

export const Card = style({
  boxSizing: 'border-box',
  inlineSize: 'min(100%, 34rem)',
  marginBlock: config.space.S200,
  padding: config.space.S300,
  border: `${config.borderWidth.B300} solid ${color.SurfaceVariant.ContainerLine}`,
  borderRadius: toRem(14),
  background: color.SurfaceVariant.Container,
  color: color.SurfaceVariant.OnContainer,
  overflowWrap: 'anywhere',
});
export const Head = style({
  display: 'flex',
  flexDirection: 'column',
  gap: toRem(7),
  marginBlockEnd: toRem(12),
});
export const Question = style({
  margin: 0,
  color: color.SurfaceVariant.OnContainer,
  fontSize: toRem(17),
  lineHeight: 1.4,
  fontWeight: config.fontWeight.W600,
  whiteSpace: 'pre-wrap',
});
export const Meta = style({
  display: 'flex',
  flexWrap: 'wrap',
  gap: toRem(6),
  color: color.SurfaceVariant.OnContainer,
  fontSize: toRem(12),
});
export const Badge = style({
  paddingBlock: toRem(3),
  paddingInline: toRem(7),
  borderRadius: config.radii.R300,
  background: color.Surface.Container,
  color: color.Surface.OnContainer,
});
export const Options = style({ display: 'flex', flexDirection: 'column', gap: toRem(7) });
export const controlLine = `color-mix(in srgb, ${color.Surface.OnContainer} 75%, ${color.Surface.Container})`;
export const focusVisible = {
  outline: `${toRem(2)} solid ${color.Primary.Main}`,
  outlineOffset: toRem(2),
};
export const errorPanel = {
  background: color.Critical.Container,
  color: color.Critical.OnContainer,
  padding: toRem(7),
  borderRadius: config.radii.R300,
  fontSize: toRem(13),
};
const optionBackground = createVar();
export const Option = style({
  position: 'relative',
  display: 'flex',
  alignItems: 'center',
  gap: toRem(9),
  inlineSize: '100%',
  minBlockSize: toRem(42),
  boxSizing: 'border-box',
  paddingBlock: toRem(8),
  paddingInline: toRem(10),
  border: `${config.borderWidth.B300} solid ${controlLine}`,
  borderRadius: config.radii.R400,
  vars: { [optionBackground]: color.Surface.Container },
  background: optionBackground,
  color: color.Surface.OnContainer,
  font: 'inherit',
  textAlign: 'start',
  cursor: 'pointer',
  overflow: 'hidden',
  selectors: {
    '&:hover:not(:disabled)': { borderColor: color.Primary.Main },
    '&:focus-visible': focusVisible,
    '&:disabled': { cursor: 'default' },
  },
});
export const Selected = style({
  borderColor: color.Primary.Main,
  vars: { [optionBackground]: color.Primary.Container },
  color: color.Primary.OnContainer,
});
export const Bar = style({
  position: 'absolute',
  insetBlockEnd: 0,
  blockSize: toRem(3),
  insetInlineStart: 0,
  background: color.Primary.Main,
  transition: 'inline-size 160ms ease',
  '@media': { '(prefers-reduced-motion: reduce)': { transition: 'none' } },
  pointerEvents: 'none',
});
export const OptionText = style({ position: 'relative', zIndex: 1, flex: 1, minInlineSize: 0 });
export const Tally = style({
  position: 'relative',
  zIndex: 1,
  flexShrink: 0,
  color: 'inherit',
  fontSize: toRem(13),
  fontVariantNumeric: 'tabular-nums',
});
export const VoterAvatars = style({
  position: 'relative',
  zIndex: 1,
  display: 'inline-flex',
  alignItems: 'center',
  flexShrink: 0,
  '@media': { '(max-width: 26rem)': { display: 'none' } },
});
export const Avatar = style({
  boxSizing: 'border-box',
  border: `${config.borderWidth.B300} solid ${optionBackground}`,
  selectors: {
    '&:not(:first-child)': { marginInlineStart: toRem(-5) },
  },
});
export const Actions = style({
  display: 'flex',
  flexWrap: 'wrap',
  alignItems: 'center',
  gap: toRem(8),
  marginBlockStart: toRem(12),
});
export const Button = style({
  border: `${config.borderWidth.B300} solid ${controlLine}`,
  borderRadius: config.radii.R300,
  paddingBlock: toRem(7),
  paddingInline: toRem(10),
  background: color.Surface.Container,
  color: color.Surface.OnContainer,
  font: 'inherit',
  cursor: 'pointer',
  selectors: {
    '&:hover:not(:disabled)': { borderColor: color.Primary.Main },
    '&:focus-visible': focusVisible,
    '&:disabled': { opacity: 0.55, cursor: 'default' },
  },
});
export const Status = style({
  marginBlock: toRem(9),
  color: color.SurfaceVariant.OnContainer,
  fontSize: toRem(13),
});
export const Warning = style({
  marginBlock: toRem(10),
  padding: toRem(9),
  borderRadius: config.radii.R300,
  background: color.Warning.Container,
  color: color.Warning.OnContainer,
  fontSize: toRem(13),
});
export const Error = style({
  marginBlock: toRem(8),
  ...errorPanel,
});
export const VoterList = style({
  display: 'flex',
  flexDirection: 'column',
  gap: toRem(9),
  marginBlockStart: toRem(10),
  paddingBlockStart: toRem(10),
  borderBlockStart: `${config.borderWidth.B300} solid ${color.SurfaceVariant.ContainerLine}`,
});
export const VoterGroup = style({
  fontSize: toRem(13),
});
export const Winner = style({
  vars: { [optionBackground]: color.Primary.Container },
  color: color.Primary.OnContainer,
  fontWeight: config.fontWeight.W600,
});
