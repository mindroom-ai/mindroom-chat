import { createContainer, style } from '@vanilla-extract/css';
import { color, config, toRem } from 'folds';
import { roomLeadingInset, roomNotchInset, roomSpacing } from '../room-nav/RoomNavItem.css';
import { spaceJoint } from './SpaceSectionHeader.css';

const spaceSection = createContainer();

/** Stack of groups; each group gives its rows their own pitch. */
export const SpaceSectionStack = style({
  display: 'flex',
  flexDirection: 'column',
  gap: config.space.S100,
});

/** Top-level expanded spaces breathe below while collapsed spaces stay compact. */
export const SpaceSectionNode = style({
  containerName: spaceSection,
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
export const NestedChildren = style({
  marginInlineStart: spaceJoint,
  paddingInlineStart: `calc(${branchInset} - 1px)`,
  borderInlineStart: `1px solid ${color.Background.ContainerLine}`,
  vars: {
    [roomNotchInset]: `calc(-1 * ${branchInset})`,
    [roomLeadingInset]: `calc(2 * ${spaceJoint})`,
  },
  display: 'flex',
  flexDirection: 'column',
  '@container': {
    // Leave room for the name beside a trailing toggle and status at larger page zoom.
    [`${spaceSection} (inline-size < ${toRem(190)})`]: {
      vars: { [roomLeadingInset]: roomSpacing, [roomSpacing]: config.space.S100 },
    },
  },
});
