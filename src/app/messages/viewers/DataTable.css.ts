import { style } from '@vanilla-extract/css';
import { color, config, toRem } from 'folds';
import { LargeFileBanner } from './TextAttachmentViewer.css';

const line = `${config.borderWidth.B300} solid ${color.SurfaceVariant.ContainerLine}`;
const focus = `${config.borderWidth.B400} solid ${color.Primary.Main}`;
const rowBlockSize = '2rem';

export const DataTable = style({
  flex: '1 1 0',
  display: 'flex',
  flexDirection: 'column',
  blockSize: '100%',
  minBlockSize: 0,
  minInlineSize: 0,
});
export const Toolbar = style({
  display: 'flex',
  flexWrap: 'wrap',
  alignItems: 'center',
  gap: config.space.S200,
  paddingBlock: config.space.S200,
  paddingInline: config.space.S300,
  borderBlockEnd: line,
});
export const Search = style({ flex: '1 1 10rem', minInlineSize: 0, maxInlineSize: '22rem' });
export const FilterField = style({
  '@media': { '(pointer: fine)': { selectors: { '&&': { minBlockSize: toRem(28) } } } },
});
export const Count = style({ fontSize: toRem(12), overflowWrap: 'anywhere' });
export const Banner = style([LargeFileBanner, { flexShrink: 0, fontSize: toRem(13) }]);

// Native scrollbars are intentionally kept here: both axes share one scrolling element.
export const Viewport = style({
  flex: '1 1 0',
  minBlockSize: 0,
  minInlineSize: 0,
  overflow: 'auto',
  overscrollBehavior: 'contain',
  scrollPaddingBlockStart: rowBlockSize,
  backgroundColor: color.SurfaceVariant.Container,
  color: color.SurfaceVariant.OnContainer,
});
export const Table = style({
  // Size to the track minimums when overflowing; max-content also grows fr tracks.
  inlineSize: 'min-content',
  minInlineSize: '100%',
  fontFamily: 'var(--font-mono, ui-monospace, SFMono-Regular, Menlo, Consolas, monospace)',
  fontSize: toRem(13),
});
export const Row = style({
  display: 'grid',
  blockSize: rowBlockSize,
});
export const StickyHeader = style([
  Row,
  {
    position: 'sticky',
    insetBlockStart: 0,
    zIndex: 1,
    color: color.Surface.OnContainer,
    backgroundColor: color.Surface.Container,
    '@media': {
      '(forced-colors: active)': {
        forcedColorAdjust: 'none',
        backgroundColor: 'Canvas',
        color: 'CanvasText',
      },
    },
  },
]);
export const Rows = style({ position: 'relative' });
export const VirtualRow = style([
  Row,
  {
    position: 'absolute',
    insetBlockStart: 0,
    insetInline: 0,
    selectors: { '&:hover': { backgroundColor: color.SurfaceVariant.ContainerHover } },
  },
]);
export const Cell = style({
  position: 'relative',
  display: 'flex',
  alignItems: 'center',
  minInlineSize: 0,
  overflow: 'hidden',
  paddingInline: config.space.S200,
  borderBlockEnd: line,
  borderInlineEnd: line,
  selectors: {
    '&:focus-visible': { outline: focus, outlineOffset: `calc(-1 * ${config.borderWidth.B400})` },
  },
});
export const CellText = style({
  overflow: 'hidden',
  textOverflow: 'ellipsis',
  whiteSpace: 'pre',
  textAlign: 'start',
  userSelect: 'text',
});
export const SortButton = style({
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'space-between',
  gap: config.space.S100,
  padding: 0,
  border: 0,
  background: 'transparent',
  color: 'inherit',
  font: 'inherit',
  fontWeight: 600,
  inlineSize: '100%',
  blockSize: '100%',
  cursor: 'pointer',
  selectors: {
    '&:focus-visible': { outline: focus, outlineOffset: `calc(-1 * ${config.borderWidth.B400})` },
  },
});
export const Copy = style({
  position: 'absolute',
  insetInlineEnd: config.space.S100,
  insetBlockStart: '50%',
  transform: 'translateY(-50%)',
});
