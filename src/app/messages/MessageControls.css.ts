import { globalStyle, style } from '@vanilla-extract/css';
import { color, toRem } from 'folds';

/**
 * The timestamp wrapper of an agent reply. With a hovering pointer, clicking the time opens the
 * reply stats, so it gets the pointer cursor and highlights in the primary colour on hover.
 */
export const AiRunDetailsTarget = style({});
globalStyle(`${AiRunDetailsTarget} time`, {
  '@media': { '(hover: hover)': { cursor: 'pointer' } },
});
globalStyle(`${AiRunDetailsTarget} time:hover`, {
  '@media': { '(hover: hover)': { color: color.Primary.Main, opacity: 1 } },
});

const appHeight = 'var(--app-height, 100dvb)';
const blockGutter = 'max(12px, env(safe-area-inset-bottom, 0px))';
const safeHeight = `max(0px, calc(${appHeight} - var(--app-inset-top, 0px) - 2 * ${blockGutter}))`;

export const ReplyStatsDialog = style({
  display: 'flex',
  flexDirection: 'column',
  maxBlockSize: `min(85dvb, ${safeHeight})`,
  overflow: 'hidden',
  selectors: {
    '&&': {
      inlineSize: `min(${toRem(416)}, calc(100dvi - 24px))`,
      maxInlineSize: 'none',
    },
  },
  '@media': { '(max-width: 600px), (pointer: coarse)': { maxBlockSize: safeHeight } },
});

export const ReplyStatsTitle = style({
  minInlineSize: 0,
  overflowWrap: 'anywhere',
});
globalStyle(`${ReplyStatsTitle} > svg`, { color: color.Primary.Main, flexShrink: 0 });
