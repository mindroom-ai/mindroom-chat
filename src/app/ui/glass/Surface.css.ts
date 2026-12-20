import { createVar, fallbackVar, style } from '@vanilla-extract/css';
import { recipe } from '@vanilla-extract/recipes';
import { config, toRem } from 'folds';
import { glassFloating, glassOutline, glassSurface } from '../styles/Glass.css';
import { corner } from '../styles/corners';

export const menuRadius = toRem(14);
// Concentric with the surface at the S100 (4px) row inset.
export const menuItemRadius = corner.row;
export const menuDividerInset = config.space.S300;
const menuRowRadius = createVar();
const menuDividerMargin = createVar();

export const overlaySurface = style({
  selectors: { ':where(&)': { borderRadius: corner.dialog } },
});

// Outrank Folds' default radius without affecting the separately styled full-screen phone modal.
export const dialogSurface = style({ selectors: { '&&': { borderRadius: corner.dialog } } });

export const menuSurface = style({
  selectors: {
    '&&': {
      borderRadius: menuRadius,
      vars: { [menuRowRadius]: menuItemRadius, [menuDividerMargin]: menuDividerInset },
    },
  },
});

// Only rows opt into the menu radius; controls inside them keep their normal corners.
export const menuItemSurface = style({
  selectors: {
    '&&': { borderRadius: fallbackVar(menuRowRadius, corner.control) },
  },
});

// Horizontal dividers inside menus get a subtle inset aligned with row content.
export const menuDividerSurface = style({
  selectors: {
    '&&': { marginInline: fallbackVar(menuDividerMargin, config.space.S0) },
  },
});

// Preview cards reuse Menu for its material and interaction, but keep their own shape and spacing.
export const floatingCardSurface = style({
  selectors: {
    '&&&': {
      borderRadius: corner.card,
      vars: { [menuRowRadius]: corner.control, [menuDividerMargin]: config.space.S0 },
    },
  },
});

// Otherwise system color mapping can make tabs and toggles look identical in both states.
const selectedInForcedColors = style({
  '@media': {
    '(forced-colors: active)': {
      selectors: {
        '&&:is([aria-selected=true], [aria-pressed=true], [aria-expanded=true])': {
          forcedColorAdjust: 'none',
          color: 'HighlightText',
          backgroundColor: 'Highlight',
        },
        '&&:focus-visible': { outline: '2px solid Highlight', outlineOffset: 2 },
      },
    },
  },
});

// Keep icon buttons at their intrinsic size beside truncating text in flex rows.
export const iconButtonSurface = style([
  selectedInForcedColors,
  { selectors: { ':where(&)': { flexShrink: 0 } } },
]);

// Outrank the Folds reset on the chip itself, without restyling explicit Text children.
export const chipSurface = recipe({
  base: [
    selectedInForcedColors,
    { selectors: { '&&': { fontWeight: config.fontWeight.W500, whiteSpace: 'nowrap' } } },
  ],
  variants: {
    size: {
      '400': {
        selectors: {
          '&&': {
            fontSize: config.fontSize.B300,
            lineHeight: config.lineHeight.B300,
            letterSpacing: config.letterSpacing.B300,
          },
        },
      },
      '500': {
        selectors: {
          '&&': {
            fontSize: config.fontSize.B400,
            lineHeight: config.lineHeight.B400,
            letterSpacing: config.letterSpacing.B400,
          },
        },
      },
    },
  },
  defaultVariants: { size: '400' },
});

// Opt in at media and timeline overlays, where the pill needs separation from moving content.
export const floatingChipSurface = recipe({
  base: [glassFloating, glassOutline],
  variants: {
    variant: {
      SurfaceVariant: glassSurface({ level: 'control', variant: 'SurfaceVariant' }),
      Primary: glassSurface({ level: 'control', variant: 'Primary' }),
      Secondary: glassSurface({ level: 'control', variant: 'Secondary' }),
    },
  },
  defaultVariants: { variant: 'SurfaceVariant' },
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
