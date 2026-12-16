import { createContext, useContext, useEffect, useMemo, useState, type CSSProperties } from 'react';
import { atom, useAtomValue } from 'jotai';
import { color } from 'folds';
import { selectAtom } from 'jotai/utils';
import { arePlainValuesEqual } from '../lib/arePlainValuesEqual';
import { isConversationAppearance } from '../lib/conversationAppearance';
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
import { resolveCustomTheme } from './customTheme';
import type { ThemePalette } from './themePalette';
import { withReadingAccent } from './readingAccent';

/** Whether a theme is a light or a dark one; picks the system default and the code colors. */
export const ThemeKind = {
  Dark: 'dark',
  Light: 'light',
} as const;
export type ThemeKind = (typeof ThemeKind)[keyof typeof ThemeKind];

export interface Theme {
  name: AppThemeName;
  label?: string;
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
  fonts?: { readonly body?: string; readonly mono?: string };
  /** When split, this palette belongs only to the frame. */
  workspace?: Theme;
}

/** Builds the theme `<name>-theme` on top of its palette class and page colour from `colors.css`. */
const defineTheme = (name: ThemeName, kind: ThemeKind): Theme => {
  const id = `${name}-theme`;
  return {
    name,
    id,
    kind,
    pageColor: pageColors[name],
    classNames: [id, themeClasses[name], `prism-${kind}`, roundedRadii],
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

type ConversationSettings = Pick<Settings, 'applyThemeToConversations' | 'conversationAppearance'>;
type DeploymentThemes = ConversationSettings & {
  customTheme: Theme | undefined;
  deploymentTheme: Theme | undefined;
};
const noDeploymentThemes: DeploymentThemes = { customTheme: undefined, deploymentTheme: undefined };
const checked = new WeakMap<ClientConfig, DeploymentThemes>();

export const resolveDeploymentThemes = (config: ClientConfig | undefined): DeploymentThemes => {
  if (!config) return noDeploymentThemes;
  const cached = checked.get(config);
  if (cached) return cached;
  const customTheme = resolveCustomTheme(config, (message) => console.warn(`[theme] ${message}`));
  const name: unknown = config.defaultTheme;
  if (name === CUSTOM_THEME_NAME && !customTheme) {
    console.warn('[theme] defaultTheme is "custom" without a valid customTheme; ignoring it.');
  }
  const deploymentTheme =
    typeof name === 'string' ? getThemeById(`${name}-theme`, customTheme) : undefined;
  const themes = {
    customTheme,
    deploymentTheme,
    applyThemeToConversations:
      typeof config.defaultApplyThemeToConversations === 'boolean'
        ? config.defaultApplyThemeToConversations
        : undefined,
    conversationAppearance: isConversationAppearance(config.defaultConversationAppearance)
      ? config.defaultConversationAppearance
      : undefined,
  };
  checked.set(config, themes);
  return themes;
};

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
  const valid = validPicks(settings, customTheme);
  if (!deploymentTheme) {
    // A removed fixed theme follows the system; an unset fixed pick still uses Light.
    return !settings.useSystemTheme && settings.themeId && !valid.themeId
      ? { ...valid, useSystemTheme: true }
      : valid;
  }
  if (!(settings.themeId || settings.lightThemeId || settings.darkThemeId)) {
    return { ...valid, useSystemTheme: false, themeId: deploymentTheme.id };
  }
  const kindPick = deploymentTheme.kind === ThemeKind.Dark ? 'darkThemeId' : 'lightThemeId';
  return {
    ...valid,
    themeId: valid.themeId ?? deploymentTheme.id,
    [kindPick]: valid[kindPick] ?? deploymentTheme.id,
  };
};

/** Device choices override deployment defaults one field at a time. */
const effectiveConversationSettings = (
  device: ConversationSettings,
  deployment: ConversationSettings
): Required<ConversationSettings> => ({
  applyThemeToConversations:
    device.applyThemeToConversations ?? deployment.applyThemeToConversations ?? false,
  conversationAppearance:
    device.conversationAppearance ?? deployment.conversationAppearance ?? 'system',
});

// Start with a single cached snapshot until the app shell supplies the fresh one.
const liveDeploymentThemesAtom = atom<DeploymentThemes | undefined>(undefined);
export const deploymentThemesAtom = atom(
  (get) => get(liveDeploymentThemesAtom) ?? resolveDeploymentThemes(readCachedClientConfig()),
  (_get, set, themes: DeploymentThemes) => set(liveDeploymentThemesAtom, themes)
);

export const customThemeAtom = atom((get) => get(deploymentThemesAtom).customTheme);

export const availableThemesAtom = atom((get) => {
  const customTheme = get(customThemeAtom);
  if (!customTheme) return THEMES;
  const end = customTheme.kind === ThemeKind.Light ? LIGHT_THEME_NAMES.length : THEMES.length;
  return [...THEMES.slice(0, end), customTheme, ...THEMES.slice(end)];
});

/** Resolved settings for display; write only to the raw settings atom. */
export const themeSettingsAtom = atom((get) => {
  const settings = get(settingsAtom);
  const deployment = get(deploymentThemesAtom);
  return {
    ...effectiveThemeSettings(settings, deployment.deploymentTheme, deployment.customTheme),
    ...effectiveConversationSettings(settings, deployment),
  };
});

/**
 * The ID of a theme the app shows for a look in place of the chosen one, which stays stored: the
 * command palette's Theme page sets it to its highlighted theme and clears it as it leaves.
 */
export const themePreviewAtom = atom<string | undefined>(undefined);

type AppearanceSettings = ThemeSettings & ConversationSettings;

const appearanceSettingsAtom = selectAtom(
  settingsAtom,
  ({
    applyThemeToConversations,
    conversationAppearance,
    useSystemTheme,
    themeId,
    lightThemeId,
    darkThemeId,
  }): AppearanceSettings => ({
    applyThemeToConversations,
    conversationAppearance,
    useSystemTheme,
    themeId,
    lightThemeId,
    darkThemeId,
  }),
  arePlainValuesEqual
);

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

/** Resolve reading and shell together for startup, live settings and non-persistent previews. */
export const resolveAppTheme = (
  settings: AppearanceSettings | undefined,
  deployment: DeploymentThemes,
  systemKind?: ThemeKind,
  previewId?: string
): Theme => {
  const { customTheme, deploymentTheme } = deployment;
  if (!settings) return resolveSignedOutTheme(deploymentTheme, systemKind);
  const preview = getThemeById(previewId, customTheme);

  const workspace =
    preview ??
    resolveChosenTheme(
      effectiveThemeSettings(settings, deploymentTheme, customTheme),
      systemKind,
      customTheme
    );
  const { applyThemeToConversations, conversationAppearance } = effectiveConversationSettings(
    settings,
    deployment
  );
  if (applyThemeToConversations) return workspace;
  const reading =
    conversationAppearance === 'system'
      ? (systemKind ?? readSystemThemeKind())
      : conversationAppearance;
  return withReadingAccent(reading === ThemeKind.Dark ? DarkTheme : LightTheme, workspace);
};

/** Which workspace palette is selected, not what is shown during a preview. */
export const useChosenTheme = (): Theme =>
  resolveChosenTheme(
    useAtomValue(themeSettingsAtom),
    useSystemThemeKind(),
    useAtomValue(customThemeAtom)
  );

export const useAppTheme = (signedIn: boolean): Theme => {
  const systemKind = useSystemThemeKind();
  const settings = useAtomValue(appearanceSettingsAtom);
  const deployment = useAtomValue(deploymentThemesAtom);
  const preview = useAtomValue(themePreviewAtom);
  return useMemo(
    () => resolveAppTheme(signedIn ? settings : undefined, deployment, systemKind, preview),
    [signedIn, settings, deployment, systemKind, preview]
  );
};

// Set by AppTheme. The fallback is for consumers rendered outside the app shell.
export const ThemeContextProvider = createContext<Theme | undefined>(undefined);

/** The effective reading theme, not the frame's palette. */
export const useTheme = (): Theme => {
  const provided = useContext(ThemeContextProvider);
  const fallback = useAppTheme(true);
  return provided ?? fallback;
};

/** Scope the workspace's tokens to an actual shell element, never to the page around it. */
export const useWorkspaceThemeProps = (className?: string) => {
  const workspace = useContext(ThemeContextProvider)?.workspace;
  if (!workspace) return { className };
  return {
    className: [className, ...workspace.classNames.filter((name) => !name.startsWith('prism-'))]
      .filter(Boolean)
      .join(' '),
    'data-workspace-theme': '',
    'data-theme-kind': workspace.kind,
    style: {
      backgroundColor: color.Background.Container,
      color: color.Background.OnContainer,
      ...Object.fromEntries(workspace.paletteOverrides ?? []),
    } as CSSProperties,
  };
};

/**
 * The settings after the System Theme switch is set. Turned on, the deployment's default theme
 * becomes the pick of its kind, so the switch applies where it was the fixed theme only because no
 * theme had been picked; a stored pick of that kind stays. Turned off, replace an unavailable
 * fixed pick so it no longer forces the system fallback.
 */
export const withSystemTheme = <T extends ThemeSettings>(
  settings: T,
  { deploymentTheme, customTheme }: DeploymentThemes,
  on: boolean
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

export const setUseSystemThemeAtom = atom(null, (get, set, on: boolean) => {
  set(settingsAtom, withSystemTheme(get(settingsAtom), get(deploymentThemesAtom), on));
});
