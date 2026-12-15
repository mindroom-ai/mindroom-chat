import { configClass, varsClass } from 'folds';
import {
  DarkTheme,
  LightTheme,
  THEMES,
  type Theme,
  deploymentDefaultTheme,
  effectiveThemeSettings,
  getThemeById,
} from './useTheme';
import { readCachedClientConfig } from '../config/ClientConfigLoader';
import { MINDROOM_SESSION_STORE_KEY } from '../lib/sessionStoreConfig';
import { syncNativeStatusBarTheme } from './statusBarTheme';
import { getSettings } from '../preferences/settings';

const UNAUTH_ROUTE_PATH_PATTERN = /(?:^|\/)(login|register|reset-password)(?:\/[^/]+)?\/?$/;

const stripSearchAndHash = (raw: string | undefined): string => {
  if (typeof raw !== 'string') return '';

  let normalized = raw.startsWith('#') ? raw.slice(1) : raw;
  const queryIndex = normalized.indexOf('?');
  if (queryIndex >= 0) {
    normalized = normalized.slice(0, queryIndex);
  }

  return normalized;
};

const pathLooksLikeUnauthRoute = (path: string | undefined): boolean =>
  typeof path === 'string' && UNAUTH_ROUTE_PATH_PATTERN.test(path);

const isUnauthRouteUrl = (pathname: string | undefined, hash: string | undefined): boolean =>
  pathLooksLikeUnauthRoute(stripSearchAndHash(pathname)) ||
  pathLooksLikeUnauthRoute(stripSearchAndHash(hash));

const prefersDarkMode = (): boolean =>
  typeof window !== 'undefined' &&
  typeof window.matchMedia === 'function' &&
  window.matchMedia('(prefers-color-scheme: dark)').matches;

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

    const sessions = Array.isArray(parsed.sessions) ? parsed.sessions : [];
    if (sessions.length === 0) return false;

    const activeSessionId =
      typeof parsed.activeSessionId === 'string' ? parsed.activeSessionId : undefined;
    if (!activeSessionId) return false;

    return sessions.some((session) => session && session.sessionId === activeSessionId);
  } catch {
    return false;
  }
};

const resolveStoredThemeSettings = (deploymentTheme: Theme | undefined): Theme => {
  const settings = effectiveThemeSettings(getSettings(), deploymentTheme);

  if (!settings.useSystemTheme) return getThemeById(settings.themeId) ?? LightTheme;
  if (prefersDarkMode()) return getThemeById(settings.darkThemeId) ?? DarkTheme;
  return getThemeById(settings.lightThemeId) ?? LightTheme;
};

const setMetaContent = (name: string, content: string): void => {
  const meta = document.querySelector<HTMLMetaElement>(`meta[name="${name}"]`);
  if (meta && meta.content !== content) {
    meta.content = content;
  }
};

// ISSUE-087: the startup theme, which src/index.tsx applies through applyAppTheme() before the
// app first renders. The deployment's default theme comes from the configuration this browser
// loaded last, as the app's first render has it (`deploymentThemeAtom`).
export const resolveInitialTheme = (
  pathname = typeof window !== 'undefined' ? window.location.pathname : undefined,
  hash = typeof window !== 'undefined' ? window.location.hash : undefined
): Theme => {
  const deploymentTheme = deploymentDefaultTheme(readCachedClientConfig());
  if (isUnauthRouteUrl(pathname, hash) || !hasActiveStoredSession()) {
    return deploymentTheme ?? (prefersDarkMode() ? DarkTheme : LightTheme);
  }

  return resolveStoredThemeSettings(deploymentTheme);
};

export const applyThemeToDom = ({ id }: Pick<Theme, 'id'>): void => {
  if (typeof document === 'undefined') return;

  const theme = getThemeById(id) ?? DarkTheme;
  const html = document.documentElement;
  const body = document.body;

  if (!html || !body) return;

  body.className = '';
  body.classList.add(configClass, varsClass, ...theme.classNames);

  html.classList.remove(...THEMES.map(({ id }) => id));
  html.classList.add(theme.id);
  html.style.setProperty('--app-bg-color', theme.pageColor);
  html.style.backgroundColor = theme.pageColor;
  body.style.backgroundColor = theme.pageColor;

  setMetaContent('theme-color', theme.pageColor);
  setMetaContent('color-scheme', theme.kind);
  syncNativeStatusBarTheme(theme.kind);
};
