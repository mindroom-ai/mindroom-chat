// @vitest-environment jsdom
import { act, cleanup, render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { createStore, Provider as JotaiProvider } from 'jotai';
import { RouterProvider } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { ClientConfigProvider, type ClientConfig } from '../config/useClientConfig';
import { putSession } from '../matrix/session/sessions';
import { getSettings, settingsAtom } from '../preferences/settings';
import { applyAppTheme } from '../theme/appliedTheme';
import { resolveInitialTheme } from '../theme/themeBootstrap';
import { deploymentThemesAtom, resolveDeploymentThemes } from '../theme/useTheme';
import { PersistentParticleBackgroundProvider } from '../ui/particle-background/PersistentParticleBackground';
import { AppTheme } from './App';
import { ConfigConfigLoading } from './ConfigConfig';
import { createRouter } from './Router';

// Keep the unrelated pages and startup I/O out of these navigation tests.
vi.mock('../local-mindroom/ConnectPage', () => ({
  ConnectPage: () => <p>pairing page</p>,
}));
vi.mock('../account/auth/AuthLayout', () => ({ AuthLayout: () => <p>sign-in pages</p> }));
vi.mock('../account/auth/login/Login', () => ({ Login: () => null }));
vi.mock('../account/auth/register/Register', () => ({ Register: () => null }));
vi.mock('../account/auth/reset-password/ResetPassword', () => ({ ResetPassword: () => null }));
vi.mock('./clientPages', () => ({ SignedInChrome: () => null }));
vi.mock('../room/Room', () => ({ Room: () => null }));
vi.mock('matrix-js-sdk/lib/http-api/interface', () => ({
  HttpApiEvent: { SessionLoggedOut: 'Session.logged_out' },
}));
vi.mock('../account/lifecycle/initMatrix', () => ({
  initClient: () => new Promise<never>(() => undefined),
}));
vi.mock('./SpecVersions', () => ({
  SpecVersions: ({ children }: { children: ReactNode }) => children,
}));
vi.mock('../ui/particle-background/ParticleBackground', () => ({
  MindRoomParticleBackground: () => <canvas data-testid="startup-particles" />,
}));

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  window.localStorage.clear();
  window.history.replaceState(null, '', '/');
});

it('keeps the canvas and line from config loading through the root replace into client startup', async () => {
  vi.useFakeTimers();
  const config = { splash: { loadingMessages: ['First line', 'Second line'] } };
  localStorage.setItem('io.mindroom.client-config:/config.json', JSON.stringify(config));
  putSession({
    baseUrl: 'https://example.org',
    userId: '@user:example.org',
    deviceId: 'DEVICE',
    accessToken: 'token',
  });
  const random = vi.spyOn(Math, 'random').mockReturnValue(0.1);
  const router = createRouter(config);
  const navigate = router.navigate.bind(router);
  vi.spyOn(router, 'navigate').mockImplementation(async (to, options) => {
    await new Promise<void>((resolve) => setTimeout(resolve, 1));
    if (typeof to === 'number') await navigate(to);
    else await navigate(to, options);
  });
  const startup = (children: ReactNode) => (
    <PersistentParticleBackgroundProvider>{children}</PersistentParticleBackgroundProvider>
  );
  const { rerender } = render(startup(<ConfigConfigLoading />));
  const canvas = screen.getByTestId('startup-particles');
  expect(screen.getByText('First line')).toBeTruthy();
  random.mockReturnValue(0.9);

  // Let a commit with no loading surface span a macrotask.
  rerender(startup(null));
  await act(async () => vi.advanceTimersByTimeAsync(1));
  expect(screen.getByTestId('startup-particles')).toBe(canvas);

  rerender(
    startup(
      <ClientConfigProvider value={config}>
        <RouterProvider router={router} useTransitions={false} />
      </ClientConfigProvider>
    )
  );
  expect(router.state.location.pathname).toBe('/');
  expect(screen.getByText('First line')).toBeTruthy();
  await act(async () => vi.advanceTimersByTimeAsync(1));
  expect(router.state.historyAction).toBe('REPLACE');
  expect(screen.getByRole('button', { name: 'Startup recovery options' })).toHaveProperty(
    'disabled',
    false
  );
  expect(screen.getByText('First line')).toBeTruthy();
  await act(async () => vi.advanceTimersByTimeAsync(100));
  expect(screen.getByTestId('startup-particles')).toBe(canvas);

  rerender(startup(null));
  router.dispose();
  await act(async () => vi.advanceTimersByTimeAsync(100));
  expect(screen.queryByTestId('startup-particles')).toBeNull();
  rerender(startup(<ConfigConfigLoading />));
  expect(screen.getByTestId('startup-particles')).not.toBe(canvas);
  expect(screen.getByText('Second line')).toBeTruthy();
});

it.each([
  { url: '/LOGIN/', expected: 'green' },
  { url: '/mindroom/%6Cogin/?addAccount=1', base: '/mindroom', expected: 'green' },
  { url: '/home/#/login?addAccount=1', expected: 'silver' },
  { url: '/home/#/pairing/login?addAccount=1', hashBase: '/pairing', expected: 'green' },
  { url: '/#/pairing/login/?addAccount=1', hashBase: 'pairing', expected: 'green' },
  { url: '/#/pairing/home/', hashBase: 'pairing', expected: 'silver' },
  { url: '/login/#/home/', hashBase: '/', expected: 'silver' },
  { url: '/mindroom/connect?code=ABCD-EFGH', base: '/mindroom', expected: 'green' },
])(
  'keeps the same theme from startup to the mounted router at $url',
  ({ url, base, hashBase, expected }) => {
    const config: ClientConfig = {
      defaultTheme: 'green',
      ...(hashBase === undefined ? {} : { hashRouter: { enabled: true, basename: hashBase } }),
    };
    vi.stubGlobal('__APP_BASE_PATH__', base ?? '/');
    window.history.replaceState(null, '', url);
    localStorage.setItem('io.mindroom.client-config:/config.json', JSON.stringify(config));
    localStorage.setItem(
      'settings',
      JSON.stringify({
        useSystemTheme: false,
        themeId: 'silver-theme',
        applyThemeToConversations: true,
      })
    );
    putSession({
      baseUrl: 'https://example.org',
      userId: '@alice:example.org',
      deviceId: 'DEVICE',
      accessToken: 'token',
    });
    const store = createStore();
    store.set(deploymentThemesAtom, resolveDeploymentThemes(config));
    store.set(settingsAtom, getSettings());
    const router = createRouter(config);
    try {
      applyAppTheme(resolveInitialTheme());
      const initial = document.documentElement.dataset.themeName;
      const { unmount } = render(
        <JotaiProvider store={store}>
          <AppTheme router={router}>{null}</AppTheme>
        </JotaiProvider>
      );
      expect([initial, document.documentElement.dataset.themeName]).toEqual([expected, expected]);
      unmount();
    } finally {
      router.dispose();
      vi.unstubAllGlobals();
    }
  }
);

it.each([
  { desktop: true, basename: '/separate-app/', hash: '', expected: '/separate-app' },
  { desktop: true, basename: '/', hash: '', expected: '' },
  { desktop: false, basename: '/', hash: '', expected: undefined },
  { desktop: true, basename: '/', hash: '#/login/existing.example', expected: undefined },
])(
  'only moves a desktop account launch into an empty hash: %j',
  ({ desktop, basename, hash, expected }) => {
    vi.stubGlobal('mindroomDesktop', desktop ? {} : undefined);
    const route = `/login/${encodeURIComponent('https://other.example:8448/matrix-api')}`;
    const query = '?account=opal';
    window.history.replaceState(null, '', `${route}${query}${hash}`);
    const router = createRouter({ hashRouter: { enabled: true, basename } });
    try {
      if (expected === undefined) {
        expect(window.location.pathname).toBe(route);
        expect(window.location.search).toBe(query);
        expect(window.location.hash).toBe(hash);
        return;
      }
      expect(window.location.pathname).toBe('/');
      expect(window.location.search).toBe('');
      expect(window.location.hash).toBe(`#${expected}${route}${query}`);
      expect(router.state.matches.at(-1)?.route.path).toBe('/login/:server?/');
      expect(router.state.location.search).toBe(query);
    } finally {
      router.dispose();
      vi.unstubAllGlobals();
    }
  }
);
