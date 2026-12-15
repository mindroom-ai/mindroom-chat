import { style } from '@vanilla-extract/css';
import { color, config } from 'folds';

export const Recovery = style({
  position: 'absolute',
  insetInlineEnd: config.space.S200,
  insetBlockStart: '50%',
  zIndex: 4,
  maxWidth: '50%',
  borderRadius: config.radii.R400,
  backgroundColor: color.Surface.Container,
  boxShadow: `0 0 0 ${config.borderWidth.B300} ${color.Background.ContainerLine}`,
});
