import {
  createContainer,
  createVar,
  fallbackVar,
  globalStyle,
  style,
  type GlobalStyleRule,
} from '@vanilla-extract/css';
import { color, config, toRem } from 'folds';
import { corner } from '../ui/styles/corners';
import { glassFloating, glassSurface } from '../ui/styles/Glass.css';
import {
  crampedPhoneReply,
  phoneThreadReply,
  roomArea,
  shortRoomArea,
} from '../ui/styles/roomArea.css';
import { shortViewport } from '../ui/styles/shortViewport';
import { MIN_TARGET } from '../ui/styles/touchTarget';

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
const controlsPaddingBlock = createVar();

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
// Fixed-pixel squares still need room when Page Zoom shrinks the rem-based layout.
const inlineNarrowWidth = 'max(512px, 32rem)';
const narrowFrame = `${frame} (width < ${inlineNarrowWidth})`;
export const compactInlineFrame = `${frame} (width < 336px)`;
// Expanded formatting needs its own row when the full toolbar cannot share the controls row.
export const wrappingFormattingFrame = `${frame} (width < max(720px, 45rem))`;
// Split off the leading controls when the model and trailing tools no longer fit beside Aa.
const inlineToolsWidth = '280px';
export const tinyFrame = `${frame} (width < ${inlineToolsWidth})`;
// Keep at least 10rem for the draft, in addition to the space for all the collapsed tools.
const singleRowFrame = `${frame} (width >= calc(${inlineToolsWidth} + 10rem))`;
export const separateFormattingRow = `${frame} (width < 92px)`;
const expandedFormatting = ':has([data-inline-formatting][role="toolbar"])';
const tinyAreas = '"text text" "before before" "bottom bottom" ". after"';
const stackedAreas = '"text text text" "bottom bottom bottom" "before . after"';
export const inlineControlSize = createVar();
export const compactControlPadding = createVar();
export const compactControlGap = createVar();
export const touchRowClearance = `calc(44px - ${inlineControlSize})`;
const trailingInset = '10px';
export const EditorSlotAfter = style({ gridArea: 'after' });

export const EditorOptions = style({
  padding: config.space.S200,
  flexWrap: fallbackVar(controlsWrap, 'nowrap'),
  selectors: {
    [`${EditorFrame} &`]: {
      columnGap: fallbackVar(compactControlGap, config.space.S100),
      paddingBlock: fallbackVar(controlsPaddingBlock, trailingInset),
    },
    [`${EditorFrame} &${EditorSlotAfter}`]: { paddingInlineEnd: trailingInset },
  },
  '@media': {
    '(pointer: coarse)': {
      rowGap: config.space.S300,
      selectors: {
        [`${EditorFrame} &`]: {
          rowGap: `max(${config.space.S300}, ${touchRowClearance})`,
        },
      },
    },
  },
  '@container': { [narrowFrame]: { paddingInline: compactControlGap } },
});

// One row: the controls beside the text box, the bottom row under all three.
const rowAreas = '"before text after" "bottom bottom bottom"';
export const editorRowMinHeight = createVar();
const rowMinHeight = fallbackVar(editorRowMinHeight, '0px');
// If the controls need a taller row, its padding belongs to the editable and centers the text.
const rowTextPadding = `max(${textPaddingBlock}, (${rowMinHeight} - ${config.lineHeight.T400}) / 2)`;
const rowLayout = {
  vars: {
    [textPaddingTop]: rowTextPadding,
    [textPaddingBottom]: rowTextPadding,
    [textPaddingInline]: '0px',
    [textMinHeight]: '0px',
    [bottomPadding]: `0 ${config.space.S200} ${config.space.S200}`,
    [bottomWrap]: 'wrap',
    [bottomRule]: 'none',
    [controlsWrap]: 'nowrap',
  },
  gridTemplateAreas: rowAreas,
  alignItems: 'start',
};

/**
 * The composer's frame as a grid, so it changes between one row and two without moving the
 * text box in the document (which would take its focus and its selection).
 */
export const EditorGrid = style({
  ...rowLayout,
  display: 'grid',
  gridTemplateColumns: 'auto minmax(0, 1fr) auto',
});

const twoTextLines = `calc(2 * ${config.lineHeight.T400} + ${textPaddingTop} + ${textPaddingBottom})`;
const stackedText = {
  [textPaddingTop]: config.space.S300,
  [textPaddingBottom]: config.space.S100,
  [textPaddingInline]: config.space.S300,
  [textMinHeight]: twoTextLines,
};

// Keep the legacy short-viewport and short-room fallbacks outside the cramped reply mode.
export const EditorGridStacked = style({
  vars: { ...stackedText, [controlsWrap]: 'wrap' },
  gridTemplateAreas: stackedAreas,
  alignItems: 'center',
  '@media': { [shortViewport]: rowLayout },
  '@container': {
    [shortRoomArea]: rowLayout,
    // A narrow Home composer leaves the text above the controls even when short.
    [`${stackedFrame} ${narrowWidth}`]: {
      gridTemplateAreas: stackedAreas,
      vars: { [textPaddingInline]: config.space.S300, [controlsWrap]: 'wrap' },
    },
  },
});

// Only an empty, otherwise idle reply borrows the resting editor's one-row grid. Keep at least
// a typical phone's width for its existing controls and restore the stacked grid as text grows.
const simplePhoneReply = `${phoneThreadReply} [data-simple-thread-reply]`;
const whenCompactReplyRow = (rule: GlobalStyleRule) =>
  crampedPhoneReply({ '@container': { [`${roomArea} (width >= max(360px, 16rem))`]: rule } });
globalStyle(`${simplePhoneReply} ${EditorGridStacked}`, whenCompactReplyRow(rowLayout));

const shortInlineText = { vars: { [textMinHeight]: '0px' } };
const singleRowHeight = `max(${MIN_TARGET}, ${config.lineHeight.T400})`;
const singleRowTextPadding = `calc((${singleRowHeight} - ${config.lineHeight.T400}) / 2)`;
export const EditorGridInline = style({
  vars: {
    ...stackedText,
    [inlineControlSize]: '32px',
    [bottomPadding]: '0',
    [bottomWrap]: 'nowrap',
    [bottomRule]: 'block',
    [controlsWrap]: 'nowrap',
  },
  gridTemplateAreas: '"text text text" "before bottom after"',
  alignItems: 'center',
  '@media': {
    [shortViewport]: shortInlineText,
    '(pointer: fine)': { vars: { [textPaddingBottom]: toRem(2), [compactControlGap]: '2px' } },
    '(pointer: coarse)': { vars: { [compactControlGap]: `max(4px, ${config.space.S100})` } },
  },
  '@container': {
    [shortRoomArea]: {
      ...shortInlineText,
      selectors: {
        [`&:not(${expandedFormatting})`]: {
          '@container': {
            [singleRowFrame]: {
              // Keep a band for the timeline and Jump to Latest. More draft lines scroll inside
              // the same row; the touch targets still have their full height.
              gridTemplateRows: singleRowHeight,
              gridTemplateColumns: 'auto auto minmax(0, 1fr) auto',
              gridTemplateAreas: '"before bottom text after"',
              vars: {
                [controlsPaddingBlock]: '0px',
                [textPaddingTop]: singleRowTextPadding,
                [textPaddingBottom]: singleRowTextPadding,
                [textPaddingInline]: config.space.S100,
              },
            },
          },
        },
      },
    },
    [wrappingFormattingFrame]: {
      selectors: {
        [`&${expandedFormatting}`]: {
          gridTemplateAreas: stackedAreas,
          vars: { [bottomRule]: 'none' },
        },
      },
    },
    [narrowFrame]: {
      vars: {
        [inlineControlSize]: '28px',
        [compactControlPadding]: '2px',
        [compactControlGap]: '4px',
      },
    },
    // Leave room for the model and effort chip even at the largest zoom.
    [compactInlineFrame]: {
      vars: { [inlineControlSize]: '24px', [compactControlGap]: '2px' },
    },
    [tinyFrame]: {
      // Give the leading tools their own row, with the trailing tools aligned to the end.
      gridTemplateColumns: 'minmax(0, 1fr) max-content',
      gridTemplateAreas: '"text text" "before before" "bottom after"',
      vars: {
        [controlsWrap]: 'wrap',
        [bottomPadding]: `0 ${compactControlGap}`,
        [bottomRule]: 'none',
      },
      selectors: { [`&${expandedFormatting}`]: { gridTemplateAreas: tinyAreas } },
      '@media': { '(pointer: coarse)': { vars: { [compactControlGap]: '4px' } } },
    },
    [separateFormattingRow]: { gridTemplateAreas: tinyAreas },
  },
});

export const EditorSlotBefore = style({ gridArea: 'before' });
export const EditorSlotText = style({ gridArea: 'text', alignSelf: 'stretch' });
export const EditorSlotBottom = style({
  gridArea: 'bottom',
  minWidth: 0,
  display: 'flex',
  alignItems: 'center',
  gap: fallbackVar(compactControlGap, config.space.S200),
  padding: bottomPadding,
  flexWrap: bottomWrap,
  '@container': {
    [`${frame} (width >= ${inlineNarrowWidth})`]: {
      '@media': { '(pointer: fine)': { gap: toRem(4) } },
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

export const crampedReplyDraftCap = '--cramped-reply-draft-cap';

// The text box scrolls only once its text is taller than it, so no scrollbar shows while the text
// fits. Chromium ignores the ::-webkit-scrollbar styles while scrollbar-width or scrollbar-color
// is set (index.css sets both everywhere) and draws its standard thin scrollbar, which has arrow
// buttons where scrollbars are classic; unset, the thin rounded thumb of those styles shows.
export const EditorTextareaScroll = style({
  flexGrow: 1,
  minWidth: 0,
  maxHeight: `var(${crampedReplyDraftCap}, 50vh)`,
  paddingInline: fallbackVar(textPaddingInline, '0px'),
  // Over folds' Scroll, which always scrolls.
  selectors: { '&&': { overflowY: 'auto' } },
  '@supports': {
    'selector(::-webkit-scrollbar)': { scrollbarWidth: 'auto', scrollbarColor: 'auto' },
  },
});

// Keep the banner and job dock clear by capping long drafts against the room's visible height.
globalStyle(
  `${phoneThreadReply} [data-footer-of="thread"] ${EditorTextareaScroll}`,
  crampedPhoneReply({ vars: { [crampedReplyDraftCap]: `max(${twoTextLines}, 25cqh)` } })
);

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
  // Keep the hint quieter than typed text without losing contrast on either default theme.
  opacity: 0.67,
  pointerEvents: 'none',
  userSelect: 'none',
  '@media': { '(forced-colors: active)': { opacity: 1 } },
});

// Keep the ellipsis in the narrow text column even when a held press blurs the editor.
globalStyle(
  `${simplePhoneReply} ${EditorPlaceholder}`,
  whenCompactReplyRow({ overflow: 'hidden', whiteSpace: 'nowrap', textOverflow: 'ellipsis' })
);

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
// size so nothing moves when a span completes, with quieter ink than the surrounding text.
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
