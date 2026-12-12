import { style } from '@vanilla-extract/css';
import { config, toRem } from 'folds';

export const TAG_DOT_COLOR = '--thread-tag-dot-color';

export const CardTag = style({
  gap: config.space.S100,
  fontSize: config.fontSize.T200,
  // Use the card's themed foreground, including on resolved, snoozed and Later surfaces.
  color: 'inherit',
  '::before': {
    content: "''",
    flexShrink: 0,
    inlineSize: toRem(6),
    blockSize: toRem(6),
    borderRadius: '50%',
    // Keep the tag's swatch recognizable against both light and dark cards.
    backgroundColor: `color-mix(in srgb, var(${TAG_DOT_COLOR}) 60%, currentColor)`,
  },
});
