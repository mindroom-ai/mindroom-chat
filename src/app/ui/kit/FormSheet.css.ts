import { style } from '@vanilla-extract/css';
import { config } from 'folds';

export const Sheet = style({
  display: 'flex',
  flexDirection: 'column',
  inlineSize: 'min(30rem, calc(100vi - 2rem))',
  maxBlockSize: 'calc(100dvb - 2rem)',
  overflow: 'hidden',
  borderRadius: config.radii.R400,
});
export const Side = style({
  position: 'fixed',
  insetInlineEnd: config.space.S300,
  insetBlockStart: 'max(0.75rem, var(--app-inset-top, 0px))',
  insetBlockEnd: config.space.S300,
});
export const Header = style({
  display: 'flex',
  justifyContent: 'space-between',
  alignItems: 'center',
});
export const Content = style({ padding: config.space.S400 });
