import { style } from '@vanilla-extract/css';
import { config } from 'folds';
import { RAW_COLOR_SCHEME } from '../canvas/canvasDocument';

export const Frame = style({
  display: 'block',
  border: 0,
  inlineSize: '100%',
  blockSize: '100%',
  background: '#fff',
  colorScheme: RAW_COLOR_SCHEME,
});

export const Escape = style({
  display: 'grid',
  placeItems: 'center',
  boxSizing: 'border-box',
  blockSize: '100%',
  padding: config.space.S400,
});
