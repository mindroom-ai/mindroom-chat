import { globalStyle, keyframes, style } from '@vanilla-extract/css';
import { color, config } from 'folds';
import { motion } from '../../ui/styles/Motion.css';
import { ColumnExtent } from './CompactThreadColumns.css';
import * as cardCss from './CompactRoomView.css';

const { AlertCard, Card, CardAction, CardMotion, CardShell, TimeText, TitleText } = cardCss;
const fold = keyframes({
  from: { clipPath: 'inset(0)' },
  '92%': { clipPath: 'inset(49% 0)', opacity: 1 },
  to: { clipPath: 'inset(50% 0)', opacity: 0 },
});
const wash = keyframes({ from: { backgroundColor: color.SurfaceVariant.Container } });
const draw = keyframes({ from: { clipPath: 'inset(0 100% 0 0)' }, to: { clipPath: 'inset(0)' } });
const gleam = keyframes({
  from: { opacity: 0, scale: '0.98 1' },
  '30%': { opacity: 0.8 },
  to: { opacity: 0, scale: '0.7 1' },
});

const FOLD_START_MS = 456;
const FOLD_DURATION_MS = 254;
export const LEAVE_DELAY_MS = FOLD_START_MS + FOLD_DURATION_MS;
const CHECK_SIZE = 18;
export const ENTERING = 'data-resolve-return-entering';
export const SOURCE = 'data-resolve-return-source';
globalStyle(`[${SOURCE}] [data-compact-card-resolved-badge]`, { display: 'none' });
export const CHECK_CENTER = '--resolve-return-check-center';
export const CHECK_GUTTER = '--resolve-return-check-gutter';
export const CHECK_GUTTER_PX = CHECK_SIZE + 10;
export const Departure = style({
  zIndex: 2,
  overflow: 'hidden',
  overflowAnchor: 'none',
  selectors: {
    '&[data-resolve-return-playing]::after': {
      content: "''",
      position: 'absolute',
      insetInline: '2%',
      insetBlockStart: '50%',
      blockSize: 2,
      borderRadius: 2,
      background: color.Success.ContainerLine,
      boxShadow: `0 0 8px ${color.Success.Main}`,
      opacity: 0,
      animation: `${gleam} 150ms ${motion.easing.Decelerate} 640ms`,
    },
  },
});
// Faded rows and columns stay keyboard-focusable, but no descendant can intercept a press.
globalStyle(`[${ENTERING}], [${ENTERING}] *`, { pointerEvents: 'none !important' as 'none' });
const departureHost = `:has(> ${Departure})`;
// Hit the moving card, not the stationary shell anchoring its destination.
globalStyle(`${departureHost} .${CardShell}`, { pointerEvents: 'none' });
globalStyle(`${departureHost} .${CardShell} > .${CardMotion}`, { pointerEvents: 'auto' });
// The virtualizer still supplies the content height. Let short columns paint up to their
// viewport edge during the hold, where a live neighbor can still occupy its old slot.
globalStyle(`${departureHost} .${ColumnExtent}`, { minBlockSize: '100%' });

// The same mint surface and check are fully visible for the static hold.
globalStyle(`${Departure}::after, ${Departure} *, ${Departure} *::before, ${Departure} *::after`, {
  '@media': {
    '(prefers-reduced-motion: reduce)': {
      animation: 'none !important',
      transitionProperty: 'none !important',
    },
  },
});
const playing = `${Departure}[data-resolve-return-playing]`;
globalStyle(`${playing} > *`, {
  animation: `${fold} ${FOLD_DURATION_MS}ms ${motion.easing.Standard} ${FOLD_START_MS}ms forwards`,
});
const surface = `${playing} .${Card}`;
globalStyle(surface, {
  // A clipped copy reserves a gutter even when its check shifts onto the title or metadata.
  paddingInlineEnd: `var(${CHECK_GUTTER}, ${config.space.S300})`,
  backgroundColor: `color-mix(in srgb, ${color.Success.Container} 78%, ${color.SurfaceVariant.Container})`,
  borderColor: color.Success.ContainerLine,
  animation: `${wash} 180ms ease-out`,
});
globalStyle(`${playing} [data-compact-card-preview]`, { paddingInlineEnd: '1.5em' });
const alertSurface = `${surface}.${AlertCard}`;
// Reserve the gutter on the end item in either the desktop or touch subgrid.
globalStyle(`${alertSurface} .${TimeText}, ${alertSurface}:not(:has(.${TimeText})) .${TitleText}`, {
  marginInlineEnd: `var(${CHECK_GUTTER}, ${CHECK_GUTTER_PX}px)`,
});
globalStyle(`${alertSurface} ~ .${CardAction}`, { display: 'none' });
globalStyle(`${surface}::before`, {
  content: "''",
  position: 'absolute',
  insetInlineEnd: `calc(var(${CHECK_GUTTER}, ${CHECK_GUTTER_PX}px) - ${CHECK_SIZE}px)`,
  insetBlockStart: `var(${CHECK_CENTER}, 50%)`,
  translate: '0 -50%',
  inlineSize: CHECK_SIZE,
  blockSize: CHECK_SIZE,
  background: color.Success.OnContainer,
  maskImage: `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 18 18'%3E%3Cpath d='M3.5 9l3.6 3.6 7.4-7.4' fill='none' stroke='black' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'/%3E%3C/svg%3E")`,
  animation: `${draw} 190ms ${motion.easing.Decelerate} 68ms both`,
});
