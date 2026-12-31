// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { webcrypto } from 'node:crypto';
import { BroadcastChannel } from 'node:worker_threads';
import {
  ClientEvent,
  createClient,
  KnownMembership,
  MatrixEvent,
  Room,
  SyncState,
} from 'matrix-js-sdk';
import { act, useRef, useState, type PropsWithChildren } from 'react';
import { fireEvent, renderHook, screen, waitFor } from '@testing-library/react';
import { createRoot } from 'react-dom/client';
import { Link, MemoryRouter, Route, Routes } from 'react-router-dom';
import {
  ClientConfigProvider,
  type ClientConfig,
  type ClientConfigAuthority,
} from '../config/useClientConfig';
import { useRecallNotice } from '../command-palette/useRecallNotice';
import { RecallSettings } from '../settings/pages/RecallSettings';
import '../ui/__tests__/kitSetup';
import { afterEach, expect, it, vi, type MockInstance } from 'vitest';
import { persistRoomChunkWithPreferLive } from '../event-store/cache/eventRepository';
import * as eventRepository from '../event-store/cache/eventRepository';
import * as cacheChanges from '../event-store/cache/historyCacheChanges';
import {
  captureCacheStoreWriteLease,
  openCacheStore,
  revokeCacheStoreWrites,
} from '../event-store/cache/db/cacheStoreDb';
import { loadCachedRoomEvent } from '../event-store/cache/db/cacheStoreEvents';
import { requestResult } from '../event-store/cache/db/cacheStorePages';
import {
  KEYWORD_STATE,
  KEYWORD_STORES,
  ROOM_LEDGER_STORE,
  type CachedRoomLedgerRecord,
} from '../event-store/cache/db/cacheStoreSchema';
import { saveRoomEventsToCacheCommitted } from '../event-store/cache/db/cacheStoreSaves';
import { recallRawEvidence } from '../event-store/cache/recallEvidence';
import * as recallRepository from '../event-store/cache/recallRepository';
import {
  writeRecallVectors,
  readCachedRedactedEventIds,
} from '../event-store/cache/recallRepository';
import { createSyncEngine } from '../event-store/engine/syncEngine';
import { useOpenIdBindingState } from '../computer/useAgentServers';
import { computerServiceStorageKey } from '../preferences/accountStorageKeys';
import { markClientDeactivated } from '../matrix/client/closeClient';
import {
  getSessionStore,
  putSession,
  removeSession,
  SESSION_STORE_KEY,
} from '../matrix/session/sessions';
import { getSyncedEdit, keepSyncedEdits } from '../matrix/client/syncedEdits';
import { getEditedEvent, getLatestMessageContent } from '../matrix/room';
import { MatrixClientProvider } from '../matrix/hooks/useMatrixClient';
import * as selectedRoom from '../navigation/useSelectedRoom';
import { RecallFeature, useRecallRuntime, type RecallRuntime } from './RecallFeature';
import { parseRecallQuery, RecallIndex } from './recallIndex';
import {
  getRecallSettings,
  recallUnchosen,
  reserveRecallOptOut,
  setRecallSettings,
} from './recallSettings';
import { clearRecallSettings, recallNoticeKey, recallSettingsKey } from './recallSettingsStorage';
import { createRecallWorker } from './recallWorkerClient';
import { createRecallWorkHandler, type RecallWorkInput } from './recall.worker';

afterEach(() => localStorage.clear());

// jsdom does not run workers. Use the real keyword index in process.
vi.mock('./recallWorkerClient', () => ({
  createRecallWorker: vi.fn(() => {
    const index = new RecallIndex();
    return {
      stop: () => undefined,
      send: async (work: RecallWorkInput) => {
        if (work.action === 'search') return { ranks: index.search(work.query, work.titlesOnly) };
        if (work.action !== 'update') return undefined;
        work.removes.forEach((key) => index.remove(key));
        return index.update(work.puts);
      },
    };
  }),
}));

it.each(['other tab', 'fresh scan', 'late sync edit'] as const)(
  'renders and searches the surviving revision of a durably redacted synced edit (%s)',
  async (scenario) => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('crypto', webcrypto);
    vi.stubGlobal('BroadcastChannel', BroadcastChannel);
    const otherTab = new BroadcastChannel('mindroom-cache-history');
    vi.stubGlobal('matchMedia', () => ({ matches: false }));
    const userId = '@reader:example.test';
    const roomId = `!unopened-${scenario.replaceAll(' ', '-')}:example.test`;
    const login = {
      baseUrl: 'https://gap.example.test',
      userId,
      deviceId: 'TEST',
      accessToken: 'fixture',
    };
    const mx = createClient({ ...login });
    const room = new Room(roomId, mx, userId);
    mx.store.storeRoom(room);
    room.updateMyMembership(KnownMembership.Join);
    room.currentState.setStateEvents([
      new MatrixEvent({
        event_id: '$create',
        room_id: roomId,
        origin_server_ts: 0,
        sender: userId,
        state_key: '',
        type: 'm.room.create',
        content: { creator: userId },
      }),
      new MatrixEvent({
        event_id: '$join',
        room_id: roomId,
        origin_server_ts: 1,
        sender: userId,
        state_key: userId,
        type: 'm.room.member',
        content: { membership: 'join' },
      }),
    ]);
    const engine = createSyncEngine({
      mx,
      getPrefetchConfig: () => ({ scope: 'current-room-only' }),
    });
    const { sessionId } = engine;
    const stopSyncedEdits = keepSyncedEdits(mx);
    engine.start();
    const threadId = '$root';
    const message = (id: string, body: string, ts: number) => ({
      event_id: id,
      room_id: roomId,
      sender: '@writer:example.test',
      origin_server_ts: ts,
      type: 'm.room.message',
      content: { msgtype: 'm.text', body },
    });
    const reply = (id: string, body: string) => ({
      ...message(id, body, 3),
      content: {
        msgtype: 'm.text',
        body,
        'm.relates_to': { rel_type: 'm.thread', event_id: threadId },
      },
    });
    const edit = (id: string, target: string, body: string) => ({
      ...message(id, `* ${body}`, 4),
      content: {
        'm.relates_to': { rel_type: 'm.replace', event_id: target },
        'm.new_content': { msgtype: 'm.text', body },
      },
    });
    const original = reply('$reply', 'Surviving walrus revision');
    const gone = edit('$gone', '$reply', 'Redacted narwhal');
    const kept = edit('$kept', '$other', 'Ordinary puffin edit');
    const persist = async (
      chunk: Parameters<typeof persistRoomChunkWithPreferLive>[0]['chunk']
    ) => {
      return persistRoomChunkWithPreferLive({
        mx,
        sessionId,
        room,
        chunk,
      });
    };
    let runtime: RecallRuntime | undefined;
    function ObserveRuntime() {
      runtime = useRecallRuntime(mx).runtime;
      return null;
    }
    const view = createRoot(document.createElement('div'));
    const settle = async () =>
      act(async () => {
        await vi.waitFor(() => expect(runtime?.history.coverage().warming).toBe(false));
      });
    const hits = async (query: string) =>
      (
        await runtime?.history.worker.send({
          action: 'search',
          query: parseRecallQuery(query),
          titlesOnly: false,
        })
      )?.ranks;
    const entry = () =>
      [...(runtime?.history.entries.values() ?? [])].find(
        ({ eventId }) => eventId === original.event_id
      );
    const shownReply = new MatrixEvent(original);
    const selected = () => getEditedEvent(original.event_id, shownReply, undefined);
    const displayed = () => getLatestMessageContent(shownReply, selected()).body;
    const late = scenario === 'late sync edit';
    let commit: MockInstance<typeof cacheChanges.notifyHistoryCacheChange> | undefined;
    try {
      await persist([
        message(threadId, 'A thread about birds', 2),
        original,
        reply('$other', 'Original gull revision'),
      ]);
      await act(async () => {
        putSession(login);
        view.render(
          <MatrixClientProvider value={mx}>
            <ClientConfigProvider value={{}}>
              <MemoryRouter>
                <RecallFeature />
              </MemoryRouter>
            </ClientConfigProvider>
            <ObserveRuntime />
          </MatrixClientProvider>
        );
      });
      // The SDK keeps edits without opening the thread or placing its replies.
      await act(async () => {
        for (const wire of late ? [kept] : [gone, kept])
          mx.emit(ClientEvent.Event, new MatrixEvent(wire));
      });
      await settle();
      expect(await hits('narwhal')).toHaveLength(late ? 0 : 1);
      expect(await hits('walrus')).toHaveLength(late ? 1 : 0);
      expect(await hits('puffin')).toHaveLength(1);
      expect(room.getThread(threadId)).toBeNull();
      if (!late) expect(selected()?.getId()).toBe(gone.event_id);

      const before = runtime;
      if (scenario === 'fresh scan') {
        await act(async () => setRecallSettings(sessionId, { mode: 'off' }));
        expect(runtime).toBeUndefined();
      }
      // Do not deliver the local notification or a live SDK redaction to this tab.
      commit = vi.spyOn(cacheChanges, 'notifyHistoryCacheChange').mockImplementation(() => {});
      await act(async () => {
        await persist([
          {
            ...message('$redaction', '', 5),
            type: 'm.room.redaction',
            redacts: gone.event_id,
            content: { redacts: gone.event_id },
          },
        ]);
      });
      expect(await readCachedRedactedEventIds(sessionId, roomId, [gone.event_id])).toEqual(
        new Set([gone.event_id])
      );
      if (!late) expect(getSyncedEdit(original.event_id, mx)?.getId()).toBe(gone.event_id);

      await act(async () => {
        if (scenario === 'fresh scan') {
          setRecallSettings(sessionId, { mode: 'keywords' });
        } else if (late) {
          mx.emit(ClientEvent.Event, new MatrixEvent(gone));
        } else {
          for (const [id, change] of commit!.mock.calls)
            otherTab.postMessage({ sessionId: id, ...change });
        }
      });
      if (scenario === 'fresh scan') expect(runtime).not.toBe(before);
      else expect(runtime).toBe(before);
      if (late) {
        // The original hit is invalidated once the SDK retains this late edit.
        expect(entry()).toBeUndefined();
      }
      await act(async () => {
        await vi.waitFor(async () => {
          expect(await hits('walrus')).toHaveLength(1);
          expect(await hits('narwhal')).toEqual([]);
          expect(await hits('puffin')).toHaveLength(1);
          const published = entry();
          expect(published).toMatchObject({
            text: original.content.body,
            revision: original.event_id,
          });
          expect(runtime?.history.current(published!)).toBe(true);
        });
      });
      expect(displayed()).toBe(original.content.body);
    } finally {
      commit?.mockRestore();
      otherTab.close();
      await act(async () => view.unmount());
      removeSession(sessionId);
      localStorage.clear();
      engine.stop();
      stopSyncedEdits();
      vi.unstubAllGlobals();
    }
  }
);

const BindingWitness = () => <output>{useOpenIdBindingState()}</output>;
const waitForBinding = async (state = 'bound') => {
  await screen.findByText(state);
  await act(async () => undefined);
};

const mountRecall = (
  off = false,
  options?: {
    baseUrl?: string;
    prepare?: (mx: ReturnType<typeof createClient>, session: string) => void;
    authority: () => ClientConfigAuthority;
    displayed?: ClientConfig;
    notice?: boolean;
    bindingWitness?: boolean;
    openRoom?: string;
    navigateTo?: string;
    settings?: boolean;
  }
) => {
  const login = {
    baseUrl: options?.baseUrl ?? 'https://matrix.example.test',
    userId: '@reader:example.test',
    deviceId: 'TEST',
    accessToken: 'fixture',
  };
  const mx = createClient({ ...login });
  const { sessionId } = putSession(login);
  if (off) setRecallSettings(sessionId, { mode: 'off' });
  options?.prepare?.(mx, sessionId);
  const Notice = () => {
    const field = useRef<HTMLInputElement>(null);
    return (
      <div data-recall-notice>
        <input ref={field} aria-label="Find anything" />
        {useRecallNotice(true, () => field.current?.focus())}
      </div>
    );
  };
  let setOpen!: (open: boolean) => void;
  let setHistory!: (mounted: boolean) => void;
  const Wrapper = ({ children }: PropsWithChildren) => {
    const [open, toggle] = useState(options?.notice);
    setOpen = toggle;
    const [history, toggleHistory] = useState(true);
    setHistory = toggleHistory;
    return (
      <MatrixClientProvider value={mx}>
        <ClientConfigProvider
          value={options?.displayed ?? siteConfig}
          authority={options?.authority()}
        >
          <MemoryRouter initialEntries={[`/home/${options?.openRoom ?? ''}`]}>
            <Routes>
              <Route
                path="/home/:roomIdOrAlias?"
                element={
                  <>
                    {history && <RecallFeature />}
                    {open && <Notice />}
                    {options?.navigateTo && (
                      <Link to={`/home/${options.navigateTo}`}>Open next room</Link>
                    )}
                  </>
                }
              />
            </Routes>
          </MemoryRouter>
          {options?.settings && <RecallSettings />}
          {options?.bindingWitness && <BindingWitness />}
          {children}
        </ClientConfigProvider>
      </MatrixClientProvider>
    );
  };
  const view = renderHook(() => useRecallRuntime(mx).runtime, { wrapper: Wrapper });
  return {
    mx,
    login,
    sessionId,
    result: view.result,
    rerender: view.rerender,
    setOpen: (open: boolean) => act(() => setOpen(open)),
    setHistory: (mounted: boolean) => act(() => setHistory(mounted)),
    cleanup: (clear = true) => {
      view.unmount();
      if (clear) localStorage.clear();
    },
  };
};

it('follows the room route without restarting the history or worker', async () => {
  const open = '!open:example.test';
  const next = '!next:example.test';
  const recent = '!recent:example.test';
  vi.mocked(createRecallWorker).mockClear();
  const pages = vi.spyOn(eventRepository, 'loadRoomOfflineEventBatch');
  const { cleanup, result } = mountRecall(false, {
    authority: () => 'unavailable',
    openRoom: open,
    navigateTo: next,
    prepare(mx) {
      [open, next, recent].forEach((id, i) => {
        const room = new Room(id, mx, mx.getSafeUserId());
        mx.store.storeRoom(room);
        room.updateMyMembership(KnownMembership.Join);
        vi.spyOn(room, 'getLastActiveTimestamp').mockReturnValue(i);
      });
    },
  });
  try {
    const original = result.current?.history;
    expect(original).toBeDefined();
    fireEvent.click(screen.getByRole('link', { name: 'Open next room' }));
    await waitFor(() =>
      expect(pages.mock.calls.slice(0, 2).map(([, id]) => id)).toEqual([open, next])
    );
    expect(result.current?.history).toBe(original);
    expect(createRecallWorker).toHaveBeenCalledTimes(1);
  } finally {
    cleanup();
    pages.mockRestore();
  }
});

const notifyStorage = (key: string | null) => {
  window.dispatchEvent(new StorageEvent('storage', { key, storageArea: localStorage }));
};

it.each(['removed', 'replaced by a new device'] as const)(
  'keeps this login’s Recall runtime when another stored account becomes active, but stops it when this login is %s',
  (scenario) => {
    const { login, sessionId, result, cleanup } = mountRecall();
    try {
      const running = result.current;
      expect(running).toBeDefined();
      const other = putSession({ ...login, userId: '@other:example.test' }, { setActive: false });
      const store = { ...getSessionStore(), activeSessionId: other.sessionId };
      const publishStore = () => {
        localStorage.setItem(SESSION_STORE_KEY, JSON.stringify(store));
        notifyStorage(SESSION_STORE_KEY);
      };
      act(publishStore);
      expect(result.current).toBe(running);
      store.sessions = store.sessions.flatMap((session) => {
        if (session.sessionId !== sessionId) return [session];
        return scenario === 'removed' ? [] : [{ ...session, deviceId: 'NEW' }];
      });
      act(publishStore);
      expect(result.current).toBeUndefined();
    } finally {
      cleanup();
    }
  }
);

it.each(['same tab', 'record first', 'clear all'] as const)(
  'does not start Recall when logging out after choosing Off (%s)',
  (scenario) => {
    vi.mocked(createRecallWorker).mockClear();
    const { mx, sessionId, result, cleanup } = mountRecall(true);
    const assertOff = () => {
      expect(result.current).toBeUndefined();
      expect(createRecallWorker).not.toHaveBeenCalled();
    };
    try {
      assertOff();
      if (scenario === 'same tab') {
        act(() => {
          markClientDeactivated(mx);
          removeSession(sessionId);
          clearRecallSettings(sessionId);
        });
      } else if (scenario === 'clear all') {
        act(() => {
          localStorage.clear();
          notifyStorage(null);
        });
      } else {
        act(() => {
          localStorage.removeItem(SESSION_STORE_KEY);
          notifyStorage(SESSION_STORE_KEY);
        });
        assertOff();
        act(() => {
          const key = recallSettingsKey(sessionId);
          localStorage.removeItem(key);
          notifyStorage(key);
        });
      }
      assertOff();
    } finally {
      cleanup();
    }
  }
);

const placeholder = '{"mode":"keywords","unchosen":true}';
const origin = 'https://words.example.test:8443';
const otherOrigin = 'https://second.example.test';
const siteConfig = { mindroom: { computers: { apiUrl: origin, trustedApiUrls: [otherOrigin] } } };

const meaningFixture = (scenario?: {
  authority?: ClientConfigAuthority;
  displayed?: ClientConfig;
  lazyMember?: boolean;
  stored?: string;
  notice?: boolean;
  bindingWitness?: boolean;
  left?: boolean;
  openRoom?: string;
  settings?: boolean;
  denyInstance?: boolean;
  denyRooms?: boolean;
  hint?: boolean;
  deferStatus?: Promise<void>;
  deferQuery?: Promise<void>;
  preference?: string;
  startFromCache?: boolean;
  binding?: 'absent' | 'unreachable';
  disabled?: boolean;
  rooms?: { count: number; prefix: string };
}) => {
  let authority = scenario?.authority ?? siteConfig;
  let signature = 'sample-v1';
  let disabled = scenario?.disabled;
  let unreachable = scenario?.binding === 'unreachable';
  const requests: { url: URL; texts?: string[]; pin?: string; signal?: AbortSignal | null }[] = [];
  vi.stubGlobal('matchMedia', () => ({ matches: false }));
  const wire = vi.fn<typeof fetch>(async (input, init) => {
    const url = new URL(String(input));
    const body = init?.body
      ? (JSON.parse(String(init.body)) as { texts?: string[]; expectedSignature?: string })
      : undefined;
    requests.push({ url, texts: body?.texts, pin: body?.expectedSignature, signal: init?.signal });
    if (url.pathname.endsWith('/versions')) {
      if (unreachable) throw new TypeError('Homeserver unreachable');
      return Response.json({
        versions: [],
        unstable_features: { 'io.mindroom.openid_audience': scenario?.binding !== 'absent' },
      });
    }
    if (url.pathname.endsWith('client-sessions'))
      return Response.json({ session_token: 'test-token', expires_at: Date.now() / 1000 + 600 });
    if (url.pathname.endsWith('/status')) {
      await scenario?.deferStatus;
      if (
        scenario?.denyInstance &&
        (scenario.denyRooms || !url.searchParams.get('room_id')?.includes('match3'))
      )
        return new Response(null, { status: 403 });
      return Response.json({
        enabled: !disabled,
        model: signature,
        provider: 'sample',
        tags: [],
        signature,
        dimensions: 2,
        maxTextsPerRequest: 16,
        maxCharsPerText: 2000,
        maxRequestBytes: 131072,
        maxResponseBytes: 262144,
      });
    }
    if (body?.texts?.includes('First invented question')) await scenario?.deferQuery;
    if (disabled) return new Response(null, { status: 404 });
    if (body?.expectedSignature !== signature) return new Response(null, { status: 409 });
    return Response.json({ signature, dimensions: 2, vectors: ['AACAPwAAAAA='] });
  });
  vi.stubGlobal('fetch', wire);
  const mount = () =>
    mountRecall(false, {
      authority: () => authority,
      displayed:
        scenario?.displayed ??
        (scenario?.authority === 'unavailable' && scenario.notice ? {} : siteConfig),
      notice: scenario?.notice,
      bindingWitness: scenario?.bindingWitness,
      openRoom: scenario?.openRoom,
      settings: scenario?.settings,
      prepare: (mx, session) => {
        vi.spyOn(mx, 'getSyncState').mockReturnValue(
          scenario?.startFromCache ? SyncState.Prepared : SyncState.Syncing
        );
        if (scenario?.preference !== undefined)
          localStorage.setItem(
            computerServiceStorageKey(mx.getSafeUserId()),
            JSON.stringify(scenario.preference)
          );
        vi.spyOn(mx.http, 'authedRequest').mockResolvedValue({ access_token: 'fixture' });
        if (scenario?.stored !== undefined)
          localStorage.setItem(recallSettingsKey(session), scenario.stored);
        const advertise = (name: string, apiUrl: string, hint?: boolean) => {
          const room = new Room(`!${name}:example.test`, mx, mx.getSafeUserId());
          mx.store.storeRoom(room);
          room.updateMyMembership(
            scenario?.left && name === 'offer' ? KnownMembership.Leave : KnownMembership.Join
          );
          const agent = '@mindroom_fixture:example.test';
          room.currentState.setStateEvents([
            new MatrixEvent({
              event_id: '$create',
              type: 'm.room.create',
              room_id: room.roomId,
              state_key: '',
              sender: mx.getSafeUserId(),
              content: {},
            }),
            ...(scenario?.lazyMember
              ? []
              : [
                  new MatrixEvent({
                    type: 'm.room.member',
                    room_id: room.roomId,
                    state_key: agent,
                    sender: agent,
                    content: { membership: 'join' },
                  }),
                ]),
            new MatrixEvent({
              type: 'io.mindroom.server',
              room_id: room.roomId,
              state_key: agent,
              sender: agent,
              content: { api_origin: apiUrl, recall: hint ? { v: 1 } : undefined },
            }),
          ]);
        };
        const rooms = scenario?.rooms;
        if (rooms) for (let i = 0; i < rooms.count; i++) advertise(`${rooms.prefix}-${i}`, origin);
        if (scenario?.denyInstance) {
          advertise('wrong', otherOrigin);
          ['match1', 'match2', 'match3', 'match4'].forEach((name) =>
            advertise(name, origin, name === 'match3' && scenario.hint)
          );
        } else if (scenario?.notice) advertise('offer', otherOrigin, scenario.hint);
        if (scenario?.openRoom) advertise('open', origin, true);
      },
    });
  const view = mount();
  const ready = () =>
    waitFor(() => expect(view.result.current?.meaning?.status().ready).toBe(true));
  const query = (text: string) =>
    view.result.current?.meaning?.query(text, new AbortController().signal);
  return {
    ...view,
    ready,
    requests,
    query,
    mount,
    restoreBinding: () => {
      unreachable = false;
    },
    enable: () => {
      disabled = false;
    },
    disable: () => {
      disabled = true;
    },
    drift: (next = 'sample-v2') => {
      signature = next;
    },
    config: (next: ClientConfigAuthority) => {
      authority = next;
      view.rerender();
    },
  };
};

const statusRequests = (fixture: ReturnType<typeof meaningFixture>) =>
  fixture.requests.filter(({ url }) => url.pathname.endsWith('/status'));
const goLive = (mx: ReturnType<typeof createClient>) => {
  vi.mocked(mx.getSyncState).mockReturnValue(SyncState.Syncing);
  mx.emit(ClientEvent.Sync, SyncState.Syncing, SyncState.Prepared);
};
const deferred = () => {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
};

const sampleApproval = (destination: string) => ({
  kind: 'mindroom' as const,
  destination,
  signature: 'sample-v1',
  model: 'sample-v1',
  provider: 'sample',
  dimensions: 2,
  tags: [],
});
const hintOffer = { authority: 'unavailable', notice: true, hint: true } as const;

it.each([
  ['off', '{"mode":"off"}'],
  ['keywords', '{"mode":"keywords"}'],
  ['corrupt', '{broken'],
  [
    'approved',
    JSON.stringify({
      mode: 'meaning',
      approval: {
        kind: 'mindroom',
        destination: otherOrigin,
        signature: 'explicit',
        model: 'explicit',
        dimensions: 2,
        tags: [],
        provider: 'test',
      },
    }),
  ],
])('does not automatically replace %s', async (_label, stored) => {
  const { requests, sessionId, mx } = meaningFixture({ stored, startFromCache: true });
  await act(async () => goLive(mx));
  expect(requests.every(({ url }) => url.origin !== origin)).toBe(true);
  expect(localStorage.getItem(recallSettingsKey(sessionId))).toBe(stored);
});

it('does not start automatic meaning when its setting cannot be read', async () => {
  const read = Storage.prototype.getItem;
  vi.spyOn(Storage.prototype, 'getItem').mockImplementation(function (this: Storage, key) {
    if (key.startsWith('history-search-v1')) throw new Error('Blocked');
    return read.call(this, key);
  });
  const { requests, result } = meaningFixture();
  await act(async () => undefined);
  expect(result.current?.meaning).toBeUndefined();
  expect(requests).toEqual([]);
});

it.each(['unavailable', 'pending'] as const)(
  'keeps Keywords with %s authority even when a cached config names a server',
  async (authority) => {
    const { result, requests, mx } = meaningFixture({ authority, startFromCache: true });
    await act(async () => goLive(mx));
    expect(result.current?.history).toBeDefined();
    expect(result.current?.meaning).toBeUndefined();
    expect(requests).toEqual([]);
  }
);

it('will not dispatch or accept an in-flight result after fresh config stops naming the origin', async () => {
  const { promise, release } = deferred();
  const fixture = meaningFixture({ deferQuery: promise });
  await fixture.ready();
  const pending = fixture.query('First invented question');
  await waitFor(() => expect(fixture.requests.at(-1)?.texts).toEqual(['First invented question']));
  fixture.config({ mindroom: { computers: { apiUrl: otherOrigin } } });
  release();
  expect(await pending).toBeUndefined();
  const count = fixture.requests.length;
  expect(await fixture.query('No longer authorized')).toBeUndefined();
  expect(fixture.requests).toHaveLength(count);
});

it('probes once on the named origin using at most three eligible rooms after 403 and re-probes on drift', async () => {
  const fixture = meaningFixture({ denyInstance: true });
  await fixture.ready();
  const statuses = () => statusRequests(fixture).map(({ url }) => url.searchParams.get('room_id'));
  const rooms = [null, '!match1:example.test', '!match2:example.test', '!match3:example.test'];
  expect(statuses()).toEqual(rooms);
  expect(localStorage.getItem(recallSettingsKey(fixture.sessionId))).toBe(placeholder);
  fixture.drift();
  await act(async () => {
    expect(await fixture.query('Invented question')).toBeUndefined();
  });
  await fixture.ready();
  expect(statuses()).toEqual([...rooms, ...rooms]);
  expect(await fixture.query('A new question')).toBeDefined();
  expect(fixture.requests.at(-1)?.pin).toBe('sample-v2');
  const versions = ({ url }: (typeof fixture.requests)[number]) =>
    url.pathname.endsWith('/versions');
  expect(fixture.requests.filter(versions).map(({ url }) => url.origin)).toEqual([
    fixture.login.baseUrl,
    fixture.login.baseUrl,
  ]);
  expect(
    fixture.requests.every((request) => versions(request) || request.url.origin === origin)
  ).toBe(true);
  fixture.drift('sample-v3');
  await act(async () => {
    expect(await fixture.query('A second model change')).toBeUndefined();
    await fixture.result.current?.purging;
  });
  expect(statuses()).toEqual([...rooms, ...rooms]);
});

it('stops at three rooms when every room denies instance access', async () => {
  const fixture = meaningFixture({ denyInstance: true, denyRooms: true });
  await waitFor(() => expect(fixture.result.current?.meaning?.status().state).toBe('unavailable'));
  expect(statusRequests(fixture)).toHaveLength(4);
  expect(fixture.requests.some(({ texts }) => texts)).toBe(false);
});

it.each(['choice in another tab', 'logout'] as const)(
  'blocks dispatch immediately on %s',
  async (revoke) => {
    const fixture = meaningFixture();
    await fixture.ready();
    const count = fixture.requests.length;
    await act(async () => {
      if (revoke === 'logout') {
        markClientDeactivated(fixture.mx);
        removeSession(fixture.sessionId);
        clearRecallSettings(fixture.sessionId);
      } else localStorage.setItem(recallSettingsKey(fixture.sessionId), '{"mode":"keywords"}');
      expect(await fixture.query('Must not leave')).toBeUndefined();
    });
    expect(fixture.requests).toHaveLength(count);
  }
);

it.each(['tap', 'dismiss', 'no hint', 'close during tap', 'logout during tap'] as const)(
  'handles the hint offer: %s',
  async (action) => {
    const { promise, release } = deferred();
    const fixture = meaningFixture({
      ...hintOffer,
      bindingWitness: action === 'no hint' || action === 'dismiss',
      hint: action !== 'no hint',
      deferStatus: promise,
    });
    const button = (key: string) => screen.queryByRole('button', { name: key });
    expect(fixture.requests.every(({ url }) => url.origin !== otherOrigin)).toBe(true);
    if (action === 'no hint') {
      await waitForBinding();
      expect(button('Turn on')).toBeNull();
      return;
    }
    await waitFor(() => expect(button('Turn on')).not.toBeNull());
    if (action === 'dismiss') {
      fireEvent.click(button('Dismiss')!);
      expect(button('Turn on')).toBeNull();
      expect(localStorage.getItem(recallNoticeKey(fixture.sessionId))).toBe('1');
      fixture.cleanup(false);
      fixture.mount();
      await waitForBinding();
      expect(button('Turn on')).toBeNull();
      expect(fixture.requests.every(({ url }) => url.origin !== otherOrigin)).toBe(true);
      return;
    }
    fireEvent.click(button('Turn on')!);
    await waitFor(() => expect(statusRequests(fixture)[0]).toBeDefined());
    fixture.rerender();
    if (action === 'close during tap') fixture.setOpen(false);
    if (action === 'logout during tap') act(() => markClientDeactivated(fixture.mx));
    await act(async () => release());
    if (action === 'logout during tap') {
      expect(getRecallSettings(fixture.sessionId).mode).toBe('keywords');
      expect(fixture.requests.some(({ texts }) => texts)).toBe(false);
    } else
      await waitFor(() =>
        expect(getRecallSettings(fixture.sessionId)).toMatchObject({
          mode: 'meaning',
          approval: { destination: otherOrigin },
        })
      );
  }
);

it.each([[[]], [['http://localhost:8000']], [[origin]]])(
  'does not offer an unlisted origin with site trust %j',
  async (urls) => {
    const fixture = meaningFixture({
      ...hintOffer,
      bindingWitness: true,
      displayed: { mindroom: { computers: { trustedApiUrls: urls } } },
    });
    await waitForBinding();
    expect(screen.queryByRole('button', { name: 'Turn on' })).toBeNull();
    expect(fixture.requests.every(({ url }) => url.origin !== otherOrigin)).toBe(true);
  }
);

it('does not offer a server published only in a room the user left', async () => {
  meaningFixture({ ...hintOffer, left: true, bindingWitness: true });
  await waitForBinding();
  expect(turnOn()).toBeNull();
});

it('prefers the open room offer over the origin which sorts first', async () => {
  meaningFixture({
    ...hintOffer,
    openRoom: '!open:example.test',
    displayed: { mindroom: { computers: { trustedApiUrls: [otherOrigin, origin] } } },
  });
  await screen.findByRole('button', { name: 'Turn on' });
  expect(screen.queryByText(/words\.example\.test:8443/)).not.toBeNull();
});

it.each(['unmount', 'logout'] as const)('aborts pending status on %s', async (event) => {
  const { promise, release } = deferred();
  const fixture = meaningFixture({ deferStatus: promise });
  try {
    await waitFor(() => expect(statusRequests(fixture)).toHaveLength(1));
    const signal = statusRequests(fixture)[0]?.signal;
    expect(signal?.aborted).toBe(false);
    if (event === 'unmount') fixture.cleanup(false);
    else
      act(() => {
        markClientDeactivated(fixture.mx);
        // Logout must abort before the effect cleanup caused by its re-render.
        expect(signal?.aborted).toBe(true);
      });
    expect(signal?.aborted).toBe(true);
  } finally {
    await act(async () => release());
  }
});

it('offers a hinted origin before the agent membership is loaded', async () => {
  const fixture = meaningFixture({ ...hintOffer, lazyMember: true });
  expect(await screen.findByRole('button', { name: 'Turn on' })).toBeDefined();
  expect(fixture.requests.every(({ url }) => url.origin !== otherOrigin)).toBe(true);
});

it('shows the automatic notice every time Find anything opens until dismissed', async () => {
  const fixture = meaningFixture({ notice: true });
  const notice = () => screen.getByRole('button', { name: 'Turn off meaning search' });
  await fixture.ready();
  expect(notice()).toBeDefined();
  expect(localStorage.getItem(recallNoticeKey(fixture.sessionId))).toBeNull();
  fixture.setOpen(false);
  fixture.setOpen(true);
  expect(notice()).toBeDefined();
  fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
  fixture.setOpen(false);
  fixture.setOpen(true);
  expect(screen.queryByRole('button', { name: 'Turn off meaning search' })).toBeNull();
  expect(fixture.result.current?.meaning?.status().ready).toBe(true);
});

it.each([
  ['Turn on', hintOffer],
  ['Turn off meaning search', { notice: true }],
  ['Dismiss', { notice: true }],
])('returns focus to the search field after %s', async (name, options) => {
  const fixture = meaningFixture(options);
  if (options !== hintOffer) await fixture.ready();
  const button = await screen.findByRole('button', { name });
  button.focus();
  await act(async () => fireEvent.click(button));
  expect(document.activeElement).toBe(screen.getByLabelText('Find anything'));
});

const seedRecallVector = async (session: string) => {
  const roomId = '!vectors:example.test';
  const raw = {
    event_id: '$sample',
    room_id: roomId,
    sender: '@writer:example.test',
    origin_server_ts: 1,
    type: 'm.room.message',
    content: { msgtype: 'm.text', body: 'A synthetic document' },
  };
  const lease = captureCacheStoreWriteLease(session, roomId);
  await act(async () => {
    expect(await saveRoomEventsToCacheCommitted(session, roomId, [raw])).toBe(true);
  });
  const record = {
    roomId,
    key: 'chunk',
    signature: 'sample-v1',
    revision: 'sample',
    sourceIds: [raw.event_id],
    vector: Int8Array.of(127, 0),
    scale: 1 / 127,
  };
  expect(
    await writeRecallVectors(
      session,
      roomId,
      lease,
      new Map([[raw.event_id, recallRawEvidence(raw)!]]),
      [record],
      () => true
    )
  ).toBe(true);
  expect(
    (await recallRepository.readRecallVectorBlock(session, roomId)).rows.map(({ key }) => key)
  ).toEqual([record.key]);
  return {
    key: record.key,
    readKeys: async () =>
      (await recallRepository.readRecallVectorBlock(session, roomId)).rows.map(({ key }) => key),
  };
};

it.each(['keywords', 'matching approval', 'connecting', 'no authority'] as const)(
  'handles existing automatic vectors when switching to %s',
  async (choice) => {
    const fixture = meaningFixture(
      choice === 'connecting'
        ? { deferStatus: deferred().promise }
        : choice === 'no authority'
          ? { authority: 'unavailable' }
          : undefined
    );
    if (choice === 'connecting')
      await waitFor(() => expect(statusRequests(fixture)).not.toHaveLength(0));
    else if (choice !== 'no authority') await fixture.ready();
    const session = fixture.sessionId;
    const { readKeys, key } = await seedRecallVector(session);
    await act(async () =>
      setRecallSettings(
        session,
        choice !== 'matching approval'
          ? { mode: choice === 'no authority' ? 'off' : 'keywords' }
          : {
              mode: 'meaning',
              approval: sampleApproval(origin),
            }
      )
    );
    await waitFor(async () =>
      expect(await readKeys()).toEqual(choice === 'matching approval' ? [key] : [])
    );
  }
);

const turnOn = () => screen.queryByRole('button', { name: 'Turn on' });
const tapOffer = () => fireEvent.click(turnOn()!);
const unavailable = () =>
  screen.queryByText(/meaning search (is )?unavailable/i, { selector: '[data-recall-notice]' });

it.each(['before tap', 'during tap'] as const)(
  'applies a fresh site denylist %s despite a cached offer',
  async (when) => {
    const { promise, release } = deferred();
    const fixture = meaningFixture({ ...hintOffer, deferStatus: promise });
    await waitFor(() => expect(turnOn()).not.toBeNull());
    if (when === 'during tap') {
      tapOffer();
      await waitFor(() => expect(statusRequests(fixture)).toHaveLength(1));
    }
    await act(async () => {
      fixture.config({ mindroom: { computers: { trustedApiUrls: [] } } });
      release();
    });
    expect(turnOn()).toBeNull();
    expect(fixture.requests.some(({ texts }) => texts)).toBe(false);
    expect(getRecallSettings(fixture.sessionId).mode).toBe('keywords');
  }
);

it.each(['', otherOrigin])(
  'does not automatically use the deployment origin over a Computer service preference of %j',
  async (preference) => {
    const fixture = meaningFixture({ preference });
    await act(async () => undefined);
    expect(statusRequests(fixture).some(({ url }) => url.origin === origin)).toBe(false);
  }
);

it.each(['automatic', 'tap'])(
  'stops the %s connection before the sample if the Computer service is turned off',
  async (kind) => {
    const { promise, release } = deferred();
    const fixture = meaningFixture(
      kind === 'automatic' ? { deferStatus: promise } : { ...hintOffer, deferStatus: promise }
    );
    if (kind === 'tap') {
      await waitFor(() => expect(turnOn()).not.toBeNull());
      tapOffer();
    }
    await waitFor(() => expect(statusRequests(fixture)).toHaveLength(1));
    await act(async () => {
      const key = computerServiceStorageKey(fixture.mx.getSafeUserId());
      localStorage.setItem(key, JSON.stringify(''));
      notifyStorage(key);
      release();
    });
    expect(fixture.requests.some(({ texts }) => texts)).toBe(false);
  }
);

it('waits for the first live sync and uses advertised access rooms with lazy-loaded members', async () => {
  const fixture = meaningFixture({ startFromCache: true, denyInstance: true, lazyMember: true });
  await act(async () => undefined);
  expect(statusRequests(fixture)).toEqual([]);
  await act(async () => goLive(fixture.mx));
  await fixture.ready();
  expect(statusRequests(fixture).at(-1)?.url.searchParams.get('room_id')).toBe(
    '!match3:example.test'
  );
});

it('keeps one tap in progress across closing and reopening Find anything', async () => {
  const { promise, release } = deferred();
  const fixture = meaningFixture({ ...hintOffer, deferStatus: promise });
  await waitFor(() => expect(turnOn()).not.toBeNull());
  tapOffer();
  await waitFor(() => expect(statusRequests(fixture)).toHaveLength(1));
  fixture.setOpen(false);
  fixture.setOpen(true);
  const disabled = (turnOn() as HTMLButtonElement).disabled;
  tapOffer();
  expect(statusRequests(fixture)).toHaveLength(1);
  await act(async () => release());
  await fixture.ready();
  expect(disabled).toBe(true);
  expect(statusRequests(fixture)).toHaveLength(2);
  expect(fixture.requests.filter(({ texts }) => texts)).toHaveLength(1);
  expect(getRecallSettings(fixture.sessionId).mode).toBe('meaning');
});

it.each([
  ['automatic', 'absent'],
  ['tap', 'absent'],
  ['automatic', 'unreachable'],
  ['tap', 'unreachable'],
] as const)('rejects room fallback during %s when binding is %s', async (mode, binding) => {
  const tap = mode === 'tap';
  const fixture = meaningFixture({
    authority: tap ? 'unavailable' : siteConfig,
    displayed: siteConfig,
    notice: tap,
    hint: tap,
    preference: origin,
    denyInstance: true,
    binding,
  });
  if (tap) fireEvent.click(await screen.findByRole('button', { name: 'Turn on' }));
  await act(async () => undefined);
  expect(statusRequests(fixture).map(({ url }) => url.searchParams.get('room_id'))).toEqual([null]);
  expect(fixture.requests.some(({ texts }) => texts)).toBe(false);
  if (tap) expect(unavailable()).not.toBeNull();
  expect(recallUnchosen(fixture.sessionId)).toBe(true);
  if (!tap)
    expect(fixture.result.current?.meaning?.status().state).toBe(
      binding === 'unreachable' ? 'paused' : 'unavailable'
    );
  const decisions = fixture.requests.filter(({ url }) => /\/(status|versions)$/.test(url.pathname));
  expect(decisions.map(({ url }) => url.origin)).toEqual([origin, fixture.login.baseUrl]);
  if (!tap && binding === 'unreachable') {
    fixture.restoreBinding();
    await waitFor(() => expect(fixture.result.current?.meaning?.status().ready).toBe(true), {
      timeout: 4000,
    });
    expect(statusRequests(fixture).at(-1)?.url.searchParams.get('room_id')).toBe(
      '!match3:example.test'
    );
  }
});

it('rechecks the MindRoom model when Settings approves it after testing', async () => {
  const fixture = meaningFixture({ settings: true, stored: '{"mode":"keywords"}' });
  fireEvent.click(screen.getByRole('button', { name: 'Keywords + meaning' }));
  fireEvent.click(screen.getByRole('button', { name: 'Embedding provider' }));
  fireEvent.click(await screen.findByText(origin));
  fireEvent.click(screen.getByRole('button', { name: 'Test with sample text' }));
  const approve = await screen.findByRole('button', { name: 'Allow meaning search' });
  expect(statusRequests(fixture)).toHaveLength(1);
  fixture.drift();
  await act(async () => fireEvent.click(approve));
  await act(async () => {
    expect(await fixture.query('Invented query after approval')).toBeUndefined();
  });
  expect(
    fixture.requests.some(({ texts }) => texts?.includes('Invented query after approval'))
  ).toBe(false);
  expect(statusRequests(fixture)).toHaveLength(2);
  expect(getRecallSettings(fixture.sessionId)).toEqual({ mode: 'keywords', review: true });
  expect(screen.getByText('Search provider changed. Review settings.')).toBeDefined();
});

it('does not offer a discovered server when the homeserver does not bind sign-in tokens', async () => {
  const fixture = meaningFixture({ ...hintOffer, binding: 'absent', bindingWitness: true });
  await waitForBinding('unbound');
  expect(turnOn()).toBeNull();
  expect(fixture.requests.some(({ url }) => url.origin === otherOrigin)).toBe(false);
});

it.each(['same-tab approval', 'cross-tab approval', 'keywords'] as const)(
  'handles an earlier failed tap after %s',
  async (choice) => {
    const { promise, release } = deferred();
    const fixture = meaningFixture({ ...hintOffer, deferStatus: promise, disabled: true });
    await waitFor(() => expect(turnOn()).not.toBeNull());
    tapOffer();
    await waitFor(() => expect(statusRequests(fixture)).toHaveLength(1));
    fixture.setOpen(false);
    await act(async () => release());
    fixture.setOpen(true);
    expect(unavailable()).not.toBeNull();
    expect(turnOn()).toBeNull();

    fixture.enable();
    const next = {
      mode: 'meaning',
      approval: sampleApproval(otherOrigin),
    } as const satisfies Parameters<typeof setRecallSettings>[1];
    await act(async () => {
      if (choice === 'cross-tab approval') {
        const key = recallSettingsKey(fixture.sessionId);
        localStorage.setItem(key, JSON.stringify(next));
        notifyStorage(key);
      } else
        setRecallSettings(fixture.sessionId, choice === 'keywords' ? { mode: 'keywords' } : next);
    });
    if (choice !== 'keywords') await fixture.ready();
    expect(unavailable()).toBeNull();
    expect(turnOn()).toBeNull();
  }
);

const saveInventedHistory = (session: string, rooms: Room[], count: number) =>
  Promise.all(
    rooms.map(({ roomId }, i) => {
      const events = Array.from({ length: count }, (_, j) => ({
        event_id: `$load-${i}-${j}`,
        room_id: roomId,
        origin_server_ts: j + 1,
        type: 'm.room.message',
        sender: '@writer:example.test',
        content: { body: `Invented history ${i} ${j}`, msgtype: 'm.text' },
      }));
      return saveRoomEventsToCacheCommitted(session, roomId, events);
    })
  );

it.each([
  'saved Off',
  'refused Off',
  'newer Keywords',
  'removed login',
  'replacement device',
] as const)(
  'finishes queued keyword erasure only for the saved login still choosing Off (%s)',
  async (choice) => {
    await vi.mocked(createRecallWorker).withImplementation(
      () => {
        const handler = createRecallWorkHandler();
        let pending = Promise.resolve();
        return {
          stop: handler.close,
          send: (work) => {
            const result = pending.then(() => handler.run(work));
            pending = result.then(
              () => undefined,
              () => undefined
            );
            return result.then((row) => ({ ...row, id: 1 }));
          },
        };
      },
      async () => {
        const roomId = '!interrupted-keywords:example.test';
        const fixture = mountRecall(false, {
          baseUrl: `https://keyword-erasure-${choice.toLowerCase().replaceAll(' ', '-')}.example.test`,
          authority: () => 'unavailable',
          displayed: {},
          settings: true,
          prepare(mx) {
            const userId = mx.getSafeUserId();
            const room = new Room(roomId, mx, userId);
            mx.store.storeRoom(room);
            room.updateMyMembership(KnownMembership.Join);
            room.currentState.setStateEvents([
              new MatrixEvent({
                type: 'm.room.create',
                event_id: '$create',
                room_id: roomId,
                sender: userId,
                state_key: '',
                content: { creator: userId },
              }),
            ]);
          },
        });
        const { sessionId, login, mx, result, cleanup, setHistory } = fixture;
        let release: (() => void) | undefined;
        try {
          await act(async () => {
            expect(await saveInventedHistory(sessionId, mx.getRooms(), 1)).toEqual([true]);
          });
          const db = (await openCacheStore(sessionId))!;
          const old = (await recallRepository.openRecallKeywordHistory(sessionId))!;
          await waitFor(async () => expect((await old.roomWork(roomId, 1))[0]?.count).toBe(1));

          const ledger = () =>
            requestResult<CachedRoomLedgerRecord>(
              db.transaction(ROOM_LEDGER_STORE).objectStore(ROOM_LEDGER_STORE).get(roomId)
            );
          const charged = await ledger();
          expect(charged.recallBytes).toBeGreaterThan(0);

          // Hold the keyword stores busy until the old runtime and Off effect are gone.
          const state = db.transaction(KEYWORD_STATE).objectStore(KEYWORD_STATE);
          let held = true;
          const keepAlive = () => {
            if (held) state.get('').onsuccess = keepAlive;
          };
          keepAlive();
          release = () => {
            held = false;
          };
          const writes = vi.spyOn(db, 'transaction');
          try {
            const refusal = choice === 'refused Off' ? refuseRecallWrite(sessionId) : undefined;
            try {
              fireEvent.click(screen.getByRole('button', { name: 'Off' }));
            } finally {
              refusal?.mockRestore();
            }
            expect(getRecallSettings(sessionId).mode).toBe('off');
            await waitFor(() =>
              expect(
                writes.mock.calls.some(
                  ([scope, mode]) =>
                    mode === 'readwrite' && Array.isArray(scope) && scope.includes(KEYWORD_STATE)
                )
              ).toBe(true)
            );
            if (choice === 'newer Keywords')
              fireEvent.click(screen.getByRole('button', { name: 'Keywords' }));
            setHistory(false);
            if (choice !== 'newer Keywords') {
              markClientDeactivated(mx);
              revokeCacheStoreWrites(sessionId);
              if (choice === 'removed login') removeSession(sessionId);
              else if (choice === 'replacement device') putSession({ ...login, deviceId: 'NEW' });
              else putSession({ ...login, userId: '@next:example.test' });
            }
          } finally {
            writes.mockRestore();
            release();
          }
          expect(result.current).toBeUndefined();
          if (choice === 'saved Off' || choice === 'refused Off') {
            expect(getSessionStore().sessions).toContainEqual(
              expect.objectContaining({ sessionId, deviceId: login.deviceId })
            );
            const txn = db.transaction([...KEYWORD_STORES]);
            expect(
              await Promise.all(
                KEYWORD_STORES.map((name) => requestResult(txn.objectStore(name).count()))
              )
            ).toEqual(KEYWORD_STORES.map((name) => Number(name === KEYWORD_STATE)));
            expect(await recallRepository.openRecallKeywordHistory(sessionId)).toBeUndefined();
            const released = await ledger();
            expect(released).not.toHaveProperty('recallBytes');
            expect(released?.approxBytes).toBe(charged.approxBytes - charged.recallBytes!);
            expect(await loadCachedRoomEvent(sessionId, roomId, '$load-0-0')).toMatchObject({
              content: { body: 'Invented history 0 0' },
            });
            return;
          }
          expect((await old.roomWork(roomId, 1))[0]?.count).toBe(1);
          expect(await ledger()).toEqual(charged);
          if (choice !== 'newer Keywords') return;

          setHistory(true);
          await waitFor(async () => {
            const current = (await recallRepository.openRecallKeywordHistory(sessionId))!;
            expect(current.gate).not.toBe(old.gate);
            expect((await current.roomWork(roomId, 1))[0]).toMatchObject({
              count: 1,
              cursor: null,
            });
          });
          expect((await old.roomWork(roomId, 1))[0]).toBeUndefined();

          const rebuilt = (await recallRepository.openRecallKeywordHistory(sessionId))!;
          const manifest = (await rebuilt.roomWork(roomId, 1))[0];
          const replay = vi.spyOn(
            recallRepository.RecallKeywordHistoryAccess.prototype,
            'sourcePage'
          );
          try {
            const beforePeer = result.current?.history;
            act(() => {
              // A peer receives the delayed Off event after the new generation is already built.
              window.dispatchEvent(
                new StorageEvent('storage', {
                  key: recallSettingsKey(sessionId),
                  newValue: '{"mode":"off"}',
                  storageArea: localStorage,
                })
              );
            });
            await waitFor(() => {
              expect(result.current?.history).not.toBe(beforePeer);
              expect(result.current?.history.coverage().passages).toBe(1);
            });
            const peer = (await recallRepository.openRecallKeywordHistory(sessionId))!;
            expect(peer.gate).toBe(rebuilt.gate);
            expect((await peer.roomWork(roomId, 1))[0]).toEqual(manifest);
            expect(replay).not.toHaveBeenCalled();
          } finally {
            replay.mockRestore();
          }
        } finally {
          release?.();
          cleanup();
        }
      }
    );
  }
);

it('updates Settings but not RecallFeature after a burst of redactions', async () => {
  const { mx, sessionId, result, cleanup } = mountRecall(false, {
    authority: () => 'unavailable',
    displayed: {},
    settings: true,
    prepare(client) {
      const room = new Room('!redaction-burst:example.test', client, client.getSafeUserId());
      client.store.storeRoom(room);
      room.updateMyMembership(KnownMembership.Join);
    },
  });
  // Only RecallFeature calls this hook in this fixture, and the spy calls through.
  const featureRenders = vi.spyOn(selectedRoom, 'useSelectedRoom');
  try {
    await act(async () => {
      expect(await saveInventedHistory(sessionId, mx.getRooms(), 3)).toEqual([true]);
    });
    await screen.findByText(/Indexed rooms: 1.*Messages: 3/);
    const entries = [...result.current!.history.entries.values()];
    featureRenders.mockClear();
    act(() => {
      entries.forEach(({ eventId, roomId }, i) => {
        mx.emit(
          ClientEvent.Event,
          new MatrixEvent({
            event_id: `$redaction-${i}`,
            room_id: roomId,
            type: 'm.room.redaction',
            redacts: eventId,
            content: { redacts: eventId },
          })
        );
      });
    });
    expect(screen.getByText(/Indexed rooms: 1.*Messages: 0/)).toBeDefined();
    expect(featureRenders).not.toHaveBeenCalled();

    act(() => markClientDeactivated(mx));
    expect(screen.queryByText(/Indexed rooms:/)).toBeNull();
    expect(featureRenders).toHaveBeenCalled();
  } finally {
    featureRenders.mockRestore();
    cleanup();
  }
});

it('bounds joined-room walks during ranking and does not publish after authority is revoked', async () => {
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
  const config = { mindroom: { computers: { trustedApiUrls: [origin] } } };
  const fixture = meaningFixture({
    authority: config,
    displayed: config,
    rooms: { count: 20, prefix: 'ranking' },
  });
  const { mx, result, sessionId } = fixture;
  const readPage = recallRepository.readRecallVectorBlock;
  const read = vi.spyOn(recallRepository, 'readRecallVectorBlock');
  try {
    await fixture.ready();
    const rooms = mx.getRooms();
    await act(async () => {
      expect((await saveInventedHistory(sessionId, rooms, 1)).every(Boolean)).toBe(true);
    });
    await waitFor(() => {
      const { history } = result.current!;
      const eligible = [...history.entries.values()].filter(history.semanticCurrent);
      expect(new Set(eligible.map(({ roomId }) => roomId)).size).toBe(rooms.length);
    });
    const getRooms = vi.spyOn(mx, 'getRooms');
    const publish = vi.fn();
    const rank = () =>
      result.current!.meaning!.rank(Float32Array.of(1, 0), new AbortController().signal, publish);
    read.mockClear();
    await rank();
    expect(read).toHaveBeenCalledTimes(rooms.length);
    expect(publish).toHaveBeenCalledOnce();
    const walks = getRooms.mock.calls.length;

    publish.mockClear();
    read.mockImplementationOnce(async (...args) => {
      const page = await readPage(...args);
      localStorage.setItem(recallSettingsKey(sessionId), '{"mode":"keywords"}');
      return page;
    });
    await rank();
    expect(publish).not.toHaveBeenCalled();
    expect(walks).toBeLessThan(10);
  } finally {
    fixture.cleanup();
    hidden.mockRestore();
    read.mockRestore();
  }
});

it.each(['connecting', 'connected while hidden'] as const)(
  'bounds joined-room walks for cached entries: %s',
  async (state) => {
    const { promise, release } = deferred();
    const trustedOnly = { mindroom: { computers: { trustedApiUrls: [origin] } } };
    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(state !== 'connecting');
    const fixture = meaningFixture({
      authority: trustedOnly,
      displayed: trustedOnly,
      startFromCache: true,
      deferStatus: promise,
      rooms: { count: 20, prefix: state === 'connecting' ? 'startup' : 'hidden' },
    });
    try {
      const { mx, result, sessionId } = fixture;
      await waitFor(() => expect(result.current?.history.coverage().warming).toBe(false));
      if (state !== 'connecting') {
        await act(async () => {
          goLive(mx);
          release();
        });
        await fixture.ready();
      }
      const rooms = mx.getRooms();
      const getRooms = vi.spyOn(mx, 'getRooms');
      const put = result.current?.meaning && vi.spyOn(result.current.meaning, 'put');
      await act(async () => {
        const saved = await saveInventedHistory(sessionId, rooms, 20);
        expect(saved.every(Boolean)).toBe(true);
      });
      await waitFor(() => expect(result.current?.history.coverage().passages).toBe(400));
      if (state === 'connecting') {
        expect(statusRequests(fixture)).toHaveLength(0);
        getRooms.mockClear();
        await act(async () => goLive(mx));
        await waitFor(() => expect(statusRequests(fixture)).toHaveLength(1));
        expect(result.current?.meaning?.status().ready).toBe(false);
      } else expect(put).toHaveBeenCalledTimes(400);
      expect(getRooms.mock.calls.length).toBeLessThan(10);
    } finally {
      fixture.cleanup();
      hidden.mockRestore();
      release();
    }
  }
);

it('shows an unavailable notice for an approved server’s first failure', async () => {
  const fixture = meaningFixture({
    notice: true,
    disabled: true,
    stored: JSON.stringify({ mode: 'meaning', approval: sampleApproval(origin) }),
  });
  await waitFor(() => expect(fixture.result.current?.meaning?.status().state).toBe('unavailable'));
  expect(unavailable()).not.toBeNull();
});

it('shows meaning coverage once automatic meaning works and unavailable only after success', async () => {
  const fixture = meaningFixture({ settings: true, notice: true, disabled: true });
  await waitFor(() => expect(fixture.result.current?.meaning?.status().state).toBe('unavailable'));
  expect(unavailable()).toBeNull();
  expect(screen.queryByText(/Meaning-search chunks/)).toBeNull();
  fixture.enable();
  fixture.setHistory(false);
  fixture.setHistory(true);
  await fixture.ready();
  expect(screen.getByText(/Meaning-search chunks/)).toBeDefined();
  fixture.disable();
  await act(async () => expect(await fixture.query('Check failed provider')).toBeUndefined());
  expect(fixture.result.current?.meaning?.status().state).toBe('unavailable');
  expect(unavailable()).not.toBeNull();
});

const fillLocalStorage = () => {
  const key = 'fixture-fill';
  const used = Object.keys(localStorage).reduce(
    (sum, item) => sum + item.length + localStorage.getItem(item)!.length,
    0
  );
  const fill = 'x'.repeat(5_000_000 - used - key.length);
  localStorage.setItem(key, fill);
  expect(() => localStorage.setItem(key, `${fill}x`)).toThrow(/quota/i);
  return () => localStorage.removeItem(key);
};

it.each([
  ['Turn off meaning search', 'keywords'],
  ['Keywords', 'keywords'],
  ['Off', 'off'],
] as const)(
  'keeps %s across reload after choosing it at the storage quota',
  async (label, mode) => {
    const fixture = meaningFixture({ notice: true, settings: true });
    await fixture.ready();
    const release = fillLocalStorage();
    try {
      fireEvent.click(screen.getByRole('button', { name: label }));
    } finally {
      release();
    }
    fixture.cleanup(false);
    const key = recallSettingsKey(fixture.sessionId);
    // A new page does not retain a purely in-memory choice.
    if (localStorage.getItem(key) === null) clearRecallSettings(fixture.sessionId);
    fixture.requests.length = 0;
    const reload = fixture.mount();
    await act(async () => undefined);
    expect(fixture.requests).toEqual([]);
    expect(localStorage.getItem(key)).toBe(JSON.stringify({ mode }));
    expect(getRecallSettings(reload.sessionId)).toEqual({ mode });
  }
);

it('keeps working Keywords when the reservation cannot be written at startup', async () => {
  const fixture = meaningFixture({
    startFromCache: true,
    notice: true,
    rooms: { count: 1, prefix: 'full' },
  });
  const { result, sessionId, mx } = fixture;
  await act(async () => {
    expect(
      (await saveInventedHistory(sessionId, mx.getRooms().slice(0, 1), 1)).every(Boolean)
    ).toBe(true);
  });
  const release = fillLocalStorage();
  try {
    await act(async () => goLive(mx));
    expect(fixture.requests).toEqual([]);
    expect(localStorage.getItem(recallSettingsKey(sessionId))).toBeNull();
    expect(result.current?.meaning).toBeUndefined();
    expect(screen.queryByRole('button', { name: 'Turn off meaning search' })).toBeNull();
    await waitFor(async () =>
      expect(
        (
          await result.current?.history.worker.send({
            action: 'search',
            query: parseRecallQuery('Invented'),
            titlesOnly: false,
          })
        )?.ranks
      ).toHaveLength(1)
    );
  } finally {
    release();
  }
});

it.each([
  ['Keywords', 'before live sync'],
  ['Off', 'before live sync'],
  ['Keywords', 'after a failed reservation'],
  ['Off', 'after a failed reservation'],
] as const)('honors a refused %s choice %s when storage frees up', async (label, phase) => {
  const fixture = meaningFixture({ startFromCache: true, settings: true, notice: true });
  const { mx, sessionId } = fixture;
  const release = fillLocalStorage();
  try {
    if (phase === 'after a failed reservation') {
      await act(async () => goLive(mx));
      expect(fixture.requests).toEqual([]);
      expect(fixture.result.current?.meaning).toBeUndefined();
      act(() => {
        vi.mocked(mx.getSyncState).mockReturnValue(SyncState.Reconnecting);
        mx.emit(ClientEvent.Sync, SyncState.Reconnecting, SyncState.Syncing);
      });
    }
    fireEvent.click(screen.getByRole('button', { name: label }));
    expect(localStorage.getItem(recallSettingsKey(sessionId))).toBeNull();
    expect(screen.getByRole('alert').textContent).toBe('History search limited on this device.');
  } finally {
    release();
  }
  try {
    await act(async () => goLive(mx));
    expect(fixture.requests).toEqual([]);
    expect(recallUnchosen(sessionId)).toBe(false);
    expect(reserveRecallOptOut(sessionId)).toBe(false);
    expect(localStorage.getItem(recallSettingsKey(sessionId))).toBeNull();
    expect(screen.getByRole('button', { name: label, pressed: true })).toBeDefined();
    expect(fixture.result.current?.history !== undefined).toBe(label === 'Keywords');
    expect(screen.queryByRole('button', { name: 'Turn off meaning search' })).toBeNull();
    expect(turnOn()).toBeNull();
  } finally {
    fixture.cleanup();
    clearRecallSettings(sessionId);
  }
});

it.each(['named', 'unnamed', 'one-tap offer'] as const)(
  'treats the placeholder as unchosen on reload with %s authority',
  async (config) => {
    const hint = config === 'one-tap offer';
    const fixture = meaningFixture({
      stored: placeholder,
      authority: hint ? 'unavailable' : config === 'named' ? siteConfig : {},
      displayed: hint ? { mindroom: { computers: { trustedApiUrls: [otherOrigin] } } } : siteConfig,
      notice: hint,
      hint,
    });
    expect(recallUnchosen(fixture.sessionId)).toBe(true);
    if (config === 'named') await fixture.ready();
    else {
      if (hint) expect(await screen.findByRole('button', { name: 'Turn on' })).toBeDefined();
      await act(async () => undefined);
      expect(fixture.result.current?.meaning).toBeUndefined();
      expect(statusRequests(fixture)).toEqual([]);
    }
    expect(localStorage.getItem(recallSettingsKey(fixture.sessionId))).toBe(placeholder);
  }
);

it('ignores a reservation in another tab but stops for that tab’s Keywords choice', async () => {
  const fixture = meaningFixture({ startFromCache: true, notice: true });
  const key = recallSettingsKey(fixture.sessionId);
  const unchosen = getRecallSettings(fixture.sessionId);
  act(() => {
    localStorage.setItem(key, placeholder);
    notifyStorage(key);
    goLive(fixture.mx);
  });
  expect(getRecallSettings(fixture.sessionId)).toBe(unchosen);
  await fixture.ready();
  const count = fixture.requests.length;
  await act(async () => {
    localStorage.setItem(key, '{"mode":"keywords"}');
    notifyStorage(key);
    expect(await fixture.query('Do not send after the choice in another tab')).toBeUndefined();
  });
  expect(fixture.requests).toHaveLength(count);
  expect(fixture.result.current?.meaning).toBeUndefined();
  expect(screen.queryByRole('button', { name: 'Turn off meaning search' })).toBeNull();
});

const refuseRecallWrite = (session: string) => {
  const original = Storage.prototype.setItem;
  return vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (
    this: Storage,
    key,
    value
  ) {
    if (key === recallSettingsKey(session))
      throw new DOMException('Storage full', 'QuotaExceededError');
    original.call(this, key, value);
  });
};

it.each(['Keywords', 'Off'] as const)(
  'stops automatic sending immediately after Settings cannot write %s',
  async (label) => {
    const fixture = meaningFixture({ settings: true, notice: true });
    await fixture.ready();
    const meaning = fixture.result.current!.meaning!;
    const count = fixture.requests.length;
    const refused = refuseRecallWrite(fixture.sessionId);
    try {
      const choose = screen.getByRole('button', { name: label });
      await act(async () => {
        choose.click();
        expect(
          await meaning.query('Keep this query local', new AbortController().signal)
        ).toBeUndefined();
      });
      expect(fixture.requests).toHaveLength(count);
      expect(screen.getByRole('alert').textContent).toBe('History search limited on this device.');
      expect(screen.getByRole('button', { name: label, pressed: true })).toBeDefined();
      expect(screen.queryByRole('button', { name: 'Turn off meaning search' })).toBeNull();
      expect(localStorage.getItem(recallSettingsKey(fixture.sessionId))).toBe(placeholder);
    } finally {
      refused.mockRestore();
      fixture.cleanup();
      clearRecallSettings(fixture.sessionId);
    }
  }
);

it.each(['at quota', 'all writes refused'] as const)(
  'revokes a changed model and keeps Dismiss with storage %s',
  async (storage) => {
    const approval = sampleApproval(origin);
    const fixture = meaningFixture({
      stored: JSON.stringify({ mode: 'meaning', approval }),
      authority: 'unavailable',
    });
    const { sessionId } = fixture;
    localStorage.setItem(recallNoticeKey(sessionId), '1');
    await fixture.ready();
    const release = storage === 'at quota' ? fillLocalStorage() : undefined;
    const refused = storage === 'all writes refused' ? refuseRecallWrite(sessionId) : undefined;
    try {
      fixture.drift();
      await act(async () => {
        expect(await fixture.query('Sent before the change is known')).toBeUndefined();
      });
      const expected = storage === 'at quota' ? '{"mode":"keywords","review":true}' : null;
      expect(localStorage.getItem(recallSettingsKey(sessionId))).toBe(expected);
      expect(recallUnchosen(sessionId)).toBe(expected === null);
      expect(localStorage.getItem(recallNoticeKey(sessionId))).toBe('1');
      expect(fixture.result.current?.meaning).toBeUndefined();
    } finally {
      refused?.mockRestore();
      release?.();
      fixture.cleanup(false);
      clearRecallSettings(sessionId);
    }
  }
);

it('stops automatic sending in this page if the palette opt-out cannot be written in place', async () => {
  const fixture = meaningFixture({ notice: true });
  const turnOff = await screen.findByRole('button', { name: 'Turn off meaning search' });
  const count = fixture.requests.length;
  const meaning = fixture.result.current!.meaning!;
  const refused = refuseRecallWrite(fixture.sessionId);
  try {
    await act(async () => {
      turnOff.click();
      expect(meaning.status().ready).toBe(false);
      expect(
        await meaning.query('Do not send after opting out', new AbortController().signal)
      ).toBeUndefined();
    });
    expect(fixture.requests).toHaveLength(count);
    expect(fixture.result.current?.meaning).toBeUndefined();
    expect(unavailable()).not.toBeNull();
    fixture.setOpen(false);
    fixture.setOpen(true);
    expect(unavailable()).not.toBeNull();
    expect(localStorage.getItem(recallSettingsKey(fixture.sessionId))).toBe(placeholder);
  } finally {
    refused.mockRestore();
    fixture.cleanup();
    clearRecallSettings(fixture.sessionId);
  }
});
