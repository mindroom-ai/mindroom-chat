// @vitest-environment jsdom
import React from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { Provider as JotaiProvider, createStore } from 'jotai';
import { createMemoryRouter } from 'react-router-dom';
import { SplashScreen } from '@capacitor/splash-screen';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DarkTheme,
  GreenTheme,
  LightTheme,
  MidnightTheme,
  SilverTheme,
  deploymentThemesAtom,
  resolveDeploymentThemes,
  themePreviewAtom,
  useTheme,
} from '../theme/useTheme';
import { getSettings, settingsAtom } from '../preferences/settings';
import { putSession, removeSession } from '../matrix/session/sessions';
import { applyAppTheme } from '../theme/appliedTheme';
import { CONNECT_PATH } from '../routes/paths';
import * as nativeSso from '../native/nativeSso';
import App, { AppTheme } from './App';
import { AUTH_ROUTE_ID } from '../routes/brandedRoutes';

vi.mock('@capacitor/splash-screen', () => ({ SplashScreen: { hide: vi.fn() } }));

vi.mock('../theme/appliedTheme', () => ({
  applyAppTheme: vi.fn(),
}));

vi.mock('./Router', () => ({
  createRouter: vi.fn(),
}));

vi.mock('../config/ClientConfigLoader', async (original) => ({
  ...(await original<typeof import('../config/ClientConfigLoader')>()),
  ClientConfigLoader: () => <div>App shell</div>,
}));

vi.mock('../desktop-profiles/ProfilesHost', () => {
  throw new Error('Profiles chunk unavailable');
});

vi.mock('../notifications/notices/NoticeBanners', () => ({
  NoticeLayout: ({ children }: { children: React.ReactNode }) => children,
}));

vi.mock('./NewVersionNotice', () => ({
  NewVersionNotice: () => null,
}));

vi.mock('./AppErrorBoundary', () => ({
  AppErrorBoundary: ({ children }: { children: React.ReactNode }) => children,
}));

vi.mock('./ConfigConfig', () => ({
  ConfigConfigError: () => null,
  ConfigConfigLoading: () => null,
}));

/** A `prefers-color-scheme: dark` query whose answer the test changes. */
const installColorScheme = (dark: boolean) => {
  const listeners = new Set<() => void>();
  const query = {
    get matches() {
      return dark;
    },
    addEventListener: (_type: string, listener: () => void) => listeners.add(listener),
    removeEventListener: (_type: string, listener: () => void) => listeners.delete(listener),
  };
  window.matchMedia = vi.fn(() => query) as unknown as typeof window.matchMedia;
  return (nextDark: boolean) => {
    dark = nextDark;
    listeners.forEach((listener) => listener());
  };
};

function ProvidedTheme() {
  return <div data-theme={useTheme().id} />;
}

/** The case's tree, unmounted after it so that it cannot react to a later case's changes. */
let mounted: ReactTestRenderer | undefined;

const renderTheme = (
  store = createStore(),
  router?: ReturnType<typeof createMemoryRouter>
): ReactTestRenderer => {
  let renderer!: ReactTestRenderer;
  act(() => {
    renderer = create(
      <JotaiProvider store={store}>
        <AppTheme router={router}>
          <ProvidedTheme />
        </AppTheme>
      </JotaiProvider>
    );
  });
  mounted = renderer;
  return renderer;
};

const providedTheme = (renderer: ReactTestRenderer) =>
  renderer.root.find((node) => node.props['data-theme'] !== undefined).props['data-theme'];

const lastApplied = () => vi.mocked(applyAppTheme).mock.calls.at(-1)?.[0];

const signIn = () =>
  putSession({
    baseUrl: 'https://example.org',
    userId: '@alice:example.org',
    deviceId: 'DEVICE',
    accessToken: 'token',
  });

describe('AppTheme', () => {
  beforeEach(() => {
    window.localStorage.clear();
    vi.mocked(applyAppTheme).mockClear();
  });

  afterEach(() => {
    act(() => mounted?.unmount());
    mounted = undefined;
    window.localStorage.clear();
  });

  it('applies a changed theme setting without a reload', () => {
    installColorScheme(false);
    signIn();
    const store = createStore();
    store.set(settingsAtom, {
      ...getSettings(),
      useSystemTheme: false,
      themeId: DarkTheme.id,
      applyThemeToConversations: true,
    });
    const renderer = renderTheme(store);
    expect(lastApplied()).toBe(DarkTheme);
    expect(providedTheme(renderer)).toBe(DarkTheme.id);

    act(() => {
      store.set(settingsAtom, { ...store.get(settingsAtom), themeId: SilverTheme.id });
    });
    expect(lastApplied()).toBe(SilverTheme);
    expect(providedTheme(renderer)).toBe(SilverTheme.id);
  });

  it('shows a theme for a look, stores nothing, and returns to the chosen one', () => {
    installColorScheme(false);
    signIn();
    const store = createStore();
    store.set(settingsAtom, {
      ...getSettings(),
      useSystemTheme: false,
      themeId: DarkTheme.id,
      applyThemeToConversations: true,
    });
    const renderer = renderTheme(store);

    act(() => store.set(themePreviewAtom, SilverTheme.id));
    expect(lastApplied()).toBe(SilverTheme);
    expect(providedTheme(renderer)).toBe(SilverTheme.id);
    expect(store.get(settingsAtom).themeId).toBe(DarkTheme.id);

    act(() => store.set(themePreviewAtom, undefined));
    expect(lastApplied()).toBe(DarkTheme);
    expect(providedTheme(renderer)).toBe(DarkTheme.id);
  });

  it('reapplies a preview on same-ID config updates and ends it if Custom is removed', () => {
    installColorScheme(false);
    signIn();
    const store = createStore();
    const first = resolveDeploymentThemes({ customTheme: { fonts: { mono: 'Menlo' } } });
    const next = resolveDeploymentThemes({ customTheme: { fonts: { mono: 'Consolas' } } });
    store.set(deploymentThemesAtom, first);
    store.set(settingsAtom, {
      ...getSettings(),
      useSystemTheme: false,
      themeId: DarkTheme.id,
      applyThemeToConversations: true,
    });
    store.set(themePreviewAtom, 'custom-theme');
    renderTheme(store);
    expect(lastApplied()).toBe(first.customTheme);
    act(() => store.set(deploymentThemesAtom, next));
    expect(lastApplied()).toBe(next.customTheme);
    act(() => store.set(deploymentThemesAtom, resolveDeploymentThemes(undefined)));
    expect(lastApplied()).toBe(DarkTheme);
  });

  it('replaces cached Custom live, including a kind flip and removal, without rewriting the system pick', () => {
    const changeScheme = installColorScheme(true);
    signIn();
    const store = createStore();
    const config = (dark: boolean, mono: string) => ({
      defaultTheme: 'custom',
      customTheme: { dark, fonts: { mono } },
    });
    localStorage.setItem(
      'io.mindroom.client-config:/config.json',
      JSON.stringify(config(true, 'Menlo'))
    );
    store.set(settingsAtom, {
      ...getSettings(),
      useSystemTheme: true,
      darkThemeId: 'custom-theme',
      applyThemeToConversations: true,
    });
    const saved = localStorage.getItem('settings');
    renderTheme(store);
    expect(lastApplied()).toMatchObject({ name: 'custom', kind: 'dark', fonts: { mono: 'Menlo' } });

    const fresh = resolveDeploymentThemes(config(true, 'Consolas'));
    act(() => store.set(deploymentThemesAtom, fresh));
    expect(lastApplied()).toBe(fresh.customTheme);

    const light = resolveDeploymentThemes(config(false, 'Monaco'));
    act(() => store.set(deploymentThemesAtom, light));
    expect(lastApplied()).toBe(DarkTheme);
    act(() => changeScheme(false));
    expect(lastApplied()).toBe(light.customTheme);

    act(() => store.set(deploymentThemesAtom, resolveDeploymentThemes({})));
    expect(lastApplied()).toBe(LightTheme);
    expect(localStorage.getItem('settings')).toBe(saved);
  });

  it('follows the system switching between light and dark', () => {
    const changeScheme = installColorScheme(false);
    signIn();
    const store = createStore();
    store.set(settingsAtom, {
      ...getSettings(),
      useSystemTheme: true,
      darkThemeId: MidnightTheme.id,
      applyThemeToConversations: true,
    });
    renderTheme(store);
    expect(lastApplied()).toBe(LightTheme);

    act(() => changeScheme(true));
    expect(lastApplied()).toBe(MidnightTheme);
  });

  it('uses the system theme signed out and the settings theme once signed in', () => {
    installColorScheme(true);
    const store = createStore();
    store.set(settingsAtom, {
      ...getSettings(),
      useSystemTheme: false,
      themeId: SilverTheme.id,
      applyThemeToConversations: true,
    });
    const renderer = renderTheme(store);
    expect(lastApplied()).toBe(DarkTheme);

    let sessionId = '';
    act(() => {
      sessionId = signIn().sessionId;
    });
    expect(lastApplied()).toBe(SilverTheme);
    expect(providedTheme(renderer)).toBe(SilverTheme.id);

    act(() => {
      removeSession(sessionId);
    });
    expect(lastApplied()).toBe(DarkTheme);
  });

  it('keeps deployment branding on Add account and pairing with an active session', async () => {
    installColorScheme(false);
    signIn();
    const store = createStore();
    store.set(deploymentThemesAtom, resolveDeploymentThemes({ defaultTheme: 'green' }));
    window.history.replaceState(null, '', '/login/?addAccount=1');
    const router = createMemoryRouter(
      [
        { id: AUTH_ROUTE_ID, path: '/login/', element: null },
        { path: CONNECT_PATH, element: null },
        { path: '/home/', element: null },
      ],
      { initialEntries: ['/login/?addAccount=1'] }
    );
    try {
      renderTheme(store);
      expect(lastApplied()).toBe(GreenTheme);
      act(() => mounted?.unmount());
      const renderer = renderTheme(store, router);
      expect(providedTheme(renderer)).toBe(GreenTheme.id);

      // The router, not a second listener on window.location, owns navigation after startup.
      await act(() => router.navigate('/home/'));
      expect(providedTheme(renderer)).toBe(LightTheme.id);
      await act(() => router.navigate('/connect?code=ABCD-EFGH'));
      expect(lastApplied()).toBe(GreenTheme);
      await act(() => router.navigate('/home/'));
      expect(providedTheme(renderer)).toBe(LightTheme.id);
      await act(() => router.navigate('/login/?addAccount=1'));
      expect(lastApplied()).toBe(GreenTheme);
    } finally {
      router.dispose();
      window.history.replaceState(null, '', '/');
    }
  });

  it('keeps a neutral reading scheme while previewing a workspace and switching the system', () => {
    const changeScheme = installColorScheme(false);
    const store = createStore();
    store.set(deploymentThemesAtom, resolveDeploymentThemes({ defaultTheme: 'green' }));
    const renderer = renderTheme(store);
    expect(lastApplied()).toBe(GreenTheme);

    act(() => {
      signIn();
    });
    expect(lastApplied()).toMatchObject({ name: 'light', workspace: GreenTheme });
    expect(providedTheme(renderer)).toBe(LightTheme.id);

    act(() => store.set(themePreviewAtom, SilverTheme.id));
    expect(lastApplied()).toMatchObject({ name: 'light', workspace: SilverTheme });
    act(() => store.set(themePreviewAtom, undefined));
    expect(lastApplied()).toMatchObject({ name: 'light', workspace: GreenTheme });
    expect(localStorage.getItem('settings')).toBeNull();

    act(() => changeScheme(true));
    expect(lastApplied()).toMatchObject({ name: 'dark', workspace: GreenTheme });

    act(() =>
      store.set(
        deploymentThemesAtom,
        resolveDeploymentThemes({
          defaultTheme: 'green',
          defaultConversationAppearance: 'light',
        })
      )
    );
    expect(lastApplied()).toMatchObject({ name: 'light', workspace: GreenTheme });
    act(() =>
      store.set(
        deploymentThemesAtom,
        resolveDeploymentThemes({
          defaultTheme: 'green',
          defaultApplyThemeToConversations: true,
        })
      )
    );
    expect(lastApplied()).toBe(GreenTheme);
    act(() => store.set(themePreviewAtom, SilverTheme.id));
    expect(lastApplied()).toBe(SilverTheme);
    act(() => store.set(themePreviewAtom, undefined));
    expect(lastApplied()).toBe(GreenTheme);
    expect(localStorage.getItem('settings')).toBeNull();
  });
});

describe('App launch splash', () => {
  afterEach(() => {
    act(() => mounted?.unmount());
    mounted = undefined;
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it.each([true, false])('hides the splash on mount only for a native app (%s)', async (native) => {
    vi.spyOn(nativeSso, 'isNativeApp').mockReturnValue(native);
    const hide = vi.mocked(SplashScreen.hide);
    hide.mockReset().mockRejectedValue(new Error('No splash to hide'));
    // No frames arrive while the Android 12 launch screen is up.
    vi.stubGlobal('requestAnimationFrame', () => 1);
    await act(async () => {
      mounted = create(<App />);
    });
    expect(hide).toHaveBeenCalledTimes(native ? 1 : 0);
  });
});

it.each([true, false])(
  'keeps the app shell mounted when the desktop profiles chunk fails to load (reporting supported: %s)',
  async (supported) => {
    vi.mocked(SplashScreen.hide).mockResolvedValue(undefined);
    const reportAccount = vi
      .fn()
      .mockRejectedValueOnce(new Error('IPC unavailable'))
      .mockResolvedValue({ ok: true });
    vi.stubGlobal('mindroomDesktop', {
      profiles: supported ? { reportAccount } : {},
      isWindowFocused: () => true,
      onShellEvent: () => () => undefined,
    });
    const onCaughtError = vi.fn();
    try {
      render(<App />, { onCaughtError });
      await waitFor(() => expect(onCaughtError).toHaveBeenCalledOnce());
      expect(screen.getByText('App shell')).toBeTruthy();
      if (supported) {
        expect(reportAccount).toHaveBeenCalledOnce();
        window.dispatchEvent(new Event('focus'));
        await waitFor(() => expect(reportAccount).toHaveBeenCalledTimes(2));
      }
    } finally {
      cleanup();
      vi.unstubAllGlobals();
    }
  }
);
