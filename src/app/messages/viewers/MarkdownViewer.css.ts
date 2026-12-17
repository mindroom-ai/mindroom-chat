import { style } from '@vanilla-extract/css';
import { color, config } from 'folds';

const surfaceOf = (tone: typeof color.Surface) => ({
  backgroundColor: tone.Container,
  color: tone.OnContainer,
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

export const CompactMarkdownPage = style({
  paddingInline: config.space.S300,
  paddingBlock: config.space.S200,
  overflowWrap: 'anywhere',
  display: 'flow-root',
});
