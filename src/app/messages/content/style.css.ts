import { style } from '@vanilla-extract/css';
import { config, DefaultReset } from 'folds';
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
  WebkitTouchCallout: 'none',
});

export const PhotoActions = style([
  glassSurface({ level: 'overlay', variant: 'Surface' }),
  {
    position: 'absolute',
    insetBlockStart: 0,
    insetInlineEnd: 'min(0rem, calc(100% - 4.5rem))',
    padding: config.space.S100,
    borderRadius: config.radii.R300,
    zIndex: 1,
    visibility: 'hidden',
    selectors: {
      [`${RelativeBase}:focus > &`]: { visibility: 'visible' },
      [`${RelativeBase}:has(${PhotoPreview} :focus-visible) > &`]: { visibility: 'visible' },
      '&:focus-within, &[data-unavailable]': { visibility: 'visible' },
    },
    '@media': {
      '(hover: hover)': {
        selectors: { [`${RelativeBase}:hover > &`]: { visibility: 'visible' } },
      },
    },
  },
]);
