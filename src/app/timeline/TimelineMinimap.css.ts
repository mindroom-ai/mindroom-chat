import { globalStyle, style, styleVariants } from '@vanilla-extract/css';
import { color, config, toRem } from 'folds';
import { corner } from '../ui/styles/corners';
import { glassFloating, glassSurface } from '../ui/styles/Glass.css';
import { motion } from '../ui/styles/Motion.css';
import { controlsTopInset, footerInset } from '../ui/styles/RoomOverlay.css';
import { transition } from '../ui/styles/transition';
import { VerticalScrollFade } from '../ui/verticalScrollFade.css';

/**
 * Left-edge conversation minimap ported from the t3code timeline. The rail
 * hit area is intentionally narrower than the reference (14px instead of
 * 40px) so it never covers message avatars — this fork's timeline has no
 * empty side gutter to float over.
 */
export const MinimapContainer = style({
  position: 'absolute',
  top: controlsTopInset,
  // Anchor above the composer so transient dock bars (typing, read receipts, jobs, approvals)
  // do not shift the centered rail vertically, falling back to `footerInset` when unset.
  bottom: `var(--room-composer-height, ${footerInset})`,
  insetInline: 0,
  zIndex: 3,
  display: 'none',
  pointerEvents: 'none',
  '@media': {
    '(pointer: fine)': {
      display: 'block',
    },
  },
});

export const MinimapBody = style({
  position: 'relative',
  height: '100%',
  width: '100%',
  userSelect: 'none',
});

const EXPANDED_STRIP_HEIGHT = 2;

export const MinimapRail = style({
  pointerEvents: 'auto',
  position: 'absolute',
  top: '50%',
  insetInlineStart: 0,
  transform: 'translateY(-50%)',
  width: toRem(14),
  cursor: 'pointer',
  touchAction: 'none',
  background: 'none',
  border: 'none',
  padding: 0,
  '::before': {
    content: '""',
    position: 'absolute',
    // The full stripe height covers the pixel-rounded fringe without moving the rail.
    insetBlock: toRem(-EXPANDED_STRIP_HEIGHT),
    insetInline: 0,
  },
  selectors: {
    '&:focus-visible': {
      outline: `${config.borderWidth.B600} solid ${color.Primary.Main}`,
      outlineOffset: toRem(2),
    },
  },
});

const EXPANDED_RAIL = `${MinimapRail}[data-expanded="true"]`;

const MinimapStripBase = style({
  pointerEvents: 'none',
  position: 'absolute',
  insetInlineStart: 0,
  height: toRem(1.5),
  transform: 'translateY(-50%)',
  borderRadius: config.radii.Pill,
  backgroundColor: color.SurfaceVariant.OnContainer,
  opacity: 0.28,
  transition: transition(
    ['background-color', 'width', 'height', 'opacity'],
    motion.duration.Normal
  ),
  selectors: {
    '&[data-in-view="true"]': {
      backgroundColor: color.Surface.OnContainer,
      opacity: 0.78,
    },
    [`${EXPANDED_RAIL} &`]: {
      height: toRem(EXPANDED_STRIP_HEIGHT),
      opacity: 0.4,
    },
    [`${EXPANDED_RAIL} &[data-in-view="true"]`]: {
      opacity: 0.95,
    },
  },
});

export const MinimapStrip = styleVariants({
  Rest: [
    MinimapStripBase,
    {
      width: toRem(5),
      selectors: {
        '&[data-in-view="true"]': {
          width: toRem(7),
        },
        [`${EXPANDED_RAIL} &`]: {
          width: toRem(8),
        },
      },
    },
  ],
  Near: [
    MinimapStripBase,
    {
      width: toRem(11),
      selectors: {
        [`${EXPANDED_RAIL} &`]: {
          opacity: 0.5,
        },
      },
    },
  ],
  Close: [
    MinimapStripBase,
    {
      width: toRem(16),
      selectors: {
        [`${EXPANDED_RAIL} &`]: {
          opacity: 0.65,
        },
      },
    },
  ],
  Active: [
    MinimapStripBase,
    {
      width: toRem(24),
      selectors: {
        [`${EXPANDED_RAIL} &`]: {
          opacity: 0.92,
        },
        [`${EXPANDED_RAIL} &[data-in-view="true"]`]: {
          opacity: 0.98,
        },
      },
    },
  ],
});

// Clamp the center by half the maximum height so even a long body fits at either end.
export const previewSafeInset = `min(${toRem(104)}, 25%)`;
export const MinimapPreviewCard = style([
  glassSurface({ level: 'overlay', variant: 'Surface' }),
  glassFloating,
  {
    pointerEvents: 'none',
    position: 'absolute',
    insetInlineStart: toRem(32),
    inlineSize: `min(${toRem(336)}, 100% - ${toRem(44)})`,
    maxBlockSize: `calc(${previewSafeInset} * 2)`,
    boxSizing: 'border-box',
    overflow: 'clip',
    overflowWrap: 'anywhere',
    display: 'flex',
    flexDirection: 'column',
    gap: toRem(4),
    padding: `${toRem(10)} ${toRem(12)}`,
    borderRadius: corner.card,
    color: color.Surface.OnContainer,
    fontSize: toRem(14),
    lineHeight: 1.45,
    textAlign: 'start',
    transform: 'translateY(-50%)',
    zIndex: 1,
  },
]);

export const MinimapPreviewMeta = style({
  flexShrink: 0,
  color: color.SurfaceVariant.OnContainer,
  fontSize: toRem(11),
  lineHeight: toRem(16),
  fontVariantNumeric: 'tabular-nums',
});

export const MinimapPreviewBody = style([
  VerticalScrollFade,
  { minBlockSize: 0, overflow: 'clip' },
]);

globalStyle(`${MinimapPreviewCard} pre, ${MinimapPreviewCard} pre code`, {
  whiteSpace: 'pre-wrap',
});

globalStyle(`${MinimapPreviewCard} table`, {
  inlineSize: '100%',
  tableLayout: 'fixed',
});
