import { globalStyle, style } from '@vanilla-extract/css';
import { color, config, toRem } from 'folds';
import { transition } from '../../ui/styles/transition';
import { Segment, Segments } from '../../ui/styles/Segmented.css';
import { touchTarget } from '../../ui/styles/touchTarget';

const compactHeader = '(max-width: 13rem)';

export const CategoryHeader = style({ containerType: 'inline-size' });
export const CategoryToggle = style({ minInlineSize: 0, whiteSpace: 'nowrap' });
export const HeaderControls = style([Segments, { flexShrink: 0 }]);

// Use the gap to the first thread row without increasing the dock header's height.
export const HeaderToggle = style([
  Segment,
  touchTarget(toRem(1), '', { blockReach: toRem(2) }),
  { display: 'flex', alignItems: 'center', whiteSpace: 'nowrap' },
]);

// At normal widths, labels alone leave room for the dock title. Icons are the narrow fallback.
export const HeaderToggleIcon = style({
  display: 'none',
  '@container': {
    [compactHeader]: { display: 'block' },
  },
});

export const HeaderToggleLabel = style({
  '@container': {
    [compactHeader]: { display: 'none' },
  },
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

export const Entry = style({
  position: 'relative',
});

export const EntrySummary = style({
  minWidth: 0,
});

export const EntryUnreadDot = style({
  width: '6px',
  height: '6px',
  flexShrink: 0,
  borderRadius: '999px',
  backgroundColor: color.Primary.Main,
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
      background: `linear-gradient(to right, transparent, ${color.Background.ContainerActive} 45%)`,
    },
    'html[dir=rtl] &': {
      background: `linear-gradient(to left, transparent, ${color.Background.ContainerHover} 45%)`,
    },
    [`html[dir=rtl] .${Entry}[data-selected='true'] &`]: {
      background: `linear-gradient(to left, transparent, ${color.Background.ContainerActive} 45%)`,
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
