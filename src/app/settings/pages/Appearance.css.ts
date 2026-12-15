import { style } from '@vanilla-extract/css';
import { color, config, toRem } from 'folds';
import { glassOutline, glassSurface } from '../../ui/styles/Glass.css';

/** Align the trailing pickers while letting the tile wrap beside long localized labels. */
export const AppearanceChoice = style([
  glassSurface({ level: 'control', variant: 'SurfaceVariant' }),
  glassOutline,
  {
    selectors: {
      '&&': {
        inlineSize: toRem(160),
        maxInlineSize: '100%',
        minBlockSize: toRem(36),
        borderRadius: config.radii.R400,
        justifyContent: 'space-between',
        color: color.SurfaceVariant.OnContainer,
        fontWeight: config.fontWeight.W600,
      },
    },
  },
]);
