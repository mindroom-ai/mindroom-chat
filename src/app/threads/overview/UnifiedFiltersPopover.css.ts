import { style } from '@vanilla-extract/css';
import { color, config, toRem } from 'folds';
import * as segmented from '../../ui/styles/Segmented.css';
import { NARROW_BAR, SplitFilterButton } from './RoomThreadOverview.css';
import { Clear, Footer as BaseFooter, Search } from './ThreadFilterDropdown.css';

const visuallyHidden = {
  position: 'absolute',
  inlineSize: '1px',
  blockSize: '1px',
  overflow: 'hidden',
  clipPath: 'inset(50%)',
} as const;
export const VisuallyHidden = style(visuallyHidden);
export const FiltersLabel = style({ '@container': { [NARROW_BAR]: visuallyHidden } });
export const SavedViewTriggerLabel = style({
  maxInlineSize: toRem(140),
  '@container': { [NARROW_BAR]: { maxInlineSize: toRem(72) } },
});
export const SplitClear = style([
  SplitFilterButton,
  {
    inlineSize: toRem(32),
    flexShrink: 0,
    justifyContent: 'center',
    selectors: { '&&': { paddingInline: 0 } },
    borderStartStartRadius: 0,
    borderEndStartRadius: 0,
    borderStartEndRadius: config.radii.R400,
    borderEndEndRadius: config.radii.R400,
    borderInlineStart: `${config.borderWidth.B300} solid ${color.Primary.ContainerLine}`,
  },
]);

// The panel's controls sit close together. Size the boxes rather than expanding their hit layers.
const touchBlockSize = style({ '@media': { '(pointer: coarse)': { minBlockSize: '44px' } } });
const touchControl = style([
  touchBlockSize,
  { '@media': { '(pointer: coarse)': { minInlineSize: '44px' } } },
]);

export const Popover = style({
  inlineSize: toRem(424),
  display: 'flex',
  flexDirection: 'column',
  gap: config.space.S100,
  selectors: { '&&': { overflowY: 'hidden' } },
});
export const ChipsHeader = style({
  flexShrink: 0,
  maxBlockSize: toRem(120),
  overflowY: 'auto',
  borderBlockEnd: `${config.borderWidth.B300} solid ${color.SurfaceVariant.ContainerLine}`,
  paddingBlockEnd: config.space.S100,
});
export const Body = style({
  display: 'grid',
  flex: '1 1 auto',
  minBlockSize: 0,
  overflowY: 'auto',
  gap: config.space.S100,
  gridTemplateColumns: 'minmax(0, 2fr) minmax(0, 3fr)',
  '@container': { '(max-width: 27rem)': { gridTemplateColumns: 'minmax(0, 1fr)' } },
});
export const Footer = style([BaseFooter, { flexShrink: 0 }]);
export const Tabs = style({
  display: 'flex',
  flexWrap: 'wrap',
  gap: config.space.S100,
  flexDirection: 'column',
  alignContent: 'stretch',
  '@container': { '(max-width: 27rem)': { flexDirection: 'row', alignContent: 'start' } },
});
export const Tab = style([
  Clear,
  touchControl,
  {
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: config.space.S100,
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
export const Badge = style({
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
export const Visibility = style({ display: 'grid', gap: config.space.S100 });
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

export const SavedViewInput = style([Search, touchBlockSize, { flex: 1, minInlineSize: 0 }]);
export const SavedViewAction = style([touchControl, { flexShrink: 0 }]);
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
      '&[aria-pressed="true"]': {
        backgroundColor: color.Primary.Container,
        color: color.Primary.OnContainer,
      },
    },
  },
]);
