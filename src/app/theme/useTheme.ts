import { createContext, useContext, useEffect, useMemo, useState } from 'react';
import { atom, useAtomValue } from 'jotai';
import { type Settings, settingsAtom } from '../preferences/settings';
import { readCachedClientConfig } from '../config/ClientConfigLoader';
import type { ClientConfig } from '../config/useClientConfig';
import {
  CUSTOM_THEME_NAME,
  DARK_THEME_NAMES,
  LIGHT_THEME_NAMES,
  type AppThemeName,
  type ThemeName,
} from '../preferences/themeNames';
import { pageColors, themeClasses } from './colors.css';
import { roundedRadii } from './config.css';
import { deploymentCustomTheme } from './customTheme';
import type { ThemePalette } from './themePalette';

/** Whether a theme is a light or a dark one; picks the system default and the code colors. */
export const ThemeKind = {
  Dark: 'dark',
  Light: 'light',
} as const;
export type ThemeKind = (typeof ThemeKind)[keyof typeof ThemeKind];

export interface Theme {
  name: AppThemeName;
  id: string;
  kind: ThemeKind;
  /** The colour the document shows behind the app: the palette's Background.Container. */
  pageColor: string;
  /**
   * Classes for `<body>`: the theme ID, its palette, the code highlighting scheme, and the corner
   * radii every theme shares.
   */
  classNames: string[];
  paletteOverrides?: ReadonlyArray<readonly [string, string]>;
  themePalette?: ThemePalette;
  primaryColor?: string;
  fonts?: { readonly body?: string; readonly mono?: string };
}

/** Builds the theme `<name>-theme` on top of its palette class and page colour from `colors.css`. */
const defineTheme = (name: ThemeName, kind: ThemeKind): Theme => {
  const id = `${name}-theme`;
  const prismScheme = kind === ThemeKind.Dark ? 'prism-dark' : 'prism-light';
  return {
    name,
    id,
    kind,
    pageColor: pageColors[name],
    classNames: [id, themeClasses[name], prismScheme, roundedRadii],
  };
};

/** Every theme, in the order Settings offers them: the light ones, then the dark ones. */
export const THEMES = Object.freeze([
  ...LIGHT_THEME_NAMES.map((name) => defineTheme(name, ThemeKind.Light)),
  ...DARK_THEME_NAMES.map((name) => defineTheme(name, ThemeKind.Dark)),
]);

const themesByName = Object.fromEntries(THEMES.map((theme) => [theme.name, theme])) as Record<
  ThemeName,
  Theme
>;

export const LightTheme = themesByName.light;
export const SilverTheme = themesByName.silver;
export const DarkTheme = themesByName.dark;
export const MidnightTheme = themesByName.midnight;
export const GreenTheme = themesByName.green;

export const getThemeById = (
  themeId: string | undefined,
  customTheme?: Theme
): Theme | undefined =>
  customTheme?.id === themeId ? customTheme : THEMES.find((theme) => theme.id === themeId);

type DeploymentThemes = { customTheme: Theme | undefined; deploymentTheme: Theme | undefined };
const noDeploymentThemes: DeploymentThemes = { customTheme: undefined, deploymentTheme: undefined };
const checked = new WeakMap<ClientConfig, DeploymentThemes>();

export const resolveDeploymentThemes = (config: ClientConfig | undefined): DeploymentThemes => {
  if (!config) return noDeploymentThemes;
  const cached = checked.get(config);
  if (cached) return cached;
  const customTheme = deploymentCustomTheme(config);
  const name: unknown = config.defaultTheme;
  if (name === CUSTOM_THEME_NAME && !customTheme) {
    console.warn('[theme] defaultTheme is "custom" without a valid customTheme; ignoring it.');
  }
  const deploymentTheme =
    typeof name === 'string' ? getThemeById(`${name}-theme`, customTheme) : undefined;
  const themes = { customTheme, deploymentTheme };
  checked.set(config, themes);
  return themes;
};

/** The theme `config.json` names as `defaultTheme`, if there is one. */
export const deploymentDefaultTheme = (config: ClientConfig | undefined): Theme | undefined =>
  resolveDeploymentThemes(config).deploymentTheme;

type ThemeSettings = Pick<Settings, 'useSystemTheme' | 'themeId' | 'lightThemeId' | 'darkThemeId'>;

const themeOfKind = (
  id: string | undefined,
  kind: ThemeKind,
  customTheme?: Theme
): Theme | undefined => {
  const theme = getThemeById(id, customTheme);
  return theme?.kind === kind ? theme : undefined;
};

// Unavailable picks aren't applied, but still record the user's intent in the stored settings.
const validPicks = <T extends ThemeSettings>(settings: T, customTheme?: Theme): T => {
  const themeId = getThemeById(settings.themeId, customTheme)?.id;
  const lightThemeId = themeOfKind(settings.lightThemeId, ThemeKind.Light, customTheme)?.id;
  const darkThemeId = themeOfKind(settings.darkThemeId, ThemeKind.Dark, customTheme)?.id;
  return themeId === settings.themeId &&
    lightThemeId === settings.lightThemeId &&
    darkThemeId === settings.darkThemeId
    ? settings
    : { ...settings, themeId, lightThemeId, darkThemeId };
};

/**
 * The theme settings in effect under the deployment's default theme. Without a theme pick (no
 * fixed, light or dark theme stored) it is the fixed theme, whatever the system's preference: the
 * stored `useSystemTheme` is no choice, as every write of the settings stores it. With a pick, it
 * stands in for the unset fixed pick and for the unset pick of its own kind.
 */
export const effectiveThemeSettings = <T extends ThemeSettings>(
  settings: T,
  deploymentTheme: Theme | undefined,
  customTheme?: Theme
): T => {
  const hasStoredPick = Boolean(settings.themeId || settings.lightThemeId || settings.darkThemeId);
  const valid = validPicks(settings, customTheme);
  if (!deploymentTheme) {
    // A removed fixed theme follows the system; an unset fixed pick still uses Light.
    return !settings.useSystemTheme && settings.themeId && !valid.themeId
      ? { ...valid, useSystemTheme: true }
      : valid;
  }
  if (!hasStoredPick) {
    return { ...valid, useSystemTheme: false, themeId: deploymentTheme.id };
  }
  const kindPick = deploymentTheme.kind === ThemeKind.Dark ? 'darkThemeId' : 'lightThemeId';
  return {
    ...valid,
    themeId: valid.themeId ?? deploymentTheme.id,
    [kindPick]: valid[kindPick] ?? deploymentTheme.id,
  };
};

// Start with a single cached snapshot until the app shell supplies the fresh one.
const liveDeploymentThemesAtom = atom<DeploymentThemes | undefined>(undefined);
export const deploymentThemesAtom = atom(
  (get) => get(liveDeploymentThemesAtom) ?? resolveDeploymentThemes(readCachedClientConfig()),
  (_get, set, themes: DeploymentThemes) => set(liveDeploymentThemesAtom, themes)
);

export const deploymentThemeAtom = atom((get) => get(deploymentThemesAtom).deploymentTheme);
export const customThemeAtom = atom((get) => get(deploymentThemesAtom).customTheme);

export const availableThemesAtom = atom((get) => {
  const customTheme = get(customThemeAtom);
  if (!customTheme) return THEMES;
  const end = customTheme.kind === ThemeKind.Light ? LIGHT_THEME_NAMES.length : THEMES.length;
  return [...THEMES.slice(0, end), customTheme, ...THEMES.slice(end)];
});

/** The settings with the theme settings in effect (`effectiveThemeSettings`). */
export const themeSettingsAtom = atom((get) => {
  const { deploymentTheme, customTheme } = get(deploymentThemesAtom);
  return effectiveThemeSettings(get(settingsAtom), deploymentTheme, customTheme);
});

/**
 * The ID of a theme the app shows for a look in place of the chosen one, which stays stored: the
 * command palette's Theme page sets it to its highlighted theme and clears it as it leaves.
 */
export const themePreviewAtom = atom<string | undefined>(undefined);

const DARK_SCHEME_QUERY = '(prefers-color-scheme: dark)';

const readSystemThemeKind = (): ThemeKind =>
  typeof window !== 'undefined' &&
  typeof window.matchMedia === 'function' &&
  window.matchMedia(DARK_SCHEME_QUERY).matches
    ? ThemeKind.Dark
    : ThemeKind.Light;

export const resolveSignedOutTheme = (deploymentTheme?: Theme, systemKind?: ThemeKind): Theme =>
  deploymentTheme ??
  ((systemKind ?? readSystemThemeKind()) === ThemeKind.Dark ? DarkTheme : LightTheme);

export const resolveChosenTheme = (
  settings: ThemeSettings,
  systemKind?: ThemeKind,
  customTheme?: Theme
): Theme => {
  if (!settings.useSystemTheme) return getThemeById(settings.themeId, customTheme) ?? LightTheme;
  return (systemKind ?? readSystemThemeKind()) === ThemeKind.Dark
    ? (themeOfKind(settings.darkThemeId, ThemeKind.Dark, customTheme) ?? DarkTheme)
    : (themeOfKind(settings.lightThemeId, ThemeKind.Light, customTheme) ?? LightTheme);
};

/** The operating system's light or dark preference, following changes. */
const useSystemThemeKind = (): ThemeKind => {
  const [kind, setKind] = useState(readSystemThemeKind);

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return undefined;
    const query = window.matchMedia(DARK_SCHEME_QUERY);
    const handleChange = () => setKind(readSystemThemeKind());
    handleChange();
    query.addEventListener?.('change', handleChange);
    return () => query.removeEventListener?.('change', handleChange);
  }, []);

  return kind;
};

/**
 * The theme of the signed-out pages: the deployment's default theme, else the light or dark theme
 * for the system's current preference, following changes.
 */
export const useSignedOutTheme = (): Theme => {
  const systemKind = useSystemThemeKind();
  const deploymentTheme = useAtomValue(deploymentThemeAtom);
  return resolveSignedOutTheme(deploymentTheme, systemKind);
};

/**
 * The theme the settings select (with the deployment's default, `effectiveThemeSettings`): the
 * fixed theme, or with "use system theme" the light or dark theme picked for the system's current
 * preference. Signed in, it is the app's theme, but for a theme shown for a look
 * (`themePreviewAtom`).
 */
export const useChosenTheme = (): Theme => {
  const systemKind = useSystemThemeKind();
  const customTheme = useAtomValue(customThemeAtom);
  const { themeId, useSystemTheme, lightThemeId, darkThemeId } = useAtomValue(themeSettingsAtom);

  return useMemo(
    () =>
      resolveChosenTheme(
        { themeId, useSystemTheme, lightThemeId, darkThemeId },
        systemKind,
        customTheme
      ),
    [useSystemTheme, themeId, systemKind, lightThemeId, darkThemeId, customTheme]
  );
};

// Set by `AppTheme`; outside it, `useTheme` falls back to the settings' choice.
const ThemeContext = createContext<Theme | undefined>(undefined);

export const ThemeContextProvider = ThemeContext;

/** The theme the app shows: the provided one, or the one the settings select. */
export const useTheme = (): Theme => {
  const provided = useContext(ThemeContext);
  const active = useChosenTheme();
  return provided ?? active;
};

/**
 * The settings after the System Theme switch is set. Turned on, the deployment's default theme
 * becomes the pick of its kind, so the switch applies where it was the fixed theme only because no
 * theme had been picked; a stored pick of that kind stays. Turned off, replace an unavailable
 * fixed pick so it no longer forces the system fallback.
 */
export const withSystemTheme = <T extends ThemeSettings>(
  settings: T,
  deploymentTheme: Theme | undefined,
  on: boolean,
  customTheme?: Theme
): T => {
  if (!on && settings.themeId && !getThemeById(settings.themeId, customTheme)) {
    return { ...settings, useSystemTheme: false, themeId: deploymentTheme?.id };
  }
  const kindPick = deploymentTheme?.kind === ThemeKind.Dark ? 'darkThemeId' : 'lightThemeId';
  return {
    ...settings,
    useSystemTheme: on,
    ...(on && deploymentTheme
      ? {
          [kindPick]:
            themeOfKind(settings[kindPick], deploymentTheme.kind, customTheme)?.id ??
            deploymentTheme.id,
        }
      : {}),
  };
};
