import { style } from '@vanilla-extract/css';
import { color, config } from 'folds';

export const Content = style({
  paddingInline: config.space.S400,
  paddingBlock: config.space.S200,
});

const banner = style({
  marginBlock: config.space.S300,
  padding: config.space.S300,
  borderRadius: config.radii.R400,
});
export const Info = style([
  banner,
  {
    backgroundColor: color.SurfaceVariant.Container,
    color: color.SurfaceVariant.OnContainer,
  },
]);
export const Error = style([
  banner,
  {
    backgroundColor: color.Critical.Container,
    color: color.Critical.OnContainer,
  },
]);

export const Selection = style({
  display: 'flex',
  flexWrap: 'wrap',
  alignItems: 'center',
  gap: config.space.S200,
  marginBlockEnd: config.space.S200,
});
export const Row = style({
  display: 'flex',
  alignItems: 'center',
  gap: config.space.S300,
  padding: config.space.S200,
  overflowWrap: 'anywhere',
});
export const Thread = style({ display: 'grid', gap: config.space.S100 });
export const Summary = style({ cursor: 'pointer', paddingBlock: config.space.S300 });
export const Breakdown = style({ display: 'block', marginBlockStart: config.space.S100 });
export const Badge = style({
  marginInlineStart: 'auto',
  flexShrink: 0,
  maxInlineSize: '50%',
  paddingInline: config.space.S200,
  borderRadius: config.radii.R400,
  backgroundColor: color.SurfaceVariant.Container,
  color: color.SurfaceVariant.OnContainer,
});
