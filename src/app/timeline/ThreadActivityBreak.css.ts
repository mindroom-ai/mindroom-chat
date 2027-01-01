import { style } from '@vanilla-extract/css';
import { color, config, toRem } from 'folds';
import { Control } from './TimelineDisclosure.css';

const line = `1px solid ${color.SurfaceVariant.ContainerLine}`;
export const Panel = style({
  marginInline: config.space.S500,
  marginBlock: config.space.S100,
  border: line,
  borderRadius: config.radii.R300,
  background: color.Surface.Container,
  color: color.Surface.OnContainer,
  fontSize: toRem(13),
  overflowWrap: 'anywhere',
});
export const Header = style({
  display: 'flex',
  alignItems: 'center',
  flexWrap: 'wrap',
  justifyContent: 'space-between',
  color: color.SurfaceVariant.OnContainer,
  gap: config.space.S200,
  paddingInline: config.space.S300,
});
export const Row = style([
  Control,
  {
    display: 'flex',
    justifyContent: 'space-between',
    textAlign: 'start',
    inlineSize: '100%',
    gap: config.space.S200,
    paddingInline: config.space.S300,
    borderBlockStart: line,
    borderRadius: config.radii.R300,
    selectors: { '&:hover': { background: color.SurfaceVariant.Container } },
  },
]);
export const Items = style({
  paddingInline: config.space.S300,
  paddingBlockEnd: config.space.S200,
});
export const Meta = style({
  color: color.SurfaceVariant.OnContainer,
  paddingBlock: config.space.S200,
});
