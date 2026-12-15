import { globalStyle, style } from '@vanilla-extract/css';
import { config } from 'folds';
import { Bar, Listed } from '../background-jobs/BackgroundJobsBar.css';
import { JumpToLatestFloat } from '../timeline/RoomTimeline.css';
import { Following } from '../timeline/RoomViewFollowing.css';
import { TypingStrip } from '../timeline/typing/RoomViewTyping.css';
import {
  desktopCardComposerGutter,
  DockBars,
  DockRow,
  Footer,
  footerInset,
  jumpLane,
} from '../ui/styles/RoomOverlay.css';
import { compactJumpArea, roomArea, shortRoomArea } from '../ui/styles/roomArea.css';
import { shortViewport } from '../ui/styles/shortViewport';

export const RoomArea = style({ containerName: roomArea, containerType: 'size' });
globalStyle(
  `${RoomArea}:has([data-compact-room-view]) :is(${Footer}, ${DockRow})`,
  desktopCardComposerGutter
);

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
  insetInlineEnd: config.space.S400,
  marginInline: 0,
  inlineSize: compactJumpLane,
  justifyContent: 'center',
} as const;
const withoutFollowing = `${sharedDock}:not(:has([data-room-following]))`;
globalStyle(`${withoutFollowing} ${DockRow}`, {
  '@container': { [compactJumpArea]: trailingGrid },
});
globalStyle(`${withoutFollowing} ${JumpToLatestFloat}`, {
  '@container': { [compactJumpArea]: trailingFloat },
});
const withFollowing = `${sharedDock}:has([data-room-following])`;
globalStyle(`${withFollowing} ${DockRow}`, {
  '@container': { [compactJumpArea]: { '@media': { [shortViewport]: trailingGrid } } },
});
globalStyle(`${withFollowing} ${JumpToLatestFloat}`, {
  '@container': { [compactJumpArea]: { '@media': { [shortViewport]: trailingFloat } } },
});

// Full-width dock bars (background jobs or thread approvals) keep DockRow full width and lift
// Jump to Latest above the dock.
const blockedDock = `${RoomArea}:has([data-jobs-bar], [data-approvals-bar])`;
globalStyle(`${blockedDock} [data-jump-to-latest]`, {
  bottom: `calc(${footerInset} + ${config.space.S400})`,
  maxWidth: `calc(100% - ${config.space.S400} * 2)`,
});

globalStyle(`${DockBars}:has([data-jobs-bar]) > ${TypingStrip}`, {
  '@container': { [compactJumpArea]: { display: 'none' } },
});

// A typing strip that holds the keyboard keeps listed jobs beside it, so its button stays in sight.
globalStyle(`${DockBars}:has(> ${TypingStrip}:focus-within) > ${Listed} > ${Bar}`, {
  position: 'relative',
});
