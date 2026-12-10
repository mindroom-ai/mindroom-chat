import { style } from '@vanilla-extract/css';
import { config } from 'folds';

export const Pane = style({
  display: 'flex',
  flexDirection: 'column',
  flex: '1 1 auto',
  minBlockSize: 0,
  minInlineSize: 0,
});

export const DockedPane = style({ maxBlockSize: 'min(55dvh, 100%)' });

export const Row = style({
  marginBlockEnd: config.space.S200,
  maxBlockSize: 'min(25dvh, 12rem)',
  overflow: 'auto',
  borderRadius: config.radii.R400,
});

export const Body = style({
  display: 'grid',
  gap: config.space.S200,
  paddingBlock: config.space.S300,
  paddingInline: config.space.S400,
  minInlineSize: 0,
});

export const ScrollableBody = style({ flex: '1 1 auto', minBlockSize: 0, overflow: 'auto' });

export const Actions = style({
  flexShrink: 0,
  paddingBlockEnd: config.space.S300,
  paddingInline: config.space.S400,
});

export const Caption = style({
  display: '-webkit-box',
  WebkitBoxOrient: 'vertical',
  WebkitLineClamp: 3,
  overflow: 'hidden',
  overflowWrap: 'anywhere',
  whiteSpace: 'pre-wrap',
});
