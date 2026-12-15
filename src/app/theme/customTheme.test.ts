import { color } from 'folds';
import { describe, expect, it, vi } from 'vitest';
import type { ClientConfig } from '../config/useClientConfig';
import { palettesByName, themeClasses, themePalettes } from './colors.css';
import { roundedRadii } from './config.css';
import { resolveCustomTheme } from './customTheme';

const resolve = (customTheme: unknown, warn = vi.fn<(message: string) => void>()) =>
  resolveCustomTheme({ customTheme } as ClientConfig, warn);

const invalidFields = (warn: ReturnType<typeof vi.fn<(message: string) => void>>) =>
  warn.mock.calls.map(([message]) => /customTheme[.\w]*/.exec(message)?.[0]);

describe('resolveCustomTheme', () => {
  it.each(['light', 'dark'] as const)(
    'matches every Folds token in the %s base palette',
    (kind) => {
      const base = palettesByName[kind];
      const groups = Object.keys(color) as (keyof typeof color)[];
      expect(Object.keys(base).sort()).toEqual([...groups].sort());
      for (const group of groups) {
        expect(Object.keys(base[group]).sort()).toEqual(Object.keys(color[group]).sort());
      }
    }
  );

  it('can override all 68 Folds tokens', () => {
    const groups = Object.entries(color);
    const palette = Object.fromEntries(
      groups.map(([group, tokens]) => [
        group,
        Object.fromEntries(Object.keys(tokens).map((token) => [token, '#123'])),
      ])
    );
    const expected = groups.flatMap(([, tokens]) =>
      Object.values<string>(tokens).map((ref) => [ref.slice(4, -1), '#112233'] as const)
    );
    expect(expected).toHaveLength(68);
    expect(new Map(resolve({ palette })?.paletteOverrides)).toEqual(new Map(expected));
  });

  it('merges only valid fields onto the selected base and snapshots its SDK colors', () => {
    const warn = vi.fn<(message: string) => void>();
    const theme = resolve(
      {
        dark: true,
        palette: {
          Background: { Container: '  #aBc  ' },
          Primary: { Main: '#ab012c', OnMain: '#0123' },
        },
        fonts: { body: ` '游ゴシック' ,Avenir Next, sans-serif `, mono: ' Menlo , monospace ' },
      },
      warn
    );
    expect(theme).toMatchObject({
      name: 'custom',
      id: 'custom-theme',
      kind: 'dark',
      classNames: ['custom-theme', themeClasses.dark, 'prism-dark', roundedRadii],
      pageColor: '#AABBCC',
      themePalette: { ...themePalettes.dark, background: '#AABBCC', primary: '#AB012C' },
      fonts: { body: "'游ゴシック', Avenir Next, sans-serif", mono: 'Menlo, monospace' },
    });
    expect(Object.isFrozen(theme?.themePalette)).toBe(true);
    expect(theme?.paletteOverrides).toHaveLength(2);
    expect(palettesByName.dark.Primary.Main).toBe(themePalettes.dark.primary);
    expect(invalidFields(warn)).toEqual(['customTheme.palette.Primary.OnMain']);
  });

  it('uses a built-in base, including its chrome and all unmodified colors', () => {
    const warn = vi.fn<(message: string) => void>();
    expect(
      resolve({ base: 'nord', label: '  Polar Night  ', fonts: { mono: 'Menlo' } }, warn)
    ).toMatchObject({
      kind: 'dark',
      label: 'Polar Night',
      pageColor: palettesByName.nord.Background.Container,
      classNames: ['custom-theme', themeClasses.nord, 'prism-dark', roundedRadii],
      themePalette: themePalettes.nord,
    });
    expect(warn).not.toHaveBeenCalled();
  });

  it.each([false, 'dark'])('keeps a valid base kind and warns when dark is %j', (dark) => {
    const warn = vi.fn<(message: string) => void>();
    expect(resolve({ base: 'nord', dark, fonts: { mono: 'Menlo' } }, warn)).toMatchObject({
      kind: 'dark',
      themePalette: themePalettes.nord,
    });
    expect(warn).toHaveBeenCalledExactlyOnceWith(
      expect.stringMatching(/customTheme\.dark .*base "nord"/)
    );
  });

  it.each(['toString', 'custom', 'unknown', 12])(
    'falls back to the dark flag for invalid base %j',
    (base) => {
      const warn = vi.fn<(message: string) => void>();
      expect(resolve({ base, dark: true, fonts: { mono: 'Menlo' } }, warn)).toMatchObject({
        kind: 'dark',
        themePalette: themePalettes.dark,
      });
      expect(invalidFields(warn)).toEqual(['customTheme.base']);
    }
  );

  it.each([' ', '\nTitle', 'Two\u2028Lines', 12])(
    'ignores invalid labels without discarding overrides: %j',
    (label) => {
      const warn = vi.fn<(message: string) => void>();
      const theme = resolve({ label, fonts: { mono: 'Menlo' } }, warn);
      expect(theme?.fonts?.mono).toBe('Menlo');
      expect(theme?.label).toBeUndefined();
      expect(invalidFields(warn)).toEqual(['customTheme.label']);
    }
  );

  it('rejects unknown and prototype keys at every level without losing valid siblings', () => {
    const warn = vi.fn<(message: string) => void>();
    const input: unknown = JSON.parse(`{
      "__proto__": {}, "base": "constructor", "dark": "true",
      "palette": { "__proto__": {}, "constructor": {}, "toString": {}, "Surface": [],
        "Primary": { "constructor": "#000", "__proto__": "#000", "Bogus": 5, "Main": "#345" } },
      "fonts": { "toString": "serif", "mono": 5 }
    }`);
    expect(resolve(input, warn)).toMatchObject({
      kind: 'light',
      themePalette: { primary: '#334455' },
    });
    expect(invalidFields(warn)).toEqual([
      'customTheme.__proto__',
      'customTheme.base',
      'customTheme.dark',
      'customTheme.palette.__proto__',
      'customTheme.palette.constructor',
      'customTheme.palette.toString',
      'customTheme.palette.Surface',
      'customTheme.palette.Primary.constructor',
      'customTheme.palette.Primary.__proto__',
      'customTheme.palette.Primary.Bogus',
      'customTheme.fonts.toString',
      'customTheme.fonts.mono',
    ]);
  });

  it('offers fonts-only themes, but not absent, malformed, or no-op configurations', () => {
    const warn = vi.fn();
    expect(resolveCustomTheme(undefined, warn)).toBeUndefined();
    expect(resolve(undefined, warn)).toBeUndefined();
    expect(warn).not.toHaveBeenCalled();
    expect(resolve({ fonts: { mono: 'monospace' } }, warn)).toMatchObject({
      kind: 'light',
      themePalette: themePalettes.light,
      paletteOverrides: [],
    });
    for (const input of [
      null,
      [],
      new Date(),
      Object.create({ fonts: { body: 'serif' } }),
      {},
      { dark: true },
      { base: 'nord', label: 'Only a name' },
    ]) {
      expect(resolve(input, warn)).toBeUndefined();
    }
    expect(warn).toHaveBeenCalledTimes(7);
  });

  it.each([
    '#1234',
    '#abcdef90',
    'rgb(0, 255, 99)',
    'rgba(0, 255, 99, 1)',
    'rgb(0 255 99 / 100%)',
    'rgba(0 255 99 / .25)',
  ])('accepts %s for Other, never for an opaque token', (value) => {
    const theme = resolve({
      palette: { Other: { FocusRing: value }, Surface: { Container: value } },
    });
    expect(theme?.paletteOverrides).toEqual([
      [color.Other.FocusRing.slice(4, -1), value.startsWith('#') ? value.toUpperCase() : value],
    ]);
  });

  it.each([
    'rgb(0 256 99)',
    'rgba(0, 0, 0, 1.01)',
    'rgb(0 0 0 / 100.1%)',
    'rgba(0, 0, -1, 1)',
    'rgb(0 0 0 / -1%)',
    'rgb(1.5 1 1)',
    'rgb(0, 0, 0 / 0.5)',
    'rgb(0 0 0 /)',
    'rgb(0 0 0) ; background: red',
    'var(--token)',
    'url(example)',
    'color-mix(in srgb, red, blue)',
    '{ red }',
    42,
  ])('refuses unsupported or out-of-range colors: %s', (value) => {
    expect(resolve({ palette: { Other: { Overlay: value } } })).toBeUndefined();
  });

  it.each([
    "'3270', monospace",
    '-apple-system, BlinkMacSystemFont, sans-serif',
    'Segoe UI, sans-serif',
    'ui-monospace, SFMono-Regular, Menlo, monospace',
    '-apple-system, BlinkMacSystemFont, Segoe UI, sans-serif',
  ])('accepts valid CSS family identifiers or quoted names: %s', (body) => {
    expect(resolve({ fonts: { body } })?.fonts?.body).toBe(body);
  });

  it('uses the browser grammar check on the normalized stack when available', () => {
    const supports = vi.fn(() => false);
    vi.stubGlobal('CSS', { supports });
    try {
      expect(resolve({ fonts: { body: 'Arial,sans-serif' } })).toBeUndefined();
      expect(supports).toHaveBeenCalledExactlyOnceWith('font-family', 'Arial, sans-serif');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it.each([
    '',
    'Menlo,, monospace',
    '3270, monospace',
    '-3, monospace',
    '--foo, sans-serif',
    '-, monospace',
    'Font 3270, monospace',
    'monospace Menlo',
    'sans-serif Arial',
    'UI-Rounded Display',
    'default Sans',
    'Arial INHERIT',
    'Menlo, Revert-Layer',
    'NONE',
    'initial',
    'Menlo\nNext',
    '"A; B"',
    '"A, B"',
    '"A\\ B"',
    '"A\'B"',
    'A/B',
    'url(foo)',
    'var(--foo)',
    'a'.repeat(241),
  ])('refuses invalid font stacks: %j', (body) => {
    const warn = vi.fn<(message: string) => void>();
    expect(resolve({ fonts: { body, mono: 'monospace' } }, warn)?.fonts).toEqual({
      mono: 'monospace',
    });
    expect(invalidFields(warn)).toEqual(['customTheme.fonts.body']);
  });
});
