import { createContainer, globalStyle, style } from '@vanilla-extract/css';
import { color, config, toRem } from 'folds';
import { Anchor as AiEditAnchor, PhoneSelection } from '../../composer/aiEdit/ComposerAiEdit.css';
import { Container as VoiceCapsule } from '../../composer/voice/VoiceRecordingCapsule.css';
import { Editor, EditorGrid } from '../../editor/Editor.css';
import { MOBILE_MAX_WIDTH } from '../../lib/screenBreakpoints';
import { touchInlineReach } from '../../ui/kit/Button.css';
import { ClearButton } from '../../ui/kit/Fields.css';
import { Label as MenuEntryLabel } from '../../ui/MenuEntry.css';
import { glassDenseOverBackdrop } from '../../ui/styles/Glass.css';
import { roomArea, shortRoomArea } from '../../ui/styles/roomArea.css';
import {
  composerGutter,
  ComposerInsets,
  composerStackGap,
  Footer,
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
// Scroll behind the filters while the page still gives the composer a measured top limit.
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

export const ComposerDock = style([
  Footer,
  ComposerInsets,
  {
    display: 'flex',
    flexDirection: 'column',
    // The absolute dock is sized against the page's padding box, which includes the filter slot.
    maxBlockSize: `max(0px, calc(100% - ${overviewInset}))`,
    rowGap: composerStackGap,
  },
]);
// The dock supplies the gap above parked dictation, with only the footer inset below it.
globalStyle(`${ComposerDock} > ${VoiceCapsule}`, { marginBlockEnd: 0 });

export const ComposerStatusCard = style([
  Editor,
  glassDenseOverBackdrop,
  { marginInline: composerGutter, overflowY: 'auto' },
]);

const shrinkableColumn = { display: 'flex', flexDirection: 'column', minBlockSize: 0 } as const;
export const ComposerEditorSlot = style({
  selectors: { '&:not([hidden])': { ...shrinkableColumn, pointerEvents: 'none' } },
});

// Keep a minimum room for composer controls independently of the measured dock height.
const compactComposer = `calc(2 * ${toRem(32)} + 2 * ${config.space.S200} + max(${config.space.S300}, env(safe-area-inset-bottom, 0px)))`;
const dockFilters = `${ThreadPage}:has(> ${ComposerDock}) > ${FilterSlot}`;
globalStyle(dockFilters, {
  display: 'flex',
  flexDirection: 'column',
  maxBlockSize: `max(0px, calc(100% - ${headerInset} - ${compactComposer}))`,
});
const filterOverview = `${dockFilters} > [data-room-thread-overview]`;
globalStyle(filterOverview, { minBlockSize: 0 });
// Toolbar popovers render inline and must be able to extend beyond the capped bar.
globalStyle(`${filterOverview}:not(:has([data-toolbar-popover]))`, { overflowY: 'auto' });

const composerInput = `${ComposerEditorSlot} > ${AiEditAnchor}`;
const composerEditor = `${composerInput} > ${Editor}`;
globalStyle(composerInput, { pointerEvents: 'auto' });
globalStyle(`${composerInput}, ${composerEditor}`, shrinkableColumn);
// The grid can give back text height to the controls; the textarea's own scrollport handles it.
globalStyle(`${composerEditor} > ${EditorGrid}`, { minBlockSize: 0 });

// Float above the destination bar while keeping AI controls next to the editor in tab order.
const dockAiEditAnchor = `${ComposerDock} ${AiEditAnchor}`;
globalStyle(`${dockAiEditAnchor}:has(> ${PhoneSelection})`, { position: 'static' });
globalStyle(`${dockAiEditAnchor} > ${PhoneSelection}`, {
  insetInlineStart: config.space.S400,
  maxInlineSize: `calc(100% - 2 * ${config.space.S400})`,
  zIndex: overviewZIndex,
});

export const ComposerTargetBar = style({
  display: 'flex',
  alignItems: 'center',
  flexWrap: 'wrap',
  columnGap: config.space.S100,
  rowGap: config.space.S100,
  paddingInline: config.space.S200,
  paddingBlockEnd: config.space.S200,
  minInlineSize: 0,
  '@media': { '(pointer: coarse)': { rowGap: config.space.S300, columnGap: config.space.S200 } },
});

const phoneViewport = `(max-width: ${MOBILE_MAX_WIDTH}px)`;
const editorHeader = '[data-composer-header]';
const destinationFrame = createContainer();
const narrowDestinations = `${destinationFrame} (max-width: 34rem)`;
const shortcutTouchSize = '44px';
const shortcutRow = `3 * ${shortcutTouchSize}`;
const pickerAndGaps = '7rem';
// Show both captions only when each has a 3rem budget after the picker and shortcuts.
const tightDestinations = `${destinationFrame} (max-width: calc(${shortcutRow} + ${pickerAndGaps} + 6rem))`;
// When even the clock would squeeze the selected name, including at high Page Zoom, hide it.
const clockBudget = `calc(${shortcutRow} + 9rem)`;
const tightestDestinations = `${destinationFrame} (max-width: ${clockBudget})`;
// With captions and clock gone: 1rem for row padding and gaps, 2.25rem for the picker avatar
// and chevron, 1.5rem for 2em of B300 text, and four spaces capped at 4px in the picker.
const crowdedDestinations = `${narrowDestinations} and (width < calc(${shortcutRow} + 4.75rem + min(16px, 1rem)))`;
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
    [narrowDestinations]: { gap: config.space.S100 },
    [tightDestinations]: { paddingInline: config.space.S100 },
  },
});
export const ComposerDestination = style({
  display: 'flex',
  alignItems: 'center',
  gap: config.space.S200,
  minInlineSize: 0,
  '@container': { [narrowDestinations]: { gap: config.space.S100 } },
});
export const DestinationLabel = style({
  flexShrink: 0,
  whiteSpace: 'nowrap',
  '@container': {
    [narrowDestinations]: {
      maxInlineSize: `min(6rem, calc((100cqi - ${shortcutRow} - ${pickerAndGaps}) / 2))`,
      overflow: 'hidden',
      textOverflow: 'ellipsis',
    },
    [tightDestinations]: { display: 'none' },
  },
});
export const DestinationPicker = style({ display: 'flex', minInlineSize: 0 });
const compactPickerSpace = `min(4px, ${config.space.S100})`;
export const DestinationTrigger = style({
  selectors: { '&&': { maxInlineSize: 'min(100%, 17rem)', gap: config.space.S200 } },
  '@container': {
    [narrowDestinations]: {
      selectors: { '&&': { gap: compactPickerSpace, paddingInline: compactPickerSpace } },
    },
  },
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
      flexShrink: 0,
      columnGap: toRem(2),
      marginInlineStart: 'auto',
      '@media': { [phoneViewport]: { selectors: { [`${editorHeader} &`]: { columnGap: 0 } } } },
    },
    // Shortcuts yield to the editor on short layouts and to the picker on narrow ones.
    [shortRoomArea]: { display: 'none' },
    [crowdedDestinations]: { display: 'none' },
  },
});
// The visible tiles already have an inset inside the 44px row. Only the editor uses it.
globalStyle(`${editorHeader} > ${ComposerDestinationFrame} > ${ComposerDestinations}`, {
  '@media': {
    [phoneViewport]: {
      '@container': {
        [narrowDestinations]: { paddingBlockStart: 0 },
        [shortRoomArea]: { paddingBlockStart: config.space.S200 },
        [crowdedDestinations]: { paddingBlockStart: config.space.S200 },
      },
    },
  },
});
// Match selectable destinations even without a recent row (and therefore no container).
globalStyle(
  `${editorHeader} ${ComposerDestination}:has(> [data-space-composer-picker]) > ${DestinationLabel}`,
  {
    '@media': { [phoneViewport]: { display: 'none' } },
  }
);
globalStyle(`${editorHeader} ${RecentDestinations} > ${DestinationLabel}`, {
  '@media': { [phoneViewport]: { '@container': { [narrowDestinations]: { display: 'none' } } } },
});
export const RecentDestination = style({
  minInlineSize: 0,
  maxInlineSize: '9rem',
  paddingInline: config.space.S100,
  color: color.SurfaceVariant.OnContainer,
  vars: { [touchInlineReach]: '0px' },
  '@media': { '(pointer: coarse)': { minBlockSize: shortcutTouchSize } },
  '@container': {
    [narrowDestinations]: {
      inlineSize: shortcutTouchSize,
      blockSize: shortcutTouchSize,
      minBlockSize: shortcutTouchSize,
      paddingInline: 0,
    },
  },
});
export const RecentDestinationClock = style({
  display: 'none',
  color: color.SurfaceVariant.OnContainer,
  opacity: config.opacity.P400,
  '@container': {
    [tightDestinations]: { display: 'inline-flex' },
    [tightestDestinations]: { display: 'none' },
    [`${narrowDestinations} and (width > ${clockBudget})`]: {
      '@media': {
        [phoneViewport]: {
          selectors: {
            [`${editorHeader} &`]: { display: 'inline-flex', marginInlineEnd: config.space.S100 },
          },
        },
      },
    },
  },
});
export const RecentDestinationAvatar = style({
  '@container': {
    [narrowDestinations]: {
      minInlineSize: `min(${toRem(24)}, 100%)`,
      minBlockSize: `min(${toRem(24)}, 100%)`,
      maxInlineSize: '100%',
      maxBlockSize: '100%',
      '@media': {
        [phoneViewport]: {
          selectors: {
            [`${editorHeader} &`]: {
              minInlineSize: `min(${toRem(28)}, 100%)`,
              minBlockSize: `min(${toRem(28)}, 100%)`,
            },
          },
        },
      },
    },
  },
});
export const RecentDestinationInitial = style({
  display: 'none',
  '@container': { [narrowDestinations]: { display: 'inline' } },
});
globalStyle(`${RecentDestinationInitial} + svg`, {
  '@container': { [narrowDestinations]: { display: 'none' } },
});
export const RecentDestinationName = style({
  '@container': { [narrowDestinations]: { display: 'none' } },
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
