import { style } from '@vanilla-extract/css';
import { color, config } from 'folds';

export const Footer = style({
  display: 'flex',
  justifyContent: 'flex-end',
  paddingBlockStart: config.space.S100,
});

export const Trigger = style({
  minBlockSize: '2.75rem',
  paddingInline: config.space.S300,
  border: `thin solid ${color.Surface.ContainerLine}`,
  borderRadius: config.radii.R400,
  background: color.Surface.Container,
  color: color.Surface.OnContainer,
  font: 'inherit',
  cursor: 'pointer',
  selectors: {
    '&:hover': { background: color.Surface.ContainerHover },
    '&:focus-visible': { outline: `0.125rem solid ${color.Primary.Main}` },
  },
});
