import { createVar, globalStyle, style } from '@vanilla-extract/css';
import { color, toRem } from 'folds';
import { MIN_TARGET } from '../styles/touchTarget';
import { accent } from './Choices.css';
import { ControlFocus, NativeScheme } from './Fields.css';

export const progressProperty = '--mr-slider-progress';
export const detentProperty = '--mr-slider-detent';
const angle = createVar();
const thumbSize = toRem(16);
const trackSize = toRem(6);
// The thumb center travels between its half-width insets from the two ends of the track.
const stopAt = (property: string) =>
  `calc(${thumbSize} / 2 + (100% - ${thumbSize}) * var(${property}))`;
const detent = stopAt(detentProperty);
const mark = `color-mix(in srgb, ${color.Surface.OnContainer} 55%, transparent)`;
const track = {
  blockSize: trackSize,
  borderRadius: trackSize,
  backgroundColor: color.Surface.ContainerLine,
  backgroundImage: [
    `linear-gradient(${angle}, transparent calc(${detent} - 0.5px), ${mark} 0, ${mark} calc(${detent} + 0.5px), transparent 0)`,
    `linear-gradient(${angle}, ${accent} ${stopAt(progressProperty)}, transparent 0)`,
  ].join(', '),
};
const thumb = {
  appearance: 'none',
  boxSizing: 'border-box',
  inlineSize: thumbSize,
  blockSize: thumbSize,
  border: `1px solid ${accent}`,
  borderRadius: '50%',
  backgroundColor: color.Surface.Container,
} as const;

export const Slider = style([
  ControlFocus,
  NativeScheme,
  {
    vars: { [angle]: '90deg' },
    inlineSize: '100%',
    minInlineSize: 0,
    blockSize: toRem(28),
    borderRadius: toRem(6),
    margin: 0,
    padding: 0,
    cursor: 'pointer',
    accentColor: accent,
    selectors: {
      '&:dir(rtl)': { vars: { [angle]: '270deg' } },
      '&:disabled': { cursor: 'not-allowed' },
    },
    '@media': {
      '(pointer: coarse)': { minBlockSize: MIN_TARGET },
      '(forced-colors: none)': {
        appearance: 'none',
        backgroundColor: 'transparent',
        selectors: { '&:disabled': { opacity: 0.5 } },
      },
    },
  },
]);

// Keep vendor pseudos separate so an unrecognized selector cannot drop the other engine's style.
for (const [part, rule] of [
  ['::-webkit-slider-runnable-track', track],
  ['::-moz-range-track', track],
  [
    '::-webkit-slider-thumb',
    { ...thumb, marginBlockStart: `calc((${trackSize} - ${thumbSize}) / 2)` },
  ],
  ['::-moz-range-thumb', thumb],
] as const) {
  globalStyle(`${Slider}${part}`, { '@media': { '(forced-colors: none)': rule } });
}
