import { createVar, fallbackVar, globalStyle, keyframes, style } from '@vanilla-extract/css';
import { config, toRem } from 'folds';
import { compactControlGap, compactControlWidth } from '../editor/Editor.css';

export const Slot = style({ flex: 1, minWidth: 0 });
const revealFrom = createVar();
const reveal = keyframes({
  from: { opacity: 0.55, clipPath: revealFrom },
  to: { opacity: 1, clipPath: 'inset(-4px)' },
});

export const Toolbar = style({
  display: 'flex',
  alignItems: 'center',
  gap: fallbackVar(compactControlGap, config.space.S100),
  '@media': {
    '(prefers-reduced-motion: no-preference)': { animation: `${reveal} 150ms ease-out` },
  },
  vars: { [revealFrom]: 'inset(-4px 55% -4px -4px)' },
  selectors: { 'html[dir="rtl"] &': { vars: { [revealFrom]: 'inset(-4px -4px -4px 55%)' } } },
});

// These buttons and More formatting share width; only the collapse button needs measuring.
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
  width: toRem(10),
  opacity: 0,
  pointerEvents: 'none',
  '@media': { '(prefers-reduced-motion: no-preference)': { transition: 'opacity 120ms' } },
});

globalStyle(`${Button}:is(:hover, :focus-visible) ${RevealChevron}`, { opacity: 1 });

export const RevealIcon = style({
  selectors: {
    [`${Button}:is(:hover, :focus-visible) &`]: { translate: '-3px' },
    [`html[dir="rtl"] ${Button}:is(:hover, :focus-visible) &`]: { translate: '3px' },
  },
  '@media': { '(prefers-reduced-motion: no-preference)': { transition: 'translate 120ms' } },
});
