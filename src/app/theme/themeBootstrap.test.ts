// @vitest-environment jsdom

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { configClass, varsClass } from 'folds';

const statusBarTheme = vi.hoisted(() => ({
  syncNativeStatusBarTheme: vi.fn(),
}));

vi.mock('./statusBarTheme', () => statusBarTheme);

import { DarkTheme, LightTheme, SilverTheme, THEMES } from './useTheme';
import { applyAppTheme, subscribeAppliedTheme } from './appliedTheme';
import { SESSION_STORE_KEY } from '../matrix/session/sessions';
import { applyThemeToDom, resolveInitialTheme } from './themeBootstrap';

const ACTIVE_SESSION_STORE = {
  version: 1,
  sessions: [{ sessionId: 's1' }],
  activeSessionId: 's1',
};

const setMatchMedia = (matches: boolean) => {
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    value: vi.fn().mockImplementation((query: string) => ({
      matches,
      media: query,
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })),
  });
};

const setStoredSettings = (value: unknown) => {
  if (typeof value === 'string') {
    window.localStorage.setItem('settings', value);
    return;
  }

  window.localStorage.setItem('settings', JSON.stringify(value));
};

// What ClientConfigLoader cached from the last config.json it loaded.
const setCachedConfig = (config: object) =>
  window.localStorage.setItem('io.mindroom.client-config:/config.json', JSON.stringify(config));

const setStoredSessionStore = (value: unknown) => {
  if (typeof value === 'string') {
    window.localStorage.setItem(SESSION_STORE_KEY, value);
    return;
  }

  window.localStorage.setItem(SESSION_STORE_KEY, JSON.stringify(value));
};

const expectInitialTheme = (id: string, pathname?: string, hash?: string) => {
  applyAppTheme(resolveInitialTheme(pathname, hash));
  expect(document.documentElement.classList.contains(id)).toBe(true);
};

describe('themeBootstrap', () => {
  beforeEach(() => {
    document.head.innerHTML = `
      <meta name="theme-color" content="#1A1A1A" />
      <meta name="color-scheme" content="dark light" />
    `;
    document.documentElement.className = '';
    document.documentElement.style.cssText = '';
    delete document.documentElement.dataset.themeKind;
    delete document.documentElement.dataset.themeName;
    document.body.className = '';
    document.body.style.cssText = '';
    window.location.hash = '';
    window.localStorage.clear();
    setMatchMedia(false);
    statusBarTheme.syncNativeStatusBarTheme.mockReset();
  });

  describe("with the deployment's default theme", () => {
    beforeEach(() => setCachedConfig({ defaultTheme: 'green' }));

    it('shows it signed out, whatever the system prefers', () => {
      expectInitialTheme('green-theme');
      setMatchMedia(true);
      expectInitialTheme('green-theme', '/login');
    });

    it('shows it signed in until a theme is picked, though the stored switch follows the system', () => {
      setStoredSessionStore(ACTIVE_SESSION_STORE);
      setStoredSettings({ useSystemTheme: true, isPeopleDrawer: false });

      expectInitialTheme('green-theme', '/');
    });

    it('keeps a picked theme, and fills the unset pick of its kind', () => {
      setStoredSessionStore(ACTIVE_SESSION_STORE);
      setStoredSettings({ useSystemTheme: true, lightThemeId: 'silver-theme' });
      expectInitialTheme('silver-theme', '/');

      setMatchMedia(true);
      expectInitialTheme('green-theme', '/');

      setStoredSettings({ useSystemTheme: false, themeId: 'dark-theme' });
      expectInitialTheme('dark-theme', '/');
    });

    it('is ignored when it names no theme', () => {
      setCachedConfig({ defaultTheme: 'chartreuse' });
      setStoredSessionStore(ACTIVE_SESSION_STORE);
      setStoredSettings({ useSystemTheme: true });

      expectInitialTheme('light-theme', '/');
    });
  });

  it('defaults to dark-theme when storage is empty and the system theme is dark', () => {
    setMatchMedia(true);

    expectInitialTheme('dark-theme');
  });

  it('defaults to light-theme when storage is empty and the system theme is light', () => {
    expectInitialTheme('light-theme');
  });

  it('falls back without throwing when stored settings JSON is malformed', () => {
    setMatchMedia(true);
    setStoredSessionStore(ACTIVE_SESSION_STORE);
    setStoredSettings('{bad json');

    expectInitialTheme('dark-theme');
  });

  it('falls back without throwing when stored settings JSON is null', () => {
    setMatchMedia(true);
    setStoredSessionStore(ACTIVE_SESSION_STORE);
    setStoredSettings('null');

    expectInitialTheme('dark-theme');
  });

  it('uses the explicit theme when useSystemTheme is false', () => {
    setStoredSessionStore(ACTIVE_SESSION_STORE);
    setStoredSettings({
      useSystemTheme: false,
      themeId: 'dark-theme',
    });

    expectInitialTheme('dark-theme');
  });

  it('falls back to light-theme when useSystemTheme is false and themeId is missing', () => {
    setStoredSessionStore(ACTIVE_SESSION_STORE);
    setStoredSettings({
      useSystemTheme: false,
    });

    expectInitialTheme('light-theme');
  });

  it('uses darkThemeId when useSystemTheme is true and the system theme is dark', () => {
    setMatchMedia(true);
    setStoredSessionStore(ACTIVE_SESSION_STORE);
    setStoredSettings({
      useSystemTheme: true,
      darkThemeId: 'butter-theme',
    });

    expectInitialTheme('butter-theme');
  });

  it('uses lightThemeId when useSystemTheme is true and the system theme is light', () => {
    setStoredSessionStore(ACTIVE_SESSION_STORE);
    setStoredSettings({
      useSystemTheme: true,
      lightThemeId: 'silver-theme',
    });

    expectInitialTheme('silver-theme');
  });

  it.each(['purple-theme', 'toString'])(
    'falls back to light-theme when the fixed theme id is %s',
    (themeId) => {
      setStoredSessionStore(ACTIVE_SESSION_STORE);
      setStoredSettings({ useSystemTheme: false, themeId });

      expectInitialTheme('light-theme');
    }
  );

  it.each([
    { dark: false, pick: 'lightThemeId', id: 'purple-theme', fallback: 'light-theme' },
    { dark: false, pick: 'lightThemeId', id: 'constructor', fallback: 'light-theme' },
    { dark: true, pick: 'darkThemeId', id: 'purple-theme', fallback: 'dark-theme' },
    { dark: true, pick: 'darkThemeId', id: 'constructor', fallback: 'dark-theme' },
  ])('falls back to $fallback when $pick is $id', ({ dark, pick, id, fallback }) => {
    setMatchMedia(dark);
    setStoredSessionStore(ACTIVE_SESSION_STORE);
    setStoredSettings({ useSystemTheme: true, [pick]: id });

    expectInitialTheme(fallback);
  });

  it.each([
    {
      label: 'null',
      useSystemTheme: null,
      themeId: 'silver-theme',
      expectedThemeId: 'silver-theme',
    },
    { label: '0', useSystemTheme: 0, themeId: 'butter-theme', expectedThemeId: 'butter-theme' },
    {
      label: 'empty string',
      useSystemTheme: '',
      themeId: 'dark-theme',
      expectedThemeId: 'dark-theme',
    },
  ])(
    'treats falsey useSystemTheme=$label as explicit theme mode on authenticated launch',
    ({ useSystemTheme, themeId, expectedThemeId }) => {
      setStoredSessionStore(ACTIVE_SESSION_STORE);
      setStoredSettings({
        useSystemTheme,
        themeId,
      });

      expectInitialTheme(expectedThemeId, '/');
    }
  );

  it('treats a missing useSystemTheme key as system theme mode even when themeId is present', () => {
    setMatchMedia(true);
    setStoredSessionStore(ACTIVE_SESSION_STORE);
    setStoredSettings({
      themeId: 'silver-theme',
    });

    expectInitialTheme('dark-theme', '/');
  });

  it('treats an empty stored settings object as system theme mode', () => {
    setMatchMedia(true);
    setStoredSessionStore(ACTIVE_SESSION_STORE);
    setStoredSettings({});

    expectInitialTheme('dark-theme', '/');
  });

  it.each([
    { matches: false, expectedThemeId: 'light-theme' },
    { matches: true, expectedThemeId: 'dark-theme' },
  ])(
    'ignores an active session theme on unauth route cold launch when system dark mode matches=$matches',
    ({ matches, expectedThemeId }) => {
      setMatchMedia(matches);
      setStoredSessionStore(ACTIVE_SESSION_STORE);
      setStoredSettings({
        useSystemTheme: false,
        themeId: 'silver-theme',
      });

      expectInitialTheme(expectedThemeId, '/login/');
    }
  );

  it('falls back to light-theme on / when there is no stored active session even if an explicit theme is stored', () => {
    setStoredSettings({
      useSystemTheme: false,
      themeId: 'butter-theme',
    });

    expectInitialTheme('light-theme', '/');
  });

  it('falls back to dark-theme on / when the session store exists but has no sessions', () => {
    setMatchMedia(true);
    setStoredSessionStore({
      version: 1,
      sessions: [],
    });
    setStoredSettings({
      useSystemTheme: false,
      themeId: 'silver-theme',
    });

    expectInitialTheme('dark-theme', '/');
  });

  it('uses the stored explicit theme on / when the session store has a matching active session', () => {
    setMatchMedia(true);
    setStoredSessionStore(ACTIVE_SESSION_STORE);
    setStoredSettings({
      useSystemTheme: false,
      themeId: 'butter-theme',
    });

    expectInitialTheme('butter-theme', '/');
  });

  it('falls back to light-theme on / when the session store has sessions but no activeSessionId', () => {
    setStoredSessionStore({
      version: 1,
      sessions: [{ sessionId: 's1' }],
    });
    setStoredSettings({
      useSystemTheme: false,
      themeId: 'silver-theme',
    });

    expectInitialTheme('light-theme', '/');
  });

  it('falls back to light-theme on / when the session store activeSessionId does not match a session', () => {
    setStoredSessionStore({
      version: 1,
      sessions: [{ sessionId: 's1' }],
      activeSessionId: 's2',
    });
    setStoredSettings({
      useSystemTheme: false,
      themeId: 'butter-theme',
    });

    expectInitialTheme('light-theme', '/');
  });

  it('falls back to light-theme on / when the session store JSON is malformed', () => {
    setStoredSessionStore('{bad json');
    setStoredSettings({
      useSystemTheme: false,
      themeId: 'silver-theme',
    });

    expectInitialTheme('light-theme', '/');
  });

  it.each([{ hash: '#/login' }, { hash: '#/mindroom/register' }, { hash: '#/reset-password' }])(
    'ignores an active session theme on hash-router unauth route $hash',
    ({ hash }) => {
      setStoredSessionStore(ACTIVE_SESSION_STORE);
      setStoredSettings({
        useSystemTheme: false,
        themeId: 'silver-theme',
      });

      window.location.hash = hash;
      expectInitialTheme('light-theme');

      setMatchMedia(true);
      expectInitialTheme('dark-theme');
    }
  );

  it.each([
    { pathname: '/', hash: '#/login?addAccount=1' },
    { pathname: '/', hash: '#/login?loginToken=abc' },
    { pathname: '/', hash: '#/register?email=test@example.com' },
    { pathname: '/', hash: '#/reset-password?email=test@example.com' },
    { pathname: '/', hash: '#/mindroom/login?addAccount=1' },
    { pathname: '/login?return_to=/foo', hash: '' },
  ])(
    'ignores an active session theme on query-bearing unauth route pathname=$pathname hash=$hash',
    ({ pathname, hash }) => {
      setStoredSessionStore(ACTIVE_SESSION_STORE);
      setStoredSettings({
        useSystemTheme: false,
        themeId: 'silver-theme',
      });

      expectInitialTheme('light-theme', pathname, hash);

      setMatchMedia(true);
      expectInitialTheme('dark-theme', pathname, hash);
    }
  );

  it.each(THEMES)('applies $id to the DOM before syncing native bars and notifying', (theme) => {
    setStoredSessionStore(ACTIVE_SESSION_STORE);
    setStoredSettings({ useSystemTheme: false, themeId: theme.id });
    const root = document.documentElement;
    root.classList.add('desktop-shell', LightTheme.id, DarkTheme.id);
    document.body.className = 'stale-body-class';

    const nativeSync = statusBarTheme.syncNativeStatusBarTheme;
    nativeSync.mockImplementationOnce(() => {
      expect([...root.classList]).toEqual(['desktop-shell', theme.id]);
      expect([...document.body.classList]).toEqual([configClass, varsClass, ...theme.classNames]);
      expect(root.style.getPropertyValue('--app-bg-color')).toBe(theme.pageColor);
      const { style } = document.createElement('div');
      style.backgroundColor = theme.pageColor;
      expect(root.style.backgroundColor).toBe(style.backgroundColor);
      expect(document.body.style.backgroundColor).toBe(style.backgroundColor);
      expect(document.querySelector('meta[name="theme-color"]')?.getAttribute('content')).toBe(
        theme.pageColor
      );
      expect(document.querySelector('meta[name="color-scheme"]')?.getAttribute('content')).toBe(
        theme.kind
      );
    });

    const heard = vi.fn();
    const unsubscribe = subscribeAppliedTheme((kind) => {
      heard(kind, root.dataset.themeKind, root.dataset.themeName);
    });
    try {
      applyAppTheme(resolveInitialTheme());
      expect(nativeSync).toHaveBeenCalledExactlyOnceWith(theme.kind);
      expect(heard).toHaveBeenCalledAfter(nativeSync);
      expect(heard).toHaveBeenCalledExactlyOnceWith(theme.kind, theme.kind, theme.name);
    } finally {
      unsubscribe();
    }
  });

  it.each([
    { id: SilverTheme.id, expected: SilverTheme },
    { id: 'purple-theme', expected: DarkTheme },
    { id: 'constructor', expected: DarkTheme },
  ])('applies $expected.id when called with only the ID $id', ({ id, expected }) => {
    applyThemeToDom({ id });

    expect([...document.documentElement.classList]).toEqual([expected.id]);
    expect([...document.body.classList]).toEqual([configClass, varsClass, ...expected.classNames]);
    expect(statusBarTheme.syncNativeStatusBarTheme).toHaveBeenCalledExactlyOnceWith(expected.kind);
  });
});
