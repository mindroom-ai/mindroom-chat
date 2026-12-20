import { style } from '@vanilla-extract/css';
import { color, toRem } from 'folds';
import { accent, onAccent } from './Choices.css';

const trackSize = { inlineSize: toRem(44), blockSize: toRem(24) };
const disabled = ':is(:disabled, [aria-disabled=true])';

export const SwitchControl = style({
  ...trackSize,
  appearance: 'none',
  flexShrink: 0,
  display: 'inline-flex',
  alignItems: 'center',
  justifyContent: 'center',
  boxSizing: 'border-box',
  padding: 0,
  border: 0,
  backgroundColor: 'transparent',
  color: 'inherit',
  cursor: 'pointer',
  selectors: {
    '&:focus-visible': { outline: 'none' },
    [`&&${disabled}`]: { opacity: 0.5, cursor: 'not-allowed' },
  },
  '@media': {
    // Reserve the real button in flow so its touch target cannot reach into another row.
    '(pointer: coarse)': { minInlineSize: '44px', minBlockSize: '44px' },
  },
});

const focusTrack = `${SwitchControl}:focus-visible > &`;
export const SwitchTrack = style({
  ...trackSize,
  flexShrink: 0,
  display: 'inline-flex',
  alignItems: 'center',
  justifyContent: 'start',
  boxSizing: 'border-box',
  border: '0',
  borderRadius: '9999px',
  paddingInline: toRem(3),
  paddingBlock: 0,
  backgroundColor: 'transparent',
  color: 'inherit',
  boxShadow: 'inset 0 0 0 1px currentColor',
  selectors: {
    '&[data-checked=false]': { opacity: 0.75 },
    '&[data-checked=true]': {
      justifyContent: 'end',
      backgroundColor: accent,
      color: onAccent,
      boxShadow: 'none',
    },
    [`${SwitchControl} > &`]: { pointerEvents: 'none' },
    // The button supplies the disabled opacity, even when the track is off.
    [`${SwitchControl}${disabled} > &`]: { opacity: 1 },
    [focusTrack]: {
      boxShadow: `0 0 0 2px ${color.Background.Container}, 0 0 0 4px ${color.Other.FocusRing}`,
    },
  },
  '@media': {
    '(forced-colors: active)': {
      border: '1px solid ButtonText',
      selectors: {
        '&[data-checked=true]': { borderColor: 'Highlight', color: 'Highlight' },
        [focusTrack]: { outline: '2px solid Highlight', outlineOffset: 1 },
      },
    },
  },
});

export const SwitchThumb = style({
  display: 'inline-grid',
  placeItems: 'center',
  inlineSize: toRem(14),
  blockSize: toRem(14),
  marginInlineStart: toRem(2),
  borderRadius: '50%',
  backgroundColor: 'currentColor',
  selectors: {
    [`${SwitchTrack}[data-checked=true] &`]: {
      marginInlineStart: 0,
      inlineSize: toRem(18),
      blockSize: toRem(18),
    },
  },
  '@media': { '(forced-colors: active)': { border: '1px solid currentColor' } },
});
export const SwitchTick = style({ color: accent });
