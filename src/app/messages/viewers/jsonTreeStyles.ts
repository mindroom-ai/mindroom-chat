import { style, type StyleRule } from '@vanilla-extract/css';
import { color, config, toRem } from 'folds';

export const MONO_FONT =
  'var(--font-mono, ui-monospace, SFMono-Regular, Menlo, Consolas, monospace)';
export const BORDER = `${config.borderWidth.B300} solid ${color.SurfaceVariant.ContainerLine}`;
export const TRANSPARENT_BORDER = `${config.borderWidth.B300} solid transparent`;
export const FOCUS_RING = { outline: `${config.borderWidth.B600} solid ${color.Other.FocusRing}` };
export const SMALL_SCREEN = '(max-width: 34rem)';
export const INLINE_FLEX: StyleRule = { display: 'inline-flex', alignItems: 'center' };
export const PRIMARY_ACTIVE = {
  backgroundColor: color.Primary.Container,
  borderColor: color.Primary.ContainerLine,
  color: color.Primary.OnContainer,
  fontWeight: config.fontWeight.W600,
};
export const SURFACE_VARIANT_BOX: StyleRule = {
  border: BORDER,
  borderRadius: config.radii.R300,
  backgroundColor: color.SurfaceVariant.Container,
  color: color.SurfaceVariant.OnContainer,
};
export const BUTTON_BASE: StyleRule = {
  appearance: 'none',
  font: 'inherit',
  borderRadius: config.radii.R300,
  cursor: 'pointer',
};
export const INTERACTIVE_CHIP: StyleRule = {
  ...BUTTON_BASE,
  ...SURFACE_VARIANT_BOX,
  ...INLINE_FLEX,
  gap: config.space.S100,
  fontSize: toRem(12),
  paddingInline: config.space.S200,
};
export const CODE_CANVAS: StyleRule = {
  direction: 'ltr',
  unicodeBidi: 'isolate',
  fontFamily: MONO_FONT,
  fontSize: toRem(13),
  lineHeight: 1.55,
};
const SUCCESS_COPIED = {
  borderColor: color.Success.ContainerLine,
  backgroundColor: color.Success.Container,
  color: color.Success.OnContainer,
};
export const copiedStyle = (extra?: StyleRule) =>
  style({
    ...extra,
    ...SUCCESS_COPIED,
    selectors: { '&:hover': { ...extra, ...SUCCESS_COPIED } },
  });
