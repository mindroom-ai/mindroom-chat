import { globalStyle, style } from '@vanilla-extract/css';
import { color, config, toRem } from 'folds';
import { callBody } from '../CallPanel.css';
import {
  Stage,
  STAGE_MIN_HEIGHT,
  TIGHT_VOICE_GROUP_MIN,
  TIGHT_VOICE_STAGE_MIN,
  stageBlockPadding,
  stageEndRoom,
} from '../CallStage.css';

const { space, radii, borderWidth, lineHeight } = config;

/**
 * The divider's grip across the line it draws, thick enough to take a mouse pointer; a finger gets
 * one as thick as the window's own edge grips (FloatingCallWindow.css.ts).
 */
const DIVIDER_GRIP = toRem(12);
const DIVIDER_TOUCH_GRIP = toRem(20);
/** Keyboard focus rings the whole grip, thicker than the line a pointer over it marks. */
const DIVIDER_FOCUS_RING = toRem(2);
/** Read out, never seen: a box of one pixel, clipped away. */
const UNSEEN = toRem(1);
/** The subtitle shows the latest line in at most this many lines of text, cut short after. */
const SUBTITLE_LINES = 2;
const SUBTITLE_EDGE = space.S300;
const SUBTITLE_PADDING = space.S100;
const TIGHT_SUBTITLE_LINE = `calc(${lineHeight.T300} - ${toRem(1)})`;
/** How far up from the stage's end the subtitle reaches when it is two lines long. */
const SUBTITLE_REACH = `calc(${SUBTITLE_EDGE} + 2 * ${SUBTITLE_PADDING} + ${SUBTITLE_LINES} * ${lineHeight.T300})`;
// Below the room needed for the overlaid subtitle and a full face, stack them instead.
// At the default text size: 24 px body padding, 40 px stage, 60 px for the overlay.
const SHORT_VOICE_BODY = `${callBody} (height < ${toRem(124)})`;
const VOICE_SUBTITLE = '[data-call-transcript-layout="subtitle"]:has([data-call-stage="voice"])';
/** The same scrim as the tiles' names, readable on video and plain tiles alike. */
const SCRIM = 'rgba(0, 0, 0, 0.55)';

// The stage and the transcript under it; beside it (at the end side) in the side layout. Without
// a transcript the stage alone fills it, as it fills the body. Under the subtitle the stage lays
// out what it shows above the subtitle's two lines.
export const Split = style({
  position: 'relative',
  display: 'flex',
  flexFlow: 'column nowrap',
  flex: '1 1 0',
  minHeight: STAGE_MIN_HEIGHT,
  minWidth: 0,
  '@container': {
    [SHORT_VOICE_BODY]: {
      selectors: {
        [`&${VOICE_SUBTITLE}`]: {
          // Size to the actual stage and caption. If notices crowd them, the body scrolls.
          minHeight: 'min-content',
          marginBlock: 0,
          vars: { [stageEndRoom]: '0px', [stageBlockPadding]: '0px' },
        },
      },
    },
  },
  selectors: {
    '&[data-call-transcript-layout="side"]': { flexFlow: 'row nowrap' },
    '&[data-call-transcript-layout="subtitle"]': { vars: { [stageEndRoom]: SUBTITLE_REACH } },
    [`&${VOICE_SUBTITLE}`]: {
      // With notices the outer body scrolls; the overlay must still leave the face room.
      minHeight: `calc(${STAGE_MIN_HEIGHT} + ${SUBTITLE_REACH})`,
      marginBlock: space.S300,
    },
  },
});

// Its share of the split is set on it; its minimum height is the stage's own.
export const StagePane = style({ display: 'flex', flexFlow: 'column nowrap', flex: '1 1 0' });

// Use the two real rows' minima, keeping the classic scrollbar with the faces.
const tightStage = `${Split}${VOICE_SUBTITLE} > ${StagePane} > ${Stage}`;
globalStyle(tightStage, {
  '@container': {
    [SHORT_VOICE_BODY]: { flexBasis: 'auto', minHeight: TIGHT_VOICE_STAGE_MIN },
  },
});
globalStyle(`${tightStage}:has([data-call-voice-group])`, {
  '@container': { [SHORT_VOICE_BODY]: { minHeight: TIGHT_VOICE_GROUP_MIN } },
});

export const Pane = style({ display: 'flex', flex: '1 1 0', minHeight: 0, minWidth: 0 });

// The transcript scrolls in its pane, newest at the bottom (LiveTranscriptBody).
export const PaneBody = style({
  display: 'flex',
  flexFlow: 'column nowrap',
  flex: '1 1 0',
  gap: space.S300,
  minHeight: 0,
  overflowY: 'auto',
  paddingBlock: space.S200,
  paddingInline: space.S100,
});

// The subtitle layout keeps the transcript for screen readers, out of sight. It stays a flex box
// as the pane is, so the transcript keeps scrolling in a box of its own and keeps its place.
export const PaneUnseen = style({
  display: 'flex',
  position: 'absolute',
  inlineSize: UNSEEN,
  blockSize: UNSEEN,
  overflow: 'hidden',
  clipPath: 'inset(50%)',
  whiteSpace: 'nowrap',
});

const hairline = `${borderWidth.B300} solid ${color.Background.ContainerLine}`;
const hoverLine = `${borderWidth.B400} solid ${color.Primary.Main}`;

// A grip with a hairline through its middle, across the split: a row under the stage, a column
// beside it. A pointer on it drags rather than selecting text or scrolling.
export const Divider = style({
  flex: `0 0 ${DIVIDER_GRIP}`,
  display: 'flex',
  flexFlow: 'column nowrap',
  justifyContent: 'center',
  cursor: 'row-resize',
  touchAction: 'none',
  userSelect: 'none',
  WebkitUserSelect: 'none',
  WebkitTouchCallout: 'none',
  outline: 'none',
  '@media': { '(pointer: coarse)': { flexBasis: DIVIDER_TOUCH_GRIP } },
  selectors: {
    '&::after': { content: '""', borderBlockStart: hairline },
    '&:hover::after': { borderBlockStart: hoverLine },
    // Inside the grip, so the panes beside it do not cover it.
    '&:focus-visible': {
      outline: `${DIVIDER_FOCUS_RING} solid ${color.Primary.Main}`,
      outlineOffset: `calc(-1 * ${DIVIDER_FOCUS_RING})`,
    },
    [`${Split}[data-call-transcript-layout="side"] > &`]: {
      flexFlow: 'row nowrap',
      cursor: 'col-resize',
    },
    [`${Split}[data-call-transcript-layout="side"] > &::after`]: {
      borderBlockStart: 'none',
      borderInlineStart: hairline,
    },
    [`${Split}[data-call-transcript-layout="side"] > &:hover::after`]: {
      borderInlineStart: hoverLine,
    },
  },
});

// The latest line over the bottom of the stage, two lines at most; presses go through it to the
// stage.
export const Subtitle = style({
  position: 'absolute',
  insetInline: space.S300,
  insetBlockEnd: SUBTITLE_EDGE,
  zIndex: 3,
  margin: 0,
  paddingBlock: SUBTITLE_PADDING,
  paddingInline: space.S200,
  borderRadius: radii.R300,
  background: SCRIM,
  color: '#fff',
  textAlign: 'center',
  pointerEvents: 'none',
  overflowWrap: 'anywhere',
  display: '-webkit-box',
  WebkitLineClamp: SUBTITLE_LINES,
  WebkitBoxOrient: 'vertical',
  overflow: 'hidden',
});

// As a row its height follows the text. The body can scroll without moving the footer.
globalStyle(`${Split}${VOICE_SUBTITLE} > ${Subtitle}`, {
  '@container': {
    [SHORT_VOICE_BODY]: {
      position: 'static',
      flex: 'none',
      marginInline: SUBTITLE_EDGE,
      paddingBlock: 0,
      lineHeight: TIGHT_SUBTITLE_LINE,
    },
  },
});

export const SubtitleName = style({ fontWeight: 600 });
