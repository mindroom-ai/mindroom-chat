import { style } from '@vanilla-extract/css';
import { color, config, toRem } from 'folds';
import { corner } from '../../ui/styles/corners';
import { glassOutline, glassSurface } from '../../ui/styles/Glass.css';

const wrap = {
  display: 'flex',
  alignItems: 'center',
  flexWrap: 'wrap',
  gap: config.space.S200,
} as const;

export const Strip = style([
  glassSurface({ variant: 'SurfaceVariant' }),
  glassOutline,
  wrap,
  {
    position: 'relative',
    flexShrink: 0,
    marginInline: config.space.S300,
    marginBlock: config.space.S100,
    paddingInline: config.space.S200,
    paddingBlock: config.space.S100,
    borderRadius: corner.composer,
    overflowWrap: 'anywhere',
    color: color.SurfaceVariant.OnContainer,
  },
]);

// Controls can move to their own trailing line instead of squeezing out the status.
export const Details = style([wrap, { flex: `1 1 ${toRem(200)}`, minInlineSize: 0 }]);
export const Actions = style([wrap, { marginInlineStart: 'auto', justifyContent: 'flex-end' }]);
// Keep the newly enabled discard action away from the trailing Stop target.
export const HoldActions = style([wrap, { flexBasis: '100%' }]);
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
  },
});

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

export const Delay = style([
  Audience,
  { whiteSpace: 'normal', flexShrink: 1, fontVariantNumeric: 'tabular-nums' },
]);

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
