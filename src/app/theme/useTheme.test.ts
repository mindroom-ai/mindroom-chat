import { createStore } from 'jotai';
import { describe, expect, it, vi } from 'vitest';
import { roundedRadii } from './config.css';
import type { ClientConfig } from '../config/useClientConfig';
import {
  DarkTheme,
  GreenTheme,
  LightTheme,
  ThemeKind,
  SilverTheme,
  THEMES,
  availableThemesAtom,
  deploymentThemesAtom,
  effectiveThemeSettings,
  resolveChosenTheme,
  resolveDeploymentThemes,
  withSystemTheme,
} from './useTheme';

describe('THEMES', () => {
  it('gives every theme the shared corner radii, which go on <body> beside folds config', () => {
    for (const theme of THEMES) {
      expect(theme.classNames).toContain(roundedRadii);
    }
  });

  it('keeps each theme its own ID, palette and code scheme classes', () => {
    for (const theme of THEMES) {
      expect(theme.classNames[0]).toBe(theme.id);
      expect(theme.classNames).toContain(theme.kind === 'dark' ? 'prism-dark' : 'prism-light');
    }
    expect(new Set(THEMES.map((theme) => theme.classNames[1])).size).toBe(THEMES.length);
  });
});

describe('resolveDeploymentThemes', () => {
  it('finds the theme config.json names, and nothing for another value', () => {
    expect(resolveDeploymentThemes({ defaultTheme: 'green' }).deploymentTheme).toBe(GreenTheme);
    expect(
      resolveDeploymentThemes({ defaultTheme: 'green-theme' }).deploymentTheme
    ).toBeUndefined();
    expect(
      resolveDeploymentThemes({ defaultTheme: 7 } as unknown as ClientConfig).deploymentTheme
    ).toBeUndefined();
    expect(resolveDeploymentThemes({}).deploymentTheme).toBeUndefined();
    expect(resolveDeploymentThemes(undefined).deploymentTheme).toBeUndefined();
  });
});

describe('effectiveThemeSettings', () => {
  const unpicked = { useSystemTheme: true };

  it('keeps the settings without a deployment default', () => {
    expect(effectiveThemeSettings(unpicked, undefined)).toBe(unpicked);
  });

  it('keeps an unset fixed pick on Light even when the system is dark', () => {
    const fixed = { useSystemTheme: false, themeId: undefined };
    const effective = effectiveThemeSettings(fixed, undefined);
    expect(effective).toBe(fixed);
    expect(resolveChosenTheme(effective, ThemeKind.Dark)).toBe(LightTheme);
  });

  it('follows the system when the fixed Custom pick disappears without a default', () => {
    const fixed = Object.freeze({ useSystemTheme: false, themeId: 'custom-theme' });
    const effective = effectiveThemeSettings(fixed, undefined);
    expect(effective.useSystemTheme).toBe(true);
    expect(resolveChosenTheme(effective, ThemeKind.Dark)).toBe(DarkTheme);
    expect(fixed).toEqual({ useSystemTheme: false, themeId: 'custom-theme' });
  });

  it('shows the default as the fixed theme until a theme is picked', () => {
    expect(effectiveThemeSettings(unpicked, GreenTheme)).toEqual({
      useSystemTheme: false,
      themeId: GreenTheme.id,
    });
  });

  it('keeps the picks and fills the unset fixed pick and the pick of its kind', () => {
    expect(
      effectiveThemeSettings({ useSystemTheme: true, lightThemeId: 'silver-theme' }, GreenTheme)
    ).toEqual({
      useSystemTheme: true,
      themeId: GreenTheme.id,
      lightThemeId: 'silver-theme',
      darkThemeId: GreenTheme.id,
    });
    expect(
      effectiveThemeSettings({ useSystemTheme: false, themeId: 'dark-theme' }, SilverTheme)
    ).toEqual({ useSystemTheme: false, themeId: 'dark-theme', lightThemeId: SilverTheme.id });
  });
});

describe('withSystemTheme', () => {
  const dark = resolveDeploymentThemes({ defaultTheme: 'dark' });

  it('turned on, makes the deployment theme the pick of its kind when none is stored', () => {
    expect(withSystemTheme({ useSystemTheme: false }, dark, true)).toEqual({
      useSystemTheme: true,
      darkThemeId: DarkTheme.id,
    });
  });

  it('turned on, keeps a stored pick of the deployment theme kind', () => {
    expect(
      withSystemTheme({ useSystemTheme: false, darkThemeId: 'green-theme' }, dark, true)
    ).toEqual({ useSystemTheme: true, darkThemeId: 'green-theme' });
  });

  it('turned off, replaces a missing fixed pick with the deployment default', () => {
    const saved = { useSystemTheme: true, themeId: 'custom-theme' };
    expect(
      withSystemTheme(saved, resolveDeploymentThemes({ defaultTheme: 'green' }), false)
    ).toEqual({
      useSystemTheme: false,
      themeId: GreenTheme.id,
    });
  });

  it('turned off, or without a deployment theme, changes only the switch', () => {
    expect(withSystemTheme({ useSystemTheme: true }, dark, false)).toEqual({
      useSystemTheme: false,
    });
    expect(
      withSystemTheme({ useSystemTheme: false }, resolveDeploymentThemes(undefined), true)
    ).toEqual({
      useSystemTheme: true,
    });
  });
});

describe('the configured theme', () => {
  const config = (dark: boolean): ClientConfig => ({
    defaultTheme: 'custom',
    customTheme: { dark, fonts: { mono: 'Menlo' } },
  });
  const light = resolveDeploymentThemes(config(false));
  const dark = resolveDeploymentThemes(config(true));

  it('inserts at the end of its kind without touching the built-in catalog', () => {
    const store = createStore();
    expect(store.get(availableThemesAtom)).toBe(THEMES);
    store.set(deploymentThemesAtom, light);
    expect(store.get(availableThemesAtom)).toEqual([
      ...THEMES.filter((theme) => theme.kind === 'light'),
      light.customTheme,
      ...THEMES.filter((theme) => theme.kind === 'dark'),
    ]);
    store.set(deploymentThemesAtom, dark);
    expect(store.get(availableThemesAtom)).toEqual([...THEMES, dark.customTheme]);
    store.set(deploymentThemesAtom, resolveDeploymentThemes(undefined));
    expect(store.get(availableThemesAtom)).toBe(THEMES);
    expect(THEMES).toHaveLength(23);
  });

  it('reuses the checked configuration and warns only once for an unavailable custom default', () => {
    const good = config(false);
    const themes = resolveDeploymentThemes(good);
    expect(themes.deploymentTheme).toBe(themes.customTheme);
    expect(resolveDeploymentThemes(good)).toBe(themes);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const bad = { defaultTheme: 'custom', customTheme: {} };
      expect(resolveDeploymentThemes(bad).deploymentTheme).toBeUndefined();
      expect(resolveDeploymentThemes(bad).customTheme).toBeUndefined();
      expect(warn.mock.calls).toEqual([
        ['[theme] customTheme has no valid palette or font overrides; ignoring it.'],
        ['[theme] defaultTheme is "custom" without a valid customTheme; ignoring it.'],
      ]);
    } finally {
      warn.mockRestore();
    }
  });

  it('honors the system switch when the stored Custom pick no longer fits its slot', () => {
    const saved = Object.freeze({ useSystemTheme: true, darkThemeId: 'custom-theme' });
    expect(effectiveThemeSettings(saved, undefined, dark.customTheme)).toBe(saved);

    const afterFlip = effectiveThemeSettings(saved, light.deploymentTheme, light.customTheme);
    expect(afterFlip).toMatchObject({ useSystemTheme: true, lightThemeId: 'custom-theme' });
    expect(afterFlip.darkThemeId).toBeUndefined();
    expect(resolveChosenTheme(afterFlip, 'dark', light.customTheme)).toBe(DarkTheme);
    expect(resolveChosenTheme(afterFlip, 'light', light.customTheme)).toBe(light.customTheme);
    expect(saved.darkThemeId).toBe('custom-theme');
  });

  it('fills the default slot on a system switch only when the stored pick is unavailable for it', () => {
    const saved = { useSystemTheme: false, darkThemeId: 'custom-theme' };
    expect(
      withSystemTheme(saved, { ...light, deploymentTheme: GreenTheme }, true).darkThemeId
    ).toBe(GreenTheme.id);
    expect(withSystemTheme(saved, { ...dark, deploymentTheme: GreenTheme }, true).darkThemeId).toBe(
      'custom-theme'
    );
  });
});
