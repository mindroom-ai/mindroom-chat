import { style } from '@vanilla-extract/css';
import { color, config, toRem } from 'folds';

// One key cap in the help dialog: a rounded square, wider for words such as Ctrl.
export const KeyCap = style({
  direction: 'ltr',
  unicodeBidi: 'isolate',
  display: 'inline-grid',
  placeItems: 'center',
  minInlineSize: toRem(24),
  blockSize: toRem(24),
  paddingInline: toRem(6),
  borderRadius: config.radii.R300,
  boxShadow: `inset 0 0 0 1px ${color.Surface.ContainerLine}`,
  backgroundColor: color.Surface.Container,
  font: 'inherit',
  color: color.Surface.OnContainer,
  fontSize: toRem(12),
  lineHeight: 1,
});

// The caps of one shortcut, read in key order also in right-to-left languages.
export const KeyCaps = style({
  unicodeBidi: 'isolate',
  display: 'inline-flex',
  flexWrap: 'wrap',
  gap: config.space.S100,
});

export const HelpTitle = style({ flexGrow: 1, minInlineSize: 0, overflowWrap: 'anywhere' });

export const HelpSearch = style({
  flexShrink: 0,
  paddingInline: config.space.S400,
  paddingBlockEnd: config.space.S300,
});

// If the keyboard crowds the results, the outer dialog scrolls rather than collapsing this list.
export const HelpResults = style({ selectors: { '&&': { minBlockSize: toRem(96) } } });

export const HelpBody = style({
  paddingInline: config.space.S400,
  paddingBlockEnd: config.space.S400,
  overflowWrap: 'anywhere',
});

export const HelpHeading = style({
  color: color.Primary.OnContainer,
  borderBlockEnd: `1px solid ${color.Surface.ContainerLine}`,
  paddingBlockEnd: config.space.S100,
  marginBlockEnd: config.space.S100,
});

export const HelpIcon = style({ color: color.SurfaceVariant.OnContainer, flexShrink: 0 });
export const HelpRowIcon = style([HelpIcon, { marginBlockStart: toRem(4) }]);

export const HelpRow = style({
  display: 'grid',
  gridTemplateColumns: 'auto minmax(0, 1fr)',
  columnGap: config.space.S200,
  paddingBlock: toRem(3),
});

export const HelpBinding = style({
  display: 'flex',
  alignItems: 'center',
  flexWrap: 'wrap',
  rowGap: config.space.S100,
  columnGap: config.space.S200,
  minBlockSize: toRem(24),
});

export const HelpLabel = style({ flex: `1 1 ${toRem(128)}`, minInlineSize: 0 });
export const HelpKeys = style({ marginInlineStart: 'auto', maxInlineSize: '100%' });

// The hints sit over the whole window and never take the pointer.
export const HintLayer = style({
  position: 'fixed',
  inset: 0,
  zIndex: 10000,
  pointerEvents: 'none',
});

export const HintBadge = style({
  position: 'absolute',
  direction: 'ltr',
  unicodeBidi: 'isolate',
  transform: 'translate(-50%, -50%)',
  paddingInline: 6,
  paddingBlock: 2,
  borderRadius: config.radii.R300,
  border: `1px solid ${color.Primary.ContainerLine}`,
  background: color.Primary.Container,
  color: color.Primary.OnContainer,
  boxShadow: `0 1px 4px color-mix(in srgb, ${color.Other.Shadow} 40%, transparent)`,
  fontSize: 11,
  fontWeight: 600,
  lineHeight: 1.3,
  whiteSpace: 'nowrap',
});

export const HintChip = style({
  position: 'absolute',
  // At the top: the composer card fills the bottom of the window.
  insetBlockStart: config.space.S200,
  insetInline: 0,
  marginInline: 'auto',
  width: 'fit-content',
  paddingInline: config.space.S300,
  paddingBlock: config.space.S100,
  borderRadius: config.radii.Pill,
  boxShadow: `inset 0 0 0 1px ${color.Surface.ContainerLine}`,
  backgroundColor: color.Surface.Container,
  opacity: 0.92,
  color: color.Surface.OnContainer,
  fontSize: toRem(12),
  whiteSpace: 'nowrap',
});
