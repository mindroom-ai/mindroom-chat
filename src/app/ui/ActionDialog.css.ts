import { globalStyle, style } from '@vanilla-extract/css';
import { toRem } from 'folds';
import { corner } from './styles/corners';

export const DialogShell = style({
  display: 'flex',
  flexDirection: 'column',
  selectors: {
    '&&': {
      inlineSize: 'min(26rem, calc(100vi - 2rem))',
      maxInlineSize: 'none',
      maxBlockSize: 'calc(100dvb - 2rem)',
      padding: toRem(18),
    },
    '&&&': { borderRadius: corner.panel },
  },
  '@media': { '(prefers-reduced-motion: reduce)': { animation: 'none' } },
});

const touchEndInset = `max(4px, ${toRem(6)})`;

/** The dialog's content: it scrolls when the window is too low for it. */
export const Body = style({
  minBlockSize: 0,
  overflowY: 'auto',
  // Reserve 4 CSS pixels for the focus ring at any Page Zoom without changing the content inset.
  padding: '4px',
  margin: '-4px',
  // Keep the last small action's hit layer inside the scrollport without moving the action.
  '@media': {
    '(pointer: coarse)': {
      paddingBlockEnd: touchEndInset,
      marginBlockEnd: `calc(-1 * ${touchEndInset})`,
    },
  },
});

// A part of the content keeps its height rather than being squeezed; one that scrolls on its own
// asks to shrink (`flexShrink: 1`), and then gives way before the whole content scrolls.
globalStyle(`${Body} > *`, { flexShrink: 0 });
