import { keyframes, style } from '@vanilla-extract/css';
import { color, config, toRem } from 'folds';
import { motion } from '../ui/styles/Motion.css';
import { transition } from '../ui/styles/transition';
import { InlineBadge } from './agent-run/ModelBadge.css';
import { MessageBase, ReadingSenderLine } from './styles.css';

/** An agent reply's time: its start and duration, which unfolds its finish and exact duration. */
export const ReplyTime = style({
  display: 'inline-flex',
  alignItems: 'center',
  whiteSpace: 'nowrap',
  cursor: 'default',
  borderRadius: '4px',
});

export const ReadingPlainTime = style({
  gridArea: '1 / 2',
  display: 'flex',
  justifyContent: 'end',
  minInlineSize: 0,
  position: 'relative',
  insetBlockStart: toRem(2),
  selectors: {
    [`${ReadingSenderLine}:has(> ${InlineBadge}) &`]: {
      alignSelf: 'end',
      insetBlockStart: 0,
      lineHeight: config.lineHeight.T400,
    },
  },
});

/** Give the clock its full width before fitting the date into what's left. */
export const ReadingStamp = style({
  display: 'flex',
  alignItems: 'center',
  minInlineSize: 0,
  maxInlineSize: '100%',
});

export const ReadingDate = style({
  minInlineSize: 0,
  overflow: 'hidden',
  whiteSpace: 'nowrap',
  textOverflow: 'ellipsis',
  marginInlineEnd: toRem(4),
});

export const ReadingClock = style({ flexShrink: 0, whiteSpace: 'nowrap' });

/** The clock and duration stay one tappable time, aligned with the sender and model rows. */
export const ReadingReplyTime = style({
  display: 'grid',
  gridArea: '1 / 2 / span 2',
  gridTemplateRows: 'subgrid',
  alignSelf: 'stretch',
  minInlineSize: 0,
  lineHeight: toRem(12),
});

export const ReadingTimePart = style({
  display: 'flex',
  flexWrap: 'wrap',
  justifyContent: 'end',
  justifySelf: 'end',
  alignItems: 'center',
  minInlineSize: 0,
  maxInlineSize: '100%',
  alignSelf: 'start',
  selectors: {
    '&[data-reply-time-part="clock"]': { alignSelf: 'end', lineHeight: config.lineHeight.T400 },
  },
});

/**
 * A part of the time that unfolds while the pointer hovers the time, the keyboard focuses its
 * message row, or a tap opened it: its width grows from none to its text's (grid `0fr` to `1fr`)
 * as it fades in.
 */
export const Fold = style({
  display: 'inline-grid',
  gridTemplateColumns: '0fr',
  transition: transition(['grid-template-columns'], motion.duration.Slower),
  selectors: {
    [`${MessageBase}:focus-visible &, ${ReplyTime}[data-open] &`]: {
      gridTemplateColumns: '1fr',
    },
  },
  '@media': {
    '(hover: hover)': {
      selectors: { [`${ReplyTime}:hover &`]: { gridTemplateColumns: '1fr' } },
    },
  },
});

export const FoldText = style({
  overflow: 'hidden',
  minWidth: 0,
  whiteSpace: 'nowrap',
  overflowWrap: 'normal',
  opacity: 0,
  transition: transition(['opacity'], motion.duration.Slower),
  selectors: {
    [`${MessageBase}:focus-visible &, ${ReplyTime}[data-open] &`]: { opacity: 1 },
  },
  '@media': {
    '(hover: hover)': {
      selectors: { [`${ReplyTime}:hover &`]: { opacity: 1 } },
    },
  },
});

/** The parts of a streaming reply's time that run live. */
export const Live = style({ color: color.Success.Main });

const pulse = keyframes({ '50%': { opacity: 0.35 } });

/** The dot before a streaming reply's time; it pulses, except with reduced motion. */
export const Dot = style({
  inlineSize: '6px',
  blockSize: '6px',
  flexShrink: 0,
  borderRadius: '50%',
  marginInlineEnd: '5px',
  backgroundColor: color.Success.Main,
  animation: `${pulse} 1.4s ease-in-out infinite`,
  '@media': {
    '(prefers-reduced-motion: reduce)': { animation: 'none' },
  },
});
