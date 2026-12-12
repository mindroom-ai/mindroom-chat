import { createVar, globalStyle, style } from '@vanilla-extract/css';
import { color, config, toRem } from 'folds';
import { transition } from '../../ui/styles/transition';
import { touchTarget } from '../../ui/styles/touchTarget';
import { quietNavInk } from '../ListNavigation.css';
import { StackedCategoryButton } from '../room-nav/RoomNavCategoryButton.css';

export const CategoryHeader = style({
  flexWrap: 'wrap',
  gap: toRem(4),
});
export const CategoryToggle = style({
  maxInlineSize: '100%',
  minBlockSize: toRem(34),
  selectors: { '&&': { flexBasis: 'max-content', paddingInline: 0, gap: toRem(3) } },
});
globalStyle(`${CategoryToggle} > span > span`, {
  fontSize: toRem(13),
  fontWeight: 650,
  color: 'inherit',
  opacity: 1,
  letterSpacing: '-0.02em',
  whiteSpace: 'normal',
  overflowWrap: 'anywhere',
});
export const HeaderControls = style({
  display: 'flex',
  flexWrap: 'wrap',
  gap: toRem(4),
  maxInlineSize: '100%',
});

export const HeaderToggle = style([
  touchTarget(toRem(1), '', { blockReach: toRem(3) }),
  {
    display: 'flex',
    alignItems: 'center',
    gap: toRem(4),
    minBlockSize: toRem(28),
    paddingInline: toRem(2),
    border: 0,
    borderRadius: toRem(5),
    background: 'none',
    color: 'inherit',
    font: 'inherit',
    fontSize: toRem(11.5),
    fontWeight: 530,
    textAlign: 'start',
    overflowWrap: 'anywhere',
    cursor: 'pointer',
    ':focus-visible': { outline: `2px solid ${color.Primary.Main}` },
    '@media': {
      '(hover: hover)': { ':hover': { backgroundColor: color.Background.ContainerHover } },
    },
  },
]);

const slide = createVar();
export const SwitchMark = style({
  position: 'relative',
  flex: 'none',
  inlineSize: toRem(18),
  blockSize: toRem(11),
  boxSizing: 'border-box',
  border: `1px solid ${color.Background.ContainerLine}`,
  borderRadius: config.radii.Pill,
  backgroundColor: color.Background.ContainerActive,
  vars: { [slide]: toRem(7) },
  selectors: {
    '&:dir(rtl)': { vars: { [slide]: toRem(-7) } },
    '&::after': {
      content: '""',
      position: 'absolute',
      insetInlineStart: toRem(1),
      insetBlockStart: toRem(1),
      inlineSize: toRem(7),
      blockSize: toRem(7),
      backgroundColor: color.Background.OnContainer,
      borderRadius: config.radii.Pill,
    },
    [`${HeaderToggle}[aria-pressed=true] &`]: {
      backgroundColor: color.Primary.Main,
      borderColor: color.Primary.Main,
    },
    [`${HeaderToggle}[aria-pressed=true] &::after`]: {
      transform: `translateX(${slide})`,
      backgroundColor: color.Primary.OnMain,
    },
  },
  '@media': {
    '(prefers-reduced-motion: no-preference)': {
      selectors: { '&::after': { transition: transition(['transform']) } },
    },
    '(forced-colors: active)': {
      forcedColorAdjust: 'none',
      backgroundColor: 'Canvas',
      borderColor: 'ButtonText',
      selectors: {
        '&::after': { backgroundColor: 'ButtonText' },
        [`${HeaderToggle}[aria-pressed=true] &`]: {
          backgroundColor: 'Highlight',
          borderColor: 'Highlight',
        },
        [`${HeaderToggle}[aria-pressed=true] &::after`]: { backgroundColor: 'HighlightText' },
      },
    },
  },
});

export const GroupToggle = style([
  StackedCategoryButton,
  {
    inlineSize: '100%',
    minBlockSize: toRem(29),
    borderRadius: toRem(5),
    '@media': {
      '(hover: hover)': { ':hover': { backgroundColor: color.Background.ContainerHover } },
    },
  },
]);
globalStyle(`${GroupToggle} > span > span`, { color: quietNavInk, opacity: 1 });
export const GroupCount = style({
  fontSize: toRem(11),
  fontVariantNumeric: 'tabular-nums',
  color: quietNavInk,
  paddingInlineEnd: toRem(4),
});

export const CategoryState = style({
  padding: `${config.space.S200} ${config.space.S300}`,
  color: color.Background.OnContainer,
});

export const RecentlyOpenedPanel = style({
  position: 'relative',
  display: 'flex',
  flex: 'none',
  flexDirection: 'column',
  padding: config.space.S200,
  paddingInlineEnd: 0,
  minHeight: 0,
  selectors: {
    '&::before': {
      content: "''",
      position: 'absolute',
      top: 0,
      insetInline: config.space.S400,
      height: config.borderWidth.B300,
      backgroundColor: color.Background.ContainerLine,
      pointerEvents: 'none',
    },
    '&[data-live-dock]': { paddingInlineStart: toRem(11), paddingBlockStart: toRem(12) },
    '&[data-live-dock]::before': { insetInline: 0 },
    '&[data-collapsed=true]': {
      maxHeight: 'none',
    },
  },
});

export const RecentlyOpenedResizeHandle = style({
  position: 'absolute',
  zIndex: 1,
  top: '-6px',
  insetInline: 0,
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'center',
  height: '12px',
  cursor: 'row-resize',
  touchAction: 'none',
  userSelect: 'none',
  selectors: { '[data-live-dock] > &': { top: 0, height: toRem(10) } },
  ':focus-visible': {
    outline: `${config.borderWidth.B300} solid ${color.Primary.Main}`,
    outlineOffset: `calc(-1 * ${config.borderWidth.B300})`,
  },
});

export const RecentlyOpenedResizeGrip = style({
  width: config.space.S700,
  height: '3px',
  borderRadius: '999px',
  backgroundColor: color.Background.ContainerLine,
  transition: transition(['background-color']),
  selectors: {
    '[data-live-dock] &': {
      width: toRem(23),
      height: toRem(2),
      backgroundColor: `color-mix(in srgb, ${color.Background.OnContainer} 42%, transparent)`,
    },
    [`.${RecentlyOpenedResizeHandle}:hover &, .${RecentlyOpenedResizeHandle}:focus-visible &`]: {
      backgroundColor: color.Primary.Main,
    },
  },
});

export const RecentlyOpenedCategory = style({
  display: 'flex',
  flex: '1 1 auto',
  flexDirection: 'column',
  minHeight: 0,
  // If the dock's chrome leaves less than one row, scroll it and the list together.
  selectors: { '[data-live-dock] > &': { overflow: 'hidden auto' } },
});

// The list scrolls through folds' Scroll, which sets height: 100%. That only
// resolves to the right number inside a box whose height the flex layout has
// already decided, so the sizing lives here and the scrolling lives on the
// child - the same split PageNavContent uses for the room list above.
export const RecentlyOpenedListViewport = style({
  display: 'flex',
  flex: '1 1 auto',
  flexDirection: 'column',
  minHeight: 0,
  selectors: { '[data-live-dock] &': { minHeight: toRem(36) } },
});

// No paddingInlineEnd: Scroll reserves an 8px gutter for its own scrollbar, and
// the room list above pads to 0 on that side for the same reason. Adding more
// here would step the two lists out of alignment.
export const RecentlyOpenedList = style({
  overscrollBehavior: 'contain',
  paddingBottom: config.space.S200,
});

// Recently Opened rows are two text lines.
// folds line boxes leave 3px of half-leading on each side.
// The old 4px column gap made lines inside a row 10px apart while adjacent rows were only 6px apart.
// That spacing grouped each title with the next row's room name.
// Moving the 4px to the row boundary inverts the proximity without changing the 42px pitch.
export const RecentlyOpenedEntry = style({
  position: 'relative',
  selectors: {
    '& + &': {
      marginTop: config.space.S100,
    },
    // The hairline sits inside the 4px band.
    // Absolute positioning costs no layout height and keeps it outside each hovered row's rounded rect.
    // Insets match NavItemContent's text paddings.
    // The integral -2px offset keeps a 1px rule crisp at DPR 1 instead of antialiasing across two device pixels.
    '& + &::before': {
      content: '""',
      position: 'absolute',
      top: `calc(-1 * ${config.space.S100} / 2)`,
      insetInlineEnd: config.space.S300,
      insetInlineStart: config.space.S200,
      height: config.borderWidth.B300,
      backgroundColor: color.Background.ContainerLine,
      pointerEvents: 'none',
    },
  },
});

const liveSelection = `color-mix(in srgb, ${color.Primary.Container} 84%, ${color.Background.ContainerActive})`;
export const Entry = style({
  position: 'relative',
  selectors: {
    '&&': { borderRadius: toRem(8), fontSize: toRem(13) },
    '&&[data-selected=true]': {
      backgroundColor: liveSelection,
      color: `color-mix(in srgb, ${color.Primary.OnContainer} 65%, ${color.Background.OnContainer})`,
    },
  },
  '@media': {
    '(forced-colors: active)': {
      selectors: {
        '&&[data-selected=true]': { outline: '1px solid Highlight', outlineOffset: '-1px' },
      },
    },
  },
});
export const EntryContent = style({ selectors: { '&&': { paddingInlineStart: toRem(5) } } });
export const EntryStatus = style({
  fontSize: toRem(16),
  flexShrink: 0,
  color: `color-mix(in srgb, ${color.Warning.Main} 82%, ${color.Background.OnContainer})`,
  selectors: {
    '&[data-working]': {
      color: `color-mix(in srgb, ${color.Success.Main} 82%, ${color.Primary.Main})`,
    },
  },
});

export const EntryStatusSlot = style({
  position: 'relative',
  display: 'inline-flex',
  flex: 'none',
});
globalStyle(`${EntryStatusSlot} > span`, {
  position: 'absolute',
  insetBlockStart: toRem(-2),
  insetInlineEnd: toRem(-2),
  inlineSize: toRem(4),
  blockSize: toRem(4),
});

export const EntrySummary = style({
  minWidth: 0,
  selectors: {
    [`${Entry} &&`]: { opacity: 1, color: 'inherit', fontWeight: 'inherit' },
    [`${Entry}[data-highlight=false]:not([data-selected=true]) &&`]: { color: quietNavInk },
    [`${Entry}[data-selected=true] &&`]: { fontWeight: 600 },
  },
});

export const EntryUnreadDot = style({
  width: '6px',
  height: '6px',
  flexShrink: 0,
  borderRadius: '999px',
  backgroundColor: color.Primary.Main,
  '@media': { '(forced-colors: active)': { border: '2px solid Highlight' } },
});

export const EntryActions = style({
  position: 'absolute',
  insetBlock: 0,
  insetInlineEnd: 0,
  paddingInlineStart: config.space.S600,
  opacity: 0,
  visibility: 'hidden',
  pointerEvents: 'none',
  borderRadius: 'inherit',
  background: `linear-gradient(to right, transparent, ${color.Background.ContainerHover} 45%)`,
  transition: transition(['opacity']),

  selectors: {
    [`.${Entry}:hover &, .${Entry}:focus-within &`]: {
      opacity: 1,
      visibility: 'visible',
      pointerEvents: 'auto',
    },
    [`.${Entry}[data-selected='true'] &`]: {
      background: `linear-gradient(to right, transparent, ${liveSelection} 45%)`,
    },
    'html[dir=rtl] &': {
      background: `linear-gradient(to left, transparent, ${color.Background.ContainerHover} 45%)`,
    },
    [`html[dir=rtl] .${Entry}[data-selected='true'] &`]: {
      background: `linear-gradient(to left, transparent, ${liveSelection} 45%)`,
    },
  },
});

export const EntryPinButtonPinned = style({
  color: color.Primary.Main,
});

export const EntryTooltip = style({
  padding: config.space.S300,
});

export const EntryTooltipDetails = style({
  display: 'grid',
  gridTemplateColumns: 'auto minmax(0, 1fr)',
  gap: `${config.space.S100} ${config.space.S300}`,
  alignItems: 'baseline',
});

// The plugins' details, under a rule, hidden while none of them drew anything.
export const EntryTooltipPluginDetails = style({
  position: 'relative',
  borderBlockStart: `${config.borderWidth.B300} solid ${color.Surface.ContainerLine}`,
  paddingBlockStart: config.space.S200,
  selectors: {
    '&:not(:has([data-thread-detail]:not(:empty)))': { display: 'none' },
  },
});

// A detail is at most 320px wide, whatever it holds, and so is what it adds to the card's width.
globalStyle(`${EntryTooltipPluginDetails} > [data-thread-detail]`, { maxWidth: toRem(320) });

// The rule between two details spans the card, not just the capped detail: the detail's own
// border (ThreadDetailsList) keeps its place but not its color, and a line over the group's
// width is drawn where it was.
const followingDetail = `${EntryTooltipPluginDetails} > [data-thread-detail]:not(:empty) ~ [data-thread-detail]:not(:empty)`;
globalStyle(followingDetail, { borderBlockStartColor: 'transparent' });
globalStyle(`${followingDetail}::before`, {
  content: '""',
  position: 'absolute',
  insetInline: 0,
  blockSize: config.borderWidth.B300,
  marginBlockStart: `calc(-1 * (${config.borderWidth.B300} + ${config.space.S200}))`,
  backgroundColor: color.Surface.ContainerLine,
});

export const OutsideLink = style({
  flexShrink: 0,
  marginInlineEnd: config.space.S300,
});
