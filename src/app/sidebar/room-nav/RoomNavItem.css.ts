import { createVar, fallbackVar, globalStyle, style } from '@vanilla-extract/css';
import { color, config, toRem } from 'folds';
import { NavAction } from '../../ui/nav/NavItem.css';
import { ListNavigation, roomFill, roomNotch } from '../ListNavigation.css';

export const roomNotchInset = createVar();
const resting = `${ListNavigation} &`;
const selected = `${resting}[data-selected=true]`;
export const RoomRow = style({
  selectors: {
    [resting]: { borderRadius: toRem(8) },
    [selected]: { backgroundColor: roomFill },
    [`${selected}::before`]: {
      content: '""',
      position: 'absolute',
      insetInlineStart: fallbackVar(roomNotchInset, '0px'),
      insetBlock: toRem(9),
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
globalStyle(`${ListNavigation} ${RoomRow} > ${NavAction}:focus-visible`, {
  outline: '2px solid transparent',
  outlineOffset: '-2px',
});

export const SubRoomBranch = style({
  paddingInlineStart: config.space.S400,
  vars: { [roomNotchInset]: '0px' },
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
