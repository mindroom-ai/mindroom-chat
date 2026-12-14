import { globalStyle, style } from '@vanilla-extract/css';
import { color, toRem } from 'folds';

/**
 * The timestamp wrapper of an agent reply. With a hovering pointer, clicking the time opens the
 * reply details, so it gets the pointer cursor and highlights in the primary colour on hover.
 */
export const AiRunDetailsTarget = style({});
globalStyle(`${AiRunDetailsTarget} time`, {
  '@media': { '(hover: hover)': { cursor: 'pointer' } },
});
globalStyle(`${AiRunDetailsTarget} time:hover`, {
  '@media': { '(hover: hover)': { color: color.Primary.Main, opacity: 1 } },
});

export const ReplyStatsDialog = style({
  display: 'flex',
  flexDirection: 'column',
  inlineSize: `min(${toRem(416)}, calc(100dvi - 24px))`,
  maxBlockSize: 'min(85dvb, calc(100dvb - 24px))',
  overflow: 'hidden',
});

export const ReplyStatsTitle = style({
  minInlineSize: 0,
  overflowWrap: 'anywhere',
});
globalStyle(`${ReplyStatsTitle} > svg`, { color: color.Primary.Main, flexShrink: 0 });
