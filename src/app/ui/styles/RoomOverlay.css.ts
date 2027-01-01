import type { CSSProperties } from 'react';
import { createVar, fallbackVar, globalStyle, style } from '@vanilla-extract/css';
import { config } from 'folds';
import { TABLET_MAX_WIDTH } from '../../lib/screenBreakpoints';
import { Viewport } from '../InsetScrollbar.css';
import { glassFadeDown, glassFlat, glassFloating, glassSurface } from './Glass.css';
import { shortViewport } from './shortViewport';
import { crampedPhoneReply, phoneThreadReply } from './roomArea.css';
import {
  ROOM_AREA_ATTRIBUTE,
  ROOM_OVERVIEW_HEIGHT,
  ROOM_OVERVIEW_HEIGHT_FALLBACK,
  THREAD_HEADER_HEIGHT,
  TIMELINE_SELECTION_DRAG_ATTRIBUTE,
  UPLOAD_FOOTER_HEIGHT,
} from './threadHeaderInset';

// Measured once per layout change, shared by scroll padding and floating controls.
export const headerInset = 'var(--room-header-height, 0px)';
const physicalFooterInset = 'var(--room-footer-height, 0px)';
const aboveUploadStack = (otherwise: string) => `var(${UPLOAD_FOOTER_HEIGHT}, ${otherwise})`;
export const footerInset = aboveUploadStack(physicalFooterInset);
// Jump normally shares the dock's row, but must clear the dock whenever uploads float above it.
export const jumpInset = aboveUploadStack(`var(--room-composer-height, ${physicalFooterInset})`);
// Width of the centered Jump to Latest column in `DockRow` when sharing the dock row.
export const jumpLane = createVar();
export const overviewInset = `var(${ROOM_OVERVIEW_HEIGHT}, var(${ROOM_OVERVIEW_HEIGHT_FALLBACK}, 0px))`;
/**
 * For the container of rows or cards, which reads no inset. The room or All Threads page sets the
 * overview inset for its whole view. Stop both inherited properties here so changes to either
 * do not restyle each row and card below. A new reader of the inset must not render inside the
 * Compact card list or the room's virtual inner list, where it would read this constant
 * (RoomOverlay.readers.test.ts lists the readers).
 */
export const overviewInsetStop = {
  [ROOM_OVERVIEW_HEIGHT]: '0px',
  [ROOM_OVERVIEW_HEIGHT_FALLBACK]: '0px',
} as CSSProperties;
export const topInset = `calc(${headerInset} + ${overviewInset})`;
export const controlsTopInset = `calc(${topInset} + var(${THREAD_HEADER_HEIGHT}, 0px))`;

// The header's row and what plugins show under it share one surface: the frosted flat chrome the
// conversation scrolls under.
export const Header = style([
  glassSurface({ level: 'panel', variant: 'Surface' }),
  glassFlat,
  glassFloating,
  { position: 'absolute', inset: '0 0 auto', zIndex: 6 },
]);
// The thread banner offers Back when the room header yields its space.
// Keep the legacy short-viewport fallback even without the cramped reply marker.
export const HeaderInThread = style({ '@media': { [shortViewport]: { display: 'none' } } });
globalStyle(
  `[${ROOM_AREA_ATTRIBUTE}]:has(> ${phoneThreadReply}) > ${HeaderInThread}`,
  crampedPhoneReply({ display: 'none' })
);
const normalComposerGap = config.space.S300;
const composerGutterVar = createVar();
export const composerGutter = fallbackVar(composerGutterVar, config.space.S400);
// One vertical gap between visible composer surfaces, independent of gutters and safe areas.
export const composerStackGap = config.space.S200;
// Share the footer's usual bottom gap on desktop; keep wider gutters on narrow or touch screens.
export const ComposerInsets = style({
  '@media': {
    [`(width > ${TABLET_MAX_WIDTH}px) and (pointer: fine)`]: {
      vars: { [composerGutterVar]: normalComposerGap },
    },
  },
});
// The gap the footer keeps below the composer: 12 px, 8 px on a phone and on a short screen.
const footerGap = createVar();
// Of the bottom safe area of an iPhone or iPad, what the composer keeps below it: the home
// indicator's 13 px and a pixel.
const homeIndicatorClearance = '14px';
// The footer ends above the bottom safe area, which holds system buttons on Android. Over an
// iPhone's or iPad's home indicator, the composer reaches into it instead, down to 14 px above the
// screen's edge, so it sits low without meeting the indicator. It normally shares the z-index of
// the dock and comes after it, so composer popups cover the folded dock. The conversation scrolls
// on beneath it and its gap: only its children take clicks.
export const Footer = style({
  vars: { [footerGap]: normalComposerGap },
  position: 'absolute',
  inset: 'auto 0 0',
  zIndex: 5,
  pointerEvents: 'none',
  paddingBottom: `max(${footerGap}, env(safe-area-inset-bottom, 0px))`,
  // Only iOS WebKit has the property.
  '@supports': {
    '(-webkit-touch-callout: none)': {
      paddingBottom: `max(${footerGap}, min(env(safe-area-inset-bottom, 0px), ${homeIndicatorClearance}))`,
    },
  },
  '@media': { [shortViewport]: { vars: { [footerGap]: config.space.S200 } } },
});
export const FooterOnPhone = style({ vars: { [footerGap]: config.space.S200 } });
globalStyle(`${Footer} > *`, { pointerEvents: 'auto' });
// With jobs listed, the header (6) stays above the dock (5), which covers the footer (4).
// The footer stays above the scrollbars, minimap and thread header (3).
globalStyle(`[data-room-dock="true"]:has([data-jobs-bar="expanded"]) ~ ${Footer}`, { zIndex: 4 });
// The dock's row: the typing strip and the background jobs bar (`DockBars`) and, at its end,
// who has read the latest message. Only the strip, the bar and the names take clicks, so the
// timeline beside them stays usable.
export const DockRow = style({
  display: 'flex',
  alignItems: 'end',
  columnGap: config.space.S300,
  paddingInline: composerGutter,
  pointerEvents: 'none',
});
// The typing strip and the background jobs bar share a line when the conversation is wide
// enough: the strip first, as wide as its text, the bar taking the rest. Too narrow for both,
// the bar wraps above the strip, and each spans the line.
export const DockBars = style({
  position: 'relative',
  display: 'flex',
  flex: '1 1 auto',
  flexWrap: 'wrap-reverse',
  alignItems: 'end',
  columnGap: config.space.S300,
  minWidth: 0,
  pointerEvents: 'none',
});
globalStyle(`${DockBars} > *`, { pointerEvents: 'auto' });
export const overviewZIndex = 5;
export const Overview = style([
  glassFadeDown,
  {
    position: 'absolute',
    insetInline: 0,
    top: headerInset,
    // Holds the fade behind the bar but above the timeline.
    zIndex: overviewZIndex,
    display: 'flow-root',
    // An inline popover can reach the floating composer on a short viewport.
    selectors: { '&:has([data-toolbar-popover])': { zIndex: overviewZIndex + 1 } },
  },
]);
export const ScrollViewport = style([
  Viewport,
  {
    scrollPaddingTop: topInset,
    scrollPaddingBottom: footerInset,
  },
]);
export const Scroll = style([
  ScrollViewport,
  {
    overflowAnchor: 'none',
    selectors: {
      // Chromium uses scroll padding for native selection autoscroll. Rows beside a dock pill
      // are still readable; only start native scrolling at the composer while selecting.
      [`&[${TIMELINE_SELECTION_DRAG_ATTRIBUTE}]`]: {
        scrollPaddingBottom: `var(--room-composer-height, ${physicalFooterInset})`,
      },
    },
  },
]);
export const Scrollbar = style({ top: controlsTopInset, bottom: footerInset, zIndex: 3 });
