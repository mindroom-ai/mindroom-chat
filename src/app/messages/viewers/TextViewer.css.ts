import { style } from '@vanilla-extract/css';
import { DefaultReset, color, config } from 'folds';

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
    // Keep Copy All clear of DialogCloseButton's 15px coarse-pointer reach at reduced root font sizes.
    '(pointer: coarse)': { gap: 'max(16px, 0.5rem)' },
  },
});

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
