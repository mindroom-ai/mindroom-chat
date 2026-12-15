import { configClass, varsClass } from 'folds';
import {
  DarkTheme,
  THEMES,
  type Theme,
  effectiveThemeSettings,
  getThemeById,
  resolveChosenTheme,
  resolveDeploymentThemes,
  resolveSignedOutTheme,
} from './useTheme';
import { readCachedClientConfig } from '../config/ClientConfigLoader';
import { MINDROOM_SESSION_STORE_KEY } from '../lib/sessionStoreConfig';
import { syncNativeStatusBarTheme } from './statusBarTheme';
import { getSettings } from '../preferences/settings';
import { CUSTOM_THEME_ID, CUSTOM_THEME_NAME } from '../preferences/themeNames';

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

// ISSUE-087: the startup theme, which src/index.tsx applies through applyAppTheme() before the
// app first renders. The deployment's default theme comes from the configuration this browser
// loaded last, as the app's first render has it (`deploymentThemeAtom`).
export const resolveInitialTheme = (
  pathname = typeof window !== 'undefined' ? window.location.pathname : undefined,
  hash = typeof window !== 'undefined' ? window.location.hash : undefined
): Theme => {
  const { customTheme, deploymentTheme } = resolveDeploymentThemes(readCachedClientConfig());
  if (isUnauthRoute(pathname) || isUnauthRoute(hash) || !hasActiveStoredSession()) {
    return resolveSignedOutTheme(deploymentTheme);
  }

  return resolveChosenTheme(
    effectiveThemeSettings(getSettings(), deploymentTheme, customTheme),
    undefined,
    customTheme
  );
};

const appliedOverrides = new WeakMap<HTMLElement, NonNullable<Theme['paletteOverrides']>>();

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

  for (const [key] of appliedOverrides.get(body) ?? []) body.style.removeProperty(key);
  if (theme.paletteOverrides) {
    for (const [key, value] of theme.paletteOverrides) body.style.setProperty(key, value);
    appliedOverrides.set(body, theme.paletteOverrides);
  } else {
    appliedOverrides.delete(body);
  }

  const setInlineVar = (key: string, value?: string) => {
    if (value) html.style.setProperty(key, value);
    else html.style.removeProperty(key);
  };
  setInlineVar('--font-body', theme.fonts?.body);
  setInlineVar('--font-mono', theme.fonts?.mono);
  setInlineVar(
    '--app-primary-color',
    theme.name === CUSTOM_THEME_NAME ? theme.primaryColor : undefined
  );
  html.style.setProperty('--app-bg-color', theme.pageColor);
  html.style.backgroundColor = theme.pageColor;
  body.style.backgroundColor = theme.pageColor;

  setMetaContent('theme-color', theme.pageColor);
  setMetaContent('color-scheme', theme.kind);
  syncNativeStatusBarTheme(theme.kind);
};
