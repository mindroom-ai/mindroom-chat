import React from 'react';
import { act, create, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MemoryRouter } from 'react-router-dom';
import { createStore, Provider } from 'jotai';
import { createClient, MatrixError } from 'matrix-js-sdk';
import { ClientRoot } from './ClientRoot';
import { SpecVersions } from './SpecVersions';
import { useActiveSession, useStoredSessions } from '../matrix/session/useSessionStore';
import type { StoredSession } from '../matrix/session/sessions';
import {
  DeviceIdentityVerificationError,
  MissingCryptoStoreError,
} from '../matrix/client/cryptoStoreContinuity';
import { initClient, logoutSessionWithoutStores } from '../account/lifecycle/initMatrix';
import { startClient } from '../matrix/client/clientSyncPolicy';
import { voiceAutoSendPendingAtom } from '../composer/roomInputDrafts';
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
vi.mock('focus-trap-react', () => ({
  FocusTrap: ({ children }: { children: React.ReactNode }) => children,
}));
vi.mock('matrix-js-sdk/lib/http-api/interface', () => ({
  HttpApiEvent: { SessionLoggedOut: 'Session.logged_out' },
}));
vi.mock('../account/lifecycle/initMatrix', () => ({
  initClient: vi.fn(),
  logoutSessionWithoutStores: vi.fn(),
}));
vi.mock('../account/lifecycle/sessionLifecycle', () => ({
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
  MindRoomSplashScreen: ({ children }: { children?: React.ReactNode }) => children ?? null,
}));
vi.mock('../matrix/ServerConfigsLoader', () => ({
  ServerConfigsLoader: ({ children }: { children: (configs: object) => React.ReactNode }) =>
    children({}),
}));
vi.mock('./SpecVersions', () => ({
  SpecVersions: ({ children }: { children: React.ReactNode }) => children,
}));
vi.mock('./SyncStatus', () => ({ SyncStatus: () => null }));
vi.mock('../event-store/engine', () => ({
  createSyncEngine: ({ mx }: { mx: unknown }) => ({ mx, start: vi.fn(), stop: vi.fn() }),
  SyncEngineProvider: ({ children }: { children: React.ReactNode }) => children,
}));
vi.mock('../matrix/session/useSessionStore', () => ({
  useActiveSession: vi.fn(),
  useStoredSessions: vi.fn(),
}));
vi.mock('../config/useClientConfig', () => ({ useClientConfig: () => ({}) }));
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

const stubReloadStorage = () => {
  const storage = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
  });
};

describe('ClientRoot when an account cannot start', () => {
  let renderer: ReactTestRenderer | undefined;

  beforeEach(() => {
    vi.mocked(useActiveSession).mockReturnValue(SESSION);
    vi.mocked(useStoredSessions).mockReturnValue([SESSION]);
  });

  afterEach(() => {
    act(() => renderer?.unmount());
    renderer = undefined;
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  const mount = async (store = createStore()) => {
    await act(async () => {
      renderer = create(
        <Provider store={store}>
          <MemoryRouter>
            <ClientRoot>
              <div>pages</div>
            </ClientRoot>
          </MemoryRouter>
        </Provider>
      );
      await Promise.resolve();
      await Promise.resolve();
    });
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

  const retry = async () => {
    const button = renderer?.root.findAllByType('button').find((node) => textOf(node) === 'Retry');
    if (!button) throw new Error('Retry was not shown');
    await act(async () => button.props.onClick());
  };

  describe('startup retry', () => {
    const trap = () => new WebAssembly.RuntimeError('Out of bounds memory access');
    const page = () => Object.assign(new EventTarget(), { visibilityState: 'hidden' });

    beforeEach(stubReloadStorage);

    it.each(['initClient', 'startClient'])(
      'reloads after a trap in %s, but a second trap waits for Retry even when hidden',
      async (phase) => {
        if (phase === 'initClient') vi.mocked(initClient).mockRejectedValueOnce(trap());
        else {
          vi.mocked(initClient).mockResolvedValueOnce(createClient({ baseUrl: SESSION.baseUrl }));
          vi.mocked(startClient).mockRejectedValueOnce(trap());
        }
        await mount();
        expect(leavePage).toHaveBeenCalledTimes(1);
        expect(renderer?.root.findAllByProps({ role: 'alert' })).toHaveLength(0);
        act(() => renderer?.unmount());

        const hidden = page();
        vi.stubGlobal('document', hidden);
        await failWith(trap());
        expect(leavePage).toHaveBeenCalledTimes(1);
        hidden.visibilityState = 'visible';
        await act(async () => void hidden.dispatchEvent(new Event('visibilitychange')));
        await retry();
        expect(leavePage).toHaveBeenCalledTimes(2);
        expect(initClient).toHaveBeenCalledTimes(2);
      }
    );

    it.each(['pending work', 'no storage'])(
      'shows a trap without reloading with %s',
      async (why) => {
        const store = createStore();
        if (why === 'pending work') store.set(voiceAutoSendPendingAtom, true);
        else vi.stubGlobal('localStorage', undefined);
        vi.mocked(initClient).mockRejectedValue(trap());
        await mount(store);
        expect(renderer?.root.findAllByProps({ role: 'alert' })).toHaveLength(1);
        expect(leavePage).not.toHaveBeenCalled();
      }
    );

    it('retries an ordinary failure in-page both on return to the tab and on Retry', async () => {
      const hidden = page();
      vi.stubGlobal('document', hidden);
      vi.stubGlobal('WebAssembly', undefined);
      vi.mocked(initClient).mockRejectedValue(new Error('Store unavailable'));
      await mount();
      expect(initClient).toHaveBeenCalledTimes(1);
      hidden.visibilityState = 'visible';
      await act(async () => void hidden.dispatchEvent(new Event('visibilitychange')));
      expect(initClient).toHaveBeenCalledTimes(2);
      await retry();
      expect(initClient).toHaveBeenCalledTimes(3);
      expect(leavePage).not.toHaveBeenCalled();
    });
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

  it.each([
    { phase: 'initClient', error: new DeviceIdentityVerificationError(SESSION.userId) },
    { phase: 'initClient', error: new WebAssembly.RuntimeError('Out of bounds memory access') },
    { phase: 'startClient', error: new WebAssembly.RuntimeError('Out of bounds memory access') },
  ])('defers $phase failure ($error.name) while cancel is in flight', async ({ phase, error }) => {
    stubReloadStorage();
    let rejectStartup: ((failure: Error) => void) | undefined;
    const promise = new Promise<never>((_resolve, reject) => {
      rejectStartup = reject;
    });
    if (phase === 'initClient') vi.mocked(initClient).mockReturnValue(promise);
    else {
      vi.mocked(initClient).mockResolvedValue(createClient({ baseUrl: SESSION.baseUrl }));
      vi.mocked(startClient).mockReturnValueOnce(promise);
    }

    await mount();

    if (!renderer) throw new Error('not rendered');
    const mounted = renderer;
    act(() => {
      mounted.root.findByType(SpecVersions).props.onCancellingChange?.(true);
    });

    await act(async () => {
      rejectStartup?.(error);
    });

    expect(leavePage).not.toHaveBeenCalled();
    expect(initClient).toHaveBeenCalledTimes(1);
    expect(startClient).toHaveBeenCalledTimes(phase === 'startClient' ? 1 : 0);
    expect(mounted.root.findAllByType(SpecVersions)).toHaveLength(1);
    expect(mounted.root.findAllByProps({ role: 'alert' })).toHaveLength(0);
    expect(mounted.root.findAllByType('button').map(textOf)).not.toContain('Retry');

    act(() => {
      mounted.root.findByType(SpecVersions).props.onCancellingChange?.(false);
    });

    expect(mounted.root.findAllByType(SpecVersions)).toHaveLength(0);
    expect(mounted.root.findAllByProps({ role: 'alert' })).toHaveLength(1);
    expect(mounted.root.findAllByType('button').map(textOf)).toContain('Retry');
  });
});
