import {
  createContainer,
  createVar,
  fallbackVar,
  globalStyle,
  style,
  styleVariants,
  type StyleRule,
} from '@vanilla-extract/css';
import { color, config, toRem } from 'folds';
import { BAR_REST_SCALE } from './audioSpectrum';
import { STAGE_PADDING, TILE_GAP } from './stageLayout';

// The stage answers its own height: a short window drops the voice stage's status line first,
// then the names, then the bars, so the faces keep their room. Each height is what the voice
// stage needs with that part (a 64 px face with a line under it, 28 px bars, 12 px gaps). Shorter
// still, the faces shrink to the stage's height, down to FACE_MIN.
const stage = createContainer();
const HIDES_STATUS = `${stage} (max-height: 164px)`;
export const VOICE_COMPACT_MAX_HEIGHT = 132;
const HIDES_NAMES = `${stage} (max-height: ${VOICE_COMPACT_MAX_HEIGHT}px)`;
const HIDES_BARS = `${stage} (max-height: 104px)`;
const hiddenWhen = (query: string): StyleRule => ({
  '@container': { [query]: { display: 'none' } },
});

/** The smallest a voice stage's face gets in a short stage. */
const FACE_MIN = 24;
/**
 * Even a body crowded with notices, or a short window over the transcript (WindowTranscript.css.ts),
 * leaves the stage the smallest face's height.
 */
export const STAGE_MIN_HEIGHT = toRem(FACE_MIN + 2 * STAGE_PADDING);
const ROW_PADDING = 2;
// The classic track in index.css stays eight CSS pixels at every Page zoom.
const ROW_SCROLLBAR = '8px';
const ROW_CHROME = `calc(${toRem(2 * ROW_PADDING)} + ${ROW_SCROLLBAR})`;
/** Speaker view's faces sit inside the tile in focus as far as that tile sits inside the stage. */
const FACE_EDGE = toRem(STAGE_PADDING);
/** The inset is measured from the stage, so twice as far: inside the tile in focus by as much. */
const INSET_EDGE = toRem(STAGE_PADDING * 2);
const INSET_MIN_WIDTH = toRem(96);
const INSET_MAX_WIDTH = toRem(160);
const INSET_SHADOW = `0 ${toRem(4)} ${toRem(12)} ${color.Other.Shadow}`;
const VOICE_FACES_GAP = toRem(20);
/** A name under a face stops at this width, the waiting line wraps there. */
const FACE_MAX_WIDTH = toRem(160);
/** Stands for the space between a name and the user ID after it, which wraps under it. */
const NAME_ID_GAP = toRem(4);
/** Grid tiles before the stage was measured and tiles under shared screens: this wide at least. */
const FLOW_TILE = toRem(160);
const BADGE_OFFSET = toRem(-2);
const BAR_WIDTH = toRem(4);
const BAR_REST = `scaleY(${BAR_REST_SCALE})`;
const ONE_PIXEL = toRem(1);
const MORE_COUNT_LONG = toRem(10);

const bareList = { margin: 0, padding: 0, listStyle: 'none' } as const;

/** A flex line with its children centred across it, `gap` apart. */
const centredFlow = (flexFlow: string, gap: string): StyleRule => ({
  display: 'flex',
  flexFlow,
  alignItems: 'center',
  gap,
});

/** A ring around a round element, drawn outside it. */
const ring = (width: number, ringColor: string) => `0 0 0 ${toRem(width)} ${ringColor}`;

/**
 * Room the stage keeps at its end for what lies over it there (the floating window's subtitle):
 * its tiles, its voice stage and the own camera's inset sit above it, and its container queries
 * see only the height left.
 */
export const stageEndRoom = createVar();
export const stageBlockPadding = createVar();
const blockPadding = fallbackVar(stageBlockPadding, toRem(STAGE_PADDING));
const endRoom = fallbackVar(stageEndRoom, '0px');
const stageMinimum = `calc(${toRem(FACE_MIN)} + 2 * max(${blockPadding}, ${toRem(ROW_PADDING)}))`;

export const Stage = style({
  containerType: 'size',
  containerName: stage,
  position: 'relative',
  flex: '1 1 0',
  minHeight: stageMinimum,
  selectors: {
    // A compact group needs room for the whole native track with or without subtitles.
    '&:has([data-call-voice-group])': {
      minHeight: `max(${stageMinimum}, calc(${toRem(FACE_MIN)} + ${ROW_CHROME}))`,
    },
  },
  padding: toRem(STAGE_PADDING),
  paddingBlockStart: blockPadding,
  paddingBlockEnd: `calc(${blockPadding} + ${endRoom})`,
  overflow: 'hidden',
});

// Tiles at the size `fitTiles` gives them, set on the grid; until the stage was measured they
// share its width as they fit.
export const Grid = style({
  ...bareList,
  gap: toRem(TILE_GAP),
  height: '100%',
  display: 'grid',
  gridTemplateColumns: `repeat(auto-fit, minmax(${FLOW_TILE}, 1fr))`,
  placeContent: 'center',
});

// A grid cell sets the tile's shape, between square and 16:9, in place of its own 4:3.
globalStyle(`${Grid} > li`, { aspectRatio: 'auto', minWidth: 0 });

// The grid while screens are shared: each fills a row (a screen tile spans the columns), everyone's tiles
// follow at their 4:3 under them, and the list scrolls from its first row once they outgrow it.
export const Screens = style({
  ...bareList,
  display: 'grid',
  gridTemplateColumns: `repeat(auto-fill, minmax(${FLOW_TILE}, 1fr))`,
  gridAutoRows: 'max-content',
  height: '100%',
  gap: toRem(TILE_GAP),
  overflowY: 'auto',
  alignContent: 'safe center',
});

export const Speaker = style({ ...bareList, position: 'relative', height: '100%' });

// The tile in focus, always the list's first, fills the stage.
globalStyle(`${Speaker} > li:first-child`, { position: 'absolute', inset: 0, aspectRatio: 'auto' });

// The others overlap in a row from the top end corner of the tile in focus (each face's inline
// offset is its own); the speaking one comes forward.
export const SpeakerFace = style({
  position: 'absolute',
  insetBlockStart: FACE_EDGE,
  display: 'flex',
  borderRadius: '50%',
  boxShadow: ring(2, color.Surface.Container),
  selectors: {
    '&[data-speaking="true"]': { zIndex: 1, boxShadow: ring(2, color.Success.Main) },
  },
});

// The count of the faces a long row leaves out sits on the tiles' own fill: the circle is over the
// video or screen in focus, where a see-through one would not read.
export const MoreFaces = style({
  background: color.SurfaceVariant.Container,
  color: color.SurfaceVariant.OnContainer,
});

// "+12" in the folds label size nearly touches the 24 px circle's sides; two digits step down.
export const MoreCount = styleVariants({
  short: {},
  long: { selectors: { '&&': { fontSize: MORE_COUNT_LONG } } },
});

// The own camera, small in the bottom end corner over the tile in focus.
export const Inset = style({
  ...bareList,
  position: 'absolute',
  insetInlineEnd: INSET_EDGE,
  insetBlockEnd: `calc(${INSET_EDGE} + ${endRoom})`,
  zIndex: 2,
  width: '26%',
  minWidth: INSET_MIN_WIDTH,
  maxWidth: INSET_MAX_WIDTH,
  borderRadius: config.radii.R400,
  boxShadow: INSET_SHADOW,
});

// Faces that do not fit scroll, from the first row (a plain centre would cut off the top).
export const Voice = style([
  centredFlow('column nowrap', toRem(12)),
  { height: '100%', justifyContent: 'safe center', overflowY: 'auto', textAlign: 'center' },
]);

// The short row can use the stage's block padding, but must keep its native thumb inside it.
export const VoiceGroup = style([
  Voice,
  { '@container': { [HIDES_NAMES]: { overflow: 'visible' } } },
]);

export const VoiceFaces = style({
  ...bareList,
  display: 'flex',
  flexFlow: 'row wrap',
  gap: VOICE_FACES_GAP,
  justifyContent: 'center',
  maxWidth: '100%',
});

export const VoiceGroupFaces = style([
  VoiceFaces,
  {
    '@container': {
      [HIDES_NAMES]: {
        flexFlow: 'row nowrap',
        flexShrink: 0,
        gap: toRem(12),
        justifyContent: 'safe center',
        paddingInline: toRem(4),
        paddingBlock: toRem(ROW_PADDING),
        marginBlock: `calc(-1 * ${blockPadding})`,
        overflowX: 'auto',
        overflowY: 'hidden',
        // Blink/WebKit use the app's 8 px track, even with the OS set to classic scrollbars.
        '@supports': {
          'selector(::-webkit-scrollbar)': { scrollbarWidth: 'auto', scrollbarColor: 'auto' },
        },
      },
    },
    selectors: {
      '&:focus-visible': {
        outline: `${toRem(2)} solid ${color.Primary.Main}`,
        outlineOffset: toRem(-2),
      },
    },
  },
]);

export const VoiceFace = style([
  centredFlow('column nowrap', toRem(6)),
  {
    minWidth: 0,
    maxWidth: FACE_MAX_WIDTH,
    '@container': { [HIDES_NAMES]: { flexShrink: 0 } },
    selectors: { '&[data-connected="false"]': { opacity: 0.7 } },
  },
]);

export const VoiceAvatarFrame = style({ position: 'relative', display: 'flex' });

const faceAvatar = style({
  containerType: 'inline-size',
  transition: 'box-shadow 120ms ease',
  selectors: {
    [`${VoiceFace}[data-speaking="true"] &`]: { boxShadow: ring(3, color.Success.Main) },
  },
});

/** A face `size` px across, smaller in a stage shorter than that, but not under FACE_MIN. */
const faceSize = (size: number, room = '100cqh'): StyleRule => {
  const side = `clamp(${toRem(FACE_MIN)}, ${room}, ${toRem(size)})`;
  return { selectors: { '&&': { width: side, height: side } } };
};

// 64 px for the one other person, 48 px each for more; folds sizes stop short of both.
export const VoiceAvatar = styleVariants({
  solo: [faceAvatar, faceSize(64)],
  group: [
    faceAvatar,
    faceSize(48),
    {
      '@container': {
        [HIDES_NAMES]: faceSize(48, `calc(100cqh + 2 * ${blockPadding} - ${ROW_CHROME})`),
      },
    },
  ],
});

// Match the avatar's scale in short stages without changing fallback text outside voice faces.
export const VoiceInitials = style({
  '@container': {
    [`${stage} (max-height: 64px)`]: {
      selectors: { '&&': { fontSize: `min(${toRem(24)}, 50cqi)`, lineHeight: 1 } },
    },
  },
});

// A muted microphone, in the red of the microphone control while off.
export const VoiceMuted = style({
  display: 'flex',
  position: 'absolute',
  insetInlineEnd: BADGE_OFFSET,
  insetBlockEnd: BADGE_OFFSET,
  padding: toRem(3),
  borderRadius: '50%',
  boxShadow: ring(1, color.Surface.ContainerLine),
  background: color.Surface.Container,
  color: color.Critical.Main,
});

// A name and the user ID after it (`NameWithUserId`) are two items of a wrapping row: on a narrow
// line the ID moves under the name, which an ellipsis may cut, and stays whole.
const nameLine: StyleRule = {
  display: 'flex',
  flexWrap: 'wrap',
  justifyContent: 'center',
  columnGap: NAME_ID_GAP,
  maxWidth: '100%',
  textAlign: 'center',
};

export const VoiceName = style([nameLine, hiddenWhen(HIDES_NAMES)]);

export const VoiceBars = style([
  centredFlow('row nowrap', toRem(4)),
  { height: toRem(28), direction: 'ltr' },
  hiddenWhen(HIDES_BARS),
]);

// Rests grey when silent; lights green for a remote speaker and accent for the local microphone.
export const VoiceBar = style({
  width: BAR_WIDTH,
  height: '100%',
  borderRadius: toRem(2),
  transform: BAR_REST,
  transformOrigin: 'center',
  willChange: 'transform',
  background: color.SurfaceVariant.ContainerLine,
  transition: 'background-color 140ms ease',
  selectors: {
    [`${VoiceBars}[data-audio-active="true"][data-audio-source="remote"] &`]: {
      background: color.Success.Main,
    },
    [`${VoiceBars}[data-audio-active="true"][data-audio-source="local"] &`]: {
      background: color.Primary.Main,
    },
  },
  '@media': {
    '(prefers-reduced-motion: reduce)': { transform: 'scaleY(0.5)' },
  },
});

export const VoiceStatus = style([nameLine, hiddenWhen(HIDES_STATUS)]);

// This device's own entry in the people list: read out, not shown, as the stage shows the others.
export const OffStage = style({
  position: 'absolute',
  overflow: 'hidden',
  inlineSize: ONE_PIXEL,
  clipPath: 'inset(50%)',
  blockSize: ONE_PIXEL,
  whiteSpace: 'nowrap',
});
