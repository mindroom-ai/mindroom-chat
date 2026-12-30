import React from 'react';
import { act, create, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MemoryRouter } from 'react-router-dom';
import { createStore, Provider } from 'jotai';
import { ClientEvent, createClient, MatrixError, SyncState } from 'matrix-js-sdk';
import { ClientRoot } from './ClientRoot';
import { LogoutDialog } from '../account/LogoutDialog';
import { specVersions, type SpecVersions as ServerVersions } from '../matrix/cs-api';
import { useActiveSession, useStoredSessions } from '../matrix/session/useSessionStore';
import { createSessionId, SESSION_STORE_KEY, type StoredSession } from '../matrix/session/sessions';
import {
  DeviceIdentityVerificationError,
  MissingCryptoStoreError,
} from '../matrix/client/cryptoStoreContinuity';
import {
  cancelConnectingSession,
  initClient,
  logoutSessionWithoutStores,
} from '../account/lifecycle/initMatrix';
import { startClient } from '../matrix/client/clientSyncPolicy';
import { markClientDeactivated } from '../matrix/client/closeClient';
import { createSyncEngine } from '../event-store/engine';
import {
  clearAllCacheAndReload,
  logoutClient,
  removeSessionAndReload,
} from '../account/lifecycle/sessionLifecycle';
import { reloadForNewVersion } from '../config/appUpdate';
import { deferred } from '../threads/open/test-utils/deferred';
import { leavePage } from '../../boot/inviteFragment';

// The screen shown when an account cannot start says why in the app's language.

vi.mock('folds', async (importOriginal) => ({
  ...(await importOriginal<typeof import('folds')>()),
  Box: 'div',
  Button: 'button',
  Icon: 'span',
  IconButton: 'button',
  Icons: { VerticalDots: 'VerticalDots' },
  PopOut: 'div',
  Spinner: 'span',
  Text: 'span',
}));
vi.mock('../ui/glass/GlassPrimitives', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../ui/glass/GlassPrimitives')>()),
  Dialog: 'div',
  Menu: 'div',
  MenuItem: 'div',
}));
vi.mock('../ui/directional', () => ({
  PopOut: ({
    anchor,
    children,
    content,
  }: {
    anchor?: object;
    children: React.ReactNode;
    content: React.ReactNode;
  }) => (
    <>
      {children}
      {anchor && content}
    </>
  ),
}));
vi.mock('focus-trap-react', () => ({
  FocusTrap: ({ children }: { children: React.ReactNode }) => children,
}));
vi.mock('matrix-js-sdk/lib/http-api/interface', () => ({
  HttpApiEvent: { SessionLoggedOut: 'Session.logged_out' },
}));
vi.mock('../account/lifecycle/initMatrix', () => ({
  cancelConnectingSession: vi.fn(),
  initClient: vi.fn(),
  logoutSessionWithoutStores: vi.fn(),
}));
vi.mock('../account/lifecycle/sessionLifecycle', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../account/lifecycle/sessionLifecycle')>()),
  clearAllCacheAndReload: vi.fn(),
  logoutClient: vi.fn(),
  removeCurrentClientSessionAndReload: vi.fn(),
  removeSessionAndReload: vi.fn(),
}));
vi.mock('../matrix/client/clientSyncPolicy', () => ({
  startClient: vi.fn(),
}));
vi.mock('../matrix/client/secretStorageKeys', () => ({ clearSecretStorageKeys: vi.fn() }));
vi.mock('../ui/splash/SplashScreen', () => ({
  SplashScreen: ({ children }: { children?: React.ReactNode }) => children ?? null,
}));
vi.mock('../ui/splash/BrandedSplashScreen', () => ({
  MindRoomSplashScreen: ({
    children,
    message,
  }: {
    children?: React.ReactNode;
    message?: React.ReactNode;
  }) => (
    <>
      {message}
      {children}
    </>
  ),
}));
vi.mock('../matrix/ServerConfigsLoader', () => ({
  ServerConfigsLoader: ({ children }: { children: (configs: object) => React.ReactNode }) =>
    children({}),
}));
vi.mock('../matrix/cs-api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../matrix/cs-api')>()),
  specVersions: vi.fn(),
}));
vi.mock('./SyncStatus', () => ({ SyncStatus: () => null }));
vi.mock('../event-store/engine', () => ({
  createSyncEngine: vi.fn(({ mx }: { mx: unknown }) => ({ mx, start: vi.fn(), stop: vi.fn() })),
  SyncEngineProvider: ({ children }: { children: React.ReactNode }) => children,
}));
vi.mock('../matrix/session/useSessionStore', () => ({
  useActiveSession: vi.fn(),
  useStoredSessions: vi.fn(),
}));
vi.mock('../config/useClientConfig', () => ({
  useClientConfig: () => ({}),
  useOptionalClientConfig: () => ({}),
}));
vi.mock('../config/appUpdate', () => ({ reloadForNewVersion: vi.fn() }));
vi.mock('../../boot/inviteFragment', () => ({ leavePage: vi.fn() }));

const OTHER: StoredSession = {
  sessionId: 'session-bob',
  baseUrl: 'https://example.org',
  userId: '@bob:example.org',
  deviceId: 'DEVICE_bob',
  accessToken: 'token-bob',
  lastUsedAt: 2,
};

const SESSION: StoredSession = {
  sessionId: 'session-alice',
  baseUrl: 'https://example.org',
  userId: '@alice:example.org',
  deviceId: 'DEVICE_alice',
  accessToken: 'token-alice',
  lastUsedAt: 1,
};

describe('ClientRoot when an account cannot start', () => {
  let renderer: ReactTestRenderer | undefined;

  beforeEach(() => {
    vi.mocked(initClient).mockReset();
    vi.mocked(specVersions).mockResolvedValue({ versions: ['v1.11'] });
    vi.mocked(startClient).mockResolvedValue(undefined);
    vi.mocked(useActiveSession).mockReturnValue(SESSION);
    vi.mocked(useStoredSessions).mockReturnValue([SESSION]);
  });

  afterEach(() => {
    act(() => renderer?.unmount());
    renderer = undefined;
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  const mount = async (strict = false, children: React.ReactNode = <div>pages</div>) => {
    const store = createStore();
    const tree = () => (
      <Provider store={store}>
        <MemoryRouter>
          <ClientRoot>{children}</ClientRoot>
        </MemoryRouter>
      </Provider>
    );
    await act(async () => {
      renderer = create(strict ? <React.StrictMode>{tree()}</React.StrictMode> : tree());
      await Promise.resolve();
      await Promise.resolve();
    });
    return async (session: StoredSession) => {
      vi.mocked(useActiveSession).mockReturnValue(session);
      await act(async () => renderer?.update(tree()));
    };
  };

  /** Starts the account with `initClient` failing, and returns the alert's text parts. */
  const failWith = async (error: unknown) => {
    vi.mocked(initClient).mockRejectedValue(error);
    await mount();
    const alert = renderer?.root.findByProps({ role: 'alert' });
    const parts = (alert?.children ?? []).map((child) =>
      typeof child === 'string' ? child : child.findAllByType('bdi')[0]?.children.join('')
    );
    return { sentence: parts[0], detail: parts[1] };
  };

  /** The text of a rendered node, interpolated values included. */
  const textOf = (node: ReactTestInstance | string): string =>
    typeof node === 'string' ? node : node.children.map(textOf).join('');

  const clickButton = async (label: string) => {
    const button = renderer?.root.findAllByType('button').find((node) => textOf(node) === label);
    if (!button) throw new Error(`${label} was not shown`);
    await act(async () => button.props.onClick());
  };

  const menuButton = () => renderer!.root.findByProps({ 'aria-label': 'Startup recovery options' });
  // A native button uses the same click handler for pointer and Enter/Space activation.
  const activateMenu = async () =>
    act(async () =>
      menuButton().props.onClick({ currentTarget: { getBoundingClientRect: () => ({}) } })
    );
  const menuItem = (label: string) => {
    const item = renderer!.root
      .findAllByType('div')
      .find((node) => node.props.onClick && textOf(node) === label);
    if (!item) throw new Error(`${label} was not shown`);
    return item;
  };

  // The real cleanup asks for the current client only after its meeting capture preflight.
  const holdCacheCleanup = (work: Promise<void>, preflight = Promise.resolve()) => {
    const acceptedWith = vi.fn();
    vi.mocked(clearAllCacheAndReload).mockImplementationOnce(async (client) => {
      await preflight;
      acceptedWith(typeof client === 'function' ? client() : client);
      return work;
    });
    return acceptedWith;
  };

  const actionsDisabled = () =>
    renderer?.root.findAllByType('button').map((button) => button.props.disabled);

  const hidePage = () => {
    const page = Object.assign(new EventTarget(), { visibilityState: 'hidden' });
    vi.stubGlobal('document', page);
    return async () => {
      page.visibilityState = 'visible';
      await act(async () => void page.dispatchEvent(new Event('visibilitychange')));
    };
  };

  it.each([
    { phase: 'initClient', hidden: false },
    { phase: 'initClient', hidden: true },
    { phase: 'startClient', hidden: false },
  ])('offers Reload page for a trap in $phase (hidden: $hidden)', async ({ phase, hidden }) => {
    const showPage = hidden ? hidePage() : undefined;
    const trap = new WebAssembly.RuntimeError('Out of bounds memory access');
    if (phase === 'initClient') vi.mocked(initClient).mockRejectedValue(trap);
    else {
      vi.mocked(initClient).mockResolvedValueOnce(createClient({ baseUrl: SESSION.baseUrl }));
      vi.mocked(startClient).mockRejectedValueOnce(trap);
    }

    await mount();
    await showPage?.();
    expect(initClient).toHaveBeenCalledTimes(1);
    expect(leavePage).not.toHaveBeenCalled();
    expect(renderer?.root.findAllByProps({ role: 'alert' })).toHaveLength(1);
    expect(renderer?.root.findAllByType('button').map(textOf)).not.toContain('Retry');
    await clickButton('Reload page');
    expect(leavePage).toHaveBeenCalledExactlyOnceWith();
    // A navigation attempt that leaves this document open must not disable recovery.
    expect(actionsDisabled()).toEqual([false, false, false]);
    expect(initClient).toHaveBeenCalledTimes(1);
  });

  it('recovers the startup chunk through the update loader and allows retry after rejection', async () => {
    vi.mocked(initClient).mockResolvedValueOnce(createClient({ baseUrl: SESSION.baseUrl }));
    vi.mocked(startClient).mockRejectedValueOnce(
      new TypeError('Failed to fetch dynamically imported module')
    );

    const attempt = deferred<void>();
    vi.mocked(reloadForNewVersion).mockReturnValueOnce(attempt.promise);
    vi.mocked(reloadForNewVersion).mockResolvedValueOnce(undefined);
    await mount();
    await clickButton('Reload page');
    expect(reloadForNewVersion).toHaveBeenCalledOnce();
    expect(actionsDisabled()).toEqual([true, true, true]);
    await act(async () => attempt.reject(new Error('Navigation cancelled')));
    expect(actionsDisabled()).toEqual([false, false, false]);
    await clickButton('Reload page');
    expect(reloadForNewVersion).toHaveBeenCalledTimes(2);
    // A bundled renderer's refresh can return normally without leaving the page.
    expect(actionsDisabled()).toEqual([false, false, false]);
    expect(leavePage).not.toHaveBeenCalled();
    expect(startClient).toHaveBeenCalledOnce();
  });

  it.each(['splash', 'connection error'])(
    'keeps recovery locked when %s is replaced during cache cleanup',
    async (screen) => {
      const mx = createClient({ baseUrl: SESSION.baseUrl });
      const startup = deferred<void>();
      let cleanup = deferred<void>();
      vi.mocked(initClient).mockResolvedValueOnce(mx);
      vi.mocked(startClient).mockReturnValueOnce(startup.promise);
      const acceptedWith = holdCacheCleanup(cleanup.promise);
      const probe = deferred<ServerVersions>();
      if (screen === 'connection error') vi.mocked(specVersions).mockReturnValueOnce(probe.promise);
      await mount();

      const startSplashCleanup = async () => {
        await activateMenu();
        expect(menuButton().props['aria-expanded']).toBe(true);
        await act(async () => menuItem('Clear Cache and Reload').props.onClick());
      };

      if (screen === 'connection error') {
        await act(async () => probe.reject(new Error('Offline')));
        expect(startClient).toHaveBeenCalledOnce();
        await clickButton('Clear Cache and Reload');
        await clickButton('Clearing...');
        expect(acceptedWith).toHaveBeenCalledExactlyOnceWith(mx);
        await clickButton('Continue');
      } else {
        await startSplashCleanup();
        expect(menuButton().props['aria-expanded']).toBe(false);
        await act(async () => cleanup.reject(new Error('First cleanup failed')));
        expect(menuButton().props.disabled).toBe(false);
        expect(menuButton().props['aria-expanded']).toBe(false);
        cleanup = deferred<void>();
        const nextAcceptedWith = holdCacheCleanup(cleanup.promise);
        await startSplashCleanup();
        expect(acceptedWith).toHaveBeenCalledExactlyOnceWith(mx);
        expect(nextAcceptedWith).toHaveBeenCalledExactlyOnceWith(mx);
      }
      expect(menuButton().props.disabled).toBe(true);
      // Even a direct activation cannot mount a menu with no tabbable actions.
      await activateMenu();
      expect(menuButton().props['aria-expanded']).toBe(false);

      await act(async () =>
        startup.reject(new TypeError('Failed to fetch dynamically imported module'))
      );
      const controls = renderer!.root.findAllByType('button');
      expect(controls.map(textOf)).toContain('Reload page');
      expect(actionsDisabled()).toEqual([true, true, true]);
      await act(async () => {
        controls[0]?.props.onClick();
        controls[2]?.props.onClick();
      });
      expect(reloadForNewVersion).not.toHaveBeenCalled();
      expect(removeSessionAndReload).not.toHaveBeenCalled();
      await act(async () => cleanup.reject(new Error('Cleanup failed')));
      expect(actionsDisabled()).toEqual([false, false, false]);
    }
  );

  it.each(['connection error', 'splash', 'open before commit'])(
    'does not publish a client during cache cleanup from %s',
    async (screen) => {
      const opening = deferred<ReturnType<typeof createClient>>();
      const cleanup = deferred<void>();
      const mx = createClient({ baseUrl: SESSION.baseUrl });
      const reopened = createClient({ baseUrl: SESSION.baseUrl });
      const stop = vi.spyOn(mx, 'stopClient');
      const subscribe = vi.spyOn(mx, 'on');
      vi.mocked(initClient).mockReturnValueOnce(opening.promise);
      if (screen !== 'splash') vi.mocked(initClient).mockResolvedValueOnce(reopened);
      if (screen === 'connection error') {
        vi.mocked(specVersions).mockRejectedValueOnce(new Error('Offline'));
      }
      const acceptedWith = holdCacheCleanup(cleanup.promise);
      await mount();

      if (screen === 'connection error') {
        await clickButton('Clear Cache and Reload');
        await clickButton('Continue');
      } else {
        await activateMenu();
        const clearCache = menuItem('Clear Cache and Reload').props.onClick;
        await act(async () => {
          if (screen === 'open before commit') {
            opening.resolve(mx);
            await Promise.resolve();
          }
          clearCache();
        });
      }
      expect(clearAllCacheAndReload).toHaveBeenCalledOnce();
      expect(acceptedWith).toHaveBeenCalledExactlyOnceWith(undefined);
      expect(menuButton().props.disabled).toBe(true);
      expect(textOf(renderer!.root)).toContain('Clearing...');
      expect(startClient).not.toHaveBeenCalled();

      await act(async () => opening.resolve(mx));
      expect(createSyncEngine).not.toHaveBeenCalled();
      expect(subscribe).not.toHaveBeenCalled();
      expect(startClient).not.toHaveBeenCalled();
      expect(stop).toHaveBeenCalledOnce();
      expect(initClient).toHaveBeenCalledOnce();

      if (screen === 'splash') {
        await act(async () => cleanup.resolve());
        expect(initClient).toHaveBeenCalledOnce();
        expect(menuButton().props.disabled).toBe(true);
        return;
      }
      await act(async () => cleanup.reject(new Error('Cleanup failed')));
      expect(initClient).toHaveBeenCalledTimes(2);
      expect(startClient).toHaveBeenCalledExactlyOnceWith(
        reopened,
        expect.any(Function),
        expect.any(Function)
      );
      expect(menuButton().props.disabled).toBe(false);
    }
  );

  it('keeps the signed-in Logout dialog open when the registry refuses the write', async () => {
    const session = { ...SESSION, sessionId: createSessionId(SESSION.baseUrl, SESSION.userId) };
    const registry = JSON.stringify({
      version: 1,
      sessions: [session],
      activeSessionId: session.sessionId,
    });
    const refuseRegistryWrite = vi.fn(() => {
      throw new Error('Registry write refused');
    });
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => (key === SESSION_STORE_KEY ? registry : null),
      setItem: (key: string) => {
        if (key === SESSION_STORE_KEY) refuseRegistryWrite();
      },
    });
    vi.mocked(useActiveSession).mockReturnValue(session);
    const mx = createClient({
      baseUrl: session.baseUrl,
      userId: session.userId,
      deviceId: session.deviceId,
    });
    const serverLogout = vi.spyOn(mx, 'logout').mockResolvedValue({});
    const lifecycle = await vi.importActual<typeof import('../account/lifecycle/sessionLifecycle')>(
      '../account/lifecycle/sessionLifecycle'
    );
    vi.mocked(logoutClient).mockImplementationOnce(lifecycle.logoutClient);
    vi.mocked(initClient).mockResolvedValueOnce(mx);

    const dismiss = vi.fn();
    await mount(false, <LogoutDialog handleClose={dismiss} />);
    await act(async () => void mx.emit(ClientEvent.Sync, SyncState.Prepared, null));
    await clickButton('Logout');

    expect(serverLogout).toHaveBeenCalledExactlyOnceWith(true);
    expect(refuseRegistryWrite).toHaveBeenCalledOnce();
    expect(dismiss).not.toHaveBeenCalled();
    expect(textOf(renderer!.root.findByProps({ role: 'alert' }))).toContain('Failed to logout!');
    expect(actionsDisabled()).toEqual([false, false]);
    expect(initClient).toHaveBeenCalledOnce();
  });

  it.each([
    { reveal: 'Continue', preflight: 'already accepted', failsCleanup: true },
    { reveal: 'Retry', preflight: 'already accepted', failsCleanup: false },
    { reveal: 'Continue', preflight: 'accepts later', failsCleanup: false },
    { reveal: 'Continue', preflight: 'refuses later', failsCleanup: false },
  ])(
    'only shows pages on an active client via $reveal (Clear preflight $preflight)',
    async ({ reveal, preflight, failsCleanup }) => {
      const mx = createClient({ baseUrl: SESSION.baseUrl });
      const replacement = createClient({ baseUrl: SESSION.baseUrl });
      const meetingCheck = deferred<void>();
      const cleanup = deferred<void>();
      const probe = deferred<ServerVersions>();
      vi.mocked(initClient).mockResolvedValueOnce(mx);
      if (failsCleanup) vi.mocked(initClient).mockResolvedValueOnce(replacement);
      vi.mocked(specVersions).mockReturnValueOnce(probe.promise);
      const acceptedWith = vi.fn();
      vi.mocked(clearAllCacheAndReload).mockImplementationOnce(async (take, onCommitted) => {
        await meetingCheck.promise;
        const client = typeof take === 'function' ? take() : take;
        acceptedWith(client);
        if (client) {
          onCommitted?.(client);
          markClientDeactivated(client);
        }
        return cleanup.promise;
      });
      await mount();
      await act(async () => {
        mx.emit(ClientEvent.Sync, SyncState.Error, null);
        probe.reject(new Error('Offline'));
      });
      const shown = () => textOf(renderer!.root).includes('pages');
      expect(shown()).toBe(false);
      await clickButton('Clear Cache and Reload');
      if (preflight === 'already accepted') await act(async () => meetingCheck.resolve());
      await clickButton(reveal);
      expect(shown()).toBe(preflight !== 'already accepted');

      if (preflight === 'refuses later') {
        await act(async () => meetingCheck.reject(new Error('Meeting capture in progress')));
        expect(acceptedWith).not.toHaveBeenCalled();
        expect(shown()).toBe(true);
      } else {
        await act(async () => meetingCheck.resolve());
        expect(acceptedWith).toHaveBeenCalledExactlyOnceWith(mx);
        expect(shown()).toBe(false);
        expect(menuButton().props.disabled).toBe(true);
        if (failsCleanup) {
          await act(async () => cleanup.reject(new Error('Cleanup failed')));
          expect(shown()).toBe(false);
          await act(async () => void replacement.emit(ClientEvent.Sync, SyncState.Prepared, null));
          expect(shown()).toBe(true);
        } else {
          await act(async () => cleanup.resolve());
        }
      }
      expect(initClient).toHaveBeenCalledTimes(failsCleanup ? 2 : 1);
    }
  );

  it.each(['opening', 'open'])(
    'keeps a viable %s client when cache preflight refuses',
    async (stage) => {
      const preflight = deferred<void>();
      const opening = deferred<ReturnType<typeof createClient>>();
      const mx = createClient({ baseUrl: SESSION.baseUrl });
      const stop = vi.spyOn(mx, 'stopClient');
      vi.mocked(initClient).mockReturnValueOnce(opening.promise);
      const acceptedWith = holdCacheCleanup(Promise.resolve(), preflight.promise);
      if (stage === 'open') opening.resolve(mx);
      await mount();
      await activateMenu();
      await act(async () => menuItem('Clear Cache and Reload').props.onClick());
      expect(menuButton().props.disabled).toBe(true);
      await act(async () => preflight.reject(new Error('Meeting capture in progress')));
      await act(async () => opening.resolve(mx));
      expect(acceptedWith).not.toHaveBeenCalled();
      expect(initClient).toHaveBeenCalledOnce();
      expect(startClient).toHaveBeenCalledExactlyOnceWith(
        mx,
        expect.any(Function),
        expect.any(Function)
      );
      expect(stop).not.toHaveBeenCalled();
      expect(menuButton().props.disabled).toBe(false);
    }
  );

  it('retries an ordinary failure in-page both on return to the tab and on Retry', async () => {
    const showPage = hidePage();
    vi.stubGlobal('WebAssembly', undefined);
    vi.mocked(initClient).mockRejectedValue(new Error('Store unavailable'));
    await mount();
    expect(initClient).toHaveBeenCalledTimes(1);
    await showPage();
    expect(initClient).toHaveBeenCalledTimes(2);
    await clickButton('Retry');
    expect(initClient).toHaveBeenCalledTimes(3);
    expect(leavePage).not.toHaveBeenCalled();
  });

  it.each([
    { others: [], login: '/login/https%3A%2F%2Fexample.org' },
    { others: [OTHER], login: '/login/https%3A%2F%2Fexample.org?addAccount=1' },
  ])(
    'asks to sign in again when the encryption keys are lost ($others.length other accounts)',
    async ({ others, login }) => {
      vi.mocked(useStoredSessions).mockReturnValue([SESSION, ...others]);
      await failWith(new MissingCryptoStoreError(SESSION.userId));
      const screen = renderer?.root;

      expect(textOf(screen!.findByProps({ as: 'h2' }))).toBe('Encryption keys lost');
      expect(textOf(screen!.findByProps({ role: 'alert' }))).toBe(
        'This browser lost the encryption keys of @alice:example.org. Encrypted messages ' +
          "can't be read here, and the server won't accept new keys for this sign-in. Sign in " +
          'again to continue as a new device; your other accounts stay signed in. Then verify ' +
          'the new device or use your recovery key to read earlier messages.'
      );
      // No retry or cache clearing: neither brings the keys back.
      const buttons = screen!.findAllByType('button');
      expect(buttons.map(textOf)).toEqual(['Sign in again', 'Remove Account']);

      // Signing in again ends in a reload, so it never settles here.
      vi.mocked(logoutSessionWithoutStores).mockReturnValue(new Promise(() => undefined));
      const [signInAgain] = buttons;
      await act(async () => {
        signInAgain?.props.onClick();
      });

      expect(logoutSessionWithoutStores).toHaveBeenCalledTimes(1);
      const [ended, href] = vi.mocked(logoutSessionWithoutStores).mock.calls[0] ?? [];
      expect(ended).toEqual(SESSION);
      expect(href?.endsWith(login)).toBe(true);
      expect(screen!.findAllByType('button').every((button) => button.props.disabled)).toBe(true);
    }
  );

  it('says the device identity could not be checked', async () => {
    const { sentence } = await failWith(new DeviceIdentityVerificationError(SESSION.userId));

    expect(sentence).toContain("MindRoom couldn't safely check this account's encryption storage");
    expect(sentence).not.toContain('could not safely verify');
  });

  it("translates a server's refusal and keeps its code and explanation beside it", async () => {
    const { sentence, detail } = await failWith(
      new MatrixError({ errcode: 'M_UNKNOWN_TOKEN', error: 'Invalid access token passed.' }, 401)
    );

    expect(sentence).toBe(
      'Failed to start account @alice:example.org. Your session has ended. Sign in again.'
    );
    expect(detail).toBe('M_UNKNOWN_TOKEN: Invalid access token passed.');
  });

  it("keeps any other error's own text under the translated sentence", async () => {
    const { sentence, detail } = await failWith(new Error('IndexedDB open failed'));

    expect(sentence?.trim()).toBe('Failed to start account @alice:example.org.');
    expect(detail).toBe('IndexedDB open failed');
  });

  it('disposes a revoked opener and reopens after failed local Remove', async () => {
    const opening = deferred<ReturnType<typeof createClient>>();
    const cleanup = deferred<void>();
    const mx = createClient({ baseUrl: SESSION.baseUrl });
    const stop = vi.spyOn(mx, 'stopClient');
    vi.mocked(initClient)
      .mockReturnValueOnce(opening.promise)
      .mockRejectedValueOnce(new DeviceIdentityVerificationError(SESSION.userId));
    vi.mocked(removeSessionAndReload).mockReturnValueOnce(cleanup.promise);
    await mount();
    await activateMenu();
    await act(async () => menuItem('Remove Account').props.onClick());
    expect(removeSessionAndReload).toHaveBeenCalledExactlyOnceWith(SESSION, undefined);

    await act(async () => opening.resolve(mx));
    expect(createSyncEngine).not.toHaveBeenCalled();
    expect(startClient).not.toHaveBeenCalled();
    expect(stop).toHaveBeenCalledOnce();
    expect(initClient).toHaveBeenCalledOnce();
    await act(async () => cleanup.reject(new Error('Cleanup failed')));
    expect(initClient).toHaveBeenCalledTimes(2);
    expect(renderer!.root.findAllByType('button').map(textOf)).toContain('Retry');
  });

  it.each(['opening', 'published'])(
    'offers Reload without reopening after Cancel fails with startup %s',
    async (phase) => {
      const opening = deferred<ReturnType<typeof createClient>>();
      const starting = deferred<void>();
      const cleanup = deferred<void>();
      const probe = deferred<ServerVersions>();
      const mx = createClient({ baseUrl: SESSION.baseUrl });
      const stop = vi.spyOn(mx, 'stopClient');
      vi.mocked(initClient).mockReturnValue(opening.promise);
      vi.mocked(specVersions).mockReturnValueOnce(probe.promise);
      vi.mocked(cancelConnectingSession).mockImplementationOnce(async (_, _href, client) => {
        if (client) markClientDeactivated(client);
        return cleanup.promise;
      });
      if (phase === 'published') {
        opening.resolve(mx);
        vi.mocked(startClient).mockReturnValueOnce(starting.promise);
      }
      await mount();
      await clickButton('Cancel and return to sign in');
      await clickButton('Cancel and return to sign in');
      expect(actionsDisabled()).toEqual([true]);
      expect(cancelConnectingSession).toHaveBeenCalledExactlyOnceWith(
        SESSION,
        '/login/https%3A%2F%2Fexample.org',
        phase === 'published' ? mx : undefined
      );
      const signal = vi.mocked(specVersions).mock.calls[0]?.[3];
      expect(signal?.aborted).toBe(true);

      await act(async () => cleanup.reject(new Error('Registry write failed after sign-out')));
      const buttons = () => renderer!.root.findAllByType('button').map(textOf);
      const immediateButtons = buttons();
      const immediateDisabled = actionsDisabled();
      await act(async () => {
        opening.resolve(mx);
        starting.resolve();
        probe.resolve({ versions: ['v1.11'] });
      });
      expect(specVersions).toHaveBeenCalledOnce();
      expect(initClient).toHaveBeenCalledOnce();
      expect(immediateButtons).toEqual(['Reload page', 'Clear Cache and Reload', 'Remove Account']);
      expect(immediateDisabled).toEqual([false, false, false]);
      expect(startClient).toHaveBeenCalledTimes(phase === 'published' ? 1 : 0);
      expect(stop).toHaveBeenCalledTimes(phase === 'published' ? 0 : 1);
      vi.mocked(removeSessionAndReload).mockRejectedValueOnce(new Error('Still unavailable'));
      await clickButton('Remove Account');
      expect(removeSessionAndReload).toHaveBeenCalledExactlyOnceWith(
        SESSION,
        phase === 'published' ? mx : undefined
      );
      expect(initClient).toHaveBeenCalledOnce();
      expect(buttons()).not.toContain('Retry');
      await clickButton('Reload page');
      expect(leavePage).toHaveBeenCalledExactlyOnceWith();
    }
  );

  it('keeps Sign in again and offers Reload if signing out without keys fails', async () => {
    vi.mocked(logoutSessionWithoutStores).mockRejectedValueOnce(new Error('Registry unavailable'));
    await failWith(new MissingCryptoStoreError(SESSION.userId));
    await clickButton('Sign in again');

    const content = textOf(renderer!.root);
    expect(content).toContain('Encryption keys lost');
    expect(content).toContain('Registry unavailable');
    const buttons = renderer!.root.findAllByType('button').map(textOf);
    expect(buttons).toHaveLength(3);
    expect(buttons).toEqual(
      expect.arrayContaining(['Sign in again', 'Remove Account', 'Reload page'])
    );
    expect(actionsDisabled()).toEqual([false, false, false]);
    expect(initClient).toHaveBeenCalledOnce();
  });

  it.each([
    { outcome: 'resolves', strict: false },
    { outcome: 'rejects', strict: false },
    { outcome: 'resolves', strict: true },
  ])(
    'unlocks recovery but waits when the revoked opening $outcome after Remove fails (StrictMode: $strict)',
    async ({ outcome, strict }) => {
      const opening = deferred<ReturnType<typeof createClient>>();
      const cleanup = deferred<void>();
      const disposal = deferred<void>();
      const mx = createClient({ baseUrl: SESSION.baseUrl });
      const replacement = createClient({ baseUrl: SESSION.baseUrl });
      const stop = vi.spyOn(mx, 'stopClient');
      const destroy = vi.spyOn(mx.store, 'destroy').mockReturnValue(disposal.promise);
      const stale = createClient({ baseUrl: SESSION.baseUrl });
      const stopStale = vi.spyOn(stale, 'stopClient');
      if (strict) vi.mocked(initClient).mockResolvedValueOnce(stale);
      vi.mocked(initClient).mockReturnValueOnce(opening.promise).mockResolvedValueOnce(replacement);
      vi.mocked(removeSessionAndReload).mockReturnValueOnce(cleanup.promise);
      await mount(strict);
      const openingCount = strict ? 2 : 1;
      expect(stopStale).toHaveBeenCalledTimes(strict ? 1 : 0);
      await activateMenu();
      await act(async () => menuItem('Remove Account').props.onClick());
      expect(removeSessionAndReload).toHaveBeenCalledExactlyOnceWith(SESSION, undefined);
      expect(menuButton().props.disabled).toBe(true);

      await act(async () => cleanup.reject(new Error('Session registry write failed')));
      expect(menuButton().props.disabled).toBe(false);
      await activateMenu();
      expect(menuItem('Remove Account')).toBeDefined();
      expect(initClient).toHaveBeenCalledTimes(openingCount);
      expect(startClient).not.toHaveBeenCalled();

      if (outcome === 'resolves') {
        await act(async () => opening.resolve(mx));
        expect(stop).toHaveBeenCalledOnce();
        expect(destroy).toHaveBeenCalledOnce();
        expect(initClient).toHaveBeenCalledTimes(openingCount);
        expect(startClient).not.toHaveBeenCalled();
        await act(async () => disposal.resolve());
      } else {
        await act(async () => opening.reject(new Error('Store unavailable')));
        expect(stop).not.toHaveBeenCalled();
      }
      expect(initClient).toHaveBeenCalledTimes(openingCount + 1);
      expect(startClient).toHaveBeenCalledExactlyOnceWith(
        replacement,
        expect.any(Function),
        expect.any(Function)
      );
    }
  );

  it.each(['opening first', 'cleanup first'])(
    'keeps Reload for a revoked WASM trap when %s settles',
    async (order) => {
      const opening = deferred<ReturnType<typeof createClient>>();
      const cleanup = deferred<void>();
      const replacement = createClient({ baseUrl: SESSION.baseUrl });
      vi.mocked(initClient).mockReturnValueOnce(opening.promise).mockResolvedValueOnce(replacement);
      vi.mocked(removeSessionAndReload).mockReturnValueOnce(cleanup.promise);
      await mount();
      await activateMenu();
      await act(async () => menuItem('Remove Account').props.onClick());
      expect(removeSessionAndReload).toHaveBeenCalledExactlyOnceWith(SESSION, undefined);

      const failOpening = () =>
        act(async () => opening.reject(new WebAssembly.RuntimeError('WASM trap')));
      if (order === 'opening first') await failOpening();
      await act(async () => cleanup.reject(new Error('Session registry write failed')));
      if (order === 'cleanup first') {
        expect(menuButton().props.disabled).toBe(false);
        await failOpening();
      }
      expect(initClient).toHaveBeenCalledOnce();
      expect(startClient).not.toHaveBeenCalled();
      expect(renderer!.root.findAllByType('button').map(textOf)).toEqual([
        'Reload page',
        'Clear Cache and Reload',
        'Remove Account',
      ]);
      expect(actionsDisabled()).toEqual([false, false, false]);
    }
  );

  it.each([
    ['WASM trap', new WebAssembly.RuntimeError('WASM trap')],
    ['failed chunk', new TypeError('Failed to fetch dynamically imported module')],
  ])('keeps Reload after removing a published client with %s fails', async (_, error) => {
    const mx = createClient({ baseUrl: SESSION.baseUrl });
    const replacement = createClient({ baseUrl: SESSION.baseUrl });
    vi.mocked(initClient).mockResolvedValueOnce(mx).mockResolvedValueOnce(replacement);
    vi.mocked(startClient).mockRejectedValueOnce(error);
    vi.mocked(removeSessionAndReload).mockImplementationOnce(async () => {
      markClientDeactivated(mx);
      throw new Error('Session registry write failed');
    });
    await mount();
    expect(renderer!.root.findAllByType('button').map(textOf)).toContain('Reload page');
    await clickButton('Remove Account');
    expect(removeSessionAndReload).toHaveBeenCalledExactlyOnceWith(SESSION, mx);
    expect(initClient).toHaveBeenCalledOnce();
    expect(startClient).toHaveBeenCalledOnce();
    expect(renderer!.root.findAllByType('button').map(textOf)).toContain('Reload page');
    expect(actionsDisabled()).toEqual([false, false, false]);
  });

  it.each(['pending', 'published', 'StrictMode'])(
    'waits for %s startup disposal before reopening A without holding B',
    async (stage) => {
      const opening = deferred<ReturnType<typeof createClient>>();
      const starting = deferred<void>();
      const disposal = deferred<void>();
      const first = createClient({ baseUrl: SESSION.baseUrl });
      const second = createClient({ baseUrl: OTHER.baseUrl });
      const replacement = createClient({ baseUrl: SESSION.baseUrl });
      const destroy = vi.spyOn(first.store, 'destroy').mockReturnValue(disposal.promise);
      const strict = stage === 'StrictMode';
      if (stage === 'published') {
        opening.resolve(first);
        vi.mocked(startClient).mockReturnValueOnce(starting.promise);
      }
      vi.mocked(initClient).mockReturnValueOnce(opening.promise);
      if (!strict) vi.mocked(initClient).mockResolvedValueOnce(second);
      vi.mocked(initClient).mockResolvedValueOnce(replacement);
      const switchTo = await mount(strict);
      if (!strict) {
        await switchTo(OTHER);
        expect(initClient).toHaveBeenCalledTimes(2);
        expect(startClient).toHaveBeenLastCalledWith(
          second,
          expect.any(Function),
          expect.any(Function)
        );
        await switchTo(SESSION);
      }
      const openingCount = strict ? 1 : 2;
      expect(initClient).toHaveBeenCalledTimes(openingCount);
      await act(async () => opening.resolve(first));
      expect(destroy).toHaveBeenCalledOnce();
      expect(initClient).toHaveBeenCalledTimes(openingCount);
      await act(async () => disposal.resolve());
      expect(initClient).toHaveBeenCalledTimes(openingCount + 1);
      expect(startClient).toHaveBeenLastCalledWith(
        replacement,
        expect.any(Function),
        expect.any(Function)
      );
      if (stage === 'published') {
        await act(async () => starting.reject(new WebAssembly.RuntimeError('WASM trap')));
        expect(initClient).toHaveBeenCalledTimes(openingCount + 1);
        expect(renderer!.root.findAllByProps({ role: 'alert' })).toHaveLength(0);
      }
    }
  );

  it('reopens a healthy published client only after disposal when Remove fails', async () => {
    const disposal = deferred<void>();
    const first = createClient({ baseUrl: SESSION.baseUrl });
    const replacement = createClient({ baseUrl: SESSION.baseUrl });
    const destroy = vi.spyOn(first.store, 'destroy').mockReturnValue(disposal.promise);
    vi.mocked(initClient).mockResolvedValueOnce(first).mockResolvedValueOnce(replacement);
    vi.mocked(removeSessionAndReload).mockImplementationOnce(async () => {
      markClientDeactivated(first);
      throw new Error('Session registry write failed');
    });
    await mount();
    await activateMenu();
    await act(async () => menuItem('Remove Account').props.onClick());
    expect(removeSessionAndReload).toHaveBeenCalledExactlyOnceWith(SESSION, first);
    expect(menuButton().props.disabled).toBe(false);
    expect(destroy).toHaveBeenCalledOnce();
    expect(initClient).toHaveBeenCalledOnce();
    await act(async () => disposal.resolve());
    expect(initClient).toHaveBeenCalledTimes(2);
    expect(startClient).toHaveBeenLastCalledWith(
      replacement,
      expect.any(Function),
      expect.any(Function)
    );
  });

  it.each(['refuses', 'commits'])(
    'drains rollback for a revoked opening only if later Clear %s',
    async (outcome) => {
      const opening = deferred<ReturnType<typeof createClient>>();
      const removing = deferred<void>();
      const preflight = deferred<void>();
      const first = createClient({ baseUrl: SESSION.baseUrl });
      const replacement = createClient({ baseUrl: SESSION.baseUrl });
      const stop = vi.spyOn(first, 'stopClient');
      vi.mocked(initClient).mockReturnValueOnce(opening.promise).mockResolvedValueOnce(replacement);
      vi.mocked(removeSessionAndReload).mockReturnValueOnce(removing.promise);
      const acceptedWith = holdCacheCleanup(Promise.resolve(), preflight.promise);
      await mount();
      await activateMenu();
      await act(async () => menuItem('Remove Account').props.onClick());
      expect(removeSessionAndReload).toHaveBeenCalledExactlyOnceWith(SESSION, undefined);
      await act(async () => removing.reject(new Error('Session registry write failed')));
      expect(menuButton().props.disabled).toBe(false);
      await activateMenu();
      await act(async () => menuItem('Clear Cache and Reload').props.onClick());
      expect(menuButton().props.disabled).toBe(true);
      await act(async () => opening.resolve(first));
      expect(stop).toHaveBeenCalledOnce();
      expect(initClient).toHaveBeenCalledOnce();
      expect(startClient).not.toHaveBeenCalled();

      if (outcome === 'commits') {
        await act(async () => preflight.resolve());
        expect(acceptedWith).toHaveBeenCalledExactlyOnceWith(undefined);
        expect(menuButton().props.disabled).toBe(true);
        expect(initClient).toHaveBeenCalledOnce();
        expect(startClient).not.toHaveBeenCalled();
        return;
      }
      await act(async () => preflight.reject(new Error('Meeting capture in progress')));
      expect(acceptedWith).not.toHaveBeenCalled();
      expect(menuButton().props.disabled).toBe(false);
      expect(initClient).toHaveBeenCalledTimes(2);
      expect(startClient).toHaveBeenCalledExactlyOnceWith(
        replacement,
        expect.any(Function),
        expect.any(Function)
      );
    }
  );

  it.each(['commits', 'refuses'])(
    'defers the replacement effect if a later Clear %s',
    async (outcome) => {
      const opening = deferred<ReturnType<typeof createClient>>();
      const removing = deferred<void>();
      const preflight = deferred<void>();
      const first = createClient({ baseUrl: SESSION.baseUrl });
      const replacement = createClient({ baseUrl: SESSION.baseUrl });
      vi.mocked(initClient).mockReturnValueOnce(opening.promise).mockResolvedValueOnce(replacement);
      vi.mocked(removeSessionAndReload).mockReturnValueOnce(removing.promise);
      const acceptedWith = holdCacheCleanup(Promise.resolve(), preflight.promise);
      await mount();
      await activateMenu();
      await act(async () => menuItem('Remove Account').props.onClick());
      await act(async () => removing.reject(new Error('Session registry write failed')));
      await activateMenu();
      const clear = menuItem('Clear Cache and Reload').props.onClick;
      await act(async () => {
        opening.resolve(first);
        // Let rollback settle while act holds the replacement render.
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
        expect(initClient).toHaveBeenCalledOnce();
        clear();
        if (outcome === 'commits') preflight.resolve();
      });
      expect(menuButton().props.disabled).toBe(true);
      expect(initClient).toHaveBeenCalledOnce();
      if (outcome === 'commits') {
        expect(acceptedWith).toHaveBeenCalledExactlyOnceWith(undefined);
      } else {
        await act(async () => preflight.reject(new Error('Meeting capture in progress')));
        expect(acceptedWith).not.toHaveBeenCalled();
        expect(menuButton().props.disabled).toBe(false);
        expect(initClient).toHaveBeenCalledTimes(2);
      }
    }
  );

  describe.each([
    ['WASM trap', new WebAssembly.RuntimeError('WASM trap')],
    ['failed chunk', new TypeError('Failed to fetch dynamically imported module')],
  ])('keeps Reload for a published %s reported after deactivation', (_, error) => {
    it.each(['startup first', 'cleanup first'])('when %s settles', async (order) => {
      const starting = deferred<void>();
      const removing = deferred<void>();
      const first = createClient({ baseUrl: SESSION.baseUrl });
      const replacement = createClient({ baseUrl: SESSION.baseUrl });
      vi.mocked(initClient).mockResolvedValueOnce(first).mockResolvedValueOnce(replacement);
      vi.mocked(startClient).mockReturnValueOnce(starting.promise);
      vi.mocked(removeSessionAndReload).mockImplementationOnce(async () => {
        markClientDeactivated(first);
        return removing.promise;
      });
      await mount();
      expect(startClient).toHaveBeenCalledOnce();
      await activateMenu();
      await act(async () => menuItem('Remove Account').props.onClick());
      expect(removeSessionAndReload).toHaveBeenCalledExactlyOnceWith(SESSION, first);
      expect(menuButton().props.disabled).toBe(true);
      const failStartup = () => act(async () => starting.reject(error));
      if (order === 'startup first') await failStartup();
      expect(initClient).toHaveBeenCalledOnce();
      await act(async () => removing.reject(new Error('Session registry write failed')));
      if (order === 'cleanup first') {
        expect(menuButton().props.disabled).toBe(false);
        expect(initClient).toHaveBeenCalledOnce();
        await failStartup();
      }

      expect(initClient).toHaveBeenCalledOnce();
      expect(startClient).toHaveBeenCalledOnce();
      expect(renderer!.root.findAllByType('button').map(textOf)).toContain('Reload page');
      expect(actionsDisabled()).toEqual([false, false, false]);
    });
  });

  it.each([
    { startup: 'resolves', first: 'startup', olderRemove: false },
    { startup: 'rejects', first: 'startup', olderRemove: false },
    { startup: 'resolves', first: 'logout', olderRemove: false },
    { startup: 'rejects', first: 'logout', olderRemove: false },
    { startup: 'resolves', first: 'startup', olderRemove: true },
  ])(
    'keeps Reload after failed Logout when startup $startup ($first first, earlier Remove: $olderRemove)',
    async ({ startup, first, olderRemove }) => {
      const starting = deferred<void>();
      const loggingOut = deferred<void>();
      const removing = deferred<void>();
      const mx = createClient({ baseUrl: SESSION.baseUrl });
      vi.mocked(initClient).mockResolvedValue(mx);
      vi.mocked(startClient).mockReturnValueOnce(starting.promise);
      vi.mocked(logoutClient).mockImplementationOnce(async () => {
        markClientDeactivated(mx);
        return loggingOut.promise;
      });
      if (olderRemove) {
        vi.mocked(removeSessionAndReload).mockImplementationOnce(async () => {
          markClientDeactivated(mx);
          throw new Error('Earlier registry write failed');
        });
      }
      vi.mocked(removeSessionAndReload).mockReturnValueOnce(removing.promise);
      await mount();
      if (olderRemove) {
        await activateMenu();
        await act(async () => menuItem('Remove Account').props.onClick());
        expect(menuButton().props.disabled).toBe(false);
      }
      await activateMenu();
      await act(async () => menuItem('Logout').props.onClick());
      expect(logoutClient).toHaveBeenCalledExactlyOnceWith(mx);
      expect(menuButton().props.disabled).toBe(true);

      const settleStartup = () =>
        act(async () => {
          if (startup === 'resolves') starting.resolve();
          else starting.reject(new WebAssembly.RuntimeError('WASM trap'));
        });
      const expectReload = () => {
        expect(textOf(renderer!.root.findByProps({ role: 'alert' }))).toContain(
          'Session registry write failed'
        );
        expect(renderer!.root.findAllByType('button').map(textOf)).toEqual([
          'Reload page',
          'Clear Cache and Reload',
          'Remove Account',
        ]);
        expect(actionsDisabled()).toEqual([false, false, false]);
        expect(initClient).toHaveBeenCalledOnce();
        expect(startClient).toHaveBeenCalledOnce();
      };

      if (first === 'startup') await settleStartup();
      await act(async () => loggingOut.reject(new Error('Session registry write failed')));
      expectReload();
      await clickButton('Remove Account');
      expect(removeSessionAndReload).toHaveBeenCalledTimes(olderRemove ? 2 : 1);
      expect(removeSessionAndReload).toHaveBeenLastCalledWith(SESSION, mx);
      await act(async () => removing.reject(new Error('Session registry still unavailable')));
      expectReload();
      if (first === 'logout') await settleStartup();
      expectReload();
      await clickButton('Reload page');
      expect(leavePage).toHaveBeenCalledExactlyOnceWith();
      expectReload();
    }
  );
});
