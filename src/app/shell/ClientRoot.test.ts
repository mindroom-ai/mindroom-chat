import { getEventListeners } from 'node:events';
import React from 'react';
import { act, create, ReactTestRenderer } from 'react-test-renderer';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import {
  ClientEvent,
  MatrixEvent,
  MemoryStore,
  SyncState,
  createClient,
  type IEvent,
} from 'matrix-js-sdk';
import type { ISyncStateData } from 'matrix-js-sdk/lib/sync';
import { QueryClient, useQueryClient } from '@tanstack/react-query';
import { ClientRoot, hasCachedClientShell } from './ClientRoot';
import { SpecVersions } from './SpecVersions';
import { useActiveSession } from '../matrix/session/useSessionStore';
import { useClientConfig } from '../config/useClientConfig';
import { StoredSession } from '../matrix/session/sessions';
import { mindroomTransport } from '../computer/mindroomTransport';
import { CallTranscriber } from '../calls/transcription/callTranscriber';
import { matrixPeerKey, responseTargetKeys } from '../lib/mindroomHttp';
import { initClient } from '../account/lifecycle/initMatrix';
import {
  clearAllCacheAndReload,
  removeCurrentClientSessionAndReload,
} from '../account/lifecycle/sessionLifecycle';
import { startClient } from '../matrix/client/clientSyncPolicy';
import { markClientClosed } from '../matrix/client/closeClient';
import { MissingCryptoStoreError } from '../matrix/client/cryptoStoreContinuity';
import { clearSecretStorageKeys } from '../matrix/client/secretStorageKeys';
import { matchesEnum } from '../lib/matchesEnum';
import { claimClientStartup } from '../lib/startupTimeline';
import { threadLinkIndex } from '../event-store/thread-links/threadLinkIndex';
import { recordThreadLinkHistory } from '../event-store/thread-links/threadLinkHistory';
import linkWire from '../matrix/protocol/__fixtures__/thread-links-v1.json';
import { deferred } from '../threads/open/test-utils/deferred';

const { passthrough } = vi.hoisted(() => ({
  passthrough: 'div',
}));

vi.mock('folds', async (importOriginal) => {
  const actual = await importOriginal<typeof import('folds')>();
  return {
    ...actual,
    Box: passthrough,
    Button: passthrough,
    Dialog: passthrough,
    Icon: passthrough,
    IconButton: passthrough,
    Icons: {
      VerticalDots: 'VerticalDots',
    },
    Menu: passthrough,
    MenuItem: passthrough,
    PopOut: passthrough,
    Spinner: passthrough,
    Text: passthrough,
    config: {
      ...actual.config,
      space: {
        ...actual.config.space,
        S100: '4px',
        S400: '16px',
      },
    },
  };
});

vi.mock('matrix-js-sdk/lib/http-api/interface', () => ({
  HttpApiEvent: {
    SessionLoggedOut: 'Session.logged_out',
  },
}));

vi.mock('focus-trap-react', () => ({
  FocusTrap: ({ children }: { children: React.ReactNode }) =>
    React.createElement('div', null, children),
}));

vi.mock('../lib/startupTimeline', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/startupTimeline')>()),
  claimClientStartup: vi.fn(),
}));

vi.mock('../account/lifecycle/initMatrix', () => ({
  initClient: vi.fn(),
}));
vi.mock('../account/lifecycle/sessionLifecycle', () => ({
  clearAllCacheAndReload: vi.fn().mockResolvedValue(undefined),
  logoutClient: vi.fn().mockResolvedValue(undefined),
  removeCurrentClientSessionAndReload: vi.fn().mockResolvedValue(undefined),
  removeSessionAndReload: vi.fn().mockResolvedValue(undefined),
}));
const matrixCall = vi.hoisted(() => ({ send: vi.fn(), sendNow: vi.fn(), dispose: vi.fn() }));
vi.mock('../matrix/lazyMatrixHttpCarrier', () => ({
  lazyMatrixHttpCarrier: () => ({ ...matrixCall }),
}));

vi.mock('../matrix/client/clientSyncPolicy', () => ({
  startClient: vi.fn(),
}));

vi.mock('../matrix/client/secretStorageKeys', () => ({
  clearSecretStorageKeys: vi.fn(),
}));

vi.mock('../ui/splash/SplashScreen', () => ({
  SplashScreen: ({ children }: { children: React.ReactNode }) =>
    React.createElement('div', null, children),
}));
vi.mock('../ui/splash/BrandedSplashScreen', () => ({
  MindRoomSplashScreen: ({
    children,
    loadingMessages,
  }: {
    children?: React.ReactNode;
    loadingMessages?: string[];
  }) => React.createElement('div', null, loadingMessages?.[0] ?? 'Loading MindRoom', children),
}));

vi.mock('../matrix/ServerConfigsLoader', () => ({
  ServerConfigsLoader: ({
    mx,
    children,
  }: {
    mx?: unknown;
    children: (config: unknown) => React.ReactNode;
  }) => {
    if (!mx) {
      throw new Error('ServerConfigsLoader missing mx prop');
    }

    return React.createElement(
      'div',
      null,
      children({ capabilities: {}, mediaConfig: {}, authMetadata: undefined })
    );
  },
}));

vi.mock('../matrix/hooks/useCapabilities', () => ({
  CapabilitiesProvider: ({ children }: { children: React.ReactNode }) =>
    React.createElement('div', null, children),
}));

vi.mock('../matrix/hooks/useMediaConfig', () => ({
  MediaConfigProvider: ({ children }: { children: React.ReactNode }) =>
    React.createElement('div', null, children),
}));

vi.mock('../matrix/hooks/useMatrixClient', () => ({
  MatrixClientProvider: ({ children }: { children: React.ReactNode }) =>
    React.createElement('div', null, children),
}));

vi.mock('./SpecVersions', () => ({
  SpecVersions: ({ children }: { children: React.ReactNode }) =>
    React.createElement('div', null, children),
}));

vi.mock('./SyncStatus', () => ({
  // Catching up until the sync loop has reported, as the real one says.
  SyncStatus: ({ reported }: { reported?: boolean }) =>
    React.createElement('div', null, reported === false ? 'Catching up...' : 'sync'),
}));

vi.mock('../matrix/session/useSessionStore', () => ({
  useActiveSession: vi.fn(),
  useStoredSessions: () => [],
}));

vi.mock('../config/useClientConfig', () => ({
  useClientConfig: vi.fn(() => ({})),
}));

let currentSession: StoredSession | undefined;

type SyncHandler = (
  current: SyncState | null,
  previous: SyncState | null,
  data?: ISyncStateData
) => void;

type MockClient = {
  stopClient: ReturnType<typeof vi.fn>;
  on: ReturnType<typeof vi.fn>;
  once: ReturnType<typeof vi.fn>;
  removeListener: ReturnType<typeof vi.fn>;
  off: ReturnType<typeof vi.fn>;
  getRooms: ReturnType<typeof vi.fn>;
  getSyncState: ReturnType<typeof vi.fn>;
  // SyncEngine (ISSUE-207 P3.1) reads these to derive its
  // session id at construction time.
  getHomeserverUrl: ReturnType<typeof vi.fn>;
  getSafeUserId: ReturnType<typeof vi.fn>;
  store: {
    getSyncToken: ReturnType<typeof vi.fn>;
  };
  emitSync: (
    current?: SyncState | null,
    previous?: SyncState | null,
    data?: ISyncStateData
  ) => void;
};

const createMockClient = (
  options: { cachedRooms?: number; syncToken?: string | null } = {}
): MockClient => {
  const syncHandlers = new Set<SyncHandler>();
  const cachedRooms = options.cachedRooms ?? 0;
  const syncToken = options.syncToken ?? null;
  let syncState: SyncState | null = null;

  return {
    stopClient: vi.fn(),
    on: vi.fn((event: string, handler: SyncHandler) => {
      if (matchesEnum(event, ClientEvent.Sync)) syncHandlers.add(handler);
    }),
    once: vi.fn(),
    removeListener: vi.fn((event: string, handler: SyncHandler) => {
      if (matchesEnum(event, ClientEvent.Sync)) syncHandlers.delete(handler);
    }),
    off: vi.fn(),
    getRooms: vi.fn(() =>
      Array.from({ length: cachedRooms }, (_, index) => ({
        roomId: `!room${index}`,
        getMyMembership: () => 'leave',
      }))
    ),
    getSyncState: vi.fn(() => syncState),
    getHomeserverUrl: vi.fn(() => 'https://example.test'),
    getSafeUserId: vi.fn(() => '@alice:example.test'),
    store: {
      getSyncToken: vi.fn(() => syncToken),
    },
    emitSync: (current = SyncState.Syncing, previous = SyncState.Prepared, data) => {
      syncState = current;
      syncHandlers.forEach((handle) => handle(current, previous, data));
    },
  };
};

const flushEffects = async () => {
  await Promise.resolve();
  await vi.dynamicImportSettled();
};

const renderClientRoot = (children: React.ReactNode = React.createElement('div', null, 'child')) =>
  React.createElement(
    MemoryRouter,
    {
      initialEntries: ['/home/'],
    },
    React.createElement(
      Routes,
      null,
      React.createElement(Route, {
        path: '/login/*',
        element: React.createElement(React.Fragment, null, 'login page'),
      }),
      React.createElement(Route, {
        path: '*',
        element: React.createElement(ClientRoot, null, children),
      })
    )
  );

const hasRenderedText = (renderer: ReactTestRenderer | undefined, text: string): boolean =>
  !!renderer?.root.findAll((node) => typeof node.type === 'string' && node.children.includes(text))
    .length;

describe('ClientRoot', () => {
  let renderer: ReactTestRenderer | undefined;

  afterEach(() => {
    act(() => {
      renderer?.unmount();
    });
    renderer = undefined;
    currentSession = undefined;
    // Vitest 4's restoreAllMocks restores spies only; resetAllMocks clears the mocks' calls too.
    vi.resetAllMocks();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.mocked(useClientConfig).mockReturnValue({});
  });

  it('switches clients when the active session changes', async () => {
    vi.mocked(claimClientStartup).mockReturnValueOnce(vi.fn());
    vi.mocked(clearSecretStorageKeys).mockClear();
    const clientA = createMockClient();
    const clientB = createMockClient();

    currentSession = {
      sessionId: 'session-a',
      baseUrl: 'https://example.com',
      userId: '@alice:example.com',
      deviceId: 'DEVICE_A',
      accessToken: 'token-a',
      lastUsedAt: 1,
    };

    vi.mocked(useActiveSession).mockImplementation(() => currentSession);
    vi.mocked(initClient).mockImplementation(async (session) =>
      session.sessionId === 'session-a' ? (clientA as never) : (clientB as never)
    );
    vi.mocked(startClient).mockResolvedValue(undefined);

    await act(async () => {
      renderer = create(renderClientRoot());
      await flushEffects();
    });

    expect(initClient).toHaveBeenCalledWith(currentSession, expect.anything());
    expect(vi.mocked(startClient)).toHaveBeenCalledTimes(1);

    currentSession = {
      sessionId: 'session-b',
      baseUrl: 'https://matrix.org',
      userId: '@bob:matrix.org',
      deviceId: 'DEVICE_B',
      accessToken: 'token-b',
      lastUsedAt: 2,
    };

    await act(async () => {
      renderer?.update(renderClientRoot());
      await flushEffects();
    });

    expect(initClient).toHaveBeenLastCalledWith(currentSession, undefined);
    expect(vi.mocked(startClient)).toHaveBeenCalledTimes(2);
    expect(clientA.stopClient).toHaveBeenCalledTimes(1);
    expect(clientB.stopClient).not.toHaveBeenCalled();
    expect(vi.mocked(clearSecretStorageKeys)).toHaveBeenCalledTimes(1);
  });

  it.each(['joined', 'pending'] as const)(
    'flushes a %s call before disposing the outgoing client on account switch',
    async (joinState) => {
      const clientA = createMockClient({ cachedRooms: 1 });
      const clientB = createMockClient({ cachedRooms: 1 });
      const nextClientA = createMockClient({ cachedRooms: 1 });
      const alice: StoredSession = {
        sessionId: 'session-a',
        baseUrl: 'https://example.com',
        userId: '@alice:example.com',
        deviceId: 'DEVICE_A',
        accessToken: 'token-a',
        lastUsedAt: 1,
      };
      const bob: StoredSession = {
        ...alice,
        sessionId: 'session-b',
        userId: '@bob:example.com',
        deviceId: 'DEVICE_B',
      };
      currentSession = alice;
      vi.mocked(useActiveSession).mockImplementation(() => currentSession);
      vi.mocked(initClient)
        .mockResolvedValueOnce(clientA as never)
        .mockResolvedValueOnce(clientB as never)
        .mockResolvedValueOnce(nextClientA as never);
      vi.mocked(startClient).mockResolvedValue(undefined);
      const roomId = '!call:example.com';
      const targetKey = matrixPeerKey(roomId, '@mindroom_code:example.com');
      let finishJoin!: () => void;
      const pendingJoin = new Promise<void>((resolve) => {
        finishJoin = resolve;
      });
      matrixCall.send.mockImplementation(async (path: string, init?: RequestInit) => {
        const response =
          init?.method === 'POST' && path.endsWith('/call')
            ? Response.json({ call: { id: 'call-1' } })
            : Response.json({ call: null, lines: [], names: {} });
        if (joinState === 'pending' && init?.method === 'POST' && path.endsWith('/call'))
          await pendingJoin;
        responseTargetKeys.set(response, targetKey);
        return response;
      });
      let finishLeave!: () => void;
      matrixCall.sendNow.mockReturnValue(
        new Promise<void>((resolve) => {
          finishLeave = resolve;
        })
      );
      const onStatus = vi.fn();
      function JoinedCall() {
        React.useEffect(() => {
          if (currentSession !== alice || vi.mocked(initClient).mock.calls.length !== 1)
            return undefined;
          const sessions = mindroomTransport(clientA as never, {
            matrix: { scope: 'room', roomId },
          });
          const call = new CallTranscriber({
            roomId,
            sessions,
            onStatus,
            onUpdate: () => undefined,
          });
          call.start();
          return () => {
            void call.end();
          };
        }, []);
        return null;
      }
      const root = () => renderClientRoot(React.createElement(JoinedCall));
      await act(async () => {
        renderer = create(root());
      });
      if (joinState === 'joined') expect(onStatus).toHaveBeenCalledWith('transcribing', 'call-1');
      else expect(onStatus).not.toHaveBeenCalled();
      expect(matrixCall.send).toHaveBeenCalledWith(
        expect.stringMatching(/\/call$/),
        expect.objectContaining({ method: 'POST' })
      );

      currentSession = bob;
      await act(async () => {
        renderer?.update(root());
      });
      if (joinState === 'pending') {
        expect(matrixCall.sendNow).not.toHaveBeenCalled();
        expect(clientA.stopClient).not.toHaveBeenCalled();
        await act(async () => {
          finishJoin();
        });
        expect(onStatus).not.toHaveBeenCalled();
      }
      expect(matrixCall.sendNow).toHaveBeenCalledExactlyOnceWith(
        '/api/call-transcripts/v1/calls/call-1/leave',
        { method: 'POST', targetKey }
      );
      expect(initClient).toHaveBeenCalledTimes(2);
      expect(matrixCall.dispose).not.toHaveBeenCalled();
      expect(clientA.stopClient).not.toHaveBeenCalled();

      // Switching straight back must not open Alice's store while her old client is still live.
      currentSession = alice;
      await act(async () => {
        renderer?.update(root());
      });
      expect(initClient).toHaveBeenCalledTimes(2);
      await act(async () => {
        finishLeave();
      });
      expect(matrixCall.dispose).toHaveBeenCalledTimes(1);
      expect(clientA.stopClient).toHaveBeenCalledTimes(1);
      expect(initClient).toHaveBeenCalledTimes(3);
      expect(initClient).toHaveBeenLastCalledWith(alice, undefined);
    }
  );

  it('unmounts the old account shell in the same render that switches sessions', async () => {
    const clientA = createMockClient({ cachedRooms: 1 });
    let resolveClientB: ((client: MockClient) => void) | undefined;
    const clientBPromise = new Promise<MockClient>((resolve) => {
      resolveClientB = resolve;
    });

    currentSession = {
      sessionId: 'session-a',
      baseUrl: 'https://example.com',
      userId: '@alice:example.com',
      deviceId: 'DEVICE_A',
      accessToken: 'token-a',
      lastUsedAt: 1,
    };
    vi.mocked(useActiveSession).mockImplementation(() => currentSession);
    vi.mocked(initClient).mockImplementation(async (session) =>
      session.sessionId === 'session-a' ? (clientA as never) : (clientBPromise as never)
    );
    vi.mocked(startClient).mockResolvedValue(undefined);

    await act(async () => {
      renderer = create(renderClientRoot());
      await flushEffects();
    });
    expect(hasRenderedText(renderer, 'child')).toBe(true);

    currentSession = {
      sessionId: 'session-b',
      baseUrl: 'https://matrix.org',
      userId: '@bob:matrix.org',
      deviceId: 'DEVICE_B',
      accessToken: 'token-b',
      lastUsedAt: 2,
    };

    act(() => {
      renderer?.update(renderClientRoot());
    });

    expect(hasRenderedText(renderer, 'child')).toBe(false);
    expect(hasRenderedText(renderer, 'Loading MindRoom')).toBe(true);

    resolveClientB?.(createMockClient());
    await act(flushEffects);
  });

  it('uses a fresh authenticated query cache when the active account changes', async () => {
    const clientA = createMockClient({ cachedRooms: 1 });
    const clientB = createMockClient({ cachedRooms: 1 });
    const observations: Array<{
      sessionId: string;
      queryClient: QueryClient;
      cachedOwner: string | undefined;
    }> = [];

    const AccountQuery = () => {
      const renderedSession = currentSession;
      const accountQueryClient = useQueryClient();
      React.useEffect(() => {
        if (renderedSession?.sessionId === 'session-a') {
          accountQueryClient.setQueryData(['shared-account-query'], renderedSession.userId);
        }
      }, [accountQueryClient, renderedSession]);
      if (renderedSession) {
        observations.push({
          sessionId: renderedSession.sessionId,
          queryClient: accountQueryClient,
          cachedOwner: accountQueryClient.getQueryData(['shared-account-query']),
        });
      }
      return null;
    };

    currentSession = {
      sessionId: 'session-a',
      baseUrl: 'https://example.com',
      userId: '@alice:example.com',
      deviceId: 'DEVICE_A',
      accessToken: 'token-a',
      lastUsedAt: 1,
    };
    vi.mocked(useActiveSession).mockImplementation(() => currentSession);
    vi.mocked(initClient).mockImplementation(async (session) =>
      session.sessionId === 'session-a' ? (clientA as never) : (clientB as never)
    );
    vi.mocked(startClient).mockResolvedValue(undefined);

    await act(async () => {
      renderer = create(renderClientRoot(React.createElement(AccountQuery)));
      await flushEffects();
    });

    currentSession = {
      sessionId: 'session-b',
      baseUrl: 'https://matrix.org',
      userId: '@bob:matrix.org',
      deviceId: 'DEVICE_B',
      accessToken: 'token-b',
      lastUsedAt: 2,
    };

    await act(async () => {
      renderer?.update(renderClientRoot(React.createElement(AccountQuery)));
      await flushEffects();
    });

    const accountAObservation = observations.find(({ sessionId }) => sessionId === 'session-a');
    const accountBObservation = observations.find(({ sessionId }) => sessionId === 'session-b');
    expect(accountAObservation).toBeDefined();
    expect(accountBObservation).toBeDefined();
    expect(accountBObservation?.queryClient).not.toBe(accountAObservation?.queryClient);
    expect(accountBObservation?.cachedOwner).toBeUndefined();
  });

  it('does not restart the client when session metadata or rotated credentials change', async () => {
    const client = createMockClient();

    currentSession = {
      sessionId: 'session-a',
      baseUrl: 'https://example.com',
      userId: '@alice:example.com',
      deviceId: 'DEVICE_A',
      accessToken: 'token-a',
      lastUsedAt: 1,
      lastKnownPath: '/home/',
      lastKnownDisplayName: 'Alice',
    };

    vi.mocked(useActiveSession).mockImplementation(() => currentSession);
    vi.mocked(initClient).mockResolvedValue(client as never);
    vi.mocked(startClient).mockResolvedValue(undefined);

    await act(async () => {
      renderer = create(renderClientRoot());
      await flushEffects();
    });
    vi.mocked(clearSecretStorageKeys).mockClear();

    currentSession = {
      ...currentSession,
      lastUsedAt: 2,
      lastKnownPath: '/home/create/',
      lastKnownDisplayName: 'Alice Updated',
      accessToken: 'token-b',
      refreshToken: 'refresh-b',
    };

    await act(async () => {
      renderer?.update(renderClientRoot());
      await flushEffects();
    });

    expect(vi.mocked(initClient)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(startClient)).toHaveBeenCalledTimes(1);
    expect(client.stopClient).not.toHaveBeenCalled();
    expect(vi.mocked(clearSecretStorageKeys)).not.toHaveBeenCalled();
  });

  it('records an unplaced initial sync origin and projects the pair before the shell mounts', async () => {
    const marker = linkWire.crossRoomMarker;
    const destination = linkWire.crossRoomOrigin;
    const work = { roomId: marker.room_id, threadId: marker.content['m.relates_to'].event_id };
    const notes = {
      roomId: destination.room_id,
      threadId: destination.content['m.relates_to'].event_id,
    };
    const alice: StoredSession = {
      sessionId: 'thread-links-alice',
      userId: '@alice:example.org',
      baseUrl: 'https://example.org',
      deviceId: 'A',
      accessToken: 'test-token',
      lastUsedAt: 1,
    };
    const bob = { ...alice, sessionId: 'thread-links-bob', userId: '@bob:example.org' };
    const message = (roomId: string, eventId: string, content = {}): Partial<IEvent> => ({
      room_id: roomId,
      event_id: eventId,
      type: 'm.room.message',
      sender: marker.sender,
      origin_server_ts: 1,
      content: { msgtype: 'm.text', body: eventId, ...content },
    });
    const heldSource = [
      message(work.roomId, work.threadId),
      message(work.roomId, marker.content.event_id, {
        'm.relates_to': { rel_type: 'm.thread', event_id: work.threadId },
      }),
    ];
    const coldClient = (session: StoredSession, withMarker: boolean) => {
      const deliver = deferred<void>();
      const applied = deferred<void>();
      const finish = deferred<void>();
      const store = new MemoryStore();
      // The SDK applies the whole response before persisting it and reporting Prepared.
      vi.spyOn(store, 'setSyncData').mockImplementation(() => {
        applied.resolve();
        return finish.promise;
      });
      onTestFinished(() => finish.resolve());
      const joined = (events: readonly Partial<IEvent>[]) => ({
        state: {
          events: [
            {
              type: 'm.room.member',
              state_key: session.userId,
              sender: session.userId,
              event_id: '$join',
              origin_server_ts: 1,
              content: { membership: 'join' },
            },
          ],
        },
        timeline: { events, limited: false },
      });
      const mx = createClient({
        ...session,
        store,
        fetchFn: async (input) => {
          const url = new URL(String(input));
          if (url.pathname.endsWith('/versions'))
            return Response.json({ versions: ['v1.4', 'v1.11'] });
          if (url.pathname.endsWith('/capabilities')) return Response.json({ capabilities: {} });
          if (url.pathname.includes('/relations/')) return Response.json({ chunk: [] });
          if (url.pathname.includes('/pushrules')) return Response.json({ global: {} });
          if (url.pathname.endsWith('/filter')) return Response.json({ filter_id: 'filter' });
          if (!url.pathname.endsWith('/sync') || url.searchParams.has('since')) {
            return Response.json({ errcode: 'M_NOT_FOUND' }, { status: 404 });
          }
          await deliver.promise;
          return Response.json({
            next_batch: 'initial',
            rooms: {
              join: {
                [work.roomId]: joined(withMarker ? [{ ...marker, origin_server_ts: 1 }] : []),
                [notes.roomId]: joined([
                  message(notes.roomId, notes.threadId),
                  { ...destination, origin_server_ts: 2 },
                ]),
              },
            },
          });
        },
      });
      const markerDelivered = vi.fn();
      mx.on(ClientEvent.Event, (event) => {
        if (event.getId() === marker.event_id) markerDelivered();
      });
      return { mx, applied, deliver, markerDelivered };
    };
    const first = coldClient(alice, true);
    const other = coldClient(bob, false);
    const restarted = coldClient(alice, true);
    vi.mocked(useActiveSession).mockImplementation(() => currentSession);
    vi.mocked(initClient)
      .mockResolvedValueOnce(first.mx)
      .mockResolvedValueOnce(other.mx)
      .mockResolvedValueOnce(restarted.mx);
    vi.mocked(startClient).mockImplementation((mx) => mx.startClient({ threadSupport: true }));
    const boot = async (session: StoredSession, client: typeof first) => {
      currentSession = session;
      await act(async () => {
        if (renderer) renderer.update(renderClientRoot());
        else renderer = create(renderClientRoot());
      });
      await act(async () => {
        client.deliver.resolve();
        await client.applied.promise;
        // The source root was not in the response and the SDK's parent lookup missed. Supply
        // the exact root and reply now, without replaying the sideband marker.
        const source = heldSource.map((raw) => new MatrixEvent(raw));
        await client.mx.getRoom(work.roomId)!.addLiveEvents(source, { addToState: false });
      });
      expect(hasRenderedText(renderer, 'child')).toBe(false);
      expect(client.mx.getRoom(work.roomId)?.findEventById(marker.event_id)).toBeUndefined();
    };
    const connections = (client: typeof first) => {
      const index = threadLinkIndex(client.mx);
      return [index.connections(work), index.connections(notes)];
    };
    const evidence = (outgoing: boolean) => ({
      kind: 'sent',
      here: outgoing ? marker.content.event_id : destination.event_id,
      there: outgoing ? destination.event_id : marker.content.event_id,
      outgoing,
    });
    const pair = [
      [{ other: notes, evidence: [evidence(true)] }],
      [{ other: work, evidence: [evidence(false)] }],
    ];

    await boot(alice, first);
    expect(first.markerDelivered).toHaveBeenCalledOnce();
    expect(connections(first), 'reciprocal evidence before the shell mounts').toEqual(pair);

    await boot(bob, other);
    expect(threadLinkIndex(other.mx).root(work)?.getId()).toBe(work.threadId);
    expect(threadLinkIndex(other.mx).root(notes)?.getId()).toBe(notes.threadId);
    expect(connections(other)).toEqual([[], []]);
    expect(connections(first)).toEqual([[], []]);
    // Even a complete stale delivery on the retired client cannot repopulate its index.
    for (const raw of [...heldSource, message(notes.roomId, notes.threadId), destination, marker]) {
      first.mx.emit(ClientEvent.Event, new MatrixEvent({ origin_server_ts: 2, ...raw }));
    }
    await flushEffects();
    expect(threadLinkIndex(first.mx).root(work)).toBeUndefined();
    expect(connections(first)).toEqual([[], []]);
    // Once detached, a fresh recorder can seed the held endpoints but not the sync-only marker.
    const stopSeeding = recordThreadLinkHistory(first.mx);
    try {
      await flushEffects();
      expect(threadLinkIndex(first.mx).root(work)?.getId()).toBe(work.threadId);
      expect(threadLinkIndex(first.mx).root(notes)?.getId()).toBe(notes.threadId);
      expect(connections(first)).toEqual([[], []]);
    } finally {
      stopSeeding();
    }

    await boot(alice, restarted);
    expect(restarted.markerDelivered).toHaveBeenCalledOnce();
    expect(connections(restarted)).toEqual(pair);
    expect(connections(other)).toEqual([[], []]);

    // Explicit account exit closes the client before React unmounts the session.
    act(() => {
      markClientClosed(restarted.mx);
      expect(connections(restarted)).toEqual([[], []]);
      restarted.mx.emit(ClientEvent.Event, new MatrixEvent(message(work.roomId, work.threadId)));
      expect(threadLinkIndex(restarted.mx).root(work)).toBeUndefined();
    });
  });

  it('does not initialize a client when there is no active session', async () => {
    vi.mocked(useActiveSession).mockReturnValue(undefined);

    await act(async () => {
      renderer = create(renderClientRoot());
      await flushEffects();
    });

    expect(vi.mocked(initClient)).not.toHaveBeenCalled();
    expect(vi.mocked(startClient)).not.toHaveBeenCalled();
    expect(renderer?.toJSON()).toEqual('login page');
  });

  it('offers cache recovery when a created client fails to start', async () => {
    const client = createMockClient();
    currentSession = {
      sessionId: 'session-a',
      baseUrl: 'https://example.com',
      userId: '@alice:example.com',
      deviceId: 'DEVICE_A',
      accessToken: 'token-a',
      lastUsedAt: 1,
    };
    vi.mocked(useActiveSession).mockImplementation(() => currentSession);
    vi.mocked(initClient).mockResolvedValue(client as never);
    vi.mocked(startClient).mockRejectedValue(new Error('startup failed'));
    vi.mocked(clearAllCacheAndReload).mockResolvedValue(undefined);

    await act(async () => {
      renderer = create(renderClientRoot());
      await flushEffects();
    });

    expect(hasRenderedText(renderer, 'Clear Cache and Reload')).toBe(true);
    const recoveryButton = renderer?.root.findAll(
      (node) =>
        typeof node.props.onClick === 'function' &&
        node.findAll((child) => child.children.includes('Clear Cache and Reload')).length > 0
    )[0];
    await act(async () => {
      await recoveryButton?.props.onClick();
    });

    expect(vi.mocked(clearAllCacheAndReload)).toHaveBeenCalledWith(client);
  });

  it('retries startup with the latest rotated session credentials', async () => {
    const firstClient = createMockClient();
    const retryClient = createMockClient();
    currentSession = {
      sessionId: 'session-a',
      baseUrl: 'https://example.com',
      userId: '@alice:example.com',
      deviceId: 'DEVICE_A',
      accessToken: 'token-a',
      refreshToken: 'refresh-a',
      lastUsedAt: 1,
    };
    vi.mocked(useActiveSession).mockImplementation(() => currentSession);
    vi.mocked(initClient)
      .mockResolvedValueOnce(firstClient as never)
      .mockResolvedValueOnce(retryClient as never);
    vi.mocked(startClient)
      .mockRejectedValueOnce(new Error('temporary startup failure'))
      .mockResolvedValueOnce(undefined);

    await act(async () => {
      renderer = create(renderClientRoot());
      await flushEffects();
    });

    currentSession = {
      ...currentSession,
      accessToken: 'token-b',
      refreshToken: 'refresh-b',
    };
    await act(async () => {
      renderer?.update(renderClientRoot());
      await flushEffects();
    });
    expect(vi.mocked(initClient)).toHaveBeenCalledTimes(1);

    const retryButton = renderer?.root.findAll(
      (node) =>
        typeof node.props.onClick === 'function' &&
        node.findAll((child) => child.children.includes('Retry')).length > 0
    )[0];
    await act(async () => {
      retryButton?.props.onClick();
      await flushEffects();
    });

    expect(vi.mocked(initClient)).toHaveBeenCalledTimes(2);
    expect(initClient).toHaveBeenLastCalledWith(currentSession, undefined);
  });

  describe('startup interrupted by a hidden page', () => {
    const page = Object.assign(new EventTarget(), { visibilityState: 'hidden' });
    const changeVisibility = (state: 'hidden' | 'visible') => {
      page.visibilityState = state;
      page.dispatchEvent(new Event('visibilitychange'));
    };
    const flushUpdate = (update: () => void) =>
      act(async () => {
        update();
        await flushEffects();
      });
    const mount = async () => {
      currentSession = {
        sessionId: 'session-a',
        baseUrl: 'https://example.org',
        userId: '@alice:example.org',
        deviceId: 'DEVICE_A',
        accessToken: 'token-a',
        lastUsedAt: 1,
      };
      vi.mocked(useActiveSession).mockReturnValue(currentSession);
      vi.stubGlobal('document', page);
      await flushUpdate(() => {
        renderer = create(renderClientRoot());
      });
    };
    const startupError = () => renderer?.root.findAllByProps({ role: 'alert' });

    it.each(['while hidden', 'after becoming visible', 'after briefly hiding'])(
      'starts successfully after an init failure %s',
      async (timing) => {
        page.visibilityState = timing === 'after briefly hiding' ? 'visible' : 'hidden';
        let rejectInit!: (error: Error) => void;
        const client = createMockClient();
        vi.mocked(initClient)
          .mockReturnValueOnce(
            new Promise((_resolve, reject) => {
              rejectInit = reject;
            })
          )
          .mockResolvedValueOnce(client as never);
        vi.mocked(startClient).mockResolvedValue(undefined);
        await mount();

        if (timing === 'after briefly hiding') changeVisibility('hidden');
        if (timing !== 'while hidden') changeVisibility('visible');
        await flushUpdate(() => rejectInit(new Error('selectQuery failed for users')));
        expect(startupError()).toHaveLength(0);
        if (timing === 'while hidden') {
          expect(initClient).toHaveBeenCalledTimes(1);
          expect(hasRenderedText(renderer, 'Loading MindRoom')).toBe(true);
          await flushUpdate(() => changeVisibility('visible'));
        }
        expect(initClient).toHaveBeenCalledTimes(2);
        act(() => client.emitSync());
        expect(hasRenderedText(renderer, 'child')).toBe(true);
      }
    );

    it('shows Retry after a second failure and restores the automatic retry after a click', async () => {
      page.visibilityState = 'hidden';
      const error = new Error('selectQuery failed for users');
      let rejectRetry!: (error: Error) => void;
      vi.mocked(initClient)
        .mockRejectedValueOnce(error)
        .mockReturnValueOnce(
          new Promise((_resolve, reject) => {
            rejectRetry = reject;
          })
        )
        .mockRejectedValue(error);
      await mount();
      await flushUpdate(() => changeVisibility('visible'));
      expect(initClient).toHaveBeenCalledTimes(2);

      changeVisibility('hidden');
      await flushUpdate(() => rejectRetry(error));
      await flushUpdate(() => changeVisibility('visible'));
      expect(initClient).toHaveBeenCalledTimes(2);
      expect(startupError()).toHaveLength(1);
      changeVisibility('hidden');
      const retryButton = renderer?.root.findAll(
        (node) =>
          typeof node.props.onClick === 'function' &&
          node.findAll((child) => child.children.includes('Retry')).length > 0
      )[0];
      await flushUpdate(() => retryButton?.props.onClick());
      expect(initClient).toHaveBeenCalledTimes(3);
      expect(startupError()).toHaveLength(0);
      await flushUpdate(() => changeVisibility('visible'));
      expect(initClient).toHaveBeenCalledTimes(4);
      expect(startupError()).toHaveLength(1);
    });

    it('shows Encryption keys lost immediately even while hidden', async () => {
      page.visibilityState = 'hidden';
      vi.mocked(initClient).mockRejectedValue(new MissingCryptoStoreError('@alice:example.org'));
      await mount();
      expect(hasRenderedText(renderer, 'Encryption keys lost')).toBe(true);
      await flushUpdate(() => changeVisibility('visible'));
      expect(initClient).toHaveBeenCalledTimes(1);
    });

    it('stops watching visibility when unmounted while waiting to retry', async () => {
      page.visibilityState = 'hidden';
      vi.mocked(initClient).mockRejectedValue(new Error('selectQuery failed for users'));
      await mount();
      expect(getEventListeners(page, 'visibilitychange')).toHaveLength(1);
      act(() => renderer?.unmount());
      renderer = undefined;
      expect(getEventListeners(page, 'visibilitychange')).toHaveLength(0);
    });
  });

  it('uses the session-aware cleanup helper when the server logs the client out', async () => {
    let logoutHandler: (() => Promise<void>) | undefined;
    const client = {
      stopClient: vi.fn(),
      on: vi.fn((event: string, handler: () => Promise<void>) => {
        if (event === 'Session.logged_out') {
          logoutHandler = handler;
        }
      }),
      once: vi.fn(),
      removeListener: vi.fn(),
      off: vi.fn(),
      // Needed by SyncEngine (ISSUE-207 P3.1) to derive its
      // session id when ClientRoot's engine effect creates it.
      getHomeserverUrl: vi.fn(() => 'https://example.com'),
      getSafeUserId: vi.fn(() => '@alice:example.com'),
      getSyncState: vi.fn(() => null),
      getRooms: vi.fn(() => []),
      store: {
        getSyncToken: vi.fn(() => null),
      },
    };

    currentSession = {
      sessionId: 'session-a',
      baseUrl: 'https://example.com',
      userId: '@alice:example.com',
      deviceId: 'DEVICE_A',
      accessToken: 'token-a',
      lastUsedAt: 1,
    };

    vi.mocked(useActiveSession).mockImplementation(() => currentSession);
    vi.mocked(initClient).mockResolvedValue(client as never);
    vi.mocked(startClient).mockResolvedValue(undefined);

    await act(async () => {
      renderer = create(renderClientRoot());
      await flushEffects();
    });

    expect(logoutHandler).toBeTypeOf('function');

    await act(async () => {
      await logoutHandler?.();
    });

    expect(vi.mocked(removeCurrentClientSessionAndReload)).toHaveBeenCalledWith(
      client,
      currentSession
    );
  });

  it('redirects to login if the active session disappears after startup', async () => {
    const client = createMockClient();

    currentSession = {
      sessionId: 'session-a',
      baseUrl: 'https://example.com',
      userId: '@alice:example.com',
      deviceId: 'DEVICE_A',
      accessToken: 'token-a',
      lastUsedAt: 1,
    };

    vi.mocked(useActiveSession).mockImplementation(() => currentSession);
    vi.mocked(initClient).mockResolvedValue(client as never);
    vi.mocked(startClient).mockResolvedValue(undefined);

    await act(async () => {
      renderer = create(renderClientRoot());
      await flushEffects();
    });

    currentSession = undefined;

    await act(async () => {
      renderer?.update(renderClientRoot());
      await flushEffects();
    });

    expect(renderer?.toJSON()).toEqual('login page');
  });

  it('keeps the loading screen unobstructed until the first sync arrives', async () => {
    const client = createMockClient();

    currentSession = {
      sessionId: 'session-a',
      baseUrl: 'https://example.com',
      userId: '@alice:example.com',
      deviceId: 'DEVICE_A',
      accessToken: 'token-a',
      lastUsedAt: 1,
    };

    vi.mocked(useActiveSession).mockImplementation(() => currentSession);
    vi.mocked(initClient).mockResolvedValue(client as never);
    let resolveStartClient: (() => void) | undefined;
    vi.mocked(startClient).mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          resolveStartClient = resolve;
        })
    );

    await act(async () => {
      renderer = create(renderClientRoot());
      await flushEffects();
    });

    expect(hasRenderedText(renderer, 'child')).toBe(false);
    expect(hasRenderedText(renderer, 'Catching up...')).toBe(false);
    expect(hasRenderedText(renderer, 'sync')).toBe(false);
    expect(
      renderer?.root.findAll((node) => node.props['aria-label'] === 'Startup recovery options')
    ).toHaveLength(1);

    await act(async () => {
      resolveStartClient?.();
      await flushEffects();
    });

    expect(hasRenderedText(renderer, 'child')).toBe(false);
    expect(hasRenderedText(renderer, 'Catching up...')).toBe(false);
  });

  it('uses deployment-configured loading messages on the startup splash', async () => {
    const client = createMockClient();

    currentSession = {
      sessionId: 'session-a',
      baseUrl: 'https://example.com',
      userId: '@alice:example.com',
      deviceId: 'DEVICE_A',
      accessToken: 'token-a',
      lastUsedAt: 1,
    };

    vi.mocked(useClientConfig).mockReturnValue({
      splash: {
        loadingMessages: ['Warming the agents'],
      },
    });
    vi.mocked(useActiveSession).mockImplementation(() => currentSession);
    vi.mocked(initClient).mockResolvedValue(client as never);
    vi.mocked(startClient).mockResolvedValue(undefined);

    await act(async () => {
      renderer = create(renderClientRoot());
      await flushEffects();
    });

    expect(hasRenderedText(renderer, 'Warming the agents')).toBe(true);
  });

  it('renders cached UI immediately after startup when cached rooms are restored from the store', async () => {
    const client = createMockClient({ cachedRooms: 1 });

    currentSession = {
      sessionId: 'session-a',
      baseUrl: 'https://example.com',
      userId: '@alice:example.com',
      deviceId: 'DEVICE_A',
      accessToken: 'token-a',
      lastUsedAt: 1,
    };

    vi.mocked(useActiveSession).mockImplementation(() => currentSession);
    vi.mocked(initClient).mockResolvedValue(client as never);
    vi.mocked(startClient).mockResolvedValue(undefined);

    await act(async () => {
      renderer = create(renderClientRoot());
      await flushEffects();
    });

    expect(hasRenderedText(renderer, 'child')).toBe(true);
    expect(hasRenderedText(renderer, 'Catching up...')).toBe(true);
    expect(hasRenderedText(renderer, 'Loading MindRoom')).toBe(false);
    expect(
      renderer?.root.findAll((node) => node.props['aria-label'] === 'Startup recovery options')
    ).toHaveLength(0);
  });

  it.each([
    {
      label: 'an empty store after a sync error',
      cachedRooms: 0,
      state: SyncState.Error,
      allow: false,
    },
    {
      label: 'an empty newly synced account',
      cachedRooms: 0,
      state: SyncState.Prepared,
      allow: false,
    },
    {
      label: 'restored rooms before startup completes',
      cachedRooms: 1,
      state: SyncState.Prepared,
      allow: true,
    },
  ])(
    'only bypasses the versions gate for usable rooms: $label',
    async ({ cachedRooms, state, allow }) => {
      const client = createMockClient({ cachedRooms });
      currentSession = {
        sessionId: 'session-a',
        baseUrl: 'https://example.com',
        userId: '@alice:example.com',
        deviceId: 'DEVICE_A',
        accessToken: 'token-a',
        lastUsedAt: 1,
      };
      vi.mocked(useActiveSession).mockImplementation(() => currentSession);
      vi.mocked(initClient).mockResolvedValue(client as never);
      vi.mocked(startClient).mockReturnValue(new Promise(() => {}));

      await act(async () => {
        renderer = create(renderClientRoot());
        await flushEffects();
      });
      await act(async () => {
        client.emitSync(state, null);
        await flushEffects();
      });

      expect(renderer?.root.findByType(SpecVersions).props.allowCachedContent).toBe(allow);
    }
  );

  it('keeps the particle loading screen when only a saved sync token is restored', async () => {
    const client = createMockClient({ syncToken: 's123' });

    currentSession = {
      sessionId: 'session-a',
      baseUrl: 'https://example.com',
      userId: '@alice:example.com',
      deviceId: 'DEVICE_A',
      accessToken: 'token-a',
      lastUsedAt: 1,
    };

    vi.mocked(useActiveSession).mockImplementation(() => currentSession);
    vi.mocked(initClient).mockResolvedValue(client as never);
    vi.mocked(startClient).mockResolvedValue(undefined);

    await act(async () => {
      renderer = create(renderClientRoot());
      await flushEffects();
    });

    expect(hasRenderedText(renderer, 'child')).toBe(false);
    expect(hasRenderedText(renderer, 'Catching up...')).toBe(false);
    expect(hasRenderedText(renderer, 'Loading MindRoom')).toBe(true);
  });

  it('does not treat a saved sync token as a renderable cached shell without loaded rooms', () => {
    const client = createMockClient({ syncToken: 's123' });

    expect(hasCachedClientShell(client as never)).toBe(false);
  });

  it('renders cached UI after the first sync event arrives', async () => {
    const client = createMockClient();

    currentSession = {
      sessionId: 'session-a',
      baseUrl: 'https://example.com',
      userId: '@alice:example.com',
      deviceId: 'DEVICE_A',
      accessToken: 'token-a',
      lastUsedAt: 1,
    };

    vi.mocked(useActiveSession).mockImplementation(() => currentSession);
    vi.mocked(initClient).mockResolvedValue(client as never);
    vi.mocked(startClient).mockResolvedValue(undefined);

    await act(async () => {
      renderer = create(renderClientRoot());
      await flushEffects();
    });

    expect(hasRenderedText(renderer, 'child')).toBe(false);
    expect(hasRenderedText(renderer, 'Catching up...')).toBe(false);

    await act(async () => {
      client.emitSync();
      await flushEffects();
    });

    expect(hasRenderedText(renderer, 'child')).toBe(true);
    expect(hasRenderedText(renderer, 'sync')).toBe(true);
  });

  it('marks cache Prepared, then the started client, then live Prepared', async () => {
    const markStartup = vi.fn();
    vi.mocked(claimClientStartup).mockReturnValueOnce(markStartup);
    const client = createMockClient();

    currentSession = {
      sessionId: 'session-a',
      baseUrl: 'https://example.com',
      userId: '@alice:example.com',
      deviceId: 'DEVICE_A',
      accessToken: 'token-a',
      lastUsedAt: 1,
    };

    vi.mocked(useActiveSession).mockImplementation(() => currentSession);
    vi.mocked(initClient).mockResolvedValue(client as never);
    // The SDK replays the saved sync before startClient resolves.
    let started: () => void = () => undefined;
    vi.mocked(startClient).mockReturnValue(
      new Promise<void>((resolve) => {
        started = resolve;
      })
    );

    await act(async () => {
      renderer = create(renderClientRoot());
      await flushEffects();
    });

    expect(hasRenderedText(renderer, 'child')).toBe(false);
    expect(hasRenderedText(renderer, 'Catching up...')).toBe(false);
    expect(markStartup).not.toHaveBeenCalled();

    act(() => client.emitSync(SyncState.Prepared, null, { fromCache: true }));
    expect(markStartup.mock.calls).toEqual([['sync.prepared.cache']]);
    expect(hasRenderedText(renderer, 'child')).toBe(true);
    expect(hasRenderedText(renderer, 'sync')).toBe(true);

    await act(async () => {
      started();
      await flushEffects();
    });
    expect(markStartup.mock.calls).toEqual([['sync.prepared.cache'], ['sync.started']]);

    act(() => client.emitSync(SyncState.Prepared, SyncState.Prepared, {}));
    expect(markStartup.mock.calls).toEqual([
      ['sync.prepared.cache'],
      ['sync.started'],
      ['sync.first_live'],
    ]);
  });
});
