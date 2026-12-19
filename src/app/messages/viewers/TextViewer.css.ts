import { globalStyle, style } from '@vanilla-extract/css';
import { DefaultReset, color, config, toRem } from 'folds';
import { corner } from '../../ui/styles/corners';

// Header on top, the scrolling text below it taking the rest of the dialog.
export const TextViewer = style([
  DefaultReset,
  {
    display: 'flex',
    flexDirection: 'column',
    blockSize: '100%',
  },
]);

export const TextViewerHeader = style({
  paddingInline: config.space.S200,
  paddingInlineStart: config.space.S400,
  gap: config.space.S200,
  flexShrink: 0,
  '@media': {
    // Keep adjacent controls clear of DialogCloseButton's 15px coarse-pointer reach.
    '(pointer: coarse)': { gap: 'max(16px, 0.5rem)' },
  },
});

export const TextHeader = style({
  paddingInline: `${config.space.S400} ${config.space.S200}`,
  gap: config.space.S200,
  flexShrink: 0,
  '@media': {
    '(pointer: coarse)': { minBlockSize: '48px', paddingInlineEnd: toRem(2), gap: toRem(4) },
  },
});

export const EmbeddedControlsHeader = style({
  blockSize: 'auto',
  minBlockSize: toRem(40),
  flexWrap: 'wrap',
  paddingBlock: toRem(2),
  paddingInlineStart: config.space.S200,
});

export const Title = style({ flex: '1 1 0', minInlineSize: 0 });

export const HeaderActions = style({
  display: 'flex',
  alignItems: 'center',
  gap: toRem(2),
  flexShrink: 0,
  marginInlineStart: 'auto',
  selectors: { [`${EmbeddedControlsHeader} &`]: { marginInlineStart: 0 } },
  '@media': { '(pointer: coarse)': { gap: 0 } },
});

// Override even the opaque glass variant, while leaving focus and disabled styles intact.
const action = `${HeaderActions}${HeaderActions}${HeaderActions} > button`;
globalStyle(action, {
  inlineSize: toRem(32),
  blockSize: toRem(32),
  border: 0,
  borderRadius: corner.control,
  background: 'transparent',
  boxShadow: 'none',
  backdropFilter: 'none',
  WebkitBackdropFilter: 'none',
  '@media': {
    // Full-size hit areas also keep DialogCloseButton's extra reach out of its neighbours.
    '(pointer: coarse)': { inlineSize: 'max(44px, 2rem)', blockSize: 'max(44px, 2rem)' },
  },
});
globalStyle(`${action}::before`, { display: 'none' });
globalStyle(`${action}:hover:not(:disabled)`, {
  '@media': { '(hover: hover)': { backgroundColor: color.SurfaceVariant.ContainerHover } },
});
globalStyle(`${action}:active:not(:disabled)`, {
  backgroundColor: color.SurfaceVariant.ContainerActive,
});

export const CloseButton = style({});
globalStyle(`${CloseButton} > svg`, { inlineSize: toRem(26), blockSize: toRem(26) });

// Keep the labelled Dock chip in load statuses, but show only its icon in a text header.
const compactDock = '[data-compact-dock]';
globalStyle(`button${compactDock} > svg`, { display: 'none' });
globalStyle(`${action}${compactDock}`, {
  justifyContent: 'center',
  paddingInline: 0,
  color: color.SurfaceVariant.OnContainer,
});
globalStyle(`${HeaderActions} > button${compactDock} > svg`, { display: 'block' });
globalStyle(`${HeaderActions} > button${compactDock} > span`, { display: 'none' });

// The code canvas fills the scroll area, gutter and empty space below short text included.
export const TextViewerContent = style({
  flexGrow: 1,
  minHeight: 0,
  backgroundColor: color.SurfaceVariant.Container,
  color: color.SurfaceVariant.OnContainer,
});

export const TextViewerFixedContent = style([
  TextViewerContent,
  { flex: '1 1 0', overflow: 'hidden' },
]);

export const TextViewerPre = style({
  margin: 0,
  padding: config.space.S400,
  fontFamily: 'var(--font-mono, ui-monospace, SFMono-Regular, Menlo, Consolas, monospace)',
  fontSize: '0.875rem',
  lineHeight: 1.5,
  whiteSpace: 'pre-wrap',
  overflowWrap: 'anywhere',
  tabSize: 4,
  background: 'transparent',
});
