import { createVar, fallbackVar, globalStyle, keyframes, style } from '@vanilla-extract/css';
import { config, toRem } from 'folds';
import {
  compactControlGap,
  compactControlWidth,
  separateFormattingRow,
  touchRowClearance,
  wrappingFormattingFrame,
} from '../editor/Editor.css';

export const Slot = style({
  flex: 1,
  minWidth: 0,
  display: 'flex',
  alignItems: 'center',
  gap: fallbackVar(compactControlGap, config.space.S100),
  '@container': {
    [separateFormattingRow]: {
      '@media': {
        '(pointer: coarse)': { paddingBlock: `max(2px, calc(${touchRowClearance} / 2))` },
      },
    },
  },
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
  '@container': {
    [wrappingFormattingFrame]: {
      flexWrap: 'wrap',
      // Keep the main controls in reach if the pane is also short (e.g. above a keyboard).
      maxBlockSize: 'max(54px, 38cqh)',
      overflowY: 'auto',
      alignContent: 'start',
      padding: '2px',
      '@media': {
        '(pointer: coarse)': {
          paddingBlock: `max(2px, calc(${touchRowClearance} / 2))`,
          rowGap: `max(${config.space.S300}, ${touchRowClearance})`,
        },
      },
    },
  },
});

export const Button = style({
  flexShrink: 0,
  width: fallbackVar(compactControlWidth, toRem(32)),
  height: toRem(32),
  position: 'relative',
});

export const Divider = style({
  height: toRem(20),
  flexShrink: 0,
  '@container': { [wrappingFormattingFrame]: { display: 'none' } },
});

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
    [`${Button}:is(:hover, :focus-visible) &`]: { translate: '-4px' },
    [`html[dir="rtl"] ${Button}:is(:hover, :focus-visible) &`]: {
      translate: '4px',
    },
  },
  '@media': { '(prefers-reduced-motion: no-preference)': { transition: 'translate 120ms' } },
});
