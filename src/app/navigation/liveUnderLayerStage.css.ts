import { globalStyle, style } from '@vanilla-extract/css';

export const PassThrough = style({ display: 'contents' });

export const Stage = style({
  position: 'relative',
  display: 'grid',
  gridTemplate: 'minmax(0, 1fr) / minmax(0, 1fr)',
  flex: '1 1 0',
  minInlineSize: 0,
  minBlockSize: 0,
});

export const ActiveLayer = style({
  // A route commit can insert the new page before the old page parks. Both fill
  // the same cell, so the outgoing page still has real geometry when it saves.
  gridArea: '1 / 1',
  transitionProperty: 'none',
  display: 'flex',
  minInlineSize: 0,
  minBlockSize: 0,
});

export const ParkedUnderLayer = style({
  position: 'absolute',
  inset: 0,
  display: 'flex',
  minInlineSize: 0,
  minBlockSize: 0,
  pointerEvents: 'none',
  zIndex: 0,
});

// Layers move via Web Animations, not CSS. The global reduced-motion duration must not
// animate the landmark's flex sizing when it changes from display: contents on Back.
globalStyle(`${Stage} [data-page-main]`, { transitionProperty: 'none' });
