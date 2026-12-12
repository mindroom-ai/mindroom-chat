import { style } from '@vanilla-extract/css';

export const PassThrough = style({ display: 'contents' });

export const Stage = style({
  position: 'relative',
  display: 'flex',
  flex: '1 1 0',
  minInlineSize: 0,
  minBlockSize: 0,
});

export const ActiveLayer = style({
  // Layer motion uses Web Animations. The reduced-motion rule must not introduce a CSS
  // transition of flex-grow from zero when a parked layer becomes the active page.
  transitionProperty: 'none',
  display: 'flex',
  flex: '1 1 0',
  minInlineSize: 0,
  minBlockSize: 0,
});

export const ParkedUnderLayer = style({
  transitionProperty: 'none',
  position: 'absolute',
  inset: 0,
  display: 'flex',
  minInlineSize: 0,
  minBlockSize: 0,
  pointerEvents: 'none',
  zIndex: 0,
});
