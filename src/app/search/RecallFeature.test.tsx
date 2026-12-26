// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { webcrypto } from 'node:crypto';
import { BroadcastChannel } from 'node:worker_threads';
import { ClientEvent, createClient, KnownMembership, MatrixEvent, Room } from 'matrix-js-sdk';
import { act, type PropsWithChildren } from 'react';
import { renderHook } from '@testing-library/react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi, type MockInstance } from 'vitest';
import { persistRoomChunkWithPreferLive } from '../event-store/cache/eventRepository';
import * as cacheChanges from '../event-store/cache/historyCacheChanges';
import { readCachedRedactedEventIds } from '../event-store/cache/recallRepository';
import { createSyncEngine } from '../event-store/engine/syncEngine';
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
import { RecallFeature, useRecallRuntime, type RecallRuntime } from './RecallFeature';
import { parseRecallQuery, RecallIndex } from './recallIndex';
import { setRecallSettings } from './recallSettings';
import { clearRecallSettings, recallSettingsKey } from './recallSettingsStorage';
import { createRecallWorker } from './recallWorkerClient';
import type { RecallWorkInput } from './recall.worker';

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
            <RecallFeature />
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
        await vi.waitFor(async () => expect(await hits('walrus')).toHaveLength(1));
      });
      await settle();
      expect(await hits('narwhal')).toEqual([]);
      expect(await hits('puffin')).toHaveLength(1);
      expect(entry()).toMatchObject({ text: original.content.body, revision: original.event_id });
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

const mountRecall = (off = false) => {
  const login = {
    baseUrl: 'https://matrix.example.test',
    userId: '@reader:example.test',
    deviceId: 'TEST',
    accessToken: 'fixture',
  };
  const mx = createClient({ ...login });
  const { sessionId } = putSession(login);
  if (off) setRecallSettings(sessionId, { mode: 'off' });
  const wrapper = ({ children }: PropsWithChildren) => (
    <MatrixClientProvider value={mx}>
      <RecallFeature />
      {children}
    </MatrixClientProvider>
  );
  const view = renderHook(() => useRecallRuntime(mx).runtime, { wrapper });
  return {
    mx,
    login,
    sessionId,
    result: view.result,
    cleanup: () => {
      view.unmount();
      localStorage.clear();
    },
  };
};

const notifyStorage = (key: string | null, oldValue?: string | null) => {
  window.dispatchEvent(new StorageEvent('storage', { key, oldValue, storageArea: localStorage }));
};

it.each(['removed', 'replaced device'] as const)(
  'keeps Recall running when another tab switches accounts, but stops when this login changes (%s)',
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

it.each(['same tab', 'record first', 'setting first', 'clear all'] as const)(
  'does not start Recall when logging out after choosing Off (%s)',
  (scenario) => {
    vi.mocked(createRecallWorker).mockClear();
    const { mx, sessionId, result, cleanup } = mountRecall(true);
    const assertOff = () => {
      expect(result.current).toBeUndefined();
      expect(createRecallWorker).not.toHaveBeenCalled();
    };
    const removeLogin = () => {
      localStorage.removeItem(SESSION_STORE_KEY);
      notifyStorage(SESSION_STORE_KEY);
    };
    const removeSetting = () => {
      const key = recallSettingsKey(sessionId);
      const oldValue = localStorage.getItem(key);
      localStorage.removeItem(key);
      notifyStorage(key, oldValue);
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
        act(scenario === 'record first' ? removeLogin : removeSetting);
        assertOff();
        act(scenario === 'record first' ? removeSetting : removeLogin);
      }
      assertOff();
    } finally {
      cleanup();
    }
  }
);
