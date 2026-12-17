// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { color, configClass, varsClass } from 'folds';

const statusBarTheme = vi.hoisted(() => ({
  syncNativeStatusBarTheme: vi.fn(),
}));

vi.mock('./statusBarTheme', () => statusBarTheme);

import { DarkTheme, GreenTheme, LightTheme, SilverTheme, THEMES } from './useTheme';
import { applyAppTheme, subscribeAppliedTheme } from './appliedTheme';
import { BUILTIN_DARK_THEMES, inDarkTheme } from '../preferences/themeNames';
import { SESSION_STORE_KEY } from '../matrix/session/sessions';
import { applyThemeToDom, resolveInitialTheme } from './themeBootstrap';
import { primaryColors } from './colors.css';

const ACTIVE_SESSION_STORE = {
  version: 1,
  sessions: [{ sessionId: 's1' }],
  activeSessionId: 's1',
};

const setMatchMedia = (matches: boolean) => {
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    value: () => ({ matches }),
  });
};

const setStored = (key: string, value: unknown) =>
  window.localStorage.setItem(key, typeof value === 'string' ? value : JSON.stringify(value));

const setStoredSettings = (value: unknown) => setStored('settings', value);

// What ClientConfigLoader cached from the last config.json it loaded.
const setCachedConfig = (config: object) =>
  setStored('io.mindroom.client-config:/config.json', config);

const setStoredSessionStore = (value: unknown) => setStored(SESSION_STORE_KEY, value);

const expectInitialTheme = (id: string, pathname?: string, hash?: string) => {
  const theme = resolveInitialTheme(pathname, hash);
  expect(theme.id).toBe(id);
  applyAppTheme(theme);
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

  afterEach(() => vi.restoreAllMocks());

  describe("with the deployment's default theme", () => {
    beforeEach(() => setCachedConfig({ defaultTheme: 'green' }));

    it('shows it signed out, whatever the system prefers', () => {
      expectInitialTheme('green-theme');
      setMatchMedia(true);
      expectInitialTheme('green-theme', '/login');
    });

    it.each([
      [{ defaultApplyThemeToConversations: true }, {}, GreenTheme.id],
      [{ defaultConversationAppearance: 'dark' }, {}, DarkTheme.id],
      [
        { defaultApplyThemeToConversations: true, defaultConversationAppearance: 'dark' },
        { applyThemeToConversations: false },
        DarkTheme.id,
      ],
      [
        { defaultConversationAppearance: 'dark' },
        { conversationAppearance: 'system' },
        LightTheme.id,
      ],
      [
        { defaultApplyThemeToConversations: 'true', defaultConversationAppearance: 'Dark' },
        {},
        LightTheme.id,
      ],
    ])(
      'applies cached defaults %j with device values %j at startup',
      (config, device, expected) => {
        setCachedConfig({ defaultTheme: 'green', ...config });
        setStoredSessionStore(ACTIVE_SESSION_STORE);
        setStoredSettings(device);
        expectInitialTheme(expected, '/');
        expectInitialTheme(GreenTheme.id, '/login');
      }
    );

    it.each([
      ['/connect?code=ABCD-EFGH', '', GreenTheme.id],
      ['/mindroom/connect/', '', GreenTheme.id, '/mindroom'],
      ['/', '#/connect/', GreenTheme.id],
      ['/', '#/connect/?code=ABCD-EFGH', GreenTheme.id, null],
      ['/', '#/pairing/connect?code=ABCD-EFGH', GreenTheme.id, '/pairing'],
      ['/connections/', '', LightTheme.id],
      ['/home/room/connect', '', LightTheme.id],
      ['/connect/extra/', '', LightTheme.id],
      ['/', '#/pairing/home/room/connect', LightTheme.id, '/pairing'],
    ])('brands only the pairing route at %s%s', (pathname, hash, expected, basename = '/') => {
      setStoredSessionStore(ACTIVE_SESSION_STORE);
      setCachedConfig({ defaultTheme: 'green', hashRouter: { enabled: !!hash, basename } });
      vi.stubGlobal('__APP_BASE_PATH__', hash ? '/' : basename);
      try {
        expectInitialTheme(expected, pathname, hash);
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it('does not query the system when a deployment or fixed theme takes precedence', () => {
      const matchMedia = vi.fn(() => ({ matches: true }));
      Object.defineProperty(window, 'matchMedia', { configurable: true, value: matchMedia });
      expectInitialTheme('green-theme');

      setStoredSessionStore(ACTIVE_SESSION_STORE);
      setStoredSettings({ useSystemTheme: false, themeId: 'silver-theme' });
      expectInitialTheme('silver-theme', '/');

      expect(matchMedia).not.toHaveBeenCalled();
    });

    it('defaults the frame to Green without tinting signed-in reading', () => {
      setStoredSessionStore(ACTIVE_SESSION_STORE);
      setStoredSettings({ useSystemTheme: true, isPeopleDrawer: false });

      expectInitialTheme('light-theme', '/');
      expect(document.body.classList.contains('green-theme')).toBe(false);
      expect(document.documentElement.style.getPropertyValue('--app-frame-bg-color')).toBe(
        GreenTheme.pageColor
      );
      expect(document.querySelector('meta[name="color-scheme"]')).toHaveProperty(
        'content',
        'light'
      );

      setMatchMedia(true);
      expectInitialTheme('dark-theme', '/');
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

  it('applies a cached custom default before startup and drops all the old overrides on refresh', () => {
    const root = document.documentElement;
    const body = document.body;
    const backgroundVar = color.Background.Container.slice(4, -1);
    const surfaceVar = color.Surface.Container.slice(4, -1);
    body.style.setProperty('--unrelated', 'keep');
    setCachedConfig({
      defaultTheme: 'custom',
      customTheme: {
        dark: true,
        palette: { Background: { Container: '#123' }, Surface: { Container: '#234' } },
        fonts: { body: 'Georgia', mono: 'Menlo' },
      },
    });
    const initial = resolveInitialTheme('/login');
    applyThemeToDom(initial);
    expect(root.matches('.custom-theme[data-theme-kind="dark"]')).toBe(true);
    expect(root.style.getPropertyValue('--app-bg-color')).toBe('#112233');
    expect(root.style.getPropertyValue('--app-primary-color')).toBe(initial.themePalette?.primary);
    expect(root.style.getPropertyValue('--font-body')).toBe('Georgia');
    expect(root.style.getPropertyValue('--font-mono')).toBe('Menlo');
    expect(body.style.getPropertyValue(surfaceVar)).toBe('#223344');
    expect(document.querySelector('meta[name="theme-color"]')?.getAttribute('content')).toBe(
      '#112233'
    );

    setCachedConfig({
      defaultTheme: 'custom',
      customTheme: { palette: { Background: { Container: '#bcd' } } },
    });
    applyThemeToDom(resolveInitialTheme('/login'));
    expect(root.matches('.custom-theme[data-theme-kind="light"]')).toBe(true);
    expect(root.style.getPropertyValue('--font-body')).toBe('');
    expect(root.style.getPropertyValue('--font-mono')).toBe('');
    expect(body.style.getPropertyValue(backgroundVar)).toBe('#BBCCDD');
    expect(body.style.getPropertyValue(surfaceVar)).toBe('');

    applyThemeToDom(LightTheme);
    expect([...root.classList]).toEqual([LightTheme.id]);
    expect(root.style.getPropertyValue('--app-primary-color')).toBe('');
    expect(body.style.getPropertyValue(backgroundVar)).toBe('');
    expect(body.style.getPropertyValue('--unrelated')).toBe('keep');
  });

  it.each([
    { config: {}, id: 'dark-theme' },
    { config: { defaultTheme: 'silver' }, id: 'silver-theme' },
  ])('uses $id when fixed Custom is gone without rewriting the saved choice', ({ config, id }) => {
    setStoredSessionStore(ACTIVE_SESSION_STORE);
    setStoredSettings({ useSystemTheme: false, themeId: 'custom-theme' });
    setCachedConfig({
      defaultTheme: 'custom',
      customTheme: { dark: true, fonts: { mono: 'Menlo' } },
    });
    setMatchMedia(true);
    expectInitialTheme('custom-theme', '/');
    const before = localStorage.getItem('settings');
    setCachedConfig(config);
    expectInitialTheme(id, '/');
    expect(localStorage.getItem('settings')).toBe(before);
  });

  it('does not revalidate unchanged cached JSON on repeated startup reads', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    setCachedConfig({ defaultTheme: 'custom' });
    expectInitialTheme('light-theme', '/login');
    expectInitialTheme('light-theme', '/login');
    expect(warn).toHaveBeenCalledExactlyOnceWith(
      '[theme] defaultTheme is "custom" without a valid customTheme; ignoring it.'
    );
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
    setStoredSettings('{"useSystemTheme":false,"themeId":"dark-theme"}');

    expectInitialTheme('dark-theme');
  });

  it('uses Light when System Theme is off and the fixed pick is unset', () => {
    setMatchMedia(true);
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
    'falls back to the system theme when the fixed theme id is %s',
    (themeId) => {
      setMatchMedia(true);
      setStoredSessionStore(ACTIVE_SESSION_STORE);
      setStoredSettings({ useSystemTheme: false, themeId });

      expectInitialTheme('dark-theme');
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
    const getItem = vi.spyOn(Storage.prototype, 'getItem');

    expectInitialTheme('light-theme', '/');
    expect(getItem).toHaveBeenCalledWith(SESSION_STORE_KEY);
    expect(getItem).not.toHaveBeenCalledWith('settings');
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
    setStoredSessionStore({
      ...ACTIVE_SESSION_STORE,
      sessions: [null, ...ACTIVE_SESSION_STORE.sessions],
    });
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

  it.each(['', 1])('ignores invalid activeSessionId %j even if a record matches it', (id) => {
    setStoredSessionStore({ sessions: [{ sessionId: id }], activeSessionId: id });
    setStoredSettings({ useSystemTheme: false, themeId: 'silver-theme' });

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

  it.each([
    { url: '/LOGIN/', branded: true },
    { url: '/mindroom/%6Cogin/?addAccount=1', basename: '/mindroom', branded: true },
    { url: '/elsewhere/login', basename: '/mindroom', branded: false },
    { url: '/home/login/next', branded: false },
    { url: '/home/#/login?addAccount=1', branded: false },
    { url: '/home/#/pairing/login?addAccount=1', hashBasename: '/pairing', branded: true },
    { url: '/login/#/home/', hashBasename: '/', branded: false },
    { url: '/#login', hashBasename: '/', branded: true },
    { url: '/#/login?loginToken=abc', hashBasename: '/', branded: true },
    { url: '/#/register?email=test@example.com', hashBasename: '/', branded: true },
    { url: '/#/reset-password?email=test@example.com', hashBasename: '/', branded: true },
    { url: '/login?return_to=/foo', branded: true },
  ])('uses the active router’s address at $url', ({ url, basename, hashBasename, branded }) => {
    setStoredSessionStore(ACTIVE_SESSION_STORE);
    setStoredSettings({ useSystemTheme: false, themeId: 'silver-theme' });
    setCachedConfig({
      defaultTheme: 'green',
      ...(hashBasename === undefined
        ? {}
        : { hashRouter: { enabled: true, basename: hashBasename } }),
    });
    vi.stubGlobal('__APP_BASE_PATH__', basename ?? '/');
    window.history.replaceState(null, '', url);
    const getItem = vi.spyOn(Storage.prototype, 'getItem');
    try {
      expectInitialTheme(branded ? GreenTheme.id : SilverTheme.id);
      if (branded) {
        expect(getItem).not.toHaveBeenCalledWith(SESSION_STORE_KEY);
        expect(getItem).not.toHaveBeenCalledWith('settings');
      }
    } finally {
      window.history.replaceState(null, '', '/');
      vi.unstubAllGlobals();
    }
  });

  it.each(THEMES)('applies $id to the DOM before syncing native bars and notifying', (theme) => {
    setStoredSessionStore(ACTIVE_SESSION_STORE);
    setStoredSettings({ useSystemTheme: false, themeId: theme.id });
    const root = document.documentElement;
    root.classList.add('desktop-shell', ...THEMES.map(({ id }) => id));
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
      const initial = resolveInitialTheme();
      expect(initial).toBe(theme);
      applyAppTheme(initial);
      expect(nativeSync).toHaveBeenCalledExactlyOnceWith(theme.kind);
      expect(heard).toHaveBeenCalledAfter(nativeSync);
      expect(heard).toHaveBeenCalledExactlyOnceWith(theme.kind, theme.kind, theme.name);
    } finally {
      unsubscribe();
    }
  });

  it.each([
    { frame: GreenTheme, reading: LightTheme, background: '#F8F8F8' },
    { frame: SilverTheme, reading: DarkTheme, background: '#1A1D21' },
  ])(
    'uses the $reading.name reading scheme for status icons with a $frame.name frame',
    ({ frame, reading, background }) => {
      setCachedConfig({ defaultTheme: frame.name });
      setStoredSessionStore(ACTIVE_SESSION_STORE);
      setMatchMedia(reading.kind === 'dark');
      expectInitialTheme(reading.id, '/');
      const { style } = document.documentElement;
      expect(style.getPropertyValue('--app-frame-bg-color')).toBe(frame.pageColor);
      expect(style.getPropertyValue('--app-bg-color')).toBe(background);
      expect(document.querySelector('meta[name="theme-color"]')).toHaveProperty(
        'content',
        background
      );
      expect(statusBarTheme.syncNativeStatusBarTheme).toHaveBeenLastCalledWith(reading.kind);
    }
  );

  it('keeps a light frame accent for the gutters while reading uses dark accents', () => {
    setCachedConfig({ defaultTheme: 'silver' });
    setStoredSessionStore(ACTIVE_SESSION_STORE);
    setMatchMedia(true);
    expectInitialTheme('dark-theme', '/');
    const { style } = document.documentElement;
    expect(style.getPropertyValue('--app-frame-accent-color')).toBe(primaryColors.silver);
    expect(style.getPropertyValue('--app-primary-color')).not.toBe(primaryColors.silver);
  });

  it('matches dark controls in the nearest theme, with Custom spared built-in colors', () => {
    applyThemeToDom(DarkTheme);
    const container = document.createElement('div');
    document.body.append(container);
    const control = document.createElement('button');
    container.append(control);
    const dark = inDarkTheme('button');
    const builtIn = inDarkTheme('button', BUILTIN_DARK_THEMES);
    try {
      expect(control.matches(dark)).toBe(true);
      expect(control.matches(builtIn)).toBe(true);
      container.dataset.workspaceTheme = '';
      container.dataset.themeKind = 'light';
      expect(control.matches(dark)).toBe(false);
      container.dataset.themeKind = 'dark';
      container.classList.add('custom-theme');
      expect(control.matches(dark)).toBe(true);
      expect(control.matches(builtIn)).toBe(false);
      applyThemeToDom(LightTheme);
      expect(control.matches(dark)).toBe(true);
      expect(control.matches(builtIn)).toBe(false);
    } finally {
      container.remove();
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
