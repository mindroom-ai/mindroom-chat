import { globalStyle, keyframes, style } from '@vanilla-extract/css';
import { color, config, toRem } from 'folds';
import { corner } from '../ui/styles/corners';

export const ConnectionsRoute = style({ display: 'contents' });

globalStyle(`${ConnectionsRoute} [data-connections-browser] [data-sequence-card]`, {
  padding: config.space.S300,
  maxInlineSize: toRem(640),
});

export const HostSurface = style({
  display: 'flex',
  flexDirection: 'column',
  flex: 1,
  minBlockSize: 0,
  minInlineSize: 0,
  overflow: 'auto',
  vars: {
    '--mindroom-connections-background': `color-mix(in srgb, ${color.Background.Container} 55%, ${color.SurfaceVariant.Container})`,
    '--mindroom-connections-card': color.Surface.Container,
    '--mindroom-connections-foreground': color.Surface.OnContainer,
    '--mindroom-connections-muted': `color-mix(in srgb, ${color.Surface.OnContainer} 87%, ${color.Surface.Container})`,
    '--mindroom-connections-border': color.Surface.ContainerLine,
    '--mindroom-connections-surface': color.SurfaceVariant.Container,
    '--mindroom-connections-accent': color.Primary.Main,
    '--mindroom-connections-accent-foreground': color.Primary.OnMain,
    '--mindroom-connections-scrim': color.Other.Overlay,
  },
});

export const HostStatus = style({
  display: 'grid',
  justifyItems: 'start',
  gap: config.space.S300,
  padding: config.space.S400,
});

export const StatusCard = style({
  inlineSize: '100%',
  maxInlineSize: toRem(640),
  padding: config.space.S400,
  boxSizing: 'border-box',
});

export const ServerPicker = style({ maxInlineSize: `min(100%, ${toRem(280)})`, minInlineSize: 0 });
export const ServerOrigin = style({ overflowWrap: 'anywhere' });
export const OpeningBack = style({
  maxInlineSize: '100%',
  selectors: { '&&': { whiteSpace: 'normal', overflowWrap: 'anywhere' } },
});

export const Opening = style({
  display: 'grid',
  gridTemplate: 'auto 1fr / minmax(0, 1fr)',
  flex: '1 0 auto',
  gap: config.space.S300,
  padding: config.space.S400,
  backgroundColor: 'var(--mindroom-connections-background)',
});

export const OpeningStatus = style({
  display: 'grid',
  placeItems: 'center',
  placeContent: 'center',
  gap: config.space.S300,
  paddingBlock: config.space.S400,
  textAlign: 'center',
  overflowWrap: 'anywhere',
});

export const OpeningIcon = style({
  boxSizing: 'content-box',
  padding: config.space.S300,
  borderRadius: corner.panel,
  background: `linear-gradient(160deg, ${color.Surface.Container}, ${color.SurfaceVariant.Container})`,
  boxShadow: `inset 0 1px ${color.Surface.ContainerLine}`,
});

const pulse = keyframes({ from: { opacity: 0.28 }, to: { opacity: 0.7 } });
export const OpeningProgress = style({
  inlineSize: toRem(56),
  blockSize: toRem(3),
  borderRadius: config.radii.Pill,
  background: `linear-gradient(90deg, transparent, ${color.Primary.Main}, transparent)`,
  opacity: 0.5,
  '@media': {
    '(prefers-reduced-motion: no-preference)': {
      animation: `${pulse} 1.2s ease-in-out infinite alternate`,
    },
  },
});
