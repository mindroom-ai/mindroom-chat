import { keyframes, style } from '@vanilla-extract/css';
import { color } from 'folds';

const countdown = keyframes({
  from: { transform: 'scaleX(1)' },
  to: { transform: 'scaleX(0)' },
});

export const CountdownTrack = style({
  backgroundColor: color.Primary.Main,
  blockSize: '2px',
  insetBlockStart: 0,
  insetInline: 0,
  pointerEvents: 'none',
  position: 'absolute',
  transformOrigin: '0% 50%',
  selectors: { '[dir="rtl"] &': { transformOrigin: '100% 50%' } },
  '@media': {
    '(prefers-reduced-motion: no-preference)': {
      animationFillMode: 'forwards',
      animationName: countdown,
      animationTimingFunction: 'linear',
    },
  },
});
