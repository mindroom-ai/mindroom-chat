import { createVar, style } from '@vanilla-extract/css';
import { color, toRem } from 'folds';
import { navItemMinBlockSize } from '../../ui/nav/NavItem.css';
import {
  RoomGlyph,
  RoomRow,
  roomContentGapVar,
  roomGlyphSize,
  roomNotchInset,
  roomRowSpacing,
} from './RoomNavItem.css';

const joint = createVar();
const iconlessBend = createVar();
const bend = createVar();
const rowMiddle = `calc(${navItemMinBlockSize} / 2)`;
const radius = toRem(4);
const step = toRem(10);
const guide = `1px solid ${color.Background.ContainerLine}`;
const iconlessRow = `${RoomRow}:not(:has(${RoomGlyph}))`;

export const SubRoomBranch = style({
  position: 'relative',
  vars: {
    [joint]: `calc(${roomRowSpacing} + ${roomGlyphSize} / 2)`,
    [bend]: radius,
    [iconlessBend]: `calc(${roomGlyphSize} / 2 + ${step})`,
  },
  paddingInlineStart: joint,
  selectors: {
    // An iconless parent continues from its own elbow instead of starting under its text.
    [`${iconlessRow} + &`]: { vars: { [joint]: '0px', [bend]: step, [iconlessBend]: step } },
    '&::before': {
      content: '""',
      position: 'absolute',
      insetBlockEnd: '100%',
      insetInlineStart: joint,
      blockSize: `calc(${rowMiddle} - ${roomGlyphSize} / 2)`,
      borderInlineStart: guide,
      pointerEvents: 'none',
    },
    [`${iconlessRow} + &::before`]: { blockSize: rowMiddle },
  },
});

export const SubRoomItem = style({
  position: 'relative',
  paddingInlineStart: bend,
  vars: { [roomNotchInset]: '0px', [roomContentGapVar]: roomRowSpacing },
  selectors: {
    [`&:not(:has(> ${RoomRow} ${RoomGlyph}))`]: { vars: { [bend]: iconlessBend } },
    '&::after, &:not(:last-child)::before': {
      content: '""',
      position: 'absolute',
      insetBlockStart: 0,
      insetInlineStart: 0,
      borderInlineStart: guide,
      pointerEvents: 'none',
      boxSizing: 'border-box',
    },
    '&::after': {
      blockSize: rowMiddle,
      inlineSize: bend,
      borderBlockEnd: guide,
      borderEndStartRadius: radius,
    },
    '&:not(:last-child)::before': { insetBlockEnd: 0 },
    // The continuing trunk owns the first pixel; the elbow branches off it without overpainting.
    '&:not(:last-child)::after': {
      insetBlockStart: `calc(${rowMiddle} - ${radius})`,
      insetInlineStart: '1px',
      blockSize: radius,
      inlineSize: `calc(${bend} - 1px)`,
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
