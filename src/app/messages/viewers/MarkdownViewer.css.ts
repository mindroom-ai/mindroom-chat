import { globalStyle, style } from '@vanilla-extract/css';
import { color, config, toRem } from 'folds';
import { Segment, Segments } from '../../ui/styles/Segmented.css';

const surfaceOf = (tone: typeof color.Surface) => ({
  backgroundColor: tone.Container,
  color: tone.OnContainer,
});

export const Toolbar = style({ flexShrink: 0 });

export const StripBar = style({
  ...surfaceOf(color.SurfaceVariant),
  display: 'flex',
  flexWrap: 'wrap',
  alignItems: 'center',
  gap: config.space.S200,
  paddingBlock: config.space.S200,
  paddingInline: config.space.S300,
  borderBlockEnd: `${config.borderWidth.B300} solid ${color.SurfaceVariant.ContainerLine}`,
});

export const Tabs = style([
  Segments,
  {
    flexWrap: 'wrap',
    maxInlineSize: '100%',
    border: `${config.borderWidth.B300} solid ${color.SurfaceVariant.ContainerLine}`,
  },
]);

export const Tab = style([
  Segment,
  {
    minBlockSize: toRem(28),
    selectors: {
      '&[aria-selected="true"]': {
        ...surfaceOf(color.Primary),
        fontWeight: config.fontWeight.W600,
      },
      '&:hover:not(:disabled):not([aria-selected="true"])': {
        backgroundColor: color.SurfaceVariant.ContainerHover,
      },
      '&:disabled': { opacity: 0.55, cursor: 'default' },
    },
  },
]);

export const LargeFileBanner = style({
  ...surfaceOf(color.Warning),
  paddingBlock: config.space.S200,
  paddingInline: config.space.S300,
  borderBlockEnd: `${config.borderWidth.B300} solid ${color.Warning.ContainerLine}`,
});

export const Panel = style({
  selectors: {
    '&:focus-visible': {
      outline: `${config.borderWidth.B600} solid ${color.Primary.Main}`,
      outlineOffset: `calc(-1 * ${config.borderWidth.B600})`,
    },
  },
});

export const RenderedCanvas = style({
  // Override the shared source canvas regardless of stylesheet order.
  selectors: { '&&': surfaceOf(color.Surface) },
});

export const MarkdownPage = style({
  ...surfaceOf(color.Surface),
  boxSizing: 'border-box',
  inlineSize: '100%',
  maxInlineSize: '48rem',
  marginInline: 'auto',
  paddingInline: 'clamp(0.75rem, 4vw, 2rem)',
  paddingBlock: config.space.S400,
  lineHeight: 1.6,
  overflowWrap: 'anywhere',
});

// Keep ScrollableTable hints and phone row labels at full contrast across all 23 themes
// without importing ScrollableTable.css at module load.
globalStyle(`${MarkdownPage} :is([role="region"][aria-describedby] + div, dl dt)`, {
  opacity: 1,
});
