import { style } from '@vanilla-extract/css';
import { config, toRem } from 'folds';

export const menuRadius = toRem(14);
// Concentric with the surface at the S100 (4px) row inset.
export const menuItemRadius = toRem(10);

export const menuSurface = style({
  selectors: {
    '&&': { borderRadius: menuRadius, vars: { [config.radii.R300]: menuItemRadius } },
  },
});

// Preview cards reuse Menu for its material and interaction, but keep their non-menu corners.
export const floatingCardSurface = style({
  selectors: {
    '&&&': { borderRadius: config.radii.R400, vars: { [config.radii.R300]: config.radii.R400 } },
  },
});

export const inheritSurface = style({
  selectors: {
    '&&': {
      backgroundColor: 'transparent',
      backgroundImage: 'none',
      boxShadow: 'none',
      backdropFilter: 'none',
      WebkitBackdropFilter: 'none',
    },
  },
});
