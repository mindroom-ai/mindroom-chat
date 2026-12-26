import { style } from '@vanilla-extract/css';
import { color } from 'folds';
import { corner } from '../ui/styles/corners';

export const Header = style({
  paddingBlock: '0.875rem',
  paddingInline: '1rem',
  background: color.Surface.Container,
  color: color.Surface.OnContainer,
  borderBlockEnd: `1px solid ${color.Surface.ContainerLine}`,
  fontWeight: 600,
  textOverflow: 'ellipsis',
  overflow: 'hidden',
  whiteSpace: 'nowrap',
});

export const Row = style({
  blockSize: '1.25rem',
  marginBlock: '1.25rem',
  marginInlineStart: '1rem',
  borderRadius: corner.row,
  background: color.SurfaceVariant.Container,
});
