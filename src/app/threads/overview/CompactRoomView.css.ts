import {
  createVar,
  fallbackVar,
  globalStyle,
  keyframes,
  style,
  type CSSProperties,
} from '@vanilla-extract/css';
import { DefaultReset, color, config, toRem } from 'folds';
import { corner } from '../../ui/styles/corners';
import { TABLET_MAX_WIDTH } from '../../lib/screenBreakpoints';
import { Viewport } from '../../ui/InsetScrollbar.css';
import { ButtonFace } from '../../ui/kit/Button.css';
import {
  footerInset,
  overviewInset,
  topInset,
  ScrollViewport,
} from '../../ui/styles/RoomOverlay.css';
import { motion } from '../../ui/styles/Motion.css';
import { transition } from '../../ui/styles/transition';
import { PHONE_BAR } from './RoomThreadOverview.css';
import { COMPACT_COLUMN_MIN_WIDTH_PX } from './compactColumnsLayout';

const touchActions = '(max-width: 480px), (hover: none)';

export const Host = style({
  display: 'flex',
  flexDirection: 'column',
  flex: '1 1 auto',
  minWidth: 0,
  minBlockSize: 0,
  width: '100%',
  blockSize: '100%',
  position: 'relative',
});

const ViewBase = style({
  display: 'flex',
  flexDirection: 'column',
  flex: '1 1 auto',
  minWidth: 0,
  width: '100%',
  paddingInline: config.space.S300,
  '@media': { [PHONE_BAR]: { paddingInline: config.space.S100 } },
  // Cards hold positioned elements. Without a stacking context on this composited scroller, WebKit
  // gives each card its own layer plus clip and scroll proxies (about 6,000 layers for 731 cards).
  isolation: 'isolate',
});

const roomInsets = {
  paddingBlockStart: topInset,
  paddingBlockEnd: `calc(${footerInset} + ${config.space.S300})`,
  // Even a 0.01ms reduced-motion transition can leave WebKit using stale padding
  // during scroll restoration, then adjusting scroll after the inset updates.
  transitionProperty: 'none',
};
const pageTopInset = {
  paddingBlockStart: `calc(${overviewInset} + ${config.space.S100})`,
  // Apply the measured inset before the first card frame, even with the 0.01ms reduced-motion reset.
  transitionProperty: 'none',
};

export const View = style([ViewBase, ScrollViewport, roomInsets]);
export const ViewPage = style([
  ViewBase,
  Viewport,
  {
    ...pageTopInset,
    minBlockSize: 0,
    paddingBlockEnd: `calc(${footerInset} + ${config.space.S400})`,
    scrollPaddingTop: overviewInset,
    scrollPaddingBottom: footerInset,
    // WebKit can keep the expanded toolbar's scroll adjustment after it closes.
    overflowAnchor: 'none',
  },
]);
export const ViewColumns = style([
  ViewBase,
  { ...roomInsets, minBlockSize: 0, blockSize: '100%', overflow: 'hidden' },
]);
export const ViewColumnsPage = style([
  ViewBase,
  {
    ...pageTopInset,
    minBlockSize: 0,
    overflow: 'hidden',
    // Keep the whole board, including its native scrollbars, clear of the footer as in a room.
    paddingBlockEnd: `calc(${footerInset} + ${config.space.S300})`,
  },
]);

export const EmptyState = style({
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'center',
  minHeight: '8rem',
  padding: config.space.S400,
  borderRadius: corner.card,
  border: `${config.borderWidth.B300} dashed ${color.SurfaceVariant.ContainerLine}`,
  color: color.SurfaceVariant.OnContainer,
});

// The cards' list: a card that left fades at its old place in it (`useListMotion`).
export const Cards = style({
  position: 'relative',
});

export const ScrollExtentStrut = style({
  position: 'absolute',
  insetBlockStart: 0,
  insetInlineStart: 0,
  inlineSize: '1px',
  pointerEvents: 'none',
  overflowAnchor: 'none',
});

// Expands the empty card container to fill the visible canvas so the empty state centers cleanly.
export const CardsEmpty = style({
  flex: '1 0 auto',
});

// What a hovered or keyboard-focused card and its buttons turn: a tinted card's tint, a step darker.
const hoverTint = createVar();
const cardSurface = createVar();
const activeCardSurface = fallbackVar(hoverTint, color.SurfaceVariant.ContainerHover);

export const CardShell = style({
  vars: { [hoverTint]: color.SurfaceVariant.ContainerHover },
  position: 'relative',
  flexShrink: 0,
  width: '100%',
  minWidth: 0,
});

// A card's moving part: positioned, so a card that travels far passes over the others. It holds
// no scroll anchor of the browser's, which anchors on the shell around it instead: once a card
// had glided, Chromium no longer scrolled a list anchored inside it, and each card that joined
// above the ones in view moved them down by its height.
export const CardMotion = style({
  position: 'relative',
  overflowAnchor: 'none',
});

// A section's header among the cards (Sections): it folds the section, as the sidebar's do.
export const SectionHeader = style({
  display: 'flex',
  alignItems: 'center',
  gap: config.space.S100,
  flexWrap: 'wrap',
  paddingBlockStart: config.space.S200,
});

export const SectionToggle = style({
  maxInlineSize: '100%',
  overflowWrap: 'anywhere',
  selectors: { '&&': { whiteSpace: 'normal' } },
});

const interactiveSectionHeader = `${SectionHeader}:has(> ${SectionToggle})`;
globalStyle(interactiveSectionHeader, {
  '@media': { '(pointer: coarse)': { paddingBlockStart: 0 } },
});
// Cancel only the list gap between consecutive toggle rows, not gaps next to cards or labels.
globalStyle(`${Cards} > ${interactiveSectionHeader} + ${interactiveSectionHeader}`, {
  '@media': { '(pointer: coarse)': { marginBlockStart: `calc(-1 * ${config.space.S100})` } },
});

export const PassiveSectionLabel = style({
  display: 'inline-flex',
  alignItems: 'center',
  minInlineSize: 0,
  minBlockSize: toRem(28),
  paddingInline: toRem(10),
  gap: toRem(6),
  color: color.Surface.OnContainer,
  overflowWrap: 'anywhere',
});

export const SectionSort = style({
  display: 'flex',
  minInlineSize: 0,
  maxInlineSize: '100%',
  marginInlineStart: 'auto',
  color: color.SurfaceVariant.OnContainer,
});

export const SectionEmptyHint = style({ overflowWrap: 'anywhere' });

const timeBandBase = {
  display: 'flex',
  alignItems: 'center',
  gap: config.space.S200,
  paddingBlock: config.space.S100,
  paddingInline: config.space.S100,
  flexShrink: 0,
  overflowAnchor: 'none',
  color: color.SurfaceVariant.OnContainer,
} as const;
const bandLabel = { textTransform: 'uppercase', letterSpacing: '0.06em' } as const;
const bandRule = `1px solid ${color.SurfaceVariant.ContainerLine}`;

export const TimeBandDivider = style({
  ...timeBandBase,
  ...bandLabel,
  selectors: {
    '&::after': { content: '""', flex: 1, borderBlockStart: bandRule },
  },
});

// The cleanup actions are soft tinted pills: present beside a section, quieter than a card.
const stalePillStart = createVar();
const stalePillPadding = `${fallbackVar(stalePillStart, config.space.S300)} ${config.space.S300}`;
const stalePill = style({
  gap: config.space.S100,
  selectors: { '&&': { minBlockSize: toRem(26), paddingInline: stalePillPadding } },
});
globalStyle(`${stalePill} > ${ButtonFace}`, {
  '@media': { '(pointer: coarse)': { minBlockSize: toRem(32), paddingInline: stalePillPadding } },
});
export const StalePillLabel = style({
  fontWeight: config.fontWeight.W500,
  textTransform: 'none',
  letterSpacing: 'normal',
});
export const StaleCleanupAction = style([
  stalePill,
  {
    vars: { [stalePillStart]: config.space.S200 },
    marginInlineStart: 'auto',
    alignSelf: 'center',
    flexShrink: 0,
    whiteSpace: 'nowrap',
  },
]);

export const StaleBandDivider = style({
  ...timeBandBase,
  flexWrap: 'wrap',
  paddingBlock: config.space.S200,
  rowGap: config.space.S100,
  '@media': { '(pointer: coarse)': { paddingBlock: 0 } },
});
export const StaleBandHeading = style({
  display: 'inline-flex',
  alignItems: 'center',
  gap: timeBandBase.gap,
});
export const StaleBandIcon = style({ flexShrink: 0, opacity: config.opacity.P400 });
export const StaleBandLabel = style({ overflowWrap: 'anywhere', minInlineSize: 0 });
export const StaleBandRule = style({
  flex: `1 0 ${config.space.S200}`,
  borderBlockStart: `1px solid color-mix(in srgb, ${color.SurfaceVariant.ContainerLine} 65%, transparent)`,
});
export const StaleBandButton = style([
  stalePill,
  {
    marginInlineStart: 'auto',
    whiteSpace: 'normal',
    textAlign: 'center',
    overflowWrap: 'anywhere',
  },
]);

export const PinnedSection = style({
  marginBlockEnd: config.space.S300,
});

// A card the keys focused after a chord carries `data-key-focus` (compactCardKeys.ts): a browser
// shows no `:focus-visible` there, so the ring and the tint take that mark too.
const KEY_FOCUS = '[data-key-focus]:focus';
const focusRing = {
  outline: `${config.borderWidth.B300} solid ${color.Primary.Main}`,
  outlineOffset: '1px',
};

export const Spacer = style({
  all: 'unset',
  flexShrink: 0,
  overflowAnchor: 'none',
  transitionProperty: 'none',
  pointerEvents: 'none', // A press goes through to the list, and cannot leave the focus here.
  selectors: { '&:focus-visible': { ...focusRing, outlineOffset: '-2px' } },
});

const reducedMotion = '(prefers-reduced-motion: reduce)';
export const cardTint = keyframes({ from: { opacity: 0.16 }, to: { opacity: 0 } });
// The destination is the preview's own style (which may already have reduced opacity).
export const previewIn = keyframes({ from: { opacity: 0, translate: '0px 4px' } });
const changedCard = '&[data-compact-card-changed="true"]::after';

export const Card = style([
  DefaultReset,
  {
    display: 'flex',
    flexDirection: 'column',
    rowGap: config.space.S100,
    padding: `${config.space.S200} ${config.space.S300}`,
    border: `${config.borderWidth.B300} solid ${color.SurfaceVariant.ContainerLine}`,
    inlineSize: '100%',
    borderRadius: corner.card,
    vars: { [cardSurface]: color.SurfaceVariant.Container },
    backgroundColor: cardSurface,
    minInlineSize: 0,
    color: color.SurfaceVariant.OnContainer,
    textAlign: 'start',
    cursor: 'pointer',
    transition: transition(['background-color', 'border-color']),
    ':focus-visible': focusRing,
    selectors: {
      [`&${KEY_FOCUS}`]: focusRing,
      [changedCard]: { animation: `${cardTint} 1500ms ease-out` },
    },
    '@media': { [reducedMotion]: { selectors: { [changedCard]: { animation: 'none' } } } },
    // A tint over the card, clear at rest: a card whose thread just changed fades it out once
    // (`useShowChange` in CompactThreadCard.tsx), which repaints nothing of the card.
    position: 'relative',
    '::after': {
      content: "''",
      position: 'absolute',
      inset: 0,
      borderRadius: 'inherit',
      backgroundColor: color.Primary.Main,
      opacity: 0,
      pointerEvents: 'none',
    },
  },
]);

globalStyle('[data-compact-card-preview][data-compact-card-preview-in="true"]', {
  animation: `${previewIn} ${motion.duration.Slow} ${motion.easing.Decelerate}`,
  '@media': { [reducedMotion]: { animation: 'none' } },
});

// A card that holds controls of its own besides opening its thread (a call's row): the button
// that opens the thread fills the card's place for the summary.
export const CardButton = style([
  DefaultReset,
  {
    display: 'flex',
    flexDirection: 'column',
    rowGap: config.space.S100,
    inlineSize: '100%',
    minInlineSize: 0,
    color: 'inherit',
    textAlign: 'start',
    cursor: 'pointer',
    borderRadius: corner.control,
    ':focus-visible': focusRing,
    selectors: { [`&${KEY_FOCUS}`]: focusRing },
  },
]);

// The keyboard's focus on the card or its buttons tints it; a menu that hands focus back to its
// button after a tap or a click does not. A card showing scripted actions (the tour) takes the same tint.
globalStyle(
  `${CardShell}:has(:focus-visible, ${KEY_FOCUS}) ${Card}, ${CardShell}[data-actions-visible="true"] ${Card}, ${Card}:focus-visible, ${Card}${KEY_FOCUS}`,
  { vars: { [cardSurface]: activeCardSurface } }
);

// A touch screen keeps :hover on the card tapped last; only a pointer that can hover tints it.
globalStyle(`${CardShell}:hover ${Card}, ${Card}:hover`, {
  '@media': {
    '(hover: hover)': {
      vars: { [cardSurface]: activeCardSurface },
    },
  },
});

// Centered vertically with insetBlock + marginBlock: auto instead of translateY(-50%) so layout
// offset readers (such as TourSpotlight) measure its exact resting position.
export const CardAction = style({
  display: 'flex',
  gap: config.space.S100,
  backgroundColor: hoverTint,
  position: 'absolute',
  insetInlineEnd: config.space.S300,
  insetBlock: 0,
  marginBlock: 'auto',
  height: 'fit-content',
  placeItems: 'center',
  opacity: 0,
  pointerEvents: 'none',
  transition: transition(['opacity']),
  selectors: {
    '&::before': {
      content: "''",
      position: 'absolute',
      insetBlock: 0,
      insetInlineStart: `calc(-1 * ${config.space.S500})`,
      width: config.space.S500,
      pointerEvents: 'none',
      background: `linear-gradient(to right, transparent, ${hoverTint})`,
    },
  },
});

globalStyle(`${CardAction} ${KEY_FOCUS}`, focusRing);

export const CardQuickAction = style({});

export const CardMenuButton = style({
  '@media': {
    // A touch screen keeps :hover on the button tapped last, so after its menu closes the button
    // would stay tinted; there only the press itself and the keyboard's focus tint it.
    '(hover: none)': {
      selectors: {
        '&:hover:not(:focus-visible, :active)': { backgroundColor: 'transparent' },
      },
    },
  },
});

// Touch action bar placement: centers the 2.5rem menu button on the card's last row (24px tall,
// above an S200 padding and the border) and hides the hover quick actions. Activated by the touch
// media query or explicitly via data-touch-actions="true" (for the tour's touch/phone preview).
const touchRule = (target: string, rules: CSSProperties) => {
  const suffix = target.startsWith(':') ? target : ` ${target}`;
  globalStyle(`${CardShell}${suffix}`, { '@media': { [touchActions]: rules } });
  globalStyle(`${CardShell}[data-touch-actions="true"]${suffix}`, rules);
};

touchRule(CardAction, {
  insetInlineEnd: config.space.S100,
  insetBlockStart: 'auto',
  insetBlockEnd: `calc(${config.borderWidth.B300} + ${config.space.S200} + ${toRem(12)} - 1.25rem)`,
  marginBlock: 0,
  height: 'auto',
  opacity: 1,
  pointerEvents: 'auto',
  background: 'none',
});
touchRule(`${CardAction}::before`, { content: 'none' });
touchRule(CardQuickAction, { display: 'none' });
touchRule(CardMenuButton, { width: '2.5rem', height: '2.5rem' });

globalStyle(`[dir='rtl'] ${CardAction}::before`, {
  background: `linear-gradient(to left, transparent, ${hoverTint})`,
});

globalStyle(
  `${CardShell}:hover ${CardAction}, ${CardShell}:focus-within ${CardAction}, ${CardShell}[data-actions-visible="true"] ${CardAction}`,
  {
    opacity: 1,
    pointerEvents: 'auto',
  }
);

export const CardUnread = style({
  boxShadow: `inset ${toRem(3)} 0 0 ${color.Primary.Main}`,
});

globalStyle(`[dir='rtl'] ${CardUnread}`, {
  boxShadow: `inset -${toRem(3)} 0 0 ${color.Primary.Main}`,
});

export const CardResolved = style({
  borderColor: color.Success.ContainerLine,
  vars: { [cardSurface]: color.Success.Container },
  color: color.Success.OnContainer,
});

// A snoozed card goes amber the way a resolved one goes green, as the thread's banner does: the
// thread is set aside until its snooze ends.
export const CardSnoozed = style({
  borderColor: color.Warning.ContainerLine,
  vars: { [cardSurface]: color.Warning.Container },
  color: color.Warning.OnContainer,
});

export const CardIgnored = style({ opacity: 0.7 });

globalStyle(`${CardIgnored}:focus-within, ${CardShell}:focus-within ${CardIgnored}`, {
  opacity: 1,
});
globalStyle(`${CardIgnored}:hover, ${CardShell}:hover ${CardIgnored}`, {
  '@media': { '(hover: hover)': { opacity: 1 } },
});

export const CardLater = style({
  borderColor: color.Primary.ContainerLine,
  vars: { [cardSurface]: color.Primary.Container },
  color: color.Primary.OnContainer,
});
globalStyle(`${CardShell}:has(${CardLater})`, {
  vars: { [hoverTint]: color.Primary.ContainerHover },
});

globalStyle(`${CardShell}:has(${CardResolved})`, {
  vars: { [hoverTint]: color.Success.ContainerHover },
});
globalStyle(`${CardShell}:has(${CardSnoozed})`, {
  vars: { [hoverTint]: color.Warning.ContainerHover },
});

// A filled disc at the start of a tinted card's title. The card's tint alone can sit
// close to the surface's own hue (the green theme's cards are green too); the tint's own colour on
// a solid disc stands out from both the tint and the plain cards in every theme.
const TitleBadge = style({
  display: 'inline-grid',
  inlineSize: toRem(16),
  placeItems: 'center',
  blockSize: toRem(16),
  marginInlineEnd: config.space.S200,
  borderRadius: '50%',
  verticalAlign: toRem(-3),
});

export const ResolvedBadge = style([
  TitleBadge,
  { backgroundColor: color.Success.Main, color: color.Success.OnMain },
]);

export const SnoozedBadge = style([
  TitleBadge,
  { backgroundColor: color.Warning.Main, color: color.Warning.OnMain },
]);

export const LaterBadge = style([
  TitleBadge,
  { backgroundColor: color.Primary.Main, color: color.Primary.OnMain },
]);

// The live card can show the same check and mint surface before its optimistic update renders.
// Do not hide or move its controls; only the inert departing copy loses its action chrome.
globalStyle(`[data-motion-fold-copy] ${CardAction}`, { visibility: 'hidden' });
export const ResolveCueBadge = style([ResolvedBadge, { display: 'none' }]);
globalStyle(`[data-motion-fold] ${ResolveCueBadge}`, { display: 'inline-grid' });
globalStyle(`[data-motion-fold] :is(${LaterBadge}, ${SnoozedBadge})`, { display: 'none' });
globalStyle(`[data-motion-fold] ${Card}`, {
  backgroundColor: color.Success.Container,
  borderColor: color.Success.ContainerLine,
  color: color.Success.OnContainer,
});
globalStyle(`${CardShell}:has(> [data-motion-fold])`, {
  vars: { [hoverTint]: color.Success.ContainerHover },
});

export const IgnoredBadge = style({
  display: 'inline-flex',
  alignItems: 'center',
  gap: config.space.S100,
  paddingInline: config.space.S200,
  borderRadius: config.radii.R400,
  backgroundColor: color.Secondary.Container,
  color: color.Secondary.OnContainer,
  whiteSpace: 'nowrap',
});

export const WaitingBadge = style([
  IgnoredBadge,
  {
    backgroundColor: color.Warning.Container,
    color: color.Warning.OnContainer,
    fontWeight: 500,
    minInlineSize: 0,
    maxInlineSize: '100%',
  },
]);
globalStyle(`${WaitingBadge} > svg`, { flexShrink: 0 });

export const TitleRow = style({
  display: 'flex',
  alignItems: 'baseline',
  gap: config.space.S200,
  minWidth: 0,
});

export const TitleText = style({
  minWidth: 0,
  flex: 1,
  overflowWrap: 'anywhere',
  display: '-webkit-box',
  WebkitBoxOrient: 'vertical',
  WebkitLineClamp: '2',
  overflow: 'hidden',
  '@media': {
    // Match the desktop screen class. Keep the B300 line height and the tour's phone titles.
    [`(min-width: ${TABLET_MAX_WIDTH + 1}px)`]: {
      selectors: {
        '&&:not([data-touch-actions="true"] *)': {
          fontSize: config.fontSize.T300,
          fontWeight: config.fontWeight.W600,
        },
      },
    },
  },
});

// A fixed slot for the short ages ("now", "1m", "59m", "23h"): a label that ticks to another
// width would wrap the title beside it again, and the card would change its height on screen.
export const TimeText = style({
  whiteSpace: 'nowrap',
  flexShrink: 0,
  minInlineSize: '4ch',
  textAlign: 'end',
  fontVariantNumeric: 'tabular-nums',
});

export const TimeTextUnread = style({
  // MainActive keeps 4.5:1 on the dark theme's cards, where Main has 4.0:1.
  color: color.Primary.MainActive,
  fontWeight: 600,
  opacity: 1,
});

// On a tinted or a hovered card MainActive can fall under 4.5:1 (4.2:1 on the orange theme's
// green and its hovered grey), and MainLine too once a tinted card is hovered (4.1:1); MainLine
// with a quarter of OnContainer keeps 4.7:1 or more on all of them, in every theme.
const unreadTimeStrong = {
  color: `color-mix(in srgb, ${color.Primary.MainLine} 75%, ${color.Primary.OnContainer})`,
};
globalStyle(
  `${CardResolved} ${TimeTextUnread}, ${CardSnoozed} ${TimeTextUnread}, ${CardShell}:has(:focus-visible, ${KEY_FOCUS}) ${TimeTextUnread}, ${CardShell}[data-actions-visible="true"] ${TimeTextUnread}`,
  unreadTimeStrong
);
globalStyle(`${CardShell}:hover ${TimeTextUnread}, ${Card}:hover ${TimeTextUnread}`, {
  '@media': { '(hover: hover)': unreadTimeStrong },
});

export const MessagePreview = style({
  display: 'flex',
  alignItems: 'center',
  minWidth: 0,
});

export const MessageText = style({
  minWidth: 0,
  flex: 1,
});

// One line, so every card keeps one height: the byline and tags end in an ellipsis instead of
// wrapping.
export const MetadataRow = style({
  display: 'flex',
  alignItems: 'center',
  gap: config.space.S200,
  minWidth: 0,
  minHeight: toRem(24),
});

// The row's marks after the writers (the resolver's byline, a plugin's badges, the tags): one line
// of them, and a second, hidden one for those that do not fit, so a mark shows whole or not at
// all. They take only the room the writers and the stats leave (a zero basis), so they give way
// first. A mark wider than the whole line is hidden too, except for waiting badges and resolver
// bylines: they fit the line and truncate their text. A badge taller than the row loses its bottom.
export const Chips = style({
  display: 'flex',
  flex: '1 1 0',
  flexWrap: 'wrap',
  alignItems: 'center',
  alignContent: 'flex-start',
  columnGap: config.space.S200,
  minInlineSize: 0,
  blockSize: toRem(24),
  overflow: 'hidden',
  selectors: {
    [`&:has(> ${WaitingBadge})`]: {
      // Keep the icon, its label gap, and both sides of the pill ahead of schedule text.
      minInlineSize: `calc(${toRem(12)} + ${config.space.S100} + 2 * ${config.space.S200})`,
    },
  },
  // A zero-width strut makes the first line the row's height, so its marks sit centred on it.
  '::before': {
    content: "''",
    blockSize: toRem(24),
    marginInlineEnd: `calc(-1 * ${config.space.S200})`,
  },
});

// Room for the menu button that sits at the end of this row on touch (2.5rem, 4px from the card's
// edge, past its 12px padding), and 4px clear of it; only the compact view's card shell has it.
touchRule(`:has(${CardAction}) ${MetadataRow}`, { paddingInlineEnd: toRem(36) });

export const Participants = style({
  display: 'flex',
  alignItems: 'center',
  flexShrink: 0,
});

export const ParticipantAvatar = style({
  flexShrink: 0,
});

// Folds clips the avatar's contents. The badge sits outside it but in the same stack layer.
export const ParticipantAvatarFrame = style({ display: 'flex', position: 'relative' });

export const ParticipantModelBadge = style({
  position: 'absolute',
  insetBlockEnd: toRem(-2),
  insetInlineEnd: toRem(-2),
  inlineSize: toRem(14),
  blockSize: toRem(14),
  display: 'grid',
  placeItems: 'center',
  pointerEvents: 'none',
  boxSizing: 'border-box',
  borderRadius: '50%',
  border: `1px solid ${color.Surface.ContainerLine}`,
  backgroundColor: color.Surface.Container,
  color: color.Surface.OnContainer,
  boxShadow: `0 0 0 1.5px ${fallbackVar(cardSurface, color.SurfaceVariant.Container)}`,
});

export const ResolutionByline = style({
  display: 'inline-flex',
  alignItems: 'center',
  columnGap: config.space.S100,
  minWidth: 0,
  // No wider than the marks' line, so a long name stays on it and ends in an ellipsis rather than
  // wrapping onto the hidden line (a line breaks before its items shrink).
  maxInlineSize: '100%',
  // Success.Main has 3.9:1 on the light theme's resolved card.
  color: color.Success.OnContainer,
  fontWeight: 500,
});

export const ChipLabel = style({
  minInlineSize: 0,
  overflow: 'hidden',
  textOverflow: 'ellipsis',
  whiteSpace: 'nowrap',
});

export const StreamingStatus = style({
  display: 'inline-flex',
  alignItems: 'center',
  columnGap: config.space.S100,
  whiteSpace: 'nowrap',
  flexShrink: 0,
});

// On a phone the dot alone says an agent is writing (the time beside the title already says
// "now"), and the word's room goes to the badges and tags.
export const StreamingLabel = style({
  '@media': { [touchActions]: { display: 'none' } },
});

export const Stats = style({
  display: 'inline-flex',
  alignItems: 'center',
  columnGap: config.space.S200,
  // Past the marks, a long snooze or schedule label gives way to the count, which keeps its size.
  minWidth: 0,
  marginInlineStart: 'auto',
});

// iOS needs a stable hit target when decoration disappears during a tap.
// Leave participant and plugin badges, tooltips and separate controls hit-testable.
globalStyle(
  `[data-compact-ios] button[data-thread-root-id] :is(${StreamingStatus}, ${TitleBadge}, ${IgnoredBadge}, ${ResolutionByline}, ${TitleText} mark, ${MessageText} mark)`,
  { pointerEvents: 'none' }
);

export const AlertCard = style({});
// An actual badge can arrive after the card renders; only empty plugin slots are decoration-free.
const alertBadge = `${Chips} > :not([data-compact-plugin-badge]:empty)`;
const plainAlert = `${AlertCard}:not(:has(${alertBadge}))`;
globalStyle(plainAlert, {
  display: 'grid',
  gridTemplateColumns: 'auto minmax(0, 1fr)',
  columnGap: config.space.S200,
  alignItems: 'center',
  minBlockSize: toRem(44),
});
globalStyle(`${plainAlert} > ${TitleRow}`, { gridArea: '1 / 2', alignItems: 'center' });
globalStyle(`${plainAlert} > ${MetadataRow}`, { display: 'contents' });
globalStyle(`${plainAlert} ${Participants}`, { gridArea: '1 / 1' });
globalStyle(`${plainAlert} :is(${MessagePreview}, ${Chips}, ${Stats})`, { display: 'none' });

// Unlike a normal card's overlay, the controls size their column beside the only line of text.
// The full-size button uses those same columns and remains the card's surface and click target.
const alertTrack = `[data-compact-card-swipe="track"]:has(> ${AlertCard}):has(> ${CardAction}):not(:has(> ${AlertCard} ${alertBadge}))`;
const alertWithActions = `${alertTrack} > ${AlertCard}`;
globalStyle(alertTrack, {
  containerType: 'inline-size',
  display: 'grid',
  gridTemplateColumns: 'auto minmax(0, 1fr) auto auto',
  columnGap: config.space.S200,
});
globalStyle(alertWithActions, { gridArea: '1 / 1 / 2 / -1', gridTemplateColumns: 'subgrid' });
globalStyle(`${alertWithActions} > ${TitleRow}`, { display: 'contents' });
globalStyle(`${alertWithActions} ${TitleText}`, { gridArea: '1 / 2' });
globalStyle(`${alertWithActions} ${TimeText}`, { gridArea: '1 / 4' });
globalStyle(`${alertTrack} > ${CardAction}`, {
  gridArea: '1 / 3',
  alignSelf: 'center',
  position: 'relative',
  insetBlock: 'auto',
  insetInline: 'auto',
  marginBlock: 0,
  background: 'none',
});
globalStyle(`${alertTrack} > ${CardAction}::before`, { content: 'none' });
// In narrow columns, keep room for the title and offer the same actions through the menu.
globalStyle(`${alertTrack} ${CardQuickAction}`, {
  '@container': { [`(max-width: ${toRem(COMPACT_COLUMN_MIN_WIDTH_PX)})`]: { display: 'none' } },
});
touchRule(`${alertWithActions} ${TimeText}`, { gridArea: '1 / 3' });
touchRule(`${alertTrack} > ${CardAction}`, {
  gridArea: '1 / 4',
  marginInlineEnd: config.space.S100,
});

export const ScheduledIndicator = style({
  minWidth: 0,
  whiteSpace: 'nowrap',
});

// When the snooze ends, in the card's amber as the resolver's byline is in its green; the badge
// before the title carries the icon, and the scheduled task beside it keeps the quiet colour.
export const SnoozedIndicator = style({
  maxWidth: toRem(180),
  color: color.Warning.OnContainer,
  fontWeight: 500,
});

export const LaterIndicator = style({
  maxWidth: toRem(180),
  color: color.Primary.OnContainer,
  fontWeight: 500,
});
globalStyle(`${CardResolved} ${LaterIndicator}, ${CardSnoozed} ${LaterIndicator}`, {
  color: 'inherit',
});

export const ReplyCount = style({
  display: 'inline-flex',
  flexShrink: 0,
  alignItems: 'center',
  gap: toRem(3),
  whiteSpace: 'nowrap',
});

// Secondary text on tinted cards needs this opacity to keep AA contrast in every palette.
globalStyle(
  [CardResolved, CardSnoozed, CardLater]
    .flatMap((tint) => [`${tint} ${MessageText}`, `${tint} ${StreamingStatus}`])
    .join(', '),
  { opacity: config.opacity.P400 }
);
