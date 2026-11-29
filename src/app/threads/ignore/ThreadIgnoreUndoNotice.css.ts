import { style } from '@vanilla-extract/css';
import { config, toRem } from 'folds';
import { noticeCard } from '../../ui/noticeSlots.css';

export const Card = style({
  ...noticeCard,
  display: 'flex',
  alignItems: 'center',
  flexShrink: 0,
  gap: config.space.S200,
  maxInlineSize: toRem(440),
});

export const Message = style({
  flex: '1 1 auto',
  minInlineSize: 0,
  overflowWrap: 'anywhere',
});

export const Control = style({ flexShrink: 0 });
