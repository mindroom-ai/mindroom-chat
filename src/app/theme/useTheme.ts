import { createContext, useContext, useEffect, useMemo, useState } from 'react';
import { atom, useAtomValue } from 'jotai';
import { type Settings, settingsAtom } from '../preferences/settings';
import { readCachedClientConfig } from '../config/ClientConfigLoader';
import type { ClientConfig } from '../config/useClientConfig';
import { DARK_THEME_NAMES, LIGHT_THEME_NAMES, type ThemeName } from '../preferences/themeNames';
import { pageColors, themeClasses } from './colors.css';
import { roundedRadii } from './config.css';

/** Whether a theme is a light or a dark one; picks the system default and the code colors. */
export const ThemeKind = {
  Dark: 'dark',
  Light: 'light',
} as const;
export type ThemeKind = (typeof ThemeKind)[keyof typeof ThemeKind];

export interface Theme {
  name: ThemeName;
  id: string;
  kind: ThemeKind;
  /** The colour the document shows behind the app: the palette's Background.Container. */
  pageColor: string;
  /**
   * Classes for `<body>`: the theme ID, its palette, the code highlighting scheme, and the corner
   * radii every theme shares.
   */
  classNames: string[];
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
export const THEMES: Theme[] = [
  ...LIGHT_THEME_NAMES.map((name) => defineTheme(name, ThemeKind.Light)),
  ...DARK_THEME_NAMES.map((name) => defineTheme(name, ThemeKind.Dark)),
];

const themesByName = Object.fromEntries(THEMES.map((theme) => [theme.name, theme])) as Record<
  ThemeName,
  Theme
>;

export const LightTheme = themesByName.light;
export const SilverTheme = themesByName.silver;
export const DarkTheme = themesByName.dark;
export const MidnightTheme = themesByName.midnight;
export const GreenTheme = themesByName.green;

export const getThemeById = (themeId: string | undefined): Theme | undefined =>
  THEMES.find((theme) => theme.id === themeId);

/** The theme `config.json` names as `defaultTheme` (`"green"` for `green-theme`), if there is one. */
export const deploymentDefaultTheme = (config: ClientConfig | undefined): Theme | undefined => {
  const name: unknown = config?.defaultTheme;
  return typeof name === 'string' ? getThemeById(`${name}-theme`) : undefined;
};

type ThemeSettings = Pick<Settings, 'useSystemTheme' | 'themeId' | 'lightThemeId' | 'darkThemeId'>;

/**
 * The theme settings in effect under the deployment's default theme. Without a theme pick (no
 * fixed, light or dark theme stored) it is the fixed theme, whatever the system's preference: the
 * stored `useSystemTheme` is no choice, as every write of the settings stores it. With a pick, it
 * stands in for the unset fixed pick and for the unset pick of its own kind.
 */
export const effectiveThemeSettings = <T extends ThemeSettings>(
  settings: T,
  deploymentTheme: Theme | undefined
): T => {
  if (!deploymentTheme) return settings;
  if (!settings.themeId && !settings.lightThemeId && !settings.darkThemeId) {
    return { ...settings, useSystemTheme: false, themeId: deploymentTheme.id };
  }
  const kindPick = deploymentTheme.kind === ThemeKind.Dark ? 'darkThemeId' : 'lightThemeId';
  return {
    ...settings,
    themeId: settings.themeId ?? deploymentTheme.id,
    [kindPick]: settings[kindPick] ?? deploymentTheme.id,
  };
};

const NOT_SET = Symbol('not set');
const setDeploymentThemeAtom = atom<Theme | undefined | typeof NOT_SET>(NOT_SET);

/**
 * The deployment's default theme: from the configuration this browser loaded last until the app
 * shell sets the fresh one, so the first screens already show it.
 */
export const deploymentThemeAtom = atom(
  (get) => {
    const set = get(setDeploymentThemeAtom);
    return set === NOT_SET ? deploymentDefaultTheme(readCachedClientConfig()) : set;
  },
  (_get, set, theme: Theme | undefined) => set(setDeploymentThemeAtom, theme)
);

/** The settings with the theme settings in effect (`effectiveThemeSettings`). */
export const themeSettingsAtom = atom((get) =>
  effectiveThemeSettings(get(settingsAtom), get(deploymentThemeAtom))
);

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

export const resolveChosenTheme = (settings: ThemeSettings, systemKind?: ThemeKind): Theme => {
  if (!settings.useSystemTheme) return getThemeById(settings.themeId) ?? LightTheme;
  return (systemKind ?? readSystemThemeKind()) === ThemeKind.Dark
    ? (getThemeById(settings.darkThemeId) ?? DarkTheme)
    : (getThemeById(settings.lightThemeId) ?? LightTheme);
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
  const { themeId, useSystemTheme, lightThemeId, darkThemeId } = useAtomValue(themeSettingsAtom);

  return useMemo(
    () => resolveChosenTheme({ themeId, useSystemTheme, lightThemeId, darkThemeId }, systemKind),
    [useSystemTheme, themeId, systemKind, lightThemeId, darkThemeId]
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
 * theme had been picked; a stored pick of that kind stays.
 */
export const withSystemTheme = <T extends ThemeSettings>(
  settings: T,
  deploymentTheme: Theme | undefined,
  on: boolean
): T => {
  const kindPick = deploymentTheme?.kind === ThemeKind.Dark ? 'darkThemeId' : 'lightThemeId';
  return {
    ...settings,
    useSystemTheme: on,
    ...(on && deploymentTheme ? { [kindPick]: settings[kindPick] ?? deploymentTheme.id } : {}),
  };
};
