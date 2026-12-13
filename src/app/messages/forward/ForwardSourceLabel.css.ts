import { style } from '@vanilla-extract/css';
import { color, config } from 'folds';

export const Label = style({ marginBlockEnd: config.space.S100 });

export const Link = style({
  background: 'none',
  border: 0,
  padding: 0,
  color: 'inherit',
  font: 'inherit',
  cursor: 'pointer',
  textAlign: 'start',
  overflowWrap: 'anywhere',
  selectors: {
    '&:hover, &:focus-visible': { color: color.Primary.Main, textDecoration: 'underline' },
  },
});
