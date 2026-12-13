import React, { useEffect } from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MatrixClient } from 'matrix-js-sdk';
import { MemoryRouter } from 'react-router-dom';
import { createStore, Provider } from 'jotai';
import { ClientRoot } from './ClientRoot';
import { ClientBindAtoms } from './ClientBindAtoms';
import { useActiveSession } from '../matrix/session/useSessionStore';
import { putSession, setActiveSession, type StoredSession } from '../matrix/session/sessions';
import {
  composersHoldUnsavedWork,
  roomIdToReplyDraftAtomFamily,
  roomIdToUploadItemsAtomFamily,
  voiceAutoSendPendingAtom,
  watchComposerAccount,
} from '../composer/roomInputDrafts';
import { claimPendingUpload } from '../composer/pendingUploadSend';
import type { TUploadItem } from '../matrix/state/upload';
import { agentCallFailureAtom } from '../calls/agent/agentCaller';
import { initClient } from '../account/lifecycle/initMatrix';
import { removeCurrentClientSessionAndReload } from '../account/lifecycle/sessionLifecycle';
import { startClient } from '../matrix/client/clientSyncPolicy';
import { ClientConfigProvider } from '../config/useClientConfig';
import { directMindroomTransport } from '../computer/mindroomTransport';
import { isClientClosed } from '../matrix/client/closeClient';
import { useMindroomDeploymentServer, type MindroomServer } from '../../client-sdk/server';

// What ClientRoot leaves behind when an account's session ends: a switch to another account
// must not carry composer state over, and a server logout removes the account once.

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
vi.mock('../ui/glass/GlassPrimitives', () => ({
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
vi.mock('../matrix/session/useSessionStore', () => ({ useActiveSession: vi.fn() }));
// The pages' account atoms are seeded by binders this fake client cannot feed; the gate's
// teardown is what these tests follow.
vi.mock('./useBindAtoms', () => ({ useBindAtoms: vi.fn() }));
vi.mock('../event-store/engine', () => ({
  createSyncEngine: ({ mx }: { mx: unknown }) => ({ mx, start: vi.fn(), stop: vi.fn() }),
  SyncEngineProvider: ({ children }: { children: React.ReactNode }) => children,
}));

const ROOM_ID = '!shared:example.org';

const sessionFor = (name: string): StoredSession =>
  putSession({
    baseUrl: 'https://example.org',
    userId: `@${name}:example.org`,
    deviceId: `DEVICE_${name}`,
    accessToken: `token-${name}`,
    lastUsedAt: 1,
  });

type Listener = (...args: unknown[]) => void;

const createClient = (session?: StoredSession) => {
  const listeners = new Map<string, Set<Listener>>();
  return {
    on: vi.fn((event: string, listener: Listener) => {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event)?.add(listener);
    }),
    removeListener: vi.fn((event: string, listener: Listener) => {
      listeners.get(event)?.delete(listener);
    }),
    emit: (event: string, ...args: unknown[]) =>
      listeners.get(event)?.forEach((listener) => listener(...args)),
    stopClient: vi.fn(),
    store: {},
    getSyncState: vi.fn(() => null),
    getRooms: vi.fn(() => []),
    getUserId: () => session?.userId,
    getSafeUserId: () => session?.userId,
    getHomeserverUrl: () => session?.baseUrl,
    getDeviceId: () => session?.deviceId,
    getAccessToken: () => session?.accessToken,
    http: { authedRequest: vi.fn().mockResolvedValue({ access_token: 'openid' }) },
  };
};

const stagedFile = (): TUploadItem => {
  const file = new File(['hello'], 'hello.txt', { type: 'text/plain' });
  return { file, originalFile: file, encInfo: undefined, metadata: { markedAsSpoiler: false } };
};

type Rendered = ReturnType<ReactTestRenderer['toJSON']>;
const textOf = (node: Rendered | string): string => {
  if (node === null) return '';
  if (typeof node === 'string') return node;
  if (Array.isArray(node)) return node.map(textOf).join(' ');
  return (node.children ?? []).map(textOf).join(' ');
};

const flush = async () => {
  await Promise.resolve();
  await Promise.resolve();
};

describe('ClientRoot when an account session ends', () => {
  let renderer: ReactTestRenderer | undefined;
  let active: StoredSession | undefined;
  let store: ReturnType<typeof createStore>;
  let stopWatching: () => void;

  const tree = (content?: React.ReactNode) => (
    <Provider store={store}>
      <MemoryRouter>
        <ClientConfigProvider value={{}}>
          <ClientRoot>
            <ClientBindAtoms>
              <div>pages</div>
              {content}
            </ClientBindAtoms>
          </ClientRoot>
        </ClientConfigProvider>
      </MemoryRouter>
    </Provider>
  );

  beforeEach(() => {
    store = createStore();
    const storage = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value),
    });
    stopWatching = watchComposerAccount(store);
    vi.mocked(useActiveSession).mockImplementation(() => active);
    vi.mocked(startClient).mockResolvedValue(undefined);
  });

  afterEach(() => {
    act(() => renderer?.unmount());
    renderer = undefined;
    active = undefined;
    stopWatching();
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  /** Signs `name` in and waits until the account's pages show. */
  const showPagesOf = async (name: string, content?: React.ReactNode) => {
    active = sessionFor(name);
    const client = createClient(active);
    vi.mocked(initClient).mockResolvedValue(client as never);
    await act(async () => {
      if (renderer) renderer.update(tree(content));
      else renderer = create(tree(content));
      await flush();
    });
    await act(async () => {
      client.emit('sync', 'SYNCING', 'PREPARED');
      await flush();
    });
    expect(textOf(renderer?.toJSON() ?? null)).toContain('pages');
    return client as unknown as MatrixClient;
  };

  it('warns before unload without cancelling a submission that is preparing', async () => {
    const page = new EventTarget();
    vi.stubGlobal('addEventListener', page.addEventListener.bind(page));
    vi.stubGlobal('removeEventListener', page.removeEventListener.bind(page));
    await showPagesOf('alice');
    const pending = claimPendingUpload(
      store,
      'prep',
      createClient() as never,
      {
        room: { roomId: ROOM_ID } as never,
        items: [stagedFile()],
      },
      vi.fn()
    )!;
    const leave = () => page.dispatchEvent(new Event('beforeunload', { cancelable: true }));
    expect(composersHoldUnsavedWork(store)).toBe(true);
    expect(leave()).toBe(false);
    expect(pending.active()).toBe(true);
    act(() => renderer?.unmount());
    renderer = undefined;
    expect(leave()).toBe(true);
    pending.finish();
  });

  it('gives the next account empty composers in a room both accounts share', async () => {
    await showPagesOf('alice');

    // Alice picks a message to reply to and stages a file, then switches to Bob.
    store.set(roomIdToReplyDraftAtomFamily(ROOM_ID), {
      userId: '@carol:example.org',
      eventId: '$question',
      body: 'Question',
    });
    store.set(roomIdToUploadItemsAtomFamily(ROOM_ID), { type: 'PUT', item: stagedFile() });
    store.set(voiceAutoSendPendingAtom, true);

    await showPagesOf('bob');

    expect(store.get(roomIdToReplyDraftAtomFamily(ROOM_ID))).toBeUndefined();
    expect(store.get(roomIdToUploadItemsAtomFamily(ROOM_ID))).toEqual([]);
    expect(store.get(voiceAutoSendPendingAtom)).toBe(false);
  });

  it('disables a retained deployment handle while the outgoing client drains its call leave', async () => {
    const origin = 'https://deployment.example.org';
    const leavePath = '/api/calls/leave';
    const pluginPath = '/api/plugins/example/account';
    let finishLeave!: (response: Response) => void;
    const leave = new Promise<Response>((resolve) => {
      finishLeave = resolve;
    });
    const request = vi.fn(async (url: string) => {
      if (url === `${origin}${leavePath}`) return leave;
      return Response.json({ session_token: 'session', expires_at: Date.now() / 1000 + 3600 });
    });
    vi.stubGlobal('fetch', request);
    let retained: MindroomServer | undefined;
    function PluginPage() {
      const { server } = useMindroomDeploymentServer();
      useEffect(() => {
        retained = server;
      }, [server]);
      return null;
    }
    const outgoing = await showPagesOf(
      'alice',
      <ClientConfigProvider
        value={{
          homeserverList: ['https://example.org'],
          mindroom: { computers: { apiUrl: origin } },
        }}
      >
        <PluginPage />
      </ClientConfigProvider>
    );
    const alice = active!;
    const oldServer = retained;
    if (!oldServer) throw new Error('Expected a deployment server for Alice');
    await expect(oldServer.token()).resolves.toBe('session');

    const transport = directMindroomTransport(outgoing, origin)!;
    transport.beforeRevoke(() => transport.request(leavePath, { method: 'POST' }));
    try {
      await showPagesOf('bob');
      expect(request.mock.calls.map(([url]) => url)).toEqual([
        `${origin}/api/client-sessions`,
        `${origin}${leavePath}`,
      ]);
      expect(isClientClosed(outgoing)).toBe(false);
      await expect(oldServer.token()).rejects.toMatchObject({
        name: 'MindroomServerError',
        status: 0,
      });
      await expect(oldServer.request(pluginPath)).rejects.toMatchObject({ status: 0 });
      await expect(oldServer.send(pluginPath)).rejects.toMatchObject({ status: 0 });
      await expect(oldServer.openSocket(pluginPath)).rejects.toMatchObject({ status: 0 });
      expect(request).toHaveBeenCalledTimes(2);

      // Switching right back waits for a fresh client; the old handle must stay disabled.
      setActiveSession(alice.sessionId);
      expect(isClientClosed(outgoing)).toBe(false);
      await expect(oldServer.token()).rejects.toMatchObject({ status: 0 });
    } finally {
      finishLeave(Response.json({}));
      await vi.waitFor(() => expect(isClientClosed(outgoing)).toBe(true));
    }
  });

  it("does not show the next account why the last account's agent call did not start", async () => {
    await showPagesOf('alice');
    store.set(agentCallFailureAtom, { error: 'homeserver', id: 1 });

    await showPagesOf('bob');

    expect(store.get(agentCallFailureAtom)).toBeUndefined();
  });

  it('removes the account once when several requests report the server logout', async () => {
    const client = createClient();
    vi.mocked(initClient).mockResolvedValue(client as never);
    vi.mocked(removeCurrentClientSessionAndReload).mockReturnValue(new Promise(() => undefined));
    active = sessionFor('alice');
    await act(async () => {
      renderer = create(tree());
      await flush();
    });

    await act(async () => {
      client.emit('Session.logged_out');
      client.emit('Session.logged_out');
      client.emit('Session.logged_out');
      await flush();
    });

    expect(removeCurrentClientSessionAndReload).toHaveBeenCalledTimes(1);
    expect(removeCurrentClientSessionAndReload).toHaveBeenCalledWith(client, active);
  });

  it('shows the startup failure when removing the logged-out account fails', async () => {
    const client = createClient();
    vi.mocked(initClient).mockResolvedValue(client as never);
    vi.mocked(removeCurrentClientSessionAndReload).mockRejectedValue(
      new Error('The account list could not be saved')
    );
    active = sessionFor('alice');
    await act(async () => {
      renderer = create(tree());
      await flush();
    });
    await act(async () => {
      client.emit('sync', 'SYNCING', 'PREPARED');
      await flush();
    });
    expect(textOf(renderer?.toJSON() ?? null)).toContain('pages');

    await act(async () => {
      client.emit('Session.logged_out');
      await flush();
    });

    const rendered = textOf(renderer?.toJSON() ?? null);
    expect(rendered).not.toContain('pages');
    expect(rendered).toContain('The account list could not be saved');
  });
});
