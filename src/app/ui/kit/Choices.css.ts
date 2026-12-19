import { createVar, style } from '@vanilla-extract/css';
import { color, toRem } from 'folds';
import { ControlFocus, NativeScheme } from './Fields.css';

export const accent = createVar();
export const onAccent = createVar();
export const Critical = style({
  vars: { [accent]: color.Critical.Main, [onAccent]: color.Critical.OnMain },
});
export const Primary = style({
  vars: { [accent]: color.Primary.Main, [onAccent]: color.Primary.OnMain },
});

export const Checkbox = style([
  ControlFocus,
  NativeScheme,
  {
    flexShrink: 0,
    alignSelf: 'center',
    margin: 0,
    inlineSize: toRem(20),
    blockSize: toRem(20),
    cursor: 'pointer',
    selectors: { '&:disabled': { cursor: 'not-allowed' } },
    '@media': {
      '(pointer: coarse)': { inlineSize: toRem(24), blockSize: toRem(24) },
      '(forced-colors: none)': {
        appearance: 'none',
        boxSizing: 'border-box',
        display: 'inline-grid',
        placeItems: 'center',
        border: `1px solid color-mix(in srgb, ${color.Surface.OnContainer} 75%, ${color.Surface.Container})`,
        borderRadius: toRem(4),
        selectors: {
          '&:is(:checked, :indeterminate)': { backgroundColor: accent, borderColor: accent },
          '&:is(:checked, :indeterminate)::before': {
            content: "''",
            inlineSize: '65%',
            blockSize: '65%',
            backgroundColor: onAccent,
            clipPath: 'polygon(14% 44%, 0 65%, 50% 100%, 100% 16%, 80% 0%, 43% 62%)',
          },
          // Both native flags can be true, including when the input already held a checked value.
          '&:indeterminate::before': { clipPath: 'inset(40% 10%)' },
          '&:disabled': { opacity: 0.5 },
        },
      },
    },
  },
]);
export const CompactCheckbox = style({
  selectors: { '&&': { inlineSize: toRem(16), blockSize: toRem(16) } },
  '@media': {
    '(pointer: coarse)': { selectors: { '&&': { inlineSize: toRem(22), blockSize: toRem(22) } } },
  },
});
