import { createVar, globalStyle, style } from '@vanilla-extract/css';
import { color, config, toRem } from 'folds';
import { motion } from '../../ui/styles/Motion.css';
import { touchTarget } from '../../ui/styles/touchTarget';
import { quietNavInk } from '../ListNavigation.css';

const revealTransition = `opacity ${motion.duration.Normal} ${motion.easing.Standard}`;
const actionsEndPad = createVar();
const inlineSectionActions = '(hover: none), (pointer: coarse)';

/** Half the disclosure width, also used to place its branch guide. */
export const spaceJoint = createVar();

export const Header = style({
  position: 'relative',
  minBlockSize: toRem(35),
  borderRadius: toRem(8),
  userSelect: 'none',
  WebkitUserSelect: 'none',
  WebkitTouchCallout: 'none',
  selectors: { '&&': { gap: 0 } },
  '@media': {
    '(hover: hover)': { ':hover': { backgroundColor: color.Background.ContainerHover } },
  },
});

const activeHeader = (extra = '') =>
  `${Header}${extra}:is(:hover, :focus-within, [data-menu-open="true"])`;

/** Collapsed unread indicator wrapper: right-aligned at rest, fades only when actions reveal. */
export const UnreadSlot = style({
  display: 'inline-flex',
  alignItems: 'center',
  flexShrink: 0,
  transition: revealTransition,
  selectors: {
    [`${activeHeader('[data-actions-count]')} &`]: { opacity: 0 },
  },
  '@media': {
    [inlineSectionActions]: {
      selectors: {
        [`${activeHeader('[data-actions-count]')} &`]: { opacity: 1 },
      },
    },
  },
});

/** Quiet unread dot for Home space sections (>= 3:1 contrast across all 23 palettes). */
export const QuietUnreadDot = style({
  display: 'block',
  width: toRem(5),
  height: toRem(5),
  borderRadius: config.radii.Pill,
  backgroundColor: 'color-mix(in srgb, currentColor 72%, transparent)',
  '@media': {
    '(forced-colors: active)': {
      border: '2px solid CanvasText',
    },
  },
});

/** Clean accent dot for Home space sections with mentions or highlights (no outer ring). */
export const QuietHighlightDot = style({
  display: 'block',
  width: toRem(6),
  height: toRem(6),
  borderRadius: config.radii.Pill,
  backgroundColor: color.Primary.Main,
  '@media': {
    '(forced-colors: active)': {
      border: '2px solid Highlight',
    },
  },
});

/**
 * Collapsible heading button: uses full row width at rest, reserves inline-end space when hover
 * overlay actions appear (or empty `+` is shown), and caps coarse-pointer vertical hit expansion
 * so stacked rows do not overlap.
 */
export const HeaderButton = style({
  alignSelf: 'stretch',
  vars: { [actionsEndPad]: toRem(4) },
  selectors: {
    // Higher specificity beats CategoryButton's `padding: 4px` regardless of CSS chunk order.
    [`${Header}[data-actions-count] &&`]: {
      paddingInlineEnd: actionsEndPad,
    },
    [`${activeHeader('[data-actions-count="1"]')} &, ${Header}[data-empty-add="true"][data-actions-count="1"] &`]:
      { vars: { [actionsEndPad]: toRem(32) } },
    [`${activeHeader('[data-actions-count="2"]')} &, ${Header}[data-empty-add="true"][data-actions-count="2"] &`]:
      { vars: { [actionsEndPad]: toRem(64) } },
    [`${activeHeader('[data-actions-count="1"]')} &:has(${UnreadSlot})`]: {
      vars: { [actionsEndPad]: toRem(8) },
    },
    [`${activeHeader('[data-actions-count="2"]')} &:has(${UnreadSlot})`]: {
      vars: { [actionsEndPad]: toRem(40) },
    },
  },
  '@media': {
    [inlineSectionActions]: {
      selectors: {
        [`${Header}[data-actions-count] &&`]: {
          paddingInlineEnd: toRem(4),
        },
      },
    },
    '(pointer: coarse)': {
      selectors: {
        [`${Header} &&[aria-expanded="false"]::after`]: {
          insetBlock: 'min(0px, max(calc((100% - 44px) / 2), -1px))',
        },
      },
    },
  },
});

globalStyle(`${HeaderButton}:not([data-space-focus]) > span:not(.${UnreadSlot}) > span`, {
  color: quietNavInk,
  opacity: 1,
});

/** A space's chevron folds without overlapping the adjacent name's touch target. */
export const DisclosureButton = style({
  selectors: {
    [`${Header} &&`]: {
      alignSelf: 'stretch',
      justifyContent: 'center',
      flex: 'none',
      gap: 0,
      width: `calc(${spaceJoint} * 2)`,
    },
    [`${Header} &&::after`]: {
      insetInline: 0,
      insetBlock: 0,
    },
  },
});

/** The other half of a space heading, whose name opens the focused space. */
export const SpaceNameButton = style({
  display: 'flex',
  alignItems: 'center',
  alignSelf: 'stretch',
  gap: toRem(7),
  minWidth: 0,
  flexGrow: 1,
  padding: 0,
  paddingInlineEnd: toRem(4),
  background: 'none',
  borderRadius: toRem(6),
  border: 0,
  color: 'inherit',
  textAlign: 'start',
  cursor: 'pointer',
});

export const SpaceName = style({
  flexGrow: 1,
  letterSpacing: '-0.018em',
  selectors: { '&&': { fontWeight: 630 } },
});

export const TreeAvatar = style({ display: 'inline-flex', flex: 'none' });
globalStyle(`${TreeAvatar} > *`, {
  inlineSize: toRem(21),
  blockSize: toRem(21),
  borderRadius: toRem(6),
});
globalStyle(`${TreeAvatar} > * span`, { fontSize: toRem(11) });

/**
 * Trailing action buttons (`+` and `⋮`): overlaid at the inline end on desktop so collapsed rows
 * keep full label width and right-aligned unread dots at rest; stays in flex flow on touch.
 */
export const SectionActions = style({
  position: 'absolute',
  insetInlineEnd: config.space.S100,
  top: '50%',
  transform: 'translateY(-50%)',
  display: 'flex',
  alignItems: 'center',
  gap: config.space.S100,
  flexShrink: 0,
  pointerEvents: 'none',
  selectors: {
    [`${activeHeader()} &`]: { pointerEvents: 'auto' },
  },
  '@media': {
    [inlineSectionActions]: {
      position: 'static',
      insetInlineEnd: 'auto',
      top: 'auto',
      transform: 'none',
      // Fill the row so the action is the next tap target, not a gap painted over New Space.
      alignSelf: 'stretch',
      alignItems: 'stretch',
      pointerEvents: 'auto',
    },
  },
});

/**
 * Compact section action button: hidden at rest on hover-capable fine pointers and revealed via
 * CSS on header hover, focus-within, or while its menu is open. Keeps non-overlapping touch target
 * margins when `+` and `⋮` sit side by side.
 */
export const ActionButton = style([
  touchTarget('2px', '', { blockReach: '2px' }),
  {
    opacity: 0,
    transition: revealTransition,
    selectors: {
      [`${activeHeader()} &`]: { opacity: 1 },
    },
    '@media': {
      [inlineSectionActions]: {
        opacity: 0.75,
        selectors: { [`${SectionActions} > &&::after`]: { insetBlock: 0 } },
      },
    },
  },
]);

export const HomeHeader = style({});
// Home groups have a 4px gap at default zoom; unlike the flush Live folds, share that gap.
globalStyle(`${HomeHeader} > ${HeaderButton}.${HeaderButton}[aria-expanded]::after`, {
  '@media': {
    '(pointer: coarse)': { insetBlock: `min(0px, max(calc((100% - 44px) / 2), -${toRem(2)}))` },
  },
});

export const GroupActions = style({ display: 'flex', flexShrink: 0, gap: config.space.S100 });
// The wider Home actions meet the fold button without overlap and stay clear of the scroll gutter.
globalStyle(`${GroupActions} > ${ActionButton}`, {
  opacity: 1,
  '@media': { '(pointer: coarse)': { minInlineSize: toRem(32) } },
});
globalStyle(`${GroupActions} > ${ActionButton}:last-child`, {
  '@media': { '(pointer: coarse)': { marginInlineEnd: toRem(6) } },
});

/**
 * On touch/non-hover devices, sub-space `+` is hidden because its entries are folded into `⋮`,
 * cutting right-edge icon clutter in half.
 */
export const SubspaceAddButton = style({
  '@media': {
    '(hover: none)': {
      display: 'none',
    },
  },
});

/**
 * On an empty editable section, keeps `+` subtly visible and directly clickable at rest so the
 * section reads as an actionable target without adding an extra inline row.
 */
export const EmptyAddButton = style({
  opacity: 0.5,
  pointerEvents: 'auto',
  selectors: {
    [`${activeHeader()} &`]: { opacity: 1 },
  },
});
