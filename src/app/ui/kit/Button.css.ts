import { createVar, fallbackVar, style } from '@vanilla-extract/css';
import { recipe } from '@vanilla-extract/recipes';
import { color, config, toRem } from 'folds';
import { corner } from '../styles/corners';
import { BUILTIN_DARK_THEMES, inDarkTheme } from '../../preferences/themeNames';
import { touchTarget } from '../styles/touchTarget';
import { ControlFocus } from './Fields.css';

// Maximum touch reach beyond the visible border box, normally half the gap to another control.
export const touchInlineReach = createVar();
export const touchBlockReach = createVar();
const defaultTouchBlockReach = createVar();

const neutralShadow = createVar();
const hover = '&:not(:disabled):hover';
const active = '&:not(:disabled):active';
const mix = (token: string, opacity: number) =>
  `color-mix(in srgb, ${token} ${opacity}%, transparent)`;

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
    // The absolute hit layer starts at the padding box, one pixel inside each border.
    touchTarget(`calc(${fallbackVar(touchInlineReach, toRem(4))} + 1px)`, '', {
      blockReach: `calc(${fallbackVar(touchBlockReach, defaultTouchBlockReach, toRem(4))} + 1px)`,
    }),
    {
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
      transition: 'background-color 120ms ease, border-color 120ms ease, box-shadow 120ms ease',
      selectors: { '&:disabled': { opacity: 0.5, cursor: 'not-allowed' } },
      '@media': { '(prefers-reduced-motion: reduce)': { transition: 'none' } },
    },
  ],
  variants: {
    size: {
      sm: {
        vars: { [defaultTouchBlockReach]: toRem(6) },
        selectors: { ':where(&)': { minBlockSize: toRem(28), paddingInline: toRem(10) } },
        '@media': {
          '(pointer: coarse)': {
            selectors: { ':where(&)': { minBlockSize: toRem(32), paddingInline: toRem(12) } },
          },
        },
        borderRadius: corner.control,
        fontSize: toRem(12),
      },
      md: {
        vars: { [defaultTouchBlockReach]: toRem(4) },
        selectors: { ':where(&)': { minBlockSize: toRem(32), paddingInline: toRem(13) } },
        '@media': {
          '(pointer: coarse)': {
            selectors: { ':where(&)': { minBlockSize: toRem(36), paddingInline: toRem(16) } },
          },
        },
        borderRadius: toRem(9),
        fontSize: toRem(13),
      },
    },
    tone: {
      neutral: { color: color.Surface.OnContainer },
      primary: { color: color.Primary.Main },
      critical: { color: color.Critical.Main },
    },
    fill: {
      Soft: {},
      Solid: {},
      None: {
        backgroundColor: 'transparent',
        selectors: { [hover]: { backgroundColor: color.Surface.ContainerHover } },
      },
    },
  },
  compoundVariants: [
    {
      variants: { tone: 'neutral', fill: 'Soft' },
      style: {
        backgroundColor: mix(color.SurfaceVariant.Container, 78),
        borderColor: mix(color.Surface.ContainerLine, 85),
        boxShadow: neutralShadow,
        vars: {
          [neutralShadow]: 'inset 0 1px 0 rgb(255 255 255 / 45%), 0 1px 2px rgb(0 0 0 / 4%)',
        },
        selectors: {
          [inDarkTheme('&')]: {
            vars: {
              [neutralShadow]: 'inset 0 1px 0 rgb(255 255 255 / 8%), 0 1px 2px rgb(0 0 0 / 22%)',
            },
          },
          [hover]: { backgroundColor: color.SurfaceVariant.ContainerHover },
          [active]: { backgroundColor: color.SurfaceVariant.ContainerActive },
        },
      },
    },
    {
      variants: { tone: 'neutral', fill: 'Solid' },
      style: {
        backgroundColor: color.Surface.ContainerHover,
        borderColor: color.Surface.ContainerLine,
        selectors: { [hover]: { backgroundColor: color.Surface.ContainerActive } },
      },
    },
    {
      variants: { tone: 'primary', fill: 'Solid' },
      style: {
        backgroundColor: color.Primary.Main,
        borderColor: mix(color.Primary.Main, 85),
        color: color.Primary.OnMain,
        boxShadow: 'inset 0 1px 0 rgb(255 255 255 / 22%), 0 1px 3px rgb(0 0 0 / 16%)',
        selectors: {
          // Built-in accents have a consistent, near-black foreground.
          [inDarkTheme('&', BUILTIN_DARK_THEMES)]: { color: '#101018' },
          [hover]: { backgroundColor: color.Primary.MainHover },
          [active]: { backgroundColor: color.Primary.MainActive },
        },
      },
    },
    {
      variants: { tone: 'primary', fill: 'Soft' },
      style: {
        backgroundColor: color.Primary.Container,
        borderColor: color.Primary.ContainerLine,
        color: color.Primary.OnContainer,
        selectors: {
          [hover]: { backgroundColor: color.Primary.ContainerHover },
          [active]: { backgroundColor: color.Primary.ContainerActive },
        },
      },
    },
    {
      variants: { tone: 'critical', fill: 'Soft' },
      style: {
        backgroundColor: mix(color.Critical.Container, 86),
        borderColor: mix(color.Critical.ContainerLine, 72),
        color: color.Critical.OnContainer,
        selectors: { [hover]: { backgroundColor: color.Critical.ContainerHover } },
      },
    },
    {
      variants: { tone: 'critical', fill: 'Solid' },
      style: {
        backgroundColor: color.Critical.Main,
        color: color.Critical.OnMain,
        selectors: {
          [hover]: { backgroundColor: color.Critical.MainHover },
          [active]: { backgroundColor: color.Critical.MainActive },
          [inDarkTheme('&', BUILTIN_DARK_THEMES)]: { backgroundColor: '#A0273F', color: '#FFFFFF' },
          [inDarkTheme(hover, BUILTIN_DARK_THEMES)]: { backgroundColor: '#B12E49' },
          [inDarkTheme(active, BUILTIN_DARK_THEMES)]: { backgroundColor: '#871B33' },
        },
      },
    },
  ],
});
