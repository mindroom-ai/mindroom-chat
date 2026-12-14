import { createContainer, globalStyle, style } from '@vanilla-extract/css';
import { color, config, toRem } from 'folds';
import { Anchor as AiEditAnchor, PhoneSelection } from '../../composer/aiEdit/ComposerAiEdit.css';
import { Editor, EditorGrid } from '../../editor/Editor.css';
import { touchInlineReach } from '../../ui/kit/Button.css';
import { ClearButton } from '../../ui/kit/Fields.css';
import { Label as MenuEntryLabel } from '../../ui/MenuEntry.css';
import { roomArea, shortRoomArea } from '../../ui/styles/roomArea.css';
import {
  headerInset,
  Overview as FilterSlot,
  overviewInset,
  overviewZIndex,
} from '../../ui/styles/RoomOverlay.css';

const PillBase = style({
  display: 'inline-flex',
  alignItems: 'center',
  flexShrink: 0,
  borderRadius: config.radii.Pill,
  paddingInline: config.space.S200,
});

const OutlinedPill = style([
  PillBase,
  {
    border: `${config.borderWidth.B300} solid ${color.SurfaceVariant.ContainerLine}`,
    color: color.SurfaceVariant.OnContainer,
  },
]);

export const HeaderBadge = style([
  OutlinedPill,
  {
    paddingBlock: toRem(2),
    backgroundColor: color.SurfaceVariant.Container,
    whiteSpace: 'nowrap',
    fontVariantNumeric: 'tabular-nums',
  },
]);

export const SpaceSwitcherButton = style({
  display: 'inline-flex',
  alignItems: 'center',
  columnGap: config.space.S200,
  paddingBlock: config.space.S100,
  paddingInline: config.space.S100,
  marginInlineStart: `calc(-1 * ${config.space.S100})`,
  border: 'none',
  borderRadius: config.radii.R300,
  background: 'none',
  color: 'inherit',
  cursor: 'pointer',
  minInlineSize: 0,
  maxInlineSize: '100%',
  selectors: {
    '&:hover': {
      backgroundColor: color.SurfaceVariant.ContainerHover,
    },
    '&:focus-visible': {
      outline: `2px solid ${color.Primary.Main}`,
      outlineOffset: '-2px',
    },
    '&[aria-expanded="true"]': {
      backgroundColor: color.SurfaceVariant.ContainerHover,
    },
  },
});

export const SpaceSwitcherMenu = style({
  display: 'flex',
  flexDirection: 'column',
  minInlineSize: toRem(220),
  maxInlineSize: toRem(300),
  maxBlockSize: toRem(320),
});

export const SpaceSwitcherScroll = style({
  minBlockSize: 0,
  overflowY: 'auto',
  padding: config.space.S100,
  display: 'flex',
  flexDirection: 'column',
  rowGap: toRem(2),
});

export const RoomBadgeName = style({
  overflow: 'hidden',
  textOverflow: 'ellipsis',
  whiteSpace: 'nowrap',
});

const ThreadRegion = style({
  position: 'relative',
  display: 'flex',
  flexDirection: 'column',
  flex: '1 1 auto',
  minInlineSize: 0,
  overflow: 'hidden',
});
export const ThreadPage = style([
  ThreadRegion,
  {
    minBlockSize: 0,
    containerName: roomArea,
    containerType: 'size',
    paddingBlockStart: overviewInset,
  },
]);
// Scroll the list behind the filters without giving their space back to the composer.
export const ThreadListHost = style([
  ThreadRegion,
  { minBlockSize: overviewInset, marginBlockStart: `calc(-1 * ${overviewInset})` },
]);

export const RoomBadge = style([
  OutlinedPill,
  {
    columnGap: toRem(4),
    paddingBlock: 0,
    backgroundColor: color.Surface.Container,
    maxInlineSize: '10rem',
    fontSize: toRem(11),
    lineHeight: 1.3,
  },
]);

export const ComposerDock = style({
  position: 'relative',
  flexShrink: 0,
  display: 'flex',
  flexDirection: 'column',
  rowGap: config.space.S100,
  paddingBlockStart: config.space.S200,
  paddingBlockEnd: config.space.S300,
  borderBlockStart: `${config.borderWidth.B300} solid ${color.Surface.ContainerLine}`,
  backgroundColor: color.Surface.Container,
  '@media': { '(pointer: coarse)': { rowGap: config.space.S300 } },
  '@container': { [shortRoomArea]: { paddingBlock: 0 } },
});

const shrinkableColumn = { display: 'flex', flexDirection: 'column', minBlockSize: 0 } as const;
export const ComposerEditorSlot = style({
  selectors: { '&:not([hidden])': shrinkableColumn },
});

const liveEditor = `${ComposerEditorSlot}:not([hidden])`;
// The page's content box already excludes the filters. Only constrain the live editor.
globalStyle(`${ComposerDock}:has(> ${liveEditor})`, {
  maxBlockSize: '100%',
});

// Reserve the two size-300 controls, destination/controls padding, and dock border.
const compactComposer = `calc(2 * ${toRem(32)} + 3 * ${config.space.S200} + ${config.borderWidth.B300})`;
const liveFilters = `${ThreadPage}:has(> ${ComposerDock} > ${liveEditor}) > ${FilterSlot}`;
globalStyle(liveFilters, {
  display: 'flex',
  flexDirection: 'column',
  maxBlockSize: `max(0px, calc(100% - ${headerInset} - ${compactComposer}))`,
});
const filterOverview = `${liveFilters} > [data-room-thread-overview]`;
globalStyle(filterOverview, { minBlockSize: 0 });
// Toolbar popovers render inline and must be able to extend beyond the capped bar.
globalStyle(`${filterOverview}:not(:has([data-toolbar-popover]))`, { overflowY: 'auto' });

const composerInput = `${ComposerEditorSlot} > ${AiEditAnchor}`;
const composerEditor = `${composerInput} > ${Editor}`;
globalStyle(`${composerInput}, ${composerEditor}`, shrinkableColumn);
// The grid can give back text height to the controls; the textarea's own scrollport handles it.
globalStyle(`${composerEditor} > ${EditorGrid}`, { minBlockSize: 0 });

// Float above the destination bar while keeping AI controls next to the editor in tab order.
const dockAiEditAnchor = `${ComposerDock} ${AiEditAnchor}`;
globalStyle(`${dockAiEditAnchor}:has(> ${PhoneSelection})`, { position: 'static' });
globalStyle(`${dockAiEditAnchor} > ${PhoneSelection}`, {
  insetInlineStart: config.space.S400,
  maxInlineSize: `calc(100% - 2 * ${config.space.S400})`,
  // Draw after the filters at the same level when a short viewport leaves no room for the list.
  zIndex: overviewZIndex,
});

// A zero-height anchor over the list, immediately above the in-flow composer.
export const ComposerNoticeAnchor = style({ position: 'relative', flexShrink: 0 });

export const ComposerTargetBar = style({
  display: 'flex',
  alignItems: 'center',
  flexWrap: 'wrap',
  columnGap: config.space.S100,
  rowGap: config.space.S100,
  paddingInline: config.space.S400,
  minInlineSize: 0,
  '@media': { '(pointer: coarse)': { rowGap: config.space.S300, columnGap: config.space.S200 } },
});

const destinationFrame = createContainer();
const narrowDestinations = `${destinationFrame} (max-width: 34rem)`;
export const ComposerDestinationFrame = style({
  containerName: destinationFrame,
  containerType: 'inline-size',
});
export const ComposerDestinations = style({
  display: 'flex',
  alignItems: 'center',
  gap: config.space.S300,
  minInlineSize: 0,
  paddingBlock: `${config.space.S200} 0`,
  paddingInline: config.space.S200,
  '@container': {
    [narrowDestinations]: { flexDirection: 'column', alignItems: 'stretch' },
  },
});
export const ComposerDestination = style({
  display: 'flex',
  alignItems: 'center',
  gap: config.space.S200,
  minInlineSize: 0,
});
export const DestinationLabel = style({ flexShrink: 0, whiteSpace: 'nowrap' });
export const DestinationPicker = style({ display: 'flex', minInlineSize: 0 });
export const DestinationTrigger = style({
  selectors: { '&&': { maxInlineSize: 'min(100%, 17rem)', gap: config.space.S200 } },
});
export const DestinationLocked = style([
  DestinationPicker,
  {
    alignItems: 'center',
    gap: config.space.S200,
  },
]);
const recentDestinationMin = toRem(72);
export const RecentDestinations = style({
  display: 'grid',
  gridAutoFlow: 'column',
  gridTemplateColumns: 'max-content',
  gridAutoColumns: `minmax(${recentDestinationMin}, max-content)`,
  alignItems: 'center',
  columnGap: config.space.S100,
  rowGap: toRem(2),
  paddingInlineStart: config.space.S300,
  borderInlineStart: `${config.borderWidth.B300} solid ${color.SurfaceVariant.ContainerLine}`,
  '@container': {
    [narrowDestinations]: {
      display: 'flex',
      borderInlineStart: 0,
      paddingInlineStart: 0,
      flexWrap: 'wrap',
    },
    // Give the editor controls the space before the optional shortcuts on short layouts.
    [shortRoomArea]: { display: 'none' },
  },
});
export const RecentDestination = style({
  minInlineSize: 0,
  maxInlineSize: '9rem',
  paddingInline: config.space.S100,
  color: color.SurfaceVariant.OnContainer,
  vars: { [touchInlineReach]: '0px' },
  '@media': { '(pointer: coarse)': { minBlockSize: '44px' } },
  '@container': {
    // In the stacked layout, wrap by the readable floor rather than each name's full width.
    [narrowDestinations]: {
      flex: `1 1 ${recentDestinationMin}`,
      minInlineSize: `min(100%, ${recentDestinationMin})`,
    },
  },
});

export const ReadOnlyNotice = style({
  paddingBlock: config.space.S200,
  paddingInline: config.space.S400,
  textAlign: 'center',
  color: color.SurfaceVariant.OnContainer,
  opacity: config.opacity.P400,
});

export const ComposerRoomOptions = style({
  display: 'flex',
  flexDirection: 'column',
  gap: config.space.S100,
  minInlineSize: 'min(18rem, calc(100vw - 2rem))',
  maxInlineSize: 'min(32rem, calc(100vw - 2rem))',
  selectors: {
    '[role="dialog"] &': { inlineSize: '100%', minInlineSize: 0, maxInlineSize: 'none' },
  },
});
globalStyle(`${ComposerRoomOptions} > [role="menuitemradio"]`, { height: 'auto' });
globalStyle(`${ComposerRoomOptions} ${MenuEntryLabel}`, {
  whiteSpace: 'normal',
  overflowWrap: 'anywhere',
  textOverflow: 'clip',
  paddingBlock: config.space.S100,
});
export const ComposerRoomSearch = style({ padding: config.space.S100 });
export const ComposerSearchClear = style([
  ClearButton,
  { selectors: { '&&': { inlineSize: toRem(22), blockSize: toRem(22) } } },
]);
