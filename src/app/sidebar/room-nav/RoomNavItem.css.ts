import { createVar, fallbackVar, globalStyle, style } from '@vanilla-extract/css';
import { color, config, toRem } from 'folds';
import { navItemMinBlockSize } from '../../ui/nav/NavItem.css';
import { ListNavigation, menuFill, quietNavInk, roomFill, roomNotch } from '../ListNavigation.css';

export const roomNotchInset = createVar();
export const roomLeadingInset = createVar();
export const roomDisclosureWidth = createVar();
export const defaultRoomDisclosureWidth = toRem(24);
const resting = `${ListNavigation} &`;
const selected = `${resting}[data-selected=true]`;
export const RoomRow = style({
  selectors: {
    [resting]: { borderRadius: toRem(8) },
    [selected]: { backgroundColor: roomFill },
    [`${selected}[data-menu-open=true]`]: { backgroundColor: fallbackVar(menuFill, roomFill) },
    [`${selected}::before`]: {
      content: '""',
      position: 'absolute',
      insetInlineStart: fallbackVar(roomNotchInset, '0px'),
      insetBlock: `calc(${navItemMinBlockSize} / 4)`,
      inlineSize: toRem(2),
      borderRadius: config.radii.Pill,
      backgroundColor: fallbackVar(roomNotch, 'transparent'),
      pointerEvents: 'none',
    },
  },
  '@media': {
    '(forced-colors: active)': {
      selectors: {
        [`${selected}::before`]: { forcedColorAdjust: 'none' },
        [selected]: { outline: `1px solid ${roomFill}`, outlineOffset: '-1px' },
      },
    },
  },
});
globalStyle(`${ListNavigation} ${RoomRow} > a:focus-visible`, {
  outline: '2px solid transparent',
  outlineOffset: '-2px',
});

export const RoomGlyph = style({
  selectors: {
    [`${ListNavigation} &&`]: {
      inlineSize: toRem(20),
      blockSize: toRem(20),
      borderRadius: toRem(6),
      flexShrink: 0,
    },
  },
});
export const RoomDisclosure = style({
  selectors: {
    [`${RoomRow} &&`]: {
      position: 'relative',
      alignSelf: 'stretch',
      justifyContent: 'center',
      flex: 'none',
      inlineSize: fallbackVar(roomDisclosureWidth, defaultRoomDisclosureWidth),
      padding: 0,
      borderRadius: toRem(6),
    },
    '&:focus-visible': { outline: `2px solid ${color.Primary.Main}`, outlineOffset: '-2px' },
  },
  '@media': {
    '(pointer: coarse)': {
      // The built-in category hit slop must not reach the link or adjacent rows.
      selectors: { [`${RoomRow} &&[aria-expanded]::after`]: { insetBlock: 0, insetInline: 0 } },
    },
  },
});
export const RoomContent = style({
  selectors: {
    [`${ListNavigation} &&`]: {
      paddingInlineStart: fallbackVar(roomLeadingInset, config.space.S200),
    },
    [`${RoomRow}:has(> ${RoomDisclosure}) &&`]: { paddingInlineStart: 0 },
  },
});
export const RoomLabel = style({});
globalStyle(
  `${ListNavigation} ${RoomRow}[data-highlight=false]:not([data-selected=true]) ${RoomLabel}`,
  {
    color: quietNavInk,
    opacity: 1,
  }
);
globalStyle(`${ListNavigation} ${RoomRow}[data-selected=true] ${RoomLabel}`, {
  color: 'inherit',
  opacity: 1,
  fontWeight: 600,
});

/** Wraps a row avatar so an optional corner badge (such as an active-run dot) can sit over it. */
export const AvatarSlot = style({
  position: 'relative',
  display: 'inline-flex',
  flexShrink: 0,
});

/** Subtle rounded tile behind non-photo row avatars (group DM count, inline `+` action rows). */
export const SubtleAvatarTile = style({
  backgroundColor: color.SurfaceVariant.Container,
  color: color.SurfaceVariant.OnContainer,
});

/** Rounded-square member count avatar for group direct messages (> 2 active members). */
export const GroupCountAvatar = style([
  SubtleAvatarTile,
  {
    fontVariantNumeric: 'tabular-nums',
  },
]);

/** Keeps the room name truncatable while a trailing self-DM tag stays visible. */
export const NameRow = style({
  display: 'inline-flex',
  alignItems: 'center',
  gap: config.space.S100,
  flexGrow: 1,
  minInlineSize: 0,
});

/** Muted inline `you` label beside a self-DM's name. */
export const SelfDirectTag = style({
  flexShrink: 0,
  opacity: config.opacity.P500,
  fontWeight: config.fontWeight.W400,
});
