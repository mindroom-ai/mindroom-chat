import { createVar, fallbackVar, globalStyle, keyframes, style } from '@vanilla-extract/css';
import { config, toRem } from 'folds';
import { compactControlGap, compactControlWidth } from '../editor/Editor.css';

export const Slot = style({
  flex: 1,
  minWidth: 0,
  display: 'flex',
  alignItems: 'center',
  gap: fallbackVar(compactControlGap, config.space.S100),
});
const revealFrom = createVar();
const reveal = keyframes({
  from: { opacity: 0.55, clipPath: revealFrom },
  to: { opacity: 1, clipPath: 'inset(-4px)' },
});

export const Toolbar = style({
  '@media': {
    '(prefers-reduced-motion: no-preference)': { animation: `${reveal} 150ms ease-out` },
  },
  vars: { [revealFrom]: 'inset(-4px 55% -4px -4px)' },
  selectors: { 'html[dir="rtl"] &': { vars: { [revealFrom]: 'inset(-4px -4px -4px 55%)' } } },
});

// The buttons share a width, so any trigger measures all of them.
export const Button = style({
  flexShrink: 0,
  width: fallbackVar(compactControlWidth, toRem(32)),
  height: toRem(32),
  position: 'relative',
});

export const Divider = style({ height: toRem(20), flexShrink: 0 });

export const RevealChevron = style({
  position: 'absolute',
  insetInlineEnd: 0,
  width: '8px',
  opacity: 0,
  pointerEvents: 'none',
  '@media': { '(prefers-reduced-motion: no-preference)': { transition: 'opacity 120ms' } },
});

globalStyle(`${Button}:is(:hover, :focus-visible) ${RevealChevron}`, { opacity: 1 });

// Aa and the chevron fit side by side inside the 24 px button, independent of Page Zoom.
export const RevealGlyph = style({
  inlineSize: '16px',
  flexShrink: 0,
  font: '600 12px / 1 system-ui, sans-serif',
  textAlign: 'center',
  selectors: {
    [`${Button}:not([aria-haspopup]):is(:hover, :focus-visible) &`]: { translate: '-4px' },
    [`html[dir="rtl"] ${Button}:not([aria-haspopup]):is(:hover, :focus-visible) &`]: {
      translate: '4px',
    },
  },
  '@media': { '(prefers-reduced-motion: no-preference)': { transition: 'translate 120ms' } },
});
