import { keyframes, style } from '@vanilla-extract/css';
import { color, config, toRem } from 'folds';
import { corner } from '../../ui/styles/corners';
import { glassOutline, glassSurface } from '../../ui/styles/Glass.css';

const wrap = {
  display: 'flex',
  alignItems: 'center',
  flexWrap: 'wrap',
  gap: config.space.S200,
} as const;
const narrow = '(max-width: 25rem)';

export const Strip = style([
  glassSurface({ variant: 'SurfaceVariant' }),
  glassOutline,
  wrap,
  {
    containerType: 'inline-size',
    position: 'relative',
    flexShrink: 0,
    marginInline: config.space.S300,
    marginBlock: config.space.S100,
    paddingInline: config.space.S200,
    paddingBlock: config.space.S100,
    borderRadius: corner.composer,
    overflowWrap: 'anywhere',
    color: color.SurfaceVariant.OnContainer,
    '@media': {
      // Keep the shared Dismiss button's extended touch target inside the strip, even at low zoom.
      '(pointer: coarse)': { paddingInlineEnd: `max(${config.space.S200}, 15px)` },
    },
  },
]);

// Controls can move to their own trailing line instead of squeezing out the status.
export const Details = style([
  wrap,
  {
    flex: `1 1 ${toRem(200)}`,
    minInlineSize: 0,
    '@container': { [narrow]: { flexBasis: toRem(160), rowGap: config.space.S100 } },
  },
]);
export const Actions = style([
  wrap,
  { marginInlineStart: 'auto', justifyContent: 'flex-end', maxInlineSize: '100%' },
]);
export const Action = style({ selectors: { '&&': { whiteSpace: 'normal', lineHeight: 1.25 } } });

const inline = { display: 'flex', alignItems: 'center', minInlineSize: 0 } as const;
export const State = style([inline, { gap: config.space.S200 }]);
export const Signal = style({
  display: 'grid',
  placeItems: 'center',
  flex: 'none',
  inlineSize: toRem(24),
  blockSize: toRem(24),
  borderRadius: config.radii.Pill,
  backgroundColor: 'color-mix(in srgb, currentColor 10%, transparent)',
  selectors: {
    '&[data-phase="live"]': { color: color.Critical.Main },
    '&[data-phase="saved"]': { color: color.Success.Main },
    '&[data-phase="savedWithGaps"], &[data-phase="warning"]': { color: color.Warning.Main },
  },
});

const spin = keyframes({ to: { transform: 'rotate(1turn)' } });
export const ProgressRing = style({
  inlineSize: toRem(13),
  blockSize: toRem(13),
  border: '2px solid color-mix(in srgb, currentColor 30%, transparent)',
  borderBlockStartColor: 'currentColor',
  borderRadius: config.radii.Pill,
  '@media': {
    '(prefers-reduced-motion: no-preference)': { animation: `${spin} 1s linear infinite` },
  },
});
export const WaitTime = style({
  flex: 'none',
  fontVariantNumeric: 'tabular-nums',
  fontSize: toRem(12),
  color: color.SurfaceVariant.OnContainer,
  minInlineSize: '5ch',
});
// Don't let shorter phase copy pull the context up and shift the conversation header.
export const Stopped = style({ '@container': { [narrow]: { flexBasis: '100%' } } });

export const Context = style([inline, { gap: config.space.S100 }]);
export const App = style({
  minInlineSize: 0,
  maxInlineSize: toRem(192),
  overflow: 'hidden',
  textOverflow: 'ellipsis',
  whiteSpace: 'nowrap',
});
export const Audience = style({
  flexShrink: 0,
  borderRadius: config.radii.Pill,
  paddingInline: config.space.S100,
  backgroundColor: color.Surface.Container,
  color: color.Surface.OnContainer,
});

export const Live = style([wrap, { minInlineSize: 0, maxInlineSize: '100%' }]);
export const MicPicker = style({
  display: 'grid',
  minInlineSize: 0,
  maxInlineSize: `min(100%, ${toRem(144)})`,
});
export const Lane = style([inline, { gap: config.space.S100 }]);
export const Cues = style([wrap, { selectors: { '&:empty': { position: 'absolute' } } }]);
export const Track = style({
  display: 'grid',
  flex: 'none',
  inlineSize: toRem(48),
  blockSize: toRem(4),
  overflow: 'hidden',
  borderRadius: config.radii.Pill,
  backgroundColor: 'color-mix(in srgb, currentColor 15%, transparent)',
  '@media': {
    '(prefers-reduced-motion: reduce)': {
      backgroundColor: 'transparent',
      '::before': {
        content: '""',
        inlineSize: toRem(8),
        borderRadius: config.radii.Pill,
        backgroundColor: 'currentColor',
      },
    },
  },
});
export const Fill = style({
  backgroundColor: 'currentColor',
  borderRadius: config.radii.Pill,
  // Scale the fixed-size fill from inline start without relaying out the strip.
  transformOrigin: '0%',
  selectors: { '&:dir(rtl)': { transformOrigin: '100%' } },
  '@media': { '(prefers-reduced-motion: reduce)': { display: 'none' } },
});
