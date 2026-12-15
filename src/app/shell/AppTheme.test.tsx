// @vitest-environment jsdom
import React from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { Provider as JotaiProvider, createStore } from 'jotai';
import { SplashScreen } from '@capacitor/splash-screen';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DarkTheme,
  GreenTheme,
  LightTheme,
  MidnightTheme,
  SilverTheme,
  customThemeAtom,
  deploymentThemeAtom,
  themePreviewAtom,
  useTheme,
} from '../theme/useTheme';
import { getSettings, settingsAtom } from '../preferences/settings';
import { putSession, removeSession } from '../matrix/session/sessions';
import { deploymentCustomTheme } from '../theme/customTheme';
import { applyAppTheme } from '../theme/appliedTheme';
import * as nativeSso from '../native/nativeSso';
import App, { AppTheme } from './App';

vi.mock('@capacitor/splash-screen', () => ({ SplashScreen: { hide: vi.fn() } }));

vi.mock('../theme/appliedTheme', () => ({
  applyAppTheme: vi.fn(),
}));

vi.mock('./Router', () => ({
  createRouter: vi.fn(),
}));

vi.mock('../config/ClientConfigLoader', () => ({
  ClientConfigLoader: () => <div>App shell</div>,
  readCachedClientConfig: () => undefined,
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

const renderTheme = (store = createStore()): ReactTestRenderer => {
  let renderer!: ReactTestRenderer;
  act(() => {
    renderer = create(
      <JotaiProvider store={store}>
        <AppTheme>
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
    store.set(settingsAtom, { ...getSettings(), useSystemTheme: false, themeId: DarkTheme.id });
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
    store.set(settingsAtom, { ...getSettings(), useSystemTheme: false, themeId: DarkTheme.id });
    const renderer = renderTheme(store);

    act(() => store.set(themePreviewAtom, SilverTheme.id));
    expect(lastApplied()).toBe(SilverTheme);
    expect(providedTheme(renderer)).toBe(SilverTheme.id);
    expect(store.get(settingsAtom).themeId).toBe(DarkTheme.id);

    act(() => store.set(themePreviewAtom, undefined));
    expect(lastApplied()).toBe(DarkTheme);
    expect(providedTheme(renderer)).toBe(DarkTheme.id);
  });

  it('reapplies a chosen or previewed Custom on same-ID config updates', () => {
    installColorScheme(false);
    signIn();
    const store = createStore();
    const first = deploymentCustomTheme({ customTheme: { fonts: { mono: 'Menlo' } } });
    const next = deploymentCustomTheme({ customTheme: { fonts: { mono: 'Consolas' } } });
    store.set(customThemeAtom, first);
    store.set(settingsAtom, { ...getSettings(), useSystemTheme: false, themeId: 'custom-theme' });
    const renderer = renderTheme(store);
    expect(lastApplied()).toBe(first);
    act(() => store.set(customThemeAtom, next));
    expect(lastApplied()).toBe(next);
    expect(providedTheme(renderer)).toBe('custom-theme');

    act(() => {
      store.set(settingsAtom, { ...getSettings(), useSystemTheme: false, themeId: DarkTheme.id });
      store.set(themePreviewAtom, 'custom-theme');
    });
    expect(lastApplied()).toBe(next);
    act(() => store.set(customThemeAtom, first));
    expect(lastApplied()).toBe(first);
    act(() => store.set(customThemeAtom, undefined));
    expect(lastApplied()).toBe(DarkTheme);
  });

  it('follows the system switching between light and dark', () => {
    const changeScheme = installColorScheme(false);
    signIn();
    const store = createStore();
    store.set(settingsAtom, {
      ...getSettings(),
      useSystemTheme: true,
      darkThemeId: MidnightTheme.id,
    });
    renderTheme(store);
    expect(lastApplied()).toBe(LightTheme);

    act(() => changeScheme(true));
    expect(lastApplied()).toBe(MidnightTheme);
  });

  it('uses the system theme signed out and the settings theme once signed in', () => {
    installColorScheme(true);
    const store = createStore();
    store.set(settingsAtom, { ...getSettings(), useSystemTheme: false, themeId: SilverTheme.id });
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

  it("shows the deployment's default theme signed out and until a theme is picked", () => {
    installColorScheme(false);
    const store = createStore();
    store.set(deploymentThemeAtom, GreenTheme);
    store.set(settingsAtom, { ...getSettings(), useSystemTheme: true });
    renderTheme(store);
    expect(lastApplied()).toBe(GreenTheme);

    act(() => {
      signIn();
    });
    expect(lastApplied()).toBe(GreenTheme);

    act(() => {
      store.set(settingsAtom, { ...store.get(settingsAtom), lightThemeId: SilverTheme.id });
    });
    expect(lastApplied()).toBe(SilverTheme);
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

it('keeps the app shell mounted when the desktop profiles chunk fails to load', async () => {
  vi.stubGlobal('mindroomDesktop', {
    profiles: {},
    isWindowFocused: () => true,
    onShellEvent: () => () => undefined,
  });
  const onCaughtError = vi.fn();
  try {
    render(<App />, { onCaughtError });
    await waitFor(() => expect(onCaughtError).toHaveBeenCalledOnce());
    expect(screen.getByText('App shell')).toBeTruthy();
  } finally {
    cleanup();
    vi.unstubAllGlobals();
  }
});
