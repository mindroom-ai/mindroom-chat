import { style } from '@vanilla-extract/css';
import { color, config, toRem } from 'folds';
import { TABLET_MAX_WIDTH } from '../../lib/screenBreakpoints';
import { CompactTouchNavRows, navItemMinBlockSizeVar } from '../../ui/nav/NavItem.css';
import { roomNotchInset, roomRowSpacing, roomRowSpacingVar } from '../room-nav/RoomNavItem.css';
import { spaceJoint } from './SpaceSectionHeader.css';

const desktopPointer = `(width > ${TABLET_MAX_WIDTH}px) and (pointer: fine) and (not (any-pointer: coarse))`;

/** Wide desktops use a shorter pitch; coarse pointers leave more room for the wider toggle. */
export const RoomListRowSize = style([
  CompactTouchNavRows,
  {
    '@media': {
      [desktopPointer]: { vars: { [navItemMinBlockSizeVar]: toRem(32) } },
      '(pointer: coarse)': { vars: { [roomRowSpacingVar]: config.space.S100 } },
    },
  },
]);

/** Stack of groups; each group gives its rows their own pitch. */
export const SpaceSectionStack = style({
  display: 'flex',
  flexDirection: 'column',
  gap: config.space.S100,
});

/** Top-level expanded spaces breathe below while collapsed spaces stay compact. */
export const SpaceSectionNode = style({
  vars: { [spaceJoint]: toRem(13) },
  selectors: {
    '&[data-depth="0"][data-expanded="true"]': {
      marginBlockEnd: config.space.S200,
    },
    '&[data-depth="0"][data-expanded="true"]:last-child': {
      marginBlockEnd: 0,
    },
  },
});

// Room icons start where their space's avatar does: two joints in, less the row's own padding.
const branchInset = `calc(${spaceJoint} - ${roomRowSpacing})`;

/** Indented tree block with a subtle inline-start guide for a space's rooms and sub-spaces. */
export const NestedChildren = style({
  marginInlineStart: spaceJoint,
  paddingInlineStart: `calc(${branchInset} - 1px)`,
  borderInlineStart: `1px solid ${color.Background.ContainerLine}`,
  vars: {
    [roomNotchInset]: `calc(-1 * ${branchInset})`,
  },
  display: 'flex',
  flexDirection: 'column',
});
