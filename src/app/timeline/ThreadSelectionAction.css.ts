import { style } from '@vanilla-extract/css';
import { config } from 'folds';
import { composerGutter, footerInset } from '../ui/styles/RoomOverlay.css';
import { MIN_TARGET } from '../ui/styles/touchTarget';
import { FloatingAction } from './RoomTimeline.css';

export const Docked = style({
  position: 'absolute',
  zIndex: 6,
  pointerEvents: 'none',
  display: 'flex',
  justifyContent: 'center',
  insetInline: 0,
  paddingInline: composerGutter,
  // Reserve Jump's highest lane, even when Jump is hidden or shares the dock row.
  insetBlockEnd: `calc(${footerInset} + ${config.space.S400} + max(${MIN_TARGET}, 2.5rem) + ${config.space.S200})`,
});

export const Action = style([
  FloatingAction,
  { selectors: { '&&&': { whiteSpace: 'normal', overflowWrap: 'anywhere', textAlign: 'start' } } },
]);
