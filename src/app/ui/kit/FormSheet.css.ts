import { style } from '@vanilla-extract/css';
import { color, config, toRem } from 'folds';
import { corner } from '../styles/corners';

// Keep docking on the wrapper, since the glass surface may need its own relative positioning.
export const Side = style({
  position: 'fixed',
  insetInlineEnd: config.space.S300,
  insetBlockStart:
    'calc(var(--app-viewport-offset-top, 0px) + max(0.75rem, var(--app-inset-top, 0px)))',
  insetBlockEnd: `calc(max(0px, 100% - var(--app-height, 100%) - var(--app-viewport-offset-top, 0px)) + ${config.space.S300})`,
  // Above room overlays (including the filter dropdown at 200), below folds overlays and popouts.
  zIndex: 201,
});
export const Sheet = style({
  display: 'flex',
  flexDirection: 'column',
  maxBlockSize: 'max(0px, calc(var(--app-height, 100dvb) - var(--app-inset-top, 0px) - 2rem))',
  overflow: 'hidden',
  selectors: {
    '&&': {
      // Override the Folds Dialog's width and 23.75rem max-width in either stylesheet order.
      inlineSize: 'min(30rem, calc(100vi - 2rem))',
      maxInlineSize: 'none',
    },
    '&&&': { borderRadius: corner.panel },
    [`${Side} > &`]: { blockSize: '100%', maxBlockSize: '100%' },
  },
});
export const Header = style({
  display: 'flex',
  justifyContent: 'space-between',
  alignItems: 'center',
  selectors: {
    '&&': {
      blockSize: 'auto',
      minBlockSize: toRem(52),
      paddingBlock: toRem(10),
      paddingInline: toRem(18),
      borderBlockEnd: `1px solid color-mix(in srgb, ${color.Surface.ContainerLine} 48%, transparent)`,
    },
  },
});
export const Content = style({ paddingBlock: toRem(16), paddingInline: toRem(18) });
export const Footer = style({
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'flex-end',
  gap: toRem(8),
  flexShrink: 0,
  backgroundColor: 'transparent',
  paddingInline: toRem(18),
  paddingBlockStart: toRem(8),
  paddingBlockEnd: toRem(16),
});
