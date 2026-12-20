import { createVar, fallbackVar, globalStyle, style, type StyleRule } from '@vanilla-extract/css';
import { recipe } from '@vanilla-extract/recipes';
import { color, config, toRem } from 'folds';
import { corner } from '../styles/corners';
import { BUILTIN_DARK_THEMES, inDarkTheme } from '../../preferences/themeNames';
import { MIN_TARGET, touchTarget } from '../styles/touchTarget';
import {
  coarseCompanionHeight,
  companionHeight,
  ControlFocus,
  controlFocusForcedOutline,
  controlFocusRing,
} from './Fields.css';

// Size-specific reach for direct recipe consumers without a separate native hit box.
const defaultTouchBlockReach = createVar();

const coarse = '(pointer: coarse)';
const reducedMotion = '(prefers-reduced-motion: reduce)';
const forcedColors = '(forced-colors: active)';
const faceMinBlock = createVar();
const facePadding = createVar();
const faceRadius = createVar();
const faceFill = createVar();
const faceLine = createVar();
const faceShadow = createVar();
const transition = 'background-color 120ms ease, border-color 120ms ease, box-shadow 120ms ease';

// Keep root declarations at their existing specificity while sharing paint values with the face.
const paint = (backgroundColor: string, borderColor?: string, boxShadow?: string) => ({
  backgroundColor: faceFill,
  ...(borderColor ? { borderColor: faceLine } : {}),
  ...(boxShadow ? { boxShadow: faceShadow } : {}),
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
  boxShadow: 'none',
  outline: 'none',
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
  minInlineSize: [0, `round(up, 100% - ${MIN_TARGET}, 100%)`],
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
  forcedColorAdjust: 'auto' as const,
  backgroundColor: 'ButtonFace',
  borderColor: 'ButtonText',
  color: 'ButtonText',
  boxShadow: 'none',
};

export const ButtonFace = style({
  // Keep fine-pointer layout and paint on the native root.
  display: 'contents',
  '@media': {
    [coarse]: {
      ...insetFace,
      selectors: { 'button:focus-visible > &&&': controlFocusRing },
    },
    [reducedMotion]: { selectors: { '&&': { transition: 'none' } } },
    [`${coarse} and ${forcedColors}`]: {
      selectors: {
        '&&': systemFace,
        'button:focus-visible > &&&': { ...controlFocusForcedOutline, boxShadow: 'none' },
      },
    },
  },
});

const rootWithFace = `button&&&&:where(:has(> ${ButtonFace}))`;
const proportions = (block: number, padding: number, vars?: Record<string, string>) => ({
  vars: { [faceMinBlock]: toRem(block), [facePadding]: toRem(padding), ...vars },
  selectors: { ':where(&)': { minBlockSize: toRem(block), paddingInline: toRem(padding) } },
});

const sizedFace = (block: number, padding: number, radius: string, blockReach?: number) => ({
  ...proportions(block, padding, {
    [faceRadius]: radius,
    ...(blockReach === undefined ? {} : { [defaultTouchBlockReach]: toRem(blockReach) }),
  }),
  borderRadius: radius,
});
const pillRadius = config.radii.Pill;

const hover = '&:not(:disabled):hover';
const active = '&:not(:disabled):active';
const mix = (token: string, opacity: number) =>
  `color-mix(in srgb, ${token} ${opacity}%, transparent)`;

type SoftPalette = Record<
  'Container' | 'ContainerLine' | 'ContainerHover' | 'ContainerActive',
  string
>;
const softContainer = (palette: SoftPalette, foreground?: string) => ({
  ...paint(palette.Container, palette.ContainerLine),
  ...(foreground === undefined ? {} : { color: foreground }),
  selectors: {
    [hover]: paint(palette.ContainerHover),
    [active]: paint(palette.ContainerActive),
  },
});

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
    touchTarget(`calc(${toRem(4)} + 1px)`, ':not(button)', {
      blockReach: `calc(${fallbackVar(defaultTouchBlockReach, toRem(4))} + 1px)`,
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
              minBlockSize: MIN_TARGET,
              minInlineSize: MIN_TARGET,
            },
            [rootWithFace]: unpaintedRoot,
          },
        },
        [reducedMotion]: { transition: 'none' },
      },
    },
  ],
  variants: {
    size: {
      sm: {
        ...sizedFace(28, 10, corner.control, 6),
        '@media': { [coarse]: proportions(32, 12) },
        fontSize: toRem(12),
      },
      md: {
        ...sizedFace(32, 13, toRem(9), 4),
        '@media': { [coarse]: proportions(36, 16) },
        fontSize: toRem(13),
      },
      lg: {
        ...sizedFace(40, 16, toRem(10)),
        fontSize: toRem(14),
        gap: toRem(8),
      },
      xl: {
        ...sizedFace(48, 20, toRem(12)),
        fontSize: toRem(16),
        gap: toRem(12),
      },
    },
    pill: {
      true: {
        vars: { [faceRadius]: pillRadius },
        selectors: { '&&': { borderRadius: pillRadius } },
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
          style: softContainer(palette),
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
        ...paint(
          mix(color.SurfaceVariant.Container, 78),
          mix(color.Surface.ContainerLine, 85),
          'inset 0 1px 0 rgb(255 255 255 / 45%), 0 1px 2px rgb(0 0 0 / 4%)'
        ),
        selectors: {
          [inDarkTheme('&')]: {
            vars: {
              [faceShadow]: 'inset 0 1px 0 rgb(255 255 255 / 8%), 0 1px 2px rgb(0 0 0 / 22%)',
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
      style: softContainer(color.Primary, color.Primary.OnContainer),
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

// An opt-in matching face for actions in the same row as a FieldCompanion.
export const FieldCompanionButton = style({
  selectors: {
    '&&': { minBlockSize: companionHeight, whiteSpace: 'normal', overflowWrap: 'anywhere' },
  },
  '@media': {
    [coarse]: { selectors: { '&&': { vars: { [faceMinBlock]: coarseCompanionHeight } } } },
  },
});

export const SquareButton = style({
  flexShrink: 0,
  selectors: { '&&': { inlineSize: faceMinBlock, paddingInline: 0 } },
});
globalStyle(`${SquareButton} > ${ButtonFace}`, {
  '@media': { [coarse]: { inlineSize: faceMinBlock, paddingInline: 0 } },
});
