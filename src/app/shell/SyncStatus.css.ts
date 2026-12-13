import { keyframes, style } from '@vanilla-extract/css';
import { color, config, toRem } from 'folds';
import { noticeMotionFromAbove } from '../ui/noticeMotion.css';
import { motion } from '../ui/styles/Motion.css';

// What is read out, where nothing makes it inert, even when only a line is shown.
export const Announcement = style({
  position: 'absolute',
  inlineSize: 1,
  blockSize: 1,
  margin: -1,
  padding: 0,
  overflow: 'hidden',
  clipPath: 'inset(50%)',
  whiteSpace: 'nowrap',
  border: 0,
});

// A one-line pill in the page's notice place, under a new version notice there. It says how the
// connection is and offers nothing, so clicks pass through it to what it covers.
export const Pill = style({
  ...noticeMotionFromAbove,
  // Below a new version notice in the same place: the pill, which takes no taps, is the one that
  // moves when the other comes or goes.
  order: 1,
  // A phone's place has no height of its own: the pill keeps the height of its text, also wrapped.
  flexShrink: 0,
  minBlockSize: toRem(32),
  display: 'inline-flex',
  alignItems: 'center',
  alignSelf: 'center',
  gap: config.space.S200,
  maxInlineSize: '100%',
  paddingBlock: config.space.S100,
  paddingInline: config.space.S300,
  borderRadius: config.radii.Pill,
  pointerEvents: 'none',
});

export const PillText = style({ minInlineSize: 0, overflowWrap: 'anywhere' });

const fadeIn = keyframes({ from: { opacity: 0 } });
const fadeOut = keyframes({ to: { opacity: 0 } });
const sweep = keyframes({
  from: { transform: 'translateX(-200%)' },
  to: { transform: 'translateX(200%)' },
});

// The phone slot hangs S200 below the seam; go back to it without joining the stack of notices.
export const Progress = style({
  position: 'absolute',
  insetInline: 0,
  insetBlockStart: `calc(-1 * ${config.space.S200})`,
  blockSize: toRem(2),
  overflow: 'hidden',
  pointerEvents: 'none',
  backgroundColor: color.Surface.ContainerLine,
  animation: `${fadeIn} ${motion.duration.Normal} ${motion.easing.Decelerate}`,
  selectors: {
    ...noticeMotionFromAbove.selectors,
    '&[data-leaving]': {
      animation: `${fadeOut} ${motion.duration.Normal} ${motion.easing.Accelerate} forwards`,
    },
  },
  '::after': {
    content: '""',
    display: 'block',
    inlineSize: '33.333%',
    blockSize: '100%',
    marginInline: 'auto',
    backgroundColor: color.Primary.Main,
    animation: `${sweep} 1.4s ${motion.easing.Linear} infinite`,
  },
  '@media': {
    '(prefers-reduced-motion: reduce)': { '::after': { animation: 'none' } },
    '(forced-colors: active)': {
      forcedColorAdjust: 'none',
      backgroundColor: 'Canvas',
      '::after': { backgroundColor: 'Highlight' },
    },
  },
});
