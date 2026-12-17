import { createVar, fallbackVar, globalStyle, style } from '@vanilla-extract/css';
import { recipe } from '@vanilla-extract/recipes';
import { DefaultReset, color, config, toRem } from 'folds';
import { corner } from '../../ui/styles/corners';
import { inDarkTheme } from '../../preferences/themeNames';
import { readingPalettes } from '../../theme/colors.css';
import { InlineBadge, inlineBadgeGap } from '../agent-run/ModelBadge.css';
import { CompactFileCard, FilePreview, FileRow } from '../content/FileRow.css';
import { MESSAGE_AVATAR_WIDTH_PX } from './config';

const gutterHover =
  '[data-y-scrollbar-width="0"] [data-timeline-rows] &:not([data-fork-draft-prefix] *):hover';
const gutterOffset = createVar();
const gutterShadow = `${gutterOffset} 0 ${color.Surface.ContainerHover}`;
const focusRing = `inset 0 0 0 ${config.borderWidth.B600} ${color.Primary.Main}`;

export const rowSpacingScale = createVar();
const rowSpace = (space: string) => `calc(${space} * ${fallbackVar(rowSpacingScale, '1')})`;

export const MessageBase = recipe({
  base: [
    DefaultReset,
    {
      position: 'relative',
      padding: `${config.space.S100} ${config.space.S400}`,
      borderRadius: corner.row,
      outline: 'none',
      selectors: {
        '&:focus-visible': {
          boxShadow: focusRing,
        },
      },
    },
  ],
  variants: {
    space: {
      '0': { marginTop: 0 },
      '100': { marginTop: rowSpace(config.space.S100) },
      '200': { marginTop: rowSpace(config.space.S200) },
      '300': { marginTop: rowSpace(config.space.S300) },
      '400': { marginTop: rowSpace(config.space.S400) },
      '500': { marginTop: rowSpace(config.space.S500) },
    },
    collapse: {
      true: { marginTop: 0 },
    },
    embedded: {
      true: { marginTop: 0, paddingInline: 0, paddingBlock: toRem(2) },
      false: {},
    },
    highlight: {
      true: { backgroundColor: color.Primary.Container },
      false: {},
    },
    selected: {
      true: { backgroundColor: color.Surface.ContainerActive },
      false: {},
    },
  },
  compoundVariants: [
    {
      variants: { highlight: false, selected: false },
      style: {
        '@media': {
          '(hover: hover)': {
            selectors: {
              '&:hover': { backgroundColor: color.Surface.ContainerHover },
            },
          },
        },
      },
    },
    {
      variants: { embedded: false, highlight: false, selected: false },
      style: {
        '@media': {
          '(hover: hover)': {
            selectors: {
              // An unblurred shadow carries the rounded fill across Folds Scroll size 300's
              // S200 gutter without changing hit areas, scroll widths or stacking.
              [gutterHover]: {
                vars: { [gutterOffset]: config.space.S200 },
                boxShadow: gutterShadow,
              },
              [`${gutterHover}:dir(rtl)`]: {
                vars: { [gutterOffset]: `calc(-1 * ${config.space.S200})` },
              },
              [`${gutterHover}:focus-visible`]: { boxShadow: `${focusRing}, ${gutterShadow}` },
            },
          },
        },
      },
    },
  ],
  defaultVariants: { space: '400', embedded: false, highlight: false, selected: false },
});

export const AvatarBase = style({
  paddingTop: toRem(4),
  width: toRem(MESSAGE_AVATAR_WIDTH_PX),
  display: 'flex',
  justifyContent: 'center',
  alignItems: 'flex-start',
});

// The avatar column beside the content. It keeps its width while empty, so the bodies of a run
// of follow-ups from one sender line up under the first.
export const AvatarColumn = style({
  width: toRem(MESSAGE_AVATAR_WIDTH_PX),
  flexShrink: 0,
});

export const LayoutContent = style({
  minWidth: 0,
  flexGrow: 1,
  flexBasis: 0,
});

/** On a phone the body takes both columns. Follow-ups start directly in that full-width track. */
export const ReadingLayout = style({
  selectors: {
    '&&': {
      display: 'grid',
      gridTemplateColumns: `${toRem(MESSAGE_AVATAR_WIDTH_PX)} minmax(0, 1fr)`,
      alignItems: 'center',
      rowGap: config.space.S200,
    },
  },
});

export const ReadingContent = style({ display: 'contents' });
globalStyle(
  `${ReadingLayout}:has(> ${ReadingContent} > [data-message-sender-line] ${InlineBadge})`,
  { '@media': { '(pointer: coarse)': { rowGap: inlineBadgeGap } } }
);

export const ModernBody = style({
  display: 'contents',
  selectors: {
    [`${ReadingLayout} &`]: { display: 'block', gridColumn: '1 / -1', minInlineSize: 0 },
  },
});

// The foldable body of a message row: the wrapper the timeline marks with `data-message-fold`.
globalStyle('[data-message-fold]', {
  display: 'flex',
  flexDirection: 'column',
  minWidth: 0,
  maxWidth: '100%',
});

// A person's text message is only as wide as its text, so a short line leaves the row empty
// beside it. Once it folds, its preview and Show full message button take the whole column.
globalStyle('[data-message-fold="text"]:not(:has(> * > [data-message-disclosure]))', {
  alignItems: 'flex-start',
});

// A text message that reads the other way from the interface sits at its own start, as one that
// fills the column does: a short Arabic message at the right in an English interface, a short
// English one at the left in an Arabic interface.
globalStyle(
  [
    'html[dir="ltr"] [data-message-fold="text"] > :has([data-body-direction="rtl"])',
    'html[dir="rtl"] [data-message-fold="text"] > :has([data-body-direction="ltr"])',
  ].join(', '),
  { alignSelf: 'flex-end' }
);

const bubbleColors = color.SurfaceVariant;

// A bubble only as wide as its content, up to the content column or a readable 40rem, whichever
// is narrower: on a wide window the lines stay short enough to read and own and others' bubbles
// stay apart.
export const BubbleContent = style({
  width: 'fit-content',
  minWidth: 0,
  maxWidth: `min(100%, ${toRem(640)})`,
  display: 'flex',
  flexDirection: 'column',
  rowGap: config.space.S100,
  paddingBlock: config.space.S200,
  paddingInline: config.space.S300,
  borderRadius: corner.card,
  backgroundColor: bubbleColors.Container,
  color: bubbleColors.OnContainer,
});

// A short or loading drawer must fill the bubble, not set its fit-content width.
globalStyle(`${BubbleContent}:has(${CompactFileCard} > ${FilePreview})`, { width: '100%' });

// The reader's own bubble sits at the end of the content column.
export const OwnBubble = style({ marginInlineStart: 'auto' });

// Pin both collapsed cards and expanded rows to that edge, even if another drawer is open.
globalStyle(`${OwnBubble} ${CompactFileCard}, ${OwnBubble} ${CompactFileCard} > ${FileRow}`, {
  marginInlineStart: 'auto',
});

const inReadingTheme = (
  scope = `:is(.${readingPalettes.light.className}, .${readingPalettes.dark.className})`
) => `body${scope} &:not(:where([data-workspace-theme] *))`;

// Sender names take the colour of the sender's standing in the room: whoever leads it (creators
// and administrators) in blue, moderators in violet, everyone else in teal. The dark themes use
// lighter shades of the same hues. In split mode, the selected row and bubble need more contrast.
const nameTone = (
  light: string,
  dark: string,
  readingKind: 'light' | 'dark',
  readingColor: string
) => ({
  color: light,
  selectors: {
    [inDarkTheme('&')]: { color: dark },
    [inReadingTheme(`.${readingPalettes[readingKind].className}`)]: { color: readingColor },
  },
});

export const Username = recipe({
  base: [
    DefaultReset,
    {
      display: 'inline-flex',
      minWidth: 0,
      padding: 0,
      border: 'none',
      background: 'none',
      color: 'inherit',
      font: 'inherit',
      cursor: 'pointer',
      selectors: {
        '&:hover, &:focus-visible': { textDecoration: 'underline' },
      },
    },
  ],
  variants: {
    tone: {
      lead: nameTone('#4365B0', '#93AEF0', 'dark', '#9CB8F4'),
      moderator: nameTone('#7C4AB0', '#C3A0EC', 'dark', '#CBAAF1'),
      member: nameTone('#357381', '#7CC0CC', 'light', '#326A78'),
    },
  },
});

/** The name itself: medium weight, so it reads as a label rather than a heading. */
export const UsernameName = style({ fontWeight: 500 });

export const MessageTextBody = recipe({
  base: {
    wordBreak: 'break-word',
    overflowWrap: 'anywhere',
  },
  variants: {
    preWrap: { true: { whiteSpace: 'pre-wrap' } },
    jumboEmoji: { true: { fontSize: toRem(32), lineHeight: toRem(44) } },
    emote: { true: { fontStyle: 'italic' } },
    notice: { true: { opacity: config.opacity.P500 } },
    ordinary: { true: { selectors: { [inReadingTheme()]: { opacity: 1 } } } },
  },
});

export const ReplyLayout = style({
  width: '100%',
  minWidth: 0,
  gap: config.space.S100,
});
