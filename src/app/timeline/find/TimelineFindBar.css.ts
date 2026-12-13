import { globalStyle, style } from '@vanilla-extract/css';
import { color, config, toRem } from 'folds';
import { controlsTopInset } from '../../ui/styles/RoomOverlay.css';

// Folds supplies the theme's semantic color tokens.
globalStyle('::highlight(mindroom-find)', {
  backgroundColor: color.Warning.Container,
  color: color.Warning.OnContainer,
});
globalStyle('::highlight(mindroom-find-active)', {
  backgroundColor: color.Primary.Main,
  color: color.Primary.OnMain,
});
globalStyle('[data-find-active-row="true"]', {
  backgroundColor: `color-mix(in srgb, ${color.Warning.Container} 35%, transparent)`,
});

export const Bar = style({
  position: 'absolute',
  insetBlockStart: `calc(${controlsTopInset} + ${config.space.S300})`,
  insetInlineEnd: config.space.S300,
  zIndex: 7,
  boxSizing: 'border-box',
  inlineSize: 'max-content',
  maxInlineSize: `min(${toRem(560)}, calc(100% - 2 * ${config.space.S300}))`,
  borderRadius: toRem(22),
  padding: config.space.S200,
  display: 'flex',
  flexWrap: 'wrap',
  alignItems: 'center',
  justifyContent: 'flex-end',
  gap: config.space.S200,
});

export const Field = style({
  flex: '1 1 auto',
  inlineSize: toRem(168),
  minInlineSize: 0,
});

export const Input = style({
  selectors: { '&&&': { borderRadius: config.radii.Pill } },
  '@media': { '(pointer: fine)': { selectors: { '&&': { minBlockSize: toRem(30) } } } },
});
globalStyle(`${Input} > input`, { flex: '1 1 0%', minInlineSize: 0 });

export const Status = style({
  display: 'inline-flex',
  alignItems: 'center',
  gap: config.space.S100,
  fontVariantNumeric: 'tabular-nums',
  whiteSpace: 'nowrap',
});

export const Actions = style({
  display: 'flex',
  alignItems: 'center',
  gap: config.space.S100,
  borderInlineStart: `${config.borderWidth.B300} solid ${color.Surface.ContainerLine}`,
  paddingInlineStart: config.space.S200,
});
