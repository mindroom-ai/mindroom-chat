import { style } from '@vanilla-extract/css';
import { color, config, toRem } from 'folds';
import { corner } from './corners';

const segmentInset = toRem(2);

/** A segmented control: `radio` options in a `radiogroup`, or `aria-pressed` toggle buttons. */
export const Segments = style({
  display: 'inline-flex',
  flexShrink: 0,
  padding: segmentInset,
  columnGap: toRem(2),
  borderRadius: `calc(${corner.control} + ${segmentInset})`,
  backgroundColor: color.SurfaceVariant.Container,
});

export const Segment = style({
  padding: `${toRem(4)} ${config.space.S200}`,
  border: 0,
  borderRadius: corner.control,
  background: 'transparent',
  color: color.SurfaceVariant.OnContainer,
  font: 'inherit',
  fontSize: toRem(13),
  cursor: 'pointer',
  selectors: {
    '&[aria-checked=true], &[aria-pressed=true]': {
      backgroundColor: color.Surface.Container,
      color: color.Surface.OnContainer,
      fontWeight: 600,
    },
    '&:focus-visible': { outline: `${config.borderWidth.B400} solid ${color.Primary.Main}` },
  },
});
