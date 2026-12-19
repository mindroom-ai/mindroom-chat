import { createVar, fallbackVar, globalStyle, style, type StyleRule } from '@vanilla-extract/css';
import { recipe } from '@vanilla-extract/recipes';
import { color, config, toRem } from 'folds';
import { corner } from '../styles/corners';
import { BUILTIN_DARK_THEMES, inDarkTheme } from '../../preferences/themeNames';
import { touchTarget } from '../styles/touchTarget';
import { ControlFocus } from './Fields.css';

// Reach caps for direct recipe consumers that do not have a separate native hit box.
export const touchInlineReach = createVar();
export const touchBlockReach = createVar();
const defaultTouchBlockReach = createVar();

const coarse = '(pointer: coarse)';
const nativeTouchMinimum = '44px';
const reducedMotion = '(prefers-reduced-motion: reduce)';
const forcedColors = '(forced-colors: active)';
const faceMinBlock = createVar();
const facePadding = createVar();
const faceRadius = createVar();
const faceFill = createVar();
const faceLine = createVar();
const faceShadow = createVar();
const transition = 'background-color 120ms ease, border-color 120ms ease, box-shadow 120ms ease';

// Keep one palette and state recipe for a bare styled link, a fine button and the inset face.
const paint = (backgroundColor: string, borderColor?: string, boxShadow?: string) => ({
  backgroundColor,
  ...(borderColor ? { borderColor } : {}),
  ...(boxShadow ? { boxShadow } : {}),
  vars: {
    [faceFill]: backgroundColor,
    ...(borderColor ? { [faceLine]: borderColor } : {}),
    ...(boxShadow ? { [faceShadow]: boxShadow } : {}),
  },
});

const unpaintedRoot = {
  appearance: 'none',
  padding: 0,
  border: 0,
  borderRadius: 0,
  background: 'transparent',
  forcedColorAdjust: 'none',
  justifyContent: 'center',
  whiteSpace: 'normal',
} as const;

const insetFace: StyleRule = {
  display: 'inline-flex',
  alignItems: 'center',
  justifyContent: 'center',
  boxSizing: 'border-box',
  // Keep compact paint at the touch floor and fill a wider native allocation.
  minInlineSize: [0, `round(up, 100% - ${nativeTouchMinimum}, 100%)`],
  maxInlineSize: '100%',
  minBlockSize: faceMinBlock,
  gap: 'inherit',
  paddingInline: facePadding,
  border: `1px solid ${faceLine}`,
  borderRadius: faceRadius,
  backgroundColor: faceFill,
  boxShadow: faceShadow,
  overflowWrap: 'anywhere',
  pointerEvents: 'none',
  transition,
};
const systemFace = {
  backgroundColor: 'ButtonFace',
  borderColor: 'ButtonText',
  color: 'ButtonText',
  boxShadow: 'none',
};

export const ButtonFace = style({
  // Keep fine-pointer layout and paint on the native root.
  display: 'contents',
  '@media': {
    [coarse]: insetFace,
    [reducedMotion]: { selectors: { '&&': { transition: 'none' } } },
    [`${coarse} and ${forcedColors}`]: { selectors: { '&&': systemFace } },
  },
});

const rootWithFace = `button&&&&:where(:has(> ${ButtonFace}))`;
const proportions = (block: number, padding: number, vars?: Record<string, string>) => ({
  vars: { [faceMinBlock]: toRem(block), [facePadding]: toRem(padding), ...vars },
  selectors: { ':where(&)': { minBlockSize: toRem(block), paddingInline: toRem(padding) } },
});

const neutralShadow = createVar();
const hover = '&:not(:disabled):hover';
const active = '&:not(:disabled):active';
const mix = (token: string, opacity: number) =>
  `color-mix(in srgb, ${token} ${opacity}%, transparent)`;
const neutralSoft = paint(
  mix(color.SurfaceVariant.Container, 78),
  mix(color.Surface.ContainerLine, 85),
  neutralShadow
);

const statusTones = [
  ['warning', color.Warning],
  ['success', color.Success],
] as const;

// Folds paints the two spinner paths from the selected variant's Main/OnMain tokens.
export const CriticalSpinner = style({
  vars: {
    [color.Critical.Main]: mix('currentColor', 26),
    [color.Critical.OnMain]: 'currentColor',
  },
});

export const Button = recipe({
  base: [
    ControlFocus,
    // Direct recipe links keep their old reach; native buttons have an in-flow hit box.
    touchTarget(`calc(${fallbackVar(touchInlineReach, toRem(4))} + 1px)`, ':not(button)', {
      blockReach: `calc(${fallbackVar(touchBlockReach, defaultTouchBlockReach, toRem(4))} + 1px)`,
    }),
    {
      vars: { [faceFill]: 'transparent', [faceLine]: 'transparent', [faceShadow]: 'none' },
      display: 'inline-flex',
      alignItems: 'center',
      justifyContent: 'center',
      gap: toRem(6),
      border: '1px solid transparent',
      fontFamily: 'inherit',
      fontWeight: config.fontWeight.W500,
      letterSpacing: '-0.005em',
      lineHeight: 1,
      whiteSpace: 'nowrap',
      cursor: 'pointer',
      userSelect: 'none',
      transition,
      selectors: { '&:disabled': { opacity: 0.5, cursor: 'not-allowed' } },
      '@media': {
        [coarse]: {
          selectors: {
            // Keep the stronger minimum on KitButton without overriding composite sizing.
            [`button&, ${rootWithFace}`]: {
              minBlockSize: nativeTouchMinimum,
              minInlineSize: nativeTouchMinimum,
            },
            [rootWithFace]: unpaintedRoot,
            [`${rootWithFace}:not(:focus-visible)`]: { boxShadow: 'none' },
          },
        },
        [reducedMotion]: { transition: 'none' },
      },
    },
  ],
  variants: {
    size: {
      sm: {
        ...proportions(28, 10, {
          [faceRadius]: corner.control,
          [defaultTouchBlockReach]: toRem(6),
        }),
        '@media': { [coarse]: proportions(32, 12) },
        borderRadius: corner.control,
        fontSize: toRem(12),
      },
      md: {
        ...proportions(32, 13, {
          [faceRadius]: toRem(9),
          [defaultTouchBlockReach]: toRem(4),
        }),
        '@media': { [coarse]: proportions(36, 16) },
        borderRadius: toRem(9),
        fontSize: toRem(13),
      },
      lg: {
        ...proportions(40, 16, { [faceRadius]: toRem(10) }),
        borderRadius: toRem(10),
        fontSize: toRem(14),
        gap: toRem(8),
      },
      xl: {
        ...proportions(48, 20, { [faceRadius]: toRem(12) }),
        borderRadius: toRem(12),
        fontSize: toRem(16),
        gap: toRem(12),
      },
    },
    pill: {
      true: {
        vars: { [faceRadius]: config.radii.Pill },
        selectors: { '&&': { borderRadius: config.radii.Pill } },
      },
    },
    fullWidth: { true: { inlineSize: '100%' } },
    tone: {
      neutral: { color: color.Surface.OnContainer },
      primary: { color: color.Primary.Main },
      critical: { color: color.Critical.Main },
      warning: { color: color.Warning.OnContainer },
      success: { color: color.Success.OnContainer },
    },
    fill: {
      Soft: {},
      Solid: {},
      None: {
        backgroundColor: 'transparent',
        selectors: { [hover]: paint(color.Surface.ContainerHover) },
      },
    },
  },
  compoundVariants: [
    ...statusTones.flatMap(([tone, palette]) => {
      // Light Success.Main is below 4.5:1 against its OnMain text.
      const success = tone === 'success';
      return [
        {
          variants: { tone, fill: 'Soft' as const },
          style: {
            ...paint(palette.Container, palette.ContainerLine),
            selectors: {
              [hover]: paint(palette.ContainerHover),
              [active]: paint(palette.ContainerActive),
            },
          },
        },
        {
          variants: { tone, fill: 'Solid' as const },
          style: {
            ...paint(success ? palette.MainHover : palette.Main, palette.MainLine),
            color: palette.OnMain,
            selectors: {
              [hover]: paint(success ? palette.MainActive : palette.MainHover),
              [active]: paint(success ? palette.MainLine : palette.MainActive),
            },
          },
        },
      ];
    }),
    {
      variants: { tone: 'neutral', fill: 'Soft' },
      style: {
        ...neutralSoft,
        vars: {
          ...neutralSoft.vars,
          [neutralShadow]: 'inset 0 1px 0 rgb(255 255 255 / 45%), 0 1px 2px rgb(0 0 0 / 4%)',
        },
        selectors: {
          [inDarkTheme('&')]: {
            vars: {
              [neutralShadow]: 'inset 0 1px 0 rgb(255 255 255 / 8%), 0 1px 2px rgb(0 0 0 / 22%)',
            },
          },
          [hover]: paint(color.SurfaceVariant.ContainerHover),
          [active]: paint(color.SurfaceVariant.ContainerActive),
        },
      },
    },
    {
      variants: { tone: 'neutral', fill: 'Solid' },
      style: {
        ...paint(color.Surface.ContainerHover, color.Surface.ContainerLine),
        selectors: { [hover]: paint(color.Surface.ContainerActive) },
      },
    },
    {
      variants: { tone: 'primary', fill: 'Solid' },
      style: {
        ...paint(
          color.Primary.Main,
          mix(color.Primary.Main, 85),
          'inset 0 1px 0 rgb(255 255 255 / 22%), 0 1px 3px rgb(0 0 0 / 16%)'
        ),
        color: color.Primary.OnMain,
        selectors: {
          // Built-in accents have a consistent, near-black foreground.
          [inDarkTheme('&', BUILTIN_DARK_THEMES)]: { color: '#101018' },
          [hover]: paint(color.Primary.MainHover),
          [active]: paint(color.Primary.MainActive),
        },
      },
    },
    {
      variants: { tone: 'primary', fill: 'Soft' },
      style: {
        ...paint(color.Primary.Container, color.Primary.ContainerLine),
        color: color.Primary.OnContainer,
        selectors: {
          [hover]: paint(color.Primary.ContainerHover),
          [active]: paint(color.Primary.ContainerActive),
        },
      },
    },
    {
      variants: { tone: 'critical', fill: 'Soft' },
      style: {
        ...paint(mix(color.Critical.Container, 86), mix(color.Critical.ContainerLine, 72)),
        color: color.Critical.OnContainer,
        selectors: { [hover]: paint(color.Critical.ContainerHover) },
      },
    },
    {
      variants: { tone: 'critical', fill: 'Solid' },
      style: {
        ...paint(color.Critical.Main),
        color: color.Critical.OnMain,
        selectors: {
          [hover]: paint(color.Critical.MainHover),
          [active]: paint(color.Critical.MainActive),
          [inDarkTheme('&', BUILTIN_DARK_THEMES)]: { ...paint('#A0273F'), color: '#FFFFFF' },
          [inDarkTheme(hover, BUILTIN_DARK_THEMES)]: paint('#B12E49'),
          [inDarkTheme(active, BUILTIN_DARK_THEMES)]: paint('#871B33'),
        },
      },
    },
  ],
});

globalStyle(`.${Button.classNames.variants.fullWidth.true} > ${ButtonFace}`, {
  '@media': { [coarse]: { inlineSize: '100%' } },
});
