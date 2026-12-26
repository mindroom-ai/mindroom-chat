// @vitest-environment jsdom
import { Capacitor } from '@capacitor/core';
import { NEW_VERSION_NAVIGATION_PARAM } from '../../boot/serviceWorkerNavigation';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { importBeforeTests } from '../../test/utils/importBeforeTests';
import { MEETING_CAPTURE_PENDING_EVENT } from '../lib/meetingCaptureTypes';

type AppUpdate = typeof import('./appUpdate');

const BUILD = 'development-build';

/** A fresh copy of the module, whose state is per page. */
const loadAppUpdate = async (): Promise<AppUpdate> => {
  vi.resetModules();
  return import('./appUpdate');
};

importBeforeTests(() => import('./appUpdate'));

const publishes = (version: string | null) =>
  vi.fn(async () => new Response(JSON.stringify({ version }), { status: 200 }));

const failChunk = () => window.dispatchEvent(new Event('vite:preloadError', { cancelable: true }));

/** Lets the version request and its handlers run. */
const settle = () => vi.waitFor(() => undefined);

describe('new version after a failed part', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('says so once a part fails to load and the server publishes another version', async () => {
    const fetchMock = publishes('build-2');
    vi.stubGlobal('fetch', fetchMock);
    const { getNewVersion, subscribeToNewVersion, watchForNewVersion } = await loadAppUpdate();
    const listener = vi.fn();
    subscribeToNewVersion(listener);
    const stop = watchForNewVersion();

    expect(getNewVersion()).toBeUndefined();
    failChunk();
    // The failure asks at once, before the start's own question.
    expect(fetchMock).toHaveBeenCalledOnce();
    await vi.waitFor(() => expect(getNewVersion()).toBe('build-2'));
    // After the start's own question, which gets the same answer.
    await new Promise((resolve) => {
      setTimeout(resolve, 10);
    });
    expect(listener).toHaveBeenCalledOnce();

    // A later failure asks again; the same answer is no news.
    const asked = fetchMock.mock.calls.length;
    failChunk();
    expect(fetchMock).toHaveBeenCalledTimes(asked + 1);
    await settle();
    expect(getNewVersion()).toBe('build-2');
    expect(listener).toHaveBeenCalledOnce();
    stop();
  });

  it('stays quiet when the server still has this version, has none, or cannot be reached', async () => {
    const answers = [
      publishes(BUILD),
      publishes(null),
      vi.fn(async () => Promise.reject(new TypeError('Failed to fetch'))),
    ];
    for (const fetchMock of answers) {
      vi.stubGlobal('fetch', fetchMock);
      // eslint-disable-next-line no-await-in-loop
      const { getNewVersion, watchForNewVersion } = await loadAppUpdate();
      const stop = watchForNewVersion();
      failChunk();
      // eslint-disable-next-line no-await-in-loop
      await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());
      // eslint-disable-next-line no-await-in-loop
      await settle();
      expect(getNewVersion()).toBeUndefined();
      stop();
    }
  });

  it('asks again after a failure that was not a deployment', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ version: BUILD })))
      .mockResolvedValueOnce(new Response(JSON.stringify({ version: 'build-2' })));
    vi.stubGlobal('fetch', fetchMock);
    const { checkForNewVersion, getNewVersion } = await loadAppUpdate();
    await checkForNewVersion();
    expect(getNewVersion()).toBeUndefined();
    await checkForNewVersion();
    expect(getNewVersion()).toBe('build-2');
  });

  it('stops listening when stopped', async () => {
    const fetchMock = publishes('build-2');
    vi.stubGlobal('fetch', fetchMock);
    const { watchForNewVersion } = await loadAppUpdate();
    watchForNewVersion()();
    failChunk();
    await settle();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('new version without a failed part', () => {
  const setVisibility = (state: DocumentVisibilityState) => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: state });
    document.dispatchEvent(new Event('visibilitychange'));
  };

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    setVisibility('visible');
  });

  it('says so when the page is shown again after a deployment', async () => {
    const fetchMock = publishes('build-2');
    vi.stubGlobal('fetch', fetchMock);
    const { getNewVersion, watchForNewVersion } = await loadAppUpdate();
    const stop = watchForNewVersion();
    setVisibility('hidden');
    await settle();
    expect(fetchMock).not.toHaveBeenCalled();

    setVisibility('visible');
    await vi.waitFor(() => expect(getNewVersion()).toBe('build-2'));
    stop();
  });

  it('asks as soon as the page starts, so a page the old worker served after a deployment says so', async () => {
    const fetchMock = publishes('build-2');
    vi.stubGlobal('fetch', fetchMock);
    const { getNewVersion, watchForNewVersion } = await loadAppUpdate();
    const stop = watchForNewVersion();
    await vi.waitFor(() => expect(getNewVersion()).toBe('build-2'));
    expect(fetchMock).toHaveBeenCalledOnce();
    stop();
  });

  it('asks at the start only when the page is shown', async () => {
    const fetchMock = publishes('build-2');
    vi.stubGlobal('fetch', fetchMock);
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
    const { getNewVersion, watchForNewVersion } = await loadAppUpdate();
    const stop = watchForNewVersion();
    await new Promise((resolve) => {
      setTimeout(resolve, 10);
    });
    expect(fetchMock).not.toHaveBeenCalled();

    setVisibility('visible');
    await vi.waitFor(() => expect(getNewVersion()).toBe('build-2'));
    stop();
  });

  it('asks every five minutes while the page is shown, and when it comes back online', async () => {
    vi.useFakeTimers();
    const fetchMock = publishes(BUILD);
    vi.stubGlobal('fetch', fetchMock);
    const { watchForNewVersion } = await loadAppUpdate();
    const stop = watchForNewVersion();
    // The start asks once.
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchMock).toHaveBeenCalledOnce();

    await vi.advanceTimersByTimeAsync(5 * 60 * 1000);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    setVisibility('hidden');
    await vi.advanceTimersByTimeAsync(5 * 60 * 1000);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    window.dispatchEvent(new Event('online'));
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    setVisibility('visible');
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    window.dispatchEvent(new Event('online'));
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchMock).toHaveBeenCalledTimes(4);

    stop();
    await vi.advanceTimersByTimeAsync(10 * 60 * 1000);
    setVisibility('visible');
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });
});

type WorkerState = ServiceWorkerState;

/** A service worker of `version`'s build whose state the test moves on. */
const fakeWorker = (state: WorkerState, version = 'build-2') => {
  const worker = Object.assign(new EventTarget(), {
    state,
    scriptURL: new URL(`/sw.js?version=${version}&non-disruptive-update=1`, window.location.origin)
      .href,
    postMessage: vi.fn(),
  });
  const moveTo = (next: WorkerState) => {
    worker.state = next;
    worker.dispatchEvent(new Event('statechange'));
  };
  return { worker, moveTo };
};

const fakeContainer = (registration: object | undefined, scope = '/') => {
  const scopeUrl = new URL(scope, window.location.origin).href;
  const scoped = registration && Object.assign(registration, { scope: scopeUrl });
  const container = Object.assign(new EventTarget(), {
    getRegistration: vi.fn(async () => scoped),
    register: vi.fn(),
  });
  vi.stubGlobal('navigator', { serviceWorker: container });
  return container;
};

describe('reloadForNewVersion on the web', () => {
  const originalUrl = window.location.href;
  const originalState: unknown = window.history.state;

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    window.history.replaceState(originalState, '', originalUrl);
  });

  it('marks and reloads without reading serviceWorker or fetching the version, then rejects and cleans up if still open', async () => {
    const state = { idx: 3, usr: { room: 'selected' } };
    window.history.replaceState(state, '', '/home/room?threadId=reply#event');
    const readServiceWorker = vi.fn(() => {
      throw new Error('The click must not touch service workers');
    });
    vi.stubGlobal(
      'navigator',
      Object.defineProperty({}, 'serviceWorker', { get: readServiceWorker })
    );
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const { reloadForNewVersion } = await loadAppUpdate();
    vi.useFakeTimers();

    const reload = vi.fn(() => ({
      href: window.location.href,
      state: window.history.state as unknown,
    }));
    const reloading = reloadForNewVersion({ reload });
    const rejected = expect(reloading).rejects.toThrow('The page did not reload');
    await vi.advanceTimersByTimeAsync(0);
    expect(reload).toHaveBeenCalledOnce();
    expect(reload.mock.results[0]?.value).toEqual({
      href: new URL(
        `/home/room?threadId=reply&${NEW_VERSION_NAVIGATION_PARAM}=1#event`,
        originalUrl
      ).href,
      state,
    });
    expect(readServiceWorker).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(5_999);
    expect(window.location.search).toContain(NEW_VERSION_NAVIGATION_PARAM);
    await vi.advanceTimersByTimeAsync(1);
    await rejected;
    expect(window.location.search + window.location.hash).toBe('?threadId=reply#event');
    expect(window.history.state).toEqual(state);
  });

  it('does not add the marker or reload when the meeting guard vetoes', async () => {
    const { reloadForNewVersion } = await loadAppUpdate();
    const veto = (event: Event) => event.preventDefault();
    const reload = vi.fn();
    window.addEventListener(MEETING_CAPTURE_PENDING_EVENT, veto);
    try {
      await expect(reloadForNewVersion({ reload })).rejects.toThrow('Finish meeting transcription');
      expect(reload).not.toHaveBeenCalled();
      expect(window.location.search).not.toContain(NEW_VERSION_NAVIGATION_PARAM);
    } finally {
      window.removeEventListener(MEETING_CAPTURE_PENDING_EVENT, veto);
    }
  });
});

describe('ready new version', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal('fetch', publishes('build-2'));
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('is ready only once the installing worker has left installing', async () => {
    const { worker, moveTo } = fakeWorker('installing');
    fakeContainer({ waiting: null, installing: worker });
    const { checkForNewVersion, getNewVersion, getReadyVersion, subscribeToNewVersion } =
      await loadAppUpdate();
    const listener = vi.fn();
    subscribeToNewVersion(listener);

    await checkForNewVersion();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(getNewVersion()).toBe('build-2');
    expect(getReadyVersion()).toBeUndefined();
    expect(listener).toHaveBeenCalledOnce();

    moveTo('installed');
    await vi.advanceTimersByTimeAsync(0);
    expect(getReadyVersion()).toBe('build-2');
    expect(listener).toHaveBeenCalledTimes(2);
  });

  it('stages the new worker itself and waits for its install', async () => {
    const { worker, moveTo } = fakeWorker('installing');
    const container = fakeContainer({ waiting: null, installing: null, active: {} });
    container.register.mockResolvedValue({ waiting: null, installing: worker });
    const { checkForNewVersion, getReadyVersion } = await loadAppUpdate();

    await checkForNewVersion();
    await vi.advanceTimersByTimeAsync(0);
    const [scriptUrl] = container.register.mock.calls[0] as unknown as [URL];
    expect(scriptUrl.searchParams.get('version')).toBe('build-2');
    expect(getReadyVersion()).toBeUndefined();

    moveTo('installed');
    await vi.advanceTimersByTimeAsync(0);
    expect(getReadyVersion()).toBe('build-2');
  });

  it('stages a later deployment even after the card showed, without taking over on this page', async () => {
    const { worker: second } = fakeWorker('installed');
    const container = fakeContainer({ waiting: second, installing: null });
    const update = await loadAppUpdate();
    await update.checkForNewVersion();
    await vi.advanceTimersByTimeAsync(0);
    expect(update.getReadyVersion()).toBe('build-2');
    expect(container.register).not.toHaveBeenCalled();

    vi.stubGlobal('fetch', publishes('build-3'));
    const { worker: third } = fakeWorker('installing', 'build-3');
    container.register.mockResolvedValue({ waiting: second, installing: third });
    await update.checkForNewVersion();
    await vi.advanceTimersByTimeAsync(0);
    expect(container.register).toHaveBeenCalledExactlyOnceWith(new URL(third.scriptURL), {
      scope: '/',
      type: 'classic',
      updateViaCache: 'none',
    });
    expect(update.getNewVersion()).toBe('build-3');
    expect(update.getReadyVersion()).toBeDefined();
    expect(second.postMessage).not.toHaveBeenCalled();
    expect(third.postMessage).not.toHaveBeenCalled();

    await update.checkForNewVersion();
    expect(container.register).toHaveBeenCalledOnce();
  });

  it('waits for the later deployment when one is found before the first was ready', async () => {
    const { worker: second, moveTo: moveSecond } = fakeWorker('installing');
    const registration = { waiting: null, installing: second };
    fakeContainer(registration);
    const update = await loadAppUpdate();
    await update.checkForNewVersion();
    await vi.advanceTimersByTimeAsync(0);

    vi.stubGlobal('fetch', publishes('build-3'));
    const { worker: third, moveTo: moveThird } = fakeWorker('installing', 'build-3');
    registration.installing = third;
    await update.checkForNewVersion();
    await vi.advanceTimersByTimeAsync(0);
    // Build 3's install replaces build 2's, which is not ready for build 3.
    moveSecond('redundant');
    await vi.advanceTimersByTimeAsync(0);
    expect(update.getReadyVersion()).toBeUndefined();

    moveThird('installed');
    await vi.advanceTimersByTimeAsync(0);
    expect(update.getReadyVersion()).toBe('build-3');
  });

  it('is ready at once with a waiting worker, without a registration or a service worker', async () => {
    const { worker } = fakeWorker('installed');
    fakeContainer({ waiting: worker, installing: null });
    let update = await loadAppUpdate();
    await update.checkForNewVersion();
    await vi.advanceTimersByTimeAsync(0);
    expect(update.getReadyVersion()).toBe('build-2');

    const unregistered = fakeContainer(undefined);
    update = await loadAppUpdate();
    await update.checkForNewVersion();
    await vi.advanceTimersByTimeAsync(0);
    expect(update.getReadyVersion()).toBe('build-2');
    expect(unregistered.register).not.toHaveBeenCalled();

    vi.stubGlobal('navigator', {});
    update = await loadAppUpdate();
    await update.checkForNewVersion();
    // Without a service worker it is ready as soon as it is known.
    expect(update.getReadyVersion()).toBe('build-2');
  });

  it('offers the reload after the install fails, without retrying the install', async () => {
    const { worker, moveTo } = fakeWorker('installing');
    const container = fakeContainer({ waiting: null, installing: worker });
    const update = await loadAppUpdate();
    await update.checkForNewVersion();
    await vi.advanceTimersByTimeAsync(0);
    expect(update.getReadyVersion()).toBeUndefined();
    moveTo('redundant');
    await vi.advanceTimersByTimeAsync(0);
    expect(update.getReadyVersion()).toBe('build-2');
    await update.checkForNewVersion();
    expect(container.getRegistration).toHaveBeenCalledOnce();
    expect(container.register).not.toHaveBeenCalled();
  });

  it.each(['getRegistration', 'register'] as const)(
    'retries a rejected %s on the next check without hiding the card or repeating a successful registration',
    async (method) => {
      const { worker } = fakeWorker('installed');
      const container = fakeContainer({ waiting: null, installing: null });
      container.register.mockResolvedValue({ waiting: worker, installing: null });
      container[method].mockRejectedValueOnce(new TypeError('Service worker unavailable'));
      const update = await loadAppUpdate();
      await update.checkForNewVersion();
      await vi.advanceTimersByTimeAsync(0);
      expect(container[method]).toHaveBeenCalledOnce();
      expect(update.getReadyVersion()).toBe('build-2');

      await update.checkForNewVersion();
      await vi.advanceTimersByTimeAsync(0);
      expect(container[method]).toHaveBeenCalledTimes(2);
      expect(container.register).toHaveBeenLastCalledWith(new URL(worker.scriptURL), {
        scope: '/',
        type: 'classic',
        updateViaCache: 'none',
      });
      expect(update.getReadyVersion()).toBe('build-2');

      await update.checkForNewVersion();
      expect(container[method]).toHaveBeenCalledTimes(2);
    }
  );

  it('is ready after the time limit when the worker never finishes installing or registering', async () => {
    const { worker } = fakeWorker('installing');
    fakeContainer({ waiting: null, installing: worker });
    let update = await loadAppUpdate();
    await update.checkForNewVersion();
    await vi.advanceTimersByTimeAsync(update.NEW_WORKER_READY_TIMEOUT_MS - 1);
    expect(update.getReadyVersion()).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(update.getReadyVersion()).toBe('build-2');

    const container = fakeContainer({ waiting: null, installing: null });
    container.register.mockReturnValue(new Promise(() => {}));
    update = await loadAppUpdate();
    await update.checkForNewVersion();
    await vi.advanceTimersByTimeAsync(update.NEW_WORKER_READY_TIMEOUT_MS);
    expect(update.getReadyVersion()).toBe('build-2');
    await update.checkForNewVersion();
    expect(container.register).toHaveBeenCalledOnce();

    // Deploying another build and then rolling back must not duplicate the pending request.
    vi.stubGlobal('fetch', publishes('build-3'));
    await update.checkForNewVersion();
    vi.stubGlobal('fetch', publishes('build-2'));
    await update.checkForNewVersion();
    expect(container.register).toHaveBeenCalledTimes(2);
  });
});

describe('failed modules', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    document.head.replaceChildren();
  });

  /** A module preload link of Vite's helper that failed to load. */
  const failPreload = (href: string, rel = 'modulepreload') => {
    const link = document.createElement('link');
    link.rel = rel;
    link.href = href;
    document.head.append(link);
    link.dispatchEvent(new Event('error'));
  };

  it('checks for meeting work again just before the plain Electron reload', async () => {
    vi.stubGlobal('mindroomDesktop', {});
    const { reloadForNewVersion, watchForNewVersion } = await loadAppUpdate();
    let ready!: (response: Response) => void;
    vi.stubGlobal(
      'fetch',
      () =>
        new Promise<Response>((resolve) => {
          ready = resolve;
        })
    );
    const stop = watchForNewVersion();
    failPreload('/assets/Board-a1.js');
    stop();

    const reload = vi.fn();
    const attempt = reloadForNewVersion({ reload });
    // Capture or the Stop drain can become pending while the failed file is being fetched.
    const veto = (event: Event) => event.preventDefault();
    window.addEventListener(MEETING_CAPTURE_PENDING_EVENT, veto);
    try {
      ready(new Response(''));
      await expect(attempt).rejects.toThrow('Finish meeting transcription');
      expect(reload).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener(MEETING_CAPTURE_PENDING_EVENT, veto);
    }
    await reloadForNewVersion({ reload });
    expect(reload).toHaveBeenCalledOnce();
  });

  it('refuses plain reload during native capture, on status failure, or if a drain starts during the read', async () => {
    const idle = { activeSession: null };
    let finishStatus!: () => void;
    const getStatus = vi
      .fn()
      .mockResolvedValueOnce({ activeSession: { paused: true } })
      .mockRejectedValueOnce(new Error('Status unavailable'))
      .mockImplementationOnce(
        () =>
          new Promise<typeof idle>((resolve) => {
            finishStatus = () => resolve(idle);
          })
      )
      .mockResolvedValue(idle);
    vi.stubGlobal('mindroomDesktop', { meetingCapture: { getStatus } });
    const { reloadForNewVersion } = await loadAppUpdate();
    const reload = vi.fn();
    const attempt = () => reloadForNewVersion({ reload });
    await expect(attempt()).rejects.toThrow('Finish meeting transcription');
    await expect(attempt()).rejects.toThrow('Finish meeting transcription');

    const pending = attempt();
    await vi.waitFor(() => expect(getStatus).toHaveBeenCalledTimes(3));
    const veto = (event: Event) => event.preventDefault();
    window.addEventListener(MEETING_CAPTURE_PENDING_EVENT, veto);
    try {
      finishStatus();
      await expect(pending).rejects.toThrow('Finish meeting transcription');
      expect(reload).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener(MEETING_CAPTURE_PENDING_EVENT, veto);
    }
    await attempt();
    expect(reload).toHaveBeenCalledOnce();
  });

  it('refetches failed preloads before a native shell reload without polling', async () => {
    const { reloadForNewVersion, watchForNewVersion } = await loadAppUpdate();
    vi.spyOn(Capacitor, 'isNativePlatform').mockReturnValue(true);
    const fetchMock = vi.fn(async (_url: RequestInfo | URL) => new Response(''));
    vi.stubGlobal('fetch', fetchMock);
    const getRegistration = vi.fn().mockRejectedValue(new Error('Service worker unavailable'));
    const register = vi.fn();
    vi.stubGlobal('navigator', { serviceWorker: { getRegistration, register } });
    vi.useFakeTimers();

    const stop = watchForNewVersion();
    try {
      expect(vi.getTimerCount()).toBe(0);
      failChunk();
      failPreload('/assets/Board-a1.js');
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      stop();
    }
    failPreload('/assets/Later-b2.js');
    const reload = vi.fn(() => {
      expect(window.location.search).not.toContain(NEW_VERSION_NAVIGATION_PARAM);
      expect(fetchMock.mock.calls.map(([url]) => new URL(String(url)).pathname)).toEqual([
        '/assets/Board-a1.js',
      ]);
    });

    await reloadForNewVersion({ reload });

    expect(reload).toHaveBeenCalledOnce();
    expect(getRegistration).not.toHaveBeenCalled();
    expect(register).not.toHaveBeenCalled();
  });

  it('fetches each module whose preload failed before the reload, once', async () => {
    vi.spyOn(Capacitor, 'isNativePlatform').mockReturnValue(true);
    const fetchMock = vi.fn(async (_url: RequestInfo | URL) => new Response('', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const { reloadForNewVersion, watchForNewVersion } = await loadAppUpdate();
    const stop = watchForNewVersion();
    failPreload('/assets/Board-a1.js');
    failPreload('/assets/board-data-b2.js');
    failPreload('/assets/Board-c3.css', 'stylesheet');
    stop();
    failPreload('/assets/Later-d4.js');
    const reload = vi.fn(() => {
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    await reloadForNewVersion({ reload });

    expect(fetchMock.mock.calls.map(([url]) => new URL(String(url)).pathname)).toEqual([
      '/assets/Board-a1.js',
      '/assets/board-data-b2.js',
    ]);
    expect(reload).toHaveBeenCalledOnce();
    await reloadForNewVersion({ reload: vi.fn() });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

describe('an update the app itself downloaded', () => {
  const never = () => new Promise<void>(() => undefined);
  const notReady = () => Object.assign(new Error('No update is ready'), { code: 'NOT_READY' });
  const v10 = '2026.11.10';

  it('skips web version checks in Electron but still offers and installs desktop updates', async () => {
    const {
      checkForNewVersion,
      getReadyVersion,
      reloadForNewVersion,
      setAppUpdate,
      watchForNewVersion,
    } = await loadAppUpdate();
    const fetchMock = publishes('web-build');
    vi.stubGlobal('fetch', fetchMock);
    vi.stubGlobal('mindroomDesktop', {});
    vi.useFakeTimers();
    try {
      const stop = watchForNewVersion();
      expect(vi.getTimerCount()).toBe(0);
      failChunk();
      await checkForNewVersion();
      stop();
      expect(getReadyVersion()).toBeUndefined();

      const install = vi.fn(never);
      const reload = vi.fn();
      setAppUpdate({ version: v10, install });
      expect(getReadyVersion()).toBe(v10);
      const attempt = expect(reloadForNewVersion({ timeoutMs: 30, reload })).rejects.toThrow(
        'did not restart'
      );
      await vi.advanceTimersByTimeAsync(30);
      await attempt;
      expect(install).toHaveBeenCalledOnce();
      expect(reload).not.toHaveBeenCalled();
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });

  it('is ready at once, tells the card once, and leaves when it is withdrawn', async () => {
    const { getNewVersion, getReadyVersion, setAppUpdate, subscribeToNewVersion } =
      await loadAppUpdate();
    const listener = vi.fn();
    subscribeToNewVersion(listener);
    setAppUpdate({ version: v10, install: never });
    setAppUpdate({ version: v10, install: never });
    expect([getNewVersion(), getReadyVersion()]).toEqual([v10, v10]);
    expect(listener).toHaveBeenCalledOnce();
    setAppUpdate();
    setAppUpdate();
    expect([getNewVersion(), getReadyVersion()]).toEqual([undefined, undefined]);
    expect(listener).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['never answers', never],
    ['answers, and the app stays', async () => undefined],
  ])(
    'bounds the whole attempt when the install %s, shares it, and can try again',
    async (_name, answer) => {
      const { getReadyVersion, setAppUpdate, reloadForNewVersion } = await loadAppUpdate();
      const install = vi.fn(answer);
      const reload = vi.fn();
      setAppUpdate({ version: v10, install });
      const started = Date.now();
      const attempts = [
        reloadForNewVersion({ timeoutMs: 30, reload }),
        reloadForNewVersion({ timeoutMs: 30, reload }),
      ];
      await expect(Promise.all(attempts)).rejects.toThrow('did not restart');
      expect(Date.now() - started).toBeLessThan(1000);
      expect(install).toHaveBeenCalledOnce();
      expect(getReadyVersion()).toBe(v10);
      await expect(reloadForNewVersion({ timeoutMs: 30, reload })).rejects.toThrow(
        'did not restart'
      );
      expect(install).toHaveBeenCalledTimes(2);
      expect(reload).not.toHaveBeenCalled();
    }
  );

  it('forgets an update the app says is not ready, and reloads the page from then on', async () => {
    const { getReadyVersion, setAppUpdate, reloadForNewVersion } = await loadAppUpdate();
    vi.stubGlobal('mindroomDesktop', {});
    try {
      const reload = vi.fn();
      setAppUpdate({ version: v10, install: () => Promise.reject(notReady()) });
      await expect(reloadForNewVersion({ timeoutMs: 60_000, reload })).rejects.toThrow(
        'No update is ready'
      );
      expect(getReadyVersion()).toBeUndefined();
      await reloadForNewVersion({ timeoutMs: 10, reload });
      expect(reload).toHaveBeenCalledOnce();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('keeps the update after any other rejection', async () => {
    const { getReadyVersion, setAppUpdate, reloadForNewVersion } = await loadAppUpdate();
    setAppUpdate({ version: v10, install: () => Promise.reject(new Error('bridge')) });
    await expect(reloadForNewVersion({ timeoutMs: 60_000, reload: vi.fn() })).rejects.toThrow(
      'bridge'
    );
    expect(getReadyVersion()).toBe(v10);
  });

  it('lets nothing an old attempt hears clear a newer offer', async () => {
    const { getReadyVersion, setAppUpdate, reloadForNewVersion } = await loadAppUpdate();
    const refusals: (() => void)[] = [];
    const install = () =>
      new Promise<void>((_, reject) => {
        refusals.push(() => reject(notReady()));
      });
    // Timed out, then replaced, then refused.
    setAppUpdate({ version: v10, install });
    await expect(reloadForNewVersion({ timeoutMs: 20, reload: vi.fn() })).rejects.toThrow(
      'did not restart'
    );
    setAppUpdate({ version: '2026.11.11', install: never });
    refusals[0]!();
    // Replaced while it ran, then refused before its timeout.
    setAppUpdate({ version: '2026.11.12', install });
    const attempt = reloadForNewVersion({ timeoutMs: 60_000, reload: vi.fn() });
    setAppUpdate({ version: '2026.11.13', install: never });
    refusals[1]!();
    await expect(attempt).rejects.toThrow('No update is ready');
    expect(getReadyVersion()).toBe('2026.11.13');
  });
});
