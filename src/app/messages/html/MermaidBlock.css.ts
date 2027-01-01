import { globalStyle, style } from '@vanilla-extract/css';
import * as disclosure from '../../ui/styles/MessageDisclosure.css';

// Styles for rendered Mermaid diagrams inside CodeBlock frames.
// Uses logical CSS properties only so layout mirrors cleanly in RTL locales.

export const MermaidViewport = style({
  display: 'flex',
  justifyContent: 'center',
  alignItems: 'center',
  minBlockSize: '4rem',
  paddingBlock: '0.75rem',
  paddingInline: '0.75rem',
  overflow: 'auto',
  overscrollBehaviorInline: 'contain',
});

export const MermaidButton = style({
  display: 'flex',
  justifyContent: 'center',
  inlineSize: '100%',
  padding: 0,
  border: 0,
  background: 'transparent',
  color: 'inherit',
  font: 'inherit',
  cursor: 'zoom-in',
  selectors: { '&:focus-visible': { outline: '2px solid currentColor', outlineOffset: 2 } },
});

export const MermaidSvg = style({
  display: 'flex',
  justifyContent: 'center',
  inlineSize: '100%',
});

globalStyle(`${MermaidSvg} svg`, {
  display: 'block',
  maxInlineSize: '100%',
  blockSize: 'auto',
  marginInline: 'auto',
});

export const MermaidToggle = style({
  display: 'inline-flex',
  alignItems: 'center',
  gap: '0.25rem',
  paddingInline: '0.5rem',
  fontFamily: 'inherit',
  fontSize: '0.75rem',
  fontWeight: 500,
  lineHeight: 1.2,
  whiteSpace: 'nowrap',
});

export const MermaidStatus = style({
  display: 'inline-flex',
  alignItems: 'center',
  paddingInline: '0.375rem',
  fontSize: '0.75rem',
  lineHeight: 1.2,
  opacity: 0.65,
  whiteSpace: 'nowrap',
});

export const FailedHeader = style({
  position: 'relative',
  display: 'flex',
  alignItems: 'center',
  flexWrap: 'wrap',
  minInlineSize: 0,
});

export const FailedToggle = style([
  disclosure.Header,
  {
    // The shared header normally takes the whole row; leave room for its sibling action.
    flex: '1 1 10rem',
    minInlineSize: 0,
    overflowWrap: 'anywhere',
    '@media': { '(pointer: coarse)': { minBlockSize: 44 } },
  },
]);

export const FailedLabel = style({ flex: 1 });

export const FailedBody = style([disclosure.Body, { fontSize: '0.75rem' }]);

export const ParserDetail = style({ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' });
