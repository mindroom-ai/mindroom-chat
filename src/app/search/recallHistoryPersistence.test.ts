// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { webcrypto } from 'node:crypto';
import { BroadcastChannel } from 'node:worker_threads';
import { act, renderHook, waitFor } from '@testing-library/react';
import { createElement, useSyncExternalStore, type ReactNode } from 'react';
import { MemoryRouter } from 'react-router-dom';
import {
  ClientEvent,
  createClient,
  EventType,
  KnownMembership,
  MatrixEvent,
  Room,
  RoomEvent,
  RoomStateEvent,
  SyncState,
} from 'matrix-js-sdk';
import { FeatureSupport, Thread } from 'matrix-js-sdk/lib/models/thread';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as source from '../event-store/cache/eventRepository';
import * as dbStore from '../event-store/cache/db/cacheStoreDb';
import {
  reportCacheWriteError,
  resetCacheHealthForTesting,
} from '../event-store/cache/cacheHealth';
import * as store from '../event-store/cache/recallRepository';
import * as historyChanges from '../event-store/cache/historyCacheChanges';
import * as attachments from '../event-store/cache/attachmentRepository';
import { createSyncEngine } from '../event-store/engine/syncEngine';
import { putCachedAttachment } from '../event-store/cache/db/cacheStoreAttachments';
import { collectEventAttachments } from '../matrix/protocol/eventAttachments';
import { registerTrustClient, setKnownMindroomAgents } from '../matrix/protocol/agentTrustStore';
import { installEventContentGuard } from '../matrix/protocol/untrustedContent';
import { getSyncedEdit, keepSyncedEdits } from '../matrix/client/syncedEdits';
import { keepUnopenedThreadEditsShown } from '../matrix/client/unopenedThreadEdits';
import {
  deleteCacheStoreDb,
  getCacheStoreDbName,
  openCacheStore,
  revokeCacheStoreWrites,
} from '../event-store/cache/db/cacheStoreDb';
import { setKeywordEnabled } from '../event-store/cache/db/cacheStoreKeywords';
import { scrubAllThreadsPlaintext } from '../event-store/cache/db/cacheStoreAllThreads';
import { clearRoomCachedContent } from '../event-store/cache/db/cacheEviction';
import { saveCachedThreadSummary } from '../event-store/cache/db/cacheStoreEncryptedRooms';
import {
  clearThreadSummarySharedState,
  ensureThreadSummaryStateLoaded,
} from '../event-store/threads/threadSummaryState';
import { keepThreadTitles } from '../threads/summary/threadTitleWatch';
import { deleteRoomEventsFromCache } from '../event-store/cache/db/cacheStoreDeletes';
import {
  ATTACHMENTS_STORE,
  EMBEDDED_EVENTS_STORE,
  EMBED_OWNER_META,
  EVENTS_BY_ROOM_EVENT_INDEX,
  EVENTS_STORE,
  getCacheStoreByteBudget,
  KEYWORD_DOCS,
  KEYWORD_STATE,
  KEYWORD_STORES,
  META_STORE,
  PRE_V7_ROWS_KEY,
  buildEmbeddedEventOwnersRange,
  buildMetaKey,
  buildRoomEmbedsListedKey,
  type CachedMetaRecord,
  standaloneReplacementKey,
} from '../event-store/cache/db/cacheStoreSchema';
import { requestResult } from '../event-store/cache/db/cacheStorePages';
import {
  saveRoomEventsToCacheCommitted,
  saveThreadEventsToCacheCommitted,
} from '../event-store/cache/db/cacheStoreSaves';
import { deferred } from '../threads/open/test-utils/deferred';
import { ClientConfigProvider } from '../config/useClientConfig';
import { useCommandPaletteRecall } from '../command-palette/useCommandPaletteRecall';
import { MatrixClientProvider } from '../matrix/hooks/useMatrixClient';
import { putSession, removeSession } from '../matrix/session/sessions';
import { RecallFeature, rememberRecallProvider, useRecallRuntime } from './RecallFeature';
import * as recallRuntime from './RecallFeature';
import { clearRecallSettings, recallSettingsKey } from './recallSettingsStorage';
import { parseRecallQuery } from './recallIndex';
import type { RecallMeaning } from './recallMeaning';
import { recallKeywordConsent, setRecallSettings, type RecallApproval } from './recallSettings';
import { DISK_PAGE, startRecallHistory } from './recallHistory';
import { recallTargetKey } from '../event-store/cache/keywordEntries';
import * as projection from './recallProjection';
import * as index from './recallIndex';
import { createRecallWorkHandler } from './recall.worker';

// Use the production worker protocol, writer, matcher and IDB connection behind an inline transport.
vi.mock('./recallWorkerClient', async () => {
  const { createRecallWorkHandler } = await import('./recall.worker');
  return {
    createRecallWorker: () => {
      const handler = createRecallWorkHandler();
      let pending = Promise.resolve();
      return {
        stop: handler.close,
        send: (work: Parameters<typeof handler.run>[0]) => {
          const result = pending.then(() => handler.run(work)).catch(() => ({ unavailable: true }));
          pending = result.then(() => undefined);
          return result.then((row) => ({ ...row, id: 1 }));
        },
      };
    },
  };
});
beforeEach(() => vi.stubGlobal('crypto', webcrypto));
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const quiet = '!quiet:example.test';
const active = '!active:example.test';
const encrypted = '!locked:example.test';
const viewer = '@reader:example.test';
const writer = '@writer:example.test';
const raw = (roomId: string, id: string, body: string) => ({
  event_id: id,
  room_id: roomId,
  sender: writer,
  origin_server_ts: 2,
  type: 'm.room.message',
  content: { msgtype: 'm.text', body },
});
const replacement = (roomId: string, id: string, target: string, body: string) => ({
  ...raw(roomId, id, `* ${body}`),
  origin_server_ts: 3,
  content: {
    msgtype: 'm.text',
    body: `* ${body}`,
    'm.new_content': { msgtype: 'm.text', body },
    'm.relates_to': { rel_type: 'm.replace', event_id: target },
  },
});
const fakeClient = (
  plainRooms: readonly string[],
  withEncrypted = false,
  baseUrl = 'https://example.test'
) => {
  const mx = createClient({ baseUrl, userId: viewer, deviceId: 'TEST' });
  const rooms = [...plainRooms, ...(withEncrypted ? [encrypted] : [])].map((id) => {
    const room = new Room(id, mx, viewer);
    room.updateMyMembership(KnownMembership.Join);
    room.currentState.setStateEvents([
      new MatrixEvent({
        ...raw(id, '$created', ''),
        sender: viewer,
        state_key: '',
        type: 'm.room.create',
        content: { creator: viewer, room_version: '10' },
      }),
      ...(id === encrypted
        ? [
            new MatrixEvent({
              ...raw(id, '$encrypted', ''),
              state_key: '',
              type: 'm.room.encryption',
              content: { algorithm: 'm.megolm.v1.aes-sha2' },
            }),
          ]
        : []),
    ]);
    return room;
  });
  vi.spyOn(mx, 'getRoom').mockImplementation(
    (id) => rooms.find((room) => room.roomId === id) ?? null
  );
  vi.spyOn(mx, 'getRooms').mockReturnValue(rooms);
  vi.spyOn(mx, 'getSyncState').mockReturnValue(SyncState.Syncing);
  return { mx, rooms };
};
const bindAgent = (room: Room, agent: string) => {
  const router = '@mindroom_router:example.test';
  const state = (id: string, type: string, state_key: string, content: Record<string, unknown>) =>
    new MatrixEvent({ ...raw(room.roomId, id, ''), type, state_key, content, sender: router });
  room.currentState.setStateEvents([
    state('$power', 'm.room.power_levels', '', { users: { [viewer]: 100, [router]: 100 } }),
    state('$binding', 'io.mindroom.router', '', { user_id: router }),
    state('$roster', 'io.mindroom.accounts', router, { accounts: [agent] }),
  ]);
};
const start = (
  mx: ReturnType<typeof createClient>,
  session: string,
  changed: () => void = vi.fn()
) => startRecallHistory(mx, session, changed, vi.fn(), vi.fn());
const searchRanks = async (
  history: ReturnType<typeof start>,
  query: ReturnType<typeof parseRecallQuery>,
  titlesOnly: boolean
) => (await history.search(query, titlesOnly))?.ranks;
const settled = (history: ReturnType<typeof start>) =>
  vi.waitFor(() => expect(history.coverage()).toMatchObject({ warming: false, limited: false }), {
    timeout: 3000,
  });

const seedHistory = async (mx: ReturnType<typeof createClient>, session: string) => {
  const history = start(mx, session);
  try {
    await settled(history);
  } finally {
    history.stop();
  }
};
const keywordKeysOnDisk = (db: IDBDatabase) => {
  const txn = db.transaction([...KEYWORD_STORES]);
  return Promise.all(
    KEYWORD_STORES.map((name) => requestResult(txn.objectStore(name).getAllKeys()))
  );
};

const wrapRecall =
  (mx: ReturnType<typeof createClient>, feature = true) =>
  ({ children }: { children: ReactNode }) =>
    createElement(
      MatrixClientProvider,
      { value: mx },
      createElement(
        ClientConfigProvider,
        { value: {} },
        createElement(MemoryRouter, null, feature && createElement(RecallFeature), children)
      )
    );

const mountRecall = (mx: ReturnType<typeof createClient>) =>
  renderHook(() => useRecallRuntime(mx).runtime, {
    wrapper: wrapRecall(mx),
  });

const recallLogin = (baseUrl = 'https://example.test') =>
  putSession({
    baseUrl,
    userId: viewer,
    deviceId: 'TEST',
    accessToken: 'fixture',
  }).sessionId;

it.each(['peer', 'overlay'] as const)(
  're-ranks %s changes between ranking and palette hydration',
  async (kind) => {
    const session = `persistent-keyword-rank-revision-${kind}`;
    const {
      mx,
      rooms: [room],
    } = fakeClient([active]);
    const query = parseRecallQuery('walrus');
    const removes = raw(active, '$remove-match', 'walrus at the pier');
    const moves = raw(active, '$move-match', 'walrus at the inlet');
    const keep = recallTargetKey('message', active, '$move-match');
    const replace = (id: string, target: string, body: string) => ({
      ...raw(active, id, `* ${body}`),
      origin_server_ts: 3,
      content: {
        msgtype: 'm.text',
        body: `* ${body}`,
        'm.new_content': { msgtype: 'm.text', body },
        'm.relates_to': { rel_type: 'm.replace', event_id: target },
      },
    });
    const edits = [
      replace('$remove-edit', removes.event_id, 'otter at the pier'),
      replace('$move-edit', moves.event_id, `${'weather '.repeat(120)}walrus at the inlet`),
    ];
    await saveRoomEventsToCacheCommitted(session, active, [removes, moves]);
    if (kind === 'overlay') {
      await room!.addLiveEvents([new MatrixEvent(removes), new MatrixEvent(moves)], {
        addToState: false,
      });
    }
    const history = start(mx, session);
    let peer: ReturnType<typeof start> | undefined;
    try {
      await settled(history);
      expect(history.entries.size).toBe(0);
      const send = history.worker.send;
      let searches = 0;
      vi.spyOn(history.worker, 'send').mockImplementation(async (work) => {
        const ranked = await send(work);
        if (work.action === 'search' && ++searches === 1) {
          expect(ranked?.ranks).toHaveLength(2);
          if (kind === 'peer') {
            // A different tab can commit ahead of delivery of its change message.
            vi.spyOn(historyChanges, 'notifyHistoryCacheChange').mockImplementation(() => {});
            await saveRoomEventsToCacheCommitted(session, active, edits);
            peer = start(fakeClient([active]).mx, session);
            await settled(peer);
          } else {
            const events = edits.map((edit) => new MatrixEvent(edit));
            await room!.addLiveEvents(events, { addToState: false });
            events.forEach((event) => mx.emit(ClientEvent.Event, event));
            await vi.waitFor(() => expect(history.entries.get(keep)?.text).toContain('weather'));
          }
        }
        return ranked;
      });
      // Let the in-flight search reach hydration before publication can refresh the palette.
      vi.spyOn(recallRuntime, 'useRecallRuntime').mockReturnValue({
        runtime: { history },
        revision: 0,
      });
      const palette = renderHook(() => useCommandPaletteRecall(query, true, false), {
        wrapper: wrapRecall(mx, false),
      });
      try {
        await waitFor(() => expect(palette.result.current?.ready).toBe(true));
        expect(palette.result.current?.items).toMatchObject([
          { id: keep, snippet: expect.stringContaining('walrus'), recallRank: { start: 700 } },
        ]);
        expect(searches).toBe(2);
      } finally {
        palette.unmount();
      }
    } finally {
      peer?.stop();
      history.stop();
    }
  }
);

it.each(['first page', 'later page', 'peer'] as const)(
  'displaces an SDK original with a committed standalone edit (%s)',
  async (scenario) => {
    const session = `persistent-standalone-${scenario}`;
    const {
      mx,
      rooms: [room],
    } = fakeClient([active]);
    const original = raw(active, '$a-original', 'obsolete posting');
    const edit = replacement(active, '$z-edit', original.event_id, 'corrected posting');
    const filler =
      scenario === 'later page'
        ? Array.from({ length: 24 }, (_, i) => raw(active, `$middle-${i}`, 'filler'))
        : [];
    await saveRoomEventsToCacheCommitted(session, active, [original, ...filler, edit]);
    await room!.addLiveEvents([new MatrixEvent(original)], { addToState: false });
    const history = start(mx, session);
    let peer: ReturnType<typeof start> | undefined;
    const unblock = deferred<void>();
    try {
      if (scenario === 'peer') {
        const send = history.worker.send;
        let blocked = false;
        vi.spyOn(history.worker, 'send').mockImplementation(async (work) => {
          if (work.action === 'commit' && !blocked) {
            blocked = true;
            await unblock.promise;
          }
          return send(work);
        });
        await vi.waitFor(() => expect(blocked).toBe(true));
        peer = start(fakeClient([active]).mx, session);
        await settled(peer);
        unblock.resolve();
      }
      await settled(history);
      const key = recallTargetKey('message', active, original.event_id);
      expect(history.entries.has(key)).toBe(false);
      expect(await searchRanks(history, parseRecallQuery('obsolete'), false)).toEqual([]);
      expect(await searchRanks(history, parseRecallQuery('corrected'), false)).toMatchObject([
        { key },
      ]);
    } finally {
      unblock.resolve();
      peer?.stop();
      history.stop();
    }
  }
);

it('commits a late standalone replacement with its early dirty target', async () => {
  const session = 'persistent-dirty-standalone';
  const {
    mx,
    rooms: [room],
  } = fakeClient([active]);
  const original = raw(active, '$a-original', 'obsolete posting');
  const edit = replacement(active, '$z-edit', original.event_id, 'corrected posting');
  const foreign = {
    ...replacement(active, '$z-foreign', original.event_id, 'foreign posting'),
    sender: viewer,
    origin_server_ts: 20,
  };
  const filler = Array.from({ length: 200 }, (_, i) => ({
    ...raw(active, `$middle-${i}`, 'filler'),
    origin_server_ts: 1,
  }));
  const key = recallTargetKey('message', active, original.event_id);
  // Leave real discovery keys behind for an edit whose cached target changed and a redaction.
  const stale = {
    ...replacement(active, '$stale', original.event_id, 'wrong target'),
    origin_server_ts: 30,
  };
  const erased = {
    ...replacement(active, '$erased', original.event_id, 'erased replacement'),
    origin_server_ts: 40,
  };
  expect(await saveRoomEventsToCacheCommitted(session, active, [original, stale, erased])).toBe(
    true
  );
  expect(
    await saveRoomEventsToCacheCommitted(session, active, [
      replacement(active, stale.event_id, '$unavailable', 'wrong target'),
      { ...raw(active, '$redaction', ''), type: 'm.room.redaction', redacts: erased.event_id },
    ])
  ).toBe(true);
  const db = (await openCacheStore(session))!;
  const embedded = db.transaction(EMBEDDED_EVENTS_STORE).objectStore(EMBEDDED_EVENTS_STORE);
  const staleKeys = [stale, erased].map((row) => standaloneReplacementKey(active, row)!);
  expect(await Promise.all(staleKeys.map((key) => requestResult(embedded.getKey(key))))).toEqual(
    staleKeys
  );
  expect(await store.readCachedRedactedEventIds(session, active, [erased.event_id])).toEqual(
    new Set([erased.event_id])
  );
  const admitted = vi.fn<(keys: string[]) => void>();
  const history = startRecallHistory(
    mx,
    session,
    vi.fn(),
    vi.fn(),
    vi.fn(),
    undefined,
    undefined,
    admitted
  );
  const downloadCommitted = deferred<void>();
  const unblock = deferred<void>();
  try {
    await settled(history);
    const old = (await history.resolve([key], true)).get(key)!;
    expect(old.text).toBe('obsolete posting');
    expect(await history.evidence(old)).toBeDefined();

    const access = store.RecallKeywordHistoryAccess.prototype;
    const roomWork = access.roomWork;
    let remaining: string[] | undefined;
    vi.spyOn(access, 'roomWork').mockImplementation(async function (
      this: store.RecallKeywordHistoryAccess,
      ...args
    ) {
      await downloadCommitted.promise;
      const result = await roomWork.apply(this, args);
      const ids = result[1].map(({ id }) => id);
      if (ids.includes(edit.event_id) && !ids.includes(original.event_id)) {
        remaining = ids;
        await unblock.promise;
      }
      return result;
    });
    const replay = vi.spyOn(access, 'sourcePage');
    const send = vi.spyOn(history.worker, 'send');
    const commitSizes = () =>
      send.mock.calls.flatMap(([work]) => (work.action === 'commit' ? [work.dirty.length] : []));
    const saved = source.persistRoomEventCacheSnapshot({
      sessionId: session,
      room: room!,
      events: [edit, foreign].map((row) => new MatrixEvent(row)),
      save: saveRoomEventsToCacheCommitted,
    });
    expect(saved.rawEvents).toContainEqual(edit);
    expect(saved.rawEvents.map(({ event_id }) => event_id)).not.toContain(original.event_id);
    expect(await saved.write).toBe(true);
    // Accumulate a real download page alongside the standalone edit journal.
    const download = await source.persistRoomChunkWithPreferLive({
      mx,
      sessionId: session,
      room: room!,
      chunk: filler,
      offlineProgressPatch: (_, savedEvents) => ({ exhausted: true, savedEvents }),
    });
    expect(download?.pageEvents).toHaveLength(200);
    downloadCommitted.resolve();
    await vi.waitFor(() => expect(remaining ?? []).toContain(edit.event_id));
    expect(commitSizes()).toEqual([200]);
    expect(remaining).toHaveLength(3);

    expect(await searchRanks(history, parseRecallQuery('obsolete'), false)).toEqual([]);
    expect(history.semanticCurrent(old)).toBe(false);
    expect(await history.evidence(old)).toBeUndefined();
    expect(await searchRanks(history, parseRecallQuery('corrected'), false)).toMatchObject([
      { key },
    ]);
    expect(await searchRanks(history, parseRecallQuery('foreign'), false)).toEqual([]);
    const candidates = await history.semanticCandidates();
    const revised = candidates.entries.find((entry) => entry.key === key)!;
    expect(revised).toMatchObject({
      text: 'corrected posting',
      sourceIds: [original.event_id, edit.event_id],
    });
    expect(await history.evidence(revised)).toBeDefined();
    expect(admitted.mock.calls.flatMap(([keys]) => keys)).toContain(key);

    unblock.resolve();
    const disk = (await store.openRecallKeywordHistory(session))!;
    await vi.waitFor(async () => {
      const [state, dirty] = await roomWork.call(disk, active, DISK_PAGE);
      expect(state?.cursor).toBeNull();
      expect(dirty).toEqual([]);
    });
    expect(commitSizes()).toEqual([200, 3]);
    expect(replay).not.toHaveBeenCalled();
    expect(history.entries.size).toBe(0);
    expect(await searchRanks(history, parseRecallQuery('obsolete'), false)).toEqual([]);
    expect(await searchRanks(history, parseRecallQuery('corrected'), false)).toMatchObject([
      { key },
    ]);
  } finally {
    downloadCommitted.resolve();
    unblock.resolve();
    history.stop();
  }
});

it.each([true, false])(
  'keeps the displayed disk winner through both reads interrupted by one unrelated redaction only with admission (%s)',
  async (admitted) => {
    const session = `persistent-palette-survivor-${admitted}`;
    const {
      mx,
      rooms: [room],
    } = fakeClient([active]);
    const kept = raw(active, '$kept', 'A spark behind some blue glass.');
    const under = raw(active, '$under', 'A spark in the blue display.');
    const redaction = {
      ...raw(active, '$redaction', ''),
      type: 'm.room.redaction',
      redacts: under.event_id,
    };
    const key = recallTargetKey('message', active, kept.event_id);
    const underKey = recallTargetKey('message', active, under.event_id);
    const query = parseRecallQuery('blue spark');
    await saveRoomEventsToCacheCommitted(session, active, [kept, under]);
    const callbacks = new Set<() => void>();
    const subscribe = (callback: () => void) => {
      callbacks.add(callback);
      return () => {
        callbacks.delete(callback);
      };
    };
    let revision = 0;
    const history = start(mx, session, () => {
      revision++;
      callbacks.forEach((cb) => cb());
    });
    const getSnapshot = () => revision;
    vi.spyOn(recallRuntime, 'useRecallRuntime').mockImplementation(function useTestRecallRuntime() {
      return { runtime: { history }, revision: useSyncExternalStore(subscribe, getSnapshot) };
    });
    await settled(history);
    const idle: IdleRequestCallback[] = [];
    const runIdle = () => {
      const next = idle.shift();
      if (!next) throw new Error('No idle work');
      next({ didTimeout: true, timeRemaining: () => 0 });
    };
    vi.stubGlobal('requestIdleCallback', (callback: IdleRequestCallback) => idle.push(callback));
    const held = (await history.resolve([key], true)).get(key)!;
    expect(history.entries.has(key)).toBe(false);
    const palette = renderHook(() => useCommandPaletteRecall(query, true, false), {
      wrapper: wrapRecall(mx, false),
    });
    const ids = () => palette.result.current?.items.map(({ id }) => id);
    const reads = [deferred<void>(), deferred<void>()];
    const releaseDisk = deferred<void>();
    const releasePublication = deferred<void>();
    try {
      await waitFor(() => expect(ids()).toEqual(expect.arrayContaining([underKey, key])));
      const resolve = history.resolve;
      const afterRedaction = deferred<void>();
      const redactedRead = vi.spyOn(history, 'resolve').mockImplementation(async (...args) => {
        const rows = await resolve(...args);
        if (args[0].length === 1 && args[0][0] === key && rows.has(key)) afterRedaction.resolve();
        return rows;
      });
      await act(async () => {
        const event = new MatrixEvent(redaction);
        await room!.addLiveEvents([event], { addToState: false });
        mx.emit(ClientEvent.Event, event);
        expect(await saveRoomEventsToCacheCommitted(session, active, [redaction])).toBe(true);
      });
      // The removed row disappears at render time, before the redaction refresh has settled.
      await act(async () => {
        await afterRedaction.promise;
      });
      redactedRead.mockRestore();
      await waitFor(() => expect(ids()).toEqual([key]));
      expect(idle).toHaveLength(1);
      const access = store.RecallKeywordHistoryAccess.prototype;
      const hydrate = access.hydrateWinners;
      const readKeys: string[][] = [];
      vi.spyOn(access, 'hydrateWinners').mockImplementation(async function (
        this: store.RecallKeywordHistoryAccess,
        ...args
      ) {
        const rows = await hydrate.apply(this, args);
        if (args[3]) {
          const gate = reads[readKeys.length];
          readKeys.push([...rows.keys()]);
          if (gate) await gate.promise;
        }
        return rows;
      });
      const reconcile = access.reconcileSources;
      let advanced = false;
      let committed = false;
      let postCommit = false;
      let diskArmed = false;
      const send = history.worker.send;
      vi.spyOn(history.worker, 'send').mockImplementation(async (work) => {
        const result = await send(work);
        if (work.action === 'commit' && result?.state) committed = true;
        return result;
      });
      vi.spyOn(access, 'reconcileSources').mockImplementation(async function (
        this: store.RecallKeywordHistoryAccess,
        ...args
      ) {
        const rows = await reconcile.apply(this, args);
        if (committed) {
          postCommit = true;
          await releasePublication.promise;
        } else if (diskArmed) {
          advanced = true;
          await releaseDisk.promise;
        }
        return rows;
      });
      await act(async () => {
        runIdle();
        await vi.waitFor(() => expect(idle).toHaveLength(1));
      });
      await waitFor(() => expect(readKeys).toEqual([[key]]));
      expect(idle).toHaveLength(1);
      diskArmed = true;
      const before = revision;
      act(runIdle);
      await waitFor(() => expect(advanced).toBe(true));
      await act(async () => {
        reads[0]!.resolve();
      });
      await waitFor(() => expect(readKeys).toEqual([[key], [key]]));
      await act(async () => {
        releaseDisk.resolve();
      });
      await waitFor(() => expect(postCommit).toBe(true));
      expect(revision).toBe(before);
      const check = admitted
        ? undefined
        : vi.spyOn(store, 'readRecallAccountAdmission').mockRejectedValue(new Error('Read failed'));
      await act(async () => {
        reads[1]!.resolve();
      });
      if (check) {
        expect(check).toHaveBeenCalledTimes(1);
        check.mockRestore();
      }
      expect(history.current(held)).toBe(true);
      expect(await searchRanks(history, query, false)).toMatchObject([{ key }]);
      expect(ids()).toEqual(admitted ? [key] : []);
    } finally {
      reads.forEach((read) => read.resolve());
      releaseDisk.resolve();
      releasePublication.resolve();
      palette.unmount();
      history.stop();
    }
  }
);

it('does not give evicted pressure winners or their context disk authority', async () => {
  const session = 'persistent-pressure-hydration-eviction';
  const {
    mx,
    rooms: [, other],
  } = fakeClient([active, quiet]);
  const root = raw(active, '$root', 'root context');
  const reply = raw(active, '$reply', 'reply evidence');
  const rootKey = recallTargetKey('message', active, root.event_id);
  const replyKey = recallTargetKey('message', active, reply.event_id);
  const query = parseRecallQuery('evidence');
  expect(
    await saveRoomEventsToCacheCommitted(session, active, [
      root,
      {
        ...reply,
        content: {
          ...reply.content,
          'm.relates_to': { rel_type: 'm.thread', event_id: root.event_id },
        },
      },
    ])
  ).toBe(true);
  vi.spyOn(dbStore, 'readSessionTotalCachedBytes').mockResolvedValue(
    Math.floor(getCacheStoreByteBudget() * 0.95)
  );
  const history = start(mx, session);
  const releaseAdmission = deferred<void>();
  try {
    await vi.waitFor(() =>
      expect(history.coverage()).toMatchObject({ warming: false, limited: true })
    );
    expect(await searchRanks(history, query, false)).toMatchObject([{ key: replyKey }]);
    const held = await history.resolve([replyKey], true);
    expect(held.size).toBe(2);
    for (const key of [replyKey, rootKey]) {
      expect(held.get(key)).toBe(history.entries.get(key));
      expect(history.current(held.get(key)!)).toBe(true);
    }
    const admission = store.readRecallAccountAdmission;
    const read = deferred<void>();
    vi.spyOn(store, 'readRecallAccountAdmission').mockImplementationOnce(async (id) => {
      const result = await admission(id);
      read.resolve();
      await releaseAdmission.promise;
      return result;
    });
    const resolving = history.resolve([replyKey], true);
    await read.promise;

    // Work in the other room can evict these RAM rows without advancing their room's epoch.
    const update = index.RecallIndex.prototype.update;
    vi.spyOn(index.RecallIndex.prototype, 'update').mockImplementation(function (
      this: index.RecallIndex,
      puts,
      budget
    ) {
      return update.call(this, puts, puts.length ? 1 : budget);
    });
    const event = new MatrixEvent(raw(quiet, '$eviction', 'unrelated live message'));
    await other!.addLiveEvents([event], { addToState: false });
    mx.emit(ClientEvent.Event, event);
    await vi.waitFor(() => {
      expect(history.entries.has(replyKey)).toBe(false);
      expect(history.entries.has(rootKey)).toBe(false);
    });
    const db = (await openCacheStore(session))!;
    expect(
      await requestResult(db.transaction(KEYWORD_DOCS).objectStore(KEYWORD_DOCS).count())
    ).toBe(0);
    releaseAdmission.resolve();
    expect((await resolving).size).toBe(0);
    expect([...held.values()].some(history.current)).toBe(false);
    expect(await searchRanks(history, query, false)).toEqual([]);
  } finally {
    releaseAdmission.resolve();
    history.stop();
  }
});

it.each([true, false])(
  'keeps held RAM authority after promotion only with identical disk evidence (%s)',
  async (identical) => {
    const session = `persistent-held-ram-handoff-${identical}`;
    const { mx } = fakeClient([active]);
    const kept = raw(active, '$kept', 'A spark behind some blue glass.');
    const under = raw(active, '$under', 'A spark in the blue display.');
    const keptKey = recallTargetKey('message', active, kept.event_id);
    const query = parseRecallQuery('blue spark');
    await saveRoomEventsToCacheCommitted(session, active, [kept, under]);
    const used = vi
      .spyOn(dbStore, 'readSessionTotalCachedBytes')
      .mockResolvedValue(Math.floor(getCacheStoreByteBudget() * 0.95));
    const history = start(mx, session);
    try {
      await vi.waitFor(() =>
        expect(history.coverage()).toMatchObject({ warming: false, limited: true })
      );
      expect(await searchRanks(history, query, false)).toHaveLength(2);
      const held = (await history.resolve([keptKey], true)).get(keptKey)!;
      expect(held).toBe(history.entries.get(keptKey));
      expect(history.current(held)).toBe(true);
      const access = store.RecallKeywordHistoryAccess.prototype;
      const ramReads = vi.spyOn(access, 'hydrateWinners');
      expect(await history.verify([held])).toEqual(new Set([held]));
      expect(ramReads).not.toHaveBeenCalled();
      ramReads.mockRestore();
      const hydrate = access.hydrateWinners;
      const proof = identical
        ? undefined
        : vi.spyOn(access, 'hydrateWinners').mockImplementation(async function (
            this: store.RecallKeywordHistoryAccess,
            ...args
          ) {
            const rows = await hydrate.apply(this, args);
            const row = rows.get(keptKey);
            if (row) rows.set(keptKey, { ...row, evidenceStamp: 'different evidence' });
            return rows;
          });
      const now = Date.now();
      vi.spyOn(Date, 'now').mockReturnValue(now + 6000);
      used.mockResolvedValue(0);
      const redaction = {
        ...raw(active, '$redaction', ''),
        type: 'm.room.redaction',
        redacts: under.event_id,
      };
      mx.emit(ClientEvent.Event, new MatrixEvent(redaction));
      expect(await saveRoomEventsToCacheCommitted(session, active, [redaction])).toBe(true);
      await settled(history);
      proof?.mockRestore();
      expect(history.entries.has(keptKey)).toBe(false);
      const durable = (await history.resolve([keptKey], true)).get(keptKey)!;
      expect(durable).toEqual(held);
      expect(history.current(durable)).toBe(true);
      expect(await searchRanks(history, query, false)).toMatchObject([{ key: keptKey }]);
      expect(history.current(held)).toBe(identical);
      expect((await history.verify([held])).has(held)).toBe(identical);
      await deleteRoomEventsFromCache(session, active, [kept.event_id]);
      expect(history.current(held)).toBe(false);
      expect((await history.verify([held])).size).toBe(0);
    } finally {
      history.stop();
    }
  }
);

it('keeps held palette winners in order across unrelated room work, but not across revision or erasure', async () => {
  const session = 'persistent-held-palette';
  const {
    mx,
    rooms: [room],
  } = fakeClient([active]);
  const edited = raw(active, '$edited', 'walrus walrus');
  const erased = raw(active, '$erased', 'walrus');
  const keeper = raw(active, '$keep', 'walrus on a rock');
  const peerEdited = raw(active, '$peer-edited', 'walrus on a beach');
  await saveRoomEventsToCacheCommitted(session, active, [edited, erased, keeper, peerEdited]);
  const history = start(mx, session);
  let revision = 0;
  vi.spyOn(recallRuntime, 'useRecallRuntime').mockImplementation(() => ({
    runtime: { history },
    revision,
  }));
  const query = parseRecallQuery('walrus');
  const pause = deferred<undefined>();
  await settled(history);
  const palette = renderHook(() => useCommandPaletteRecall(query, true, false), {
    wrapper: wrapRecall(mx, false),
  });
  const ids = () => palette.result.current?.items.map(({ id }) => id);
  const redraw = () => {
    revision++;
    palette.rerender();
  };
  try {
    await waitFor(() => expect(ids()).toHaveLength(4));
    const held = ids()!;
    // Prevent a fresh search from replacing the rows the palette already displayed.
    vi.spyOn(history, 'search').mockReturnValue(pause.promise);
    const unrelated = raw(active, '$local', 'unrelated SDK message');
    await room!.addLiveEvents([new MatrixEvent(unrelated)], { addToState: false });
    mx.emit(ClientEvent.Event, room!.findEventById(unrelated.event_id)!);
    redraw();
    expect(ids()).toEqual(held);
    await saveRoomEventsToCacheCommitted(session, active, [raw(active, '$peer', 'unrelated save')]);
    redraw();
    expect(ids()).toEqual(held);

    const edit = new MatrixEvent(replacement(active, '$edit', edited.event_id, 'otter'));
    await room!.addLiveEvents([edit], { addToState: false });
    mx.emit(ClientEvent.Event, edit);
    redraw();
    const afterEdit = held.filter(
      (key) => key !== recallTargetKey('message', active, edited.event_id)
    );
    expect(ids()).toEqual(afterEdit);
    await deleteRoomEventsFromCache(session, active, [erased.event_id]);
    redraw();
    const survivors = afterEdit.filter(
      (key) => key !== recallTargetKey('message', active, erased.event_id)
    );
    expect(ids()).toEqual(survivors);

    // Simulate a sleeping tab missing the cache notification, then adopting peer work on focus.
    const notice = vi
      .spyOn(historyChanges, 'notifyHistoryCacheChange')
      .mockImplementation(() => {});
    try {
      await saveRoomEventsToCacheCommitted(session, active, [
        replacement(active, '$peer-edit', peerEdited.event_id, 'otter on a beach'),
      ]);
      await seedHistory(fakeClient([active]).mx, session);
    } finally {
      notice.mockRestore();
    }
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
    document.dispatchEvent(new Event('visibilitychange'));
    await waitFor(() => {
      redraw();
      expect(ids()).toEqual([recallTargetKey('message', active, keeper.event_id)]);
    });
  } finally {
    pause.resolve(undefined);
    palette.unmount();
    history.stop();
  }
});

it.each(['keywords', 'meaning'] as const)(
  'rechecks held palette authority after missed peer redaction (%s)',
  async (mode) => {
    const session = `persistent-palette-missed-redaction-${mode}`;
    const { mx } = fakeClient([quiet, active]);
    const root = raw(quiet, '$root', 'archive thread opening');
    const title = 'Old heading';
    const thread = { 'm.relates_to': { rel_type: 'm.thread', event_id: root.event_id } };
    const notice = {
      ...raw(quiet, '$title', title),
      content: {
        msgtype: 'm.notice',
        body: title,
        'io.mindroom.thread_summary': { version: 1, summary: title },
        ...thread,
      },
    };
    const reply = raw(quiet, '$keep', 'walrus at the pier');
    const victim = raw(quiet, '$victim', 'walrus under the pier');
    const fresh = raw(active, '$fresh', 'walrus above the pier');
    const key = (row: typeof root) => recallTargetKey('message', row.room_id, row.event_id);
    const kept = key(reply);
    const erased = key(victim);
    const newKey = key(fresh);
    await saveRoomEventsToCacheCommitted(session, quiet, [
      root,
      notice,
      { ...reply, content: { ...reply.content, ...thread } },
      victim,
    ]);
    const history = start(mx, session);
    let revision = 0;
    const meaning: RecallMeaning | undefined =
      mode === 'meaning'
        ? {
            requestConnection: vi.fn(),
            ready: vi.fn(),
            failure: vi.fn(),
            put: vi.fn(),
            promote: vi.fn(),
            remove: vi.fn(),
            historyChanged: vi.fn(),
            stop: vi.fn(),
            status: () => ({ state: undefined, ready: true, count: 2, cacheLimited: false }),
            query: async () => Float32Array.of(1),
            rank: async (_query, _signal, publish) => {
              // Model a new ranking below whose cutoff the surviving reply now falls.
              const keys = revision ? [newKey, erased] : [kept, erased];
              const entries = await history.resolve(keys, true);
              await publish(
                keys.filter((key) => entries.has(key)).map((key) => ({ key, start: 0 })),
                entries
              );
            },
          }
        : undefined;
    vi.spyOn(recallRuntime, 'useRecallRuntime').mockImplementation(() => ({
      runtime: { history, meaning },
      revision,
    }));
    await settled(history);
    const query = parseRecallQuery(meaning ? 'sea mammal' : 'walrus');
    const palette = renderHook(() => useCommandPaletteRecall(query, true, false), {
      wrapper: wrapRecall(mx, false),
    });
    const items = () => palette.result.current?.items ?? [];
    const label = () => items().find(({ id }) => id === kept);
    const redact = (id: string) => ({
      ...raw(quiet, `$redact-${id}`, ''),
      type: 'm.room.redaction',
      redacts: id,
    });
    const peer = async (ids: string[]) => {
      const missed = vi
        .spyOn(historyChanges, 'notifyHistoryCacheChange')
        .mockImplementation(() => {});
      try {
        await saveRoomEventsToCacheCommitted(session, quiet, ids.map(redact));
        await seedHistory(fakeClient([quiet]).mx, session);
      } finally {
        missed.mockRestore();
      }
    };
    try {
      await waitFor(() =>
        expect(
          items()
            .map(({ id }) => id)
            .sort()
        ).toEqual([kept, erased].sort())
      );
      expect(label()).toMatchObject({ threadName: title });
      expect(history.entries.size).toBe(0);
      const disk = (await store.openRecallKeywordHistory(session))!;
      const [before] = await disk.roomWork(quiet, 1);
      await peer([victim.event_id, notice.event_id]);
      expect((await disk.roomWork(quiet, 1))[0]).toMatchObject({ epoch: before?.epoch });
      await saveRoomEventsToCacheCommitted(session, active, [fresh]);
      await vi.waitFor(async () => {
        const ranks = await searchRanks(history, parseRecallQuery('walrus'), false);
        expect(ranks?.map(({ key }) => key).sort()).toEqual([kept, newKey].sort());
      });
      revision++;
      palette.rerender();
      await waitFor(() => {
        expect(
          items()
            .map(({ id }) => id)
            .sort()
        ).toEqual([kept, newKey].sort());
        expect(label()).toMatchObject({ threadName: root.content.body });
      });
      await peer([root.event_id]);
      revision++;
      palette.rerender();
      await waitFor(() => expect(label()).toMatchObject({ threadName: '' }));
    } finally {
      palette.unmount();
      history.stop();
    }
  }
);

it('updates both held rankings on repeated rejected activations in the same query', async () => {
  vi.stubGlobal('matchMedia', () => ({ matches: false }));
  const base = 'https://repeat-held.example.test';
  const session = recallLogin(base);
  const { mx } = fakeClient([quiet], false, base);
  const first = raw(quiet, '$first', 'walrus by the first boat');
  const second = raw(quiet, '$second', 'walrus by the second boat');
  const survivor = raw(quiet, '$keeper', 'walrus on the pier');
  const key = (row: typeof first) => recallTargetKey('message', quiet, row.event_id);
  const endpoint = 'https://embedding.example.test/v1/embeddings';
  const approval: RecallApproval = {
    kind: 'custom',
    destination: endpoint,
    dimensions: 2,
    signature: 'repeat-held-fixture',
    model: 'fixture',
    provider: 'fixture',
    tags: [],
    settings: { endpoint, model: 'fixture', queryPrefix: '', documentPrefix: '' },
  };
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
  setRecallSettings(session, { mode: 'meaning', approval });
  rememberRecallProvider(mx, approval, {
    ...approval,
    maxBatch: 16,
    embed: async (_purpose, texts) => texts.map(() => Float32Array.of(1, 0)),
  });
  await saveRoomEventsToCacheCommitted(session, quiet, [first, second, survivor]);
  const mounted = mountRecall(mx);
  const { history, meaning } = mounted.result.current!;
  const query = parseRecallQuery('walrus');
  const palette = renderHook(
    () => ({
      recall: useCommandPaletteRecall(query, true, false),
      revision: useRecallRuntime(mx).revision,
    }),
    { wrapper: wrapRecall(mx, false) }
  );
  const items = (row: typeof first) =>
    palette.result.current.recall?.items.filter(({ id }) => id === key(row));
  const modes = (row: typeof first) => items(row)?.map(({ related }) => related);
  const searchReply = deferred<Awaited<ReturnType<typeof history.search>>>();
  const meaningReply = deferred<void>();
  try {
    await act(async () => {
      await settled(history);
      hidden.mockReturnValue(false);
      document.dispatchEvent(new Event('visibilitychange'));
      await vi.waitFor(() => expect(meaning?.status().count).toBe(3), { timeout: 4000 });
    });
    await waitFor(() => {
      [first, second, survivor].forEach((row) => expect(modes(row)).toEqual([false, true]));
    });
    const disk = (await store.openRecallKeywordHistory(
      session,
      () => true,
      () => recallKeywordConsent(session)
    ))!;
    const [before] = await disk.roomWork(quiet, 1);
    expect(before).toMatchObject({ cursor: null, count: 3 });
    expect(history.entries.size).toBe(0);
    const epoch = before!.epoch;
    const redact = async (row: typeof first) => {
      const missed = vi
        .spyOn(historyChanges, 'notifyHistoryCacheChange')
        .mockImplementation(() => {});
      try {
        expect(
          await saveRoomEventsToCacheCommitted(session, quiet, [
            {
              ...raw(quiet, `$erase-${row.event_id}`, ''),
              type: 'm.room.redaction',
              redacts: row.event_id,
            },
          ])
        ).toBe(true);
        await seedHistory(fakeClient([quiet], false, base).mx, session);
        const [after] = await disk.roomWork(quiet, 1);
        expect(after?.epoch).toBe(epoch);
        const rows = await disk.hydrateWinners(
          new Map([[quiet, epoch]]),
          [key(row)],
          () => undefined,
          false
        );
        expect(rows.has(key(row))).toBe(false);
        expect(missed).toHaveBeenCalled();
      } finally {
        missed.mockRestore();
      }
    };
    // Keep production revision publication while preventing follow-up ranks from hiding a row first.
    hidden.mockReturnValue(true);
    const refresh = vi.spyOn(history, 'search').mockReturnValue(searchReply.promise);
    vi.spyOn(meaning!, 'rank').mockReturnValue(meaningReply.promise);
    const hydrate = vi.spyOn(store.RecallKeywordHistoryAccess.prototype, 'hydrateWinners');
    const reads = () => hydrate.mock.calls.map(([, keys]) => keys);
    const reject = async (row: typeof first) => {
      await redact(row);
      expect(modes(row)).toEqual([false, true]);
      const open = items(row)![0]!.openRecall!;
      const revision = palette.result.current.revision;
      hydrate.mockClear();
      await act(async () => expect(await open()).toBe(false));
      expect(reads()).toEqual([[key(row)]]);
      expect(palette.result.current.recall?.note).toBe('recall.messageUnavailable');
      expect(items(row)).toEqual([]);
      expect(palette.result.current.revision).toBe(revision + 1);
    };
    await reject(first);
    expect(modes(second)).toEqual([false, true]);
    await reject(second);
    expect(modes(survivor)).toEqual([false, true]);
    expect(refresh).toHaveBeenCalledTimes(2);
    hydrate.mockClear();
    await act(async () => expect(await items(survivor)![0]!.openRecall!()).toBe(true));
    expect(reads()).toEqual([[key(survivor)]]);
  } finally {
    palette.unmount();
    mounted.unmount();
    searchReply.resolve(undefined);
    meaningReply.resolve();
    removeSession(session);
  }
});

it('reconciles only durable revisions captured before the checked key was read', async () => {
  const session = 'persistent-held-verification-snapshot';
  const original = raw(quiet, '$root', 'first public revision');
  const key = recallTargetKey('message', quiet, original.event_id);
  const second = replacement(quiet, '$edit-2', original.event_id, 'second public revision');
  const third = {
    ...replacement(quiet, '$edit-3', original.event_id, 'third public revision'),
    origin_server_ts: 4,
  };
  await saveRoomEventsToCacheCommitted(session, quiet, [original]);
  const history = start(fakeClient([quiet]).mx, session);
  const ready = deferred<void>();
  const release = deferred<void>();
  const missed = vi.spyOn(historyChanges, 'notifyHistoryCacheChange').mockImplementation(() => {});
  const resolve = async () => (await history.resolve([key], true)).get(key)!;
  const edit = async (next: typeof second) => {
    expect(await saveRoomEventsToCacheCommitted(session, quiet, [next])).toBe(true);
    await seedHistory(fakeClient([quiet]).mx, session);
    const entry = await resolve();
    expect(entry.text).toBe(next.content['m.new_content'].body);
    return entry;
  };
  try {
    await settled(history);
    const older = await resolve();
    const matching = await edit(second);
    expect(history.current(older)).toBe(true);
    const access = store.RecallKeywordHistoryAccess.prototype;
    const hydrate = access.hydrateWinners;
    const read = vi.spyOn(access, 'hydrateWinners').mockImplementationOnce(async function (
      this: store.RecallKeywordHistoryAccess,
      ...args
    ) {
      const rows = await hydrate.apply(this, args);
      ready.resolve();
      await release.promise;
      return rows;
    });
    const checking = history.verify([older]);
    await ready.promise;
    expect(read.mock.calls.map(([, keys]) => keys)).toEqual([[key]]);
    const later = await edit(third);
    release.resolve();
    expect(await checking).toEqual(new Set());
    expect([older, matching, later].map(history.current)).toEqual([false, true, true]);

    expect(
      await saveRoomEventsToCacheCommitted(session, quiet, [
        {
          ...raw(quiet, '$redaction', ''),
          type: 'm.room.redaction',
          redacts: original.event_id,
        },
      ])
    ).toBe(true);
    await seedHistory(fakeClient([quiet]).mx, session);
    expect(await history.verify([matching])).toEqual(new Set());
    expect([matching, later].map(history.current)).toEqual([false, false]);
  } finally {
    release.resolve();
    missed.mockRestore();
    history.stop();
  }
});

it('keeps encrypted RAM search through peer plaintext scrubs but invalidates stale plaintext authority and revocation', async () => {
  const session = 'persistent-peer-scrub';
  vi.stubGlobal('BroadcastChannel', BroadcastChannel);
  const peer = new BroadcastChannel(historyChanges.HISTORY_CACHE_CHANNEL);
  const {
    mx,
    rooms: [, room],
  } = fakeClient([quiet], true);
  const row = raw(encrypted, '$unlocked', 'private ram phrase');
  const unlocked = new MatrixEvent({
    ...row,
    type: 'm.room.encrypted',
    content: { ciphertext: 'fixture' },
  });
  vi.spyOn(unlocked, 'getType').mockReturnValue(row.type);
  vi.spyOn(unlocked, 'getOriginalContent').mockReturnValue(row.content);
  vi.spyOn(unlocked, 'getContent').mockReturnValue(row.content);
  vi.spyOn(unlocked, 'getClearContent').mockReturnValue(row.content);
  await room!.addLiveEvents([unlocked], { addToState: false });
  const plain = raw(quiet, '$plain', 'public disk phrase');
  await saveRoomEventsToCacheCommitted(session, quiet, [plain]);
  const history = start(mx, session);
  const observed = vi.fn();
  const unsubscribe = store.subscribeHistoryCacheChanges(session, observed);
  try {
    await settled(history);
    const privateKey = recallTargetKey('message', encrypted, row.event_id);
    const plainKey = recallTargetKey('message', quiet, plain.event_id);
    const held = history.entries.get(privateKey)!;
    const stale = (await history.resolve([plainKey])).get(plainKey)!;
    expect(history.current(held)).toBe(true);
    expect(history.current(stale)).toBe(true);
    vi.spyOn(historyChanges, 'notifyHistoryCacheChange').mockImplementation((sessionId, change) => {
      peer.postMessage({ sessionId, ...change });
    });
    await scrubAllThreadsPlaintext(session, quiet);
    await vi.waitFor(() => expect(observed).toHaveBeenCalledTimes(1));
    expect(history.current(stale)).toBe(false);
    const db = (await openCacheStore(session))!;
    expect(
      await requestResult(db.transaction(KEYWORD_DOCS).objectStore(KEYWORD_DOCS).count())
    ).toBe(0);
    await scrubAllThreadsPlaintext(session, encrypted);
    await scrubAllThreadsPlaintext(session, encrypted);
    await vi.waitFor(() => expect(observed).toHaveBeenCalledTimes(3));
    expect(history.current(held)).toBe(true);
    expect(await searchRanks(history, parseRecallQuery('public'), false)).toEqual([]);
    expect(history.semanticRooms()).toEqual([]);
    expect(await searchRanks(history, parseRecallQuery('private'), false)).toMatchObject([
      { key: privateKey },
    ]);
    await store.discardRecallRoom(session, encrypted);
    await vi.waitFor(() => expect(observed).toHaveBeenCalledTimes(4));
    expect(history.current(held)).toBe(false);
  } finally {
    unsubscribe();
    history.stop();
    peer.close();
  }
});

it.each([
  'before mount',
  'after mount',
  'keyword search',
  'keyword hydrate',
  'held open',
  'hot Meaning',
] as const)(
  'keeps a missed peer encryption scrub out of Meaning and Keywords (%s)',
  async (timing) => {
    vi.stubGlobal('matchMedia', () => ({ matches: false }));
    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
    const hot = timing === 'hot Meaning';
    const keywords =
      timing === 'keyword search' || timing === 'keyword hydrate' || timing === 'held open';
    const baseUrl = `https://scrub-${timing.replace(' ', '-').toLowerCase()}.example.test`;
    const session = recallLogin(baseUrl);
    const {
      mx,
      rooms: [stale],
    } = fakeClient([quiet, active], true, baseUrl);
    const owner = fakeClient([quiet], false, baseUrl);
    const engine = createSyncEngine({ mx: owner.mx });
    const staleRow = raw(quiet, '$stale', 'scrubtest stale plaintext');
    const publicRow = raw(active, '$public', 'scrubtest eligible plaintext');
    const privateRow = raw(encrypted, '$private', 'scrubtest encrypted in RAM');
    const live = new MatrixEvent({
      ...privateRow,
      type: 'm.room.encrypted',
      content: { ciphertext: 'fixture' },
    });
    vi.spyOn(live, 'getType').mockReturnValue(privateRow.type);
    vi.spyOn(live, 'getOriginalContent').mockReturnValue(privateRow.content);
    vi.spyOn(live, 'getContent').mockReturnValue(privateRow.content);
    vi.spyOn(live, 'getClearContent').mockReturnValue(privateRow.content);
    const key = (row: typeof staleRow) => recallTargetKey('message', row.room_id, row.event_id);
    const endpoint = 'https://embedding.example.test/v1/embeddings';
    const approval: RecallApproval = {
      kind: 'custom',
      destination: endpoint,
      dimensions: 2,
      signature: 'fixture',
      model: 'fixture',
      provider: 'fixture',
      tags: [],
      settings: { endpoint, model: 'fixture', queryPrefix: '', documentPrefix: '' },
    };
    const embed = vi.fn((_purpose, texts: string[]) =>
      Promise.resolve(texts.map(() => Float32Array.of(1, 0)))
    );
    const missed = vi
      .spyOn(historyChanges, 'notifyHistoryCacheChange')
      .mockImplementation(() => {});
    const scrub = async () => {
      const room = owner.rooms[0]!;
      const state = new MatrixEvent({
        ...raw(quiet, '$enable-encryption', ''),
        state_key: '',
        type: 'm.room.encryption',
        content: { algorithm: 'm.megolm.v1.aes-sha2' },
      });
      room.currentState.setStateEvents([state]);
      owner.mx.emit(RoomStateEvent.Events, state, room.currentState, null);
      await vi.waitFor(() =>
        expect(missed).toHaveBeenCalledWith(session, {
          roomId: quiet,
          ids: null,
          plaintextScrub: true,
        })
      );
      expect(stale!.hasEncryptionStateEvent()).toBe(false);
    };
    let mounted: ReturnType<typeof mountRecall> | undefined;
    engine.start();
    try {
      await Promise.all([
        saveRoomEventsToCacheCommitted(session, quiet, [staleRow]),
        saveRoomEventsToCacheCommitted(session, active, [publicRow]),
        mx.getRoom(encrypted)!.addLiveEvents([live], { addToState: false }),
      ]);
      if (keywords) setRecallSettings(session, { mode: 'keywords' });
      else {
        setRecallSettings(session, { mode: 'meaning', approval });
        rememberRecallProvider(mx, approval, { ...approval, maxBatch: 16, embed });
      }
      if (timing === 'before mount') {
        await scrub();
        expect(await clearRoomCachedContent(session, quiet)).toBeGreaterThan(0);
        expect(await store.readRecallRoomAdmission(session, quiet)).toEqual({
          encrypted: true,
          left: false,
        });
        // A stale peer can repopulate a source row, but eviction cannot undo the scrub fence.
        expect(await saveRoomEventsToCacheCommitted(session, quiet, [staleRow])).toBe(true);
      } else {
        // Keep stale SDK results resident without an optional manifest to detect the scrub.
        vi.spyOn(store, 'openRecallKeywordHistory').mockResolvedValue(undefined);
      }
      mounted = mountRecall(mx);
      const { history, meaning } = mounted.result.current!;
      const query = parseRecallQuery('scrubtest');
      const staleKey = key(staleRow);
      const publicKey = key(publicRow);
      const privateKey = key(privateRow);
      const keywordKeys = async () =>
        (await searchRanks(history, query, false))?.map(({ key }) => key).sort();
      if (keywords || hot) {
        const allKeys = [staleKey, publicKey, privateKey].sort();
        const surviving = [publicKey, privateKey].sort();
        const rank = async () => {
          const publish = vi.fn();
          await meaning!.rank(Float32Array.of(1, 0), new AbortController().signal, publish);
          expect(publish).toHaveBeenCalledOnce();
          return (publish.mock.calls[0]![0] as { key: string }[]).map(({ key }) => key).sort();
        };
        await act(async () => {
          await settled(history);
          expect(await keywordKeys()).toEqual(allKeys);
          const held = await history.resolve(allKeys, true);
          expect(history.current(held.get(staleKey)!)).toBe(true);
          if (hot) {
            hidden.mockReturnValue(false);
            document.dispatchEvent(new Event('visibilitychange'));
            await vi.waitFor(() => expect(meaning?.status().count).toBe(2), { timeout: 3000 });
            expect(await rank()).toEqual([publicKey, staleKey].sort());
            expect(embed).toHaveBeenCalledOnce();
            hidden.mockReturnValue(true);
            document.dispatchEvent(new Event('visibilitychange'));
          }
          const evidence = vi.spyOn(history, 'evidence');
          await scrub();
          if (hot) {
            expect((await store.readRecallVectorBlock(session, quiet)).rows).toEqual([]);
            expect(await rank()).toEqual([publicKey]);
            expect(embed).toHaveBeenCalledOnce();
          } else if (timing === 'keyword search') {
            expect(await keywordKeys()).toEqual(surviving);
          } else if (timing === 'keyword hydrate') {
            expect([...(await history.resolve(allKeys, true)).keys()].sort()).toEqual(surviving);
          } else {
            // The palette revalidates just before using its held result to open the event.
            await history.revalidateMembership();
          }
          expect(history.current(held.get(staleKey)!)).toBe(false);
          expect(history.current(held.get(publicKey)!)).toBe(true);
          expect(history.current(held.get(privateKey)!)).toBe(true);
          expect(evidence).not.toHaveBeenCalled();
          if (keywords) expect(embed).not.toHaveBeenCalled();
        });
        return;
      }
      await act(async () => {
        await settled(history);
        if (timing === 'after mount') {
          expect(history.entries.get(key(staleRow))?.text).toBe(staleRow.content.body);
          await scrub();
        }
        hidden.mockReturnValue(false);
        document.dispatchEvent(new Event('visibilitychange'));
        await vi.waitFor(() => expect(meaning?.status().count).toBe(1), { timeout: 3000 });
      });
      expect(embed.mock.calls.map(([purpose, texts]) => [purpose, texts])).toEqual([
        ['document', [publicRow.content.body]],
      ]);
      expect(history.semanticRooms()).toEqual([active]);
      expect(
        (await searchRanks(history, parseRecallQuery('scrubtest'), false))
          ?.map(({ key }) => key)
          .sort()
      ).toEqual([key(publicRow), key(privateRow)].sort());
    } finally {
      mounted?.unmount();
      engine.stop();
      removeSession(session);
    }
  }
);

it('recovers a persisted Keywords choice after navigation interrupted the gate write', async () => {
  const sessionId = recallLogin();
  const key = recallSettingsKey(sessionId);
  let mounted: ReturnType<typeof mountRecall> | undefined;
  try {
    await saveRoomEventsToCacheCommitted(sessionId, quiet, [raw(quiet, '$gate', 'restart signal')]);
    const db = (await openCacheStore(sessionId))!;
    expect(await store.openRecallKeywordHistory(sessionId)).toBeDefined();
    localStorage.setItem(key, '{"mode":"off"}');
    mounted = mountRecall(fakeClient([quiet]).mx);
    await vi.waitFor(async () =>
      expect(await store.openRecallKeywordHistory(sessionId)).toBeUndefined()
    );
    mounted.unmount();

    // Only the synchronous preference survived the old page; the cache gate is still Off.
    localStorage.setItem(key, '{"mode":"keywords"}');
    const restarted = mountRecall(fakeClient([quiet]).mx);
    mounted = restarted;
    const { history } = restarted.result.current!;
    await act(async () => {
      await vi.waitFor(() => expect(history.coverage().passages).toBe(1));
      await settled(history);
      expect(await searchRanks(history, parseRecallQuery('restart'), false)).toHaveLength(1);
    });
    expect(
      await requestResult(db.transaction(KEYWORD_DOCS).objectStore(KEYWORD_DOCS).count())
    ).toBe(1);
  } finally {
    mounted?.unmount();
    removeSession(sessionId);
    clearRecallSettings(sessionId);
  }
});

it('rebinds the durable keyword index after session cache revocation', async () => {
  const baseUrl = 'https://recall-rebind.example.test';
  const sessionId = recallLogin(baseUrl);
  const event = raw(quiet, '$rebind', 'durable signal');
  const key = recallTargetKey('message', quiet, event.event_id);
  await saveRoomEventsToCacheCommitted(sessionId, quiet, [event]);
  setRecallSettings(sessionId, { mode: 'off' });
  const mounted = mountRecall(fakeClient([quiet], false, baseUrl).mx);
  try {
    await vi.waitFor(async () =>
      expect(await store.openRecallKeywordHistory(sessionId)).toBeUndefined()
    );
    act(() => setRecallSettings(sessionId, { mode: 'keywords' }));
    const generation = recallKeywordConsent(sessionId);
    expect(generation).toEqual(expect.any(String));
    const { history } = mounted.result.current!;
    await act(() => settled(history));
    const durable = (await store.openRecallKeywordHistory(sessionId))!;
    const [manifest] = await durable.roomWork(quiet, 1);
    expect(manifest).toMatchObject({ count: 1, cursor: null });
    const held = (await history.resolve([key], true)).get(key)!;
    expect(history.current(held)).toBe(true);

    const diskReplay = vi.spyOn(store.RecallKeywordHistoryAccess.prototype, 'sourcePage');
    const ramReplay = vi.spyOn(source, 'loadRoomOfflineEventBatch');
    act(() => revokeCacheStoreWrites(sessionId));
    expect(history.current(held)).toBe(false);
    await act(() =>
      vi.waitFor(() =>
        expect(history.coverage()).toMatchObject({ passages: 1, warming: false, limited: false })
      )
    );

    expect(mounted.result.current?.history).toBe(history);
    expect(ramReplay).not.toHaveBeenCalled();
    expect(diskReplay).not.toHaveBeenCalled();
    expect(await searchRanks(history, parseRecallQuery('signal'), false)).toMatchObject([{ key }]);
    expect(history.entries.size).toBe(0);
    expect(history.current((await history.resolve([key], true)).get(key)!)).toBe(true);
    expect(history.current(held)).toBe(false);
    expect(recallKeywordConsent(sessionId)).toBe(generation);
    const rebound = (await store.openRecallKeywordHistory(sessionId))!;
    expect(rebound.gate).toBe(durable.gate);
    expect((await rebound.roomWork(quiet, 1))[0]).toEqual(manifest);
  } finally {
    mounted.unmount();
    removeSession(sessionId);
    clearRecallSettings(sessionId);
  }
});

it('reuses the peer index when a sleeping tab gets Off and Keywords after the rebuild', async () => {
  const baseUrl = 'https://recall-sleeping.example.test';
  const sessionId = recallLogin(baseUrl);
  const key = recallSettingsKey(sessionId);
  const keywords = '{"mode":"keywords"}';
  const review = '{"mode":"keywords","review":true}';
  const off = '{"mode":"off"}';
  const change = (oldValue: string, newValue: string) =>
    window.dispatchEvent(
      new StorageEvent('storage', { key, oldValue, newValue, storageArea: localStorage })
    );
  localStorage.setItem(key, keywords);
  await saveRoomEventsToCacheCommitted(sessionId, quiet, [
    raw(quiet, '$original', 'original signal'),
  ]);
  const sleeping = mountRecall(fakeClient([quiet], false, baseUrl).mx);
  let awake: ReturnType<typeof mountRecall> | undefined;
  try {
    const before = sleeping.result.current!.history;
    await act(() => settled(before));
    const oldStore = (await store.openRecallKeywordHistory(sessionId))!;
    const query = parseRecallQuery('signal');
    expect(await searchRanks(before, query, false)).toHaveLength(1);
    act(() => {
      localStorage.setItem(key, review);
      change(keywords, review);
    });
    expect(sleeping.result.current!.history).toBe(before);
    act(() => {
      localStorage.setItem(key, keywords);
      change(review, keywords);
    });
    expect(sleeping.result.current!.history).toBe(before);

    localStorage.setItem(key, off);
    awake = mountRecall(fakeClient([quiet], false, baseUrl).mx);
    await vi.waitFor(async () =>
      expect(await store.openRecallKeywordHistory(sessionId)).toBeUndefined()
    );
    expect((await oldStore.roomWork(quiet, 1))[0]).toBeUndefined();
    awake.unmount();
    // Room writes are durable, but the sleeping tab has handled neither the preference nor history notifications.
    vi.spyOn(historyChanges, 'notifyHistoryCacheChange').mockImplementation(() => {});
    await saveRoomEventsToCacheCommitted(sessionId, quiet, [raw(quiet, '$new', 'new signal')]);
    localStorage.setItem(key, keywords);
    awake = mountRecall(fakeClient([quiet], false, baseUrl).mx);
    const rebuilt = awake.result.current!.history;
    await act(() => settled(rebuilt));
    const newStore = (await store.openRecallKeywordHistory(sessionId))!;
    const [manifest] = await newStore.roomWork(quiet, 1);
    expect(newStore.gate).not.toBe(oldStore.gate);
    expect(manifest).toMatchObject({ count: 2, cursor: null });

    const scan = vi.spyOn(store.RecallKeywordHistoryAccess.prototype, 'sourcePage');
    const ramScan = vi.spyOn(source, 'loadRoomOfflineEventBatch');
    const project = vi.spyOn(projection, 'projectRecallBatch');
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
    act(() => {
      change(keywords, off);
      change(off, keywords);
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await act(async () => {
      await vi.waitFor(async () => {
        const history = sleeping.result.current!.history;
        expect(await searchRanks(history, parseRecallQuery('new'), false)).toHaveLength(1);
        expect(history.entries.size).toBe(0);
      });
    });
    const reopened = (await store.openRecallKeywordHistory(sessionId))!;
    expect(reopened.gate).toBe(newStore.gate);
    expect((await reopened.roomWork(quiet, 1))[0]).toEqual(manifest);
    for (const probe of [scan, ramScan, project]) expect(probe).not.toHaveBeenCalled();
  } finally {
    awake?.unmount();
    sleeping.unmount();
    removeSession(sessionId);
    clearRecallSettings(sessionId);
  }
});

it('withholds held results before a tab handles a peer Off event', async () => {
  const baseUrl = 'https://recall-off.example.test';
  const sessionId = recallLogin(baseUrl);
  const key = recallSettingsKey(sessionId);
  localStorage.setItem(key, '{"mode":"keywords"}');
  await saveRoomEventsToCacheCommitted(sessionId, quiet, [
    raw(quiet, '$private', 'private signal'),
  ]);
  const mounted = mountRecall(fakeClient([quiet], false, baseUrl).mx);
  try {
    const { history } = mounted.result.current!;
    await act(() => settled(history));
    const query = parseRecallQuery('private');
    const [rank] = (await searchRanks(history, query, false))!;
    const entry = (await history.resolve([rank!.key])).get(rank!.key)!;
    expect(history.current(entry)).toBe(true);
    localStorage.setItem(key, '{"mode":"off"}');
    expect(history.current(entry)).toBe(false);
    expect(await history.resolve([rank!.key])).toEqual(new Map());
    expect(await history.search(query, false)).toBeUndefined();
  } finally {
    mounted.unmount();
    removeSession(sessionId);
    clearRecallSettings(sessionId);
  }
});

it.each(['leave', 'delete'] as const)(
  'erases the room index once on %s while dropping the view immediately',
  async (loss) => {
    const {
      mx,
      rooms: [room],
    } = fakeClient([quiet], false, `https://recall-${loss}.example.test`);
    const engine = createSyncEngine({ mx });
    engine.start();
    const { sessionId } = engine;
    await saveRoomEventsToCacheCommitted(sessionId, quiet, [
      raw(quiet, '$cached', 'retained signal'),
    ]);
    const history = start(mx, sessionId);
    try {
      await settled(history);
      const access = (await store.openRecallKeywordHistory(sessionId))!;
      expect((await access.roomWork(quiet, 1))[0]?.count).toBe(1);
      const [rank] = (await searchRanks(history, parseRecallQuery('retained'), false))!;
      const entry = (await history.resolve([rank!.key])).get(rank!.key)!;
      const notify = vi.spyOn(historyChanges, 'notifyHistoryCacheChange');
      if (loss === 'delete') {
        vi.mocked(mx.getRoom).mockReturnValue(null);
        vi.mocked(mx.getRooms).mockReturnValue([]);
        mx.emit(ClientEvent.DeleteRoom, quiet);
      } else {
        room!.updateMyMembership(KnownMembership.Leave);
        mx.emit(RoomEvent.MyMembership, room!, KnownMembership.Leave, KnownMembership.Join);
      }
      expect(history.current(entry)).toBe(false);
      expect(history.coverage().rooms).toBe(0);
      // The read waits for queued Recall purges, so a second writer cannot escape the count.
      await store.readRecallVectorBlock(sessionId, quiet);
      expect((await access.roomWork(quiet, 1))[0]).toBeUndefined();
      expect(
        notify.mock.calls.filter(
          ([id, change]) => id === sessionId && change.roomId === quiet && change.ids === null
        )
      ).toHaveLength(1);
    } finally {
      history.stop();
      engine.stop();
      await deleteCacheStoreDb(sessionId);
    }
  }
);

it.each(['logout', 'cache reset', 'settings clear', 'unmount', 'cross-tab Off'] as const)(
  'does not reopen a closed gate if %s supersedes a queued recovery',
  async (invalidate) => {
    const sessionId = recallLogin();
    const key = recallSettingsKey(sessionId);
    const db = (await openCacheStore(sessionId))!;
    await setKeywordEnabled(db, false);
    localStorage.setItem(key, '{"mode":"keywords"}');
    const transact = db.transaction.bind(db);
    let release: (() => void) | undefined;
    const transactions = vi.spyOn(db, 'transaction').mockImplementation((scope, mode, options) => {
      if (
        !release &&
        mode === 'readwrite' &&
        Array.isArray(scope) &&
        scope.includes(KEYWORD_STATE)
      ) {
        // Insert a real reader just ahead of the recovery writer, not ahead of startup's read.
        const state = transact(KEYWORD_STATE).objectStore(KEYWORD_STATE);
        let held = true;
        const keepAlive = () => {
          if (held) state.get('').onsuccess = keepAlive;
        };
        keepAlive();
        release = () => {
          held = false;
        };
      }
      return transact(scope, mode, options);
    });
    const mounted = mountRecall(fakeClient([quiet]).mx);
    try {
      await vi.waitFor(() => expect(release).toBeDefined());
      // Observe the gate after recovery, but before a subsequent Off write could conceal it.
      const observed = requestResult(transact(KEYWORD_STATE).objectStore(KEYWORD_STATE).get(''));
      await act(async () => {
        if (invalidate === 'logout') removeSession(sessionId);
        else if (invalidate === 'cache reset') revokeCacheStoreWrites(sessionId);
        else if (invalidate === 'settings clear') clearRecallSettings(sessionId);
        else if (invalidate === 'unmount') mounted.unmount();
        else {
          const newValue = '{"mode":"off"}';
          localStorage.setItem(key, newValue);
          window.dispatchEvent(
            new StorageEvent('storage', { key, newValue, storageArea: localStorage })
          );
        }
        release?.();
        expect(await observed).toMatchObject({ enabled: false });
      });
    } finally {
      release?.();
      mounted.unmount();
      transactions.mockRestore();
      removeSession(sessionId);
      clearRecallSettings(sessionId);
    }
  }
);

it('reopens quiet and active downloaded results without reading or preparing unchanged history', async () => {
  const session = 'persistent-history-runtime';
  const saved = [
    raw(quiet, '$quiet', 'quiet dormant signal'),
    raw(active, '$active', 'active signal'),
  ];
  await Promise.all(
    saved.map((event) => saveRoomEventsToCacheCommitted(session, event.room_id, [event]))
  );
  const { mx, rooms } = fakeClient([quiet, active]);
  const awake = new MatrixEvent(saved[1]);
  await rooms[1]!.addLiveEvents([awake], { addToState: false });
  const first = start(mx, session);
  try {
    await vi.waitFor(() => expect(first.coverage().passages).toBe(2), { timeout: 3000 });
    await settled(first);
    expect(first.entries.size).toBe(0);
  } finally {
    first.stop();
  }
  const read = vi.spyOn(source, 'loadCachedEventsAcrossRoomScopes');
  const scan = vi.spyOn(store.RecallKeywordHistoryAccess.prototype, 'sourcePage');
  const projected = vi.spyOn(projection, 'projectRecallBatch');
  const prepared = vi.spyOn(index, 'prepareRecallText');
  const again = fakeClient([quiet, active]);
  await again.rooms[1]!.addLiveEvents(
    [new MatrixEvent({ ...saved[1], content: { body: 'active signal', msgtype: 'm.text' } })],
    { addToState: false }
  );
  const changed = vi.fn();
  const second = start(again.mx, session, changed);
  try {
    await settled(second);
    expect(second.entries.size).toBe(0);
    const ranks = await searchRanks(second, parseRecallQuery('signal'), false);
    expect(ranks?.map(({ key }) => key)).toEqual(
      saved.map((event) => recallTargetKey('message', event.room_id, event.event_id)).sort()
    );
    const hydrated = await second.resolve(
      ranks!.map(({ key }) => key),
      true
    );
    expect(hydrated.size).toBe(2);
    expect(second.entries.size).toBe(0);
    const checked = vi.spyOn(dbStore, 'readSessionTotalCachedBytes');
    changed.mockClear();
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
    document.dispatchEvent(new Event('visibilitychange'));
    await vi.waitFor(() => expect(changed).toHaveBeenCalled());
    expect(await searchRanks(second, parseRecallQuery('signal'), false)).toEqual(ranks);
    expect(checked).not.toHaveBeenCalled();
    for (const probe of [read, scan, projected, prepared]) expect(probe).not.toHaveBeenCalled();
    await saveRoomEventsToCacheCommitted(session, quiet, [
      raw(quiet, '$quiet', 'updated dormant signal'),
    ]);
    await vi.waitFor(
      async () => {
        expect(await searchRanks(second, parseRecallQuery('updated'), false)).toHaveLength(1);
      },
      { timeout: 3000 }
    );
    expect(await searchRanks(second, parseRecallQuery('quiet'), false)).toEqual([]);
    expect(read.mock.calls.flatMap(([, , ids]) => ids)).toEqual(['$quiet']);
    expect(projected).toHaveBeenCalledOnce();
    expect(prepared).toHaveBeenCalledOnce();
  } finally {
    second.stop();
  }
});

it('reconciles changed discovery trust without replaying unrelated history', async () => {
  installEventContentGuard();
  const session = 'persistent-keyword-trust-discovery';
  const agent = '@helper:example.test';
  const bound = '!bound:example.test';
  const clientWithBoundRoom = () => {
    const fixture = fakeClient([quiet, active, bound]);
    bindAgent(fixture.rooms[2]!, agent);
    return fixture;
  };
  const message = (id: string, body: string, extra: Record<string, unknown>) => ({
    ...raw(active, id, body),
    sender: agent,
    content: { msgtype: 'm.text', body, ...extra },
  });
  const scheduled = message('$scheduled', 'weekday bulletin', {
    'io.mindroom.silent_scheduled': true,
  });
  const call = message('$call', 'voice fallback', { 'io.mindroom.call': {} });
  const reply = message('$reply', 'original reply', {});
  const edited = message('$edit', '* amended reply', {
    'm.relates_to': { rel_type: 'm.replace', event_id: '$reply' },
    'm.new_content': {
      msgtype: 'm.text',
      body: '🔧 `toolprobe` [1]\n\nAmended reply.',
      format: 'org.matrix.custom.html',
      formatted_body: '<p>🔧 <code>toolprobe</code> [1]<br>Amended reply.</p>',
    },
  });
  edited.origin_server_ts++;
  await Promise.all([
    saveRoomEventsToCacheCommitted(session, quiet, [raw(quiet, '$archive', 'archive prose')]),
    saveRoomEventsToCacheCommitted(session, bound, [{ ...scheduled, room_id: bound }]),
    saveRoomEventsToCacheCommitted(session, active, [
      scheduled,
      call,
      reply,
      edited,
      raw(active, '$ordinary', 'ordinary prose'),
    ]),
  ]);
  const first = clientWithBoundRoom();
  const forgetFirst = registerTrustClient(first.mx);
  setKnownMindroomAgents(viewer, new Set([agent]));
  try {
    await seedHistory(first.mx, session);
  } finally {
    forgetFirst(); // Simulate process restart: no in-memory discovery is carried forward.
  }
  const disk = (await store.openRecallKeywordHistory(session))!;
  const manifest = async (room: string) => (await disk.roomWork(room, 1))[0]!;
  const quietBefore = await manifest(quiet);
  const activeBefore = await manifest(active);
  const boundBefore = await manifest(bound);
  expect(boundBefore.count).toBe(0);
  const sameCoverage = async (room: string, before: Awaited<ReturnType<typeof manifest>>) => {
    const { epoch, revision, next, cursor, count, titles } = before;
    expect(await manifest(room)).toMatchObject({ epoch, revision, next, cursor, count, titles });
  };
  const scan = vi.spyOn(store.RecallKeywordHistoryAccess.prototype, 'sourcePage');
  const read = vi.spyOn(source, 'loadCachedEventsAcrossRoomScopes');
  const project = vi.spyOn(projection, 'projectRecallBatch');
  const second = clientWithBoundRoom();
  const forgetSecond = registerTrustClient(second.mx);
  const restarted = start(second.mx, session);
  const ranks = (word: string) => searchRanks(restarted, parseRecallQuery(word), false);
  const assertSelective = async () => {
    const fetched = read.mock.calls.flatMap(([, room, ids]) => ids.map((id) => [room, id]));
    expect(fetched.length).toBeGreaterThan(0);
    expect([...new Set(fetched.map(([room]) => room))]).toEqual([active]);
    expect(new Set(fetched.map(([, id]) => id))).toEqual(
      new Set(['$scheduled', '$call', '$reply', '$edit'])
    );
    expect(project.mock.calls.every(([, room]) => room.roomId === active)).toBe(true);
    expect(scan).not.toHaveBeenCalled();
    await sameCoverage(quiet, quietBefore);
    await sameCoverage(bound, boundBefore);
    expect(await manifest(active)).toMatchObject({ cursor: null });
  };
  try {
    await settled(restarted);
    expect(await ranks('archive')).toHaveLength(1);
    expect(await ranks('ordinary')).toHaveLength(1);
    expect(await ranks('weekday')).toHaveLength(1);
    const [fallback] = (await ranks('fallback'))!;
    expect(fallback).toBeDefined();
    const held = (await restarted.resolve([fallback!.key])).get(fallback!.key)!;
    expect(restarted.current(held)).toBe(true);
    expect(await ranks('toolprobe')).toHaveLength(1);
    expect(await ranks('original')).toEqual([]);
    await assertSelective();
    expect((await manifest(active)).epoch).not.toBe(activeBefore.epoch);
    read.mockClear();
    project.mockClear();
    setKnownMindroomAgents(viewer, new Set([agent]));
    expect(restarted.current(held)).toBe(false);
    await settled(restarted);
    expect(await ranks('weekday')).toEqual([]);
    expect(await ranks('fallback')).toEqual([]);
    expect(await ranks('toolprobe')).toEqual([]);
    expect(await ranks('amended')).toHaveLength(1);
    expect(await ranks('archive')).toHaveLength(1);
    expect(await ranks('ordinary')).toHaveLength(1);
    expect(restarted.entries.size).toBe(0);
    await assertSelective();
  } finally {
    restarted.stop();
    forgetSecond();
  }
});

const peerTrustFixture = async (session: string, represented = true) => {
  const agent = '@helper:example.test';
  const ordinary = raw(active, '$ordinary', 'ordinary prose');
  const scheduled = {
    ...ordinary,
    event_id: '$scheduled',
    sender: agent,
    content: { ...ordinary.content, 'io.mindroom.silent_scheduled': true },
  };
  await saveRoomEventsToCacheCommitted(
    session,
    active,
    represented ? [ordinary, scheduled] : [ordinary]
  );
  await saveRoomEventsToCacheCommitted(session, quiet, [raw(quiet, '$archive', 'archive prose')]);
  const trustedClient = (rooms: string[], baseUrl?: string) => {
    const fixture = fakeClient(rooms, false, baseUrl);
    bindAgent(fixture.rooms[0]!, agent);
    return fixture.mx;
  };
  const peer = async (converge: boolean) => {
    const disk = (await store.openRecallKeywordHistory(session))!;
    const [prior] = await disk.roomWork(active, 1);
    expect(prior).toMatchObject({ trust: [agent], cursor: null, count: 1 });
    const mx = fakeClient([active]).mx;
    const history = start(mx, session);
    try {
      await settled(history);
      const [away] = await disk.roomWork(active, 1);
      expect(away).toMatchObject({ trust: [], cursor: null, count: represented ? 2 : 1 });
      expect(away?.epoch === prior?.epoch).toBe(!represented);
      if (!converge) return away!;
      // Replace only the peer's room with one whose trust has converged.
      const room = trustedClient([active]).getRoom(active)!;
      vi.mocked(mx.getRoom).mockReturnValue(room);
      vi.mocked(mx.getRooms).mockReturnValue([room]);
      mx.emit(ClientEvent.Room, room);
      const [back] = await vi.waitFor(async () => {
        const rows = await disk.roomWork(active, 1);
        expect(rows[0]).toMatchObject({ trust: [agent], cursor: null, count: 1 });
        expect(rows[1]).toEqual([]);
        return rows;
      });
      expect(back?.epoch).not.toBe(away?.epoch);
      return back!;
    } finally {
      history.stop();
    }
  };
  return { peer, trustedClient, scheduled };
};

it.each(['reconverged', 'incompatible', 'first receipt'])(
  'recovers an offline peer conflict (%s) only on eligible palette activity',
  async (kind) => {
    const baseUrl = `https://recall-${kind.replace(' ', '-')}.example.test`;
    const session = recallLogin(baseUrl);
    localStorage.setItem(recallSettingsKey(session), '{"mode":"keywords"}');
    const represented = kind !== 'first receipt';
    const { peer, trustedClient, scheduled } = await peerTrustFixture(session, represented);
    const mx = trustedClient([active, quiet], baseUrl);
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
    const text = '"ordinary prose"';
    const query = parseRecallQuery(text);
    const palette = renderHook(
      ({ query, enabled }) => ({
        ...useRecallRuntime(mx),
        palette: useCommandPaletteRecall(query, enabled, false),
      }),
      { wrapper: wrapRecall(mx), initialProps: { query, enabled: true } }
    );
    try {
      const { history } = palette.result.current.runtime!;
      await act(() => settled(history));
      const ids = () => palette.result.current.palette?.items.map(({ id }) => id);
      const key = recallTargetKey('message', active, '$ordinary');
      await waitFor(() => expect(ids()).toEqual([key]));
      const held = (await history.resolve([key])).get(key)!;
      expect(history.current(held)).toBe(true);
      const before = palette.result.current.revision;
      const converged = kind === 'reconverged';
      const taken = await peer(converged);
      expect(palette.result.current.revision).toBe(before);
      const begin = vi.spyOn(store.RecallKeywordHistoryAccess.prototype, 'beginRoom');
      const page = vi.spyOn(store.RecallKeywordHistoryAccess.prototype, 'sourcePage');
      const work = vi.spyOn(store.RecallKeywordHistoryAccess.prototype, 'roomWork');
      const read = vi.spyOn(source, 'loadCachedEventsAcrossRoomScopes');
      const timer = vi.spyOn(window, 'setTimeout');
      // Reranking the existing text must not grant foreground authority.
      palette.rerender({ query: parseRecallQuery(text), enabled: true });
      if (!represented)
        await act(() => saveRoomEventsToCacheCommitted(session, active, [scheduled]));
      if (converged) {
        await waitFor(() => {
          expect(work.mock.calls).toEqual([[active, expect.any(Number)]]);
          expect(history.current(held)).toBe(false);
          expect(ids()).toEqual([key]);
        });
        expect(history.coverage().limited).toBe(false);
        expect(begin).not.toHaveBeenCalled();
        expect(read).not.toHaveBeenCalled();
      } else {
        await waitFor(() => expect(history.coverage().limited).toBe(true));
        expect(ids()).toEqual(represented ? [] : [key]);
        const parked = () => timer.mock.calls.filter(([, delay]) => (delay ?? 0) > 10_000);
        const retry = await waitFor(() => {
          const callback = parked()[0]?.[0];
          if (typeof callback !== 'function') throw new Error('No parked retry');
          return callback;
        });
        const now = Date.now;
        vi.spyOn(Date, 'now').mockImplementation(() => now() + 16_000);
        await act(async () => {
          await history.search(query, false);
          retry();
          await vi.waitFor(() => expect(parked()).toHaveLength(2));
          expect(work.mock.calls).toEqual(Array(2).fill([active, expect.any(Number)]));
        });
        expect(history.coverage().limited).toBe(true);
        expect(ids()).toEqual(represented ? [] : [key]);
        expect(begin).not.toHaveBeenCalled();
        const disk = (await store.openRecallKeywordHistory(session))!;
        const [blocked, journal] = await disk.roomWork(active, 1);
        expect(blocked).toMatchObject({ epoch: taken.epoch, trust: [], cursor: null });
        expect(journal.map(({ id }) => id)).toEqual(represented ? [] : ['$scheduled']);

        const edit = parseRecallQuery('ordinary');
        if (!represented) {
          // Opening the same query in a background tab cannot spend a claim.
          palette.rerender({ query: edit, enabled: false });
          visibility.mockReturnValue('hidden');
          palette.rerender({ query: edit, enabled: true });
          await waitFor(() => expect(palette.result.current.palette?.ready).toBe(true));
          expect(begin).not.toHaveBeenCalled();
          palette.rerender({ query: edit, enabled: false });
          visibility.mockReturnValue('visible');
        }
        palette.rerender({ query: edit, enabled: true });
        await waitFor(() => {
          expect(begin).toHaveBeenCalledExactlyOnceWith(
            active,
            taken.signature,
            expect.any(Function),
            [scheduled.sender]
          );
          expect(history.coverage().limited).toBe(false);
          expect(ids()).toEqual([key]);
        });
        await vi.waitFor(async () => {
          const [recovered, dirty] = await disk.roomWork(active, 1);
          expect(recovered).toMatchObject({ trust: [scheduled.sender], cursor: null, count: 1 });
          expect(dirty).toEqual([]);
        });
        expect(new Set(read.mock.calls.flatMap(([, , ids]) => ids))).toEqual(
          new Set(['$scheduled'])
        );

        // Another incompatible peer epoch cannot spend the completed action again.
        await disk.beginRoom(active, taken.signature, () => true, []);
        begin.mockClear();
        palette.rerender({ query: parseRecallQuery(edit.text), enabled: true });
        await waitFor(() => expect(history.coverage().limited).toBe(true));
        await waitFor(() => expect(parked()).toHaveLength(3));
        expect(begin).not.toHaveBeenCalled();
      }
      expect(work.mock.calls.every(([id]) => id === active)).toBe(true);
      expect(read.mock.calls.every(([, id]) => id === active)).toBe(true);
      expect(page).not.toHaveBeenCalled();
    } finally {
      palette.unmount();
      removeSession(session);
      clearRecallSettings(session);
    }
  }
);

it('repairs an archive save delivered during the compatible epoch acknowledgement', async () => {
  const session = 'persistent-trust-epoch-ack';
  const { peer, trustedClient } = await peerTrustFixture(session);
  const history = start(trustedClient([active]), session);
  try {
    await settled(history);
    const taken = await peer(true);
    let acknowledging = false;
    const unblock = deferred<void>();
    const send = history.worker.send;
    vi.spyOn(history.worker, 'send').mockImplementation(async (work) => {
      const result = await send(work);
      if (work.action === 'room' && work.epoch === taken.epoch) {
        acknowledging = true;
        await unblock.promise;
      }
      return result;
    });
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
    document.dispatchEvent(new Event('visibilitychange'));
    try {
      await vi.waitFor(() => expect(acknowledging).toBe(true));
      await saveRoomEventsToCacheCommitted(session, active, [
        raw(active, '$download', 'downloaded albatross'),
      ]);
    } finally {
      unblock.resolve();
    }
    const disk = (await store.openRecallKeywordHistory(session))!;
    await vi.waitFor(async () => {
      const [state, dirty] = await disk.roomWork(active, 1);
      expect(state).toMatchObject({ epoch: taken.epoch, cursor: null, count: 2 });
      expect(dirty).toEqual([]);
    });
    expect(
      (await searchRanks(history, parseRecallQuery('"downloaded albatross"'), false))?.map(
        ({ key }) => key
      )
    ).toEqual([recallTargetKey('message', active, '$download')]);
  } finally {
    history.stop();
  }
});

it.each(['represented sender', 'first receipt'])(
  'reclaims a %s trust conflict once on foreground after the offline peer closes',
  async (kind) => {
    const session = `persistent-trust-foreground-${kind}`;
    const agent = '@helper:example.test';
    const ordinary = raw(active, '$ordinary', 'ordinary prose');
    const scheduled = {
      ...raw(active, '$scheduled', 'weekday bulletin'),
      sender: agent,
      content: {
        msgtype: 'm.text',
        body: 'weekday bulletin',
        'io.mindroom.silent_scheduled': true,
      },
    };
    const represented = kind === 'represented sender';
    await saveRoomEventsToCacheCommitted(
      session,
      active,
      represented ? [ordinary, scheduled] : [ordinary]
    );
    await saveRoomEventsToCacheCommitted(session, quiet, [raw(quiet, '$archive', 'archive prose')]);
    const fixture = fakeClient([active, quiet]);
    bindAgent(fixture.rooms[0]!, agent); // Distinct live authority without sharing discovery between test tabs.
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
    const history = start(fixture.mx, session);
    const ranks = (word: string) => searchRanks(history, parseRecallQuery(word), false);
    try {
      await settled(history);
      const disk = (await store.openRecallKeywordHistory(session))!;
      const manifest = async (room: string) => (await disk.roomWork(room, 1))[0]!;
      const prior = await manifest(active);
      const archive = await manifest(quiet);
      expect(prior.trust).toEqual([agent]);
      visibility.mockReturnValue('hidden');
      document.dispatchEvent(new Event('visibilitychange'));
      const peer = start(fakeClient([active]).mx, session);
      try {
        await settled(peer);
        expect(await searchRanks(peer, parseRecallQuery('weekday'), false)).toHaveLength(
          represented ? 1 : 0
        );
      } finally {
        peer.stop();
      }
      const taken = await manifest(active);
      expect(taken.trust).toEqual([]);
      expect(taken.epoch === prior.epoch).toBe(!represented);
      if (!represented) {
        // The first contested source is delivered while the old tab sleeps, with no peer left to index it.
        vi.spyOn(historyChanges, 'notifyHistoryCacheChange').mockImplementationOnce(() => {});
        await saveRoomEventsToCacheCommitted(session, active, [scheduled]);
      }
      expect(await ranks('weekday')).toEqual([]);
      const begin = vi.spyOn(store.RecallKeywordHistoryAccess.prototype, 'beginRoom');
      const page = vi.spyOn(store.RecallKeywordHistoryAccess.prototype, 'sourcePage');
      const read = vi.spyOn(source, 'loadCachedEventsAcrossRoomScopes');
      visibility.mockReturnValue('visible');
      document.dispatchEvent(new Event('visibilitychange'));
      await vi.waitFor(async () => {
        const [state, dirty] = await disk.roomWork(active, 1);
        expect(state).toMatchObject({ trust: [agent], cursor: null, count: 1 });
        expect(dirty).toEqual([]);
        expect(await ranks('ordinary')).toHaveLength(1);
      });
      expect(await ranks('weekday')).toEqual([]);
      expect(await ranks('archive')).toHaveLength(1);
      expect(await manifest(quiet)).toEqual(archive);
      expect(begin).toHaveBeenCalledExactlyOnceWith(active, prior.signature, expect.any(Function), [
        agent,
      ]);
      expect(page).not.toHaveBeenCalled();
      expect(new Set(read.mock.calls.flatMap(([, , ids]) => ids))).toEqual(new Set(['$scheduled']));

      // More work from another peer must not spend a second claim in the same activation.
      await disk.beginRoom(active, prior.signature, () => true, []);
      begin.mockClear();
      historyChanges.notifyHistoryCacheChange(session, {
        roomId: active,
        ids: [],
        coverageChanged: true,
      });
      await vi.waitFor(() => expect(history.coverage().limited).toBe(true));
      expect(begin).not.toHaveBeenCalled();
      expect((await manifest(active)).trust).toEqual([]);
    } finally {
      history.stop();
    }
  }
);

it('repairs a committed edit after restart and keeps encrypted room documents out of every keyword store', async () => {
  const session = 'persistent-history-dirty';
  await Promise.all([
    saveRoomEventsToCacheCommitted(session, quiet, [raw(quiet, '$quiet', 'before revision')]),
    saveRoomEventsToCacheCommitted(session, encrypted, [
      raw(encrypted, '$private', 'encryptedroom marker'),
    ]),
  ]);
  await seedHistory(fakeClient([quiet], true).mx, session);
  await saveRoomEventsToCacheCommitted(session, quiet, [raw(quiet, '$quiet', 'after revision')]);
  const db = (await openCacheStore(session))!;
  expect(await requestResult(db.transaction(KEYWORD_DOCS).objectStore(KEYWORD_DOCS).count())).toBe(
    0
  );
  const second = start(fakeClient([quiet], true).mx, session);
  try {
    await settled(second);
    expect(await searchRanks(second, parseRecallQuery('before'), false)).toEqual([]);
    expect(await searchRanks(second, parseRecallQuery('after'), false)).toHaveLength(1);
    expect(await searchRanks(second, parseRecallQuery('encryptedroom'), false)).toHaveLength(1);
    const keys = await keywordKeysOnDisk(db);
    expect(JSON.stringify(keys)).not.toContain(encrypted);
  } finally {
    second.stop();
  }
});

it.each(['listed', 'pre-v7'] as const)(
  'restores a metadata-only caption in downloaded search after a %s redaction',
  async (schema) => {
    const session = `persistent-caption-redaction-${schema}`;
    const id = '$image';
    const editId = '$remove-caption';
    const caption = 'kingfisher beside the inlet';
    const media = { msgtype: 'm.image', filename: 'photo.png', url: 'mxc://example.test/photo' };
    const edit = {
      ...replacement(quiet, editId, id, media.filename),
      content: {
        ...media,
        body: `* ${media.filename}`,
        'm.new_content': { ...media, body: media.filename },
        'm.relates_to': { rel_type: 'm.replace', event_id: id },
      },
    };
    const root = {
      ...raw(quiet, id, caption),
      content: { ...media, body: caption },
      unsigned: { 'm.relations': { 'm.replace': edit } },
    };
    const metaKey = buildMetaKey(quiet, id);
    const {
      mx,
      rooms: [room],
    } = fakeClient([quiet]);
    if (schema === 'pre-v7') {
      // The v6 root lives in metadata without an embedded-owner store.
      const old = indexedDB.open(getCacheStoreDbName(session), 6);
      old.onupgradeneeded = () => {
        old.result.createObjectStore(META_STORE, { keyPath: 'metaKey' }).put({
          metaKey,
          roomId: quiet,
          scope: id,
          rootEvent: root,
          updatedAt: 1,
        } satisfies CachedMetaRecord);
      };
      (await requestResult(old)).close();
    } else {
      const saved = source.persistThreadEventCacheSnapshotCommitted({
        sessionId: session,
        room: room!,
        threadId: id,
        events: [],
        rootEvent: new MatrixEvent(root),
      });
      expect(await saved.write).toBe(true);
    }

    setRecallSettings(session, { mode: 'keywords' });
    const consent = () => recallKeywordConsent(session);
    const current = () => !!consent();
    const restart = (client: typeof mx) =>
      startRecallHistory(client, session, vi.fn(), vi.fn(), vi.fn(), undefined, {
        current,
        persisted: consent,
      });
    const query = parseRecallQuery('kingfisher');
    const first = restart(mx);
    let second: ReturnType<typeof restart> | undefined;
    try {
      await settled(first);
      expect(await searchRanks(first, query, false)).toEqual([]);
      first.stop();

      const disk = (await store.openRecallKeywordHistory(session, current, consent))!;
      const [manifest, pending] = await disk.roomWork(quiet, 10);
      expect(manifest).toMatchObject({ count: 0, cursor: null });
      expect(pending).toEqual([]);
      const db = (await openCacheStore(session))!;
      const txn = db.transaction([EVENTS_STORE, EMBEDDED_EVENTS_STORE]);
      const rows = txn.objectStore(EVENTS_STORE).index(EVENTS_BY_ROOM_EVENT_INDEX);
      const embeds = txn.objectStore(EMBEDDED_EVENTS_STORE);
      const [rootRow, editRow, oldRows, owners] = await Promise.all([
        requestResult(rows.getKey([quiet, id])),
        requestResult(rows.getKey([quiet, editId])),
        requestResult(embeds.get(PRE_V7_ROWS_KEY)),
        requestResult(embeds.getAllKeys(buildEmbeddedEventOwnersRange(quiet, editId))),
      ]);
      expect(rootRow).toBeUndefined();
      expect(editRow).toBeUndefined();
      expect(oldRows).toBe(schema === 'pre-v7' ? 1 : undefined);
      expect(owners).toEqual(
        schema === 'listed' ? [[quiet, editId, EMBED_OWNER_META, metaKey]] : []
      );
      const cachedRoot = async () =>
        (await source.loadLatestCachedThreadEvents(session, quiet, id, 10)).rootEvent;
      expect(await cachedRoot()).toMatchObject({ unsigned: root.unsigned });

      expect(
        await saveRoomEventsToCacheCommitted(session, quiet, [
          {
            ...raw(quiet, '$redaction', ''),
            origin_server_ts: 4,
            type: 'm.room.redaction',
            redacts: editId,
            content: {},
          },
        ])
      ).toBe(true);
      const restored = await cachedRoot();
      expect(restored?.content?.body).toBe(caption);
      expect(restored?.unsigned?.['m.relations']).toBeUndefined();
      const listed = await requestResult(
        db
          .transaction(EMBEDDED_EVENTS_STORE)
          .objectStore(EMBEDDED_EVENTS_STORE)
          .get(buildRoomEmbedsListedKey(quiet))
      );
      expect(listed).toBe(schema === 'pre-v7' ? 1 : undefined);
      const [, dirty] = await disk.roomWork(quiet, 10);
      expect.soft(dirty).toContainEqual({ id });

      second = restart(fakeClient([quiet]).mx);
      await settled(second);
      const key = recallTargetKey('message', quiet, id);
      expect(await searchRanks(second, query, false)).toMatchObject([{ key }]);
      expect((await second.resolve([key])).get(key)).toMatchObject({
        text: caption,
        sourceIds: [id],
      });
      expect(second.entries.size).toBe(0);
    } finally {
      second?.stop();
      first.stop();
      clearRecallSettings(session);
      await deleteCacheStoreDb(session);
    }
  }
);

it.each([
  ['listed', 'notice'],
  ['listed', 'edit'],
  ['pre-v7', 'notice'],
  ['pre-v7', 'edit'],
] as const)(
  'restores a downloaded title after a %s scrub of a hint-only %s',
  async (schema, kind) => {
    const session = `persistent-title-redaction-${schema}-${kind}`;
    const root = raw(quiet, '$root', 'root content');
    const older = '$older';
    const newer = '$newer';
    const edit = '$edit';
    const key = recallTargetKey('title', quiet, root.event_id);
    const type = 'io.mindroom.thread_summary';
    const summary = (text: string) => ({ version: 1, summary: text });
    const titleContent = (text: string) => ({
      msgtype: 'm.notice',
      body: text,
      [type]: summary(text),
    });
    const notice = (id: string, text: string, ts: number) => ({
      ...raw(quiet, id, text),
      origin_server_ts: ts,
      content: {
        ...titleContent(text),
        'm.relates_to': { rel_type: 'm.thread', event_id: root.event_id },
      },
    });
    const query = parseRecallQuery('kingfisher');
    const {
      mx,
      rooms: [room],
    } = fakeClient([quiet]);
    const removed = kind === 'notice' ? newer : edit;
    let history: ReturnType<typeof start> | undefined;
    let stopTitles: (() => void) | undefined;
    try {
      if (schema === 'pre-v7') {
        const legacy = indexedDB.open(getCacheStoreDbName(session), 6);
        legacy.onupgradeneeded = () =>
          legacy.result.createObjectStore(META_STORE, { keyPath: 'metaKey' });
        (await requestResult(legacy)).close();
      }
      expect(
        await saveThreadEventsToCacheCommitted(
          session,
          quiet,
          root.event_id,
          [notice(older, 'Kingfisher inlet', 2)],
          root
        )
      ).toBe(true);
      setRecallSettings(session, { mode: 'keywords' });
      const consent = () => recallKeywordConsent(session);
      const current = () => !!consent();
      const restart = () => {
        const offline = fakeClient([quiet]).mx;
        vi.spyOn(offline, 'getSyncState').mockReturnValue(SyncState.Reconnecting);
        return startRecallHistory(offline, session, vi.fn(), vi.fn(), vi.fn(), undefined, {
          current,
          persisted: consent,
        });
      };
      history = restart();
      await settled(history);
      expect(await searchRanks(history, query, true)).toMatchObject([{ key }]);
      history.stop();

      if (kind === 'notice') {
        // The normal state producer knows B's ID without downloading its notice.
        room!.currentState.setStateEvents([
          new MatrixEvent({
            ...raw(quiet, '$title-state', ''),
            type,
            state_key: root.event_id,
            origin_server_ts: 5,
            content: { ...summary('New heading'), event_id: newer },
          }),
        ]);
      }
      stopTitles = keepThreadTitles(mx, session);
      if (kind === 'edit') {
        // A detached, edited notice announces the revision to the title watcher, not the event cache.
        const map = mx.getEventMapper({ decrypt: false });
        map(notice(newer, 'New heading', 4)).makeReplaced(
          map({
            ...replacement(quiet, edit, newer, 'Edited heading'),
            origin_server_ts: 5,
            content: {
              ...titleContent('* Edited heading'),
              'm.new_content': titleContent('Edited heading'),
              'm.relates_to': { rel_type: 'm.replace', event_id: newer },
            },
          })
        );
      }
      const disk = (await store.openRecallKeywordHistory(session, current, consent))!;
      const hints = () => disk.titleHints(quiet, [root.event_id]);
      await vi.waitFor(async () =>
        expect((await hints()).get(root.event_id)).toMatchObject(
          kind === 'notice'
            ? { eventId: newer, summaryText: 'New heading' }
            : { eventId: newer, replacingEventId: edit, summaryText: 'Edited heading' }
        )
      );
      expect(
        await source.loadCachedEventsAcrossRoomScopes(session, quiet, [newer, edit], 'background')
      ).toEqual(new Map());
      stopTitles();
      clearThreadSummarySharedState(session);

      history = restart();
      await settled(history);
      expect(await searchRanks(history, query, true)).toEqual([]);
      expect(await searchRanks(history, parseRecallQuery('heading'), true)).toEqual([]);
      const [basis, pending] = await disk.roomWork(quiet, 10);
      expect(basis).toMatchObject({ cursor: null, titles: 0 });
      expect(pending).toEqual([]);
      history.stop();

      expect(
        await saveRoomEventsToCacheCommitted(session, quiet, [
          {
            ...raw(quiet, '$redaction', ''),
            origin_server_ts: 6,
            type: 'm.room.redaction',
            redacts: removed,
            content: {},
          },
        ])
      ).toBe(true);
      expect(await hints()).toEqual(new Map());
      const db = (await openCacheStore(session))!;
      expect(
        await requestResult(
          db
            .transaction(EMBEDDED_EVENTS_STORE)
            .objectStore(EMBEDDED_EVENTS_STORE)
            .get(buildRoomEmbedsListedKey(quiet))
        )
      ).toBe(schema === 'pre-v7' ? 1 : undefined);
      const [, dirty] = await disk.roomWork(quiet, 10);
      expect.soft(dirty.map(({ id }) => id)).toContain(root.event_id);

      history = restart();
      await settled(history);
      expect(await searchRanks(history, query, true)).toMatchObject([{ key }]);
      expect((await history.resolve([key])).get(key)).toMatchObject({
        text: 'Kingfisher inlet',
        sourceIds: [root.event_id, older],
      });
      expect(history.entries.size).toBe(0);
    } finally {
      history?.stop();
      stopTitles?.();
      clearThreadSummarySharedState(session);
      clearRecallSettings(session);
      await deleteCacheStoreDb(session);
    }
  }
);

it('closes its dedicated cache handle on versionchange without blocking account deletion', async () => {
  const session = 'persistent-history-worker-delete';
  const storage = (await store.openRecallKeywordHistory(session))!;
  const worker = createRecallWorkHandler();
  expect(await worker.run({ action: 'storage', name: storage.name, gate: storage.gate })).toEqual(
    {}
  );
  await deleteCacheStoreDb(session);
  expect(
    await worker.run({ action: 'search', query: parseRecallQuery('old'), titlesOnly: false })
  ).toEqual({ ranks: [], stamps: new Map(), unavailable: true });
});

it('keeps unknown rooms searchable in RAM and falls back when optional storage cannot open', async () => {
  const session = 'persistent-history-fallback';
  await Promise.all([
    saveRoomEventsToCacheCommitted(session, quiet, [
      raw(quiet, '$confirmed', 'recognized history'),
    ]),
    saveRoomEventsToCacheCommitted(session, active, [
      raw(active, '$unknown', 'unconfirmed history'),
    ]),
  ]);
  const fixture = () => {
    const client = fakeClient([quiet, active]);
    client.rooms[1]!.currentState = new Room(active, client.mx, viewer).currentState;
    return client.mx;
  };
  const first = start(fixture(), session);
  try {
    await settled(first);
    expect(await searchRanks(first, parseRecallQuery('history'), false)).toHaveLength(2);
    expect([...first.entries.keys()]).toEqual([recallTargetKey('message', active, '$unknown')]);
    const known = recallTargetKey('message', quiet, '$confirmed');
    const unknown = recallTargetKey('message', active, '$unknown');
    const rows = await first.resolve([known, unknown]);
    expect(first.current(rows.get(unknown)!)).toBe(true);
    expect(await first.evidence(rows.get(unknown)!)).toBeUndefined();
    expect(await first.evidence(rows.get(known)!)).toBeDefined();
    expect(first.semanticCurrent(rows.get(unknown)!)).toBe(false);
    expect(first.semanticCurrent(rows.get(known)!)).toBe(true);
    expect(first.semanticRooms()).toEqual([quiet]);
    const db = (await openCacheStore(session))!;
    const keys = await keywordKeysOnDisk(db);
    expect(JSON.stringify(keys)).not.toContain(active);
  } finally {
    first.stop();
  }
  vi.spyOn(store, 'openRecallKeywordHistory').mockRejectedValue(
    new DOMException('Disabled', 'InvalidStateError')
  );
  const second = start(fixture(), session);
  try {
    await settled(second);
    expect(await searchRanks(second, parseRecallQuery('history'), false)).toHaveLength(2);
    expect(second.entries.size).toBe(2);
  } finally {
    second.stop();
  }
});

it.each(['unavailable cache', 'read-only cache', 'worker fallback'] as const)(
  'releases processed SDK events while preserving live RAM search (%s)',
  async (mode) => {
    const session = `ram-event-release-${mode}`;
    const {
      mx,
      rooms: [room],
    } = fakeClient([quiet]);
    const sdk = room!;
    const original = raw(quiet, '$original', 'archived tern');
    const live = raw(quiet, '$live', 'live ibis');
    const detached = replacement(quiet, '$detached', original.event_id, 'detached egret');
    if (mode === 'unavailable cache') {
      vi.stubGlobal('indexedDB', undefined);
      await sdk.addLiveEvents([new MatrixEvent(original)], { addToState: false });
    } else {
      await saveRoomEventsToCacheCommitted(session, quiet, [original]);
    }
    if (mode === 'read-only cache') {
      // Refuse the startup lease through the real gate and keep reading the source cache.
      await setKeywordEnabled((await openCacheStore(session))!, false);
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      vi.spyOn(console, 'error').mockImplementation(() => {});
      reportCacheWriteError('fixture', new DOMException('Full', 'QuotaExceededError'));
    }
    const stopSyncedEdits = keepSyncedEdits(mx);
    const history = start(mx, session);
    const ranks = (query: string) => searchRanks(history, parseRecallQuery(query), false);
    try {
      await vi.waitFor(() => expect(history.coverage().warming).toBe(false));
      expect(await ranks('tern')).toHaveLength(1);
      const placed = new MatrixEvent(live);
      await sdk.addLiveEvents([placed], { addToState: false });
      mx.emit(ClientEvent.Event, placed);
      mx.emit(ClientEvent.Event, new MatrixEvent(detached));
      expect(sdk.findEventById(detached.event_id)).toBeUndefined();
      await vi.waitFor(async () => {
        expect(await ranks('ibis')).toHaveLength(1);
        expect(await ranks('egret')).toHaveLength(1);
      });
      if (mode === 'worker fallback') {
        await history.worker.send({ action: 'storage' });
        await saveRoomEventsToCacheCommitted(session, quiet, [
          raw(quiet, '$next', 'downloaded crane'),
        ]);
        await vi.waitFor(() =>
          expect(history.coverage()).toMatchObject({ warming: false, limited: true })
        );
        expect(await ranks('egret')).toHaveLength(1);
        expect(await ranks('crane')).toHaveLength(1);
      }
      expect(await ranks('ibis')).toHaveLength(1);
      expect(sdk.removeEvent(live.event_id)).toBe(true);
      expect(sdk.findEventById(live.event_id)).toBeUndefined();
      // The SDK can announce a detached edit after pruning its original from the timeline.
      mx.emit(
        ClientEvent.Event,
        new MatrixEvent(replacement(quiet, '$off-page', live.event_id, 'unbacked curlew'))
      );
      // A later SDK arrival proves projection ran, rather than just synchronous invalidation.
      const next = new MatrixEvent(raw(quiet, '$visible', 'live heron'));
      await sdk.addLiveEvents([next], { addToState: false });
      mx.emit(ClientEvent.Event, next);
      await vi.waitFor(async () => expect(await ranks('heron')).toHaveLength(1));
      expect(await ranks('curlew')).toEqual([]);
      expect(await ranks('ibis')).toEqual([]);
      expect(history.coverage().passages).toBe(mode === 'worker fallback' ? 3 : 2);
      expect(await ranks(mode === 'worker fallback' ? 'crane' : 'egret')).toHaveLength(1);
    } finally {
      history.stop();
      stopSyncedEdits();
      resetCacheHealthForTesting();
    }
  }
);

it('keeps attached postings after source quota without resurrecting a pruned SDK event', async () => {
  const session = 'attached-source-quota';
  const {
    mx,
    rooms: [room],
  } = fakeClient([quiet]);
  const archived = raw(quiet, '$archive', 'archived albatross');
  const live = raw(quiet, '$live', 'live ibis');
  const detached = replacement(quiet, '$detached', archived.event_id, 'detached egret');
  await saveRoomEventsToCacheCommitted(session, quiet, [archived]);
  const stopSyncedEdits = keepSyncedEdits(mx);
  const history = start(mx, session);
  const ranks = (query: string) => searchRanks(history, parseRecallQuery(query), false);
  const place = async (row: typeof live) => {
    const event = new MatrixEvent(row);
    await room!.addLiveEvents([event], { addToState: false });
    mx.emit(ClientEvent.Event, event);
  };
  try {
    await settled(history);
    const archivedKey = recallTargetKey('message', quiet, archived.event_id);
    expect(await ranks('albatross')).toMatchObject([{ key: archivedKey }]);
    expect(history.entries.size).toBe(0);
    const replay = vi.spyOn(store.RecallKeywordHistoryAccess.prototype, 'sourcePage');
    const archiveReplay = vi.spyOn(source, 'loadRoomOfflineEventBatch');
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    reportCacheWriteError('fixture', new DOMException('Full', 'QuotaExceededError'));
    expect(await saveRoomEventsToCacheCommitted(session, quiet, [live])).toBe(false);
    await place(live);
    mx.emit(ClientEvent.Event, new MatrixEvent(detached));
    expect(room!.findEventById(detached.event_id)).toBeUndefined();
    await vi.waitFor(async () => {
      expect(await ranks('ibis')).toHaveLength(1);
      expect(await ranks('egret')).toMatchObject([{ key: archivedKey }]);
    });

    expect(room!.removeEvent(live.event_id)).toBe(true);
    expect(room!.findEventById(live.event_id)).toBeUndefined();
    mx.emit(
      ClientEvent.Event,
      new MatrixEvent(replacement(quiet, '$late', live.event_id, 'unbacked curlew'))
    );
    await place(raw(quiet, '$visible', 'live heron'));
    await vi.waitFor(async () => expect(await ranks('heron')).toHaveLength(1));
    expect(await ranks('curlew')).toEqual([]);
    expect(await ranks('ibis')).toEqual([]);
    expect(await ranks('egret')).toMatchObject([{ key: archivedKey }]);
    expect(await ranks('albatross')).toEqual([]);
    expect(replay).not.toHaveBeenCalled();
    expect(archiveReplay).not.toHaveBeenCalled();
  } finally {
    history.stop();
    stopSyncedEdits();
    resetCacheHealthForTesting();
  }
});

it.each(['exact', 'wrong wire'] as const)(
  'keeps an applied unopened-thread revision searchable only with exact evidence (%s)',
  async (wire) => {
    const session = `attached-applied-edit-${wire}`;
    const {
      mx,
      rooms: [room],
    } = fakeClient([quiet]);
    const archived = raw(quiet, '$archive', 'archived albatross');
    const root = new MatrixEvent(raw(quiet, '$root', 'thread root'));
    const reply = new MatrixEvent({
      ...raw(quiet, '$reply', 'original ibis'),
      content: {
        msgtype: 'm.text',
        body: 'original ibis',
        'm.relates_to': { rel_type: 'm.thread', event_id: root.getId()! },
      },
    });
    const edit = new MatrixEvent(replacement(quiet, '$applied', reply.getId()!, 'applied egret'));
    const crossSender = new MatrixEvent({
      ...replacement(quiet, '$cross-sender', reply.getId()!, 'cross sender curlew'),
      sender: viewer,
      origin_server_ts: edit.getTs() + 1,
    });
    const key = recallTargetKey('message', quiet, reply.getId()!);
    await saveRoomEventsToCacheCommitted(session, quiet, [archived]);
    const support = Thread.hasServerSideSupport;
    vi.spyOn(mx, 'supportsThreads').mockReturnValue(true);
    Thread.hasServerSideSupport = FeatureSupport.Stable;
    const stopSyncedEdits = keepSyncedEdits(mx);
    const stopWatchingThreads = keepUnopenedThreadEditsShown(mx);
    const history = start(mx, session);
    const ranks = (query: string) => searchRanks(history, parseRecallQuery(query), false);
    const deliver = (event: MatrixEvent) => {
      room!.processThreadedEvents([event], false);
      mx.emit(ClientEvent.Event, event);
    };
    try {
      await settled(history);
      expect(await ranks('albatross')).toHaveLength(1);
      expect(history.entries.size).toBe(0);
      const replay = vi.spyOn(store.RecallKeywordHistoryAccess.prototype, 'sourcePage');
      const archiveReplay = vi.spyOn(source, 'loadRoomOfflineEventBatch');
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      vi.spyOn(console, 'error').mockImplementation(() => {});
      reportCacheWriteError('fixture', new DOMException('Full', 'QuotaExceededError'));
      expect(await saveRoomEventsToCacheCommitted(session, quiet, [reply.event])).toBe(false);
      await room!.addLiveEvents([root], { addToState: false });
      deliver(reply);
      const thread = room!.getThread(root.getId()!)!;
      expect(thread.initialEventsFetched).toBe(false);
      expect(room!.findEventById(reply.getId()!)).toBe(reply);
      await vi.waitFor(async () => expect(await ranks('ibis')).toMatchObject([{ key }]));

      deliver(edit);
      await vi.waitFor(() => expect(reply.replacingEvent()).toBe(edit));
      expect(room!.findEventById(edit.getId()!)).toBeUndefined();
      expect(getSyncedEdit(reply.getId()!, mx)).toBe(edit);
      await vi.waitFor(async () => expect(await ranks('egret')).toMatchObject([{ key }]));
      expect(await ranks('ibis')).toEqual([]);

      // A same-ID, same-timestamp applied copy cannot vouch for different wire content.
      const applied =
        wire === 'exact'
          ? edit
          : new MatrixEvent(replacement(quiet, edit.getId()!, reply.getId()!, 'wrong sparrow'));
      if (applied !== edit) reply.makeReplaced(applied);
      const visible = new MatrixEvent(raw(quiet, '$visible', 'live heron'));
      await room!.addLiveEvents([visible], { addToState: false });
      // The newer cross-sender replacement changes the synced lookup, but not the displayed reply.
      deliver(crossSender);
      mx.emit(ClientEvent.Event, visible);
      expect(getSyncedEdit(reply.getId()!, mx)).toBe(crossSender);
      // A control in the same batch waits for reprojection, not just the immediate invalidation.
      await vi.waitFor(async () => expect(await ranks('heron')).toHaveLength(1));
      expect(reply.replacingEvent()).toBe(applied);
      expect(room!.findEventById(edit.getId()!)).toBeUndefined();
      if (wire === 'exact') expect(await ranks('egret')).toMatchObject([{ key }]);
      else expect(await ranks('egret')).toEqual([]);
      expect(await ranks('sparrow')).toEqual([]);
      expect(await ranks('curlew')).toEqual([]);
      expect(await ranks('ibis')).toEqual([]);
      expect(await ranks('albatross')).toHaveLength(1);
      expect(thread.initialEventsFetched).toBe(false);
      expect(replay).not.toHaveBeenCalled();
      expect(archiveReplay).not.toHaveBeenCalled();
    } finally {
      history.stop();
      stopWatchingThreads();
      stopSyncedEdits();
      Thread.hasServerSideSupport = support;
      resetCacheHealthForTesting();
    }
  }
);

const unopenedThread = () => {
  const {
    mx,
    rooms: [room],
  } = fakeClient([quiet]);
  const root = new MatrixEvent(raw(quiet, '$root', 'thread root'));
  const threadRelation = { rel_type: 'm.thread', event_id: root.getId()! };
  const reply = new MatrixEvent({
    ...raw(quiet, '$reply', 'original ibis'),
    content: { msgtype: 'm.text', body: 'original ibis', 'm.relates_to': threadRelation },
  });
  const edit = new MatrixEvent(replacement(quiet, '$edit', reply.getId()!, 'revised egret'));
  const deliver = (event: MatrixEvent) => {
    room!.processThreadedEvents([event], false);
    mx.emit(ClientEvent.Event, event);
  };
  const watch = () => {
    const support = Thread.hasServerSideSupport;
    vi.spyOn(mx, 'supportsThreads').mockReturnValue(true);
    Thread.hasServerSideSupport = FeatureSupport.Stable;
    const stopSyncedEdits = keepSyncedEdits(mx);
    const stopWatchingThreads = keepUnopenedThreadEditsShown(mx);
    return () => {
      stopWatchingThreads();
      stopSyncedEdits();
      Thread.hasServerSideSupport = support;
    };
  };
  return { mx, room: room!, root, reply, edit, threadRelation, deliver, watch };
};

it.each(['unsaved', 'already saved', 'other client'] as const)(
  'reopens clean postings after an unopened-thread edit arrives before Recall (%s)',
  async (mode) => {
    const session = `persistent-keyword-premount-${mode}`;
    const { mx, room, root, reply, edit, deliver, watch } = unopenedThread();
    const rootId = root.getId()!;
    const replyId = reply.getId()!;
    const editId = edit.getId()!;
    const key = recallTargetKey('message', quiet, replyId);
    const saved = mode === 'already saved';
    expect(
      await saveThreadEventsToCacheCommitted(session, quiet, rootId, [
        reply.event,
        ...(saved ? [edit.event] : []),
      ])
    ).toBe(true);
    await seedHistory(fakeClient([quiet]).mx, session);
    const disk = (await store.openRecallKeywordHistory(session))!;
    const clean = await disk.roomWork(quiet, DISK_PAGE);
    expect(clean).toMatchObject([{ cursor: null, count: 1 }, []]);
    const db = (await openCacheStore(session))!;
    const durableDocs = () =>
      requestResult(db.transaction(KEYWORD_DOCS).objectStore(KEYWORD_DOCS).getAll());
    const cleanDocs = await durableDocs();

    const stopWatching = watch();
    let history: ReturnType<typeof start> | undefined;
    try {
      // The unopened thread's root is off the latest page and its reply never enters that page.
      const recent = Array.from(
        { length: 200 },
        (_, i) =>
          new MatrixEvent({
            ...raw(quiet, `$recent-${i}`, ''),
            type: EventType.RoomTopic,
            state_key: '',
            content: { topic: 'Recent room state' },
          })
      );
      await room.addLiveEvents([root, ...recent], { addToState: false });
      deliver(reply);
      deliver(edit);
      if (!saved) {
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        vi.spyOn(console, 'error').mockImplementation(() => {});
        reportCacheWriteError('fixture', new DOMException('Full', 'QuotaExceededError'));
        expect(await saveThreadEventsToCacheCommitted(session, quiet, rootId, [edit.event])).toBe(
          false
        );
        resetCacheHealthForTesting();
      }
      await vi.waitFor(() => expect(reply.replacingEvent()).toBe(edit));
      expect(room.getThread(rootId)?.initialEventsFetched).toBe(false);
      expect(room.findEventById(editId)).toBeUndefined();
      expect(room.getLiveTimeline().getEvents().slice(-200)).not.toContain(reply);
      expect(room.getLiveTimeline().getEvents().slice(-200)).not.toContain(root);
      expect(getSyncedEdit(replyId, mx)).toBe(edit);

      const replay = vi.spyOn(store.RecallKeywordHistoryAccess.prototype, 'sourcePage');
      const archive = vi.spyOn(source, 'loadRoomOfflineEventBatch');
      const read = vi.spyOn(source, 'loadCachedEventsAcrossRoomScopes');
      const client = mode === 'other client' ? fakeClient([quiet]).mx : mx;
      const reopened = (history = start(client, session));
      await settled(reopened);
      const revised = mode !== 'other client';
      expect
        .soft(await searchRanks(reopened, parseRecallQuery('ibis'), false))
        .toMatchObject(revised ? [] : [{ key }]);
      expect
        .soft(await searchRanks(reopened, parseRecallQuery('egret'), false))
        .toMatchObject(revised ? [{ key }] : []);
      expect(replay).not.toHaveBeenCalled();
      expect(archive).not.toHaveBeenCalled();
      if (mode === 'unsaved') {
        expect.soft(reopened.entries.get(key)).toMatchObject({ text: 'revised egret' });
        const { receipts } = await disk.reconcileSources(quiet, [replyId, editId], []);
        expect(receipts.has(editId)).toBe(false);
        expect(receipts.get(replyId)?.bundle).toBeUndefined();
      } else {
        expect(reopened.entries.size).toBe(0);
        expect(read).not.toHaveBeenCalled();
      }
      expect(await disk.roomWork(quiet, DISK_PAGE)).toEqual(clean);
      expect(await durableDocs()).toEqual(cleanDocs);
      if (mode === 'unsaved') {
        // After pruning, a newer wrong-sender edit can displace the only readable revision.
        room.getThread(rootId)!.getUnfilteredTimelineSet().removeEvent(replyId);
        expect(room.findEventById(replyId)).toBeUndefined();
        const foreign = new MatrixEvent({
          ...replacement(quiet, '$foreign', replyId, 'foreign curlew'),
          sender: viewer,
          origin_server_ts: edit.getTs() + 1,
        });
        deliver(foreign);
        expect(getSyncedEdit(replyId, mx)).toBe(foreign);
        const control = new MatrixEvent(raw(quiet, '$control', 'live heron'));
        await room.addLiveEvents([control], { addToState: false });
        mx.emit(ClientEvent.Event, control);
        await vi.waitFor(async () => {
          expect(await searchRanks(reopened, parseRecallQuery('heron'), false)).toHaveLength(1);
        });
        expect(await searchRanks(reopened, parseRecallQuery('ibis'), false)).toEqual([]);
        expect(await searchRanks(reopened, parseRecallQuery('curlew'), false)).toEqual([]);
      }
    } finally {
      history?.stop();
      stopWatching();
      resetCacheHealthForTesting();
    }
  }
);

it.each(['power levels', 'changed trust', 'ignored users'] as const)(
  'preserves an unopened-thread edit across a room refresh (%s)',
  async (mode) => {
    const session = `persistent-keyword-overlay-refresh-${mode}`;
    const { mx, room, root, reply, edit, threadRelation, deliver, watch } = unopenedThread();
    const agent = '@helper:example.test';
    const control = new MatrixEvent({
      ...raw(quiet, '$control', 'scheduled curlew'),
      sender: agent,
      content: {
        msgtype: 'm.text',
        body: 'scheduled curlew',
        'm.relates_to': threadRelation,
        'io.mindroom.silent_scheduled': true,
      },
    });
    const key = recallTargetKey('message', quiet, reply.getId()!);
    await saveRoomEventsToCacheCommitted(session, quiet, [
      raw(quiet, '$archive', 'archived albatross'),
    ]);
    await saveThreadEventsToCacheCommitted(session, quiet, root.getId()!, [reply.event]);
    installEventContentGuard();
    mx.reEmitter.reEmit(room, [RoomStateEvent.Events]);
    const stopTrust = registerTrustClient(mx);
    const stopWatching = watch();
    const history = start(mx, session);
    const ranks = (query: string) => searchRanks(history, parseRecallQuery(query), false);
    try {
      await settled(history);
      expect(await ranks('ibis')).toMatchObject([{ key }]);
      expect(history.entries.size).toBe(0);
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      vi.spyOn(console, 'error').mockImplementation(() => {});
      reportCacheWriteError('fixture', new DOMException('Full', 'QuotaExceededError'));
      expect(
        await saveThreadEventsToCacheCommitted(session, quiet, root.getId()!, [edit.event])
      ).toBe(false);
      await room.addLiveEvents([root], { addToState: false });
      deliver(reply);
      if (mode !== 'power levels') deliver(control);
      deliver(edit);
      const thread = room.getThread(root.getId()!)!;
      await vi.waitFor(() => expect(reply.replacingEvent()).toBe(edit));
      expect(room.findEventById(reply.getId()!)).toBe(reply);
      expect(room.findEventById(edit.getId()!)).toBeUndefined();
      expect(getSyncedEdit(reply.getId()!, mx)).toBe(edit);
      expect(room.getLiveTimeline().getEvents()).not.toContain(reply);
      await vi.waitFor(async () => {
        expect(await ranks('egret')).toMatchObject([{ key }]);
        if (mode !== 'power levels') expect(await ranks('curlew')).toHaveLength(1);
      });
      expect(await ranks('ibis')).toEqual([]);

      const replay = vi.spyOn(store.RecallKeywordHistoryAccess.prototype, 'sourcePage');
      const archiveReplay = vi.spyOn(source, 'loadRoomOfflineEventBatch');
      const reads = vi.spyOn(source, 'loadCachedEventsAcrossRoomScopes');
      if (mode === 'power levels') {
        room.currentState.setStateEvents([
          new MatrixEvent({
            ...raw(quiet, '$power', ''),
            type: EventType.RoomPowerLevels,
            sender: viewer,
            state_key: '',
            content: { users: { [viewer]: 100 } },
          }),
        ]);
      } else if (mode === 'changed trust') {
        setKnownMindroomAgents(viewer, new Set([agent]));
      } else {
        // A new ignored-list signature requires the existing durable rebuild; the edit still was not saved.
        resetCacheHealthForTesting();
        const account = new MatrixEvent({
          type: EventType.IgnoredUserList,
          content: { ignored_users: { [agent]: {} } },
        });
        mx.store.storeAccountDataEvents([account]);
        mx.emit(ClientEvent.AccountData, account);
      }
      await settled(history);
      expect(await ranks('ibis')).toEqual([]);
      expect(await ranks('egret')).toMatchObject([{ key }]);
      if (mode !== 'power levels') expect(await ranks('curlew')).toEqual([]);
      expect(await ranks('albatross')).toHaveLength(1);
      expect(thread.initialEventsFetched).toBe(false);
      if (mode !== 'ignored users') {
        expect(replay).not.toHaveBeenCalled();
        expect(reads.mock.calls.flatMap(([, , ids]) => ids)).not.toContain('$archive');
        expect(reads.mock.calls.flatMap(([, , ids]) => ids)).not.toContain('$root');
      }
      expect(archiveReplay).not.toHaveBeenCalled();
    } finally {
      history.stop();
      stopWatching();
      stopTrust();
      resetCacheHealthForTesting();
    }
  }
);

it('keeps a detached revision masked after RAM eviction and accepts only its exact receipt', async () => {
  const session = 'attached-evicted-revision';
  const {
    mx,
    rooms: [room],
  } = fakeClient([quiet]);
  const original = raw(quiet, '$original', 'older albatross');
  const other = raw(quiet, '$other', 'unchanged pelican');
  const edit = replacement(quiet, '$detached', original.event_id, 'revised egret');
  const key = recallTargetKey('message', quiet, original.event_id);
  await saveRoomEventsToCacheCommitted(session, quiet, [original, other]);
  const history = start(mx, session);
  const ranks = (query: string) => searchRanks(history, parseRecallQuery(query), false);
  try {
    await settled(history);
    expect(await ranks('albatross')).toMatchObject([{ key }]);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    reportCacheWriteError('fixture', new DOMException('Full', 'QuotaExceededError'));
    mx.emit(ClientEvent.Event, new MatrixEvent(edit));
    await vi.waitFor(async () => expect(await ranks('egret')).toMatchObject([{ key }]));
    expect(await ranks('albatross')).toEqual([]);

    // Exercise actual RAM eviction, not a mock response asserting a made-up admission.
    const update = index.RecallIndex.prototype.update;
    const budget = vi.spyOn(index.RecallIndex.prototype, 'update').mockImplementation(function (
      this: index.RecallIndex,
      puts
    ) {
      return update.call(this, puts, 245);
    });
    const filler = new MatrixEvent({
      ...raw(quiet, '$filler', 'live flamingo'),
      origin_server_ts: 10,
    });
    await room!.addLiveEvents([filler], { addToState: false });
    mx.emit(ClientEvent.Event, filler);
    await vi.waitFor(async () => {
      expect(await ranks('flamingo')).toHaveLength(1);
      expect(history.entries.has(key)).toBe(false);
    });
    budget.mockRestore();
    expect(await ranks('albatross')).toEqual([]);
    expect(await ranks('egret')).toEqual([]);

    // The local quota latch is page-scoped. Reset it here to simulate a writable peer.
    // A same-ID, older wire copy must not acknowledge the detached live revision.
    resetCacheHealthForTesting();
    const stale = {
      ...replacement(quiet, edit.event_id, original.event_id, 'stale sparrow'),
      origin_server_ts: edit.origin_server_ts - 1,
    };
    expect(await saveRoomEventsToCacheCommitted(session, quiet, [stale])).toBe(true);
    const db = (await openCacheStore(session))!;
    await vi.waitFor(async () => {
      const rows = await requestResult(
        db.transaction(KEYWORD_DOCS).objectStore(KEYWORD_DOCS).getAll()
      );
      expect(rows).toContainEqual(
        expect.objectContaining({
          entry: expect.objectContaining({ key, revision: edit.event_id }),
        })
      );
    });
    expect(await ranks('albatross')).toEqual([]);
    expect(await ranks('sparrow')).toEqual([]);
    expect(await ranks('egret')).toEqual([]);
    expect(await ranks('pelican')).toHaveLength(1);
    expect(await saveRoomEventsToCacheCommitted(session, quiet, [edit])).toBe(true);
    await vi.waitFor(async () => {
      expect(history.entries.has(key)).toBe(false);
      expect(await ranks('egret')).toMatchObject([{ key }]);
    });
  } finally {
    history.stop();
    resetCacheHealthForTesting();
  }
});

it('hydrates only winners and their context, including a downloaded meta-only thread root', async () => {
  const session = 'persistent-title-context';
  const root = raw(quiet, '$root', 'root content');
  const relation = { 'm.relates_to': { rel_type: 'm.thread', event_id: '$root' } };
  const reply = {
    ...raw(quiet, '$reply', 'reply evidence'),
    content: { msgtype: 'm.text', body: 'reply evidence', ...relation },
  };
  const summary = (text: string) => ({
    msgtype: 'm.notice',
    body: text,
    'io.mindroom.thread_summary': { version: 1, summary: text },
  });
  const notice = {
    ...raw(quiet, '$title', 'original heading'),
    content: { ...summary('original heading'), ...relation },
  };
  expect(
    await saveThreadEventsToCacheCommitted(session, quiet, '$root', [reply, notice], root)
  ).toBe(true);
  await seedHistory(fakeClient([quiet]).mx, session);
  const second = start(fakeClient([quiet]).mx, session);
  try {
    await settled(second);
    const titleKey = recallTargetKey('title', quiet, '$root');
    expect(await searchRanks(second, parseRecallQuery('heading'), true)).toMatchObject([
      { key: titleKey },
    ]);
    const winners = await searchRanks(second, parseRecallQuery('evidence'), false);
    expect(winners).toHaveLength(1);
    const entries = await second.resolve(
      winners!.map(({ key }) => key),
      true
    );
    expect([...entries.values()].map(({ text }) => text).sort()).toEqual([
      'original heading',
      'reply evidence',
      'root content',
    ]);
    expect(second.entries.size).toBe(0);
    const replace = {
      ...raw(quiet, '$changed', '* corrected heading'),
      origin_server_ts: 3,
      content: {
        msgtype: 'm.notice',
        body: '* corrected heading',
        'm.new_content': summary('corrected heading'),
        'm.relates_to': { rel_type: 'm.replace', event_id: '$title' },
      },
    };
    await saveThreadEventsToCacheCommitted(session, quiet, '$root', [replace]);
    await vi.waitFor(async () =>
      expect(await searchRanks(second, parseRecallQuery('corrected'), true)).toMatchObject([
        { key: titleKey },
      ])
    );
    expect(await searchRanks(second, parseRecallQuery('original'), true)).toEqual([]);
    expect(second.current(entries.get(titleKey)!)).toBe(false);
  } finally {
    second.stop();
  }
});

it('masks a cached revision for an SDK overlay and retires RAM when the edit commits', async () => {
  const session = 'persistent-live-overlay';
  const original = raw(active, '$original', 'before overlay');
  await saveRoomEventsToCacheCommitted(session, active, [original]);
  const {
    mx,
    rooms: [room],
  } = fakeClient([active]);
  await room!.addLiveEvents([new MatrixEvent(original)], { addToState: false });
  const history = start(mx, session);
  try {
    await settled(history);
    expect(history.entries.size).toBe(0);
    const edit = {
      ...raw(active, '$liveedit', '* after overlay'),
      origin_server_ts: 4,
      content: {
        msgtype: 'm.text',
        body: '* after overlay',
        'm.new_content': { msgtype: 'm.text', body: 'after overlay' },
        'm.relates_to': { rel_type: 'm.replace', event_id: '$original' },
      },
    };
    const event = new MatrixEvent(edit);
    await room!.addLiveEvents([event], { addToState: false });
    mx.emit(ClientEvent.Event, event);
    await vi.waitFor(async () =>
      expect(await searchRanks(history, parseRecallQuery('after'), false)).toHaveLength(1)
    );
    expect(await searchRanks(history, parseRecallQuery('before'), false)).toEqual([]);
    expect(history.entries.size).toBe(1);
    const intermediate = {
      ...edit,
      event_id: '$olderedit',
      origin_server_ts: 3,
      content: {
        ...edit.content,
        body: '* intermediate overlay',
        'm.new_content': { msgtype: 'm.text', body: 'intermediate overlay' },
      },
    };
    await saveRoomEventsToCacheCommitted(session, active, [intermediate]);
    const db = (await openCacheStore(session))!;
    await vi.waitFor(async () => {
      const docs = await requestResult(
        db.transaction(KEYWORD_DOCS).objectStore(KEYWORD_DOCS).getAll()
      );
      expect(docs).toMatchObject([{ entry: { text: 'intermediate overlay' } }]);
    });
    expect(await searchRanks(history, parseRecallQuery('intermediate'), false)).toEqual([]);
    const query = parseRecallQuery('after');
    const key = recallTargetKey('message', active, '$original');
    const overlay = history.entries.get(key)!;
    const ranked = await history.search(query, false);
    expect(ranked?.ranks).toHaveLength(1);
    expect(ranked?.stamps.get(key)).toBe(overlay.stamp);

    const send = history.worker.send;
    const unrelated = new MatrixEvent(raw(active, '$unrelated', 'unrelated live body'));
    await room!.addLiveEvents([unrelated], { addToState: false });
    let interrupted = false;
    vi.spyOn(history.worker, 'send').mockImplementation(async (work) => {
      const result = await send(work);
      if (
        work.action === 'commit' &&
        result?.state &&
        work.dirty.includes('$liveedit') &&
        !interrupted
      ) {
        interrupted = true;
        mx.emit(ClientEvent.Event, unrelated);
      }
      return result;
    });
    await saveRoomEventsToCacheCommitted(session, active, [edit]);
    await vi.waitFor(async () => {
      expect(interrupted).toBe(true);
      expect(history.entries.has(key)).toBe(false);
      expect(await history.search(query, false)).toEqual(ranked);
      expect((await history.resolve([key])).get(key)?.stamp).toBe(overlay.stamp);
    });
  } finally {
    history.stop();
  }
});

it.each(['standalone peer', 'folded local', 'folded peer'] as const)(
  'releases live edit masks after a %s repair',
  async (mode) => {
    const folded = mode !== 'standalone peer';
    const peerWins = mode !== 'folded local';
    const session = `persistent-repair-${mode}`;
    const original = raw(active, '$original', 'before revision');
    const reply = {
      ...original,
      content: { ...original.content, 'm.relates_to': { rel_type: 'm.thread', event_id: '$root' } },
    };
    const edit = {
      ...replacement(active, '$edit', original.event_id, 'repaired revision'),
      origin_server_ts: 6,
    };
    const earlier = folded
      ? [
          replacement(active, '$first', original.event_id, 'first fragment'),
          {
            ...replacement(active, '$draft', original.event_id, 'draft fragment'),
            origin_server_ts: 6,
          },
        ]
      : [];
    const key = recallTargetKey('message', active, original.event_id);
    const {
      mx,
      rooms: [room],
    } = fakeClient([active]);
    if (folded) await saveThreadEventsToCacheCommitted(session, active, '$root', [reply]);
    else {
      await saveRoomEventsToCacheCommitted(session, active, [original]);
      await room!.addLiveEvents([new MatrixEvent(original)], { addToState: false });
    }
    const history = start(mx, session);
    let peer: ReturnType<typeof start> | undefined;
    const unblock = deferred<void>();
    try {
      await settled(history);
      const event = new MatrixEvent(edit);
      if (!folded) await room!.addLiveEvents([event], { addToState: false });
      earlier.forEach((row) => mx.emit(ClientEvent.Event, new MatrixEvent(row)));
      mx.emit(ClientEvent.Event, event);
      const query = parseRecallQuery('repaired');
      await vi.waitFor(async () =>
        expect(await searchRanks(history, query, false)).toHaveLength(1)
      );
      expect(history.entries.size).toBe(1);

      const send = history.worker.send;
      let blocked = false;
      let committed = false;
      const workSeen = vi.spyOn(history.worker, 'send').mockImplementation(async (work) => {
        if (peerWins && work.action === 'commit' && !blocked) {
          blocked = true;
          await unblock.promise;
        }
        const result = await send(work);
        if (work.action === 'commit' && result?.admitted?.includes(key)) committed = true;
        return result;
      });
      const writeFolded = async (winner: typeof edit, others = earlier) => {
        const saved = source.persistThreadEventCacheSnapshotCommitted({
          sessionId: session,
          room: room!,
          threadId: '$root',
          events: [
            new MatrixEvent(reply),
            ...[...others, winner].map((row) => new MatrixEvent(row)),
          ],
        });
        expect(saved.rawEvents).toMatchObject([
          {
            event_id: original.event_id,
            unsigned: { 'm.relations': { 'm.replace': winner } },
          },
        ]);
        expect(await saved.write).toBe(true);
      };
      if (!peerWins) {
        // Same ID and rendered text, but this receipt does not prove the live wire revision.
        await writeFolded({ ...edit, origin_server_ts: 5 }, earlier.slice(0, 1));
        await vi.waitFor(() => expect(committed).toBe(true));
        await saveRoomEventsToCacheCommitted(session, active, [raw(active, '$barrier', 'barrier')]);
        await vi.waitFor(async () =>
          expect(await searchRanks(history, parseRecallQuery('barrier'), false)).toHaveLength(1)
        );
        const overlay = history.entries.get(key);
        expect(overlay?.text).toBe('repaired revision');
        expect(await history.evidence(overlay!)).toBeUndefined();
      }
      if (folded) await writeFolded(edit);
      else await saveRoomEventsToCacheCommitted(session, active, [edit]);
      if (peerWins) {
        await vi.waitFor(() => expect(blocked).toBe(true));
        peer = start(fakeClient([active]).mx, session);
        await settled(peer);
        expect(await searchRanks(peer, query, false)).toHaveLength(1);
        unblock.resolve();
      }
      const durable = async () => {
        expect(history.entries.size).toBe(0);
        expect(await searchRanks(history, query, false)).toMatchObject([{ key }]);
        const revised = (await history.resolve([key])).get(key);
        expect(revised).toMatchObject({
          text: 'repaired revision',
          sourceIds: ['$original', '$edit'],
        });
        expect(history.semanticCurrent(revised!)).toBe(true);
        expect(await history.evidence(revised!)).toBeDefined();
      };
      await vi.waitFor(durable);
      if (folded) {
        expect(workSeen.mock.calls).toContainEqual([
          expect.objectContaining({ action: 'commit', dirty: ['$original'] }),
        ]);
      }
      expect(await searchRanks(history, parseRecallQuery('before'), false)).toEqual([]);
      if (folded) {
        const late = replacement(active, '$late', original.event_id, 'late fragment');
        const previous = (await history.resolve([key])).get(key)!;
        mx.emit(ClientEvent.Event, new MatrixEvent(late));
        expect(history.semanticCurrent(previous)).toBe(false);
        await vi.waitFor(durable);
        const newer = { ...late, event_id: '$newer', origin_server_ts: 7 };
        mx.emit(ClientEvent.Event, new MatrixEvent(newer));
        await vi.waitFor(async () => {
          const overlay = history.entries.get(key);
          expect(overlay?.revision).toBe(newer.event_id);
          expect(await history.evidence(overlay!)).toBeUndefined();
        });
      }
    } finally {
      unblock.resolve();
      peer?.stop();
      history.stop();
    }
  }
);

it('reuses clean postings when the SDK replaces a joined Room with the same ID', async () => {
  const session = 'persistent-room-replacement';
  await saveRoomEventsToCacheCommitted(session, quiet, [raw(quiet, '$one', 'retained posting')]);
  const { mx, rooms } = fakeClient([quiet]);
  const history = start(mx, session);
  try {
    await settled(history);
    const before = await searchRanks(history, parseRecallQuery('retained'), false);
    expect(before).toHaveLength(1);
    const scan = vi.spyOn(store.RecallKeywordHistoryAccess.prototype, 'sourcePage');
    const replacement = new Room(quiet, mx, viewer);
    replacement.updateMyMembership(KnownMembership.Join);
    replacement.currentState = rooms[0]!.currentState;
    rooms[0] = replacement;
    mx.emit(ClientEvent.Room, replacement);
    await settled(history);
    expect(await searchRanks(history, parseRecallQuery('retained'), false)).toEqual(before);
    expect(scan).not.toHaveBeenCalled();
  } finally {
    history.stop();
  }
});

it('keeps displayed disk evidence authorized through unrelated hydration', async () => {
  const session = 'persistent-visible-evidence';
  const saved = Array.from({ length: 330 }, (_, i) => raw(quiet, `$${i}`, 'searchable text'));
  await saveRoomEventsToCacheCommitted(session, quiet, saved);
  const history = start(fakeClient([quiet]).mx, session);
  try {
    await settled(history);
    const keys = saved.map(({ event_id }) => recallTargetKey('message', quiet, event_id));
    const displayed = (await history.resolve(keys.slice(0, 1), true)).get(keys[0]!)!;
    for (let i = 1; i < keys.length; i += 100) {
      // eslint-disable-next-line no-await-in-loop
      await history.resolve(keys.slice(i, i + 100));
    }
    expect(history.current(displayed)).toBe(true);
    const scanned = await history.resolve(keys);
    expect(scanned.size).toBe(saved.length);
    await saveRoomEventsToCacheCommitted(session, quiet, [raw(quiet, '$1', 'unrelated change')]);
    expect(history.current(scanned.get(keys[0]!)!)).toBe(false);
    expect(await history.evidence(displayed)).toBeDefined();
    await saveRoomEventsToCacheCommitted(session, quiet, [raw(quiet, '$0', 'changed text')]);
    expect(history.current(displayed)).toBe(false);
  } finally {
    history.stop();
  }
});

it('admits peer-promoted messages and old edits without starving the historical Meaning window', async () => {
  vi.stubGlobal('matchMedia', () => ({ matches: false }));
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
  const session = recallLogin('https://fresh-admission.example.test');
  const {
    mx,
    rooms: [room],
  } = fakeClient([quiet], false, 'https://fresh-admission.example.test');
  const archive = Array.from({ length: 456 }, (_, i) => ({
    ...raw(quiet, `$archived-${i}`, `archived document ${i}`),
    origin_server_ts: i + 1,
  }));
  const key = (id: string) => recallTargetKey('message', quiet, id);
  const endpoint = 'https://embedding.example.test/v1/embeddings';
  const approval: RecallApproval = {
    kind: 'custom',
    destination: endpoint,
    dimensions: 2,
    signature: 'fixture',
    model: 'fixture',
    provider: 'fixture',
    tags: [],
    settings: { endpoint, model: 'fixture', queryPrefix: '', documentPrefix: '' },
  };
  const sent: string[] = [];
  setRecallSettings(session, { mode: 'meaning', approval });
  rememberRecallProvider(mx, approval, {
    ...approval,
    maxBatch: 1,
    embed: (_purpose, texts, _signal, allowed) => {
      expect(allowed()).toBe(true);
      sent.push(...texts);
      return Promise.resolve(texts.map(() => Float32Array.of(1, 0)));
    },
  });
  await saveRoomEventsToCacheCommitted(session, quiet, archive);
  const mounted = mountRecall(mx);
  const show = () => {
    hidden.mockReturnValue(false);
    document.dispatchEvent(new Event('visibilitychange'));
  };
  try {
    const { history, meaning } = mounted.result.current!;
    const count = () => meaning!.status().count;
    const promote = async (
      rows: ReturnType<typeof raw>[],
      expected: Map<string, string>,
      peerWins = false
    ) => {
      hidden.mockReturnValue(true);
      const events = rows.map((row) => new MatrixEvent(row));
      await room!.addLiveEvents(events, { addToState: false });
      events.forEach((event) => mx.emit(ClientEvent.Event, event));
      await vi.waitFor(() => {
        expected.forEach((text, id) => expect(history.entries.get(id)?.text).toBe(text));
      });
      const delayed = peerWins
        ? vi.spyOn(historyChanges, 'notifyHistoryCacheChange').mockImplementation(() => {})
        : undefined;
      let notices: Parameters<typeof historyChanges.notifyHistoryCacheChange>[] = [];
      try {
        expect(await saveRoomEventsToCacheCommitted(session, quiet, rows)).toBe(true);
        if (peerWins) await seedHistory(fakeClient([quiet]).mx, session);
        notices = delayed?.mock.calls.slice() ?? [];
      } finally {
        delayed?.mockRestore();
      }
      expect(notices).toHaveLength(peerWins ? 1 : 0);
      const notify = () =>
        notices.forEach((args) => historyChanges.notifyHistoryCacheChange(...args));
      notify();
      await vi.waitFor(async () => {
        const disk = await history.resolve([...expected.keys()]);
        expected.forEach((text, id) => {
          expect(history.entries.has(id)).toBe(false);
          expect(disk.get(id)?.text).toBe(text);
        });
      });
      // A later cache notice still invalidates the resolved row, not the outstanding admission.
      notify();
    };
    await act(async () => {
      await vi.waitFor(() => expect(history.coverage().passages).toBe(archive.length), {
        timeout: 4000,
      });
      await settled(history);
      show();
      await vi.waitFor(() => expect(count()).toBe(1), { timeout: 3000 });
      expect(sent).toEqual(['archived document 455']);
      const fresh = { ...raw(quiet, '$fresh', 'new incoming document'), origin_server_ts: 500 };
      const edit = {
        ...replacement(quiet, '$edit', '$archived-0', 'final edit of old document'),
        origin_server_ts: 501,
      };
      const expected = new Map([
        [key(fresh.event_id), fresh.content.body],
        [key('$archived-0'), edit.content['m.new_content'].body],
      ]);
      await promote([fresh, edit], expected);
      show();
      await vi.waitFor(() => expect(count()).toBeGreaterThanOrEqual(2), { timeout: 2600 });
      const another = {
        ...raw(quiet, '$another', 'another incoming document'),
        origin_server_ts: 502,
      };
      const peerEdit = {
        ...replacement(quiet, '$peeredit', '$archived-1', 'peer edit of old document'),
        origin_server_ts: 503,
      };
      const peerExpected = new Map([
        [key(another.event_id), another.content.body],
        [key('$archived-1'), peerEdit.content['m.new_content'].body],
      ]);
      const localWrites = vi.spyOn(history.worker, 'send');
      await promote([another, peerEdit], peerExpected, true);
      expect(localWrites.mock.calls.some(([work]) => work.action === 'commit')).toBe(false);
      show();
      await vi.waitFor(() => expect(count()).toBeGreaterThanOrEqual(8), { timeout: 6500 });
      expect(sent.slice(1, 8)).toEqual(
        expect.arrayContaining([
          fresh.content.body,
          edit.content['m.new_content'].body,
          another.content.body,
          peerEdit.content['m.new_content'].body,
          'archived document 454',
          'archived document 453',
        ])
      );
      const { rows } = await store.readRecallVectorBlock(session, quiet);
      const disk = await history.resolve([...expected.keys(), ...peerExpected.keys()]);
      for (const [id, entry] of disk)
        expect(rows).toContainEqual(
          expect.objectContaining({ key: JSON.stringify([id, 0]), revision: entry.stamp })
        );
      expect(disk.size).toBe(4);
    });
  } finally {
    mounted.unmount();
    removeSession(session);
    clearRecallSettings(session);
  }
}, 15000);

it('keeps a pending semantic candidate current through unrelated saves but revokes its revision', async () => {
  const session = 'persistent-semantic-candidate';
  const row = raw(quiet, '$candidate', 'semantic candidate text');
  await saveRoomEventsToCacheCommitted(session, quiet, [row]);
  const history = start(fakeClient([quiet]).mx, session);
  try {
    await settled(history);
    const {
      entries: [candidate],
    } = await history.semanticCandidates();
    expect(candidate).toMatchObject({ eventId: row.event_id, text: row.content.body });
    expect(await history.evidence(candidate!)).toBeDefined();
    await saveRoomEventsToCacheCommitted(session, quiet, [raw(quiet, '$other', 'unrelated text')]);
    expect(history.semanticCurrent(candidate!)).toBe(true);
    expect(await history.evidence(candidate!)).toBeDefined();
    await saveRoomEventsToCacheCommitted(session, quiet, [
      replacement(quiet, '$edit', row.event_id, 'revised candidate text'),
    ]);
    expect(history.semanticCurrent(candidate!)).toBe(false);
    expect(await history.evidence(candidate!)).toBeUndefined();
  } finally {
    history.stop();
  }
});

it('projects unfinished source and dirty pages in RAM without advancing durable coverage', async () => {
  const session = 'persistent-pressure-coverage';
  await saveRoomEventsToCacheCommitted(session, quiet, [
    raw(quiet, '$keep', 'retained document'),
    raw(quiet, '$replace', 'outdated document'),
  ]);
  await seedHistory(fakeClient([quiet]).mx, session);
  await saveRoomEventsToCacheCommitted(session, quiet, [
    raw(quiet, '$replace', 'corrected document'),
    ...Array.from({ length: 27 }, (_, i) => raw(quiet, `$dirty${i}`, `journal doc ${i}`)),
  ]);
  await saveRoomEventsToCacheCommitted(
    session,
    active,
    Array.from({ length: 27 }, (_, i) => raw(active, `$offline${i}`, `source doc ${i}`))
  );
  const used = vi
    .spyOn(dbStore, 'readSessionTotalCachedBytes')
    .mockResolvedValue(Math.floor(getCacheStoreByteBudget() * 0.95) - 1);
  const dirtyPage = vi.spyOn(store.RecallKeywordHistoryAccess.prototype, 'dirtyPage');
  const history = start(fakeClient([quiet, active]).mx, session);
  const terms = [
    ['retained', 1],
    ['corrected', 1],
    ['journal', 27],
    ['source', 27],
  ] as const;
  const results = () =>
    Promise.all(terms.map(([term]) => searchRanks(history, parseRecallQuery(term), false)));
  try {
    await vi.waitFor(
      async () => {
        expect((await results()).map((ranks) => ranks?.length)).toEqual(
          terms.map(([, count]) => count)
        );
      },
      { timeout: 3000 }
    );
    const ram = await results();
    expect(dirtyPage).toHaveBeenCalledExactlyOnceWith(quiet, DISK_PAGE, expect.any(String));
    expect(await searchRanks(history, parseRecallQuery('outdated'), false)).toEqual([]);
    expect(history.coverage()).toMatchObject({ partial: true, limited: true, warming: false });
    const db = (await openCacheStore(session))!;
    expect(
      await requestResult(db.transaction(KEYWORD_DOCS).objectStore(KEYWORD_DOCS).count())
    ).toBe(1);
    const manifests = db.transaction(KEYWORD_STATE).objectStore(KEYWORD_STATE);
    expect(await requestResult(manifests.get(quiet))).toMatchObject({ cursor: null });
    const unfinished = await requestResult(
      db.transaction(KEYWORD_STATE).objectStore(KEYWORD_STATE).get(active)
    );
    expect(unfinished.cursor).toBeUndefined();
    const pages = vi.spyOn(store.RecallKeywordHistoryAccess.prototype, 'sourcePage');
    const now = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(now + 6000);
    used.mockResolvedValue(0);
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
    document.dispatchEvent(new Event('visibilitychange'));
    await settled(history);
    expect(history.entries.size).toBe(0);
    expect(pages.mock.calls.map(([room]) => room)).not.toContain(quiet);
    expect(await results()).toEqual(ram);
  } finally {
    history.stop();
  }
});

const abortNextCachedAttachmentRead = (mxcUri: string) => {
  const get = IDBObjectStore.prototype.get;
  let aborted = false;
  const read = vi.spyOn(IDBObjectStore.prototype, 'get').mockImplementation(function (
    this: IDBObjectStore,
    key: IDBValidKey | IDBKeyRange
  ) {
    const request = get.call(this, key);
    if (
      !aborted &&
      this.name === ATTACHMENTS_STORE &&
      this.transaction.mode === 'readonly' &&
      key === mxcUri
    ) {
      aborted = true;
      queueMicrotask(() => this.transaction.abort());
    }
    return request;
  });
  return { aborted: () => aborted, restore: () => read.mockRestore() };
};

it.each([
  'late download',
  'interrupted first scan',
  'interrupted dirty replay',
  'malformed body',
] as const)('settles downloaded long-text coverage after %s', async (scenario) => {
  const session = `persistent-downloaded-body-${scenario}`;
  const mxcUri = 'mxc://example.test/long-text';
  const preview = {
    ...raw(quiet, '$long', 'download preview'),
    content: {
      msgtype: 'm.file',
      body: 'download preview',
      url: mxcUri,
      'io.mindroom.long_text': { version: 2, encoding: 'matrix_event_content_json' },
    },
  };
  const owners = collectEventAttachments([new MatrixEvent(preview)]);
  const [owner] = owners;
  expect(owner?.attachments[0]).toMatchObject({ mxcUri, essential: true });
  await saveRoomEventsToCacheCommitted(
    session,
    quiet,
    [preview],
    undefined,
    'partial',
    undefined,
    owners
  );
  if (scenario !== 'interrupted first scan') {
    const initial = start(fakeClient([quiet]).mx, session);
    try {
      await settled(initial);
      expect(initial.coverage().passages).toBe(0);
    } finally {
      initial.stop();
    }
  }
  const body = `${'ordinary prose. '.repeat(150)}recovered harbor`;
  const malformed = scenario === 'malformed body';
  expect(
    await putCachedAttachment(
      session,
      {
        mxcUri,
        mimeType: 'application/json',
        bytes: new TextEncoder().encode(
          malformed ? '{ invalid' : JSON.stringify({ msgtype: 'm.text', body })
        ).buffer,
      },
      { ...owner, essential: true }
    )
  ).toBe('committed');
  const reader = vi.spyOn(attachments, 'readDownloadedLongText');
  if (scenario === 'interrupted first scan' || scenario === 'interrupted dirty replay') {
    const disk = (await store.openRecallKeywordHistory(session))!;
    const failure = abortNextCachedAttachmentRead(mxcUri);
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    const interrupted = start(fakeClient([quiet]).mx, session);
    try {
      await vi.waitFor(() => {
        expect(failure.aborted()).toBe(true);
        expect(interrupted.coverage().warming).toBe(false);
      });
      const [state, dirty] = await disk.roomWork(quiet, DISK_PAGE);
      if (scenario === 'interrupted first scan') {
        expect(state?.cursor).toBeUndefined();
      } else {
        expect(state?.cursor).toBeNull();
        expect(dirty.map(({ id }) => id)).toEqual([preview.event_id]);
        await vi.advanceTimersByTimeAsync(15_000);
        await settled(interrupted);
        expect(
          await searchRanks(interrupted, parseRecallQuery('"recovered harbor"'), false)
        ).toHaveLength(1);
      }
    } finally {
      interrupted.stop();
      failure.restore();
      vi.useRealTimers();
    }
    reader.mockClear();
  }
  const repaired = start(fakeClient([quiet]).mx, session);
  let ranks: Awaited<ReturnType<typeof searchRanks>>;
  try {
    await settled(repaired);
    ranks = await searchRanks(repaired, parseRecallQuery('"recovered harbor"'), false);
    expect(ranks).toHaveLength(malformed ? 0 : 1);
    if (!malformed) expect(ranks![0]!.start).toBeGreaterThan(1400);
    expect(reader).toHaveBeenCalledTimes(scenario === 'interrupted dirty replay' ? 0 : 1);
  } finally {
    repaired.stop();
  }
  reader.mockClear();
  const reopened = start(fakeClient([quiet]).mx, session);
  try {
    await settled(reopened);
    expect(await searchRanks(reopened, parseRecallQuery('"recovered harbor"'), false)).toEqual(
      ranks
    );
    expect(reader).not.toHaveBeenCalled();
  } finally {
    reopened.stop();
  }
});

it('recovers downloaded encrypted sidecars in plaintext rooms', async () => {
  const { encryptAttachment } = await import('browser-encrypt-attachment');
  const baseUrl = 'https://encrypted-sidecar.example.test';
  const {
    mx,
    rooms: [room],
  } = fakeClient([quiet], false, baseUrl);
  const session = recallLogin(baseUrl);
  const term = 'vespertilionid';
  const body = `${'ordinary prose. '.repeat(150)}${term}`;
  const cipher = await encryptAttachment(
    new TextEncoder().encode(JSON.stringify({ msgtype: 'm.text', body }))
  );
  const file = { ...cipher.info, url: 'mxc://example.test/encrypted-sidecar' };
  const preview = {
    ...raw(quiet, '$encrypted-sidecar', 'download preview'),
    content: {
      msgtype: 'm.file',
      body: 'download preview',
      file,
      'io.mindroom.long_text': { version: 2, encoding: 'matrix_event_content_json' },
    },
  };
  const owners = collectEventAttachments([new MatrixEvent(preview)]);
  const [owner] = owners;
  expect(owner?.attachments[0]).toMatchObject({ mxcUri: file.url, essential: true });
  const keep = raw(quiet, '$plaintext', 'ordinary archive');
  expect(
    await saveRoomEventsToCacheCommitted(
      session,
      quiet,
      [preview, keep],
      undefined,
      'partial',
      undefined,
      owners
    )
  ).toBe(true);
  const title = 'sidecar heading';
  const notice = {
    ...raw(quiet, '$sidecar-title', title),
    content: {
      msgtype: 'm.notice',
      body: title,
      'io.mindroom.thread_summary': { version: 1, summary: title },
      'm.relates_to': { rel_type: 'm.thread', event_id: preview.event_id },
    },
  };
  expect(await saveThreadEventsToCacheCommitted(session, quiet, preview.event_id, [notice])).toBe(
    true
  );
  await saveCachedThreadSummary(session, quiet, preview.event_id, {
    eventId: notice.event_id,
    eventTs: notice.origin_server_ts,
    summaryText: title,
  });
  const titleKey = recallTargetKey('title', quiet, preview.event_id);
  const key = recallTargetKey('message', quiet, preview.event_id);
  const query = parseRecallQuery(term);
  const disk = (await store.openRecallKeywordHistory(session))!;
  const drained = () =>
    vi.waitFor(async () => {
      const [state, queued] = await disk.roomWork(quiet, DISK_PAGE);
      expect(state?.cursor).toBeNull();
      expect(queued).toEqual([]);
    });
  const initial = start(mx, session);
  try {
    await settled(initial);
    expect(await searchRanks(initial, query, false)).toEqual([]);
    vi.spyOn(mx, 'getVersions').mockResolvedValue({ versions: ['v1.1'], unstable_features: {} });
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(cipher.data))
    );
    await attachments.downloadCachedAttachment(
      mx,
      { mxcUri: file.url, encryptedFile: file, isV2ContentJson: true, owner },
      { essential: true, skipEvictionCheck: true }
    );
    await drained();
  } finally {
    initial.stop();
  }
  const replay = vi.spyOn(store.RecallKeywordHistoryAccess.prototype, 'sourcePage');
  const reader = vi.spyOn(attachments, 'readDownloadedLongText');
  const changed = vi.fn();
  const failure = abortNextCachedAttachmentRead(file.url);
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  const reopened = start(fakeClient([quiet], false, baseUrl).mx, session, changed);
  let bounded: ReturnType<typeof start> | undefined;
  try {
    try {
      await vi.waitFor(() => {
        expect(failure.aborted()).toBe(true);
        expect(reopened.coverage().warming).toBe(false);
      });
      expect(reader).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(15_000);
      await settled(reopened);
    } finally {
      failure.restore();
      vi.useRealTimers();
    }
    const ranks = await searchRanks(reopened, query, false);
    expect(ranks).toMatchObject([{ key }]);
    expect(ranks![0]!.start).toBeGreaterThan(1400);
    expect(replay).not.toHaveBeenCalled();
    expect(reader).toHaveBeenCalledTimes(2);
    const entry = (await reopened.resolve([key])).get(key)!;
    expect(entry).toMatchObject({ encrypted: true, text: body });
    expect([...reopened.entries.keys()]).toEqual([key]);
    expect(await reopened.evidence(entry)).toBeUndefined();
    expect((await reopened.semanticCandidates()).entries.map(({ key }) => key).sort()).toEqual(
      [recallTargetKey('message', quiet, keep.event_id), titleKey].sort()
    );
    const db = (await openCacheStore(session))!;
    const txn = db.transaction([...KEYWORD_STORES]);
    const durable = await Promise.all(
      KEYWORD_STORES.flatMap((name) => {
        const rows = txn.objectStore(name);
        return [requestResult(rows.getAll()), requestResult(rows.getAllKeys())];
      })
    );
    expect(JSON.stringify(durable)).not.toContain(term);
    const saveUnrelated = async (id: string) => {
      expect(
        await saveRoomEventsToCacheCommitted(session, quiet, [raw(quiet, id, 'unrelated')])
      ).toBe(true);
      await drained();
    };
    await saveUnrelated('$new');
    expect(await searchRanks(reopened, query, false)).toMatchObject([{ key }]);
    expect(reader).toHaveBeenCalledTimes(2);

    // Opening the room loads its unchanged title into memory without a history write.
    await ensureThreadSummaryStateLoaded(session, quiet);
    changed.mockClear();
    await vi.waitFor(() => expect(changed).toHaveBeenCalled());
    expect(await searchRanks(reopened, query, false)).toMatchObject([{ key }]);
    expect(await searchRanks(reopened, parseRecallQuery(title), true)).toMatchObject([
      { key: titleKey },
    ]);
    expect(replay).not.toHaveBeenCalled();

    // Let a peer commit a new encrypted revision before this tab receives any cache notices.
    const revised = parseRecallQuery('nyctereutes');
    const revisedCipher = await encryptAttachment(
      new TextEncoder().encode(JSON.stringify({ msgtype: 'm.text', body: 'nyctereutes' }))
    );
    const revisedFile = { ...revisedCipher.info, url: 'mxc://example.test/encrypted-edit' };
    const edit = replacement(quiet, '$sidecar-edit', preview.event_id, 'revised preview');
    const revision = {
      ...edit,
      content: { ...edit.content, 'm.new_content': { ...preview.content, file: revisedFile } },
    };
    const revisedOriginal = new MatrixEvent(preview);
    revisedOriginal.makeReplaced(new MatrixEvent(revision));
    const [revisedOwner] = collectEventAttachments([revisedOriginal]);
    expect(revisedOwner).toMatchObject({ eventId: preview.event_id, revisionId: edit.event_id });
    const slept = vi.spyOn(historyChanges, 'notifyHistoryCacheChange').mockImplementation(() => {});
    let notices: Parameters<typeof historyChanges.notifyHistoryCacheChange>[];
    try {
      const saved = source.persistRoomEventCacheSnapshot({
        sessionId: session,
        room: room!,
        events: [revisedOriginal],
        save: saveRoomEventsToCacheCommitted,
      });
      expect(await saved.write).toBe(true);
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => new Response(revisedCipher.data))
      );
      await attachments.downloadCachedAttachment(
        mx,
        {
          mxcUri: revisedFile.url,
          encryptedFile: revisedFile,
          isV2ContentJson: true,
          owner: revisedOwner,
        },
        { essential: true, skipEvictionCheck: true }
      );
      await seedHistory(fakeClient([quiet], false, baseUrl).mx, session);
      notices = slept.mock.calls.slice();
    } finally {
      slept.mockRestore();
    }
    reader.mockClear();
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
    document.dispatchEvent(new Event('visibilitychange'));
    await vi.waitFor(async () => {
      expect(await searchRanks(reopened, revised, false)).toMatchObject([{ key }]);
      expect(await searchRanks(reopened, query, false)).toEqual([]);
    });
    expect(reader).toHaveBeenCalledOnce();
    expect(replay).not.toHaveBeenCalled();

    // A sleeping tab can receive both committed notifications after adopting the peer revision.
    await drained();
    expect(notices).toHaveLength(2);
    notices.forEach((args) => historyChanges.notifyHistoryCacheChange(...args));
    changed.mockClear();
    await vi.waitFor(() => expect(changed).toHaveBeenCalled());
    await drained();
    expect(await searchRanks(reopened, revised, false)).toMatchObject([{ key }]);
    expect(await searchRanks(reopened, query, false)).toEqual([]);
    expect(replay).not.toHaveBeenCalled();

    // Lower only the real RAM index budget so the same fixture tests the eviction boundary.
    reopened.stop();
    const update = index.RecallIndex.prototype.update;
    vi.spyOn(index.RecallIndex.prototype, 'update').mockImplementation(function (
      this: index.RecallIndex,
      puts
    ) {
      return update.call(this, puts, 1);
    });
    reader.mockClear();
    bounded = start(fakeClient([quiet], false, baseUrl).mx, session);
    await vi.waitFor(() =>
      expect(bounded!.coverage()).toMatchObject({ warming: false, limited: true })
    );
    expect(bounded.entries.size).toBe(0);
    expect(await searchRanks(bounded, revised, false)).toEqual([]);
    expect(await searchRanks(bounded, parseRecallQuery('archive'), false)).toHaveLength(1);
    await saveUnrelated('$newer');
    expect(reader).toHaveBeenCalledOnce();
    expect(replay).not.toHaveBeenCalled();

    expect(
      await saveRoomEventsToCacheCommitted(session, quiet, [
        {
          ...raw(quiet, '$redact-sidecar', ''),
          type: 'm.room.redaction',
          redacts: preview.event_id,
        },
      ])
    ).toBe(true);
    await drained();
    reader.mockClear();
    bounded.stop();
    const afterRedaction = start(fakeClient([quiet], false, baseUrl).mx, session);
    try {
      await settled(afterRedaction);
      expect(await searchRanks(afterRedaction, revised, false)).toEqual([]);
      expect(reader).not.toHaveBeenCalled();
      expect(replay).not.toHaveBeenCalled();
    } finally {
      afterRedaction.stop();
    }
  } finally {
    bounded?.stop();
    reopened.stop();
    removeSession(session);
  }
});

it.each([false, true])(
  'fences a stale peer after membership loss (missed notice: %s)',
  async (missed) => {
    const base = `https://membership-fence-${missed}.example.test`;
    const owner = fakeClient([quiet, active], false, base);
    const peer = fakeClient([quiet, active], false, base);
    const engine = createSyncEngine({ mx: owner.mx });
    const session = engine.sessionId;
    const query = parseRecallQuery('othertab');
    const left = raw(quiet, '$left', 'othertab retained');
    const keep = raw(active, '$keep', 'othertab accessible');
    const leftKey = recallTargetKey('message', quiet, left.event_id);
    const keepKey = recallTargetKey('message', active, keep.event_id);
    await saveRoomEventsToCacheCommitted(session, quiet, [left]);
    await saveRoomEventsToCacheCommitted(session, active, [keep]);
    const history = start(peer.mx, session);
    engine.start();
    try {
      await settled(history);
      const held = (await history.resolve([leftKey], true)).get(leftKey)!;
      expect(history.current(held)).toBe(true);
      expect(await history.evidence(held)).toBeDefined();
      const disk = (await store.openRecallKeywordHistory(session))!;
      const notify = missed
        ? vi.spyOn(historyChanges, 'notifyHistoryCacheChange').mockImplementation(() => {})
        : undefined;
      const room = owner.rooms[0]!;
      room.updateMyMembership(KnownMembership.Leave);
      owner.mx.emit(RoomEvent.MyMembership, room, KnownMembership.Leave, KnownMembership.Join);
      await vi.waitFor(async () => expect((await disk.roomWork(quiet, 1))[0]).toBeUndefined());
      expect(peer.rooms[0]!.getMyMembership()).toBe(KnownMembership.Join);
      if (!missed) expect(history.current(held)).toBe(false);
      expect(await history.evidence(held)).toBeUndefined();
      expect(history.semanticCurrent(held)).toBe(false);
      expect(await searchRanks(history, query, false)).toMatchObject([{ key: keepKey }]);
      expect([...(await history.resolve([leftKey, keepKey], true))].map(([key]) => key)).toEqual([
        keepKey,
      ]);
      expect(history.semanticRooms()).toEqual([active]);
      history.stop();

      // A restarted peer has neither the post-commit notice nor the optional keyword store.
      const unavailable = vi.spyOn(store, 'openRecallKeywordHistory').mockResolvedValue(undefined);
      const restarted = start(peer.mx, session);
      try {
        await settled(restarted);
        expect(await searchRanks(restarted, query, false)).toMatchObject([{ key: keepKey }]);
        expect((await disk.roomWork(quiet, 1))[0]).toBeUndefined();
        expect((await source.loadRoomOfflineEventBatch(session, quiet)).events).toMatchObject([
          left,
        ]);
        vi.spyOn(owner.mx, 'getJoinedRooms').mockResolvedValue({ joined_rooms: [quiet, active] });
        room.updateMyMembership(KnownMembership.Join);
        owner.mx.emit(RoomEvent.MyMembership, room, KnownMembership.Join, KnownMembership.Leave);
        await vi.waitFor(async () => {
          const reopened = await searchRanks(restarted, query, false);
          expect(reopened?.map(({ key }) => key).sort()).toEqual([leftKey, keepKey].sort());
        });
      } finally {
        restarted.stop();
        unavailable.mockRestore();
        notify?.mockRestore();
      }
    } finally {
      history.stop();
      engine.stop();
    }
  }
);

it('can rebuild a joined room after ordinary history derivative discard', async () => {
  const session = 'ordinary-recall-discard';
  const { mx } = fakeClient([quiet]);
  const query = parseRecallQuery('ordinary');
  await saveRoomEventsToCacheCommitted(session, quiet, [raw(quiet, '$keep', 'ordinary history')]);
  const history = start(mx, session);
  try {
    await settled(history);
    const ranks = await searchRanks(history, query, false);
    expect(ranks).toHaveLength(1);
    await store.discardRecallRoom(session, quiet);
    await settled(history);
    expect(await searchRanks(history, query, false)).toEqual(ranks);
  } finally {
    history.stop();
  }
});

it.each(['notice', 'missed', 'denied', 'in-flight', 'restart'] as const)(
  'rechecks a delayed loss without another local membership transition (%s)',
  async (mode) => {
    const base = `https://delayed-membership-${mode}.example.test`;
    const late = fakeClient([quiet], false, base);
    const peer = fakeClient([quiet], false, base);
    const room = peer.rooms[0]!;
    peer.mx.reEmitter.reEmit(room, [RoomStateEvent.Events, RoomEvent.MyMembership]);
    const join = (id: string, user = viewer) => {
      room.currentState.setStateEvents([
        new MatrixEvent({
          ...raw(quiet, id, ''),
          sender: user,
          type: 'm.room.member',
          state_key: user,
          content: { membership: 'join' },
        }),
      ]);
      room.recalculate();
    };
    join('$original-join');
    const transitions = vi.fn();
    const authority = createSyncEngine({ mx: late.mx });
    const engine = createSyncEngine({ mx: peer.mx });
    const session = engine.sessionId;
    const row = raw(quiet, '$retained', 'retained passage');
    const key = recallTargetKey('message', quiet, row.event_id);
    const query = parseRecallQuery('retained');
    const membership = (
      { mx, rooms: [room] }: ReturnType<typeof fakeClient>,
      next: KnownMembership
    ) => {
      room!.updateMyMembership(next);
      const previous = next === KnownMembership.Join ? KnownMembership.Leave : KnownMembership.Join;
      mx.emit(RoomEvent.MyMembership, room!, next, previous);
    };
    const first = vi.spyOn(peer.mx, 'getJoinedRooms').mockResolvedValue({ joined_rooms: [quiet] });
    await saveRoomEventsToCacheCommitted(session, quiet, [row]);
    authority.start();
    engine.start();
    let history = start(peer.mx, session);
    try {
      await settled(history);
      expect(await searchRanks(history, query, false)).toMatchObject([{ key }]);
      membership(peer, KnownMembership.Leave);
      await vi.waitFor(async () =>
        expect(await store.readRecallMembershipLosses(session)).toContainEqual(
          expect.objectContaining({ roomId: quiet })
        )
      );
      membership(peer, KnownMembership.Join);
      await vi.waitFor(async () =>
        expect(await searchRanks(history, query, false)).toMatchObject([{ key }])
      );
      expect(first).toHaveBeenCalledOnce();
      const held = (await history.resolve([key], true)).get(key)!;
      const second = deferred<{ joined_rooms: string[] }>();
      first.mockClear().mockReturnValue(second.promise);
      if (mode === 'missed')
        vi.spyOn(historyChanges, 'notifyHistoryCacheChange').mockImplementation(() => {});
      membership(late, KnownMembership.Leave);
      authority.stop();
      await vi.waitFor(async () =>
        expect(await store.readRecallMembershipLosses(session)).toContainEqual(
          expect.objectContaining({ roomId: quiet })
        )
      );
      expect(await searchRanks(history, query, false)).toEqual([]);
      expect(history.current(held)).toBe(false);
      expect(peer.rooms[0]!.getMyMembership()).toBe(KnownMembership.Join);
      expect(peer.mx.getSyncState()).toBe(SyncState.Syncing);
      await vi.waitFor(() => expect(first).toHaveBeenCalledOnce());
      const denied = mode === 'denied' || mode === 'in-flight';
      if (denied) peer.mx.on(RoomEvent.MyMembership, transitions);
      const coalesced = deferred<{ joined_rooms: string[] }>();
      if (mode === 'in-flight') {
        first.mockReturnValue(coalesced.promise);
        join('$coalesced-join');
        join('$coalesced-join');
        expect(first).toHaveBeenCalledOnce();
      }
      if (mode === 'restart') {
        engine.stop();
        second.resolve({ joined_rooms: [quiet] });
        expect(await store.readRecallMembershipLosses(session)).toContainEqual(
          expect.objectContaining({ roomId: quiet })
        );
        expect(await searchRanks(history, query, false)).toEqual([]);
        const restarted = deferred<{ joined_rooms: string[] }>();
        first.mockReturnValue(restarted.promise);
        engine.start();
        await vi.waitFor(() => expect(first).toHaveBeenCalledTimes(2));
        expect(await store.readRecallMembershipLosses(session)).toContainEqual(
          expect.objectContaining({ roomId: quiet })
        );
        restarted.resolve({ joined_rooms: [quiet] });
      } else second.resolve({ joined_rooms: denied ? [] : [quiet] });
      if (!denied) {
        await vi.waitFor(async () =>
          expect(await searchRanks(history, query, false)).toMatchObject([{ key }])
        );
        expect(first).toHaveBeenCalledTimes(mode === 'restart' ? 2 : 1);
      } else {
        history.stop();
        history = start(peer.mx, session);
        await settled(history);
        expect(await searchRanks(history, query, false)).toEqual([]);
        expect(await history.resolve([key])).toEqual(new Map());
        expect(await store.readRecallMembershipLosses(session)).toContainEqual(
          expect.objectContaining({ roomId: quiet })
        );
        if (mode === 'denied') {
          expect(first).toHaveBeenCalledOnce();
          join('$original-join');
          join('$another-member', writer);
          expect(await searchRanks(history, query, false)).toEqual([]);
          expect(first).toHaveBeenCalledOnce();
          first.mockReturnValue(coalesced.promise);
          join('$coalesced-join');
          join('$coalesced-join');
        }
        await vi.waitFor(() => expect(first).toHaveBeenCalledTimes(2));
        expect(await searchRanks(history, query, false)).toEqual([]);
        coalesced.resolve({ joined_rooms: [] });
        join('$coalesced-join');
        expect(await searchRanks(history, query, false)).toEqual([]);
        expect(first).toHaveBeenCalledTimes(2);
        first.mockResolvedValue({ joined_rooms: [quiet] });
        join('$confirmed-join');
        await vi.waitFor(async () =>
          expect(await searchRanks(history, query, false)).toMatchObject([{ key }])
        );
        expect(first).toHaveBeenCalledTimes(3);
        expect(transitions).not.toHaveBeenCalled();
      }
    } finally {
      history.stop();
      engine.stop();
      authority.stop();
    }
  }
);
