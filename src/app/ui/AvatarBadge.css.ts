import { style } from '@vanilla-extract/css';
import { color, config } from 'folds';

/** An opaque, outlined face keeps a corner mark legible on arbitrary avatar artwork. */
export const AvatarBadgeFace = style({
  position: 'absolute',
  pointerEvents: 'none',
  boxSizing: 'border-box',
  border: `${config.borderWidth.B300} solid ${color.Surface.ContainerLine}`,
  borderRadius: config.radii.Pill,
  backgroundColor: color.Surface.Container,
  color: color.Surface.OnContainer,
});
