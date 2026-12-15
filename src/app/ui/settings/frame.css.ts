import { createVar, fallbackVar, globalStyle, keyframes, style } from '@vanilla-extract/css';
import { color, config, toRem } from 'folds';
import { InsetField, SheetFooter, SheetTitleBar } from '../DialogChrome.css';
import { Main as TileBody } from '../SettingTile.css';
import { ClearButton } from '../kit/Fields.css';
import { surfaceContainer } from '../styles/Glass.css';
import { COMPACT_SETTINGS, ScopeLabel, ScopeLine } from './scopeLabel.css';
import { SequenceCardStyle } from './styles.css';

// Room and Space Settings still use paired title bars over the compact menu and content.
const INSET = config.space.S300;
const BAR_HEIGHT = '--mr-settings-bar-height';
const BAR = `calc(${toRem(32)} + 2 * ${INSET})`;
const DESKTOP = `not all and ${COMPACT_SETTINGS}`;
const OPAQUE = '(prefers-reduced-transparency: reduce), (prefers-contrast: more)';
const NAV_INSET = config.space.S400;
const CONTENT_INSET = `clamp(${config.space.S400}, 5%, ${toRem(42)})`;
const HAIRLINE = `${config.borderWidth.B300} solid ${color.SurfaceVariant.ContainerLine}`;

export const SettingsDialog = style({
  selectors: {
    '&&': {
      maxInlineSize: `min(${toRem(1136)}, calc(100% - 2 * ${config.space.S500}))`,
      maxBlockSize: `min(${toRem(844)}, calc(100% - 2 * ${config.space.S500}))`,
      borderRadius: toRem(24),
      vars: {
        [surfaceContainer]: `color-mix(in srgb, ${color.Background.Container} 55%, ${color.SurfaceVariant.Container})`,
      },
    },
  },
});

const paneHeaderFill = createVar();

// At rest the chrome should not saturate the tint under it a second time. Once
// scrolled, give it a solid fill from its own pane so rows cannot read through.
const SettingsNavHeader = style({});
const GLOBAL_HEADER = '[data-settings-modal] header[data-settings-header]';
const NAV_HEADER = `${SettingsNavHeader}${SettingsNavHeader}${SettingsNavHeader}`;
globalStyle(`${NAV_HEADER}, ${GLOBAL_HEADER}`, {
  backgroundColor: 'transparent',
  backdropFilter: 'none',
  WebkitBackdropFilter: 'none',
});
globalStyle(`${NAV_HEADER}[data-scrolled-beneath], ${GLOBAL_HEADER}[data-scrolled-beneath]`, {
  backgroundColor: fallbackVar(paneHeaderFill, surfaceContainer),
});

export const SettingsNav = style({
  vars: { [paneHeaderFill]: color.SurfaceVariant.Container },
  backgroundImage: `linear-gradient(${color.SurfaceVariant.Container}, transparent)`,
  '@media': {
    [DESKTOP]: {
      selectors: { '&&': { inlineSize: `min(${toRem(264)}, 34%)`, borderInlineEnd: HAIRLINE } },
    },
    [OPAQUE]: { backgroundImage: 'none', backgroundColor: color.Background.Container },
  },
});

/** A room's (or space's) settings dialog keeps its size and takes the same title bars. */
export const RoomSettingsDialog = style({
  vars: { [BAR_HEIGHT]: BAR },
});

/** On wider screens a room's name over its settings menu, as tall as the page's title bar. */
export const RoomSettingsMenuTitle = style({
  selectors: {
    '&&': { height: BAR },
  },
});

/**
 * The menu column's rows keep the inset from both of the column's edges: 8 px from the scrolling
 * list's own padding and these 4 px, so the open page's fill sits evenly in the column.
 */
export const SettingsMenu = style({
  flexGrow: 1,
  paddingInline: config.space.S100,
});

// Inactive pages are still actions. Use the readable quiet role, not disabled contrast.
globalStyle(
  `${SettingsMenu} button:not(:hover, :focus-visible, :disabled, [aria-disabled="true"], [aria-pressed="true"]) > *`,
  { opacity: config.opacity.P400 }
);

/**
 * A row of a settings menu (and of the search results and Logout): 32 px tall and 4 px from the
 * next, 8 px from its edge to the icon, as in the search field, and 8 px from the icon to the name.
 * The keyboard's focus ring is drawn inside the row, so it never covers the rows beside it.
 */
export const SettingsMenuRow = style({
  selectors: {
    '&&': {
      paddingInline: config.space.S200,
      gap: config.space.S200,
    },
    '& + &': {
      marginBlockStart: config.space.S100,
    },
    '&&:focus-visible': {
      outlineOffset: `calc(-1 * ${config.borderWidth.B600})`,
    },
  },
});

export const SettingsNavRow = style({
  selectors: {
    '&&': { position: 'relative', minBlockSize: toRem(36), blockSize: 'auto' },
    '&& + &&': { marginBlockStart: 0 },
    '&&&[aria-pressed="true"]': {
      backgroundColor: `color-mix(in srgb, ${color.Primary.Container} 62%, ${color.Surface.Container})`,
      boxShadow: `inset 0 0 0 ${config.borderWidth.B300} ${color.Primary.ContainerLine}`,
    },
    '&&&[aria-pressed="true"]::before': {
      content: '""',
      position: 'absolute',
      insetInlineStart: 0,
      insetBlock: '30%',
      borderInlineStart: `${config.borderWidth.B600} solid ${color.Primary.Main}`,
      borderRadius: config.radii.R300,
    },
  },
  '@media': {
    '(pointer: coarse)': { selectors: { '&&': { minBlockSize: 'max(44px, 2.25rem)' } } },
  },
});

globalStyle(`${SettingsNavRow} > span`, {
  minInlineSize: 0,
  overflowWrap: 'anywhere',
  whiteSpace: 'normal',
});
globalStyle(`${SettingsNavRow}[aria-pressed="true"] > span`, {
  fontWeight: config.fontWeight.W600,
});

export const SettingsMenuGroupLabel = style({
  paddingInline: config.space.S100,
  textTransform: 'uppercase',
  letterSpacing: '0.06em',
  fontWeight: config.fontWeight.W600,
  overflowWrap: 'anywhere',
});

export const SettingsMenuGroup = style({
  selectors: { '& + &': { paddingBlockStart: INSET } },
});

export const SettingsMenuList = style({
  selectors: { '&&': { paddingBlock: `0 ${INSET}` } },
});

export const SettingsMenuTitle = style([
  SheetTitleBar,
  SettingsNavHeader,
  {
    selectors: {
      '&&': { height: 'auto', paddingInline: INSET },
    },
    '@media': {
      [DESKTOP]: { selectors: { '&&': { paddingInline: NAV_INSET } } },
      '(pointer: coarse)': { selectors: { '&&': { minBlockSize: 'max(44px, 3.5rem)' } } },
    },
  },
]);

export const SettingsMenuHeading = style({
  flexGrow: 1,
  minInlineSize: 0,
  fontSize: toRem(24),
  lineHeight: 1.2,
  fontWeight: config.fontWeight.W700,
  overflowWrap: 'anywhere',
});

export const SettingsSearchHeader = style([
  SettingsNavHeader,
  {
    selectors: { '&&': { height: BAR, paddingInline: INSET } },
    '@media': {
      [DESKTOP]: {
        selectors: {
          '&&': {
            height: 'auto',
            paddingBlock: `${config.space.S100} ${INSET}`,
            paddingInline: NAV_INSET,
          },
        },
      },
      '(pointer: coarse)': {
        selectors: { '&&': { height: 'auto', paddingBlock: `${config.space.S100} ${INSET}` } },
      },
    },
  },
]);

// Outrank Folds' own focus shadow regardless of stylesheet order.
const SEARCH_FOCUS = '&&&:has(> input:focus-visible)';

/** An inset keyboard ring that contrasts with the field without changing its footprint. */
export const SettingsSearchField = style([
  InsetField,
  {
    flexGrow: 1,
    minInlineSize: 0,
    selectors: {
      '&&': { backgroundColor: color.Background.Container },
      [SEARCH_FOCUS]: {
        boxShadow: `inset 0 0 0 ${config.borderWidth.B600} ${color.Primary.Main}`,
      },
    },
    '@media': {
      [DESKTOP]: { selectors: { '&&': { minBlockSize: toRem(36) } } },
      '(forced-colors: active)': {
        selectors: {
          [SEARCH_FOCUS]: {
            outline: `${config.borderWidth.B600} solid Highlight`,
            outlineOffset: `calc(-1 * ${config.borderWidth.B600})`,
          },
        },
      },
    },
  },
]);

globalStyle(`${SettingsSearchField} input::placeholder`, {
  color: color.Background.OnContainer,
  opacity: 1,
});

export const SettingsSearchClear = style([
  ClearButton,
  {
    '@media': {
      '(pointer: coarse)': { selectors: { '&&': { inlineSize: '44px', blockSize: '100%' } } },
    },
  },
]);

/** The `/` key cap at the end of the empty search field. */
export const SettingsSearchKey = style({
  direction: 'ltr',
  display: 'inline-grid',
  placeItems: 'center',
  minInlineSize: toRem(20),
  blockSize: toRem(20),
  paddingInline: toRem(4),
  borderRadius: config.radii.R300,
  boxShadow: `inset 0 0 0 ${config.borderWidth.B300} ${color.Background.ContainerLine}`,
  color: color.Background.OnContainer,
  font: 'inherit',
  fontSize: toRem(12),
  lineHeight: 1,
  opacity: 0.8,
});

/** The list of search results that takes the menu's place, as wide as the menu's rows. */
export const SettingsSearchResults = style({
  paddingInline: config.space.S100,
});

// The result Enter would open looks like the menu's current page.
globalStyle(`${SettingsSearchResults} > [aria-selected="true"]`, {
  backgroundColor: color.Background.ContainerActive,
});

/** The result grows to fit both its label and location, including at large Page Zoom. */
export const SettingsSearchRow = style([
  SettingsMenuRow,
  {
    selectors: { '&&': { blockSize: 'auto', minBlockSize: toRem(32), whiteSpace: 'normal' } },
    textAlign: 'start',
    overflowWrap: 'anywhere',
    '@media': {
      '(pointer: coarse)': { selectors: { '&&': { minBlockSize: '44px' } } },
    },
  },
]);

export const SettingsMenuFooter = style([
  SheetFooter,
  {
    selectors: { '&&': { paddingInline: INSET } },
    '@media': { [DESKTOP]: { selectors: { '&&': { paddingInline: NAV_INSET } } } },
  },
]);
globalStyle(`${SettingsMenuFooter} > button`, { color: color.Critical.Main });

globalStyle(`${SettingsNav} ${SettingsMenu}, ${SettingsNav} ${SettingsSearchResults}`, {
  '@media': { [DESKTOP]: { paddingInline: config.space.S200 } },
});

export const SettingsClose = style({
  minInlineSize: toRem(32),
  minBlockSize: toRem(32),
});

globalStyle(`[data-settings-modal] [data-settings-header="desktop"]`, {
  minBlockSize: toRem(80),
  height: 'auto',
  paddingInline: CONTENT_INSET,
});
globalStyle(`[data-settings-header="phone"], [data-settings-header="phone"] > button`, {
  '@media': { '(pointer: coarse)': { minBlockSize: '44px' } },
});
globalStyle(`[data-settings-header="phone"] > button`, {
  '@media': { '(pointer: coarse)': { minInlineSize: '44px' } },
});

const GLOBAL_PAGE = '[data-settings-page="global"]';
const PAGE_INTRO = '[data-settings-intro]';
globalStyle(`[data-settings-modal] ${GLOBAL_PAGE}`, {
  paddingBlockStart: config.space.S300,
  paddingInline: config.space.S400,
  '@media': { [DESKTOP]: { paddingBlockStart: config.space.S100, paddingInline: CONTENT_INSET } },
});
globalStyle(`${GLOBAL_PAGE} > div`, {
  '@media': { [COMPACT_SETTINGS]: { rowGap: config.space.S500 } },
});
globalStyle(`${PAGE_INTRO} > h1`, {
  fontSize: toRem(38),
  lineHeight: 1.15,
  fontWeight: config.fontWeight.W700,
  overflowWrap: 'anywhere',
});
globalStyle(PAGE_INTRO, {
  '@media': { [COMPACT_SETTINGS]: { paddingInline: config.space.S400 } },
});
globalStyle(`${PAGE_INTRO} ${ScopeLabel}`, {
  fontSize: toRem(14),
  lineHeight: toRem(22),
  alignItems: 'center',
  gap: config.space.S200,
  opacity: config.opacity.P400,
});
globalStyle(`${PAGE_INTRO} ${ScopeLabel} > svg`, { marginBlockStart: 0 });

/** Set on the content of every settings page by SettingsPageFrame. */
const SETTINGS_PAGE = '[data-settings-page]';
const SETTINGS_CARD = `${SETTINGS_PAGE} [data-sequence-card]`;

// Help and scope share a single quiet treatment on Settings glass. Tiles in other dialogs
// keep Folds' usual description priority.
globalStyle(`${SETTINGS_PAGE} ${ScopeLine}`, { opacity: config.opacity.P400 });
globalStyle(`${SETTINGS_PAGE} ${ScopeLine}:not(:empty)`, {
  '@media': {
    [COMPACT_SETTINGS]: {
      display: 'flex',
      flexDirection: 'column',
      alignItems: 'flex-start',
      gap: config.space.S100,
    },
  },
});
globalStyle(`${SETTINGS_PAGE} ${ScopeLine} > :first-child:not(:last-child)`, {
  '@media': { [COMPACT_SETTINGS]: { marginInlineEnd: 0 } },
});

// Keep padding on the individual rows. Global Settings adds inset separators below.
globalStyle(SETTINGS_CARD, {
  padding: 0,
  gap: 0,
});
globalStyle(`${SETTINGS_CARD} > *`, {
  paddingBlock: config.space.S300,
  paddingInline: config.space.S400,
});

// A section's heading, which its component marks with data-settings-heading, starts where the
// rows' text does. Only the mark makes a heading: the section in front of a card that is still
// loading stays as it is.
globalStyle(`${SETTINGS_PAGE} [data-settings-heading]`, {
  fontSize: toRem(15),
  lineHeight: toRem(22),
  fontWeight: config.fontWeight.W600,
  paddingInline: config.space.S400,
  marginBlockEnd: config.space.S200,
});

const GLOBAL_HEADING = `${GLOBAL_PAGE} [data-settings-heading]`;
const GLOBAL_TILE = `${GLOBAL_PAGE} [data-sequence-card] > [data-setting-id]`;

globalStyle(GLOBAL_HEADING, {
  fontSize: toRem(18),
  lineHeight: toRem(24),
  overflowWrap: 'anywhere',
  '@media': { [DESKTOP]: { paddingInline: 0 } },
});

globalStyle(`${GLOBAL_PAGE} ${SequenceCardStyle}`, {
  borderRadius: toRem(14),
  backgroundColor: `color-mix(in srgb, ${color.Surface.Container} 60%, ${color.SurfaceVariant.Container})`,
  boxShadow: `0 ${toRem(2)} ${toRem(8)} color-mix(in srgb, ${color.Other.Shadow} 28%, transparent)`,
});

globalStyle(GLOBAL_TILE, {
  position: 'relative',
  paddingBlock: config.space.S400,
  '@media': { [COMPACT_SETTINGS]: { paddingBlock: config.space.S300 } },
});
globalStyle(`${GLOBAL_TILE} + [data-setting-id]::before`, {
  content: '""',
  position: 'absolute',
  insetBlockStart: 0,
  insetInline: config.space.S400,
  height: 0,
  borderBlockStart: HAIRLINE,
  pointerEvents: 'none',
});
globalStyle(`${GLOBAL_PAGE} ${TileBody} > [id$="-title"]`, {
  fontSize: toRem(16),
  lineHeight: toRem(22),
  fontWeight: config.fontWeight.W600,
});
globalStyle(`${GLOBAL_TILE} ${ScopeLine}`, { fontSize: toRem(14), lineHeight: toRem(20) });

export const AdvancedTrigger = style({ paddingInlineStart: config.space.S200 });
globalStyle(`${GLOBAL_PAGE} ${AdvancedTrigger} > button > p`, {
  fontSize: toRem(18),
  fontWeight: config.fontWeight.W600,
});
globalStyle(`${GLOBAL_PAGE} ${AdvancedTrigger}, ${GLOBAL_PAGE} ${AdvancedTrigger} > button`, {
  '@media': { [DESKTOP]: { paddingInlineStart: 0 } },
});

// settings.png draws every button in a card with its outline ("Save computer service",
// "Use app default", "Open Connections"), whether or not the button asks for one.
globalStyle(`${SETTINGS_CARD} button:not([role="switch"])`, {
  borderWidth: config.borderWidth.B400,
});

// A search result's setting glows once in the primary color when its page brings it into view,
// within its row: rows reach the card's rim, so a glow around them would spill over it.
const settingFound = keyframes({
  from: { backgroundColor: color.Primary.Container },
  to: { backgroundColor: 'transparent' },
});

globalStyle('[data-setting-id][data-settings-highlight]', {
  borderRadius: config.radii.R300,
  animation: `${settingFound} 2s ease-out`,
  '@media': {
    '(prefers-reduced-motion: reduce)': {
      animation: 'none',
      outline: `${config.borderWidth.B600} solid ${color.Primary.Main}`,
      outlineOffset: toRem(4),
    },
  },
});
