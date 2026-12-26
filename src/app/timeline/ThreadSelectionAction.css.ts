import { globalStyle, style } from '@vanilla-extract/css';
import { config } from 'folds';
import * as overlay from '../ui/styles/RoomOverlay.css';
import { MIN_TARGET } from '../ui/styles/touchTarget';
import { CollapsibleStickyFooter } from './CollapsibleMessage.css';
import { FloatingAction } from './RoomTimeline.css';

// Reserve Jump's highest lane, even when Jump is hidden or shares the dock row.
const lane = `calc(${overlay.footerInset} + ${config.space.S400} + max(${MIN_TARGET}, 2.5rem) + ${config.space.S200})`;

export const Docked = style({
  position: 'absolute',
  // Below TimelineFloat and the rest of the conversation chrome.
  zIndex: 1,
  pointerEvents: 'none',
  display: 'grid',
  justifyItems: 'center',
  insetInline: 0,
  // In a cramped pane the thread banner can overlap Ask, but keeps tap priority.
  insetBlock: `min(${overlay.controlsTopInset}, max(${overlay.headerInset}, 100% - ${overlay.footerInset} - ${MIN_TARGET})) 0`,
  paddingInline: overlay.composerGutter,
  paddingBlockStart: `max(0px, calc((${MIN_TARGET} - 1.5rem) / 2))`,
  // Squeeze the reserved lane before pushing the button above the pane.
  gridTemplateRows: `1fr auto minmax(0, ${lane})`,
});

// The viewport immediately before Ask owns these sticky pills, not a neighboring thread.
globalStyle(`:has(+ ${Docked}) > ${overlay.Scroll} ${CollapsibleStickyFooter}`, {
  visibility: 'hidden',
});

export const Action = style([
  FloatingAction,
  {
    gridRow: 2,
    selectors: { '&&&': { whiteSpace: 'normal', overflowWrap: 'anywhere', textAlign: 'start' } },
  },
]);
