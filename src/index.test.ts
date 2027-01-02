// @vitest-environment jsdom

import { createElement } from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { createBrowserRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ClientConfigLoader } from './app/config/ClientConfigLoader';
import { isConnectionsHandoff } from './app/routes/pathUtils';
import { importBeforeTests } from './test/utils/importBeforeTests';
import { DEBUG_MODE_KEY } from './app/diagnostics/debugMode';

const mocks = vi.hoisted(() => ({
  isNativeIOS: vi.fn(),
  isNativeApp: vi.fn(() => false),
  registerNativeAppUrlCallbacks: vi.fn(),
  installFlightRecorder: vi.fn(),
  initializeDeepTraceRecorder: vi.fn(),
  installIndexedDbLossRecovery: vi.fn(),
  readRecoveryReloadAge: vi.fn(),
  recordDeepTraceEvent: vi.fn(),
  isServiceWorkerEnabled: vi.fn(),
  render: vi.fn(),
  createRoot: vi.fn(),
  getActiveSession: vi.fn(),
  readSnapshot: vi.fn(),
  waitForServiceWorkerControl: vi.fn(),
  pruneAvatarCaches: vi.fn(),
  startMemorySampler: vi.fn(),
}));

vi.mock('react-dom/client', () => ({
  createRoot: mocks.createRoot,
}));

vi.mock('@capacitor/app', () => ({
  App: {},
}));

vi.mock('./app/native/nativeSso', () => ({
  isNativeIOS: mocks.isNativeIOS,
  isNativeApp: mocks.isNativeApp,
  registerNativeAppUrlCallbacks: mocks.registerNativeAppUrlCallbacks,
}));

vi.mock('./app/native/desktopHistoryButtons', () => ({
  walkHistoryOnMouseButtons: vi.fn(),
}));

vi.mock('./app/diagnostics/flightRecorder', () => ({
  installFlightRecorder: mocks.installFlightRecorder,
}));

vi.mock('./app/diagnostics/deepTrace', () => ({
  initializeDeepTraceRecorder: mocks.initializeDeepTraceRecorder,
  recordDeepTraceEvent: mocks.recordDeepTraceEvent,
}));

vi.mock('./app/diagnostics/memorySampler', () => ({
  startMemorySampler: mocks.startMemorySampler,
}));

vi.mock('./app/account/lifecycle/indexedDbLossRecovery', () => ({
  installIndexedDbLossRecovery: mocks.installIndexedDbLossRecovery,
  readRecoveryReloadAge: mocks.readRecoveryReloadAge,
}));

vi.mock('./app/theme/themeBootstrap', () => ({
  resolveInitialTheme: vi.fn(),
}));

vi.mock('./app/theme/appliedTheme', () => ({
  applyAppTheme: vi.fn(),
}));

vi.mock('./app/event-store/engine/prefetchSettingsStorage', () => ({
  migratePrefetchSettingsStorage: vi.fn(),
}));

vi.mock('./app/notifications/push/iosPush', () => ({
  migrateLegacyIOSPushEnabled: vi.fn(),
}));

vi.mock('./app/config/runtimeConfig', () => ({
  isServiceWorkerEnabled: mocks.isServiceWorkerEnabled,
  getServiceWorkerNavigationFallbackExcludePaths: () => [],
}));

vi.mock('./app/matrix/session/sessions', () => ({
  getActiveSession: mocks.getActiveSession,
  readSnapshot: mocks.readSnapshot,
  subscribeToSessionStore: vi.fn(),
}));

vi.mock('./sw/swSession', () => ({
  answerServiceWorkerSessionRequests: vi.fn(),
  pushSessionToSW: vi.fn(),
  waitForServiceWorkerControl: mocks.waitForServiceWorkerControl,
}));

vi.mock('./app/config/appVersion', () => ({
  APP_BUILD_VERSION: 'test-build',
}));

vi.mock('./app/shell/App', () => ({
  default: () => null,
}));

vi.mock('./app/i18n/i18n', () => ({}));

vi.mock('./app/theme/Typography.css', () => ({}));

// Every case imports index.tsx afresh, so a collaborator left real would load its modules inside
// each case's time limit.
vi.mock('./app/diagnostics/sdkDebugLogging', () => ({}));

vi.mock('./app/plugins/registry', () => ({}));

vi.mock('./sw/avatarCache', () => ({
  pruneAvatarCaches: mocks.pruneAvatarCaches,
}));

vi.mock('./app/matrix/session/pluginStorage', () => ({
  deletePluginStorageOfRemovedAccounts: vi.fn(),
}));

vi.mock('./app/bug-reports/error-reporting/errorReporting', () => ({
  installErrorCapture: vi.fn(),
}));

vi.mock('./app/config/appUpdate', () => ({
  watchForNewVersion: vi.fn(),
}));

vi.mock('./app/native/nativeUpdate', () => ({
  watchNativeUpdate: vi.fn(),
}));

// With every startup step mocked and no root element yet, this start does nothing the cases see.
importBeforeTests(() => import('./index'));

describe('application bootstrap', () => {
  const originalServiceWorker = Object.getOwnPropertyDescriptor(navigator, 'serviceWorker');
  // A startup step that throws is only logged, so the service worker cases check that none did.
  const warn = vi.spyOn(console, 'warn');

  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    document.body.innerHTML = '<div id="root"></div>';
    mocks.isNativeIOS.mockReturnValue(false);
    mocks.isNativeApp.mockReturnValue(false);
    mocks.isServiceWorkerEnabled.mockReturnValue(false);
    mocks.createRoot.mockReturnValue({ render: mocks.render });
    mocks.getActiveSession.mockReturnValue(undefined);
    mocks.readSnapshot.mockReturnValue({ sorted: [], unrecognized: [], writable: true });
    window.sessionStorage.clear();
  });

  afterEach(() => {
    window.localStorage.removeItem(DEBUG_MODE_KEY);
    vi.unstubAllGlobals();
    document.body.removeAttribute('style');
    delete document.documentElement.dataset.shell;
    if (originalServiceWorker) {
      Object.defineProperty(navigator, 'serviceWorker', originalServiceWorker);
    } else {
      Reflect.deleteProperty(navigator, 'serviceWorker');
    }
  });

  it.each([
    ['MacIntel', 'Chrome/140.0 Safari/537.36', 0, '/', false, 'filter'],
    ['MacIntel', 'Chromium/140.0', 0, '/', false, 'filter'],
    ['MacIntel', 'Version/26.0 Safari/605.1.15', 0, '/', false, ''],
    ['MacIntel', 'Firefox/140.0', 0, '/', false, ''],
    ['Win32', 'Chrome/140.0', 0, '/', false, ''],
    ['MacIntel', 'Chrome/140.0', 5, '/', false, ''],
    ['MacIntel', 'Chrome/140.0 Electron/42.0', 0, '/', true, 'filter'],
    ['MacIntel', 'Chrome/140.0 Electron/42.0', 0, '/quick-capture/', true, ''],
    ['MacIntel', 'Chrome/140.0 Electron/42.0', 0, '/shell-approval/', true, ''],
    ['MacIntel', 'Chrome/140.0 Safari/537.36', 0, '/quick-capture/', false, 'filter'],
    ['Win32', 'Chrome/140.0 Electron/42.0', 0, '/', true, ''],
  ])(
    'sets the body compositor hint before mount (%s, %s, %i touch points, %s)',
    async (platform, userAgent, maxTouchPoints, path, desktop, hint) => {
      vi.stubGlobal('navigator', { platform, userAgent, maxTouchPoints });
      if (desktop) vi.stubGlobal('mindroomDesktop', { onShellEvent: vi.fn(() => vi.fn()) });
      mocks.render.mockImplementationOnce(() => {
        expect(document.body.style.willChange).toBe(hint);
        expect(document.body.style.filter).toBe('');
      });

      const originalUrl = window.location.href;
      window.history.replaceState(null, '', path);
      try {
        await import('./index');
        expect(mocks.render).toHaveBeenCalledOnce();
      } finally {
        window.history.replaceState(null, '', originalUrl);
      }
    }
  );

  it.each([
    ['native app (iOS or Android)', true, false, 1],
    ['another platform', false, false, 0],
    ['another platform with debug mode on', false, true, 1],
  ])('installs the flight recorder on %s', async (_platform, nativeApp, debugMode, installs) => {
    mocks.isNativeApp.mockReturnValue(nativeApp);
    if (debugMode) window.localStorage.setItem(DEBUG_MODE_KEY, '1');

    await import('./index');

    expect(mocks.installFlightRecorder).toHaveBeenCalledTimes(installs);
    expect(mocks.initializeDeepTraceRecorder).toHaveBeenCalledTimes(installs);
    expect(mocks.startMemorySampler).toHaveBeenCalledTimes(installs);
    expect(mocks.createRoot).toHaveBeenCalledOnce();
  });

  it.each([
    ['prunes all buckets when no account is stored', {}, []],
    ['keeps only stored accounts’ buckets', { sorted: [{ userId: '@alice:hs' }] }, ['@alice:hs']],
    [
      'keeps them when the registry holds an entry this build cannot read',
      { unrecognized: [{}] },
      undefined,
    ],
    ['keeps them when the registry cannot be parsed', { writable: false }, undefined],
  ])('%s', async (_name, snapshot, keepOwners) => {
    mocks.readSnapshot.mockReturnValue({
      sorted: [],
      unrecognized: [],
      writable: true,
      ...snapshot,
    });

    await import('./index');

    if (keepOwners) expect(mocks.pruneAvatarCaches).toHaveBeenCalledExactlyOnceWith(keepOwners);
    else expect(mocks.pruneAvatarCaches).not.toHaveBeenCalled();
  });

  it.each([
    ['native app', true, false],
    ['desktop app', true, true],
  ])(
    "leaves the recorders to the main web view in the quick capture widget's (%s)",
    async (_label, nativeApp, desktop) => {
      mocks.isNativeApp.mockReturnValue(nativeApp);
      if (desktop) {
        Object.defineProperty(window, 'mindroomDesktop', {
          configurable: true,
          value: { onShellEvent: vi.fn(() => vi.fn()) },
        });
      }
      const originalUrl = window.location.href;
      window.history.replaceState(null, '', '/quick-capture/');
      try {
        await import('./index');
      } finally {
        window.history.replaceState(null, '', originalUrl);
        Reflect.deleteProperty(window, 'mindroomDesktop');
        delete document.documentElement.dataset.shell;
      }

      expect(mocks.installFlightRecorder).not.toHaveBeenCalled();
      expect(mocks.initializeDeepTraceRecorder).not.toHaveBeenCalled();
      expect(mocks.startMemorySampler).not.toHaveBeenCalled();
      expect(mocks.createRoot).toHaveBeenCalledOnce();
    }
  );

  it('continues boot when recorder route classification throws', async () => {
    mocks.isNativeApp.mockReturnValue(true);
    mocks.installFlightRecorder.mockImplementationOnce(() => {
      throw new TypeError('route classification failed');
    });

    await expect(import('./index')).resolves.toBeDefined();

    expect(mocks.installFlightRecorder).toHaveBeenCalledOnce();
    expect(mocks.initializeDeepTraceRecorder).toHaveBeenCalledOnce();
    expect(mocks.createRoot).toHaveBeenCalledOnce();
  });

  it('continues boot when opt-in tracing setup throws', async () => {
    mocks.isNativeApp.mockReturnValue(true);
    mocks.initializeDeepTraceRecorder.mockImplementationOnce(() => {
      throw new TypeError('indexeddb setup failed');
    });

    await expect(import('./index')).resolves.toBeDefined();

    expect(mocks.installFlightRecorder).toHaveBeenCalledOnce();
    expect(mocks.initializeDeepTraceRecorder).toHaveBeenCalledOnce();
    expect(mocks.createRoot).toHaveBeenCalledOnce();
  });

  it('starts IndexedDB loss recovery when there is no lock manager', async () => {
    await import('./index');
    expect(mocks.installIndexedDbLossRecovery).toHaveBeenCalledOnce();
    expect(mocks.createRoot).toHaveBeenCalledOnce();
  });

  it.each(['bundled app', 'auxiliary web window', 'web app'] as const)(
    'starts recovery without asking for a lock only if bypassed: %s',
    async (kind) => {
      const request = vi.fn(() => new Promise<never>(() => undefined));
      const original = Object.getOwnPropertyDescriptor(navigator, 'locks');
      const originalPath = window.location.href;
      Object.defineProperty(navigator, 'locks', { configurable: true, value: { request } });
      window.history.replaceState(
        null,
        '',
        kind === 'auxiliary web window' ? '/quick-capture/' : '/'
      );
      if (kind === 'bundled app') vi.stubGlobal('mindroomDesktop', { onShellEvent: vi.fn() });
      try {
        await import('./index');
        expect(request).toHaveBeenCalledTimes(kind === 'web app' ? 1 : 0);
        expect(mocks.installIndexedDbLossRecovery).toHaveBeenCalledTimes(
          kind === 'web app' ? 0 : 1
        );
      } finally {
        if (original) Object.defineProperty(navigator, 'locks', original);
        else Reflect.deleteProperty(navigator, 'locks');
        window.history.replaceState(null, '', originalPath);
      }
    }
  );

  it('records a recovery reload after the deep trace recorder starts', async () => {
    mocks.isNativeApp.mockReturnValue(true);
    mocks.readRecoveryReloadAge.mockReturnValueOnce(1_500);

    await import('./index');

    expect(mocks.recordDeepTraceEvent).toHaveBeenCalledWith('storage.indexeddb_loss_reload', {
      reload_ms_ago: 1_500,
    });
    // Recorded earlier, the event would be dropped silently.
    expect(mocks.initializeDeepTraceRecorder.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.recordDeepTraceEvent.mock.invocationCallOrder[0]!
    );
    expect(mocks.installIndexedDbLossRecovery).toHaveBeenCalledOnce();
  });

  it('records nothing without a recovery reload', async () => {
    mocks.readRecoveryReloadAge.mockReturnValueOnce(undefined);

    await import('./index');

    expect(mocks.recordDeepTraceEvent).not.toHaveBeenCalled();
    expect(mocks.installIndexedDbLossRecovery).toHaveBeenCalledOnce();
  });

  it.each([true, false])(
    'marks the desktop shell and requests persistent storage in Electron (customTitlebar: %s)',
    async (customTitlebar) => {
      const persist = vi.fn().mockResolvedValue(true);
      const originalStorage = navigator.storage;
      const listeners: Array<(event: { type: 'fullscreen'; value: boolean }) => void> = [];
      const bridge = {
        onShellEvent: vi.fn((listener: (event: { type: 'fullscreen'; value: boolean }) => void) => {
          listeners.push(listener);
          return () => undefined;
        }),
        startSignIn: vi.fn(async () => ({ ok: true as const, value: '' })),
        openSignIn: vi.fn(async () => ({ ok: true as const, value: undefined })),
        showMainWindow: vi.fn(async () => ({ ok: true as const, value: undefined })),
        setBadge: vi.fn(),
        isWindowFocused: () => true,
        screenShare: false,
        customTitlebar,
        appUrl: {
          addListener: vi.fn(async () => ({ remove: vi.fn() })),
          getLaunchUrl: vi.fn(async () => undefined),
        },
      };
      const win = window as Window & { mindroomDesktop?: typeof bridge };
      win.mindroomDesktop = bridge;
      Object.defineProperty(navigator, 'storage', {
        configurable: true,
        value: { persist },
      });
      mocks.isNativeApp.mockReturnValue(true);
      try {
        await import('./index');
        expect(document.documentElement.dataset.shell).toBe('desktop');
        expect(document.documentElement.hasAttribute('data-custom-titlebar')).toBe(customTitlebar);
        expect(persist).toHaveBeenCalledOnce();
        expect(mocks.registerNativeAppUrlCallbacks).toHaveBeenCalledWith(bridge.appUrl);
        expect(mocks.installFlightRecorder).toHaveBeenCalledOnce();
        expect(mocks.initializeDeepTraceRecorder).toHaveBeenCalledOnce();
        expect(mocks.startMemorySampler).toHaveBeenCalledOnce();
        listeners[0]?.({ type: 'fullscreen', value: true });
        expect(document.documentElement.hasAttribute('data-fullscreen')).toBe(true);
      } finally {
        delete win.mindroomDesktop;
        delete document.documentElement.dataset.shell;
        document.documentElement.removeAttribute('data-custom-titlebar');
        document.documentElement.removeAttribute('data-fullscreen');
        Object.defineProperty(navigator, 'storage', {
          configurable: true,
          value: originalStorage,
        });
      }
    }
  );

  it.each([
    ['', '', true],
    ['view=models&', '?view=models', false],
  ])(
    'routes a warm-cache recovery link before the config refresh (%s)',
    async (query, search, handoff) => {
      const originalUrl = window.location.href;
      const originalState: unknown = window.history.state;
      const historyState = { idx: 0, usr: { page: 'connections' } };
      const cacheKey = 'io.mindroom.client-config:/config.json';
      window.history.replaceState(
        historyState,
        '',
        `/connections/?${query}authentication-recovery-navigation=1&new-version-navigation=1#report`
      );
      window.localStorage.setItem(cacheKey, '{}');
      const fetchConfig = vi.fn().mockResolvedValue(Response.json({}));
      vi.stubGlobal('fetch', fetchConfig);
      let renderer: ReactTestRenderer | undefined;
      let router: ReturnType<typeof createBrowserRouter> | undefined;
      mocks.render.mockImplementationOnce(() => {
        renderer = create(
          // eslint-disable-next-line react/no-children-prop -- This child is a render function.
          createElement(ClientConfigLoader, {
            children: () => {
              expect(fetchConfig).not.toHaveBeenCalled();
              router = createBrowserRouter([{ path: '/connections/' }]);
              return null;
            },
          })
        );
      });
      try {
        await act(async () => {
          await import('./index');
        });
        expect(fetchConfig).toHaveBeenCalledOnce();
        expect(window.location.search).toBe(search);
        expect(window.history.state).toEqual(historyState);
        expect(router?.state.location).toMatchObject({
          pathname: '/connections/',
          search,
          hash: '#report',
        });
        const { pathname, search: routerSearch } = router!.state.location;
        expect(isConnectionsHandoff(pathname, routerSearch, false)).toBe(handoff);
      } finally {
        act(() => renderer?.unmount());
        router?.dispose();
        window.localStorage.removeItem(cacheKey);
        window.history.replaceState(originalState, '', originalUrl);
      }
    }
  );

  it('mounts the app while service worker registration is pending', async () => {
    vi.stubGlobal('__APP_BASE_PATH__', '/team/chat');
    const never = new Promise<never>(() => {
      // Intentionally pending.
    });
    const serviceWorker = {
      addEventListener: vi.fn(),
      ready: never,
      register: vi.fn(() => never),
      getRegistration: vi.fn().mockResolvedValue(undefined),
    };
    Object.defineProperty(navigator, 'serviceWorker', {
      configurable: true,
      value: serviceWorker,
    });
    mocks.isServiceWorkerEnabled.mockReturnValue(true);

    await import('./index');
    expect(warn).not.toHaveBeenCalled();

    await vi.waitFor(() => expect(mocks.createRoot).toHaveBeenCalledOnce());
    expect(serviceWorker.register).toHaveBeenCalledExactlyOnceWith(
      new URL(
        '/team/chat/sw.js?version=test-build&non-disruptive-update=1',
        window.location.origin
      ),
      { scope: '/team/chat/', type: 'classic', updateViaCache: 'none' }
    );
  });

  it.each([
    [true, '', 1],
    [false, '', 0],
    [true, '#r=%40router%3Amatrix.localhost&c=invite-code', 0],
  ])(
    'reloads only a paused tab without an invite after a new worker takes control (paused: %s, hash: %s)',
    async (paused, hash, reloads) => {
      const never = new Promise<never>(() => undefined);
      const serviceWorker = Object.assign(new EventTarget(), {
        controller: {},
        ready: never,
        register: vi.fn(() => never),
        getRegistration: vi.fn().mockResolvedValue(undefined),
      });
      Object.defineProperty(navigator, 'serviceWorker', {
        configurable: true,
        value: serviceWorker,
      });
      mocks.isServiceWorkerEnabled.mockReturnValue(true);
      const originalLocks = Object.getOwnPropertyDescriptor(navigator, 'locks');
      const originalState: unknown = window.history.state;
      const originalUrl = window.location.href;
      if (paused) {
        Object.defineProperty(navigator, 'locks', {
          configurable: true,
          value: {
            request: async (_name: string, _options: unknown, grant: (lock: null) => void) =>
              grant(null),
          },
        });
        window.history.replaceState({ 'mindroom.pausedTab': 'alice' }, '', `/${hash}`);
      }
      const reload = vi
        .spyOn(await import('./boot/inviteFragment'), 'leavePage')
        .mockImplementation(() => undefined);
      try {
        await import('./index');
        serviceWorker.dispatchEvent(new Event('controllerchange'));
        expect(reload).not.toHaveBeenCalled();
        serviceWorker.controller = {};
        serviceWorker.dispatchEvent(new Event('controllerchange'));
        serviceWorker.dispatchEvent(new Event('controllerchange'));
        expect(reload).toHaveBeenCalledTimes(reloads);
        expect(window.location.hash).toBe(hash);
      } finally {
        reload.mockRestore();
        if (originalLocks) Object.defineProperty(navigator, 'locks', originalLocks);
        else Reflect.deleteProperty(navigator, 'locks');
        window.history.replaceState(originalState, '', originalUrl);
      }
    }
  );

  it.each([false, true])(
    'restores control safely when history replacement fails: %s',
    async (historyFails) => {
      const browserWindow = window;
      const originalUrl = browserWindow.location.href;
      browserWindow.history.replaceState(
        { room: 'selected' },
        '',
        '/home/room?threadId=reply#event'
      );
      const navigationUrls: string[] = [];
      vi.stubGlobal(
        'window',
        new Proxy(browserWindow, {
          get(target, property) {
            if (property === 'location') {
              return {
                origin: target.location.origin,
                pathname: target.location.pathname,
                get href() {
                  return target.location.href;
                },
                reload: () => navigationUrls.push(target.location.href),
              };
            }
            return Reflect.get(target, property);
          },
        })
      );
      const registration = { active: {}, scope: new URL('/', browserWindow.location.origin).href };
      Object.defineProperty(navigator, 'serviceWorker', {
        configurable: true,
        value: {
          controller: null,
          addEventListener: vi.fn(),
          ready: Promise.resolve(),
          register: vi.fn().mockResolvedValue(registration),
          getRegistration: vi.fn().mockResolvedValue(registration),
        },
      });
      mocks.isServiceWorkerEnabled.mockReturnValue(true);
      mocks.getActiveSession.mockReturnValue({ baseUrl: 'https://matrix.example.com' });
      mocks.waitForServiceWorkerControl.mockResolvedValue(false);
      const replaceState = vi.spyOn(browserWindow.history, 'replaceState');
      if (historyFails) {
        replaceState.mockImplementationOnce(() => {
          throw new DOMException('History unavailable', 'SecurityError');
        });
      }

      try {
        await import('./index');
        expect(warn).not.toHaveBeenCalled();
        if (historyFails) {
          await vi.waitFor(() => expect(replaceState).toHaveBeenCalled());
          expect(navigationUrls).toHaveLength(0);
          expect(browserWindow.sessionStorage.getItem('mindroom_sw_control_reloaded')).toBeNull();
          return;
        }
        await vi.waitFor(() => expect(navigationUrls).toHaveLength(1));

        const destination = new URL(navigationUrls[0]!);
        expect(destination.pathname + destination.search + destination.hash).toBe(
          '/home/room?threadId=reply&authentication-recovery-navigation=1#event'
        );
        expect(browserWindow.history.state).toEqual({ room: 'selected' });
        expect(browserWindow.sessionStorage.getItem('mindroom_sw_control_reloaded')).toBe('1');

        // Exercise the real worker navigation handler with an older cached shell.
        const { fetchNavigationWithShellFallback } = await import('./boot/serviceWorkerNavigation');
        vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('new build')));
        const response = await fetchNavigationWithShellFallback(
          new Request(destination),
          {
            load: async () => new Response('old build'),
            isStale: async () => false,
            setStale: async () => undefined,
          },
          vi.fn()
        );
        expect(await response.text()).toBe('new build');
      } finally {
        replaceState.mockRestore();
        browserWindow.history.replaceState(null, '', originalUrl);
      }
    }
  );

  it('syncs Electron debug mode on startup in the main window only', async () => {
    const setDebugMode = vi.fn();
    Object.defineProperty(window, 'mindroomDesktop', {
      configurable: true,
      value: { onShellEvent: vi.fn(() => vi.fn()), setDebugMode },
    });
    const originalUrl = window.location.href;
    try {
      window.localStorage.setItem(DEBUG_MODE_KEY, '1');
      await import('./index');
      expect(setDebugMode).toHaveBeenCalledExactlyOnceWith(true);

      setDebugMode.mockClear();
      vi.resetModules();
      window.history.replaceState(null, '', '/quick-capture/');
      await import('./index');
      expect(setDebugMode).not.toHaveBeenCalled();
    } finally {
      window.history.replaceState(null, '', originalUrl);
      Reflect.deleteProperty(window, 'mindroomDesktop');
      delete document.documentElement.dataset.shell;
    }
  });
});
