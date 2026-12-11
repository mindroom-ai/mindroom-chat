import { globalStyle, style } from '@vanilla-extract/css';
import { config } from 'folds';

export const Pane = style({
  display: 'flex',
  flexDirection: 'column',
  flex: '1 1 auto',
  minBlockSize: 0,
  minInlineSize: 0,
});

// The cap must resolve in auto-height docks. Pane flex shrink handles shorter containers.
export const DockedPane = style({ maxBlockSize: '55dvh' });

export const Row = style({
  marginBlockEnd: config.space.S200,
  maxBlockSize: 'min(25dvh, 12rem)',
  overflow: 'auto',
  borderRadius: config.radii.R400,
});

export const Body = style({
  display: 'flex',
  flexDirection: 'column',
  gap: config.space.S200,
  paddingBlock: config.space.S300,
  paddingInline: config.space.S400,
  minInlineSize: 0,
  overflowWrap: 'anywhere',
  selectors: {
    [`${Row} &`]: {
      gap: config.space.S100,
      paddingBlock: config.space.S200,
      paddingInline: config.space.S300,
    },
  },
});

globalStyle(`${Body} > *`, { flexShrink: 0 });

export const ScrollableBody = style({ flex: '0 1 auto', minBlockSize: 0, overflow: 'auto' });

export const RowTop = style({
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'space-between',
  gap: config.space.S200,
  flexWrap: 'wrap',
});

export const RowActions = style({ marginInlineStart: 'auto', minInlineSize: 0 });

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
  selectors: { [`${Row} &`]: { WebkitLineClamp: 2 } },
});
