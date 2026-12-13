import { globalStyle, style } from '@vanilla-extract/css';
import { color, config, toRem } from 'folds';
import { DARK_THEMES } from '../../preferences/themeNames';

export const Field = style({
  display: 'grid',
  gap: config.space.S100,
  minInlineSize: 0,
});
export const Description = style({
  color: color.SurfaceVariant.OnContainer,
  overflowWrap: 'anywhere',
});
export const ErrorText = style({ color: color.Critical.Main, overflowWrap: 'anywhere' });
export const Count = style({ justifySelf: 'end' });
export const TouchControl = style({
  '@media': { '(pointer: coarse)': { selectors: { '&&': { minBlockSize: 'max(44px, 2.5rem)' } } } },
});
export const Inset = style([
  TouchControl,
  {
    minBlockSize: toRem(36),
    minInlineSize: 0,
    border: 0,
    borderRadius: config.radii.R300,
    paddingInline: config.space.S200,
    font: 'inherit',
    color: 'inherit',
    selectors: {
      '&&': {
        backgroundColor: `color-mix(in srgb, ${color.Background.Container} 72%, transparent)`,
        boxShadow: `inset 0 0 0 ${config.borderWidth.B300} ${color.Surface.ContainerLine}`,
      },
      '&&:focus-within': { outline: `2px solid ${color.Primary.Main}`, outlineOffset: -2 },
      '&&[data-invalid], &&:has(input[data-invalid])': {
        boxShadow: `inset 0 0 0 2px ${color.Critical.Main}`,
      },
      '&:disabled': { opacity: 0.6 },
    },
    '@media': {
      '(forced-colors: active)': {
        selectors: {
          '&&': { border: '1px solid FieldText' },
          '&&:focus-within': { outlineColor: 'Highlight' },
        },
      },
    },
  },
]);
export const TextInput = style({ selectors: { '&&': { blockSize: 'auto', inlineSize: '100%' } } });
globalStyle(`${TextInput} > input`, { alignSelf: 'stretch', blockSize: 'auto', minInlineSize: 0 });
globalStyle(`${TextInput} input::-webkit-search-cancel-button`, { display: 'none' });
export const Area = style({
  minBlockSize: toRem(88),
  inlineSize: '100%',
  paddingBlock: config.space.S200,
  resize: 'block',
});
export const NativeScheme = style({
  colorScheme: 'light',
  selectors: { [`${DARK_THEMES} &`]: { colorScheme: 'dark' } },
});
export const SelectFrame = style({ display: 'grid', position: 'relative', minInlineSize: 0 });
export const Native = style({
  appearance: 'none',
  paddingInlineEnd: toRem(28),
});
export const Chevron = style({
  position: 'absolute',
  insetInlineEnd: config.space.S200,
  alignSelf: 'center',
  pointerEvents: 'none',
});
