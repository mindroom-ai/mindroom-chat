import { globalStyle, style } from '@vanilla-extract/css';
import { config } from 'folds';
import { Bar, Listed } from '../background-jobs/BackgroundJobsBar.css';
import { CollapsibleStickyFooter } from '../timeline/CollapsibleMessage.css';
import { JumpToLatestFloat } from '../timeline/RoomTimeline.css';
import { Following } from '../timeline/RoomViewFollowing.css';
import { Action as AskAction, Docked as DockedAsk } from '../timeline/ThreadSelectionAction.css';
import { TypingStrip } from '../timeline/typing/RoomViewTyping.css';
import {
  DockBars,
  DockRow,
  composerGutter,
  footerInset,
  jumpInset,
  jumpLane,
} from '../ui/styles/RoomOverlay.css';
import { compactJumpArea, roomArea, shortRoomArea } from '../ui/styles/roomArea.css';
import { shortViewport } from '../ui/styles/shortViewport';
import { globalTouchTarget, MIN_TARGET } from '../ui/styles/touchTarget';

export const RoomArea = style({ containerName: roomArea, containerType: 'size' });

// Shorter than the header, the composer and a couple of rows together (a phone held sideways with
// its keyboard up), the area gives the header's place to the conversation and the composer; the
// header returns with the height.
export const HeaderInShortArea = style({
  '@container': { [shortRoomArea]: { display: 'none' } },
});

// Share the row with the standalone button, not the button stacked with a reply notice.
const sharedDock = `${RoomArea}:has(${JumpToLatestFloat}[data-jump-to-latest]):not(:has([data-jobs-bar], [data-approvals-bar]))`;
// Hold the 44 px touch target at low Page Zoom and the whole button at high Page Zoom.
const compactJumpLane = 'max(44px, 2rem)';
globalStyle(`${sharedDock} ${DockRow}`, {
  vars: { [jumpLane]: '11rem' },
  display: 'grid',
  gridTemplateColumns: `minmax(0, 1fr) ${jumpLane} minmax(0, 1fr)`,
  alignItems: 'end',
  columnGap: config.space.S300,
  '@container': {
    [compactJumpArea]: {
      vars: { [jumpLane]: compactJumpLane },
      '@media': {
        '(pointer: coarse)': {
          // The dismiss button's 44 px hit area reaches past a lane-filling strip at low zoom.
          columnGap: `max(${config.space.S300}, calc(22px - 0.75rem))`,
        },
      },
    },
  },
});
globalStyle(`${sharedDock} ${DockBars}`, {
  gridColumn: '1',
  minWidth: 0,
});
globalStyle(`${sharedDock} ${Following}`, {
  gridColumn: '3',
  justifySelf: 'end',
  maxInlineSize: '100%',
  marginInlineStart: 0,
});

// With no visible Following, give its space to typing even before anyone starts typing.
const trailingGrid = { gridTemplateColumns: `minmax(0, 1fr) ${jumpLane}` };
const trailingFloat = {
  insetInlineStart: 'auto',
  insetInlineEnd: composerGutter,
  marginInline: 0,
  inlineSize: compactJumpLane,
  justifyContent: 'center',
} as const;
// Only the trailing arrow shares inline-end with sticky Show less.
// Leave a gap on each side of the full jump lane, including its coarse hit area at low zoom.
const trailingStickyFooter = {
  bottom: `max(${footerInset} + ${config.space.S200}, ${jumpInset} + ${compactJumpLane} + ${config.space.S200} * 2)`,
};
const withoutFollowing = `${sharedDock}:not(:has([data-room-following]))`;
globalStyle(`${withoutFollowing} ${DockRow}`, {
  '@container': { [compactJumpArea]: trailingGrid },
});
globalStyle(`${withoutFollowing} ${JumpToLatestFloat}`, {
  '@container': { [compactJumpArea]: trailingFloat },
});
globalStyle(`${withoutFollowing} ${CollapsibleStickyFooter}`, {
  '@container': { [compactJumpArea]: trailingStickyFooter },
});
const withFollowing = `${sharedDock}:has([data-room-following])`;
globalStyle(`${withFollowing} ${DockRow}`, {
  '@container': { [compactJumpArea]: { '@media': { [shortViewport]: trailingGrid } } },
});
globalStyle(`${withFollowing} ${JumpToLatestFloat}`, {
  '@container': { [compactJumpArea]: { '@media': { [shortViewport]: trailingFloat } } },
});
globalStyle(`${withFollowing} ${CollapsibleStickyFooter}`, {
  '@container': { [compactJumpArea]: { '@media': { [shortViewport]: trailingStickyFooter } } },
});

// Full-width dock bars (background jobs or thread approvals) keep DockRow full width and lift
// Jump to Latest above the dock.
const blockedDock = `${RoomArea}:has([data-jobs-bar], [data-approvals-bar])`;
globalStyle(`${blockedDock} [data-jump-to-latest]`, {
  bottom: `calc(${footerInset} + ${config.space.S400})`,
  maxWidth: `calc(100% - ${config.space.S400} * 2)`,
});

// Keep Ask clear of Jump's full hit area. The full-width bars raise Jump from the footer instead.
const jumpShown = ':has([data-jump-to-latest]:not([data-defer-jump-to-latest]))';
const askGap = `max(${config.space.S200}, ${MIN_TARGET} / 2 - 1rem)`;
const stackAsk = (
  inset: string,
  gap: string = config.space.S400,
  lane = `max(${MIN_TARGET}, 2.5rem)`
) => ({
  insetBlockEnd: `max(${footerInset} + ${askGap}, ${inset} + ${gap} + ${lane} + ${askGap})`,
});
globalStyle(`${RoomArea}${jumpShown} ${DockedAsk}`, {
  ...stackAsk(jumpInset),
  '@container': { [compactJumpArea]: stackAsk(jumpInset, askGap, compactJumpLane) },
});
globalStyle(`${blockedDock}${jumpShown} ${DockedAsk}`, stackAsk(footerInset));
globalTouchTarget(`${RoomArea}${jumpShown} ${AskAction}`, '16px');

// When the compact arrow moves to the end, Ask uses the remaining width on the same row.
const trailingAsk = {
  insetBlockEnd: `calc(${footerInset} + ${askGap})`,
  insetInlineEnd: `calc(${composerGutter} + ${compactJumpLane} + ${config.space.S200})`,
};
globalStyle(`${withoutFollowing}${jumpShown} ${DockedAsk}`, {
  '@container': { [compactJumpArea]: trailingAsk },
});
globalStyle(`${withFollowing}${jumpShown} ${DockedAsk}`, {
  '@container': { [compactJumpArea]: { '@media': { [shortViewport]: trailingAsk } } },
});

globalStyle(`${DockBars}:has([data-jobs-bar]) > ${TypingStrip}`, {
  '@container': { [compactJumpArea]: { display: 'none' } },
});

// A typing strip that holds the keyboard keeps listed jobs beside it, so its button stays in sight.
globalStyle(`${DockBars}:has(> ${TypingStrip}:focus-within) > ${Listed} > ${Bar}`, {
  position: 'relative',
});
