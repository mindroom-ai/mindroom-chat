import { globalStyle, style } from '@vanilla-extract/css';
import { DefaultReset, color, config } from 'folds';
import { MOBILE_MAX_WIDTH } from '../../lib/screenBreakpoints';
import { scaledBackdropBlur } from '../../ui/styles/glassBlur';

const phone = `(max-width: ${MOBILE_MAX_WIDTH}px)`;
const safeInline = 'max(env(safe-area-inset-left), env(safe-area-inset-right))';
const safeBlock = 'max(env(safe-area-inset-top), env(safe-area-inset-bottom))';
const cornerTop = 'max(5px, var(--app-inset-top, env(safe-area-inset-top, 0px)))';
const cornerInset = `max(6px, ${safeInline})`;
const cornerSize = 48;
const gutter = `max(54px, 5.8dvh, calc(${safeBlock} + 49px))`;

export const Backdrop = style({
  background: '#0a0b0b',
  // One modest backdrop on desktop; no full-screen filter on touch devices.
  '@media': {
    [`(min-width: ${MOBILE_MAX_WIDTH + 1}px) and (hover: hover) and (pointer: fine)`]: {
      background: 'rgb(9 10 11 / 87%)',
      ...scaledBackdropBlur('5px'),
    },
  },
});

export const Screen = style({
  position: 'absolute',
  inset: 0,
  display: 'grid',
  // Give a populated notice slot its own row so notices cannot cover the image or its controls.
  gridTemplate: 'minmax(0, 1fr) auto / minmax(0, 1fr)',
});

globalStyle(`${Screen} > [data-dialog-notice-slot]`, {
  paddingInline: `max(${config.space.S200}, ${safeInline})`,
  paddingBlockEnd: `calc(${config.space.S200} + env(safe-area-inset-bottom, 0px))`,
});

export const ImageViewer = style([
  DefaultReset,
  { position: 'relative', overflow: 'hidden', color: '#eef0f1' },
]);

export const GestureArea = style({ position: 'absolute', inset: 0, touchAction: 'none' });

// The chrome does not participate in image layout. Reserve the same space when it is hidden.
export const ImageViewerStage = style({
  position: 'absolute',
  insetBlockStart: `max(${gutter}, calc(${cornerTop} + 49px))`,
  insetBlockEnd: gutter,
  insetInline: safeInline,
  display: 'grid',
  placeItems: 'center',
  containerType: 'size',
  selectors: {
    '&[data-gallery]': { insetInline: `calc(${safeInline} + max(52px, 4vw))` },
    '&[data-zoomed]': { overflow: 'hidden' },
  },
  '@media': { [phone]: { selectors: { '&[data-gallery]': { insetInline: safeInline } } } },
});

export const Picture = style([
  DefaultReset,
  {
    position: 'relative',
    display: 'block',
    border: 0,
    background: 'none',
    padding: 0,
    cursor: 'inherit',
  },
]);

export const ImageViewerImg = style([
  DefaultReset,
  {
    display: 'block',
    maxInlineSize: '100cqw',
    maxBlockSize: '100cqh',
    objectFit: 'contain',
    // Keep transparent art legible with a backing that pans and zooms with the picture.
    backgroundColor: color.SurfaceVariant.Container,
    userSelect: 'none',
    '@media': {
      '(prefers-reduced-motion: no-preference)': {
        selectors: { '&[data-gesture="false"]': { transition: 'transform 100ms ease-out' } },
      },
    },
  },
]);

export const GalleryPosition = style({
  position: 'absolute',
  insetBlockStart: 'calc(100% + 12px)',
  insetInline: 0,
  display: 'flex',
  justifyContent: 'center',
  alignItems: 'center',
  blockSize: 16,
  color: '#a4a8a9',
  fontSize: 11,
  letterSpacing: '0.055em',
  fontVariantNumeric: 'tabular-nums',
  whiteSpace: 'nowrap',
  pointerEvents: 'none',
  selectors: {
    '&[data-floating]': { insetBlockStart: `calc(100% - ${gutter} + 12px)` },
  },
});

export const PositionText = style({
  '@media': {
    [phone]: {
      selectors: { '[data-dotted] > &': { display: 'none' } },
    },
  },
});

export const GalleryStatus = style({
  position: 'absolute',
  inlineSize: 1,
  blockSize: 1,
  overflow: 'hidden',
  clipPath: 'inset(50%)',
  whiteSpace: 'nowrap',
});

export const Dots = style({ display: 'none', '@media': { [phone]: { display: 'flex', gap: 7 } } });
export const Dot = style({
  inlineSize: 4,
  blockSize: 4,
  borderRadius: '50%',
  background: '#eef0f1',
  opacity: 0.43,
  selectors: { '&[data-current]': { opacity: 1, scale: '1.2' } },
});

export const ChromeButton = style([
  DefaultReset,
  {
    display: 'grid',
    placeItems: 'center',
    position: 'absolute',
    zIndex: 1,
    inlineSize: cornerSize,
    blockSize: cornerSize,
    border: 0,
    borderRadius: 8,
    padding: 0,
    background: 'none',
    color: '#cbd0d2',
    cursor: 'pointer',
    touchAction: 'manipulation',
    ':hover': { color: '#fff' },
    ':focus-visible': { color: '#fff', outline: '2px solid currentColor', outlineOffset: -3 },
    ':disabled': { opacity: 0.42, cursor: 'default' },
    selectors: { '[data-quiet] &': { display: 'none' } },
  },
]);

export const Corner = style({
  zIndex: 3,
  insetBlockStart: cornerTop,
  selectors: {
    '&[data-corner="close"]': { insetInlineStart: cornerInset },
    '&[data-corner="more"]': { insetInlineEnd: cornerInset },
    '&[data-corner="download"]': { insetInlineEnd: `calc(${cornerInset} + ${cornerSize}px)` },
    '&[data-error]': { color: '#ffae9f' },
  },
});

globalStyle(`${Corner} svg`, { inlineSize: 21, blockSize: 21 });

// Leave one corner on the start side and two on the end, even without Download.
const fitStart = cornerSize + 4;
const fitEnd = 2 * cornerSize + 4;
export const Fit = style({
  position: 'absolute',
  zIndex: 3,
  insetBlockStart: `calc(${cornerTop} + ${cornerSize / 2}px)`,
  translate: '0 -50%',
  insetInlineStart: `calc(${cornerInset} + ${fitStart}px)`,
  insetInlineEnd: `calc(${cornerInset} + ${fitEnd}px)`,
  marginInline: 'auto',
  inlineSize: 'max-content',
  maxInlineSize: `calc(100% - 2 * ${cornerInset} - ${fitStart + fitEnd}px)`,
  touchAction: 'manipulation',
  selectors: { '[data-quiet] &': { display: 'none' } },
});

export const FitLabel = style({
  overflow: 'hidden',
  textOverflow: 'ellipsis',
  whiteSpace: 'nowrap',
});

export const ImageViewerStep = style({
  inlineSize: 52,
  blockSize: '36%',
  insetBlockStart: '32%',
  color: '#9da4a8',
  selectors: {
    '&[data-edge="start"]': { insetInlineStart: safeInline },
    '&[data-edge="end"]': { insetInlineEnd: safeInline },
    '&[aria-disabled="true"]': { color: '#555a5d', cursor: 'default' },
  },
  '@media': { [phone]: { display: 'none' } },
});

export const MenuShield = style({ position: 'absolute', inset: 0, zIndex: 2 });
export const ActionsMenu = style({
  position: 'absolute',
  zIndex: 4,
  insetBlockStart: `calc(${cornerTop} + ${cornerSize}px)`,
  insetInlineEnd: cornerInset,
  inlineSize: `min(244px, calc(100% - 2 * ${cornerInset}))`,
  maxBlockSize: `calc(100% - ${cornerTop} - 58px - env(safe-area-inset-bottom))`,
});

export const Filename = style({
  padding: '6px 8px 8px',
  overflowWrap: 'anywhere',
});

export const Error = style({
  position: 'absolute',
  insetBlockStart: '50%',
  insetInline: '20%',
  translate: '0 -50%',
  textAlign: 'center',
});
