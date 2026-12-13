import { style, styleVariants } from '@vanilla-extract/css';
import { color, config, toRem } from 'folds';
import { TouchControl } from './Fields.css';

export const FocusRing = style({
  selectors: {
    '&:focus-visible': {
      outline: 'none',
      boxShadow: `inset 0 0 0 1px ${color.Primary.Main}, 0 0 0 3px ${color.Other.FocusRing}`,
    },
  },
  '@media': {
    '(forced-colors: active)': {
      selectors: { '&:focus-visible': { outline: '2px solid Highlight' } },
    },
  },
});
export const FocusReturn = style([
  FocusRing,
  { display: 'block', minInlineSize: 0, borderRadius: toRem(8), outline: 'none' },
]);

export const Text = style([
  TouchControl,
  FocusRing,
  {
    display: 'block',
    inlineSize: '100%',
    minInlineSize: 0,
    overflow: 'hidden',
    whiteSpace: 'nowrap',
    textOverflow: 'ellipsis',
    background: 'transparent',
    border: '1px solid transparent',
    borderRadius: toRem(8),
    color: 'inherit',
    font: 'inherit',
    paddingBlock: toRem(3),
    paddingInline: toRem(6),
    selectors: {
      '&:not(:disabled):not([readonly]):is(input):hover': {
        backgroundColor: `color-mix(in srgb, ${color.Surface.ContainerHover} 65%, transparent)`,
      },
      '&:disabled': { opacity: 0.6 },
    },
  },
]);
export const Size = styleVariants({
  title: {
    fontSize: toRem(17),
    letterSpacing: '-0.015em',
    fontWeight: config.fontWeight.W600,
    lineHeight: 1.3,
  },
  subtitle: { fontSize: toRem(15), fontWeight: config.fontWeight.W600, lineHeight: 1.3 },
  body: { fontSize: toRem(13.5), lineHeight: 1.3 },
});
