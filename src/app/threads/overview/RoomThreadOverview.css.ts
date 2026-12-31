import { createContainer, createVar, fallbackVar, globalStyle, style } from '@vanilla-extract/css';
import { color, config, toRem } from 'folds';
import { corner } from '../../ui/styles/corners';
import { menuSurface } from '../../ui/glass/Surface.css';
import { motion } from '../../ui/styles/Motion.css';
import { transition } from '../../ui/styles/transition';
import {
  glassFloating,
  glassOverFadingBackdrop,
  glassScrollPanel,
  glassSurface,
} from '../../ui/styles/Glass.css';
import { touchTarget } from '../../ui/styles/touchTarget';

export const PHONE_BAR = '(max-width: 26rem)';
const overviewWidth = createContainer();
const toolbarPadding = config.space.S200;
// Match the visible button corners at the padding plus the outer hairline.
const overviewRadius = `calc(${corner.control} + ${toolbarPadding} + ${config.borderWidth.B300})`;

export const Overview = style([
  glassSurface({ level: 'panel', variant: 'SurfaceVariant' }),
  glassFloating,
  glassOverFadingBackdrop,
  glassScrollPanel,
  {
    margin: `${config.space.S200} ${config.space.S300}`,
    // Leave room for the quick toggles and split Clear without shrinking their touch targets.
    '@media': {
      [PHONE_BAR]: { marginInline: config.space.S100 },
      // Let the toolbar query its width without changing the container its controls use.
      '(pointer: fine)': { containerName: overviewWidth, containerType: 'inline-size' },
    },
    position: 'relative',
    minWidth: 0,
    borderRadius: overviewRadius,
    padding: toolbarPadding,
    border: `${config.borderWidth.B300} solid ${color.SurfaceVariant.ContainerLine}`, // room-light.png: a line outside the glass rim
  },
]);

export const ConversationOverview = style({
  selectors: {
    '&&': { marginBlock: config.space.S100 },
  },
});

const NARROW_BAR_WIDTH = '40rem';
/** At this toolbar width, layout options and toggles fold to their icons. */
export const NARROW_BAR = `(max-width: ${NARROW_BAR_WIDTH})`;
export const TIGHT_BAR = '(max-width: 36rem)';
// Fold secondary copy when the desktop members drawer crowds the toolbar.
export const COMPACT_LABEL_BAR = '(max-width: 50rem)';
const COMPACT_GAP_BAR = `${overviewWidth} (width > ${NARROW_BAR_WIDTH}) and ${COMPACT_LABEL_BAR}`;
const toolbarGap = createVar();
const toolbarControlSize = createVar();
export const TOOLBAR_CONTROL_SIZE = fallbackVar(toolbarControlSize, toRem(32));
export const SPLIT_CONTROL_SIZE = `calc(${TOOLBAR_CONTROL_SIZE} - 2 * ${config.borderWidth.B300})`;

export const ToolbarHeader = style({
  display: 'flex',
  // Wrap controls into recognizable rows when the room is narrow.
  flexWrap: 'wrap',
  containerType: 'inline-size',
  position: 'relative',
  // iOS 17 WebKit isolates this inline-size container. Keep its popovers above
  // the glassSurface specular rim (z-index: 2 in Glass.css.ts).
  zIndex: 3,
  placeItems: 'center start',
  vars: { [toolbarGap]: config.space.S200 },
  columnGap: toolbarGap,
  rowGap: config.space.S100,
  '@media': {
    [PHONE_BAR]: { vars: { [toolbarGap]: config.space.S100 } },
    // Fit a two-digit count without reducing the controls' touch height.
    '(pointer: coarse) and (max-width: 375px)': { vars: { [toolbarGap]: toRem(3) } },
    // Keep adjacent 44px hit layers apart even when hit-testing rounds a fractional point.
    '(pointer: coarse)': { rowGap: `calc(${config.space.S300} + 1px)` },
    // A 28px tight-tablet control reaches 8px above and below its row.
    '(pointer: coarse) and (width > 26rem)': { rowGap: `calc(${config.space.S400} + 1px)` },
  },
  // Keep the labeled controls together beside the members drawer without reducing touch reach.
  '@container': { [COMPACT_GAP_BAR]: { vars: { [toolbarGap]: config.space.S100 } } },
});

// The container query applies to the toolbar's children, not the toolbar itself.
globalStyle(`${ToolbarHeader} > *`, {
  '@media': {
    '(width > 26rem)': {
      '@container': { [TIGHT_BAR]: { vars: { [toolbarControlSize]: toRem(28) } } },
    },
  },
});

globalStyle(`${ToolbarHeader} > :is([data-sort-by], :has(> [data-time-filter-button]))`, {
  '@container': { '(width > 36rem)': { marginInlineStart: config.space.S100 } },
});

export const ToolbarWithCleanup = style({});
export const BarToggleLabel = style({
  '@container': {
    [NARROW_BAR]: { display: 'none' },
    [COMPACT_LABEL_BAR]: {
      selectors: { [`${ToolbarWithCleanup} &`]: { display: 'none' } },
    },
  },
});

export const TightTriggerLabel = style({
  display: 'contents',
  '@container': { [TIGHT_BAR]: { display: 'none' } },
});
export const TightTriggerIcon = style({
  display: 'none',
  '@container': { [TIGHT_BAR]: { display: 'inline-flex' } },
});

// An invisible, zero-height copy of the total (`data-reserve`) makes the count as wide as the total,
// so changing filters does not shift the controls after it. Generated content stays out of the count's
// text and accessible name.
export const CompactCountValue = style({
  fontVariantNumeric: 'tabular-nums',
  selectors: {
    '&::after': {
      content: 'attr(data-reserve)',
      display: 'block',
      blockSize: 0,
      overflow: 'hidden',
      visibility: 'hidden',
    },
  },
});

const TOOLBAR_HALF_GAP = `calc(${fallbackVar(toolbarGap, config.space.S200)} / 2)`;
// The hit layer starts at the padding box: allow half the gap plus the button's border.
const TOOLBAR_INLINE_REACH = `calc(${TOOLBAR_HALF_GAP} + ${config.borderWidth.B300})`;
// The touch layer clamps to 44px, using 6px beyond a 32px control or 8px beyond a 28px one.
const TOOLBAR_BLOCK_REACH = `calc(${toRem(8)} + ${config.borderWidth.B300})`;

// Scale the contents, not the native button or its extended touch target.
export const ButtonFace = style({
  display: 'inline-flex',
  alignItems: 'center',
  columnGap: config.space.S100,
  minInlineSize: 0,
  '@media': {
    '(prefers-reduced-motion: no-preference)': {
      transition: transition(['transform']),
      selectors: { 'button:active:not(:disabled) > &': { transform: 'scale(0.95)' } },
    },
  },
});

// Extend the controls’ hit areas into the gaps between them.
export const ToggleButton = style([
  touchTarget(TOOLBAR_INLINE_REACH, '', { blockReach: TOOLBAR_BLOCK_REACH, layer: '::before' }),
  {
    position: 'relative',
    display: 'inline-grid',
    placeItems: 'center',
    width: TOOLBAR_CONTROL_SIZE,
    height: TOOLBAR_CONTROL_SIZE,
    minWidth: TOOLBAR_CONTROL_SIZE,
    padding: 0,
    boxSizing: 'border-box',
    borderRadius: corner.control,
    border: `${config.borderWidth.B300} solid ${color.SurfaceVariant.ContainerLine}`,
    backgroundColor: color.SurfaceVariant.Container,
    color: color.SurfaceVariant.OnContainer,
    opacity: '0.72',
    cursor: 'pointer',
    font: 'inherit',
    transition: transition(['background-color', 'border-color', 'opacity'], motion.duration.Normal),

    // Only a pointer that can hover tints the button: a touch screen keeps :hover on the
    // button tapped last, so a toggle tapped off still looked on.
    '@media': {
      '(hover: hover)': {
        selectors: { '&:hover': { backgroundColor: color.SurfaceVariant.ContainerHover } },
      },
    },
    selectors: {
      '&:focus-visible': {
        outline: `2px solid ${color.Primary.Main}`,
        outlineOffset: '1px',
      },
    },
  },
]);

export const SortButton = style([
  touchTarget(TOOLBAR_INLINE_REACH, '', { blockReach: TOOLBAR_BLOCK_REACH }),
  {
    display: 'inline-flex',
    placeItems: 'center',
    flexShrink: 0,
    height: TOOLBAR_CONTROL_SIZE,
    minWidth: TOOLBAR_CONTROL_SIZE,
    paddingInline: config.space.S200,
    boxSizing: 'border-box',
    borderRadius: corner.control,
    border: `${config.borderWidth.B300} solid ${color.SurfaceVariant.ContainerLine}`,
    backgroundColor: color.SurfaceVariant.Container,
    color: color.SurfaceVariant.OnContainer,
    cursor: 'pointer',
    whiteSpace: 'nowrap',
    transition: transition(['background-color', 'border-color'], motion.duration.Normal),

    '@container': {
      [TIGHT_BAR]: { paddingInline: config.space.S100, justifyContent: 'center' },
    },
    '@media': {
      '(hover: hover)': {
        selectors: { '&:hover': { backgroundColor: color.SurfaceVariant.ContainerHover } },
      },
    },
    selectors: {
      '&:focus-visible': {
        outline: `2px solid ${color.Primary.Main}`,
        outlineOffset: '1px',
      },
    },
  },
]);

export const SortButtonActive = style({
  backgroundColor: color.Primary.Container,
  borderColor: color.Primary.ContainerLine,
  color: color.Primary.OnContainer,

  '@media': {
    '(hover: hover)': {
      selectors: { '&:hover': { backgroundColor: color.Primary.ContainerHover } },
    },
  },
});

export const CleanUpLabel = style({
  '@container': { [COMPACT_LABEL_BAR]: { display: 'none' } },
});

// A toolbar chip whose check carries the accent: an offer, not a filter that is on.
export const CleanUpButton = style({ fontVariantNumeric: 'tabular-nums' });
// PHONE_BAR sizes outer spacing by viewport and hides this control by container; ThreadInfoPopover keeps cleanup reachable regardless of sort or filters.
export const CompactCleanUpButton = style({
  '@container': { [PHONE_BAR]: { display: 'none' } },
});
export const CleanUpIcon = style({ color: color.Primary.Main });

export const ToolbarSortLock = style({
  '@media': { '(pointer: coarse)': { '@container': { [PHONE_BAR]: { display: 'none' } } } },
});

const lockedPaint = {
  backgroundColor: color.Warning.Container, // the order holds still while locked
  borderColor: color.Warning.ContainerLine,
  color: color.Warning.OnContainer,
  opacity: '1',
} as const;
const lockedHoverPaint = { backgroundColor: color.Warning.ContainerHover };

export const PauseButtonActive = style({
  ...lockedPaint,
  '@media': {
    '(hover: hover)': {
      selectors: { '&:hover': lockedHoverPaint },
    },
  },
});

export const PhoneSortLocked = style({
  '@media': {
    '(pointer: coarse)': { '@container': { [PHONE_BAR]: lockedPaint } },
    '(pointer: coarse) and (hover: hover)': {
      '@container': { [PHONE_BAR]: { selectors: { '&&:hover': lockedHoverPaint } } },
    },
  },
});

// ─── Shared filter dropdown ────────────────────────────────────────────────────────

export const FilterContainer = style({
  position: 'relative',
  display: 'inline-flex',
  flexShrink: 0,
});

export const FilterButtonBase = style({
  display: 'inline-flex',
  placeItems: 'center',
  height: TOOLBAR_CONTROL_SIZE,
  paddingInline: config.space.S200,
  boxSizing: 'border-box',
  borderRadius: corner.control,
  border: `${config.borderWidth.B300} solid ${color.SurfaceVariant.ContainerLine}`,
  backgroundColor: color.SurfaceVariant.Container,
  color: color.SurfaceVariant.OnContainer,
  cursor: 'pointer',
  whiteSpace: 'nowrap',
  font: 'inherit',
  transition: transition(['background-color', 'border-color'], motion.duration.Normal),
  '@container': {
    [TIGHT_BAR]: {
      selectors: {
        '&:is([data-thread-count], [data-time-filter-button])': {
          paddingInline: config.space.S100,
        },
        '&[data-time-filter-button]': { minWidth: TOOLBAR_CONTROL_SIZE, justifyContent: 'center' },
      },
    },
  },
  '@media': {
    '(hover: hover)': {
      selectors: { '&:hover': { backgroundColor: color.SurfaceVariant.ContainerHover } },
    },
  },
  selectors: {
    '&:focus-visible': {
      outline: `2px solid ${color.Primary.Main}`,
      outlineOffset: '1px',
    },
  },
});

export const FilterButton = style([
  FilterButtonBase,
  touchTarget(TOOLBAR_INLINE_REACH, '', { blockReach: TOOLBAR_BLOCK_REACH }),
  {
    '@media': {
      '(pointer: coarse)': {
        '@container': {
          [PHONE_BAR]: {
            selectors: {
              '&[data-filters-button][data-filters-inactive]': {
                minInlineSize: TOOLBAR_CONTROL_SIZE,
                paddingInline: 0,
                justifyContent: 'center',
              },
            },
          },
        },
      },
    },
    '@container': {
      '(max-width: 304px)': {
        // A 320px phone has 294px after the gutters and insets. Keep room for Search
        // by tightening only the wide, unsplit Filters button.
        selectors: {
          '&[data-filters-button]': { paddingInline: config.space.S100, minInlineSize: '44px' },
        },
      },
    },
  },
]);

export const SplitFilterContainer = style({
  borderRadius: corner.control,
  border: `${config.borderWidth.B300} solid ${color.Primary.ContainerLine}`,
  backgroundColor: color.Primary.Container,
  color: color.Primary.OnContainer,
  flex: '0 1 auto',
});

const SAVED_VIEW_BASIS = toRem(68);
export const SplitFilterShrink = style({
  // Only the saved-view name can truncate; reserve room for the whole counted pill.
  flex: `1 1 ${SAVED_VIEW_BASIS}`,
  minInlineSize: 0,
  maxInlineSize: 'max-content',
});

export const TrailingControls = style({
  display: 'inline-grid',
  gridAutoFlow: 'column',
  gridAutoColumns: 'max-content',
  alignItems: 'center',
  gap: toolbarGap,
  minInlineSize: 0,
  selectors: {
    // Preserve the filter → cleanup → search order, but let the field wrap independently.
    '&:has(> [data-search-bar][data-expanded="true"])': { display: 'contents' },
    [`&:has(> ${SplitFilterShrink})`]: {
      // Fit the row using the saved view's compact width, then give its name any spare room.
      gridTemplateColumns: `minmax(${SAVED_VIEW_BASIS}, max-content)`,
      flex: '1 1 min-content',
      maxInlineSize: 'max-content',
    },
  },
});

export const splitInnerRadius = `calc(${corner.control} - ${config.borderWidth.B300})`;
export const SplitFilterButton = style([
  FilterButtonBase,
  touchTarget('0px', '', { blockReach: TOOLBAR_BLOCK_REACH }),
  {
    height: SPLIT_CONTROL_SIZE,
    border: 'none',
    borderStartStartRadius: splitInnerRadius,
    borderEndStartRadius: splitInnerRadius,
    borderStartEndRadius: 0,
    borderEndEndRadius: 0,
    backgroundColor: 'transparent',
    color: 'inherit',
    minInlineSize: 0,
    overflow: 'hidden',
    '@container': { [TIGHT_BAR]: { paddingInline: config.space.S100 } },
    '@media': {
      // Clip horizontally without losing the extended vertical touch target.
      '(pointer: coarse)': { overflowX: 'clip', overflowY: 'visible' },
      '(hover: hover)': {
        selectors: { '&&:hover': { backgroundColor: color.Primary.ContainerHover } },
      },
    },
    selectors: { '&&:focus-visible': { outlineOffset: '-2px' } },
  },
]);

export const FilterDropdown = style([
  menuSurface,
  {
    position: 'absolute',
    top: `calc(100% + ${config.space.S300})`,
    insetInlineStart: 0,
    zIndex: 200,
    minWidth: toRem(180),
    padding: config.space.S100, // the options keep clear of the rounded edge
  },
]);

export const FILTER_SPACE_BELOW = '--thread-filter-space-below';
export const BoundedPopover = style({
  minWidth: 0,
  maxInlineSize: '100cqi',
  maxBlockSize: `min(60dvb, var(${FILTER_SPACE_BELOW}, 100dvb))`,
  overflowY: 'auto',
  boxSizing: 'border-box',
});

const PHONE_SEARCH_SIZE = toRem(36);
const SEARCH_HIT_OUTSET = `clamp(0px, (44px - ${TOOLBAR_CONTROL_SIZE}) / 2, ${toRem(8)})`;
export const InfoButton = style([
  touchTarget('0px', '', { blockReach: toRem(8) }),
  touchTarget(TOOLBAR_BLOCK_REACH, '[aria-expanded="false"]', { blockReach: TOOLBAR_BLOCK_REACH }),
  {
    display: 'inline-grid',
    placeItems: 'center',
    boxSizing: 'border-box',
    inlineSize: TOOLBAR_CONTROL_SIZE,
    blockSize: TOOLBAR_CONTROL_SIZE,
    minInlineSize: TOOLBAR_CONTROL_SIZE,
    border: `${config.borderWidth.B300} solid transparent`,
    borderRadius: corner.control,
    backgroundColor: 'transparent',
    color: color.SurfaceVariant.OnContainer,
    cursor: 'pointer',
    padding: 0,
    font: 'inherit',
    transition: transition(['background-color'], motion.duration.Normal),
    '@container': {
      [TIGHT_BAR]: {
        '@media': {
          '(pointer: coarse)': {
            selectors: {
              // The preceding control can claim half the gap; reserve the rest of Search's reach.
              '&[aria-expanded="false"]': {
                marginInlineStart: `max(0px, ${SEARCH_HIT_OUTSET} - ${TOOLBAR_HALF_GAP})`,
              },
            },
          },
        },
      },
    },
    '@media': {
      '(pointer: coarse)': {
        selectors: {
          // Keep the whole target inside the trailing edge even when a saved view fills the row.
          '&[aria-expanded="false"]': { marginInlineEnd: SEARCH_HIT_OUTSET },
          '&[aria-expanded="true"]': {
            inlineSize: PHONE_SEARCH_SIZE,
            minInlineSize: PHONE_SEARCH_SIZE,
            blockSize: PHONE_SEARCH_SIZE,
          },
        },
      },
      '(hover: hover)': {
        selectors: { '&:hover': { backgroundColor: color.SurfaceVariant.ContainerHover } },
      },
    },
    selectors: {
      '&:focus-visible': {
        outline: `2px solid ${color.Primary.Main}`,
        outlineOffset: '1px',
      },
    },
  },
]);

// After InfoButton, whose background and color it overrides.
export const SearchButtonFiltering = style({
  borderColor: color.Primary.ContainerLine,
  backgroundColor: color.Primary.Container,
  color: color.Primary.OnContainer,

  '@media': {
    '(hover: hover)': {
      selectors: { '&:hover': { backgroundColor: color.Primary.ContainerHover } },
    },
  },
});

export const InfoPopover = style({
  inlineSize: toRem(220),
  display: 'grid',
  padding: config.space.S300,
  overflowWrap: 'anywhere',
});

export const InfoStatRow = style({
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'space-between',
  padding: `${toRem(2)} 0`,
  fontVariantNumeric: 'tabular-nums',
});

export const InfoAction = style([
  InfoStatRow,
  {
    inlineSize: '100%',
    gap: config.space.S100,
    padding: config.space.S100,
    border: 0,
    borderRadius: corner.control,
    backgroundColor: 'transparent',
    color: 'inherit',
    textAlign: 'start',
    cursor: 'pointer',
    '@media': {
      '(hover: hover)': {
        selectors: { '&:hover': { backgroundColor: color.SurfaceVariant.ContainerHover } },
      },
    },
    selectors: {
      '&:focus-visible': { outline: `2px solid ${color.Primary.Main}`, outlineOffset: '-2px' },
    },
  },
]);

export const InfoSortLock = style({
  display: 'none',
  '@media': { '(pointer: coarse)': { '@container': { [PHONE_BAR]: { display: 'block' } } } },
});
globalStyle(`${InfoSortLock} > ${InfoAction}`, { minBlockSize: '44px' });

export const InfoSectionDivider = style({
  height: config.borderWidth.B300,
  backgroundColor: color.SurfaceVariant.ContainerLine,
  margin: `${config.space.S200} 0`,
});

// ─── Search bar ─────────────────────────────────────────────────────────────

export const SearchContainer = style({
  display: 'inline-flex',
  alignItems: 'center',
  gap: config.space.S100,
  maxInlineSize: '100%',
  minInlineSize: 0,
  selectors: { '&[data-expanded="true"]': { flex: '1 1 14rem' } },
  '@container': {
    [TIGHT_BAR]: { selectors: { '&[data-expanded="true"]': { flex: '1 0 100%' } } },
    '(width > 36rem)': {
      selectors: { '&:not([data-expanded="true"])': { marginInlineStart: config.space.S100 } },
    },
  },
});
export const SearchInput = style({
  '@media': {
    '(pointer: coarse)': {
      // Override the field kit's TouchControl minimum.
      selectors: { '&&&': { minBlockSize: PHONE_SEARCH_SIZE } },
    },
    'not all and (pointer: coarse)': {
      selectors: { '&&': { minBlockSize: TOOLBAR_CONTROL_SIZE } },
    },
  },
});

// ─── Empty state ────────────────────────────────────────────────────────────

export const EmptyState = style({
  display: 'flex',
  flexWrap: 'wrap',
  columnGap: config.space.S200,
  placeItems: 'center',
  padding: `${config.space.S400} ${config.space.S200}`,
  color: color.SurfaceVariant.OnContainer,
});

export const ResetLink = style({
  textDecoration: 'underline',
  textUnderlineOffset: toRem(2),
});
