import { style } from '@vanilla-extract/css';
import { color, config, toRem } from 'folds';
import { glassSurface } from '../../ui/styles/Glass.css';
import { COMPACT_SETTINGS } from '../../ui/settings/scopeLabel.css';

/** Align the trailing pickers while letting the tile wrap beside long localized labels. */
export const AppearanceChoice = style([
  glassSurface({ level: 'control', variant: 'SurfaceVariant' }),
  {
    selectors: {
      // Keep the button's outline, including on opaque glass, without drawing a second rim.
      '&&::before': { display: 'none' },
      '&&': {
        maxInlineSize: '100%',
        minBlockSize: toRem(36),
        borderRadius: config.radii.R400,
        justifyContent: 'space-between',
        color: color.SurfaceVariant.OnContainer,
      },
    },
    '@media': {
      [`not all and ${COMPACT_SETTINGS}`]: {
        // Cap the minimum against the viewport, not the picker's shrink-wrapped slot.
        selectors: { '&&': { minInlineSize: `min(${toRem(160)}, 25vi)` } },
      },
    },
  },
]);
