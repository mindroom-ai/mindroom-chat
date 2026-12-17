import { style } from '@vanilla-extract/css';
import { DefaultReset, color, config, toRem } from 'folds';
import {
  TRANSPARENT_BORDER,
  FOCUS_RING,
  SMALL_SCREEN,
  INLINE_FLEX,
  PRIMARY_ACTIVE,
  SURFACE_VARIANT_BOX,
  INTERACTIVE_CHIP,
  CODE_CANVAS,
  copiedStyle,
  MONO_FONT,
} from './jsonTreeStyles';
export {
  ToolbarButton,
  FilterGroup,
  FilterField,
  FilterCount,
  TreeRoot,
  TreeLine,
  TreeGutter,
  FoldButton,
  TreeText,
  TreeChildren,
  FoldPill,
  StringPreviewBtn,
  StringLenPill,
  StringPillWrap,
  TimestampHint,
  MatchMark,
  RowCopyBtn,
  RowCopyBtnCopied,
  RowCopyIcon,
  EmptyFilter,
} from './JsonTreeView.css';

const badge = (tone: typeof color.Warning | typeof color.Primary) =>
  style({
    ...INLINE_FLEX,
    paddingBlock: toRem(2),
    paddingInline: config.space.S200,
    borderRadius: config.radii.R300,
    fontSize: toRem(11),
    fontWeight: config.fontWeight.W600,
    lineHeight: 1.4,
    whiteSpace: 'nowrap',
    border: `${config.borderWidth.B300} solid ${tone.ContainerLine}`,
    backgroundColor: tone.Container,
    color: tone.OnContainer,
  });
export const EventSourceViewer = style([
  DefaultReset,
  { display: 'flex', flexDirection: 'column', blockSize: '100%' },
]);
export const ViewerHeader = style({
  paddingInline: config.space.S200,
  paddingInlineStart: config.space.S400,
  gap: config.space.S200,
  flexShrink: 0,
  '@media': {
    // Keep Copy All clear of DialogCloseButton's 15px coarse-pointer reach at reduced root font sizes.
    '(pointer: coarse)': { gap: 'max(16px, 0.5rem)' },
  },
});
export const StripBar = style({
  display: 'flex',
  flexWrap: 'wrap',
  alignItems: 'center',
  gap: config.space.S100,
  paddingBlock: config.space.S200,
  paddingInline: config.space.S300,
  borderBlockEnd: `${config.borderWidth.B300} solid ${color.Surface.ContainerLine}`,
  backgroundColor: color.Surface.Container,
  flexShrink: 0,
});

export const MetaChip = style({
  ...INTERACTIVE_CHIP,
  maxInlineSize: '100%',
  paddingBlock: toRem(2),
  lineHeight: 1.4,
  selectors: {
    '&:hover': {
      borderColor: color.Primary.ContainerLine,
      backgroundColor: color.SurfaceVariant.ContainerHover,
    },
    '&:focus-visible': { ...FOCUS_RING, outlineOffset: toRem(1) },
  },
});
// Declared after MetaChip so copied colors win specificity.
export const MetaChipCopied = copiedStyle();
export const MetaChipLabel = style({
  fontSize: toRem(10),
  fontWeight: config.fontWeight.W600,
  textTransform: 'uppercase',
  letterSpacing: '0.03em',
  flexShrink: 0,
});
export const MetaChipValue = style({
  fontFamily: MONO_FONT,
  fontSize: toRem(11.5),
  whiteSpace: 'nowrap',
  overflow: 'hidden',
  textOverflow: 'ellipsis',
  maxInlineSize: '12rem',
  '@media': { [SMALL_SCREEN]: { maxInlineSize: '7.5rem' } },
});
export const MetaChipValueTechnical = style({ direction: 'ltr', unicodeBidi: 'isolate' });
export const MetaBadgeEdited = badge(color.Warning);
export const MetaBadgeEncrypted = badge(color.Primary);

export const DocTabs = style({
  ...SURFACE_VARIANT_BOX,
  ...INLINE_FLEX,
  flexWrap: 'wrap',
  maxInlineSize: '100%',
  padding: toRem(2),
  gap: toRem(2),
});
export const DocTab = style({
  ...INTERACTIVE_CHIP,
  border: TRANSPARENT_BORDER,
  backgroundColor: 'transparent',
  fontWeight: config.fontWeight.W500,
  paddingBlock: toRem(2),
  whiteSpace: 'nowrap',
  selectors: {
    '&:hover': { backgroundColor: color.SurfaceVariant.ContainerHover },
    '&:focus-visible': FOCUS_RING,
  },
});
// Declared after DocTab so selected styling wins specificity.
export const DocTabActive = style({
  ...PRIMARY_ACTIVE,
  selectors: { '&:hover': { backgroundColor: color.Primary.ContainerHover } },
});
export const ViewerContent = style({
  flexGrow: 1,
  minBlockSize: 0,
  backgroundColor: color.SurfaceVariant.Container,
  color: color.SurfaceVariant.OnContainer,
});
export const RawPre = style({
  ...CODE_CANVAS,
  margin: 0,
  padding: config.space.S300,
  whiteSpace: 'pre-wrap',
  overflowWrap: 'anywhere',
  tabSize: 4,
  background: 'transparent',
});
