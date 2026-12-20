import { createVar, fallbackVar, globalStyle, style } from '@vanilla-extract/css';
import { color, config, toRem } from 'folds';
import { corner } from '../styles/corners';
import { inDarkTheme } from '../../preferences/themeNames';
import { MIN_TARGET, touchTarget } from '../styles/touchTarget';

const mutedText = `color-mix(in srgb, ${color.Surface.OnContainer} 62%, transparent)`;
export const Field = style({
  display: 'grid',
  gap: config.space.S100,
  minInlineSize: 0,
});
export const CompactField = style({ display: 'contents' });
export const Label = style({
  fontSize: toRem(12),
  fontWeight: config.fontWeight.W600,
  color: `color-mix(in srgb, ${color.Surface.OnContainer} 82%, transparent)`,
});
export const FooterRow = style({
  display: 'flex',
  alignItems: 'baseline',
  gap: config.space.S200,
});
export const Feedback = style({
  flex: 1,
  minInlineSize: 0,
  overflowWrap: 'anywhere',
  textAlign: 'start',
});
export const Description = style({ color: mutedText });
export const ErrorText = style({ color: color.Critical.Main });
export const Count = style({
  color: mutedText,
  marginInlineStart: 'auto',
  fontVariantNumeric: 'tabular-nums',
  whiteSpace: 'nowrap',
  selectors: { [`&${ErrorText}`]: { color: color.Critical.Main } },
});
const coarseControlMinimum = createVar();
export const TouchControl = style({
  '@media': {
    '(pointer: coarse)': {
      vars: { [coarseControlMinimum]: `max(${MIN_TARGET}, 2.5rem)` },
      selectors: { '&&': { minBlockSize: coarseControlMinimum } },
    },
  },
});
export const controlFocusRing = {
  outline: 'none',
  boxShadow: `0 0 0 2px ${color.Background.Container}, 0 0 0 4px ${color.Other.FocusRing}`,
};
export const controlFocusForcedOutline = { outline: '2px solid Highlight', outlineOffset: 1 };

export const ControlFocus = style({
  selectors: { '&&&:focus-visible': controlFocusRing },
  '@media': {
    '(forced-colors: active)': {
      selectors: { '&&&:focus-visible': controlFocusForcedOutline },
    },
  },
});
const invalid =
  '&&:is([data-invalid], [aria-invalid=true], :has(input:is([data-invalid], [aria-invalid=true])))';
// The appearance supplies the inset; TextInput puts it on the input or occupied slot edge.
export const textFieldInset = createVar();
export const Inset = style([
  TouchControl,
  {
    vars: { [textFieldInset]: toRem(10) },
    minBlockSize: toRem(34),
    minInlineSize: 0,
    border: 0,
    color: 'inherit',
    selectors: {
      '&&': {
        borderRadius: corner.field,
        paddingInline: textFieldInset,
        font: 'inherit',
        fontSize: toRem(13),
        backgroundColor: `color-mix(in srgb, ${color.Background.Container} 46%, transparent)`,
        boxShadow: `inset 0 0 0 1px color-mix(in srgb, ${color.Surface.ContainerLine} 72%, transparent)`,
        transition: 'box-shadow 120ms ease, background-color 120ms ease',
      },
      '&&:focus-within': {
        outline: 'none',
        backgroundColor: `color-mix(in srgb, ${color.Background.Container} 66%, transparent)`,
        boxShadow: `inset 0 0 0 1px color-mix(in srgb, ${color.Primary.Main} 88%, transparent), 0 0 0 2px color-mix(in srgb, ${color.Primary.Main} 16%, transparent)`,
      },
      [invalid]: { boxShadow: `inset 0 0 0 1.5px ${color.Critical.Main}` },
      [`${invalid}:focus-within`]: {
        boxShadow: `inset 0 0 0 1.5px ${color.Critical.Main}, 0 0 0 2px color-mix(in srgb, ${color.Critical.Main} 18%, transparent)`,
      },
      // Folds already dims the native input inside a TextField.
      '&:disabled': { opacity: 0.6 },
    },
    '@media': {
      '(prefers-reduced-motion: reduce)': { selectors: { '&&': { transition: 'none' } } },
      '(forced-colors: active)': {
        selectors: {
          '&&': { border: '1px solid FieldText' },
          '&&:focus-within': { outline: '2px solid Highlight' },
        },
      },
    },
  },
]);
const quietHover = '&&:hover:where(:not(:focus-within))';
export const Quiet = style([
  TouchControl,
  {
    vars: { [textFieldInset]: '0px' },
    minBlockSize: toRem(30),
    minInlineSize: 0,
    border: 0,
    color: 'inherit',
    selectors: {
      '&&': {
        backgroundColor: 'transparent',
        borderRadius: 0,
        font: 'inherit',
        fontSize: toRem(13),
        boxShadow: 'inset 0 -1px 0 0 color-mix(in srgb, currentColor 24%, transparent)',
        transition: 'box-shadow 120ms ease',
      },
      // Keep the hover hairline less specific than the invalid hairline.
      [quietHover]: {
        boxShadow: 'inset 0 -1px 0 0 color-mix(in srgb, currentColor 44%, transparent)',
      },
      '&&:focus-within': {
        outline: 'none',
        boxShadow: `inset 0 -1.5px 0 0 ${color.Primary.Main}`,
      },
      [invalid]: { boxShadow: `inset 0 -1.5px 0 0 ${color.Critical.Main}` },
      [`${invalid}:focus-within`]: { boxShadow: `inset 0 -2px 0 0 ${color.Critical.Main}` },
    },
    '@media': {
      '(prefers-reduced-motion: reduce)': { selectors: { '&&': { transition: 'none' } } },
      '(prefers-contrast: more)': {
        selectors: {
          [`&&, ${quietHover}`]: {
            boxShadow: 'inset 0 -1.5px 0 0 color-mix(in srgb, currentColor 72%, transparent)',
          },
        },
      },
      '(forced-colors: active)': {
        selectors: {
          '&&': { borderBlockEnd: '1px solid FieldText' },
          '&&:focus-within': {
            borderBlockEndColor: 'Highlight',
            outline: '2px solid Highlight',
            outlineOffset: '2px',
          },
        },
      },
    },
  },
]);
globalStyle(`${Inset}::placeholder, ${Inset} > input::placeholder, ${Quiet} > input::placeholder`, {
  color: 'color-mix(in srgb, currentColor 89%, transparent)',
  opacity: 1,
  '@media': {
    '(prefers-contrast: more)': {
      color: 'color-mix(in srgb, currentColor 90%, transparent)',
    },
  },
});
export const LargeInput = style({
  selectors: {
    '&&&': { minBlockSize: `max(${toRem(48)}, ${fallbackVar(coarseControlMinimum, '0px')})` },
  },
});
export const SmallInput = style({ minBlockSize: toRem(30) });
// The field is its own painted hit box, so its companions meet its height on touch screens.
export const companionHeight = toRem(32);
export const coarseCompanionHeight = `max(${MIN_TARGET}, ${companionHeight})`;
export const FieldCompanion = style({
  selectors: { '&&&': { minBlockSize: companionHeight } },
  '@media': {
    '(pointer: coarse)': { selectors: { '&&&': { minBlockSize: coarseCompanionHeight } } },
  },
});
const inputStartPadding = createVar();
const inputEndPadding = createVar();
export const TextInput = style({
  vars: { [inputStartPadding]: textFieldInset, [inputEndPadding]: textFieldInset },
  selectors: {
    '&&': { blockSize: 'auto', inlineSize: '100%' },
    // Beat both Inset and Folds' slot-specific padding, regardless of stylesheet order.
    '&&&': { padding: 0 },
    // A slot may render bare text. Keep occupied edge insets on the wrapper, using Folds' slot flags.
    '&&&[data-ui-before=true]': {
      paddingInlineStart: textFieldInset,
      vars: { [inputStartPadding]: '0px' },
    },
    '&&&[data-ui-after=true]': {
      paddingInlineEnd: textFieldInset,
      vars: { [inputEndPadding]: '0px' },
    },
  },
});
globalStyle(`${TextInput} > input`, {
  alignSelf: 'stretch',
  blockSize: 'auto',
  minInlineSize: 0,
  fontSize: 'inherit',
  paddingInline: `${inputStartPadding} ${inputEndPadding}`,
});
// Keep the padding on the wrapper's edges without overriding the input's text direction.
globalStyle(`${TextInput}:dir(ltr) > input:dir(rtl), ${TextInput}:dir(rtl) > input:dir(ltr)`, {
  paddingInline: `${inputEndPadding} ${inputStartPadding}`,
});
globalStyle(`${TextInput} input::-webkit-search-cancel-button`, { display: 'none' });
export const ClearButton = style([
  ControlFocus,
  touchTarget('8px'),
  {
    display: 'inline-grid',
    placeItems: 'center',
    flexShrink: 0,
    inlineSize: toRem(22),
    blockSize: toRem(22),
    borderRadius: corner.control,
    border: 0,
    padding: 0,
    color: mutedText,
    backgroundColor: 'transparent',
    cursor: 'pointer',
    selectors: {
      '&:not(:disabled):hover': {
        backgroundColor: color.Surface.ContainerHover,
        color: color.Surface.OnContainer,
      },
    },
  },
]);
export const Area = style({
  inlineSize: '100%',
  paddingBlock: toRem(8),
  resize: 'vertical',
  '@media': { '(pointer: coarse), (max-width: 750px)': { resize: 'none' } },
  selectors: { '&&': { lineHeight: 1.45 }, '&&&': { minBlockSize: toRem(80) } },
});
export const NativeScheme = style({
  colorScheme: 'light',
  selectors: { [inDarkTheme('&')]: { colorScheme: 'dark' } },
});
export const SelectFrame = style({ display: 'grid', position: 'relative', minInlineSize: 0 });
export const Native = style({
  appearance: 'none',
  selectors: { '&&&': { paddingInlineEnd: toRem(28) } },
});
export const Chevron = style({
  position: 'absolute',
  insetInlineEnd: config.space.S200,
  alignSelf: 'center',
  pointerEvents: 'none',
  color: mutedText,
});
