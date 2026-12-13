import { style, styleVariants } from '@vanilla-extract/css';
import { color, config, toRem } from 'folds';
import { TouchControl } from './Fields.css';

export const FocusReturn = style({ display: 'block', minInlineSize: 0, outline: 'none' });

export const Text = style([
  TouchControl,
  {
    display: 'block',
    inlineSize: '100%',
    minInlineSize: 0,
    overflow: 'hidden',
    whiteSpace: 'nowrap',
    textOverflow: 'ellipsis',
    background: 'transparent',
    border: '1px solid transparent',
    borderRadius: config.radii.R300,
    color: 'inherit',
    font: 'inherit',
    paddingBlock: config.space.S100,
    paddingInline: config.space.S200,
    selectors: {
      '&:not(:disabled):not([readonly]):is(input):hover': {
        borderColor: color.Surface.ContainerLine,
      },
      '&:focus-visible': { outline: `2px solid ${color.Primary.Main}`, outlineOffset: -2 },
      '&:disabled': { opacity: 0.6 },
    },
    '@media': {
      '(forced-colors: active)': {
        selectors: { '&:focus-visible': { outlineColor: 'Highlight' } },
      },
    },
  },
]);
export const Size = styleVariants({
  title: { fontSize: toRem(22), fontWeight: config.fontWeight.W600, lineHeight: 1.3 },
  subtitle: { fontSize: toRem(16), fontWeight: config.fontWeight.W600, lineHeight: 1.3 },
  body: { fontSize: toRem(14), lineHeight: 1.3 },
});
