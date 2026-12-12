import { style } from '@vanilla-extract/css';

export const Content = style({
  display: 'grid',
  gap: 8,
  minInlineSize: 0,
});

export const Gallery = style({
  display: 'grid',
  gap: 6,
  gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 9rem), 1fr))',
  inlineSize: 'min(100%, 28rem)',
  alignItems: 'start',
});

export const File = style({ minInlineSize: 0 });
export const FileControls = style({
  display: 'flex',
  alignItems: 'center',
  gap: 4,
  minInlineSize: 0,
  maxInlineSize: 'min(100%, 24rem)',
});

export const Filename = style({ flexShrink: 1, minInlineSize: 0 });
