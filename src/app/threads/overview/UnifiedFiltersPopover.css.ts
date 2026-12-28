import { globalStyle, style } from '@vanilla-extract/css';
import { color, config, toRem } from 'folds';
import { corner } from '../../ui/styles/corners';
import { menuItemRadius } from '../../ui/glass/Surface.css';
import * as segmented from '../../ui/styles/Segmented.css';
import { touchTarget } from '../../ui/styles/touchTarget';
import {
  COMPACT_LABEL_BAR,
  NARROW_BAR,
  PHONE_BAR,
  FilterButton,
  TOOLBAR_CONTROL_SIZE,
  SPLIT_CONTROL_SIZE,
  SplitFilterButton,
  splitInnerRadius,
} from './RoomThreadOverview.css';
import { Clear, OptionRow } from './ThreadFilterDropdown.css';

const visuallyHidden = {
  position: 'absolute',
  inlineSize: '1px',
  blockSize: '1px',
  overflow: 'hidden',
  clipPath: 'inset(50%)',
} as const;
export const VisuallyHidden = style(visuallyHidden);
export const FiltersLabel = style({
  '@container': { [NARROW_BAR]: visuallyHidden },
  '@media': { '(pointer: fine)': { '@container': { [COMPACT_LABEL_BAR]: visuallyHidden } } },
});
export const InactiveFiltersLabel = style({
  '@media': { '(pointer: coarse)': { '@container': { [PHONE_BAR]: visuallyHidden } } },
});
globalStyle(`${FilterButton}[data-filters-button]:has(${InactiveFiltersLabel})`, {
  '@media': {
    '(pointer: coarse)': {
      '@container': {
        [PHONE_BAR]: {
          minInlineSize: TOOLBAR_CONTROL_SIZE,
          paddingInline: 0,
          justifyContent: 'center',
        },
      },
    },
  },
});
export const SavedViewTriggerLabel = style({
  maxInlineSize: toRem(140),
  '@container': { [NARROW_BAR]: { maxInlineSize: toRem(72) } },
});
export const SplitClear = style([
  SplitFilterButton,
  {
    inlineSize: SPLIT_CONTROL_SIZE,
    flexShrink: 0,
    justifyContent: 'center',
    selectors: {
      '&&': { paddingInline: 0 },
      '&[inert]': { borderInlineStartColor: 'transparent' },
    },
    borderStartStartRadius: 0,
    borderEndStartRadius: 0,
    borderStartEndRadius: splitInnerRadius,
    borderEndEndRadius: splitInnerRadius,
    borderInlineStart: `${config.borderWidth.B300} solid ${color.Primary.ContainerLine}`,
  },
]);

// Keep the stacked saved view actions touchable without adding overlapping hit layers.
const touchBlockSize = style({ '@media': { '(pointer: coarse)': { minBlockSize: '44px' } } });
const touchControl = style([
  touchBlockSize,
  { '@media': { '(pointer: coarse)': { minInlineSize: '44px' } } },
]);

const SHORT_VIEWPORT = '(max-height: 24rem)';

export const Popover = style({
  inlineSize: toRem(424),
  display: 'flex',
  flexDirection: 'column',
  gap: config.space.S200,
  selectors: {
    '&&&': { borderRadius: corner.dialog },
    '&&': { overflowY: 'hidden', padding: config.space.S200 },
  },
  // On short screens the fixed header and footer can leave no room for an inner scroller.
  '@media': { [SHORT_VIEWPORT]: { selectors: { '&&': { overflowY: 'auto' } } } },
});
export const ChipsHeader = style({
  flexShrink: 0,
  maxBlockSize: `min(${toRem(120)}, 22dvb)`,
  overflowY: 'auto',
  borderBlockEnd: `${config.borderWidth.B300} solid ${color.SurfaceVariant.ContainerLine}`,
  selectors: { '&&': { paddingBlockEnd: config.space.S200 } },
  '@media': { [SHORT_VIEWPORT]: { maxBlockSize: 'none', overflowY: 'visible' } },
});
export const Body = style({
  display: 'grid',
  flex: '1 1 auto',
  minBlockSize: 0,
  overflowY: 'auto',
  // Reserve the kit's 4px button focus ring at the scroll edge (fields need 3px).
  padding: config.space.S100,
  gap: config.space.S100,
  gridTemplateColumns: 'minmax(0, 2fr) minmax(0, 3fr)',
  '@container': {
    '(max-width: 27rem)': { gridTemplateColumns: 'minmax(0, 1fr)', gap: config.space.S200 },
  },
  '@media': { [SHORT_VIEWPORT]: { flex: '0 0 auto', overflowY: 'visible' } },
});
export const Tabs = style({
  display: 'flex',
  flexWrap: 'wrap',
  gap: config.space.S100,
  flexDirection: 'column',
  alignContent: 'stretch',
  '@container': {
    '(max-width: 27rem)': {
      flexDirection: 'row',
      alignContent: 'start',
      paddingBlockEnd: config.space.S200,
      borderBlockEnd: `${config.borderWidth.B300} solid ${color.SurfaceVariant.ContainerLine}`,
    },
  },
  // Two stacked tabs each reach 6 px beyond their visual bounds.
  '@media': { '(pointer: coarse)': { rowGap: config.space.S300 } },
});
export const Tab = style([
  Clear,
  touchTarget('0px', '', { blockReach: toRem(6) }),
  {
    display: 'inline-flex',
    alignItems: 'center',
    gap: config.space.S100,
    minBlockSize: toRem(32),
    color: color.SurfaceVariant.OnContainer,
    textAlign: 'start',
    overflowWrap: 'anywhere',
    selectors: {
      '&[aria-selected="true"]': {
        backgroundColor: color.Primary.Container,
        color: color.Primary.OnContainer,
      },
    },
  },
]);
export const TabIcon = style({
  flexShrink: 0,
  marginInlineEnd: config.space.S100,
  opacity: config.opacity.P400,
});
export const TabLabel = style({ flexGrow: 1, minInlineSize: 0 });
export const Badge = style({
  flexShrink: 0,
  paddingInline: config.space.S100,
  borderRadius: config.radii.Pill,
  fontVariantNumeric: 'tabular-nums',
  fontSize: toRem(12),
  color: color.Primary.OnContainer,
  backgroundColor: color.Primary.Container,
  border: `${config.borderWidth.B300} solid ${color.Primary.ContainerLine}`,
  selectors: {
    [`${Tab}[aria-selected="true"] &`]: {
      color: color.Primary.OnMain,
      backgroundColor: color.Primary.Main,
      borderColor: color.Primary.Main,
    },
  },
});
export const Panel = style({ minInlineSize: 0 });
export const Visibility = style({ display: 'grid', gap: toRem(6) });
export const OrNotice = style({ display: 'grid', justifyItems: 'start', gap: config.space.S100 });
export const VisibilityRow = style({
  display: 'flex',
  flexWrap: 'wrap',
  alignItems: 'center',
  justifyContent: 'space-between',
  gap: config.space.S100,
});
export const Segments = style([segmented.Segments, { flexShrink: 1, minInlineSize: 0 }]);
export const Segment = style([
  segmented.Segment,
  {
    paddingInline: config.space.S100,
    overflowWrap: 'anywhere',
    selectors: { '&:disabled': { opacity: 0.6, cursor: 'default' } },
  },
]);

export const Footer = style({
  flexShrink: 0,
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'space-between',
  gap: config.space.S200,
  borderBlockStart: `${config.borderWidth.B300} solid ${color.SurfaceVariant.ContainerLine}`,
  paddingBlockStart: config.space.S200,
});
export const FooterButton = style([
  Clear,
  touchTarget('4px', '', { blockReach: toRem(7) }),
  { blockSize: toRem(30), display: 'inline-flex', alignItems: 'center', gap: config.space.S100 },
]);
export const FooterClear = style([FooterButton, { marginInlineStart: 'auto' }]);

export const SavedViewForm = style([OptionRow, { selectors: { '&&': { alignItems: 'stretch' } } }]);
// Stretch FieldChrome and its inset field with the form row, not just the flex item.
export const SavedViewField = style({ display: 'grid', flex: 1, minInlineSize: 0 });
export const SavedViewSaveInput = style({
  '@media': { '(pointer: coarse)': { selectors: { '&&&': { minBlockSize: toRem(36) } } } },
});
export const SavedViewAction = style([
  touchControl,
  {
    flexShrink: 0,
    // Let the editing buttons stretch to the field instead of using the icon size for height.
    selectors: { [`${SavedViewForm} > &&`]: { blockSize: 'auto' } },
  },
]);
// KitButton already provides the 44px block hit area, even when stretched to just 36px.
export const SavedViewSave = style({
  flexShrink: 0,
  '@media': { '(pointer: coarse)': { minInlineSize: '44px' } },
});
export const SavedViewApply = style([
  Clear,
  touchBlockSize,
  {
    display: 'flex',
    alignItems: 'center',
    gap: config.space.S100,
    flex: 1,
    minInlineSize: 0,
    textAlign: 'start',
    selectors: {
      '&&': { borderRadius: menuItemRadius },
      '&[aria-pressed="true"]': {
        backgroundColor: color.Primary.Container,
        color: color.Primary.OnContainer,
      },
    },
  },
]);
