import { createContainer, createVar, fallbackVar, globalStyle, style } from '@vanilla-extract/css';
import { color, config, toRem } from 'folds';
import { corner } from '../ui/styles/corners';
import { glassFloating, glassSurface } from '../ui/styles/Glass.css';
import { shortRoomArea } from '../ui/styles/roomArea.css';
import { shortViewport } from '../ui/styles/shortViewport';

// Space above and below a line of text; the placeholder sits on the same line.
const textPaddingBlock = toRem(13);
// The text's padding, which a stacked layout changes: the placeholder follows the top one.
const textPaddingTop = createVar();
const textPaddingBottom = createVar();
const textPaddingInline = createVar();
/** The text box's least height, which a stacked layout sets to two lines (`textMinHeightStyle`). */
const textMinHeight = createVar();
/** For the text box's own style: Slate's inline minimum would otherwise override a class. */
export const textMinHeightStyle = { minHeight: fallbackVar(textMinHeight, '0px') };
// The bottom slot (the formatting toolbar): its padding, whether its row may wrap, and the
// display of the hairline before it when it sits on the controls row.
const bottomPadding = createVar();
const bottomWrap = createVar();
const bottomRule = createVar();
const controlsWrap = createVar();

// A floating glass card: the material draws its rim, so only focus adds a line inside it. The
// control level, as in room-light.png: a lighter tint and a soft shadow around the card.
export const Editor = style([
  glassSurface({ level: 'control', variant: 'SurfaceVariant' }),
  glassFloating,
  {
    overflow: 'hidden',
    borderRadius: corner.composer,
    color: color.SurfaceVariant.OnContainer,
    selectors: {
      '&:focus-within': {
        boxShadow: `inset 0 0 0 ${config.borderWidth.B300} color-mix(in srgb, ${color.Primary.Main} 45%, transparent)`,
      },
    },
  },
]);

// Desktop/tablet conversation composers compact their controls based on their own width.
const frame = createContainer();
export const EditorFrame = style({ containerName: frame, containerType: 'inline-size' });

// Home uses its legacy stacked layout without the conversation toolbar's compact controls.
const stackedFrame = createContainer();
export const EditorStackedFrame = style({
  containerName: stackedFrame,
  containerType: 'inline-size',
});

const narrowWidth = '(width < 32rem)';
const narrowFrame = `${frame} ${narrowWidth}`;
// At 150% zoom the six-bar model, three leading icons, More, Hide, Dictate and Send
// need about 280px including dividers and gaps.
export const tinyFrame = `${frame} (width < 280px)`;
// Three 24px tools, a 4px gap and 16px of slot padding at most.
const separateFormattingRow = `${frame} (width < 92px)`;
const stackedAreas = '"text text text" "bottom bottom bottom" "before . after"';
export const compactControlWidth = createVar();
export const compactControlPadding = createVar();
export const compactControlGap = createVar();

export const EditorOptions = style({
  padding: config.space.S200,
  flexWrap: fallbackVar(controlsWrap, 'nowrap'),
  '@media': { '(pointer: coarse)': { rowGap: config.space.S300 } },
  '@container': {
    [narrowFrame]: {
      paddingInline: compactControlGap,
      columnGap: compactControlGap,
    },
    [tinyFrame]: {
      '@media': {
        // Leave room for the 44px touch layers even when Page Zoom shrinks the buttons.
        '(pointer: coarse)': {
          paddingBlock: `max(${config.space.S200}, calc((44px - 2rem) / 2))`,
          rowGap: `max(${config.space.S300}, calc(44px - 2rem))`,
        },
      },
    },
  },
});

// One row: the controls beside the text box, the bottom row under all three.
const rowAreas = '"before text after" "bottom bottom bottom"';
const rowLayout = {
  vars: {
    [textPaddingTop]: textPaddingBlock,
    [textPaddingBottom]: textPaddingBlock,
    [textPaddingInline]: '0px',
    [textMinHeight]: '0px',
    [bottomPadding]: `0 ${config.space.S200} ${config.space.S200}`,
    [bottomWrap]: 'wrap',
    [bottomRule]: 'none',
    [controlsWrap]: 'nowrap',
  },
  gridTemplateAreas: rowAreas,
};

/**
 * The composer's frame as a grid, so it changes between one row and two without moving the
 * text box in the document (which would take its focus and its selection).
 */
export const EditorGrid = style({
  ...rowLayout,
  display: 'grid',
  gridTemplateColumns: 'auto minmax(0, 1fr) auto',
  alignItems: 'start',
});

const stackedText = {
  [textPaddingTop]: config.space.S300,
  [textPaddingBottom]: config.space.S100,
  [textPaddingInline]: config.space.S300,
  [textMinHeight]: `calc(2 * ${config.lineHeight.T400} + ${config.space.S300} + ${config.space.S100})`,
};

// Phones and Home keep the bottom slot in its own row, and compact into one row in short areas.
export const EditorGridStacked = style({
  vars: { ...stackedText, [controlsWrap]: 'wrap' },
  gridTemplateAreas: stackedAreas,
  alignItems: 'center',
  '@media': { [shortViewport]: { ...rowLayout, alignItems: 'start' } },
  '@container': {
    [shortRoomArea]: { ...rowLayout, alignItems: 'start' },
    // A narrow Home composer leaves the text above the controls even when short.
    [`${stackedFrame} ${narrowWidth}`]: {
      gridTemplateAreas: stackedAreas,
      vars: { [textPaddingInline]: config.space.S300, [controlsWrap]: 'wrap' },
    },
  },
});

const shortInlineText = { vars: { [textMinHeight]: '0px' } };
export const EditorGridInline = style({
  vars: {
    ...stackedText,
    [bottomPadding]: '0',
    [bottomWrap]: 'nowrap',
    [bottomRule]: 'block',
    [controlsWrap]: 'nowrap',
  },
  gridTemplateAreas: '"text text text" "before bottom after"',
  alignItems: 'center',
  '@media': { [shortViewport]: shortInlineText },
  '@container': {
    [shortRoomArea]: shortInlineText,
    [narrowFrame]: {
      vars: {
        [compactControlWidth]: '28px',
        [compactControlPadding]: '2px',
        [compactControlGap]: '4px',
      },
    },
    // Leave room for overflow and collapse when zoom enlarges the model's effort glyph.
    [`${frame} (width < 336px)`]: {
      vars: { [compactControlWidth]: '24px', [compactControlGap]: '2px' },
    },
    [tinyFrame]: {
      // Give the leading tools their own space before Aa opens so Send never moves.
      gridTemplateColumns: 'minmax(0, 1fr) max-content',
      gridTemplateAreas: '"text text" "before before" "bottom after"',
      vars: {
        [controlsWrap]: 'wrap',
        [bottomPadding]: `0 ${compactControlGap}`,
        [bottomRule]: 'none',
      },
      '@media': { '(pointer: coarse)': { vars: { [compactControlGap]: '4px' } } },
    },
    [separateFormattingRow]: {
      gridTemplateColumns: 'minmax(0, 1fr)',
      gridTemplateAreas: '"text" "before" "bottom" "after"',
    },
  },
});

export const EditorSlotBefore = style({ gridArea: 'before' });
export const EditorSlotText = style({ gridArea: 'text', alignSelf: 'stretch' });
export const EditorSlotAfter = style({
  gridArea: 'after',
  '@container': { [separateFormattingRow]: { justifySelf: 'end' } },
});

export const EditorSlotBottom = style({
  gridArea: 'bottom',
  minWidth: 0,
  display: 'flex',
  alignItems: 'center',
  gap: fallbackVar(compactControlGap, config.space.S200),
  padding: bottomPadding,
  flexWrap: bottomWrap,
  '@container': {
    [separateFormattingRow]: {
      // Reserve just Aa, even though the row has room for more on its own.
      inlineSize: `calc(${compactControlWidth} + 2 * ${compactControlGap})`,
      '@media': { '(pointer: coarse)': { paddingBlock: 'max(0px, calc((44px - 2rem) / 2))' } },
    },
  },
  selectors: {
    // The hairline between the leading controls and formatting.
    '&::before': {
      content: '""',
      display: bottomRule,
      flexShrink: 0,
      width: config.borderWidth.B300,
      height: toRem(20),
      backgroundColor: color.SurfaceVariant.ContainerLine,
    },
  },
});

// The text box scrolls only once its text is taller than it, so no scrollbar shows while the text
// fits. Chromium ignores the ::-webkit-scrollbar styles while scrollbar-width or scrollbar-color
// is set (index.css sets both everywhere) and draws its standard thin scrollbar, which has arrow
// buttons where scrollbars are classic; unset, the thin rounded thumb of those styles shows.
export const EditorTextareaScroll = style({
  flexGrow: 1,
  minWidth: 0,
  paddingInline: fallbackVar(textPaddingInline, '0px'),
  // Over folds' Scroll, which always scrolls.
  selectors: { '&&': { overflowY: 'auto' } },
  '@supports': {
    'selector(::-webkit-scrollbar)': { scrollbarWidth: 'auto', scrollbarColor: 'auto' },
  },
});

// The text writes at the size of a message body (MessageTextBody's T400), so it keeps its size
// from the composer to the thread.
export const EditorTextarea = style({
  fontSize: config.fontSize.T400,
  lineHeight: config.lineHeight.T400,
  letterSpacing: config.letterSpacing.T400,
  padding: `${fallbackVar(textPaddingTop, textPaddingBlock)} ${config.space.S100} ${fallbackVar(
    textPaddingBottom,
    textPaddingBlock
  )}`,
  outline: 'none',
  overflowWrap: 'anywhere',
  whiteSpace: 'pre-wrap',
});

globalStyle(`${EditorTextarea} p`, { margin: 0 });

// Slate puts the placeholder after the empty line's break, so it is lifted back onto that line.
export const EditorPlaceholder = style({
  position: 'absolute',
  top: fallbackVar(textPaddingTop, textPaddingBlock),
  insetInline: config.space.S100,
  // A third of the text color: a hint, lighter than any text the user typed.
  opacity: 0.333,
  pointerEvents: 'none',
  userSelect: 'none',
});

// Chips, code and spoilers share one tinted, rounded surface.
const tintedSurface = {
  borderRadius: corner.control,
  backgroundColor: color.SurfaceVariant.ContainerActive,
} as const;

// Mentions and paste badges: a tinted pill that keeps the line height of the text.
export const InlineChip = style({
  ...tintedSurface,
  cursor: 'default',
  paddingInline: toRem(3),
  whiteSpace: 'nowrap',
  fontWeight: config.fontWeight.W500,
});

export const InlineChipHighlight = style({
  backgroundColor: color.Primary.Container,
  color: color.Primary.OnContainer,
});

export const InlineChipSelected = style({
  boxShadow: `0 0 0 ${config.borderWidth.B300} ${color.Primary.Main}`,
});

export const Emoticon = style({
  display: 'inline-block',
  height: '1.25em',
  verticalAlign: 'text-bottom',
});

export const CodeBlock = style({
  ...tintedSurface,
  margin: 0,
  fontFamily: 'var(--font-mono)',
  overflowX: 'auto',
  padding: `${config.space.S100} ${config.space.S200}`,
});

export const BlockQuote = style({
  margin: 0,
  paddingInlineStart: config.space.S200,
  borderInlineStart: `${config.borderWidth.B700} solid ${color.SurfaceVariant.ContainerLine}`,
});

export const Spoiler = style(tintedSurface);

// Markdown syntax typed in the text, such as `**` or a link's URL: kept as text, at the text's
// size so nothing moves when a span completes, and faded as the placeholder is, a little less.
export const MarkdownMarker = style({
  opacity: 0.5,
});

export const MarkdownLink = style({
  color: color.Primary.Main,
  textDecoration: 'underline',
});

export const InlineCode = style({
  ...tintedSurface,
  fontFamily: 'var(--font-mono)',
  fontSize: '0.9em',
  paddingInline: toRem(3),
});
