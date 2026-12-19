import { style } from '@vanilla-extract/css';
import { color, config, toRem } from 'folds';

export { InlineTrigger as MarkerTrigger } from '../quietMarker.css';

export const Marker = style({
  display: 'flex',
});

export const MarkerDetails = style({
  display: 'flex',
  flexDirection: 'column',
  gap: config.space.S100,
  maxWidth: toRem(280),
});

/** The details card's "Title settings…" link: small, muted text that takes the accent on hover. */
export const MarkerSettingsLink = style({
  alignSelf: 'flex-start',
  borderRadius: config.radii.R300,
  marginBlockStart: config.space.S100,
  // folds' muted text level, as the marker itself.
  opacity: config.opacity.P300,
  selectors: {
    '&&': { fontSize: toRem(12) },
    '&:hover, &:focus-visible': {
      opacity: 1,
      color: color.Primary.Main,
    },
  },
});
