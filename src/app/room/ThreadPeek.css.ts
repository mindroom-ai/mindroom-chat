import { globalStyle, style } from '@vanilla-extract/css';
import { color, config, toRem } from 'folds';

export const widthRem = 24;
export const maxHeightRem = 25;

export const Surface = style({
  display: 'flex',
  flexDirection: 'column',
  pointerEvents: 'auto',
  inlineSize: `min(${widthRem}rem, calc(100vw - 1.5rem))`,
  color: color.Surface.OnContainer,
  // Keep the reply reachable even when the title and footer alone fill the placed height.
  overflow: 'auto',
  overscrollBehavior: 'contain',
  scrollbarWidth: 'thin',
});

export const Header = style({
  paddingInline: '0.875rem',
  paddingBlock: '0.75rem 0.5rem',
  flexShrink: 0,
});
export const Topline = style({
  display: 'flex',
  gap: config.space.S200,
});
export const Room = style({
  // Let the room name take only the space left by the status labels.
  flex: '1 1 0',
  display: 'flex',
  alignItems: 'center',
  gap: config.space.S100,
  minInlineSize: 0,
  color: color.SurfaceVariant.OnContainer,
  fontSize: toRem(11.5),
});
export const Ellipsis = style({
  overflow: 'hidden',
  textOverflow: 'ellipsis',
  whiteSpace: 'nowrap',
});
export const Activity = style({
  display: 'inline-flex',
  alignItems: 'center',
  gap: config.space.S100,
  color: color.SurfaceVariant.OnContainer,
  fontSize: toRem(11.5),
  overflowWrap: 'anywhere',
});
export const Working = style([
  Activity,
  {
    color: color.Primary.Main,
    whiteSpace: 'nowrap',
    '::before': {
      content: '',
      inlineSize: toRem(5),
      blockSize: toRem(5),
      borderRadius: config.radii.Pill,
      backgroundColor: 'currentColor',
    },
  },
]);
export const Title = style({
  display: '-webkit-box',
  WebkitLineClamp: 2,
  WebkitBoxOrient: 'vertical',
  overflow: 'hidden',
  overflowWrap: 'anywhere',
  marginBlock: `${config.space.S200} 0`,
  fontSize: toRem(20),
  fontWeight: config.fontWeight.W600,
  lineHeight: 1.18,
  letterSpacing: '-0.026em',
});

export const Body = style({
  flexShrink: 0,
  paddingInline: '0.875rem',
  paddingBlock: '0.125rem 0.625rem',
  selectors: { '&:focus-visible': { outlineOffset: '-2px' } },
});
export const Byline = style({
  display: 'flex',
  alignItems: 'center',
  gap: config.space.S200,
  color: color.SurfaceVariant.OnContainer,
  fontSize: toRem(11.5),
  fontVariantNumeric: 'tabular-nums',
  marginBlockEnd: config.space.S100,
});
export const BylineAvatar = style({
  fontWeight: config.fontWeight.W600,
  selectors: { '&&': { inlineSize: toRem(23), blockSize: toRem(23) } },
});
export const Author = style([
  Ellipsis,
  { fontWeight: config.fontWeight.W600, color: color.Surface.OnContainer },
]);
export const Reply = style({
  overflowWrap: 'anywhere',
  fontSize: config.fontSize.B300,
  lineHeight: 1.45,
});

export const Footer = style({
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'space-between',
  gap: config.space.S200,
  flexShrink: 0,
  minBlockSize: toRem(40),
  paddingInline: '0.875rem 0.625rem',
  paddingBlock: '0.25rem',
  borderBlockStart: `1px solid ${color.Surface.ContainerLine}`,
  color: color.SurfaceVariant.OnContainer,
  fontSize: toRem(11.5),
});
export const Open = style({
  display: 'inline-flex',
  alignItems: 'center',
  gap: config.space.S100,
  padding: '0.375rem 0.5rem',
  borderRadius: config.radii.R300,
  color: color.Surface.OnContainer,
  fontWeight: config.fontWeight.W600,
  textDecoration: 'none',
  selectors: { '&:hover': { backgroundColor: color.Surface.ContainerHover } },
});
globalStyle(`${Footer} > span`, {
  display: 'inline-flex',
  alignItems: 'center',
  gap: config.space.S100,
});
globalStyle(`${Open} svg:dir(rtl)`, { transform: 'scaleX(-1)' });

globalStyle('a[data-message-link][data-mention-event-id][aria-expanded="true"]', {
  backgroundColor: `color-mix(in srgb, ${color.Primary.Main} 16%, transparent)`,
  borderRadius: config.radii.R300,
  boxShadow: `0 0 0 2px color-mix(in srgb, ${color.Primary.Main} 25%, transparent)`,
});
