import { createVar, fallbackVar, style } from '@vanilla-extract/css';
import { color, config, toRem } from 'folds';
import { navItemMinBlockSize } from '../../ui/nav/NavItem.css';
import {
  defaultRoomDisclosureWidth,
  roomDisclosureWidth,
  roomLeadingInset,
  roomNotchInset,
} from './RoomNavItem.css';

const joint = createVar();
const rowMiddle = `calc(${navItemMinBlockSize} / 2)`;
const radius = toRem(4);
const guide = `1px solid ${color.Background.ContainerLine}`;

export const SubRoomBranch = style({
  vars: { [joint]: `calc(${fallbackVar(roomDisclosureWidth, defaultRoomDisclosureWidth)} / 2)` },
  paddingInlineStart: `calc(2 * ${joint})`,
});

export const SubRoomItem = style({
  position: 'relative',
  vars: {
    [roomLeadingInset]: config.space.S200,
    [roomNotchInset]: '0px',
    [roomDisclosureWidth]: defaultRoomDisclosureWidth,
  },
  selectors: {
    '&::after, &:not(:last-child)::before': {
      content: '""',
      position: 'absolute',
      insetBlockStart: 0,
      insetInlineStart: `calc(-1 * ${joint})`,
      borderInlineStart: guide,
      pointerEvents: 'none',
      boxSizing: 'border-box',
    },
    '&::after': {
      blockSize: rowMiddle,
      inlineSize: joint,
      borderBlockEnd: guide,
      borderEndStartRadius: radius,
    },
    '&:not(:last-child)::before': { insetBlockEnd: 0 },
    // The continuing trunk owns the first pixel; the elbow branches off it without overpainting.
    '&:not(:last-child)::after': {
      insetBlockStart: `calc(${rowMiddle} - ${radius})`,
      insetInlineStart: `calc(1px - ${joint})`,
      blockSize: radius,
      inlineSize: `calc(${joint} - 1px)`,
    },
  },
});

export const BranchUnread = style({
  position: 'absolute',
  // Keep the dot in the same place relative to the chevron.
  insetBlockStart: `calc(${rowMiddle} - ${toRem(11)})`,
  insetInlineEnd: toRem(2),
  pointerEvents: 'none',
});
