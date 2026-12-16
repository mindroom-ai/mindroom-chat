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

// Read the actual rules and resolved palette values, not a second table of expected colors.
const rules = new Map<string, StyleRule>();
let themeClasses: typeof import('./colors.css').themeClasses;
let buttonClass: typeof import('../ui/kit/Button.css').Button;
let pillClass: string;
let tagHueVar: string;

beforeAll(async () => {
  setAdapter({
    ...mockAdapter,
    appendCss(css) {
      if (css.type === 'global' || css.type === 'local') rules.set(css.selector, css.rule);
    },
  });
  try {
    ({ themeClasses } = await import('./colors.css'));
    ({ Button: buttonClass } = await import('../ui/kit/Button.css'));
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

it.each(['primary', 'critical'] as const)(
  'keeps Dark Custom solid %s buttons on the palette',
  (tone) => {
    const { Main, MainHover, MainActive, OnMain } =
      tone === 'primary' ? color.Primary : color.Critical;
    const solid = solidButton(tone, OnMain);
    expect(solid.backgroundColor).toBe(Main);
    expect(solid.selectors?.['&:not(:disabled):hover']?.backgroundColor).toBe(MainHover);
    expect(solid.selectors?.['&:not(:disabled):active']?.backgroundColor).toBe(MainActive);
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
        const fill =
          dark?.backgroundColor ??
          (state ? solid.selectors?.[selector]?.backgroundColor : solid.backgroundColor);
        if (typeof foreground !== 'string' || typeof fill !== 'string')
          throw new Error(`Missing ${tone} colors`);
        contrast(resolve(foreground), resolve(fill), `${name} ${tone} ${state || 'rest'}`);
      }
    }
  );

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

it.each(['light', 'dark'] as const)(
  'keeps any workspace accent readable in %s conversations',
  async (kind) => {
    const { THEMES, resolveAppTheme, resolveDeploymentThemes } = await import('./useTheme');
    const { readingSurfaces, themePalettes } = await import('./colors.css');
    const deployment = resolveDeploymentThemes({
      customTheme: { palette: { Primary: { Main: '#777' } } },
    });
    for (const workspace of [...THEMES, deployment.customTheme!]) {
      const reading = resolveAppTheme(
        { ...DEFAULT_SETTINGS, conversationAppearance: kind },
        deployment,
        kind,
        workspace.id
      );
      expect(reading.kind).toBe(kind);
      expect(reading.workspace ?? reading).toBe(workspace);
      const palette = reading.themePalette ?? themePalettes[kind];
      expect(palette.surface).toBe(themePalettes[kind].surface);
      for (const group of readingSurfaces[kind]) {
        for (const surface of [group.Container, group.ContainerHover, group.ContainerActive]) {
          contrast(palette.primary, surface, workspace.name);
        }
      }
      contrast(palette.onPrimary, palette.primary, workspace.name);
      contrast(palette.onPrimary, palette.primaryHover, workspace.name);
    }
  }
);
