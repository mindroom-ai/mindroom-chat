import 'fake-indexeddb/auto';
import { getEventListeners } from 'node:events';
import React from 'react';
import { act, create, ReactTestRenderer } from 'react-test-renderer';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MemoryRouter, Route, Routes, useNavigate } from 'react-router-dom';
import {
  ClientEvent,
  createClient,
  EventStatus,
  IndexedDBStore,
  KnownMembership,
  MatrixEvent,
  PendingEventOrdering,
  Room,
  RoomEvent,
  RoomStateEvent,
  SyncState,
} from 'matrix-js-sdk';
import { logger } from 'matrix-js-sdk/lib/logger';
import { SyncApi, type ISyncStateData } from 'matrix-js-sdk/lib/sync';
import type { ISyncResponse } from 'matrix-js-sdk/lib/sync-accumulator';
import { QueryClient, useQueryClient } from '@tanstack/react-query';
import { ClientRoot, hasCachedClientShell } from './ClientRoot';
import { SpecVersions } from './SpecVersions';
import { useActiveSession } from '../matrix/session/useSessionStore';
import { useClientConfig } from '../config/useClientConfig';
import {
  getSessionStoreName,
  putSession,
  removeSession,
  type StoredSession,
} from '../matrix/session/sessions';
import { mindroomTransport } from '../computer/mindroomTransport';
import { CallTranscriber } from '../calls/transcription/callTranscriber';
import { matrixPeerKey, responseTargetKeys } from '../lib/mindroomHttp';
import { initClient } from '../account/lifecycle/initMatrix';
import {
  clearAllCacheAndReload,
  removeCurrentClientSessionAndReload,
} from '../account/lifecycle/sessionLifecycle';
import { startClient } from '../matrix/client/clientSyncPolicy';
import { MissingCryptoStoreError } from '../matrix/client/cryptoStoreContinuity';
import { clearSecretStorageKeys } from '../matrix/client/secretStorageKeys';
import { matchesEnum } from '../lib/matchesEnum';
import { claimClientStartup } from '../lib/startupTimeline';
import { onClientClose } from '../matrix/client/closeClient';
import { keepRedactionsInSavedSync } from '../matrix/client/savedSyncRedactions';
import { dropRoomsForgottenElsewhere } from '../matrix/client/roomsForgottenElsewhere';
import { useSyncEngine, type SyncEngine } from '../event-store/engine';
import { withAddAccountSearch } from '../navigation/addAccount';
import { deferred } from '../threads/open/test-utils/deferred';
import {
  captureCacheStoreWriteLease,
  deleteCacheStoreDb,
  getCacheStoreDbName,
  openCacheStore,
} from '../event-store/cache/db/cacheStoreDb';
import { clearRoomCachedContent } from '../event-store/cache/db/cacheEviction';
import { enqueueCacheWork } from '../event-store/cache/db/cacheScheduler';
import { loadCachedRoomEvent } from '../event-store/cache/db/cacheStoreEvents';
import {
  beginKeywordRoom,
  commitKeywordPage,
  openKeywordGate,
} from '../event-store/cache/db/cacheStoreKeywords';
import { requestResult } from '../event-store/cache/db/cacheStorePages';
import { readRecallRoomAdmission } from '../event-store/cache/db/cacheStoreRecall';
import { saveRoomEventsToCacheCommitted } from '../event-store/cache/db/cacheStoreSaves';
import {
  KEYWORD_DOCS,
  KEYWORD_POST,
  META_STORE,
  RECALL_VECTORS_STORE,
  buildRedactedRelationMetaKey,
} from '../event-store/cache/db/cacheStoreSchema';
import {
  getCacheHealth,
  reportCacheWriteError,
  resetCacheHealthForTesting,
} from '../event-store/cache/cacheHealth';
import { recallRawEvidence } from '../event-store/cache/recallEvidence';
import { recallTargetKey } from '../event-store/cache/keywordEntries';
import { writeRecallVectors } from '../event-store/cache/recallRepository';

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
  let syncHandler: SyncHandler | undefined;
  const cachedRooms = options.cachedRooms ?? 0;
  const syncToken = options.syncToken ?? null;
  let syncState: SyncState | null = null;

  return {
    stopClient: vi.fn(),
    on: vi.fn((event: string, handler: SyncHandler) => {
      if (matchesEnum(event, ClientEvent.Sync)) syncHandler = handler;
    }),
    once: vi.fn(),
    removeListener: vi.fn((event: string, handler: SyncHandler) => {
      if (matchesEnum(event, ClientEvent.Sync) && syncHandler === handler) {
        syncHandler = undefined;
      }
    }),
    getRooms: vi.fn(() =>
      Array.from({ length: cachedRooms }, (_, index) => ({ roomId: `!room${index}` }))
    ),
    getSyncState: vi.fn(() => syncState),
    getHomeserverUrl: vi.fn(() => 'https://example.test'),
    getSafeUserId: vi.fn(() => '@alice:example.test'),
    store: {
      getSyncToken: vi.fn(() => syncToken),
    },
    emitSync: (current = SyncState.Syncing, previous = SyncState.Prepared, data) => {
      syncState = current;
      syncHandler?.(current, previous, data);
    },
  };
};

const flushEffects = async () => {
  await Promise.resolve();
  await Promise.resolve();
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

  const accountSwitchCacheLosses = [
    'leave',
    'delete',
    'encryption',
    'removed',
    'replaced',
    'cleared',
    'redaction absent',
    'redaction placed',
    'redaction replaced',
    'redaction cleared',
    'redaction quota absent',
    'redaction quota placed',
    'redaction stopped before write',
    'redaction active healthy placed',
    'redaction active replaced',
    'redaction active cleared',
    'redaction active room cleared',
    'redaction active peer deleted',
    'redaction quota after receipt',
  ] as const;
  it.each(accountSwitchCacheLosses)(
    'protects Recall access during sync and account-switch drain (%s)',
    async (change) => {
      const quota = change.startsWith('redaction quota');
      const stopBeforeWrite = change === 'redaction stopped before write';
      const receiveWhileActive = quota || stopBeforeWrite || change.startsWith('redaction active');
      const healthy = change === 'redaction active healthy placed';
      const cleared = change === 'redaction cleared' || change === 'redaction active cleared';
      const storage = new Map<string, string>();
      vi.stubGlobal('localStorage', {
        getItem: (key: string) => storage.get(key) ?? null,
        setItem: (key: string, value: string) => storage.set(key, value),
        removeItem: (key: string) => storage.delete(key),
      });
      const alice = putSession({
        baseUrl: `https://drain-${change}.example.test`,
        userId: '@alice:example.test',
        deviceId: 'A',
        accessToken: 'token-a',
      });
      const { sessionId, userId } = alice;
      const dbName = getSessionStoreName(alice).sync;
      const syncStore = change.startsWith('redaction')
        ? new IndexedDBStore({ indexedDB, dbName })
        : undefined;
      const mx = createClient({ ...alice, store: syncStore });
      if (syncStore) {
        await syncStore.startup();
        vi.spyOn(syncStore, 'wantsSave').mockReturnValue(false);
        onClientClose(mx, keepRedactionsInSavedSync(mx));
      }
      const stop = vi.spyOn(mx, 'stopClient');
      const roomId = '!recall:example.test';
      const room = new Room(roomId, mx, userId, {
        pendingEventOrdering: PendingEventOrdering.Detached,
      });
      const move = (membership: KnownMembership) => {
        room.currentState.setStateEvents([
          new MatrixEvent({
            event_id: `$${membership}`,
            room_id: roomId,
            type: 'm.room.member',
            state_key: userId,
            sender: userId,
            content: { membership },
          }),
        ]);
        room.recalculate();
      };
      move(KnownMembership.Join);
      mx.store.storeRoom(room);
      mx.reEmitter.reEmit(room, [RoomEvent.MyMembership, RoomEvent.Redaction, RoomEvent.Timeline]);
      mx.reEmitter.reEmit(room.currentState, [RoomStateEvent.Events]);
      const deleted = deferred<{ joined_rooms: string[] }>();
      const joined = vi.spyOn(mx, 'getJoinedRooms').mockReturnValue(deleted.promise);
      const saved = vi.spyOn(mx.store, 'save');
      if (change === 'delete') {
        vi.spyOn(mx.http, 'authedRequest').mockResolvedValue({ rooms: {} });
        dropRoomsForgottenElsewhere(mx);
      }

      currentSession = alice;
      vi.mocked(useActiveSession).mockImplementation(() => currentSession);
      vi.mocked(initClient).mockResolvedValue(mx);
      vi.mocked(startClient).mockResolvedValue(undefined);
      vi.spyOn(mx, 'getSyncState').mockReturnValue(SyncState.Syncing);
      let navigate!: ReturnType<typeof useNavigate>;
      let engine!: SyncEngine;
      function AccountPage() {
        navigate = useNavigate();
        engine = useSyncEngine();
        return null;
      }
      const finishLeave = deferred<void>();
      const drain = vi.fn(() => finishLeave.promise);
      mindroomTransport(mx, { matrix: { scope: 'room', roomId } }).beforeRevoke(drain);
      const invalidate = (event: 'encryption' | 'leave' | 'delete') => {
        if (event === 'delete') {
          mx.store.removeRoom(roomId);
          mx.emit(ClientEvent.DeleteRoom, roomId);
        } else if (event === 'leave') move(KnownMembership.Leave);
        else {
          room.currentState.setStateEvents([
            new MatrixEvent({
              event_id: '$encrypt',
              room_id: roomId,
              type: 'm.room.encryption',
              state_key: '',
              sender: userId,
              content: { algorithm: 'm.megolm.v1.aes-sha2' },
            }),
          ]);
        }
      };
      try {
        await act(async () => {
          renderer = create(renderClientRoot(React.createElement(AccountPage)));
        });
        expect(engine.isLiveMode()).toBe(true);
        if (change === 'delete') {
          await act(async () => {
            mx.emit(ClientEvent.Sync, SyncState.Syncing, SyncState.Prepared, {
              nextSyncToken: 'after-join',
            });
          });
          expect(joined).toHaveBeenCalledOnce();
        }

        const original = {
          event_id: '$visible',
          room_id: roomId,
          origin_server_ts: 1,
          sender: userId,
          type: 'm.room.message',
          content: { msgtype: 'm.text', body: 'fixture' },
        };
        const key = recallTargetKey('message', roomId, original.event_id);
        const proof = new Map([[original.event_id, recallRawEvidence(original)!]]);
        let db = (await openCacheStore(sessionId))!;
        const counts = () => {
          const txn = db.transaction([KEYWORD_DOCS, RECALL_VECTORS_STORE]);
          return Promise.all(
            [KEYWORD_DOCS, RECALL_VECTORS_STORE].map((name) =>
              requestResult(txn.objectStore(name).count())
            )
          );
        };
        await saveRoomEventsToCacheCommitted(sessionId, roomId, [original]);
        const gate = (await openKeywordGate(db))!;
        const basis = (await beginKeywordRoom(db, gate, roomId, 'fixture', () => true))!;
        await commitKeywordPage(
          db,
          gate,
          basis,
          [],
          [
            {
              entry: {
                key,
                roomId,
                kind: 'message',
                eventId: original.event_id,
                encrypted: false,
                sourceIds: [original.event_id],
                timestamp: 1,
                text: 'fixture',
                stamp: 'raw',
                revision: 'raw',
                sender: userId,
              },
              proof,
              folded: ' fixture ',
              offsets: [0],
              starts: [0],
            },
          ],
          null
        );
        expect(
          await writeRecallVectors(
            sessionId,
            roomId,
            captureCacheStoreWriteLease(sessionId, roomId),
            proof,
            [
              {
                roomId,
                key,
                signature: 'fixture',
                revision: 'raw',
                sourceIds: [original.event_id],
                scale: 1,
                vector: Int8Array.of(1),
              },
            ],
            () => true
          )
        ).toBe(true);
        expect(await counts()).toEqual([1, 1]);

        const openAddAccount = async () => {
          await act(async () => {
            void navigate(withAddAccountSearch('/login/'));
          });
          expect(renderer?.toJSON()).toBe('login page');
          expect(drain).toHaveBeenCalledOnce();
          expect(stop).not.toHaveBeenCalled();
          expect(engine.isStarted()).toBe(false);
          expect(engine.isLiveMode()).toBe(false);
        };
        if (!receiveWhileActive) await openAddAccount();
        const positive = { ...original, event_id: '$too-late', origin_server_ts: 2 };
        if (!receiveWhileActive)
          mx.emit(RoomEvent.Timeline, new MatrixEvent(positive), room, false, false, {
            liveEvent: true,
            timeline: room.getLiveTimeline(),
          });

        if (syncStore) {
          const remove = {
            ...original,
            event_id: '$redaction',
            origin_server_ts: 3,
            type: 'm.room.redaction',
            redacts: original.event_id,
            content: { redacts: original.event_id },
          };
          const edit = {
            ...positive,
            event_id: '$late-replacement',
            content: {
              ...positive.content,
              'm.relates_to': { rel_type: 'm.replace', event_id: '$other' },
            },
          };
          const physical = () => {
            const names = [KEYWORD_DOCS, KEYWORD_POST, RECALL_VECTORS_STORE];
            const txn = db.transaction([...names, META_STORE]);
            return Promise.all([
              ...names.map((name) => requestResult(txn.objectStore(name).count())),
              requestResult(
                txn
                  .objectStore(META_STORE)
                  .getKey(buildRedactedRelationMetaKey(roomId, original.event_id))
              ).then(Boolean),
            ]);
          };
          const produced = vi.fn();
          const applied = vi.fn();
          mx.on(ClientEvent.Event, produced);
          room.on(RoomEvent.Redaction, applied);
          const latchQuota = () => {
            vi.spyOn(console, 'warn').mockImplementation(() => {});
            vi.spyOn(console, 'error').mockImplementation(() => {});
            reportCacheWriteError(
              'fixture',
              new DOMException('Storage is full', 'QuotaExceededError')
            );
            expect(getCacheHealth().state).toBe('read-only');
          };
          if (quota && change !== 'redaction quota after receipt') latchQuota();
          const placed = change.endsWith(' placed');
          if (placed) {
            await room.addLiveEvents([new MatrixEvent(structuredClone(original))], {
              addToState: false,
            });
            if (!receiveWhileActive || quota) {
              const pending = new MatrixEvent({ ...structuredClone(remove), event_id: '~pending' });
              pending.setStatus(EventStatus.SENDING);
              pending.setTxnId('pending');
              room.addPendingEvent(pending, 'pending');
              expect(applied).toHaveBeenCalledOnce();
              await enqueueCacheWork(sessionId, 'write', async () => {});
              expect(await physical()).toEqual([1, 1, 1, false]);
              expect(await loadCachedRoomEvent(sessionId, roomId, original.event_id)).toEqual(
                original
              );
              room.updatePendingEvent(pending, EventStatus.NOT_SENT);
              room.updatePendingEvent(pending, EventStatus.CANCELLED);
              applied.mockClear();
            }
          } else expect(room.findEventById(original.event_id)).toBeUndefined();
          expect(await physical()).toEqual([1, 1, 1, false]);

          const releaseCache = deferred<void>();
          const held = enqueueCacheWork(sessionId, 'write', () => releaseCache.promise);
          try {
            if (change === 'redaction cleared') await deleteCacheStoreDb(sessionId);
            const api = new SyncApi(mx, {}, { logger, canResetEntireTimeline: () => false });
            const batch = {
              next_batch: receiveWhileActive ? 'while-active' : 'during-drain',
              rooms: {
                join: {
                  [roomId]: {
                    timeline: { events: [remove, positive, edit], prev_batch: 'previous' },
                  },
                },
              },
            } as unknown as ISyncResponse;
            await api['processSyncResponse'](
              { catchingUp: false, nextSyncToken: batch.next_batch },
              batch
            );
            expect(produced).toHaveBeenCalledWith(expect.objectContaining({ event: remove }));
            expect(applied).toHaveBeenCalledTimes(placed ? 1 : 0);
            if (change === 'redaction quota after receipt') latchQuota();
            if (change === 'redaction replaced' || change === 'redaction active replaced') {
              putSession({ ...alice, deviceId: 'B' });
              // Stop positive writes as the replaced client leaves, before releasing the lane.
              if (receiveWhileActive) await openAddAccount();
            }
            if (change === 'redaction active cleared') await deleteCacheStoreDb(sessionId);
            if (change === 'redaction active room cleared')
              await clearRoomCachedContent(sessionId, roomId);
            if (change === 'redaction active peer deleted') {
              await requestResult(indexedDB.deleteDatabase(getCacheStoreDbName(sessionId)));
              // A peer can have reopened this cache by the time the old write starts.
              db = (await openCacheStore(sessionId))!;
            }
            await syncStore.setSyncData(batch);
            mx.emit(ClientEvent.Sync, SyncState.Syncing, SyncState.Syncing, {
              nextSyncToken: batch.next_batch,
            });
            expect(saved).toHaveBeenCalledExactlyOnceWith(true);
            await saved.mock.results[0]?.value;
            const reader = new IndexedDBStore({ indexedDB, dbName });
            createClient({ ...alice, store: reader });
            try {
              await reader.startup();
              expect(await reader.getSavedSyncToken()).toBe(batch.next_batch);
              expect(
                (await reader.getSavedSync())?.roomsData.join[roomId]?.timeline.events
              ).toEqual(
                expect.arrayContaining([expect.objectContaining({ event_id: remove.event_id })])
              );
            } finally {
              await reader.destroy();
            }
            expect(stop).not.toHaveBeenCalled();
            if (receiveWhileActive && change !== 'redaction active replaced') {
              expect(engine.isStarted()).toBe(true);
              expect(engine.isLiveMode()).toBe(true);
            }
            if (stopBeforeWrite) {
              expect(getCacheHealth().state).toBe('healthy');
              expect(await physical()).toEqual([1, 1, 1, false]);
              await openAddAccount();
            }
            if (!engine.isStarted()) {
              await act(async () => finishLeave.resolve());
              expect(stop).toHaveBeenCalledOnce();
              expect(mx.listenerCount(ClientEvent.Event)).toBe(1); // The test probe only.
            }
          } finally {
            releaseCache.resolve();
            await held;
          }
          await enqueueCacheWork(sessionId, 'write', async () => {});
          if (cleared) {
            expect(await indexedDB.databases()).not.toContainEqual(
              expect.objectContaining({ name: getCacheStoreDbName(sessionId) })
            );
          } else if (
            change === 'redaction active room cleared' ||
            change === 'redaction active peer deleted'
          ) {
            expect(await physical()).toEqual([0, 0, 0, false]);
          } else {
            const replaced =
              change === 'redaction replaced' || change === 'redaction active replaced';
            if (healthy) {
              await vi.waitFor(async () => {
                expect(await loadCachedRoomEvent(sessionId, roomId, remove.event_id)).toBeDefined();
                expect(
                  await loadCachedRoomEvent(sessionId, roomId, positive.event_id)
                ).toBeDefined();
              });
            }
            expect.soft(await physical()).toEqual(replaced ? [1, 1, 1, false] : [0, 0, 0, true]);
            const raw = await loadCachedRoomEvent(sessionId, roomId, original.event_id);
            if (healthy) {
              expect(raw?.content?.body).toBeUndefined();
              expect(raw?.unsigned?.redacted_because?.event_id).toBe(remove.event_id);
            } else {
              if (receiveWhileActive && !replaced) expect.soft(raw?.content?.body).toBeUndefined();
              else expect.soft(raw).toEqual(replaced ? original : undefined);
              expect(await loadCachedRoomEvent(sessionId, roomId, remove.event_id)).toBeUndefined();
              expect(await loadCachedRoomEvent(sessionId, roomId, edit.event_id)).toBeUndefined();
              expect(
                await loadCachedRoomEvent(sessionId, roomId, positive.event_id)
              ).toBeUndefined();
            }
          }
          if (engine.isStarted()) await openAddAccount();
        } else if (change === 'cleared') {
          await deleteCacheStoreDb(sessionId);
          const open = vi.spyOn(indexedDB, 'open');
          invalidate('encryption');
          invalidate('delete');
          await Promise.all(
            open.mock.results.map(
              ({ value }) =>
                new Promise<void>((resolve) => {
                  value.addEventListener('success', () => resolve());
                  value.addEventListener('error', () => resolve());
                })
            )
          );
          expect(await indexedDB.databases()).not.toContainEqual(
            expect.objectContaining({ name: getCacheStoreDbName(sessionId) })
          );
        } else if (change === 'removed' || change === 'replaced') {
          if (change === 'removed') removeSession(sessionId);
          invalidate('leave');
          // A loss may be dispatched just before the account registry changes, but not run yet.
          if (change === 'replaced') putSession({ ...alice, deviceId: 'B' });
          invalidate('encryption');
          invalidate('delete');
          await flushEffects();
          expect(await counts()).toEqual([1, 1]);
          expect(await readRecallRoomAdmission(sessionId, roomId)).toEqual({
            left: false,
            encrypted: false,
          });
        } else {
          if (change === 'delete') {
            deleted.resolve({ joined_rooms: [] });
            await vi.waitFor(() => expect(saved).toHaveBeenCalledWith(true), { timeout: 700 });
            expect(mx.getRoom(roomId)).toBeNull();
          } else if (change === 'leave' || change === 'encryption') invalidate(change);
          await vi.waitFor(async () => expect(await counts()).toEqual([0, 0]), { timeout: 700 });
          expect(await readRecallRoomAdmission(sessionId, roomId)).toEqual({
            left: change !== 'encryption',
            encrypted: change === 'encryption',
          });
          expect(await loadCachedRoomEvent(sessionId, roomId, positive.event_id)).toBeUndefined();
          expect(stop).not.toHaveBeenCalled();
        }
      } finally {
        resetCacheHealthForTesting();
        await act(async () => finishLeave.resolve());
      }
      expect(stop).toHaveBeenCalledOnce();
      expect(mx.listenerCount(RoomEvent.MyMembership)).toBe(0);
      expect(mx.listenerCount(ClientEvent.DeleteRoom)).toBe(0);
      expect(mx.listenerCount(RoomStateEvent.Events)).toBe(0);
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
