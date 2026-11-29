import { globalStyle, keyframes } from '@vanilla-extract/css';
import { motion } from '../styles/Motion.css';

export const PANEL_MOTION_MS = 220;
export const PANEL_MOTION_EASING = motion.easing.Standard;
const timing = `${PANEL_MOTION_MS}ms ${PANEL_MOTION_EASING}`;
const reducedMotion = '(prefers-reduced-motion: reduce)';
const from = {
  width: 'var(--mr-panel-from-width)',
  marginInlineStart: 'var(--mr-panel-from-margin)',
};

// Leave the last enter keyframe implicit: the panel's styled size can change as it enters.
export const panelEnter = keyframes({ from });
export const panelExit = keyframes({
  from,
  to: { width: 'var(--mr-panel-to-width)', marginInlineStart: 'var(--mr-panel-to-margin)' },
});

globalStyle('[data-panel-motion="enter"]', {
  animation: `${panelEnter} ${timing}`,
  '@media': { [reducedMotion]: { animation: 'none' } },
});
globalStyle('[data-panel-motion="exit"]', {
  animation: `${panelExit} ${timing} forwards`,
  '@media': { [reducedMotion]: { animation: 'none' } },
});
