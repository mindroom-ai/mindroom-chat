import { fallbackVar, style } from '@vanilla-extract/css';
import { color } from 'folds';
import { surfaceContainer } from '../ui/styles/Glass.css';

const row = { display: 'flex', flexDirection: 'row', minInlineSize: 0, minBlockSize: 0 } as const;
const fill = { ...row, position: 'relative', flex: '1 1 auto', inlineSize: '100%' } as const;

export const PassThrough = style({ display: 'contents' });

export const Stage = style({ ...fill, overflow: 'hidden' });

export const UnderLayer = style({
  ...row,
  position: 'absolute',
  inset: 0,
  zIndex: 0,
  pointerEvents: 'none',
});

export const DetailLayer = style({
  ...fill,
  selectors: {
    // Keep the inherited glass at rest, but hide the menu behind the page while it slides.
    '&[data-swiping]': {
      zIndex: 1,
      backgroundColor: fallbackVar(surfaceContainer, color.Surface.Container),
      userSelect: 'none',
      WebkitUserSelect: 'none',
      WebkitTouchCallout: 'none',
    },
  },
});
