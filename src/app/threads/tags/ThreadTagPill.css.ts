import { style } from '@vanilla-extract/css';
import { config, toRem } from 'folds';
import { DARK_THEMES } from '../../preferences/themeNames';
import { TAG_TEXT_COLOR } from './threadTagColor';

export const TAG_HUE = '--thread-tag-hue';
export const PillTag = style({
  gap: toRem(3.2),
  fontSize: toRem(10.4),
  padding: '0.1rem 0.4rem',
  borderRadius: toRem(8),
  backgroundColor: `hsl(var(${TAG_HUE}) 65% 82%)`,
  color: TAG_TEXT_COLOR,
  selectors: {
    [`${DARK_THEMES} &`]: {
      backgroundColor: `hsl(var(${TAG_HUE}) 48% 32% / 42%)`,
      color: `hsl(var(${TAG_HUE}) 70% 86%)`,
      boxShadow: `inset 0 0 0 1px hsl(var(${TAG_HUE}) 55% 64% / 24%)`,
    },
  },
});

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
