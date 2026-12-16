import { configClass, varsClass } from 'folds';
import { matchRoutes } from 'react-router-dom';
import {
  DarkTheme,
  THEMES,
  type Theme,
  getThemeById,
  resolveAppTheme,
  resolveDeploymentThemes,
} from './useTheme';
import { readCachedClientConfig } from '../config/ClientConfigLoader';
import { getAppBasePath } from '../lib/basePath';
import { CONNECT_PATH } from '../routes/paths';
import { MINDROOM_SESSION_STORE_KEY } from '../lib/sessionStoreConfig';
import { syncNativeStatusBarTheme } from './statusBarTheme';
import { getSettings } from '../preferences/settings';
import { CUSTOM_THEME_ID } from '../preferences/themeNames';
import { primaryColors } from './colors.css';

const UNAUTH_ROUTE_PATH_PATTERN = /(?:^|\/)(login|register|reset-password)(?:\/[^/]+)?\/?$/;

const isUnauthRoute = (raw: string | undefined): boolean => {
  if (typeof raw !== 'string') return false;

  let normalized = raw.startsWith('#') ? raw.slice(1) : raw;
  const queryIndex = normalized.indexOf('?');
  if (queryIndex >= 0) {
    normalized = normalized.slice(0, queryIndex);
  }

  return UNAUTH_ROUTE_PATH_PATTERN.test(normalized);
};

/** The startup address, until the mounted router can supply the actual matched route. */
export const isInitialBrandedRoute = (
  pathname = typeof window !== 'undefined' ? window.location.pathname : undefined,
  hash = typeof window !== 'undefined' ? window.location.hash : undefined
): boolean => {
  if (isUnauthRoute(pathname) || isUnauthRoute(hash)) return true;
  const hashRouter = readCachedClientConfig()?.hashRouter;
  const hashMode = hashRouter?.enabled === true;
  const path = hashMode ? hash?.replace(/^#?\/?/, '/') : pathname;
  const rawBasename = hashMode ? hashRouter.basename : getAppBasePath();
  const basename = typeof rawBasename === 'string' ? rawBasename : '/';
  return !!path && matchRoutes([{ path: CONNECT_PATH }], path, basename) !== null;
};

const hasActiveStoredSession = (): boolean => {
  try {
    if (
      typeof window === 'undefined' ||
      !window.localStorage ||
      typeof window.localStorage.getItem !== 'function'
    ) {
      return false;
    }

    const rawSessionStore = window.localStorage.getItem(MINDROOM_SESSION_STORE_KEY);
    if (!rawSessionStore) return false;

    const parsed = JSON.parse(rawSessionStore) as {
      sessions?: Array<{ sessionId?: unknown }>;
      activeSessionId?: unknown;
    } | null;
    if (!parsed || typeof parsed !== 'object') return false;

    const { sessions, activeSessionId } = parsed;
    if (!Array.isArray(sessions) || typeof activeSessionId !== 'string' || !activeSessionId) {
      return false;
    }

    return sessions.some((session) => session && session.sessionId === activeSessionId);
  } catch {
    return false;
  }
};

const setMetaContent = (name: string, content: string): void => {
  const meta = document.querySelector<HTMLMetaElement>(`meta[name="${name}"]`);
  if (meta && meta.content !== content) {
    meta.content = content;
  }
};

// Before the app renders, resolve the same default and Custom theme as the app's cached snapshot.
// Branded routes use the deployment default or the system theme, not the user's saved picks.
export const resolveInitialTheme = (
  pathname = typeof window !== 'undefined' ? window.location.pathname : undefined,
  hash = typeof window !== 'undefined' ? window.location.hash : undefined
): Theme => {
  const signedIn = !isInitialBrandedRoute(pathname, hash) && hasActiveStoredSession();
  return resolveAppTheme(
    signedIn ? getSettings() : undefined,
    resolveDeploymentThemes(readCachedClientConfig())
  );
};

let appliedOverrideKeys: string[] = [];

export const applyThemeToDom = (input: Theme | Pick<Theme, 'id'>): void => {
  if (typeof document === 'undefined') return;

  const theme = 'classNames' in input ? input : (getThemeById(input.id) ?? DarkTheme);
  const html = document.documentElement;
  const body = document.body;

  if (!html || !body) return;

  body.className = '';
  body.classList.add(configClass, varsClass, ...theme.classNames);

  html.classList.remove(CUSTOM_THEME_ID, ...THEMES.map((entry) => entry.id));
  html.classList.add(theme.id);
  html.dataset.themeKind = theme.kind;

  for (const key of appliedOverrideKeys) body.style.removeProperty(key);
  appliedOverrideKeys = [];
  for (const [key, value] of theme.paletteOverrides ?? []) {
    body.style.setProperty(key, value);
    appliedOverrideKeys.push(key);
  }

  const setInlineVar = (key: string, value?: string) => {
    if (value) html.style.setProperty(key, value);
    else html.style.removeProperty(key);
  };
  setInlineVar('--font-body', theme.fonts?.body);
  setInlineVar('--font-mono', theme.fonts?.mono);
  setInlineVar('--app-primary-color', theme.themePalette?.primary);
  const frame = theme.workspace ?? theme;
  setInlineVar(
    '--app-frame-accent-color',
    frame.themePalette?.primary ?? (frame.name === 'custom' ? undefined : primaryColors[frame.name])
  );
  html.style.setProperty('--app-frame-bg-color', frame.pageColor);
  html.style.setProperty('--app-bg-color', theme.pageColor);
  html.style.backgroundColor = theme.pageColor;
  body.style.backgroundColor = theme.pageColor;

  // The web inset, full-screen dialogs and startup layers all paint the reading palette.
  setMetaContent('theme-color', theme.pageColor);
  setMetaContent('color-scheme', theme.kind);
  syncNativeStatusBarTheme(theme.kind);
};
