import { mockAdapter, removeAdapter, setAdapter } from '@vanilla-extract/css/adapter';
import { type StyleRule } from '@vanilla-extract/css';
import chroma from 'chroma-js';
import { color } from 'folds';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  ALL_THEME_NAMES,
  BUILTIN_DARK_THEMES,
  CUSTOM_THEME_ID,
  DARK_THEME_NAMES,
  inDarkTheme,
} from '../preferences/themeNames';
import { DEFAULT_SETTINGS } from '../preferences/settings';
import { themePaletteField } from './themePalette';

// Read the actual rules and resolved palette values, not a second table of expected colors.
const rules = new Map<string, StyleRule>();
let themeClasses: typeof import('./colors.css').themeClasses;
let readingPalettes: typeof import('./colors.css').readingPalettes;
let buttonClass: typeof import('../ui/kit/Button.css').Button;
let choices: typeof import('../ui/kit/Choices.css');
let usernameClass: typeof import('../messages/layout/layout.css').Username;
let pillClass: string;
let broadWarningClass: string;
let tagHueVar: string;

beforeAll(async () => {
  setAdapter({
    ...mockAdapter,
    appendCss(css) {
      if (css.type === 'global' || css.type === 'local') rules.set(css.selector, css.rule);
    },
  });
  try {
    ({ themeClasses, readingPalettes } = await import('./colors.css'));
    ({ Button: buttonClass } = await import('../ui/kit/Button.css'));
    choices = await import('../ui/kit/Choices.css');
    ({ BroadWarning: broadWarningClass } = await import('../approvals/ThreadApprovals.css'));
    ({ Username: usernameClass } = await import('../messages/layout/layout.css'));
    ({ PillTag: pillClass, TAG_HUE: tagHueVar } =
      await import('../threads/tags/ThreadTagPill.css'));
  } finally {
    removeAdapter();
  }
});

const isDark = (name: string) => DARK_THEME_NAMES.some((dark) => dark === name);
const contrast = (text: string, background: string, context: string) => {
  expect(chroma.contrast(text, background), context).toBeGreaterThanOrEqual(4.5);
};
const neutralGroups = [color.Background, color.Surface, color.SurfaceVariant];

const solidButton = (tone: 'primary' | 'critical', onMain: string) => {
  const solid = buttonClass({ tone, fill: 'Solid' })
    .split(' ')
    .map((cls) => rules.get(cls))
    .find((rule) => rule?.color === onMain);
  if (!solid) throw new Error(`Missing solid ${tone} recipe`);
  return solid;
};

const buttonFill = (paint: StyleRule | undefined, dark?: StyleRule): string => {
  const ref = dark?.backgroundColor ?? paint?.backgroundColor;
  if (typeof ref !== 'string' || !ref.startsWith('var(--') || !ref.endsWith(')')) {
    throw new Error('Missing solid button fill reference');
  }
  const name = ref.slice(4, -1);
  const fill = dark?.vars?.[ref] ?? dark?.vars?.[name] ?? paint?.vars?.[ref] ?? paint?.vars?.[name];
  if (typeof fill !== 'string') throw new Error(`Missing solid button value for ${ref}`);
  return fill;
};

it.each(['primary', 'critical'] as const)(
  'keeps Dark Custom solid %s buttons on the palette',
  (tone) => {
    const { Main, MainHover, MainActive, OnMain } =
      tone === 'primary' ? color.Primary : color.Critical;
    const solid = solidButton(tone, OnMain);
    expect(buttonFill(solid)).toBe(Main);
    expect(buttonFill(solid.selectors?.['&:not(:disabled):hover'])).toBe(MainHover);
    expect(buttonFill(solid.selectors?.['&:not(:disabled):active'])).toBe(MainActive);
    expect(
      Object.keys(solid.selectors ?? {}).some((selector) =>
        selector.startsWith(`.${CUSTOM_THEME_ID}`)
      )
    ).toBe(false);
  }
);

describe.each(ALL_THEME_NAMES)('%s Quiet Glass contrast', (name) => {
  const resolve = (value: string) => {
    const selector = themeClasses[name];
    const vars = (rules.get(selector) ?? rules.get(`.${selector}`))?.vars;
    if (!vars) throw new Error(`Missing ${name} theme rule`);
    return vars[value] ?? vars[value.slice(4, -1)] ?? value;
  };

  it.each(['primary', 'critical'] as const)(
    'keeps %s text and all solid button states readable',
    (tone) => {
      const accent = tone === 'primary' ? color.Primary : color.Critical;
      for (const { Container } of neutralGroups) {
        contrast(resolve(accent.Main), resolve(Container), `${name} ${Container}`);
      }
      const solid = solidButton(tone, accent.OnMain);
      for (const state of ['', ':not(:disabled):hover', ':not(:disabled):active']) {
        const selector = `&${state}`;
        const dark = isDark(name)
          ? solid.selectors?.[inDarkTheme(selector, BUILTIN_DARK_THEMES)]
          : undefined;
        const foreground = isDark(name)
          ? (solid.selectors?.[inDarkTheme('&', BUILTIN_DARK_THEMES)]?.color ?? solid.color)
          : solid.color;
        const fill = buttonFill(state ? solid.selectors?.[selector] : solid, dark);
        if (typeof foreground !== 'string') throw new Error(`Missing ${tone} foreground`);
        contrast(resolve(foreground), resolve(fill), `${name} ${tone} ${state || 'rest'}`);
      }
    }
  );

  it('keeps the broad approval warning readable on neutral surfaces', () => {
    const ink = rules.get(broadWarningClass)?.color;
    if (typeof ink !== 'string') throw new Error('Missing broad approval warning ink');
    for (const { Container } of neutralGroups) {
      contrast(resolve(ink), resolve(Container), `${name} broad approval warning on ${Container}`);
    }
  });

  it.each(['Primary', 'Critical'] as const)('keeps the %s checkbox mark legible', (tone) => {
    const variants = rules.get(choices[tone])?.vars;
    const paint = choices.Checkbox.split(' ')
      .map((cls) => rules.get(cls)?.['@media']?.['(forced-colors: none)']?.selectors)
      .find(Boolean);
    const fill = paint?.['&:is(:checked, :indeterminate)']?.backgroundColor;
    const mark = paint?.['&:is(:checked, :indeterminate)::before']?.backgroundColor;
    if (typeof fill !== 'string' || typeof mark !== 'string')
      throw new Error('Missing checkbox paint');
    expect(fill).toBe(choices.accent);
    expect(mark).toBe(choices.onAccent);
    const foreground = variants?.[mark] ?? variants?.[mark.slice(4, -1)];
    const background = variants?.[fill] ?? variants?.[fill.slice(4, -1)];
    if (!foreground || !background) throw new Error(`Missing ${tone} checkbox colors`);
    expect(chroma.contrast(resolve(foreground), resolve(background))).toBeGreaterThanOrEqual(3);
  });

  if (isDark(name)) {
    it('keeps all 360 translucent tag hues readable over neutral surfaces', () => {
      const pill = rules.get(pillClass)?.selectors?.[inDarkTheme('&')];
      const { color: foreground, backgroundColor: fill } = pill ?? {};
      if (typeof foreground !== 'string' || typeof fill !== 'string')
        throw new Error('Missing dark pill colors');
      const painted = neutralGroups.flatMap(({ Container, ContainerHover, ContainerActive }) =>
        [Container, ContainerHover, ContainerActive].map((token) => chroma(resolve(token)))
      );
      // Alpha compositing an HSL chip over the surface takes place in sRGB, before WCAG luminance.
      let worst = Infinity;
      for (const hue of Array.from({ length: 360 }, (_, index) => index)) {
        const fg = chroma(foreground.replace(`var(${tagHueVar})`, String(hue)));
        const bg = chroma(fill.replace(`var(${tagHueVar})`, String(hue)));
        for (const surface of painted) {
          const composite = chroma.mix(surface, bg, bg.alpha(), 'rgb');
          worst = Math.min(worst, chroma.contrast(fg, composite));
        }
      }
      expect(worst, name).toBeGreaterThanOrEqual(4.5);
    });
  }
});

it.each([
  [
    'light',
    [
      ['#F8F8F8', '#EDEDEE', '#E1E1E1', '#E4E4E4', '#1D1C1D'],
      ['#FFFFFF', '#F4F4F4', '#E7E7E7', '#EAEAEA', '#1D1C1D'],
      ['#EAEAEA', '#E0E0E0', '#D5D5D5', '#D8D8D8', '#1D1C1D'],
    ],
  ],
  [
    'dark',
    [
      ['#1A1D21', '#2B2E32', '#424548', '#373A3E', '#F8F8F8'],
      ['#1A1D21', '#2B2E32', '#424548', '#373A3E', '#F8F8F8'],
      ['#212428', '#323538', '#484A4E', '#3C3F43', '#F8F8F8'],
    ],
  ],
] as const)(
  'uses Slack neutrals with readable workspace accents in %s conversations',
  async (kind, expected) => {
    const { THEMES, resolveAppTheme, resolveDeploymentThemes } = await import('./useTheme');
    const deployment = resolveDeploymentThemes({
      customTheme: { palette: { Primary: { Main: '#777' } } },
    });
    const groups = ['Background', 'Surface', 'SurfaceVariant'] as const;
    const tokens = [
      'Container',
      'ContainerHover',
      'ContainerActive',
      'ContainerLine',
      'OnContainer',
    ] as const;
    for (const workspace of [...THEMES, deployment.customTheme!]) {
      const reading = resolveAppTheme(
        { ...DEFAULT_SETTINGS, applyThemeToConversations: false, conversationAppearance: kind },
        deployment,
        kind,
        workspace.id
      );
      expect(reading.kind).toBe(kind);
      expect(reading.workspace).toBe(workspace);
      expect(reading.pageColor).toBe(expected[0][0]);
      expect(reading.classNames).toContain(themeClasses[kind]);
      const readingClass = readingPalettes[kind].className;
      expect(reading.classNames).toContain(readingClass);
      const baseClass = themeClasses[kind];
      const palette = reading.themePalette;
      const base = (rules.get(baseClass) ?? rules.get(`.${baseClass}`))?.vars;
      const overlay = rules.get(readingClass)?.selectors?.['body&']?.vars;
      if (!palette || !base || !overlay) throw new Error(`Missing ${kind} conversation palette`);
      for (const [ref, value] of Object.entries(overlay)) expect(value, ref).not.toBe(base[ref]);
      const vars = { ...base, ...overlay };
      const overrides = Object.fromEntries(reading.paletteOverrides ?? []);
      const resolve = (ref: string) => {
        const name = ref.slice(4, -1);
        return overrides[name] ?? vars[ref] ?? vars[name] ?? '';
      };
      // Jump highlights, resting rows, hover and selected rows/cards all carry foreground text.
      const conversationFills = [resolve(color.Primary.Container)];

      for (const [index, name] of groups.entries()) {
        const shades = tokens.map((token) => {
          const value = resolve(color[name][token]);
          const field = themePaletteField(name, token);
          if (field) expect(palette[field]).toBe(value);
          return value;
        });
        expect(shades, name).toEqual(expected[index]);
        for (const surface of shades.slice(0, 3)) {
          conversationFills.push(surface);
          contrast(resolve(color[name].OnContainer), surface, `${kind} ${name} text`);
        }
      }
      for (const name of ['Primary', 'Secondary', 'Critical', 'Success', 'Warning'] as const) {
        const tone = color[name];
        for (const token of ['Main', 'MainHover', 'MainActive', 'MainLine'] as const) {
          const ink = resolve(tone[token]);
          for (const fill of conversationFills) {
            contrast(ink, fill, `${kind} ${workspace.name} ${name}.${token} on ${fill}`);
          }
          if (token !== 'MainLine') contrast(resolve(tone.OnMain), ink, `${kind} ${name}.OnMain`);
        }
        for (const token of ['Container', 'ContainerHover', 'ContainerActive'] as const) {
          contrast(resolve(tone.OnContainer), resolve(tone[token]), `${kind} ${name}.${token}`);
        }
      }

      // MessageBase paints hover, selection and jump highlights; BubbleContent overlays its own fill.
      const senderBackgrounds = [
        color.Surface.Container,
        color.Surface.ContainerHover,
        color.Surface.ContainerActive,
        color.Primary.Container,
        color.SurfaceVariant.Container,
      ];
      const darkSelector = inDarkTheme('&');
      const splitSelector = `body.${readingPalettes[kind].className} &:not(:where([data-workspace-theme] *))`;
      for (const tone of ['lead', 'moderator', 'member'] as const) {
        const rule = usernameClass({ tone })
          .split(' ')
          .map((cls) => rules.get(cls))
          .find((style) => style?.selectors?.[darkSelector]);
        const foreground =
          rule?.selectors?.[splitSelector]?.color ??
          (kind === 'dark' ? rule?.selectors?.[darkSelector]?.color : rule?.color);
        if (typeof foreground !== 'string') throw new Error(`Missing ${tone} name color`);
        for (const background of senderBackgrounds) {
          contrast(foreground, resolve(background), `${kind} ${tone} name on ${background}`);
        }
      }
    }
  }
);
