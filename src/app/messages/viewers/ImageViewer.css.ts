import { globalStyle, keyframes, style } from '@vanilla-extract/css';
import { DefaultReset, color, config } from 'folds';
import { MOBILE_MAX_WIDTH } from '../../lib/screenBreakpoints';

const surfacePaint = { color: color.Surface.OnContainer, background: color.Surface.Container };
const centeredFlex = { display: 'flex', alignItems: 'center', justifyContent: 'center' } as const;
const phone = `(max-width: ${MOBILE_MAX_WIDTH}px)`;

// The viewer fills its modal: the header bar on top, the zoomable image area below.
export const ImageViewer = style([
  DefaultReset,
  surfacePaint,
  { inlineSize: '100%', blockSize: '100%' },
]);

export const ImageViewerHeader = style([
  DefaultReset,
  {
    paddingInline: config.space.S200,
    gap: config.space.S200,
    flexShrink: 0,
    borderBlockEnd: `${config.borderWidth.B300} solid ${color.Surface.ContainerLine}`,
  },
]);

// On phones, Back and the filename share a row clear of the attachment actions.
export const AttachmentHeader = style({
  '@media': {
    [phone]: {
      display: 'grid',
      gridTemplateColumns: 'auto minmax(0, 1fr)',
      blockSize: 'auto',
      paddingBlock: config.space.S100,
      rowGap: config.space.S100,
    },
  },
});

export const AttachmentActions = style({
  '@media': { [phone]: { gridColumn: '1 / -1', justifyContent: 'end', gap: config.space.S100 } },
});

globalStyle(`${AttachmentHeader} > button, ${AttachmentActions} > button`, {
  '@media': { [phone]: { minInlineSize: 44, minBlockSize: 44, blockSize: 'auto' } },
});

export const DownloadText = style({
  '@media': { [phone]: { whiteSpace: 'normal', overflowWrap: 'anywhere', textAlign: 'center' } },
});

// Pointer gestures pan the image here, so the browser must not scroll or zoom the page.
export const ImageViewerContent = style([
  DefaultReset,
  centeredFlex,
  {
    flexGrow: 1,
    minWidth: 0,
    overflow: 'hidden',
    backgroundColor: color.SurfaceVariant.Container,
    touchAction: 'none',
  },
]);

// Fits inside the area at 100% zoom; zoom and pan only change its transform.
export const ImageViewerImg = style([
  DefaultReset,
  {
    maxInlineSize: '100%',
    maxBlockSize: '100%',
    objectFit: 'contain',
    userSelect: 'none',
    transition: 'transform 100ms ease-out',
    selectors: {
      '&[data-gesture="true"]': {
        transition: 'none',
      },
    },
  },
]);

// Holds the image area and, over its middle edges, the arrows to the previous and next picture.
export const ImageViewerStage = style([
  DefaultReset,
  {
    position: 'relative',
    display: 'flex',
    flexGrow: 1,
    minHeight: 0,
  },
]);

export const ImageViewerStep = style({
  position: 'absolute',
  insetBlockStart: '50%',
  transform: 'translateY(-50%)',
  selectors: {
    '&[data-edge="start"]': { insetInlineStart: config.space.S200 },
    '&[data-edge="end"]': { insetInlineEnd: config.space.S200 },
    '&[aria-disabled="true"]': { opacity: 0.4, cursor: 'default' },
  },
});

const zoomHintFade = keyframes({ to: { opacity: 0, visibility: 'hidden' } });

// "⌘ + scroll to zoom" over the bottom of the image area, for a mouse or trackpad only. It fades
// a few seconds after the viewer opens, and hides at once when the image is zoomed.
export const ImageViewerZoomHint = style([
  DefaultReset,
  surfacePaint,
  {
    display: 'none',
    position: 'absolute',
    insetBlockEnd: config.space.S400,
    insetInline: 0,
    marginInline: 'auto',
    inlineSize: 'fit-content',
    paddingBlock: config.space.S100,
    paddingInline: config.space.S300,
    borderRadius: config.radii.Pill,
    border: `${config.borderWidth.B300} solid ${color.Surface.ContainerLine}`,
    pointerEvents: 'none',
    whiteSpace: 'nowrap',
    animation: `${zoomHintFade} 400ms ease-out 4s forwards`,
    '@media': {
      '(hover: hover) and (pointer: fine)': { display: 'block' },
    },
    selectors: {
      '&[data-zoomed="true"]': { visibility: 'hidden' },
    },
  },
]);
