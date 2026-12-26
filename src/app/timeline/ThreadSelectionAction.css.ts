import { style } from '@vanilla-extract/css';
import { config } from 'folds';

export const Anchor = style({
  position: 'absolute',
  zIndex: 6,
  pointerEvents: 'none',
  display: 'flex',
  justifyContent: 'center',
  maxInlineSize: '100%',
});

export const Docked = style({
  insetInline: 0,
  insetBlockEnd: `calc(var(--room-footer-height, 0px) + ${config.space.S200})`,
});

export const Action = style({ pointerEvents: 'auto' });
