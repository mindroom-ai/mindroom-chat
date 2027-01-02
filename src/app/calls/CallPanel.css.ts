import {
  createContainer,
  globalStyle,
  keyframes,
  style,
  type StyleRule,
} from '@vanilla-extract/css';
import { color, config, toRem } from 'folds';
import { glassSurface } from '../ui/styles/Glass.css';
import { Header as SidePanelHeader, Panel as SidePanelPanel } from '../ui/panels/SidePanel.css';
import { SIDE_MIN_WIDTH } from './window/transcriptLayout';

const { space, radii, borderWidth } = config;
const callPanel = createContainer();
const COMPACT_CALL = `${callPanel} (width < ${SIDE_MIN_WIDTH}px)`;

/** Children in a line or a column, `gap` apart. */
const lined = (flexDirection: 'row' | 'column', gap: string, rest: StyleRule = {}): StyleRule => ({
  display: 'flex',
  flexDirection,
  gap,
  ...rest,
});

/** A box in the colors of one folds group: its container fill and the text on it. */
const tinted = (group: { Container: string; OnContainer: string }): StyleRule => ({
  background: group.Container,
  color: group.OnContainer,
});

/** A hairline of the panel's line color, for the edge it is put on. */
const hairline = `${borderWidth.B300} solid ${color.Surface.ContainerLine}`;

// It fills its column, and the room's width on phones, where it covers the conversation.
export const Panel = style([
  SidePanelPanel,
  { flexGrow: 1, containerType: 'inline-size', containerName: callPanel },
]);

// The title bar answers its own width: one too narrow for a readable title beside all five buttons
// (176 px with their gaps) drops the speaker switch first.
const titleBar = createContainer();
const TITLE_BAR_CROWDED = `${titleBar} (max-width: 280px)`;

export const Header = style([
  SidePanelHeader,
  { containerType: 'inline-size', containerName: titleBar },
]);

// The window's corner grips reach 10 px in for a mouse and 18 px for a finger
// (FloatingCallWindow.css.ts); the end button of the title bar and the bar keeps clear of them.
const clearOfGrips: StyleRule = {
  paddingInlineEnd: space.S300,
  '@media': { '(pointer: coarse)': { paddingInlineEnd: space.S500 } },
};

export const WindowHeader = style(clearOfGrips);

export const HeaderTitle = style(lined('column', '0', { minWidth: 0, flex: '1 1 5rem' }));

export const HeaderButtons = style(
  lined('row', space.S100, { flexShrink: 0, alignItems: 'center' })
);

export const SpeakerSwitch = style({ '@container': { [TITLE_BAR_CROWDED]: { display: 'none' } } });

// The minimized window: the others' faces, the title and status, the microphone and leave, Expand
// and Close on one line that moves the window as the title bar does; once the call is over, its
// Close (Dismiss) and Expand. Its end keeps clear of the window's resize grips, as the title
// bar's does.
export const Bar = style([
  lined('row', space.S200, { alignItems: 'center', paddingInlineStart: space.S300 }),
  clearOfGrips,
  { flex: '1 1 auto', minWidth: 0 },
]);

export const BarFaces = style(
  lined('row', space.S100, { flexShrink: 0, margin: 0, padding: 0, listStyle: 'none' })
);

// The source replaces the faces so it survives truncation of the descriptive status line.
export const BarVisualSource = style({
  flexShrink: 0,
  maxInlineSize: '30%',
  overflowWrap: 'anywhere',
});

// Round like the avatar it holds, and ringed in the call's green while its person talks, as on
// the stage.
const talking = { boxShadow: `0 0 0 ${toRem(2)} ${color.Success.Main}` };
export const BarFace = style({
  display: 'flex',
  selectors: { '&[data-speaking="true"]': talking },
  borderRadius: '50%',
});

export const callBody = createContainer();

export const Body = style(
  lined('column', space.S300, {
    flex: '1 1 auto',
    minHeight: 0,
    overflowY: 'auto',
    padding: space.S300,
    selectors: {
      '&[tabindex="0"]:focus-visible': {
        outline: `${toRem(2)} solid ${color.Primary.Main}`,
        outlineOffset: toRem(-2),
      },
      '&:has(> [data-call-transcript-layout="subtitle"] [data-call-stage="voice"])': {
        containerType: 'size',
        containerName: callBody,
        // In a short voice-only body, give the face and subtitle the vertical padding back.
        // The split restores the usual margin when there is room for its overlay.
        paddingBlock: 0,
        minBlockSize: `calc(2 * ${space.S300})`,
      },
    },
  })
);

export const VisualShareNotice = style(
  lined('row', space.S300, {
    alignItems: 'center',
    justifyContent: 'space-between',
    padding: space.S300,
    borderRadius: radii.R400,
    border: hairline,
  })
);
// The fallback stays present until the call chrome actually offers its own visible Stop.
globalStyle(`body:has([data-call-visual-controls]) ${VisualShareNotice}`, { display: 'none' });

export const CameraPreview = style({
  display: 'block',
  inlineSize: toRem(112),
  aspectRatio: '4 / 3',
  objectFit: 'contain',
  borderRadius: radii.R300,
  backgroundColor: color.SurfaceVariant.Container,
});

export const CameraPreviewGroup = style({});
export const FlipCamera = style({});

// Keep the live notice and Flip beside the preview rather than taking a row from the stage.
export const FloatingCameraShare = style(
  lined('column', space.S300, {
    '@container': {
      [COMPACT_CALL]: {
        selectors: {
          [`&:has(> ${CameraPreviewGroup})`]: {
            display: 'grid',
            gridTemplateAreas: '"notice preview" "flip preview"',
            gridTemplateColumns: `minmax(0, 1fr) min(${toRem(96)}, 35%)`,
            columnGap: space.S200,
            rowGap: 0,
            alignItems: 'center',
          },
        },
      },
    },
  })
);

globalStyle(`${FloatingCameraShare} ${CameraPreviewGroup}`, {
  '@container': { [COMPACT_CALL]: { display: 'contents' } },
});
globalStyle(`${FloatingCameraShare} ${CameraPreview}`, {
  '@container': { [COMPACT_CALL]: { gridArea: 'preview', inlineSize: '100%' } },
});

const speakingPulse = keyframes({
  from: { boxShadow: `0 0 0 0 ${color.Success.Main}` },
  '70%': { boxShadow: `0 0 0 ${toRem(6)} transparent` },
  to: { boxShadow: '0 0 0 0 transparent' },
});

const ring = (width: string, ringColor: string): StyleRule => ({
  outline: `${width} solid ${ringColor}`,
  outlineOffset: `calc(-1 * ${width})`,
});

// A 4:3 card with the picture in its middle; it rings green while its person talks.
export const Tile = style([
  tinted(color.SurfaceVariant),
  ring(borderWidth.B300, color.SurfaceVariant.ContainerLine),
  {
    position: 'relative',
    display: 'grid',
    placeItems: 'center',
    aspectRatio: '4 / 3',
    overflow: 'hidden',
    borderRadius: radii.R400,
    transition: 'outline-color 120ms ease',
    selectors: {
      '&[data-speaking="true"]': ring(toRem(2), color.Success.Main),
      '&[data-connected="false"]': { opacity: 0.7 },
    },
  },
]);

const speakingTile = `${Tile}[data-speaking="true"] &`;

export const TileAvatar = style({
  selectors: { [speakingTile]: { animation: `${speakingPulse} 1.4s ease-out infinite` } },
  '@media': {
    '(prefers-reduced-motion: reduce)': { selectors: { [speakingTile]: { animation: 'none' } } },
  },
});

// A shared screen takes the whole row, at the usual screen shape, letterboxed rather than cropped.
export const ScreenTile = style([
  Tile,
  {
    gridColumn: '1 / -1',
    aspectRatio: '16 / 9',
    background: color.Other.Shadow,
  },
]);

export const ScreenVideo = style({
  position: 'absolute',
  inset: 0,
  width: '100%',
  height: '100%',
  objectFit: 'contain',
});

export const ScreenFullScreen = style([
  glassSurface({ level: 'control', variant: 'Surface' }),
  {
    position: 'absolute',
    insetBlockStart: space.S100,
    insetInlineEnd: space.S100,
  },
]);

export const TileVideo = style({
  position: 'absolute',
  inset: 0,
  width: '100%',
  height: '100%',
  objectFit: 'cover',
  background: color.Other.Shadow,
});

// The name sits on a dark scrim, readable on video and on the plain tile alike. A user ID after
// the name wraps onto a line of its own when the tile is too narrow for both (NameWithUserId).
export const TileLabel = style(
  lined('row', space.S100, {
    flexWrap: 'wrap',
    rowGap: 0,
    position: 'absolute',
    insetInlineStart: space.S100,
    insetBlockEnd: space.S100,
    alignItems: 'center',
    maxWidth: `calc(100% - 2 * ${space.S100})`,
    paddingBlock: toRem(2),
    paddingInline: space.S200,
    borderRadius: radii.R300,
    background: 'rgba(0, 0, 0, 0.55)',
    color: '#fff',
  })
);

// "Waiting for ..." over the tile's top, centered; a user ID after the name wraps as in the label.
export const TileStatus = style(
  lined('row', space.S100, {
    flexWrap: 'wrap',
    justifyContent: 'center',
    rowGap: 0,
    position: 'absolute',
    insetBlockStart: space.S100,
    insetInline: space.S100,
    textAlign: 'center',
  })
);

// Before joining: who is in the call, the toggles and Join, in the middle of the panel.
export const Prescreen = style({
  flex: '1 1 auto',
  display: 'grid',
  alignContent: 'center',
  justifyItems: 'center',
  rowGap: space.S400,
  paddingBlock: space.S700,
  paddingInline: space.S400,
  textAlign: 'center',
});

export const Faces = style(lined('row', space.S200, { flexWrap: 'wrap', placeContent: 'center' }));

export const Notice = style([
  tinted(color.Warning),
  lined('row', space.S200, {
    flexWrap: 'wrap',
    alignItems: 'flex-start',
    padding: space.S300,
    borderRadius: radii.R400,
  }),
]);

globalStyle(`${FloatingCameraShare}:has(> ${CameraPreviewGroup}) > ${Notice}`, {
  '@container': {
    [COMPACT_CALL]: {
      gridArea: 'notice',
      flexWrap: 'nowrap',
      alignItems: 'center',
      padding: space.S200,
    },
  },
});

export const NoticeInfo = style(tinted(color.SurfaceVariant));
export const NoticeCritical = style(tinted(color.Critical));

// The flat kit face's hover uses the notice's own container palette.
export const NoticeDismiss = style({
  vars: { [color.Surface.ContainerHover]: color.Warning.ContainerHover },
  selectors: {
    [`${NoticeCritical} &`]: {
      vars: { [color.Surface.ContainerHover]: color.Critical.ContainerHover },
      color: color.Critical.OnContainer,
    },
  },
});

// The text keeps a readable width; an action that does not fit beside it moves under it, at the end.
export const NoticeText = style({
  flex: `1 1 ${toRem(224)}`,
  minWidth: 0,
  overflowWrap: 'anywhere',
});

export const NoticeAction = style({ flexShrink: 0, maxWidth: '100%', marginInlineStart: 'auto' });

// Let long translations add lines inside the button without widening the panel.
const wrapButton: StyleRule = {
  minWidth: 0,
  maxWidth: '100%',
  height: 'auto',
  minHeight: toRem(32),
  paddingBlock: space.S100,
  whiteSpace: 'normal',
  overflowWrap: 'anywhere',
};
export const WrapButton = style({ selectors: { '&&': wrapButton } });

globalStyle(`${FloatingCameraShare} ${FlipCamera}${FlipCamera}`, {
  '@container': {
    [COMPACT_CALL]: {
      ...wrapButton,
      gridArea: 'flip',
      justifySelf: 'start',
      marginBlockStart: space.S100,
    },
  },
});

// Leave room for the three controls before it even in the smallest floating window.
export const LiveButton = style([
  WrapButton,
  { selectors: { '&&': { width: toRem(144), minHeight: toRem(48), paddingInline: space.S200 } } },
]);

// The control bar under the tiles: a line about the transcript over the controls.
export const ControlBar = style(
  lined('column', '0', {
    flex: 'none',
    alignItems: 'center',
    padding: space.S300,
    borderBlockStart: hairline,
  })
);

// The controls, centred, wrapping on a narrow panel.
export const Controls = style(
  lined('row', space.S200, {
    flexWrap: 'wrap',
    placeContent: 'center',
    alignItems: 'center',
  })
);

// Seven full-size targets fit at 360px. Below that, or at higher zoom, the toolbar still wraps.
export const FloatingCameraControlBar = style([
  ControlBar,
  {
    '@container': {
      [COMPACT_CALL]: {
        selectors: { '&&': { paddingInline: space.S100 } },
        // The touch side grip reaches 10 px inward; 8 px of padding leaves at most 2 px under it.
        '@media': { '(pointer: coarse)': { selectors: { '&&': { paddingInline: space.S200 } } } },
      },
    },
  },
]);
globalStyle(`${FloatingCameraControlBar} > ${Controls}`, {
  '@container': {
    [COMPACT_CALL]: {
      columnGap: space.S100,
      // A wider touch window must not wrap a toolbar that already fit.
      '@media': { '(pointer: coarse)': { columnGap: toRem(1) } },
    },
    [`${COMPACT_CALL} and (width < ${toRem(368)})`]: {
      '@media': { 'not (pointer: coarse)': { columnGap: toRem(2) } },
    },
  },
});

// Empty, it takes no room; it stays in place so screen readers hear what it says next.
export const ControlsStatus = style({
  textAlign: 'center',
  selectors: { '&:not(:empty)': { marginBlockEnd: space.S200 } },
});

// "Paused by Ann", in the colors of the panel's warnings, like Pause while the call is paused. A
// user ID after the name wraps onto a line of its own rather than being cut (NameWithUserId).
export const ControlsPaused = style([
  tinted(color.Warning),
  {
    display: 'inline-flex',
    paddingBlock: toRem(2),
    flexWrap: 'wrap',
    paddingInline: space.S200,
    columnGap: space.S100,
    borderRadius: radii.R300,
    maxWidth: '100%',
  },
]);

// The groups scroll inside the menu's glass rim, which stays put around them.
export const DeviceMenu = style({
  display: 'flex',
  flexDirection: 'column',
  minWidth: toRem(240),
  maxWidth: toRem(320),
  maxHeight: '60vh',
});

export const DeviceGroupLabel = style({
  paddingBlock: `${space.S200} ${space.S100}`,
  paddingInline: space.S300,
});

// Ending the call is the one solid control, so it is found without looking.
export const EndControl = style({
  selectors: {
    // Keep the fill and foreground paired even when the IconButton's flat styles load later.
    '&&&': { background: color.Critical.Main, color: color.Critical.OnMain },
    '&&&:hover, &&&:focus-visible': { background: color.Critical.MainHover },
    '&&&:active': { background: color.Critical.MainActive },
  },
});

// A held control stays focusable and hoverable so its reason is still available.
export const HeldControl = style({
  opacity: 0.55,
  cursor: 'not-allowed',
});
