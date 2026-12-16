import { style } from '@vanilla-extract/css';
import { color, config, toRem } from 'folds';
import { roomListContainer } from '../ListNavigation.css';
import { RoomListLayout, roomLeadingInset, roomNotchInset } from '../room-nav/RoomNavItem.css';
import { spaceJoint } from './SpaceSectionHeader.css';

/** Stack of groups; each group gives its rows their own pitch. */
export const SpaceSectionStack = style([
  RoomListLayout,
  { display: 'flex', flexDirection: 'column', gap: config.space.S100 },
]);

/** Top-level expanded spaces breathe below while collapsed spaces stay compact. */
export const SpaceSectionNode = style({
  containerName: roomListContainer,
  containerType: 'inline-size',
  vars: { [spaceJoint]: toRem(13) },
  '@media': { '(pointer: coarse)': { vars: { [spaceJoint]: toRem(16) } } },
  selectors: {
    '&[data-depth="0"][data-expanded="true"]': {
      marginBlockEnd: config.space.S200,
    },
    '&[data-depth="0"][data-expanded="true"]:last-child': {
      marginBlockEnd: 0,
    },
  },
});

const branchInset = `calc(${toRem(21)} - ${spaceJoint})`;

/** Indented tree block with a subtle inline-start guide for a space's rooms and sub-spaces. */
export const NestedChildren = style([
  RoomListLayout,
  {
    marginInlineStart: spaceJoint,
    paddingInlineStart: `calc(${branchInset} - 1px)`,
    borderInlineStart: `1px solid ${color.Background.ContainerLine}`,
    vars: {
      [roomNotchInset]: `calc(-1 * ${branchInset})`,
      [roomLeadingInset]: `calc(2 * ${spaceJoint})`,
    },
    display: 'flex',
    flexDirection: 'column',
  },
]);
