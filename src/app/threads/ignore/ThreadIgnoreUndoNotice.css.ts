import { globalStyle, style } from '@vanilla-extract/css';
import { config, toRem } from 'folds';
import { noticeCard, noticeCardOnPage, noticeRowActions } from '../../ui/noticeSlots.css';

export const Card = style({
  ...noticeCard,
  ...noticeCardOnPage,
  display: 'flex',
  alignItems: 'center',
  gap: config.space.S200,
  maxInlineSize: toRem(640),
});

globalStyle(`${Card} > button`, noticeRowActions);

// Keep the message gap, but let the two native touch targets meet edge to edge.
globalStyle(`${Card} > button + button`, {
  '@media': { '(pointer: coarse)': { marginInlineStart: `calc(-1 * ${config.space.S200})` } },
});

export const Message = style({
  flex: '1 1 auto',
  minInlineSize: 0,
  overflowWrap: 'anywhere',
});

export const Control = style({ flexShrink: 0 });
