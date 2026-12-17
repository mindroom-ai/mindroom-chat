import { globalStyle, style } from '@vanilla-extract/css';
import { color, config, toRem } from 'folds';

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

export const ServerPicker = style({ maxInlineSize: toRem(280), minInlineSize: 0 });
export const ServerOrigin = style({ overflowWrap: 'anywhere' });
