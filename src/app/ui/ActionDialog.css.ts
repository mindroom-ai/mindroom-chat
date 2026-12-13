import { globalStyle, style } from '@vanilla-extract/css';
import { toRem } from 'folds';

export const DialogShell = style({
  display: 'flex',
  flexDirection: 'column',
  selectors: {
    '&&': {
      inlineSize: 'min(26rem, calc(100vi - 2rem))',
      maxInlineSize: 'none',
      maxBlockSize: 'calc(100dvb - 2rem)',
      padding: toRem(18),
      borderRadius: toRem(16),
    },
  },
  '@media': { '(prefers-reduced-motion: reduce)': { animation: 'none' } },
});

/** The dialog's content: it scrolls when the window is too low for it. */
export const Body = style({
  minBlockSize: 0,
  overflowY: 'auto',
  // Give focus rings room inside the scroll area without changing the content inset.
  padding: toRem(4),
  margin: toRem(-4),
});

// A part of the content keeps its height rather than being squeezed; one that scrolls on its own
// asks to shrink (`flexShrink: 1`), and then gives way before the whole content scrolls.
globalStyle(`${Body} > *`, { flexShrink: 0 });
