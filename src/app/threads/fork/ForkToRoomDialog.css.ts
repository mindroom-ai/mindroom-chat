import { globalStyle, style } from '@vanilla-extract/css';
import { color, config, toRem } from 'folds';

export const List = style({
  display: 'grid',
  gap: config.space.S100,
  marginBlockStart: config.space.S200,
  maxBlockSize: toRem(320),
  overflowY: 'auto',
});

// The scrollport clips the first and last row, so keep the entire touch target inside the row.
export const RoomRow = style({
  flexDirection: 'column',
  minInlineSize: 0,
  paddingBlock: config.space.S200,
  textAlign: 'start',
  selectors: {
    '&&': {
      alignItems: 'stretch',
      gap: config.space.S100,
      whiteSpace: 'normal',
      lineHeight: 1.35,
    },
  },
});
globalStyle(`${RoomRow} > span`, {
  '@media': { '(pointer: coarse)': { pointerEvents: 'none' } },
});

export const RoomTitle = style({
  display: 'flex',
  alignItems: 'center',
  gap: config.space.S200,
  minInlineSize: 0,
});

export const AgentWarning = style({
  display: 'flex',
  alignItems: 'center',
  gap: config.space.S100,
  backgroundColor: color.Warning.Container,
  color: color.Warning.OnContainer,
  borderRadius: config.radii.R300,
  padding: config.space.S100,
  overflowWrap: 'anywhere',
});

export const EmptyState = style({ paddingBlock: config.space.S400, textAlign: 'center' });
