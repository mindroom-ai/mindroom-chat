import { createContainer, style } from '@vanilla-extract/css';
import { color, config, DefaultReset, toRem } from 'folds';
import { glassSurface } from '../../ui/styles/Glass.css';

// Layers over an image or video thumbnail: the media fills the base, overlays sit on top.
const fillParent = { width: '100%', height: '100%' } as const;

export const RelativeBase = style([
  DefaultReset,
  { ...fillParent, position: 'relative', borderRadius: 'inherit' },
]);

/** An overlay pinned to every edge of the base, so it covers exactly the media. */
export const AbsoluteContainer = style([DefaultReset, { position: 'absolute', inset: 0 }]);

export const Blur = style([DefaultReset, { filter: 'blur(44px)' }]);

export const PhotoPreview = style({
  overflow: 'hidden',
  borderRadius: 'inherit',
  selectors: { '&[data-photo-preview]': { WebkitTouchCallout: 'none' } },
});

const photoFrame = createContainer();
export const PhotoFrame = style({ containerName: photoFrame, containerType: 'size' });
const shortPhotoSpace = '5rem';
export const PhotoTraySpace = style({
  maxInlineSize: '100%',
  selectors: { [`&:has(> ${PhotoFrame})`]: { minBlockSize: shortPhotoSpace } },
});
export const PhotoUnavailable = style({ minBlockSize: '2.5rem' });
export const PhotoFilename = style({ display: 'block', overflowWrap: 'anywhere' });

export const PhotoActions = style([
  glassSurface({ level: 'overlay', variant: 'Surface' }),
  {
    position: 'absolute',
    insetBlockEnd: `min(0px, calc(100% - ${shortPhotoSpace}))`,
    insetInlineEnd: 'min(0rem, calc(100% - 4.5rem))',
    padding: config.space.S100,
    borderRadius: config.radii.R300,
    zIndex: 1,
    visibility: 'hidden',
    selectors: {
      [`${RelativeBase}:focus > &`]: { visibility: 'visible' },
      [`${RelativeBase}:has(${PhotoPreview} :focus-visible) > &`]: { visibility: 'visible' },
      '&:focus-within': { visibility: 'visible' },
    },
    // In the reserved space for a short photo; at the top edge otherwise (including albums).
    '@container': {
      [`${photoFrame} (min-height: ${shortPhotoSpace})`]: {
        insetBlockStart: 0,
        insetBlockEnd: 'auto',
      },
    },
    '@media': {
      '(hover: hover)': {
        selectors: {
          [`${RelativeBase}:hover > &`]: { visibility: 'visible' },
          [`${PhotoTraySpace}:hover > ${RelativeBase} > &`]: { visibility: 'visible' },
        },
      },
    },
  },
]);

export const AlbumPhoto = style({
  blockSize: 'auto',
  minBlockSize: shortPhotoSpace,
  aspectRatio: '4 / 3',
  flex: '1 0 auto',
  borderRadius: config.radii.R400,
});

export const PhotoMore = style([
  glassSurface({ level: 'overlay', variant: 'Surface' }),
  { alignSelf: 'end', marginBlockStart: 'auto', color: color.Surface.OnContainer },
]);
export const PhotoMoreOverlay = style({
  position: 'absolute',
  insetBlockEnd: toRem(6),
  insetInlineEnd: toRem(6),
});
export const AbovePhotoMore = style({ insetBlockEnd: toRem(38) });
