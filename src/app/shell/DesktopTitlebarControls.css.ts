import { style } from '@vanilla-extract/css';
import { color } from 'folds';

export const Controls = style({
  position: 'fixed',
  top: 0,
  // eslint-disable-next-line no-restricted-syntax -- native traffic lights are always at the physical left
  left: 78,
  height: 'var(--app-inset-top, 36px)',
  display: 'flex',
  alignItems: 'center',
  gap: 4,
  direction: 'ltr',
  zIndex: 1,
  selectors: {
    'html[data-fullscreen] &': {
      // eslint-disable-next-line no-restricted-syntax -- keep the macOS toolbar at the physical left
      left: 12,
    },
  },
});

export const Button = style({
  display: 'grid',
  placeItems: 'center',
  width: 26,
  height: 26,
  padding: 0,
  border: 0,
  borderRadius: 7,
  color: color.Background.OnContainer,
  cursor: 'pointer',
  selectors: {
    '&:enabled:hover': { backgroundColor: color.Background.ContainerHover },
    '&:enabled:active': { backgroundColor: color.Background.ContainerActive },
    '&:focus-visible': { outline: `2px solid ${color.Primary.Main}`, outlineOffset: -2 },
    '&:disabled': { opacity: 0.32, cursor: 'default' },
  },
});
