import { keyframes, style } from '@vanilla-extract/css';
import { color, config } from 'folds';
import { glassSurface } from '../../ui/styles/Glass.css';

export const Anchor = style({ position: 'relative' });
export const Bar = style([
  glassSurface({ level: 'overlay', variant: 'SurfaceVariant' }),
  {
    backgroundColor: color.SurfaceVariant.Container,
    color: color.SurfaceVariant.OnContainer,
    border: `${config.borderWidth.B300} solid ${color.SurfaceVariant.ContainerLine}`,
    borderRadius: config.radii.R400,
    padding: config.space.S100,
    display: 'grid',
    gap: config.space.S100,
  },
]);
export const Floating = style({
  position: 'absolute',
  insetBlockStart: 0,
  insetInlineStart: 0,
  zIndex: 3,
  visibility: 'hidden',
  maxInlineSize: '100%',
  borderRadius: config.radii.R400,
});
export const Row = style({
  display: 'flex',
  flexWrap: 'wrap',
  alignItems: 'center',
  gap: config.space.S100,
  minInlineSize: 0,
});
export const ReviewActions = style([Row, { maxInlineSize: '100%', marginInlineStart: 'auto' }]);
export const SparkleIcon = style({
  inlineSize: config.size.X400,
  blockSize: config.size.X400,
  flexShrink: 0,
});
export const Action = style({
  selectors: {
    '&&': {
      boxSizing: 'border-box',
      blockSize: 28,
      minBlockSize: 28,
      maxBlockSize: 28,
      paddingInline: config.space.S200,
    },
  },
});
export const Field = style({
  flex: '1 1 12rem',
  display: 'flex',
  alignItems: 'center',
  backgroundColor: color.Surface.Container,
  border: `${config.borderWidth.B300} solid ${color.SurfaceVariant.ContainerLine}`,
  borderRadius: config.radii.R300,
  selectors: { '&:focus-within': { borderColor: color.Primary.Main } },
});
export const Input = style({
  flex: 1,
  minInlineSize: 0,
  blockSize: 30,
  color: color.Surface.OnContainer,
  font: 'inherit',
  paddingInline: config.space.S200,
  background: 'none',
  border: 0,
  outline: 0,
  selectors: { '&::placeholder': { color: color.Surface.OnContainer, opacity: 0.75 } },
});
export const Status = style({
  paddingInline: config.space.S200,
  paddingBlock: config.space.S100,
  borderRadius: config.radii.R300,
  color: color.Primary.OnContainer,
  background: color.Primary.Container,
});
const pulse = keyframes({ '50%': { opacity: 0.45 } });
export const Listening = style({
  display: 'inline-block',
  inlineSize: 8,
  blockSize: 8,
  borderRadius: '50%',
  backgroundColor: color.Critical.Main,
  '@media': { '(prefers-reduced-motion: no-preference)': { animation: `${pulse} 1.2s infinite` } },
});
export const Diff = style({
  borderBlockStart: `${config.borderWidth.B300} solid ${color.SurfaceVariant.ContainerLine}`,
  padding: config.space.S200,
  maxBlockSize: '9rem',
  overflow: 'auto',
  overflowWrap: 'anywhere',
  whiteSpace: 'pre-wrap',
});
const DiffChange = style({
  borderRadius: config.radii.R300,
  paddingInline: '0.16em',
  marginInline: '0.08em',
});
export const Removed = style([
  DiffChange,
  { color: color.Critical.OnContainer, background: color.Critical.Container },
]);
export const Added = style([
  DiffChange,
  { color: color.Success.OnContainer, background: color.Success.Container, textDecoration: 'none' },
]);
