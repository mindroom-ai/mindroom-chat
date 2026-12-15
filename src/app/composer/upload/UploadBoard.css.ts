import { globalStyle, style } from '@vanilla-extract/css';
import { DefaultReset, color, config } from 'folds';
import { glassFloating, glassSurface } from '../../ui/styles/Glass.css';
import { controlsTopInset, headerInset } from '../../ui/styles/RoomOverlay.css';
import { LATEST_ROW_HEIGHT } from '../../ui/styles/threadHeaderInset';

// Upload panels float above the composer. Their shared anchor takes no clicks, so the
// timeline under the empty area stays usable; only the cards themselves take them.
export const UploadBoardBase = style([
  DefaultReset,
  { pointerEvents: 'none', position: 'relative' },
]);

// In a room view the dock of the typing strip, background jobs and approvals floats between the
// timeline and the composer; its height is the footer inset minus the composer's
// (ConversationLayout). The panels rise above the dock without covering its controls.
const physicalFooter = 'var(--room-footer-height, 0px)';
const dockHeight = `calc(${physicalFooter} - var(--room-composer-height, 0px))`;
const panelGutter = config.space.S200;
export const boardHeaderHeight = '2.5rem'; // Folds size-400 Header
const roomAboveDock = `calc(100cqh - ${headerInset} - ${physicalFooter})`;
// Leave space for the latest row or the Jump target, whichever needs more room, plus the end gap.
const timelineBand = `calc(max(44px, 3rem, var(${LATEST_ROW_HEIGHT}, 0px)) + ${config.space.S400})`;
const stackWithTimeline = `calc(100cqh - ${controlsTopInset} - ${physicalFooter} - ${timelineBand})`;
// Even when the chrome leaves very little room, keep a scrollport for the file controls.
const stackControls = `calc(${boardHeaderHeight} + 2 * ${panelGutter})`;

/** Stacks the panels at the inline end above the dock, clear of the room header. */
export const UploadBoardContainer = style([
  DefaultReset,
  {
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'flex-end',
    gap: panelGutter,
    position: 'absolute',
    bottom: dockHeight,
    // Leave room for the cards' shadows without moving them out of line with the composer.
    insetInline: `calc(-1 * ${panelGutter})`,
    padding: panelGutter,
    boxSizing: 'border-box',
    // Keep the observer's target mounted without reserving space for an empty stack.
    selectors: { '&:empty': { display: 'none' } },
    // The room's size container shrinks with the keyboard even when the layout viewport doesn't.
    maxHeight: `min(calc(50dvh + 2 * ${panelGutter}), ${roomAboveDock}, max(${stackControls}, ${stackWithTimeline}))`,
    // The lists shrink first. Scroll the stack only when even the controls don't fit.
    overflowX: 'hidden',
    overflowY: 'auto',
    overscrollBehaviorY: 'contain',
  },
]);

export const UploadBoard = style([
  DefaultReset,
  glassSurface({ level: 'overlay', variant: 'Surface' }),
  glassFloating,
  {
    width: '100%',
    // As wide as a folds dialog (size.DialogWidth, 23.75rem); at most half the viewport tall,
    // so the newest messages stay visible above it while files upload.
    maxWidth: config.size.DialogWidth,
    maxHeight: '50vh',
    minHeight: 0,
    display: 'flex',
    borderRadius: config.radii.R400,
    flexFlow: 'column',
    overflow: 'hidden',
    color: color.Surface.OnContainer,
    // The anchor passes clicks through; the panel takes them again.
    pointerEvents: 'auto',
  },
]);

const floatingBoard = `${UploadBoardContainer} > ${UploadBoard}`;

globalStyle(floatingBoard, { minBlockSize: boardHeaderHeight });

/** In-flow variant above composers without a timeline (Home): full width, spaced above the field. */
export const UploadBoardInline = style({
  maxWidth: 'none',
  width: '100%',
  marginBlockEnd: config.space.S200,
});

/** The header row: the file count toggle on the start side, Remove All at the end. */
export const UploadBoardHeaderContent = style({
  minWidth: 0,
  height: '100%',
  gap: config.space.S200,
  paddingInline: config.space.S300,
});

/** The file cards; this part scrolls when the board reaches its height limit. */
export const UploadBoardContent = style({
  minHeight: 0,
  flexGrow: 1,
  padding: `0 ${config.space.S300} ${config.space.S300}`,
  overflowY: 'auto',
  display: 'flex',
  flexDirection: 'column',
  gap: config.space.S200,
});

// An expanded board must keep enough of its list scrollport for the file name and actions.
// If that minimum won't fit, the floating stack scrolls instead of clipping the list.
globalStyle(`${floatingBoard}:has(> ${UploadBoardContent})`, {
  minBlockSize: `calc(${boardHeaderHeight} + 3rem)`,
});

// Give any remaining shrinkage to the list viewport, not to the individual file cards.
globalStyle(`${floatingBoard} > ${UploadBoardContent} > *`, { flexShrink: 0 });
