import { style } from '@vanilla-extract/css';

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
