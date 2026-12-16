import { createVar, globalStyle, style } from '@vanilla-extract/css';
import { recipe } from '@vanilla-extract/recipes';
import { DefaultReset, color, config, toRem } from 'folds';
import { footerInset, jumpInset } from '../ui/styles/RoomOverlay.css';
import { compactJumpArea } from '../ui/styles/roomArea.css';
import {
  THREAD_HEADER_ATTRIBUTE,
  THREAD_HEADER_BANNER_ATTRIBUTE,
  THREAD_HEADER_BOTTOM_GAP_VAR,
  THREAD_STICKY_PROMPT_HEIGHT,
  scrollerWithStickyPrompt,
} from '../ui/styles/threadHeaderInset';
import {
  THREAD_BANNER_BOTTOM_MARGIN,
  THREAD_BANNER_PROMPT_EXTENSION,
  THREAD_HEADER_BOTTOM_GAP,
  THREAD_PROMPT_CONTROL_CLEARANCE,
} from '../ui/styles/threadHeaderSpacing';
import { touchTarget } from '../ui/styles/touchTarget';
import { corner } from '../ui/styles/corners';
import { shortViewport } from '../ui/styles/shortViewport';
import { rowSpacingScale } from '../messages/layout/layout.css';
import { MessageBase } from '../messages/styles.css';
import { BlockQuote, List, Paragraph } from '../rich-text/CustomHtml.css';
import { TaskList } from '../rich-text/TaskList.css';
import { NarrowPhoneTitleRow } from '../threads/ThreadContextBanner.css';

export const ChronologicalRows = style({ vars: { [rowSpacingScale]: '0.5' } });
globalStyle(`${ChronologicalRows} ${MessageBase}[data-message-id]`, { paddingBlock: toRem(2) });

export const RoomDayDivider = style({
  display: 'grid',
  gridTemplateColumns: 'minmax(0, 1fr) auto minmax(0, 1fr)',
  alignItems: 'center',
  columnGap: config.space.S200,
  padding: `${config.space.S200} ${config.space.S400}`,
  selectors: {
    [`${ChronologicalRows} &`]: {
      gridTemplateColumns: 'minmax(0, 1fr) minmax(0, max-content) minmax(0, 1fr)',
      paddingBlock: config.space.S100,
    },
  },
});
globalStyle(`${ChronologicalRows} ${RoomDayDivider} > :nth-child(2)`, {
  background: color.SurfaceVariant.Container,
  border: `1px solid ${color.SurfaceVariant.ContainerLine}`,
  borderRadius: config.radii.Pill,
  paddingInline: config.space.S200,
  fontSize: config.fontSize.T200,
  lineHeight: config.lineHeight.T200,
  maxInlineSize: 'min(22rem, 75vw)',
  textAlign: 'center',
  overflowWrap: 'anywhere',
});

globalStyle(`${ChronologicalRows} :is(${Paragraph}, ${BlockQuote}):not(:first-child)`, {
  marginBlockStart: config.space.S100,
});
globalStyle(`${ChronologicalRows} :is(${Paragraph}, ${BlockQuote}):not(:last-child)`, {
  marginBlockEnd: config.space.S100,
});
globalStyle(`${ChronologicalRows} ${BlockQuote}`, {
  paddingInlineStart: config.space.S200,
  borderInlineStartWidth: toRem(2),
});
globalStyle(`${ChronologicalRows} ul${List}:not(${TaskList})`, { listStyleType: 'disc' });
globalStyle(`${ChronologicalRows} ol${List}:not([type])`, { listStyleType: 'decimal' });
globalStyle(`${ChronologicalRows} [data-find-searchable] [data-checked-message-link]`, {
  color: `color-mix(in srgb, ${color.Primary.Main} 55%, ${color.Surface.OnContainer})`,
  textDecoration: 'underline',
  textUnderlineOffset: '0.15em',
});

// Give the scroll writer and browser the same geometry in a single layout, even when
// reduced motion supplies a nonzero transition duration to every element.
export const VirtualGeometry = style({ transitionProperty: 'none' });
globalStyle(`${VirtualGeometry} > [data-index]`, { transitionProperty: 'none' });

/** A control that hovers over the timeline, centered at its top or bottom edge. */
export const TimelineFloat = recipe({
  base: {
    position: 'absolute',
    insetInline: 0,
    marginInline: 'auto',
    width: 'max-content',
    maxWidth: `calc(100% - ${config.space.S400} * 2)`,
    zIndex: 2,
    display: 'flex',
    gap: config.space.S200,
    pointerEvents: 'auto',
  },
  variants: {
    position: {
      Top: { top: config.space.S300 },
      Bottom: { bottom: config.space.S400 },
    },
    /**
     * Pills that do not fit side by side (the unread pills in most languages on a phone) stack:
     * the second moves under the first instead of squeezing both.
     */
    wrap: {
      true: { flexWrap: 'wrap', justifyContent: 'center' },
    },
  },
  defaultVariants: { position: 'Top' },
});

/**
 * A floating pill (Jump to Latest, Jump to Unread, Mark as Read): 44 px tall to a finger. A label
 * longer than the whole float (Bengali's Mark as Read on a phone) breaks into a second line, and
 * the pill grows with it instead of letting the words spill out.
 */
export const FloatingAction = style([
  touchTarget('4px'),
  {
    minWidth: 0,
    maxWidth: '100%',
    pointerEvents: 'auto',
    selectors: {
      '&&': { height: 'auto', minHeight: toRem(24), paddingBlock: toRem(2) },
    },
  },
]);

const threadHeaderGap = `var(${THREAD_HEADER_BOTTOM_GAP_VAR}, calc(${THREAD_HEADER_BOTTOM_GAP} + ${THREAD_BANNER_BOTTOM_MARGIN}))`;
// Keep the pinned activity offset the same. The row also borrows some of the banner's padding.
const stickyPromptHeight = toRem(20);
globalStyle(scrollerWithStickyPrompt, {
  vars: { [THREAD_STICKY_PROMPT_HEIGHT]: stickyPromptHeight },
});

const expandedBanner = `[${THREAD_HEADER_ATTRIBUTE}]:has(> div > [data-thread-context-banner][${THREAD_HEADER_BANNER_ATTRIBUTE}=""])`;
const reclaim = createVar();
// A pixel of slack covers the rounding of the measured header edge.
const touchReclaim = (padding: string) =>
  `calc(${padding} - ${THREAD_PROMPT_CONTROL_CLEARANCE} - 1px)`;
const promptTint = (alpha: number) => `color-mix(in srgb, currentColor ${alpha}%, transparent)`;
export const StickyPrompt = style([
  DefaultReset,
  {
    vars: { [reclaim]: toRem(11) },
    position: 'absolute',
    insetBlockStart: `calc(100% - ${threadHeaderGap} + ${toRem(1)})`,
    insetInlineStart: config.space.S300,
    blockSize: stickyPromptHeight,
    maxInlineSize: `min(42rem, calc(100% - 2 * ${config.space.S300}))`,
    display: 'none',
    alignItems: 'center',
    gap: toRem(6),
    paddingInline: config.space.S300,
    borderRadius: corner.control,
    backgroundColor: color.SurfaceVariant.Container,
    color: `color-mix(in srgb, ${color.SurfaceVariant.OnContainer} 82%, ${color.SurfaceVariant.Container})`,
    fontSize: toRem(13),
    cursor: 'pointer',
    pointerEvents: 'auto',
    selectors: {
      [`${scrollerWithStickyPrompt} > [${THREAD_HEADER_ATTRIBUTE}] > &`]: { display: 'flex' },
      [`${expandedBanner} > &`]: {
        insetBlockStart: `calc(100% - ${threadHeaderGap} - ${reclaim})`,
        insetBlockEnd: `calc(${threadHeaderGap} - ${THREAD_BANNER_PROMPT_EXTENSION} + 1px)`,
        insetInline: `calc(${config.space.S300} + ${config.space.S100})`,
        blockSize: 'auto',
        maxInlineSize: 'none',
        paddingInlineStart: toRem(52),
        paddingInlineEnd: toRem(17),
        backgroundColor: 'transparent',
      },
      [`[data-phone-stage] ${expandedBanner} > &`]: { paddingInlineStart: toRem(56) },
      [`${expandedBanner}:has(> div ${NarrowPhoneTitleRow}) > &`]: {
        paddingInlineStart: config.space.S200,
      },
      '&&:focus-visible': { outline: `2px solid ${color.Primary.Main}`, outlineOffset: '-2px' },
      '&&&&:active': { backgroundColor: promptTint(11) },
    },
    '@media': {
      '(hover: hover)': {
        selectors: { '&&&&:hover:not(:active)': { backgroundColor: promptTint(6) } },
      },
      '(pointer: coarse)': {
        vars: { [reclaim]: touchReclaim(config.space.S300) },
        // The collapsed row has less bottom padding than the Back button's overhang.
        insetBlockStart: `calc(100% - ${threadHeaderGap} - ${touchReclaim(config.space.S100)})`,
      },
      [shortViewport]: {
        vars: { [reclaim]: touchReclaim(config.space.S200) },
      },
    },
  },
]);

export const StickyPromptLabel = style({
  flexShrink: 0,
  fontWeight: config.fontWeight.W500,
  color: `color-mix(in srgb, ${color.Primary.Main} 50%, ${color.SurfaceVariant.OnContainer})`,
});

export const StickyPromptText = style({
  display: 'block',
  minWidth: 0,
  overflow: 'hidden',
  textOverflow: 'ellipsis',
  whiteSpace: 'nowrap',
});

export const StickyPromptArrow = style({ marginInlineStart: 'auto', flexShrink: 0, opacity: 0.72 });

export const ReplyAboveFloat = style({
  bottom: `calc(${footerInset} + ${config.space.S400})`,
  flexDirection: 'column',
  alignItems: 'center',
  gap: config.space.S300,
  selectors: { '&&': { pointerEvents: 'none' } },
});

export const ReplyAboveActions = style({
  display: 'flex',
  alignItems: 'center',
  maxWidth: '100%',
  gap: config.space.S200,
});

/**
 * Keeps Jump to Latest low above the composer so typing and read receipts can share the dock row
 * beside it without shifting it; uses +S200 in compact areas to sit vertically flush with the
 * 32 px dock row.
 */
export const JumpToLatestFloat = style({
  bottom: `calc(${jumpInset} + ${config.space.S400})`,
  maxWidth: `min(calc(100% - ${config.space.S400} * 2), 11rem)`,
  '@container': {
    [compactJumpArea]: {
      bottom: `calc(${jumpInset} + ${config.space.S200})`,
      maxWidth: 'none',
      '@media': {
        '(pointer: coarse)': {
          bottom: `calc(${jumpInset} + max(${config.space.S200}, calc(22px - 1rem)))`,
        },
      },
    },
  },
});

/**
 * Collapses Jump to Latest to a 32 × 32 px circular arrow button in compact (narrow or short)
 * panes while giving coarse pointers a 44 × 44 px hit area inside the 44 px center lane.
 * Triple-class specificity (`&&&`) beats folds' Chip `[data-ui-before=true]` inline padding and
 * `FloatingAction`'s `&&` height/padding rules regardless of stylesheet order.
 */
export const JumpToLatestButton = style([
  // Placed after FloatingAction so its 16px inline reach overrides FloatingAction's 4px and
  // guarantees a full 44 × 44 px hit area on the outlined 32 × 32 px button across Page Zoom
  // levels down to 50% (14 px padding box, -15 px) without exceeding 44 px.
  touchTarget('16px'),
  {
    '@container': {
      [compactJumpArea]: {
        selectors: {
          '&&&': {
            inlineSize: toRem(32),
            blockSize: toRem(32),
            minHeight: toRem(32),
            padding: 0,
            gap: 0,
            justifyContent: 'center',
          },
        },
      },
    },
  },
]);

// Keep the dock geometry and tab stop; focusing the button reveals it before paint.
globalStyle('[data-defer-jump-to-latest]', { pointerEvents: 'none' });
globalStyle(`[data-defer-jump-to-latest] ${JumpToLatestButton}`, {
  opacity: 0,
  pointerEvents: 'none',
});

/** Visually hidden in compact panes while keeping the button's accessible name intact. */
export const JumpToLatestLabel = style({
  textWrap: 'balance',
  '@container': {
    [compactJumpArea]: {
      position: 'absolute',
      width: '1px',
      height: '1px',
      padding: 0,
      margin: '-1px',
      overflow: 'hidden',
      clipPath: 'inset(50%)',
      whiteSpace: 'nowrap',
      border: 0,
    },
  },
});

/** "[+all]": 16 px of text in a 1 px rim, 18 px tall, as thread-light.png shows it. */
const expandAllPillHeight = `calc(${toRem(16)} + 2px)`;

/**
 * The button is the hit area and a layer behind its text paints the pill, so a touch screen
 * reserves a 44 px target in layout, below the pill, instead of raising a layer into the row below
 * or the floating controls. The button's inline `all: unset` requires important sizes.
 */
export const ExpandAllToggle = style({
  selectors: {
    '&::before': {
      content: '""',
      position: 'absolute',
      zIndex: -1,
      insetBlockStart: -1,
      insetInline: -1,
      blockSize: expandAllPillHeight,
      boxSizing: 'border-box',
      borderRadius: config.radii.Pill,
      border: `1px solid ${color.SurfaceVariant.ContainerLine}`,
      backgroundColor: `color-mix(in srgb, ${color.Surface.Container} 72%, transparent)`,
      pointerEvents: 'none',
    },
  },
  '@media': {
    '(pointer: coarse)': {
      paddingBlockEnd: `calc(44px - ${expandAllPillHeight}) !important`,
      minInlineSize: '44px !important',
    },
  },
});

/** Frames read-only parent messages shown above the fork divider in an unsent fork draft. */
export const ForkDraftPrefixRow = style({
  marginInlineStart: config.space.S300,
  paddingInlineStart: config.space.S100,
  borderInlineStart: `2px dashed ${color.SurfaceVariant.ContainerLine}`,
  minWidth: 0,
  boxSizing: 'border-box',
});
