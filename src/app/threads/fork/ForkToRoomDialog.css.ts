import { style } from '@vanilla-extract/css';
import { color, config, toRem } from 'folds';
import { touchBlockReach } from '../../ui/kit/Button.css';

export const List = style({
  display: 'grid',
  gap: config.space.S100,
  marginBlockStart: config.space.S200,
  maxBlockSize: toRem(320),
  overflowY: 'auto',
});

export const RoomRow = style({
  vars: { [touchBlockReach]: toRem(2) },
  flexDirection: 'column',
  minInlineSize: 0,
  paddingBlock: config.space.S200,
  textAlign: 'start',
  selectors: {
    '&&': { alignItems: 'stretch', gap: config.space.S100, whiteSpace: 'normal', lineHeight: 1.35 },
  },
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
