import { globalStyle, style, type StyleRule } from '@vanilla-extract/css';
import { color, config, toRem } from 'folds';

import {
  BORDER,
  BUTTON_BASE,
  CODE_CANVAS,
  FOCUS_RING,
  INLINE_FLEX,
  INTERACTIVE_CHIP,
  PRIMARY_ACTIVE,
  SMALL_SCREEN,
  TRANSPARENT_BORDER,
  copiedStyle,
} from './jsonTreeStyles';

const DISABLED = { opacity: 0.45, cursor: 'default' };
const ICON_BTN_BASE: StyleRule = {
  ...BUTTON_BASE,
  ...INLINE_FLEX,
  justifyContent: 'center',
  padding: 0,
  backgroundColor: 'transparent',
  color: color.SurfaceVariant.OnContainer,
};
const INLINE_PILL_BASE: StyleRule = {
  ...BUTTON_BASE,
  border: BORDER,
  backgroundColor: color.Surface.Container,
  color: color.Surface.OnContainer,
  fontFamily: 'inherit',
  fontSize: toRem(11),
  paddingBlock: 0,
  paddingInline: config.space.S100,
};
const INLINE_PILL_HOVER = {
  borderColor: color.Primary.ContainerLine,
  backgroundColor: color.Surface.ContainerHover,
};
export const ToolbarButton = style({
  ...INTERACTIVE_CHIP,
  fontWeight: config.fontWeight.W500,
  paddingBlock: toRem(3),
  whiteSpace: 'nowrap',
  selectors: {
    '&:hover:not(:disabled)': { backgroundColor: color.SurfaceVariant.ContainerHover },
    '&[aria-pressed="true"]': PRIMARY_ACTIVE,
    '&[aria-pressed="true"]:hover:not(:disabled)': {
      backgroundColor: color.Primary.ContainerHover,
    },
    '&:disabled': DISABLED,
    '&:focus-visible': FOCUS_RING,
  },
});

export const FilterGroup = style({
  display: 'grid',
  gridAutoFlow: 'column',
  gridAutoColumns: 'minmax(7.5rem, 1fr) auto',
  alignItems: 'center',
  gap: config.space.S200,
  flex: '1 1 9rem',
});
export const FilterField = style({
  '@media': { '(pointer: fine)': { selectors: { '&&': { minBlockSize: toRem(28) } } } },
});
export const FilterCount = style({
  fontSize: toRem(11.5),
  color: color.Surface.OnContainer,
  whiteSpace: 'nowrap',
});

export const TreeRoot = style({
  ...CODE_CANVAS,
  padding: config.space.S300,
  '@media': { [SMALL_SCREEN]: { paddingInline: config.space.S200, fontSize: toRem(12) } },
});
export const TreeLine = style({
  display: 'flex',
  alignItems: 'flex-start',
  borderRadius: config.radii.R300,
  paddingBlock: toRem(1),
  paddingInlineEnd: config.space.S100,
  minInlineSize: 0,
  selectors: { '&:hover, &:focus-within': { boxShadow: `inset 2px 0 0 ${color.Primary.Main}` } },
});
export const TreeGutter = style({
  ...INLINE_FLEX,
  inlineSize: toRem(20),
  flexShrink: 0,
  justifyContent: 'center',
  userSelect: 'none',
});
export const FoldButton = style({
  ...ICON_BTN_BASE,
  border: 0,
  inlineSize: toRem(18),
  blockSize: toRem(20),
  selectors: {
    '&:hover:not(:disabled)': { backgroundColor: color.SurfaceVariant.ContainerActive },
    '&:disabled': DISABLED,
    '&:focus-visible': FOCUS_RING,
  },
});
export const TreeText = style({
  flex: 1,
  minInlineSize: 0,
  overflowWrap: 'anywhere',
  whiteSpace: 'pre-wrap',
  textAlign: 'start',
});
export const TreeChildren = style({
  marginInlineStart: toRem(14),
  paddingInlineStart: toRem(6),
  borderInlineStart: BORDER,
  '@media': { [SMALL_SCREEN]: { marginInlineStart: toRem(10), paddingInlineStart: toRem(4) } },
});
export const FoldPill = style({
  ...INLINE_PILL_BASE,
  ...INLINE_FLEX,
  marginInline: toRem(4),
  lineHeight: 1.45,
  verticalAlign: 'baseline',
  selectors: { '&:hover': INLINE_PILL_HOVER, '&:focus-visible': FOCUS_RING },
});
export const StringPreviewBtn = style({
  ...BUTTON_BASE,
  border: 0,
  backgroundColor: 'transparent',
  padding: 0,
  color: 'inherit',
  textAlign: 'start',
  display: 'inline',
  overflowWrap: 'anywhere',
  selectors: { '&:focus-visible': { ...FOCUS_RING, borderRadius: config.radii.R300 } },
});
export const StringLenPill = style({
  ...INLINE_PILL_BASE,
  display: 'inline-block',
  lineHeight: 1.4,
  whiteSpace: 'nowrap',
  selectors: {
    '&:hover:not(:disabled)': INLINE_PILL_HOVER,
    '&:disabled': DISABLED,
    '&:focus-visible': FOCUS_RING,
  },
});
export const StringPillWrap = style({
  display: 'inline-flex',
  alignItems: 'baseline',
  marginInlineStart: toRem(6),
  whiteSpace: 'nowrap',
});
export const TimestampHint = style({ fontSize: toRem(11.5) });
export const MatchMark = style({
  backgroundColor: color.Warning.Container,
  color: color.Warning.OnContainer,
  borderRadius: toRem(2),
  paddingInline: toRem(1),
});
export const RowCopyBtn = style({
  ...ICON_BTN_BASE,
  border: TRANSPARENT_BORDER,
  inlineSize: toRem(22),
  blockSize: toRem(20),
  marginInlineStart: config.space.S100,
  opacity: 0,
  flexShrink: 0,
  '@media': {
    '(pointer: coarse)': { opacity: 0.55, minInlineSize: toRem(28), minBlockSize: toRem(28) },
    [SMALL_SCREEN]: { opacity: 0.55 },
  },
  selectors: {
    '&:hover': {
      opacity: 1,
      borderColor: color.SurfaceVariant.ContainerLine,
      backgroundColor: color.Surface.Container,
    },
    '&:focus-visible': { opacity: 1, ...FOCUS_RING },
  },
});
// Declared after RowCopyBtn so copied state wins specificity.
export const RowCopyBtnCopied = copiedStyle({ opacity: 1 });

globalStyle(`:is(${TreeLine}:hover, ${TreeLine}:focus-within) ${RowCopyBtn}`, { opacity: 0.85 });
globalStyle(
  `:is(${TreeLine}:hover, ${TreeLine}:focus-within) :is(${RowCopyBtn}:hover, ${RowCopyBtn}:focus-visible, ${RowCopyBtnCopied})`,
  { opacity: 1 }
);

export const RowCopyIcon = style({ inlineSize: toRem(13), blockSize: toRem(13) });
export const EmptyFilter = style({
  paddingBlock: config.space.S400,
  paddingInline: config.space.S300,
  fontSize: toRem(13),
  color: color.SurfaceVariant.OnContainer,
});
