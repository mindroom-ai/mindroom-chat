import { createVar, fallbackVar, style } from '@vanilla-extract/css';
import { color, config, toRem } from 'folds';
import {
  RoomGlyph,
  RoomRow,
  roomGlyphSize,
  roomLeadingInset,
  roomNotchInset,
  roomSpacing,
} from './RoomNavItem.css';

const joint = createVar();
const elbow = createVar();
const rowMiddle = toRem(18);
const radius = toRem(6);
const guide = `1px solid ${color.Background.ContainerLine}`;

export const SubRoomBranch = style({
  position: 'relative',
  vars: {
    [joint]: `calc(${fallbackVar(roomLeadingInset, config.space.S200)} + ${roomGlyphSize} / 2)`,
    [elbow]: `calc(${roomGlyphSize} / 2 + ${toRem(10)})`,
  },
  paddingInlineStart: `calc(${joint} + ${elbow})`,
  selectors: {
    // An iconless parent starts the next guide at its own elbow, not under its text.
    [`${RoomRow}:not(:has(${RoomGlyph})) + &`]: { vars: { [joint]: '0px', [elbow]: toRem(10) } },
    '&::before': {
      content: '""',
      position: 'absolute',
      insetBlockEnd: '100%',
      insetInlineStart: joint,
      blockSize: `calc(${rowMiddle} - ${roomGlyphSize} / 2)`,
      borderInlineStart: guide,
      pointerEvents: 'none',
    },
  },
});

export const SubRoomItem = style({
  position: 'relative',
  vars: {
    [roomLeadingInset]: fallbackVar(roomSpacing, config.space.S200),
    [roomNotchInset]: '0px',
  },
  selectors: {
    '&::after, &:not(:last-child)::before': {
      content: '""',
      position: 'absolute',
      insetBlockStart: 0,
      insetInlineStart: `calc(-1 * ${elbow})`,
      borderInlineStart: guide,
      pointerEvents: 'none',
      boxSizing: 'border-box',
    },
    '&::after': {
      blockSize: rowMiddle,
      inlineSize: elbow,
      borderBlockEnd: guide,
      borderEndStartRadius: radius,
    },
    '&:not(:last-child)::before': { insetBlockEnd: 0 },
    // The continuing trunk owns the first pixel; the elbow branches off it without overpainting.
    '&:not(:last-child)::after': {
      insetBlockStart: `calc(${rowMiddle} - ${radius})`,
      insetInlineStart: `calc(1px - ${elbow})`,
      blockSize: radius,
      inlineSize: `calc(${elbow} - 1px)`,
    },
  },
});

export const BranchUnread = style({
  position: 'absolute',
  insetBlockStart: toRem(7),
  insetInlineEnd: toRem(2),
  pointerEvents: 'none',
});
