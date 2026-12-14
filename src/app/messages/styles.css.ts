import { createVar, fallbackVar, globalStyle, keyframes, style } from '@vanilla-extract/css';
import { DefaultReset, color, config, toRem } from 'folds';
import { ScrollableMenuRows } from '../ui/ScrollableMenu.css';
import { glassDenseOverBackdrop } from '../ui/styles/Glass.css';
import { motion } from '../ui/styles/Motion.css';
import { touchTarget } from '../ui/styles/touchTarget';
import { inlineBadgeGap } from './agent-run/ModelBadge.css';
import { MESSAGE_SENDER_TARGET_PX as senderTargetPx } from './layout/config';

/** The message row; its options bar is positioned against it. */
export const MessageBase = style({
  position: 'relative',
  outline: 'none',
});

const readingIdentityMax = 'min(100%, var(--reading-identity-width, 100%))';
/**
 * Outside phone reading, keep the header tight so the hover toolbar measures only its occupied
 * width. Reserve the sender's touch area in the row without covering links in the body.
 */
export const SenderLine = style({
  width: 'fit-content',
  maxWidth: '100%',
});
// The inline pill keeps its compact button sizes. :where() leaves the identity rules' precedence.
globalStyle(`${SenderLine} button:not(:where([data-message-toolbar] *))`, {
  '@media': {
    '(pointer: coarse)': {
      minBlockSize: senderTargetPx,
      minInlineSize: senderTargetPx,
      alignItems: 'center',
    },
  },
});

/** Fit both touch targets to the wider label, within the space the clock leaves. */
export const ReadingIdentity = style({
  display: 'contents',
  '@media': {
    '(pointer: coarse)': {
      display: 'grid',
      gridTemplateRows: 'subgrid',
      gridArea: '1 / 1 / span 2',
      justifySelf: 'start',
      minInlineSize: senderTargetPx,
      maxInlineSize: readingIdentityMax,
    },
  },
});

/** One header track beside the avatar, with a second row only for a model or duration. */
export const ReadingSenderLine = style({
  alignSelf: 'stretch',
  selectors: {
    '&&': {
      position: 'relative',
      display: 'grid',
      width: '100%',
      gridTemplateColumns: `minmax(${senderTargetPx}px, 1fr) minmax(0, max-content)`,
      gridTemplateRows: 'auto',
      rowGap: 0,
    },
    [`&&:has(> ${ReadingIdentity}, [data-reply-time-part="duration"])`]: {
      gridTemplateRows: 'auto auto',
    },
  },
  '@media': {
    '(pointer: coarse)': {
      minBlockSize: senderTargetPx,
      selectors: {
        [`&&:has(> ${ReadingIdentity})`]: {
          // The header owns the gap up to the body, including when the toolbar measures it.
          minBlockSize: `calc(${senderTargetPx}px + ${inlineBadgeGap})`,
          marginBlockEnd: `calc(-1 * ${inlineBadgeGap})`,
        },
      },
    },
  },
});
const readingSender = '[data-find-searchable="sender"]';
globalStyle(`${ReadingSenderLine} > ${readingSender}, ${ReadingIdentity} > ${readingSender}`, {
  gridArea: '1 / 1 / -1',
  justifySelf: 'start',
  alignSelf: 'stretch',
  alignItems: 'center',
  maxInlineSize: readingIdentityMax,
  // Match the visual center of the avatar, whose wrapper has a 4 px top inset.
  paddingBlockStart: toRem(4),
});
globalStyle(`${ReadingIdentity} > ${readingSender}`, {
  gridRowEnd: 'span 1',
  alignItems: 'end',
  minBlockSize: 0,
  '@media': { '(pointer: coarse)': { justifySelf: 'stretch' } },
});

/** Let the single time control take one or both rows of the reading header. */
export const ReadingTime = style({ selectors: { '&&': { display: 'contents' } } });
// Keep both clock rows in layout while the pill takes their place.
export const ReadingTimeHidden = style({ visibility: 'hidden' });

/** Subtle compact timestamp in the empty avatar column of a hovered follow-up row. */
export const CollapsedTime = style({
  display: 'flex',
  justifyContent: 'center',
  alignItems: 'center',
  minBlockSize: config.lineHeight.T400,
  userSelect: 'none',
});
globalStyle(`${CollapsedTime} time`, {
  fontSize: toRem(10),
  lineHeight: 1,
  whiteSpace: 'nowrap',
  fontVariantNumeric: 'tabular-nums',
  letterSpacing: '-0.02em',
});

/**
 * An agent's avatar with its model's name stacked underneath. The column keeps the avatar's width,
 * so a name wider than the avatar hangs out evenly on both sides instead of pushing it aside; the
 * gap keeps the name clear of the provider mark on the avatar's corner.
 */
export const MessageAvatarWithModel = style({
  display: 'flex',
  flexDirection: 'column',
  alignItems: 'center',
  rowGap: toRem(6),
  width: '100%',
});

/** The reaction chips under a message. */
export const ReactionsContainer = style({
  paddingBlockStart: config.space.S100,
  // 28 px reaction pills reach 8 px up and down on coarse pointers: 16 px (`S400`) between wrapped
  // rows keeps layers disjoint, and 8 px (`S200`) above clears the message line. `&&` overrides
  // Folds `<Box gap="200">` regardless of CSS chunk order.
  '@media': {
    '(pointer: coarse)': {
      selectors: {
        '&&': {
          rowGap: config.space.S400,
          paddingBlockStart: config.space.S200,
        },
      },
    },
  },
});

// The reply's Stop holds Stop reply and Stopping… in one cell, so it keeps the wider one's size.
export const StopLabels = style({ display: 'inline-grid' });
export const StopLabel = style({ gridArea: '1 / 1' });
export const StopLabelHidden = style([StopLabel, { visibility: 'hidden' }]);

// Says Stopping… for screen readers, beside the Stop, whose name stays.
export const StopStatus = style({
  position: 'absolute',
  width: 1,
  height: 1,
  overflow: 'hidden',
  clipPath: 'inset(50%)',
  whiteSpace: 'nowrap',
});

/** Long reactor lists wrap inside the chip's tooltip instead of stretching it. */
export const ReactionsTooltipText = style({ maxWidth: toRem(240), wordBreak: 'break-word' });

// Banner action buttons (ThreadBannerChrome, ThreadContextBanner, CrossRoomForkDraftBanner) keep
// their 32 px square geometry via MessageOptionsButton below.
const toolbarButtonSize = toRem(32);
const toolbarButtonRadius = config.radii.R400;

// The message hover toolbar's compact buttons are 26 px square inside 2 px of padding, 2 px apart.
const compactToolbarButtonSize = toRem(26);
const compactToolbarButtonRadius = config.radii.R300;
const compactToolbarPadding = toRem(2);

/**
 * On Modern headered rows, the 32 px pill straddles the top edge to clear the first body line.
 * On coarse pointers, the 38 px pill stays inside the row because the sender line is taller.
 * Both align with the message content's inline-end edge.
 */
export const MessageOptionsBase = style([
  DefaultReset,
  {
    zIndex: 1,
    position: 'absolute',
    inlineSize: 'max-content',
    insetBlockStart: toRem(-10),
    insetInlineEnd: config.space.S400,
    '@media': {
      '(pointer: coarse)': {
        insetBlockStart: toRem(2),
      },
    },
  },
]);

/** Modern follow-up rows have no header row, so the pill straddles the top edge. */
export const MessageOptionsBaseCollapsed = style({
  insetBlockStart: toRem(-14),
  '@media': {
    '(pointer: coarse)': {
      insetBlockStart: toRem(-17),
    },
  },
});

/**
 * Phone reading, Bubble and Compact rows keep the pill above their header and content rather
 * than trying to fit it beside the sender and time.
 */
export const MessageOptionsBaseAbove = style({
  insetBlockStart: toRem(-26),
  '@media': {
    '(pointer: coarse)': {
      insetBlockStart: toRem(-32),
    },
  },
});

const readingToolbarFade = keyframes({ from: { opacity: 0 } });
export const ReadingToolbar = style({
  selectors: { '&&': { insetBlockStart: '50%', insetInlineEnd: 0, translate: '0 -50%' } },
  '@media': {
    '(prefers-reduced-motion: no-preference)': {
      animation: `${readingToolbarFade} ${motion.duration.Fast} ${motion.easing.Decelerate}`,
    },
  },
});

/**
 * The compact bordered glass pill around the hover toolbar's buttons. Its corners are concentric
 * with theirs: the pill's radius is the button's plus the padding and the rim between their edges.
 * It takes the nearly opaque tint and keeps its rim and blur so icons stay legible over text/code.
 */
export const MessageOptionsBar = style([
  DefaultReset,
  glassDenseOverBackdrop,
  {
    padding: compactToolbarPadding,
    selectors: {
      '&&&': {
        borderRadius: `calc(${compactToolbarButtonRadius} + ${compactToolbarPadding} + ${config.borderWidth.B300})`,
      },
    },
  },
]);

/** The row of buttons and optional separator inside the pill. */
export const MessageOptionsRow = style({ gap: compactToolbarPadding, alignItems: 'center' });

/**
 * A compact 26 px square button inside the message hover toolbar: transparent at rest so the pill
 * is the only surface, taking the quiet hover tint on hovering pointers and keyboard focus.
 */
export const MessageToolbarButton = style({
  selectors: {
    '&&': {
      inlineSize: compactToolbarButtonSize,
      blockSize: compactToolbarButtonSize,
      padding: 0,
      flexShrink: 0,
      borderRadius: compactToolbarButtonRadius,
    },
  },
  '@media': {
    '(pointer: coarse)': {
      selectors: {
        '&&': {
          inlineSize: toolbarButtonSize,
          blockSize: toolbarButtonSize,
        },
      },
    },
    '(hover: none)': {
      selectors: {
        '&&:hover:not(:focus-visible):not(:active):not([aria-pressed="true"])': {
          backgroundColor: 'transparent',
        },
      },
    },
  },
});

// The compact reading pill fits inside even a single-line follow-up, without borrowing space.
const readingFloatingToolbar = `${MessageOptionsBase}[data-toolbar-fit]`;
globalStyle(`${readingFloatingToolbar} ${MessageOptionsBar}`, { paddingBlock: 0 });
globalStyle(`${readingFloatingToolbar} ${MessageToolbarButton}${MessageToolbarButton}`, {
  blockSize: toRem(24),
});
globalStyle(`${readingFloatingToolbar}[data-toolbar-side="start"]`, {
  insetInlineStart: config.space.S400,
  insetInlineEnd: 'auto',
});
globalStyle(`${readingFloatingToolbar}[data-toolbar-fit="hidden"]`, { visibility: 'hidden' });
// Center the dots in the start gutter. Clip the hit area without resizing the measured slots.
const readingMenu = `${readingFloatingToolbar}[data-toolbar-fit="menu"]`;
globalStyle(readingMenu, {
  insetInlineStart: `calc(${config.space.S400} / 2)`,
  insetInlineEnd: 'auto',
  translate: '-50% 0',
  clipPath: `inset(0 max(0px, calc((100% - ${config.space.S400}) / 2)))`,
});
globalStyle(`${readingMenu}:dir(rtl)`, { translate: '50% 0' });
globalStyle(`${readingMenu} ${MessageOptionsBar}`, {
  borderColor: 'transparent',
  background: 'transparent',
  backdropFilter: 'none',
  boxShadow: 'none',
});
globalStyle(`${readingMenu} ${MessageOptionsBar}::before`, { display: 'none' });
globalStyle(`${readingMenu} [data-reading-action="more"]:focus-visible`, {
  backgroundColor: color.Surface.ContainerActive,
});
// Omitted slots keep their measurable width, but are not hit or tab targets.
globalStyle(
  [
    `[data-toolbar-fit="regular"] ${MessageOptionsRow} > [data-reading-action="quick"]`,
    `[data-toolbar-fit="compact"] ${MessageOptionsRow} > :not([data-reading-action="reply"], [data-reading-action="more"])`,
    `[data-toolbar-fit="menu"] ${MessageOptionsRow} > :not([data-reading-action="more"])`,
  ].join(', '),
  { position: 'absolute', visibility: 'hidden' }
);

/** Primary accent for the agent run stats button in the message hover toolbar. */
export const MessageToolbarRunStatsButton = style({
  selectors: {
    '&&': {
      color: color.Primary.Main,
    },
  },
});

/** Success tint for the copied check icon in the message hover toolbar. */
export const MessageToolbarCopiedIcon = style({
  color: color.Success.Main,
});

/** Embedded rows have no sender header, so their timestamp sits in the toolbar. */
export const MessageToolbarTime = style({
  fontVariantNumeric: 'tabular-nums',
  whiteSpace: 'nowrap',
  paddingInline: config.space.S100,
});

/** The menu shows times missing from the phone header and dates that might be clipped there. */
export const MessageMenuTime = style({
  padding: `${config.space.S100} ${config.space.S200}`,
  fontVariantNumeric: 'tabular-nums',
  whiteSpace: 'normal',
  overflowWrap: 'anywhere',
});

/** Hairline vertical divider between sections of the message toolbar. */
export const MessageToolbarSeparator = style({
  inlineSize: config.borderWidth.B300,
  blockSize: toRem(14),
  marginInline: toRem(1),
  backgroundColor: color.SurfaceVariant.ContainerLine,
  flexShrink: 0,
});

/** The fill of a toolbar button at rest, for a button that has one (the resolved check). */
export const toolbarButtonRestFill = createVar();

// In the thread banner, 4 px apart, a finger gets a hit area 44 px tall and 36 px wide; the hover
// toolbar's buttons, 2 px apart in a pill over the rows, keep theirs as drawn.
const bannerTouchTarget = style(touchTarget('2px', '[data-thread-context-banner] '));

/**
 * A toolbar button: no tile of its own at rest, so the pill is the only surface. It takes the
 * quiet tint on hover and keyboard focus, and the stronger one while pressed or its menu is open.
 * A touch screen keeps :hover on the button tapped last, where the tint would stay and read as
 * pressed, so where the pointer cannot hover the button keeps its rest fill under :hover.
 */
export const MessageOptionsButton = style([
  bannerTouchTarget,
  {
    selectors: {
      '&&': {
        inlineSize: toolbarButtonSize,
        blockSize: toolbarButtonSize,
        padding: 0,
        flexShrink: 0,
        borderRadius: toolbarButtonRadius,
      },
    },
    '@media': {
      '(hover: none)': {
        selectors: {
          '&&:hover:not(:focus-visible):not(:active):not([aria-pressed="true"])': {
            backgroundColor: fallbackVar(toolbarButtonRestFill, 'transparent'),
          },
        },
      },
    },
  },
]);

/**
 * The reply arrow is drawn from 8 to 18 in its 24 unit box, one unit below the middle. Lifting it
 * by that unit (1/24 of the icon's height) centres it in its button. A vertical nudge holds when
 * right-to-left languages mirror the arrow.
 */
export const MessageOptionsReplyIcon = style({ translate: '0 calc(-100% / 24)' });

/** A quick-reaction button in the message menu. */
export const MessageQuickReaction = style({ minInlineSize: toRem(32) });
export const MessageQuickReactionGlyph = style({
  fontSize: toRem(18),
  lineHeight: 1,
  maxInlineSize: '100%',
  whiteSpace: 'nowrap',
  overflow: 'hidden',
});
export const MessageQuickReactionImage = style({
  inlineSize: toRem(18),
  blockSize: toRem(18),
  objectFit: 'contain',
});
export const MessageToolbarQuickReactionStrip = style({
  inlineSize: 'max-content',
  alignItems: 'center',
  gap: compactToolbarPadding,
  selectors: { '&:not([hidden])': { display: 'flex' } },
  '@media': {
    '(hover: none), (pointer: coarse)': { selectors: { '&&': { display: 'none' } } },
  },
});

export const MessageToolbarQuickReaction = style({
  selectors: {
    '&&[aria-pressed="true"]': { backgroundColor: color.SurfaceVariant.ContainerHover },
  },
});

/**
 * The message menu's scrollable rows. The menu often opens under the finger of a long press, where
 * iOS would select the first entry's text and show its Copy bar; their text is never selectable.
 */
export const MessageMenuRows = style([
  ScrollableMenuRows,
  {
    userSelect: 'none',
    WebkitUserSelect: 'none',
    WebkitTouchCallout: 'none',
  },
]);
