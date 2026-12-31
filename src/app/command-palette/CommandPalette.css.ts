import { globalStyle, style } from '@vanilla-extract/css';
import { color, config, toRem } from 'folds';
import { corner } from '../ui/styles/corners';
import { SheetFooter } from '../ui/DialogChrome.css';
import { inlineScrollFadeReach } from '../ui/inlineScrollFade.css';
import { touchTarget } from '../ui/styles/touchTarget';

export const Palette = style({
  display: 'flex',
  flexDirection: 'column',
  flex: '1 1 auto',
  minHeight: 0,
  color: color.Surface.OnContainer,
});

export const Search = style({
  display: 'grid',
  gridTemplateColumns: 'minmax(0, 1fr) auto',
  alignItems: 'center',
  gap: config.space.S300,
  paddingBlock: `${toRem(18)} ${config.space.S300}`,
  paddingInline: toRem(20),
  flexShrink: 0,
});

export const Input = style({
  // Keep iOS from zooming into the search when it gains focus.
  selectors: { '&&&': { fontSize: toRem(16), minBlockSize: toRem(40) } },
  '@media': { '(pointer: coarse)': { selectors: { '&&&': { minBlockSize: toRem(44) } } } },
});
globalStyle(`${Input}${Input} > input`, { lineHeight: toRem(24) });

// Truncate long page titles so the query still has room on narrow screens.
export const PageChip = style([
  touchTarget('4px'),
  {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 2,
    flex: 'none',
    maxWidth: '45%',
    minWidth: 0,
    minHeight: 28,
    paddingBlock: 4,
    paddingInlineStart: 6,
    paddingInlineEnd: 10,
    border: 0,
    borderRadius: config.radii.Pill,
    background: `color-mix(in srgb, ${color.SurfaceVariant.Container} 65%, transparent)`,
    color: color.SurfaceVariant.OnContainer,
    font: 'inherit',
    fontSize: 13,
    fontWeight: 500,
    lineHeight: '20px',
    whiteSpace: 'nowrap',
    cursor: 'pointer',
    ':hover': { background: color.SurfaceVariant.ContainerHover },
    ':focus-visible': { outline: `2px solid ${color.Primary.Main}`, outlineOffset: 2 },
  },
]);

// The chip's title, clipped inside it, so the chip's reach for a finger stays whole.
export const PageChipTitle = style({
  minWidth: 0,
  overflow: 'hidden',
  textOverflow: 'ellipsis',
});

const tabInset = '20px';
const tabFadeReach = `calc(${tabInset} + 1.75rem)`;

// One row of tabs under the field; on a narrow screen it scrolls sideways.
export const Tabs = style({
  display: 'flex',
  gap: 4,
  paddingBlockEnd: toRem(12),
  paddingInline: tabInset,
  vars: { [inlineScrollFadeReach]: tabFadeReach },
  scrollPaddingInline: tabFadeReach,
  overflowX: 'auto',
  overscrollBehaviorInline: 'contain',
  // The row scrolls by swipe or by switching tabs; a scrollbar under it would read as a divider.
  scrollbarWidth: 'none',
  selectors: { '&::-webkit-scrollbar': { display: 'none' } },
  flexShrink: 0,
  borderBottom: `1px solid ${color.Surface.ContainerLine}`,
  // Room inside the row's clip for the tabs' hit areas, which reach 2 px above them.
  '@media': { '(pointer: coarse)': { paddingTop: 2, marginTop: -2 } },
});

export const Tab = style([
  // 4 px apart: to a finger each reaches 2 px out, 44 px tall.
  touchTarget('2px'),
  {
    display: 'inline-flex',
    alignItems: 'center',
    flex: 'none',
    whiteSpace: 'nowrap',
    padding: '7px 12px',
    minHeight: 32,
    border: '1px solid transparent',
    borderRadius: corner.control,
    font: 'inherit',
    fontSize: 12,
    fontWeight: 500,
    color: color.SurfaceVariant.OnContainer,
    background: 'none',
    cursor: 'pointer',
    ':hover': { background: color.Surface.ContainerHover },
    ':focus-visible': { outline: `2px solid ${color.Primary.Main}`, outlineOffset: -2 },
    selectors: {
      '&[aria-selected="true"]': {
        color: color.Primary.OnContainer,
        background: `color-mix(in srgb, ${color.Primary.Container} 88%, transparent)`,
        borderColor: color.Primary.ContainerLine,
        boxShadow: 'inset 0 1px 0 rgb(255 255 255 / 10%)',
      },
    },
    '@media': { '(max-width: 480px)': { minHeight: 40 } },
  },
]);

export const Results = style({
  padding: '8px 10px 12px',
  scrollPaddingBlock: 8,
});

export const Group = style({ selectors: { '& + &': { marginTop: 12 } } });

export const GroupTitle = style({
  display: 'flex',
  alignItems: 'center',
  gap: 8,
  padding: '8px 10px',
  color: color.SurfaceVariant.OnContainer,
  fontSize: 11,
  fontWeight: 600,
  lineHeight: '16px',
  letterSpacing: '0.04em',
});

export const GroupCount = style({ fontWeight: 400, opacity: 0.8 });

export const SubGroupTitle = style({
  display: 'flex',
  alignItems: 'center',
  gap: 5,
  padding: '4px 10px 3px',
  color: color.SurfaceVariant.OnContainer,
  fontSize: 11,
  fontWeight: 500,
  lineHeight: '16px',
  letterSpacing: '0.03em',
});

export const SubGroupDivider = style({
  marginTop: 6,
  paddingTop: 7,
  borderTop: `1px solid color-mix(in srgb, ${color.Surface.OnContainer} 12%, transparent)`,
});

// A quiet line in a section: loading, an error, no matches, or encrypted rooms left out.
export const Note = style({
  display: 'flex',
  alignItems: 'center',
  gap: 8,
  padding: '4px 10px 8px',
  color: color.SurfaceVariant.OnContainer,
  fontSize: 12,
  lineHeight: '17px',
});

export const Row = style({
  display: 'flex',
  alignItems: 'center',
  gap: 12,
  minHeight: 60,
  padding: '10px',
  borderRadius: corner.row,
  cursor: 'pointer',
  outline: 'none',
  selectors: {
    '&[data-selected="true"]': {
      background: `color-mix(in srgb, ${color.Primary.Container} 88%, transparent)`,
      boxShadow: `inset 0 0 0 1px ${color.Primary.ContainerLine}, inset 0 1px 0 rgb(255 255 255 / 10%), 0 2px 8px rgb(0 0 0 / 4%)`,
    },
    '&[data-resolved="true"]': {
      background: `color-mix(in srgb, ${color.Success.Container} 72%, transparent)`,
      boxShadow: `inset 0 0 0 1px color-mix(in srgb, ${color.Success.ContainerLine} 80%, transparent)`,
      color: color.Success.OnContainer,
    },
    '&[data-resolved="true"][data-selected="true"]': {
      background: `color-mix(in srgb, ${color.Success.ContainerHover} 92%, transparent)`,
      boxShadow: `inset 0 0 0 2px ${color.Success.Main}, inset 0 1px 0 rgb(255 255 255 / 10%), 0 2px 8px rgb(0 0 0 / 4%)`,
    },
    '&[data-resolved="true"] + &[data-resolved="true"]': { marginTop: 2 },
  },
  ':focus-visible': { outline: `2px solid ${color.Primary.Main}`, outlineOffset: -2 },
});

// Give iOS one hit target for the option, even when fallback text or search marks change.
globalStyle(`${Palette}[data-ios] ${Row}[data-kind="thread"] > *`, { pointerEvents: 'none' });

export const RowIcon = style({
  display: 'flex',
  alignItems: 'center',
  placeContent: 'center',
  flex: 'none',
  width: 34,
  height: 34,
  borderRadius: corner.control,
  background: `color-mix(in srgb, ${color.SurfaceVariant.Container} 65%, transparent)`,
  boxShadow: 'inset 0 1px 0 rgb(255 255 255 / 8%)',
  color: color.SurfaceVariant.OnContainer,
  selectors: {
    [`${Row}[data-selected="true"] &`]: {
      color: color.Primary.OnContainer,
      background: `color-mix(in srgb, ${color.Primary.ContainerHover} 75%, transparent)`,
    },
    [`${Row}[data-resolved="true"] &, ${Row}[data-resolved="true"][data-selected="true"] &`]: {
      background: color.Success.Main,
      color: color.Success.OnMain,
    },
  },
});

// A person's picture takes the icon's place, as round as everywhere else.
export const RowAvatar = style({
  display: 'flex',
  alignItems: 'center',
  placeContent: 'center',
  flex: 'none',
  width: 34,
  height: 34,
});

export const RowText = style({
  display: 'flex',
  flexDirection: 'column',
  gap: 3,
  flex: '1 1 auto',
  minWidth: 0,
});

// The first line of a row: its title, then for a message where it was said and when.
export const RowHeading = style({
  display: 'flex',
  alignItems: 'baseline',
  gap: 8,
  minWidth: 0,
});

export const RowTitle = style({
  overflow: 'hidden',
  textOverflow: 'ellipsis',
  whiteSpace: 'nowrap',
  fontSize: 14,
  fontWeight: 500,
  lineHeight: '20px',
  minWidth: 0,
});

export const RowPlace = style({
  flex: '1 1 auto',
  minWidth: 0,
  overflow: 'hidden',
  textOverflow: 'ellipsis',
  textWrap: 'nowrap',
  fontSize: 12,
  color: color.SurfaceVariant.OnContainer,
});

// A message's sender keeps its whole name, up to half the line; where it was said gives way first.
globalStyle(`${RowTitle}:has(+ ${RowPlace})`, { flexShrink: 0, maxWidth: '50%' });

export const RowTime = style({
  flex: 'none',
  marginInlineStart: 'auto',
  color: color.SurfaceVariant.OnContainer,
  fontSize: 11,
  fontVariantNumeric: 'tabular-nums',
});

const resolvedTagBorderColor = `color-mix(in srgb, ${color.Success.Main} 45%, ${color.Success.ContainerLine})`;

export const Tag = style({
  flex: 'none',
  padding: '1px 6px',
  border: `1px solid ${color.Surface.ContainerLine}`,
  borderRadius: config.radii.R300,
  color: color.SurfaceVariant.OnContainer,
  fontSize: 10,
  fontWeight: 600,
  lineHeight: '14px',
  letterSpacing: '0.04em',
  selectors: {
    [`${Row}[data-resolved="true"] &`]: {
      color: color.Success.OnContainer,
      borderColor: resolvedTagBorderColor,
    },
  },
});

export const Match = style({
  padding: '0 1px',
  borderRadius: 2,
  color: 'inherit',
  background: `color-mix(in srgb, ${color.Warning.Container} 80%, transparent)`,
  fontWeight: 600,
});

// The letters of a title, or of the line under it, that matched the typed text. The weight
// stays as it is, so a row keeps its width and Arabic letters keep their joins.
export const TitleMatch = style({
  background: 'none',
  color: color.Primary.Main,
  fontWeight: 'inherit',
  textDecoration: 'underline',
  textDecorationThickness: 1,
  textUnderlineOffset: 2,
  selectors: {
    [`${Row}[data-resolved="true"] &`]: { color: color.Success.MainLine },
  },
});

export const RowDescription = style({
  overflow: 'hidden',
  textOverflow: 'ellipsis',
  textWrap: 'nowrap',
  color: color.SurfaceVariant.OnContainer,
  fontSize: 12,
  lineHeight: '17px',
  selectors: {
    [`${Row}[data-resolved="true"] &`]: { color: color.Success.OnContainer },
  },
});

export const RowState = style({
  flex: 'none',
  color: color.SurfaceVariant.OnContainer,
  fontSize: 12,
  lineHeight: '17px',
});

export const RowEnd = style({
  display: 'inline-flex',
  alignItems: 'center',
  gap: config.space.S200,
  flex: 'none',
  color: color.SurfaceVariant.OnContainer,
});

export const RowEnter = style({
  flex: 'none',
  pointerEvents: 'none',
  visibility: 'hidden',
  color: color.SurfaceVariant.OnContainer,
  selectors: {
    [`${Row}[data-selected="true"] &`]: { visibility: 'visible' },
    [`${Row}[data-resolved="true"] &`]: { color: color.Success.OnContainer },
  },
  '@media': { '(pointer: coarse)': { display: 'none' } },
});

export const Key = style({
  direction: 'ltr',
  unicodeBidi: 'isolate',
  display: 'inline-flex',
  placeContent: 'center',
  alignItems: 'center',
  minWidth: 20,
  height: 20,
  padding: '0 4px',
  border: `1px solid ${color.Surface.ContainerLine}`,
  borderRadius: 4,
  fontFamily: 'inherit',
  fontSize: 11,
  lineHeight: 1,
  background: `color-mix(in srgb, ${color.Surface.Container} 50%, transparent)`,
  boxShadow: 'inset 0 1px 0 rgb(255 255 255 / 6%)',
});

export const Footer = style([
  SheetFooter,
  {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    flexWrap: 'wrap',
    gap: '8px 16px',
    minHeight: 46,
    paddingBlock: 10,
    paddingInline: 20,
    color: color.SurfaceVariant.OnContainer,
    fontSize: 11,
  },
]);

export const KeyboardHints = style({
  display: 'flex',
  gap: 14,
  '@media': { '(max-width: 480px), (pointer: coarse)': { display: 'none' } },
});

export const Hint = style({ display: 'inline-flex', alignItems: 'center', gap: 4 });

export const Empty = style({
  display: 'flex',
  flexDirection: 'column',
  alignItems: 'center',
  placeContent: 'center',
  gap: 12,
  minHeight: 220,
  padding: '32px 20px',
  textAlign: 'center',
  color: color.SurfaceVariant.OnContainer,
});

export const EmptyTitle = style({
  color: color.Surface.OnContainer,
  fontSize: 14,
  fontWeight: 500,
});
export const EmptyDescription = style({ fontSize: 13, lineHeight: '20px', maxWidth: 280 });
