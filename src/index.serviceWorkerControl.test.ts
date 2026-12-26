// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  getActiveSession: vi.fn(),
  pushSessionToSW: vi.fn(),
  waitForServiceWorkerControl: vi.fn(),
  markServiceWorkerUnavailable: vi.fn(),
  watchForNewVersion: vi.fn<() => void>(),
}));

vi.mock('react-dom/client', () => ({ createRoot: () => ({ render: vi.fn() }) }));
vi.mock('@capacitor/app', () => ({ App: {} }));
vi.mock('./app/native/nativeSso', () => ({
  isNativeIOS: () => false,
  isNativeApp: () => false,
  registerNativeAppUrlCallbacks: vi.fn(),
}));
vi.mock('./app/diagnostics/flightRecorder', () => ({ installFlightRecorder: vi.fn() }));
vi.mock('./app/diagnostics/deepTrace', () => ({
  initializeDeepTraceRecorder: vi.fn(),
  recordDeepTraceEvent: vi.fn(),
}));
vi.mock('./app/diagnostics/memorySampler', () => ({ startMemorySampler: vi.fn() }));
vi.mock('./app/account/lifecycle/indexedDbLossRecovery', () => ({
  installIndexedDbLossRecovery: vi.fn(),
  readRecoveryReloadAge: () => undefined,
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
vi.mock('./app/notifications/push/iosPush', () => ({ migrateLegacyIOSPushEnabled: vi.fn() }));
vi.mock('./app/config/runtimeConfig', () => ({
  isServiceWorkerEnabled: () => true,
  getServiceWorkerNavigationFallbackExcludePaths: () => ['/connections'],
}));
vi.mock('./app/matrix/session/sessions', () => ({
  getActiveSession: mocks.getActiveSession,
  subscribeToSessionStore: vi.fn(),
}));
vi.mock('./sw/swSession', () => ({
  answerServiceWorkerSessionRequests: vi.fn(),
  pushSessionToSW: mocks.pushSessionToSW,
  waitForServiceWorkerControl: mocks.waitForServiceWorkerControl,
}));
vi.mock('./app/config/appVersion', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./app/config/appVersion')>()),
  APP_BUILD_VERSION: 'test-build',
}));
vi.mock('./app/config/appUpdate', () => ({ watchForNewVersion: mocks.watchForNewVersion }));
vi.mock('./app/shell/App', () => ({ default: () => null }));
vi.mock('./app/matrix/hooks/useMediaAuthentication', () => ({
  markServiceWorkerUnavailable: mocks.markServiceWorkerUnavailable,
}));
vi.mock('./app/i18n/i18n', () => ({}));
vi.mock('./app/theme/Typography.css', () => ({}));

/** A first-install worker that is still activating, which the test finishes by hand. */
const makeActivatingWorker = () => {
  const listeners = new Set<() => void>();
  const worker = {
    state: 'activating' as ServiceWorkerState,
    addEventListener: (_type: string, listener: () => void) => listeners.add(listener),
    removeEventListener: (_type: string, listener: () => void) => listeners.delete(listener),
  };
  const finish = (state: ServiceWorkerState) => {
    worker.state = state;
    listeners.forEach((listener) => listener());
  };
  return { worker, finish, listening: () => listeners.size > 0 };
};

describe('service worker control recovery at startup', () => {
  const originalServiceWorker = Object.getOwnPropertyDescriptor(navigator, 'serviceWorker');
  const originalUrl = window.location.href;
  let reloads: number;
  let container: { controller: object | null };
  let stopVersionWatch: (() => void) | undefined;
  const scriptUrl = (version: string) =>
    new URL(
      `/sw.js?version=${version}&non-disruptive-update=1&navigation-fallback-exclude=%2Fconnections`,
      window.location.origin
    ).href;

  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    mocks.watchForNewVersion.mockReset();
    window.sessionStorage.clear();
    reloads = 0;
    const browserWindow = window;
    vi.stubGlobal(
      'window',
      new Proxy(browserWindow, {
        get(target, property) {
          if (property === 'location') {
            return {
              origin: target.location.origin,
              get href() {
                return target.location.href;
              },
              reload: () => {
                reloads += 1;
              },
            };
          }
          return Reflect.get(target, property);
        },
      })
    );
    mocks.getActiveSession.mockReturnValue({ baseUrl: 'https://matrix.example.com' });
    // The real helper resolves at once when a controller exists, else after its timeout.
    mocks.waitForServiceWorkerControl.mockImplementation(async () => !!container.controller);
  });

  afterEach(() => {
    stopVersionWatch?.();
    stopVersionWatch = undefined;
    vi.useRealTimers();
    vi.unstubAllGlobals();
    window.history.replaceState(null, '', originalUrl);
    if (originalServiceWorker) {
      Object.defineProperty(navigator, 'serviceWorker', originalServiceWorker);
    } else {
      Reflect.deleteProperty(navigator, 'serviceWorker');
    }
  });

  const installServiceWorker = (active: object, waiting?: object) => {
    container = { controller: null };
    const registration = {
      active:
        'scriptURL' in active
          ? active
          : Object.assign(active, { scriptURL: scriptUrl('test-build') }),
      waiting,
      scope: new URL('/', window.location.origin).href,
    };
    Object.defineProperty(navigator, 'serviceWorker', {
      configurable: true,
      value: Object.assign(container, {
        addEventListener: vi.fn(),
        ready: new Promise(() => undefined),
        register: vi.fn().mockResolvedValue(registration),
        getRegistration: vi.fn().mockResolvedValue(registration),
      }),
    });
  };

  it('asks an active worker to claim the page instead of reloading it', async () => {
    const worker = {
      state: 'activated' as ServiceWorkerState,
      postMessage: vi.fn((message: unknown) => {
        if ((message as { type?: unknown }).type === 'claim') container.controller = worker;
      }),
    };
    installServiceWorker(worker);

    await import('./index');

    await vi.waitFor(() => expect(worker.postMessage).toHaveBeenCalledWith({ type: 'claim' }));
    await vi.waitFor(() => expect(mocks.waitForServiceWorkerControl).toHaveBeenCalled());
    await new Promise((resolve) => {
      setTimeout(resolve, 0);
    });
    expect(reloads).toBe(0);
    expect(window.sessionStorage.getItem('mindroom_sw_control_reloaded')).toBeNull();
  });

  it('asks for the claim on a signed-out page too, which stays put', async () => {
    mocks.getActiveSession.mockReturnValue(undefined);
    const worker = { state: 'activated' as ServiceWorkerState, postMessage: vi.fn() };
    installServiceWorker(worker);

    await import('./index');

    await vi.waitFor(() => expect(worker.postMessage).toHaveBeenCalledWith({ type: 'claim' }));
    expect(reloads).toBe(0);
  });

  it('reloads once, and only once per tab, when an older worker ignores the claim', async () => {
    const worker = { state: 'activated' as ServiceWorkerState, postMessage: vi.fn() };
    installServiceWorker(worker);

    await import('./index');
    await vi.waitFor(() => expect(reloads).toBe(1));

    vi.resetModules();
    await import('./index');
    await vi.waitFor(() => expect(worker.postMessage).toHaveBeenCalledTimes(2));
    await new Promise((resolve) => {
      setTimeout(resolve, 0);
    });
    expect(reloads).toBe(1);
  });

  it('pushes the active account to the worker on controller change', async () => {
    const session = {
      baseUrl: 'https://matrix.example.com',
      accessToken: 'token',
      userId: '@me:example.com',
    };
    mocks.getActiveSession.mockReturnValue(session);
    const worker = { state: 'activated', postMessage: vi.fn() };
    installServiceWorker(worker);
    container.controller = worker;

    await import('./index');
    const serviceWorker = vi.mocked(navigator.serviceWorker.addEventListener);
    const push = serviceWorker.mock.calls.find(([event]) => event === 'controllerchange')?.[1];
    expect(typeof push).toBe('function');
    if (typeof push === 'function') push(new Event('controllerchange'));
    expect(mocks.pushSessionToSW).toHaveBeenCalledWith(
      session.baseUrl,
      session.accessToken,
      session.userId
    );
  });

  it('asks nothing of a page that a worker already controls', async () => {
    const worker = { state: 'activated' as ServiceWorkerState, postMessage: vi.fn() };
    installServiceWorker(worker);
    container.controller = worker;

    await import('./index');
    await vi.waitFor(() => expect(mocks.waitForServiceWorkerControl).toHaveBeenCalled());

    expect(worker.postMessage).not.toHaveBeenCalled();
    expect(reloads).toBe(0);
  });

  it('skips registration when the active script is its own, leaving a newer worker waiting', async () => {
    const active = { state: 'activated', scriptURL: scriptUrl('test-build'), postMessage: vi.fn() };
    const waiting = { state: 'installed', scriptURL: scriptUrl('new-build'), postMessage: vi.fn() };
    installServiceWorker(active, waiting);
    container.controller = active;

    await import('./index');
    await vi.waitFor(() => expect(navigator.serviceWorker.getRegistration).toHaveBeenCalled());
    expect(navigator.serviceWorker.register).not.toHaveBeenCalled();
    expect(waiting.postMessage).not.toHaveBeenCalled();
  });

  it.each(['installed', 'installing'] as const)(
    'registers its own script when exclusions changed and asks it to take over (%s)',
    async (state) => {
      const active = {
        state: 'activated',
        scriptURL: scriptUrl('test-build').replace('%2Fconnections', '%2Freports'),
      };
      const own = Object.assign(new EventTarget(), {
        state: state as ServiceWorkerState,
        scriptURL: scriptUrl('test-build'),
        postMessage: vi.fn(),
      });
      const other = { state: 'installed', scriptURL: scriptUrl('old-build'), postMessage: vi.fn() };
      installServiceWorker(active, other);
      container.controller = active;
      vi.mocked(navigator.serviceWorker.register).mockResolvedValue({
        waiting: state === 'installed' ? own : other,
        installing: state === 'installing' ? own : null,
      } as unknown as ServiceWorkerRegistration);

      await import('./index');
      await vi.waitFor(() =>
        expect(navigator.serviceWorker.register).toHaveBeenCalledExactlyOnceWith(
          new URL(own.scriptURL),
          { scope: '/', type: 'classic', updateViaCache: 'none' }
        )
      );
      if (state === 'installing') {
        expect(own.postMessage).not.toHaveBeenCalled();
        own.state = 'installed';
        own.dispatchEvent(new Event('statechange'));
      }
      await vi.waitFor(() =>
        expect(own.postMessage).toHaveBeenCalledExactlyOnceWith({ type: 'takeOver' })
      );
      expect(other.postMessage).not.toHaveBeenCalled();
      expect(mocks.markServiceWorkerUnavailable).not.toHaveBeenCalled();
    }
  );

  it('asks for the published version once at startup and once per interval with an active worker', async () => {
    const active = { state: 'activated', scriptURL: scriptUrl('test-build') };
    installServiceWorker(active);
    container.controller = active;
    const fetchMock = vi.fn(async () => Response.json({ version: 'test-build' }));
    vi.stubGlobal('fetch', fetchMock);
    const { watchForNewVersion } =
      await vi.importActual<typeof import('./app/config/appUpdate')>('./app/config/appUpdate');
    mocks.watchForNewVersion.mockImplementation(() => {
      stopVersionWatch = watchForNewVersion();
    });
    vi.useFakeTimers();

    await import('./index');
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchMock).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('keeps the page when the worker claims it as it finishes activating', async () => {
    const { worker, finish, listening } = makeActivatingWorker();
    installServiceWorker(worker);

    await import('./index');
    await vi.waitFor(() => expect(listening()).toBe(true));
    container.controller = worker;
    finish('activated');

    await vi.waitFor(() => expect(mocks.waitForServiceWorkerControl).toHaveBeenCalledTimes(2));
    await new Promise((resolve) => {
      setTimeout(resolve, 0);
    });
    expect(reloads).toBe(0);
    expect(window.sessionStorage.getItem('mindroom_sw_control_reloaded')).toBeNull();
  });

  it('reloads once when the worker finishes activating without taking the page', async () => {
    const { worker, finish, listening } = makeActivatingWorker();
    installServiceWorker(worker);

    await import('./index');
    await vi.waitFor(() => expect(listening()).toBe(true));
    expect(reloads).toBe(0);
    finish('activated');

    await vi.waitFor(() => expect(reloads).toBe(1));
    expect(window.sessionStorage.getItem('mindroom_sw_control_reloaded')).toBe('1');
  });

  it('stays on the page when the activating worker is replaced', async () => {
    const { worker, finish, listening } = makeActivatingWorker();
    installServiceWorker(worker);

    await import('./index');
    await vi.waitFor(() => expect(listening()).toBe(true));
    finish('redundant');

    await new Promise((resolve) => {
      setTimeout(resolve, 0);
    });
    expect(listening()).toBe(false);
    expect(reloads).toBe(0);
  });

  it('reports that no worker can exist where the browser has none, and stays put', async () => {
    Reflect.deleteProperty(navigator, 'serviceWorker');
    expect('serviceWorker' in navigator).toBe(false);

    await import('./index');

    expect(mocks.markServiceWorkerUnavailable).toHaveBeenCalledOnce();
    expect(reloads).toBe(0);
  });

  it.each([
    ['refused', () => Promise.reject(new DOMException('Blocked', 'SecurityError'))],
    ['answered without one', () => Promise.resolve(undefined)],
  ])('reports that no worker can exist when registration is %s', async (_name, register) => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    installServiceWorker({ state: 'activated', postMessage: vi.fn() });
    Object.assign(navigator.serviceWorker, {
      register: vi.fn(register),
      getRegistration: vi.fn().mockResolvedValue(undefined),
    });

    await import('./index');

    await vi.waitFor(() => expect(mocks.markServiceWorkerUnavailable).toHaveBeenCalledOnce());
    await new Promise((resolve) => {
      setTimeout(resolve, 0);
    });
    expect(reloads).toBe(0);
  });

  it('reports nothing while the worker registers', async () => {
    installServiceWorker({
      state: 'activated',
      postMessage: vi.fn(),
      scriptURL: scriptUrl('old-build'),
    });

    await import('./index');
    await vi.waitFor(() => expect(navigator.serviceWorker.register).toHaveBeenCalled());
    await new Promise((resolve) => {
      setTimeout(resolve, 0);
    });

    expect(mocks.markServiceWorkerUnavailable).not.toHaveBeenCalled();
  });
});
