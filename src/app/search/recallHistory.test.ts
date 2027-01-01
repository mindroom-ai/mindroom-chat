// @vitest-environment jsdom
import { recallRawEvidence } from '../event-store/cache/recallEvidence';
import 'fake-indexeddb/auto';
import { BroadcastChannel } from 'node:worker_threads';
import { webcrypto } from 'node:crypto';
import {
  ClientEvent,
  createClient,
  EventType,
  KnownMembership,
  MatrixEventEvent,
  MatrixEvent,
  Room,
  RoomEvent,
  RoomStateEvent,
  SyncState,
} from 'matrix-js-sdk';
import { FeatureSupport, Thread } from 'matrix-js-sdk/lib/models/thread';
import { afterEach, expect, it, vi } from 'vitest';
import { registerTrustClient, setKnownMindroomAgents } from '../matrix/protocol/agentTrustStore';
import { createSyncEngine } from '../event-store/engine/syncEngine';
import * as attachments from '../event-store/cache/attachmentRepository';
import {
  __setCacheStoreByteBudgetForTests,
  runCacheEvictionIfOverBudget,
  clearRoomCachedContent,
  markRoomTailDiscontinuity,
  clearRoomTailDiscontinuity,
  captureCacheStoreWriteLease,
  saveRoomEventsToCacheCommitted,
} from '../event-store/cache/db';
import { putLegacyRows } from '../event-store/cache/db/__tests__/legacyRows';
import {
  saveRoomChunkToCacheCommitted,
  saveThreadEventsToCacheCommitted,
} from '../event-store/cache/db/cacheStoreSaves';
import {
  reportCacheWriteError,
  resetCacheHealthForTesting,
} from '../event-store/cache/cacheHealth';
import { updateRoomOfflineProgress } from '../event-store/cache/db/cacheStoreMeta';
import { serializeEventsForCache } from '../event-store/cache/eventCacheEditUtils';
import * as cacheChanges from '../event-store/cache/historyCacheChanges';
import * as recallRepository from '../event-store/cache/recallRepository';
import * as repository from '../event-store/cache/eventRepository';
import {
  ensureThreadSummaryStateLoaded,
  getThreadSummaryStateSnapshot,
  storeThreadSummaryInState,
} from '../event-store/threads/threadSummaryState';
import { openCachedRoomPermalink } from '../timeline/roomCachedPermalink';
import { deferred } from '../threads/open/test-utils/deferred';
import { createThreadOpenTargetSession } from '../threads/open/threadOpenTargetEvent';
import { keepThreadTitles } from '../threads/summary/threadTitleWatch';
import { startRecallHistory } from './recallHistory';
import { createRecallMeaning } from './recallMeaning';
import type { RecallWork } from './recall.worker';
import type { RecallProvider } from './recallProvider';

vi.mock('./recallWorkerClient', () => ({
  createRecallWorker: () => ({
    stop: vi.fn(),
    send: async (work: RecallWork) =>
      work.action === 'update' ? { admitted: work.puts.map(({ key }) => key) } : undefined,
  }),
}));
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const viewer = '@reader:example.test';
const raw = (roomId: string, id: string, body: string) => ({
  event_id: id,
  room_id: roomId,
  sender: '@writer:example.test',
  origin_server_ts: 1,
  type: 'm.room.message',
  content: { msgtype: 'm.text', body },
});
const setup = (...roomIds: string[]) => {
  vi.stubGlobal('crypto', webcrypto);
  const mx = createClient({ baseUrl: 'https://example.test', userId: viewer });
  const rooms = roomIds.map((id) => {
    const room = new Room(id, mx, viewer);
    room.updateMyMembership(KnownMembership.Join);
    return room;
  });
  vi.spyOn(mx, 'getRoom').mockImplementation(
    (id) => rooms.find((room) => room.roomId === id) ?? null
  );
  vi.spyOn(mx, 'getRooms').mockReturnValue(rooms);
  return { mx, rooms };
};

const coldRoom = (roomId: string) => {
  const {
    mx,
    rooms: [room],
  } = setup(roomId);
  vi.stubGlobal('matchMedia', () => ({ matches: false }));
  vi.spyOn(mx, 'getSyncState').mockReturnValue(SyncState.Syncing);
  room!.currentState.setStateEvents([
    new MatrixEvent({
      ...raw(roomId, '$created', ''),
      sender: viewer,
      state_key: '',
      type: 'm.room.create',
      content: { creator: viewer, room_version: '10' },
    }),
    new MatrixEvent({
      ...raw(roomId, '$joined', ''),
      sender: viewer,
      state_key: viewer,
      type: 'm.room.member',
      content: { membership: 'join' },
    }),
  ]);
  return { mx, room: room! };
};

it('uses the active room’s cursor page after a live change and skips a room waiting for retry', async () => {
  const older = '!older:example.test';
  const recent = '!recent:example.test';
  const retrying = '!retrying:example.test';
  const { mx, rooms } = setup(older, recent, retrying);
  rooms.forEach((room, i) => vi.spyOn(room, 'getLastActiveTimestamp').mockReturnValue(i));
  const scanned: string[] = [];
  vi.spyOn(repository, 'loadRoomOfflineEventBatch').mockImplementation(
    async (session, room, after) => {
      if (room === recent && !scanned.includes(room))
        cacheChanges.notifyHistoryCacheChange(session, { roomId: room, ids: ['$live'] });
      scanned.push(room);
      if (room === retrying) throw Error('Cache unavailable');
      return { events: [], roomScopeIds: new Set(), nextEventId: after ? undefined : '$next' };
    }
  );
  const history = startRecallHistory(mx, 'scan-order', vi.fn(), vi.fn(), vi.fn());
  try {
    await vi.waitFor(() => expect(scanned).toEqual([retrying, recent, recent, older, older]));
  } finally {
    history.stop();
  }
});

it('makes the open room searchable first and follows a room opened during the fill', async () => {
  const [openId, nextId, recent] = [
    '!open:example.test',
    '!next:example.test',
    '!recent:example.test',
  ] as const;
  const ids: string[] = [openId, nextId, recent];
  const session = 'open-scan';
  const { mx, rooms } = setup(recent, openId, nextId);
  storeThreadSummaryInState(session, recent, '$thread', { summaryText: 'Older checklist' });
  await ensureThreadSummaryStateLoaded(session, recent);
  const reads = vi.spyOn(repository, 'loadCachedEventsAcrossRoomScopes');
  let open: string = openId;
  const published: string[] = [];
  for (const room of rooms) {
    vi.spyOn(room, 'getLastActiveTimestamp').mockReturnValue(ids.indexOf(room.roomId));
    await room.addLiveEvents([new MatrixEvent(raw(room.roomId, '$live', 'Saved checklist'))], {
      addToState: false,
    });
  }
  const history = startRecallHistory(
    mx,
    session,
    vi.fn(),
    ({ roomId }) => {
      published.push(roomId);
      open = nextId;
    },
    vi.fn(),
    () => open
  );
  try {
    await vi.waitFor(() => expect(published).toEqual(ids));
    expect(reads.mock.calls[0]?.[1]).toBe(openId);
  } finally {
    history.stop();
  }
});

it.each(['one unfinished', 'one ready', 'two unfinished with successful queues'] as const)(
  'makes a quiet room searchable despite repeated batch invalidations (%s)',
  async (scenario) => {
    const session = `busy-scan-${scenario}`;
    const busy = '!busy:example.test';
    const quiet = '!quiet:example.test';
    const savedOnly = scenario === 'two unfinished with successful queues';
    const busyRooms = savedOnly ? [busy, '!also-busy:example.test'] : [busy];
    const { mx, rooms } = setup(quiet, ...busyRooms);
    rooms.forEach((room, i) => vi.spyOn(room, 'getLastActiveTimestamp').mockReturnValue(i));
    if (scenario === 'one unfinished')
      vi.mocked(rooms[0]!.getLastActiveTimestamp).mockReturnValue(busyRooms.length + 1);
    const live = (roomId: string) => raw(roomId, '$live', 'Live history');
    if (scenario === 'one unfinished' || savedOnly)
      await rooms[1]!.addLiveEvents([new MatrixEvent(live(busy))], {
        addToState: false,
      });
    const saved = (roomId: string) => raw(roomId, '$saved', 'Saved history');
    const change = (roomId: string) =>
      cacheChanges.notifyHistoryCacheChange(session, { roomId, ids: ['$live'] });
    const interrupted = new Set<string>();
    let streaming = scenario !== 'one ready';
    vi.spyOn(repository, 'loadRoomOfflineEventBatch').mockImplementation(
      async (_session, roomId) => ({
        events: [saved(roomId)],
        roomScopeIds: new Set(),
      })
    );
    vi.spyOn(repository, 'loadCachedEventsAcrossRoomScopes').mockImplementation(
      async (_session, roomId, ids) => {
        if (streaming && busyRooms.includes(roomId) && (!savedOnly || ids.includes('$saved'))) {
          interrupted.add(roomId);
          change(roomId);
        }
        return new Map(
          [saved(roomId), live(roomId)]
            .filter(({ event_id }) => ids.includes(event_id))
            .map((event) => [event.event_id, event])
        );
      }
    );
    const beforeQuiet = vi.fn();
    const history = startRecallHistory(
      mx,
      session,
      vi.fn(),
      ({ roomId }) => {
        if (roomId === busy && !streaming) {
          streaming = true;
          change(busy);
        }
        if (roomId === quiet) beforeQuiet([...interrupted]);
      },
      vi.fn(),
      () => busy
    );
    try {
      await vi.waitFor(() =>
        expect(
          [...history.entries.values()].filter(history.current).map(({ roomId }) => roomId)
        ).toContain(quiet)
      );
      expect(beforeQuiet).toHaveBeenCalledExactlyOnceWith(expect.arrayContaining(busyRooms));
    } finally {
      history.stop();
    }
  }
);

it('makes the most active room searchable first when the oldest room already has a title', async () => {
  const session = 'startup-queues';
  const oldest = '!oldest:example.test';
  const recent = '!recent:example.test';
  const { mx, rooms } = setup(oldest, '!old:example.test', recent);
  storeThreadSummaryInState(session, oldest, '$thread', { summaryText: 'Older checklist' });
  await ensureThreadSummaryStateLoaded(session, oldest);
  for (const [i, room] of rooms.entries()) {
    vi.spyOn(room, 'getLastActiveTimestamp').mockReturnValue(i);
    await room.addLiveEvents([new MatrixEvent(raw(room.roomId, '$live', 'Live history'))], {
      addToState: false,
    });
  }
  vi.spyOn(repository, 'loadRoomOfflineEventBatch').mockResolvedValue({
    events: [],
    roomScopeIds: new Set(),
  });
  vi.spyOn(repository, 'loadCachedEventsAcrossRoomScopes').mockResolvedValue(new Map());
  const published = vi.fn();
  const history = startRecallHistory(mx, session, vi.fn(), published, vi.fn());
  try {
    await vi.waitFor(() => expect(published).toHaveBeenCalled());
    expect(published.mock.calls[0]?.[0]).toMatchObject({ roomId: recent });
  } finally {
    history.stop();
  }
});

it('reports warming during the first fill, not while applying a live change to a ready room', async () => {
  const session = 'live-on-ready';
  const roomId = '!ready:example.test';
  const { mx } = coldRoom(roomId);
  const live = raw(roomId, '$live', 'A new message');
  vi.spyOn(repository, 'loadRoomOfflineEventBatch').mockResolvedValue({
    events: [],
    roomScopeIds: new Set(),
  });
  vi.spyOn(repository, 'loadCachedEventsAcrossRoomScopes').mockImplementation(
    async (_session, _room, ids) =>
      new Map(ids.includes(live.event_id) ? [[live.event_id, live]] : [])
  );
  const published = vi.fn();
  const history = startRecallHistory(mx, session, vi.fn(), published, vi.fn());
  try {
    expect(history.coverage().warming).toBe(true);
    await vi.waitFor(() => expect(history.coverage().warming).toBe(false));
    cacheChanges.notifyHistoryCacheChange(session, { roomId, ids: [live.event_id] });
    expect(history.coverage().warming).toBe(false);
    await vi.waitFor(() =>
      expect(published).toHaveBeenCalledWith(expect.objectContaining({ eventId: live.event_id }))
    );
    expect(history.coverage().warming).toBe(false);
  } finally {
    history.stop();
  }
});

it('abandons a paused batch for a committed edit without publishing a partial batch', async () => {
  const session = 'projection-yield';
  const roomId = '!projection:example.test';
  const { mx } = coldRoom(roomId);
  const seed = raw(roomId, '$seed', 'Already searchable');
  const first = raw(roomId, '$first', 'New message');
  const tail = {
    ...raw(roomId, '$tail', 'Old preview'),
    origin_server_ts: 2,
    content: {
      body: 'Old preview',
      msgtype: 'm.file',
      url: 'mxc://example.test/old',
      'io.mindroom.long_text': { version: 2, encoding: 'matrix_event_content_json' },
    },
  };
  const next = raw(roomId, '$edit', 'Current message');
  const turn = deferred<void>();
  const nextWork = deferred<string>();
  const oldDownload = deferred<undefined>();
  let now = 0;
  vi.spyOn(performance, 'now').mockImplementation(() => (now += 20));
  vi.stubGlobal('scheduler', {
    yield: () => {
      nextWork.resolve('foreground turn');
      return turn.promise;
    },
  });
  vi.spyOn(attachments, 'readDownloadedLongText').mockImplementation(() => {
    nextWork.resolve('obsolete attachment read');
    return oldDownload.promise;
  });
  const save = (...events: Parameters<typeof saveRoomEventsToCacheCommitted>[2]) =>
    expect(saveRoomEventsToCacheCommitted(session, roomId, events)).resolves.toBe(true);
  await save(seed);
  const published: string[] = [];
  const history = startRecallHistory(
    mx,
    session,
    vi.fn(),
    ({ text }) => published.push(text),
    vi.fn()
  );
  try {
    // The single message must be published without opening the foreground gate.
    await vi.waitFor(() => expect(published).toEqual(['Already searchable']));
    await save(first, tail);
    await expect(nextWork.promise).resolves.toBe('foreground turn');
    expect(published).toEqual(['Already searchable']);
    await save({
      ...next,
      origin_server_ts: 3,
      content: {
        ...next.content,
        'm.new_content': next.content,
        'm.relates_to': { rel_type: 'm.replace', event_id: tail.event_id },
      },
    });
    turn.resolve();
    // Completion cannot be held up by the superseded attachment, which stays unresolved.
    await vi.waitFor(() =>
      expect(published.toSorted()).toEqual(['Already searchable', 'Current message', 'New message'])
    );
    const entries = [...history.entries.values()];
    expect(entries).toContainEqual(
      expect.objectContaining({ eventId: '$tail', revision: '$edit', text: 'Current message' })
    );
    expect(entries.every(history.current)).toBe(true);
  } finally {
    history.stop();
    turn.resolve();
    oldDownload.resolve(undefined);
  }
});

it('finds pre-search cache rows without verification', async () => {
  const roomId = '!legacy-search:example.test';
  const sessionId = 'recall-legacy';
  const { mx } = coldRoom(roomId);
  const row = raw(roomId, '$legacy', 'Previously downloaded prose');
  await putLegacyRows(sessionId, roomId, { events: [{ scope: '', rawEvent: row }] });
  await updateRoomOfflineProgress(sessionId, roomId, { exhausted: true });
  const history = startRecallHistory(mx, sessionId, vi.fn(), vi.fn(), vi.fn());
  try {
    await vi.waitFor(() =>
      expect(history.coverage()).toMatchObject({ warming: false, partial: false })
    );
    expect([...history.entries.values()]).toMatchObject([
      { eventId: row.event_id, text: row.content.body },
    ]);
  } finally {
    history.stop();
  }
});

const fixtureProvider = (signature = 'fixture') => ({
  destination: 'https://example.test',
  provider: 'fixture',
  model: 'fixture',
  tags: [],
  signature,
  dimensions: 2,
  maxBatch: 16,
  embed: vi.fn<RecallProvider['embed']>(async () => [Float32Array.of(1, 0)]),
});

it.each(['bundled', 'standalone', 'changed after projection'] as const)(
  'uses the committed root revision for jumps, excerpts and document dispatch (%s)',
  async (scenario) => {
    const roomId = '!revision:example.test';
    const session = `recall-revision-${scenario}`;
    const { mx, room } = coldRoom(roomId);
    const original = raw(roomId, '$root', 'Old root excerpt');
    const next = 'Current root excerpt';
    const edit = {
      ...raw(roomId, '$edit', `* ${next}`),
      origin_server_ts: 2,
      content: {
        msgtype: 'm.text',
        body: `* ${next}`,
        'm.new_content': { msgtype: 'm.text', body: next },
        'm.relates_to': { rel_type: 'm.replace', event_id: original.event_id },
      },
    };
    const root =
      scenario === 'standalone'
        ? original
        : { ...original, unsigned: { 'm.relations': { 'm.replace': edit } } };
    const lease = repository.captureCacheStoreWriteLease(session, roomId);
    const save = async (snapshot: boolean) => {
      const events = snapshot ? [root, edit] : [original];
      expect(
        await saveRoomChunkToCacheCommitted({
          sessionId: session,
          roomId,
          writeLease: lease,
          roomSave: snapshot ? undefined : { rawEvents: events },
          threadSaves: snapshot
            ? [
                {
                  threadId: original.event_id,
                  rootEvent: root,
                  rawEvents: scenario === 'standalone' ? [edit] : [],
                },
              ]
            : [],
        })
      ).toBe(true);
    };
    await save(false);
    if (scenario !== 'changed after projection') await save(true);
    const page = await repository.loadRoomOfflineEventBatch(session, roomId, undefined, 10, true);
    expect(page.events.find(({ event_id }) => event_id === original.event_id)).toMatchObject(
      original
    );
    expect(
      page.events.find(({ event_id }) => event_id === original.event_id)?.unsigned?.['m.relations']
    ).toBeUndefined();
    const open = vi.fn(({ release }: { event: MatrixEvent; release?: () => void }) => {
      release?.();
      return true;
    });
    const jump = () =>
      openCachedRoomPermalink(
        mx,
        room,
        lease,
        original.event_id,
        () => true,
        () => true,
        open
      );
    const history = startRecallHistory(mx, session, vi.fn(), vi.fn(), vi.fn());
    const provider = fixtureProvider();
    const evidence = vi.spyOn(history, 'evidence');
    const meaning = createRecallMeaning(mx, session, history, () => true, vi.fn(), vi.fn());
    try {
      await vi.waitFor(() =>
        expect(history.coverage()).toMatchObject({ warming: false, passages: 1 })
      );
      const entry = [...history.entries.values()][0]!;
      if (scenario === 'changed after projection') {
        expect(entry.text).toBe(original.content.body);
        // Simulate another tab's commit before its invalidation reaches this projection.
        vi.spyOn(cacheChanges, 'notifyHistoryCacheChange').mockImplementation(() => {});
        await save(true);
        await expect(history.evidence(entry)).resolves.toBeUndefined();
        return;
      }
      expect(entry).toMatchObject({ text: next, revision: edit.event_id });
      meaning.ready(provider);
      meaning.put(entry);
      await vi.waitFor(() =>
        expect(provider.embed).toHaveBeenCalledExactlyOnceWith(
          'document',
          [next],
          expect.any(AbortSignal),
          expect.any(Function)
        )
      );
      expect(evidence).toHaveBeenCalledWith(entry);
      await expect(jump()).resolves.toBe(true);
      expect(open).toHaveBeenCalledOnce();
      const shown = open.mock.calls[0]?.[0].event;
      expect(shown?.getContent().body).toBe(next);
      expect(shown?.replacingEvent()?.getId()).toBe(edit.event_id);
      expect(room.getTimelineForEvent(original.event_id)).toBeNull();
    } finally {
      meaning.stop();
      history.stop();
    }
  }
);

it.each(['message', 'reply'] as const)(
  'never publishes an obsolete %s while a committed standalone edit is on a held later page',
  async (kind) => {
    const roomId = '!revision:example.test';
    const session = `recall-later-page-${kind}`;
    const { mx, room } = coldRoom(roomId);
    const threadId = '$thread';
    const old = raw(roomId, '$a-original', 'Obsolete excerpt');
    const original =
      kind === 'reply'
        ? {
            ...old,
            content: {
              ...old.content,
              'm.relates_to': { rel_type: 'm.thread', event_id: threadId },
            },
          }
        : old;
    const next = 'Usable replacement excerpt';
    const edit = {
      ...raw(roomId, '$z-edit', `* ${next}`),
      origin_server_ts: 2,
      content: {
        msgtype: 'm.text',
        body: `* ${next}`,
        'm.new_content': { msgtype: 'm.text', body: next },
        'm.relates_to': { rel_type: 'm.replace', event_id: original.event_id },
      },
    };
    const filler = Array.from({ length: 199 }, (_, i) => ({
      ...raw(roomId, `$page-${i}`, ''),
      type: 'm.reaction',
    }));
    const lease = repository.captureCacheStoreWriteLease(session, roomId);
    expect(
      await saveRoomChunkToCacheCommitted({
        sessionId: session,
        roomId,
        writeLease: lease,
        roomSave: { rawEvents: kind === 'message' ? [original, ...filler] : filler },
        threadSaves: [{ threadId, rawEvents: kind === 'reply' ? [original, edit] : [edit] }],
      })
    ).toBe(true);
    const read = repository.loadRoomOfflineEventBatch;
    const pageGate = deferred<void>();
    const later = vi.fn();
    vi.spyOn(repository, 'loadRoomOfflineEventBatch').mockImplementation(async (...args) => {
      const page = await read(...args);
      if (args[2]) {
        later(page.events.map(({ event_id }) => event_id));
        await pageGate.promise;
      }
      return page;
    });
    let meaning: ReturnType<typeof createRecallMeaning> | undefined;
    const history = startRecallHistory(
      mx,
      session,
      vi.fn(),
      (entry) => meaning?.put(entry),
      (key) => meaning?.remove(key)
    );
    const start = (provider: ReturnType<typeof fixtureProvider>) => {
      meaning?.stop();
      meaning = createRecallMeaning(mx, session, history, () => true, vi.fn(), vi.fn());
      // The meaning feature replays existing entries when the provider is re-enabled.
      history.entries.forEach((entry) => meaning?.put(entry));
      meaning.ready(provider);
    };
    const first = fixtureProvider();
    const replay = fixtureProvider('re-enabled');
    const waitForBatch = () => new Promise((resolve) => window.setTimeout(resolve, 850));
    start(first);
    try {
      await vi.waitFor(() => expect(later).toHaveBeenCalledWith([edit.event_id]));
      const visibleWhileHeld = [...history.entries.values()].filter(history.current);
      await waitForBatch();
      start(replay);
      await waitForBatch();
      pageGate.resolve();
      await vi.waitFor(() => expect(replay.embed.mock.calls.length).toBeGreaterThan(0), {
        timeout: 2000,
      });
      expect([
        first.embed.mock.calls,
        replay.embed.mock.calls.map((call) => call.slice(0, 2)),
      ]).toEqual([[], [['document', [next]]]]);
      expect(visibleWhileHeld).toEqual([]);
      expect(history.coverage().partial).toBe(true);
      expect([...history.entries.values()].filter(history.current)).toEqual([
        expect.objectContaining({
          eventId: original.event_id,
          revision: edit.event_id,
          text: next,
        }),
      ]);
      vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
      let opened: MatrixEvent | undefined;
      if (kind === 'message') {
        await openCachedRoomPermalink(
          mx,
          room,
          lease,
          original.event_id,
          () => true,
          () => true,
          ({ event, release }) => {
            opened = event;
            release?.();
            return true;
          }
        );
      } else {
        const queue = vi.fn();
        const target = createThreadOpenTargetSession({
          mx,
          room,
          sessionId: session,
          threadId,
          eventId: original.event_id,
          isCurrentThreadOpen: () => true,
          notifyEventsChanged: vi.fn(),
          readRows: () => [],
          showDetachedTarget: (event) => {
            opened = event;
          },
          targets: {
            queue,
            getPending: () => undefined,
            complete: vi.fn(),
            discard: vi.fn(),
            advanceAttempt: vi.fn(),
            wakeRetry: vi.fn(),
          },
        });
        try {
          await target.loadCached();
          expect(queue).toHaveBeenCalledWith({
            threadId,
            eventId: original.event_id,
            highlight: true,
          });
        } finally {
          target.cleanup();
        }
      }
      expect(room.getTimelineForEvent(original.event_id)).toBeNull();
      expect(opened?.getContent().body).toBe(next);
      expect(opened?.replacingEvent()?.getId()).toBe(edit.event_id);
    } finally {
      pageGate.resolve();
      meaning?.stop();
      history.stop();
    }
  }
);

it.each([
  'key',
  'superseded',
  'standalone',
  'original unlocks first',
  'initially unlocked',
] as const)(
  'reprojects locked SDK events and edits without indexing old text (%s)',
  async (scenario) => {
    const roomId = '!bundled:example.test';
    const session = 'fixture';
    const {
      mx,
      rooms: [room],
    } = setup(roomId);
    if (!room) throw new Error('Expected a joined room');
    const clear = raw(roomId, '$original', 'Previous private text');
    const original = {
      ...clear,
      type: 'm.room.encrypted',
      content: { ciphertext: 'parent cipher' },
    };
    const unrelated = raw(roomId, '$unrelated', 'Unchanged private text');
    const relation = { rel_type: 'm.replace', event_id: original.event_id };
    const wire = {
      ...raw(roomId, '$edit', ''),
      origin_server_ts: 2,
      type: 'm.room.encrypted',
      content: { ciphertext: 'ciphertext only', 'm.relates_to': relation },
    };
    const decryptEdit = (copy: MatrixEvent) => {
      const next = { msgtype: 'm.text', body: 'Current private text' };
      vi.spyOn(copy, 'getType').mockReturnValue('m.room.message');
      const content = { ...next, 'm.new_content': next, 'm.relates_to': relation };
      vi.spyOn(copy, 'getOriginalContent').mockReturnValue(content);
      vi.spyOn(copy, 'getClearContent').mockReturnValue(content);
      vi.spyOn(copy, 'getContent').mockReturnValue(content);
      vi.spyOn(copy, 'getRelation').mockReturnValue(relation);
    };
    const decryptParent = (copy: MatrixEvent) => {
      vi.spyOn(copy, 'getType').mockReturnValue(clear.type);
      vi.spyOn(copy, 'getOriginalContent').mockReturnValue(clear.content);
      vi.spyOn(copy, 'getClearContent').mockReturnValue(clear.content);
      vi.spyOn(copy, 'getContent').mockReturnValue(clear.content);
      return copy;
    };
    const liveParent = new MatrixEvent(original);
    const initiallyUnlocked = scenario === 'initially unlocked';
    if (initiallyUnlocked) decryptParent(liveParent);
    const liveEdit = new MatrixEvent(wire);
    const standalone = scenario === 'standalone';
    await room.addLiveEvents(standalone ? [liveParent, liveEdit] : [liveParent], {
      addToState: false,
    });
    expect(room.findEventById('$original')).toBe(liveParent);
    const writerEdit = new MatrixEvent(wire);
    decryptEdit(writerEdit);
    const rows = standalone
      ? [original, unrelated, wire]
      : serializeEventsForCache(room, [
          decryptParent(new MatrixEvent(original)),
          writerEdit,
          new MatrixEvent(unrelated),
        ]);
    if (!standalone) expect(rows.map((row) => row.event_id)).toEqual(['$original', '$unrelated']);
    expect(JSON.stringify(rows)).toContain('ciphertext only');
    expect(JSON.stringify(rows)).not.toContain('Current private text');
    const durable = new Map(rows.map((row) => [row.event_id!, row]));
    vi.spyOn(repository, 'loadRoomOfflineEventBatch').mockResolvedValue({
      events: rows.flatMap((row) =>
        row.event_id && row.origin_server_ts !== undefined
          ? [{ ...row, event_id: row.event_id, origin_server_ts: row.origin_server_ts }]
          : []
      ),
      roomScopeIds: new Set(),
    });
    vi.spyOn(repository, 'loadCachedEventsAcrossRoomScopes').mockImplementation(
      async (_session, _room, ids) =>
        new Map(ids.flatMap((id) => (durable.has(id) ? [[id, durable.get(id)!] as const] : [])))
    );
    const reads = vi.spyOn(repository, 'loadCachedEventsAcrossRoomScopes');
    let editCopy: MatrixEvent | undefined;
    let parentCopy: MatrixEvent | undefined;
    let keyArrived = false;
    vi.spyOn(repository, 'decryptDetachedEvents').mockImplementation(async (_client, copies) => {
      for (const copy of copies) {
        expect(copy).not.toBe(liveParent);
        expect(copy).not.toBe(liveEdit);
        if (copy.getId() === '$edit') {
          editCopy = copy;
          if (keyArrived) decryptEdit(copy);
        }
        if (copy.getId() === '$original') {
          parentCopy = copy;
          if (scenario !== 'original unlocks first') {
            decryptParent(copy);
          }
        }
      }
    });
    const send = vi.fn();
    const history = startRecallHistory(mx, session, vi.fn(), send, vi.fn());
    try {
      await vi.waitFor(() =>
        expect(history.coverage()).toMatchObject({ warming: false, missingKeys: true })
      );
      expect([...history.entries.values()].map(({ text }) => text)).toEqual([
        'Unchanged private text',
      ]);
      expect(editCopy).toBeDefined();
      const pending = editCopy!;
      if (scenario === 'superseded') {
        const content = { msgtype: 'm.text', body: 'Newer revision' };
        const replacement = new MatrixEvent({
          ...raw(roomId, '$newer', ''),
          origin_server_ts: 3,
          content: { ...content, 'm.new_content': content, 'm.relates_to': relation },
        });
        const [revised] = serializeEventsForCache(room, [
          decryptParent(new MatrixEvent(original)),
          replacement,
        ]);
        durable.set(original.event_id, revised!);
        cacheChanges.notifyHistoryCacheChange('fixture', {
          roomId,
          ids: [original.event_id],
          removed: [wire.event_id],
        });
        await vi.waitFor(() =>
          expect([...history.entries.values()]).toContainEqual(
            expect.objectContaining({ revision: '$newer', text: 'Newer revision' })
          )
        );
        expect(pending.listenerCount(MatrixEventEvent.Decrypted)).toBe(0);
        decryptEdit(pending);
        pending.emit(MatrixEventEvent.Decrypted, pending);
        expect([...history.entries.values()].some(({ revision }) => revision === '$edit')).toBe(
          false
        );
        return;
      }
      if (scenario === 'original unlocks first') {
        reads.mockClear();
        decryptParent(liveParent);
        mx.emit(MatrixEventEvent.Decrypted, liveParent);
        await vi.waitFor(() => {
          expect(reads).toHaveBeenCalledWith(
            'fixture',
            roomId,
            [original.event_id],
            'background',
            undefined,
            true
          );
          expect(
            [...history.entries.values()].filter(history.current).map(({ text }) => text)
          ).toEqual(['Unchanged private text']);
        });
        expect(history.coverage().missingKeys).toBe(true);
        expect(editCopy).toBe(pending);
      }
      keyArrived = true;
      decryptEdit(pending);
      pending.emit(MatrixEventEvent.Decrypted, pending);
      await vi.waitFor(() =>
        expect([...history.entries.values()]).toContainEqual(
          expect.objectContaining({
            eventId: '$original',
            revision: '$edit',
            text: 'Current private text',
            encrypted: true,
          })
        )
      );
      expect(pending.listenerCount(MatrixEventEvent.Decrypted)).toBe(0);
      if (scenario === 'original unlocks first') {
        expect(parentCopy?.getClearContent()).toBeNull();
        expect(parentCopy?.listenerCount(MatrixEventEvent.Decrypted)).toBe(0);
      }
      if (initiallyUnlocked) expect(parentCopy).toBeUndefined();
      expect(history.coverage().missingKeys).toBe(false);
      expect([...history.entries.values()].map(({ text }) => text).sort()).toEqual([
        'Current private text',
        'Unchanged private text',
      ]);
      expect(liveParent.getClearContent()).toEqual(
        scenario === 'original unlocks first' || initiallyUnlocked ? clear.content : null
      );
      expect(liveParent.replacingEvent()).toBeNull();
      expect(liveEdit.getClearContent()).toBeNull();
      expect(send).not.toHaveBeenCalledWith(expect.objectContaining({ eventId: '$original' }));
      expect(JSON.stringify(rows)).not.toContain('Current private text');
      if (scenario === 'initially unlocked') {
        const content = { msgtype: 'm.text', body: 'Newer live revision' };
        liveParent.makeReplaced(
          new MatrixEvent({
            ...raw(roomId, '$newer-live', ''),
            origin_server_ts: 3,
            content: { ...content, 'm.new_content': content, 'm.relates_to': relation },
          })
        );
        mx.emit(MatrixEventEvent.Decrypted, liveParent);
        await vi.waitFor(() =>
          expect([...history.entries.values()]).toContainEqual(
            expect.objectContaining({
              revision: '$newer-live',
              text: 'Newer live revision',
              encrypted: true,
            })
          )
        );
        expect(send).not.toHaveBeenCalledWith(expect.objectContaining({ eventId: '$original' }));
        return;
      }
      durable.set(original.event_id, original);
      durable.delete(wire.event_id);
      cacheChanges.notifyHistoryCacheChange('fixture', {
        roomId,
        ids: [original.event_id],
        removed: [wire.event_id],
      });
      await vi.waitFor(() =>
        expect([...history.entries.values()]).toContainEqual(
          expect.objectContaining({ revision: '$original', text: 'Previous private text' })
        )
      );
    } finally {
      history.stop();
    }
  }
);

it('retries only the failed room scan without discarding other downloaded rooms', async () => {
  const a = '!a:example.test';
  const b = '!b:example.test';
  const { mx } = setup(a, b);
  vi.stubGlobal('crypto', { getRandomValues: webcrypto.getRandomValues.bind(webcrypto) });
  vi.spyOn(repository, 'loadCachedEventsAcrossRoomScopes').mockImplementation(
    async (_session, id, ids) => new Map(ids.map((eventId) => [eventId, raw(id, eventId, id)]))
  );
  const read = vi
    .spyOn(repository, 'loadRoomOfflineEventBatch')
    .mockRejectedValueOnce(new Error('Transient IndexedDB read'))
    .mockImplementation(async (_session, id) => ({
      events: [raw(id, '$reply', id)],
      roomScopeIds: new Set(),
    }));
  const history = startRecallHistory(mx, 'fixture', vi.fn(), vi.fn(), vi.fn());
  try {
    await vi.waitFor(() =>
      expect(history.coverage()).toMatchObject({ limited: true, passages: 1 })
    );
    expect([...history.entries.values()].map(({ roomId }) => roomId)).toEqual([b]);
    await vi.waitFor(
      () => expect(history.coverage()).toMatchObject({ limited: false, passages: 2 }),
      { timeout: 3000 }
    );
    expect(read.mock.calls.map(([, id]) => id)).toEqual([a, b, a]);
  } finally {
    history.stop();
  }
});

it('watches a locked SDK event without a durable row and releases both private copies', async () => {
  const roomId = '!room:example.test';
  const {
    mx,
    rooms: [room],
  } = setup(roomId);
  vi.spyOn(room!, 'hasEncryptionStateEvent').mockReturnValue(true);
  const first = { ...raw(roomId, '$first', ''), type: 'm.room.encrypted', content: {} };
  const live = new MatrixEvent(first);
  await room!.addLiveEvents([live], { addToState: false });
  const second = { ...first, event_id: '$second' };
  vi.spyOn(repository, 'loadRoomOfflineEventBatch').mockResolvedValue({
    events: [second],
    roomScopeIds: new Set(),
  });
  vi.spyOn(repository, 'loadCachedEventsAcrossRoomScopes').mockImplementation(
    async (_session, _room, ids) =>
      new Map(ids.includes(second.event_id) ? [[second.event_id, second]] : [])
  );
  const decrypt = vi.spyOn(repository, 'decryptDetachedEvents').mockResolvedValue(undefined);
  const upload = vi.fn();
  const history = startRecallHistory(mx, 'fixture', vi.fn(), upload, vi.fn());
  try {
    await vi.waitFor(() =>
      expect(history.coverage()).toMatchObject({ warming: false, missingKeys: true })
    );
    const copies = decrypt.mock.calls.flatMap(([, detached]) => detached);
    const decrypted = copies.find((copy) => copy.getId() === first.event_id);
    const stillPending = copies.find((copy) => copy.getId() === second.event_id);
    expect(decrypted).toBeDefined();
    expect(stillPending).toBeDefined();
    expect(decrypted).not.toBe(live);
    vi.spyOn(decrypted!, 'getType').mockReturnValue('m.room.message');
    vi.spyOn(decrypted!, 'getClearContent').mockReturnValue({
      msgtype: 'm.text',
      body: 'Decrypted reply',
    });
    vi.spyOn(decrypted!, 'getOriginalContent').mockReturnValue({
      msgtype: 'm.text',
      body: 'Decrypted reply',
    });
    vi.spyOn(decrypted!, 'getContent').mockReturnValue({
      msgtype: 'm.text',
      body: 'Decrypted reply',
    });
    decrypted!.emit(MatrixEventEvent.Decrypted, decrypted!);
    await vi.waitFor(() =>
      expect([...history.entries.values()]).toEqual([
        expect.objectContaining({ text: 'Decrypted reply', encrypted: true }),
      ])
    );
    expect(upload).not.toHaveBeenCalled();
    expect(live.getClearContent()).toBeNull();
    expect(decrypted!.listenerCount(MatrixEventEvent.Decrypted)).toBe(0);
    expect(stillPending!.listenerCount(MatrixEventEvent.Decrypted)).toBe(1);
    history.stop();
    expect(stillPending!.listenerCount(MatrixEventEvent.Decrypted)).toBe(0);
  } finally {
    history.stop();
  }
});

it('keeps a separately readable encrypted reply searchable before its root and after redaction', async () => {
  const roomId = '!room:example.test';
  const { mx } = setup(roomId);
  const root = { ...raw(roomId, '$root', ''), type: 'm.room.encrypted', content: {} };
  const reply = { ...root, event_id: '$reply' };
  const events = [root, reply];
  vi.spyOn(repository, 'loadRoomOfflineEventBatch').mockResolvedValue({
    events,
    roomScopeIds: new Set(),
  });
  vi.spyOn(repository, 'loadCachedEventsAcrossRoomScopes').mockImplementation(
    async (_session, _room, ids) =>
      new Map(
        events
          .filter(({ event_id }) => ids.includes(event_id))
          .map((event) => [event.event_id, event])
      )
  );
  const keys = new Set<string>();
  const copies = new Map<string, MatrixEvent>();
  const applyKey = (event: MatrixEvent) => {
    const isReply = event.getId() === '$reply';
    const relation = isReply ? { rel_type: 'm.thread', event_id: '$root' } : null;
    const content = {
      msgtype: 'm.text',
      body: isReply ? 'Recovered reply' : 'Recovered root',
      ...(relation ? { 'm.relates_to': relation } : {}),
    };
    vi.spyOn(event, 'getType').mockReturnValue('m.room.message');
    vi.spyOn(event, 'getClearContent').mockReturnValue(content);
    vi.spyOn(event, 'getOriginalContent').mockReturnValue(content);
    vi.spyOn(event, 'getContent').mockReturnValue(content);
    vi.spyOn(event, 'getRelation').mockReturnValue(relation);
  };
  vi.spyOn(repository, 'decryptDetachedEvents').mockImplementation(async (_client, detached) => {
    for (const event of detached) {
      copies.set(event.getId()!, event);
      if (keys.has(event.getId()!)) applyKey(event);
    }
  });
  const release = (id: string) => {
    keys.add(id);
    const event = copies.get(id)!;
    applyKey(event);
    event.emit(MatrixEventEvent.Decrypted, event);
  };
  const changed = vi.fn();
  const send = vi.fn();
  const history = startRecallHistory(mx, 'fixture', changed, send, vi.fn());
  try {
    await vi.waitFor(() =>
      expect(history.coverage()).toMatchObject({ warming: false, missingKeys: true })
    );
    release('$reply');
    await vi.waitFor(() =>
      expect([...history.entries.values()]).toEqual([
        expect.objectContaining({
          text: 'Recovered reply',
          threadRootId: '$root',
          sourceIds: ['$reply'],
          encrypted: true,
        }),
      ])
    );
    const entry = [...history.entries.values()][0]!;
    expect(history.coverage().missingKeys).toBe(true);
    release('$root');
    await vi.waitFor(() =>
      expect(history.coverage()).toMatchObject({ passages: 2, missingKeys: false })
    );
    cacheChanges.notifyHistoryCacheChange('fixture', { roomId, ids: [], removed: ['$root'] });
    expect(history.current(entry)).toBe(true);
    expect([...history.entries.values()]).toEqual([entry]);
    await expect(history.evidence(entry)).resolves.toBeUndefined();
    expect(send).not.toHaveBeenCalled();
  } finally {
    history.stop();
  }
});

it.each(['leave', 'ban', 'delete'] as const)(
  'drops results on %s and rescans retained downloads after rejoining',
  async (loss) => {
    const roomId = '!retained:example.test';
    const mx = createClient({ baseUrl: `https://rejoin-${loss}.example.test`, userId: viewer });
    vi.spyOn(mx, 'getSyncState').mockReturnValue(SyncState.Syncing);
    const proof = deferred<{ joined_rooms: string[] }>();
    const server = vi.spyOn(mx, 'getJoinedRooms').mockReturnValue(proof.promise);
    const room = new Room(roomId, mx, viewer);
    const join = (id: string, ts: number) => {
      room.currentState.setStateEvents([
        new MatrixEvent({
          room_id: roomId,
          sender: viewer,
          state_key: viewer,
          type: 'm.room.member',
          event_id: id,
          origin_server_ts: ts,
          content: { membership: 'join' },
        }),
      ]);
      room.updateMyMembership(KnownMembership.Join);
      mx.emit(RoomEvent.MyMembership, room, KnownMembership.Join);
    };
    join('$joined', 1);
    mx.store.storeRoom(room);
    let engine = createSyncEngine({ mx });
    engine.start();
    const { sessionId } = engine;
    const old = raw(roomId, '$old', 'Retained download');
    const save = async () => {
      await repository.persistRoomChunkWithPreferLive({
        mx,
        sessionId,
        room,
        chunk: [old],
      });
    };
    const history = startRecallHistory(mx, sessionId, vi.fn(), vi.fn(), vi.fn());
    const expectPassages = (passages: number) =>
      vi.waitFor(() => expect(history.coverage()).toMatchObject({ warming: false, passages }), {
        timeout: 4_000,
      });
    try {
      await save();
      await expectPassages(1);
      engine = createSyncEngine({ mx });
      engine.start();
      await expectPassages(1);

      if (loss === 'delete') {
        mx.store.removeRoom(roomId);
        mx.emit(ClientEvent.DeleteRoom, roomId);
      } else {
        const membership = loss === 'ban' ? KnownMembership.Ban : KnownMembership.Leave;
        room.updateMyMembership(membership);
        mx.emit(RoomEvent.MyMembership, room, membership, KnownMembership.Join);
      }
      await expectPassages(0);
      expect(history.entries.size).toBe(0);
      mx.store.storeRoom(room);
      join('$rejoined', 2);
      await vi.waitFor(() => expect(server).toHaveBeenCalledOnce());
      await expectPassages(0);
      proof.resolve({ joined_rooms: [roomId] });
      await expectPassages(1);

      await clearRoomCachedContent(sessionId, roomId);
      await expectPassages(0);
      expect(history.entries.size).toBe(0);
      await save();
      await expectPassages(1);
      __setCacheStoreByteBudgetForTests(1);
      expect((await runCacheEvictionIfOverBudget(sessionId)).evictedRoomIds).toContain(roomId);
      await expectPassages(0);
    } finally {
      __setCacheStoreByteBudgetForTests(undefined);
      history.stop();
      engine.stop();
    }
  }
);

it.each(['archived', 'upgraded'] as const)(
  'purges vectors for a joined room when %s',
  async (change) => {
    const roomId = '!hidden:example.test';
    const session = `recall-hidden-${change}`;
    const { mx, room } = coldRoom(roomId);
    const event = raw(roomId, '$saved', 'Previously searchable');
    await saveRoomEventsToCacheCommitted(session, roomId, [event]);
    const vectors = () => recallRepository.readRecallVectorBlock(session, roomId);
    const vector = {
      roomId,
      key: 'saved',
      sourceIds: [event.event_id],
      signature: 'model',
      revision: 'digest',
      scale: 1 / 127,
      vector: Int8Array.of(127, 0),
    };
    const lease = captureCacheStoreWriteLease(session, roomId);
    const proof = new Map([[event.event_id, recallRawEvidence(event)!]]);
    expect(
      await recallRepository.writeRecallVectors(session, roomId, lease, proof, [vector], () => true)
    ).toBe(true);
    const history = startRecallHistory(mx, session, vi.fn(), vi.fn(), vi.fn());
    try {
      await vi.waitFor(() => expect(history.entries.size).toBe(1));
      expect((await vectors()).rows).toMatchObject([{ key: vector.key }]);
      if (change === 'archived') {
        const archived = new MatrixEvent({
          type: 'io.mindroom.archived',
          content: { archived: true },
        });
        room.addAccountData([archived]);
        mx.emit(RoomEvent.AccountData, archived, room);
      } else {
        const upgrade = new MatrixEvent({
          room_id: roomId,
          type: 'm.room.tombstone',
          state_key: '',
          sender: viewer,
          event_id: '$upgrade',
          content: { replacement_room: '!replacement:example.test' },
        });
        room.currentState.setStateEvents([upgrade]);
        mx.emit(RoomStateEvent.Events, upgrade, room.currentState, null);
      }
      expect(room.getMyMembership()).toBe(KnownMembership.Join);
      expect(history.entries.size).toBe(0);
      await vi.waitFor(async () => expect((await vectors()).rows).toEqual([]));
    } finally {
      history.stop();
    }
  }
);

it('projects partial coverage until the durable gap closes even after ordinary exhaustion', async () => {
  const roomId = '!coverage:example.test';
  const session = 'recall-coverage';
  vi.stubGlobal('BroadcastChannel', BroadcastChannel);
  const otherTab = new BroadcastChannel('mindroom-cache-history');
  const { mx } = setup(roomId);
  vi.spyOn(repository, 'loadRoomOfflineEventBatch').mockResolvedValue({
    events: [],
    roomScopeIds: new Set(),
  });
  await updateRoomOfflineProgress(session, roomId, { exhausted: true });
  const history = startRecallHistory(mx, session, vi.fn(), vi.fn(), vi.fn());
  try {
    await vi.waitFor(() =>
      expect(history.coverage()).toMatchObject({ warming: false, partial: false })
    );
    await markRoomTailDiscontinuity(session, roomId, { markedAt: 1, prevBatch: 'gap' });
    await vi.waitFor(() => expect(history.coverage().partial).toBe(true));
    // The other tab commits using the same writer but only signals through the channel.
    vi.spyOn(cacheChanges, 'notifyHistoryCacheChange').mockImplementation((sessionId, change) => {
      otherTab.postMessage({ sessionId, ...change });
    });
    await clearRoomTailDiscontinuity(session, roomId);
    await vi.waitFor(() => expect(history.coverage().partial).toBe(false));
  } finally {
    otherTab.close();
    history.stop();
  }
});

it.each(['replaced room', 'invalidated batch'] as const)(
  'does not publish durable tombstones from a stale Recall evidence read (%s)',
  async (scenario) => {
    const roomId = '!stale-proof:example.test';
    const session = `recall-${scenario}`;
    const {
      mx,
      rooms: [room],
    } = setup(roomId);
    const row = raw(roomId, '$redacted', 'Never publish this');
    vi.spyOn(repository, 'loadRoomOfflineEventBatch').mockResolvedValue({
      events: [row],
      roomScopeIds: new Set([row.event_id]),
    });
    vi.spyOn(repository, 'loadCachedEventsAcrossRoomScopes').mockResolvedValue(
      new Map([[row.event_id, row]])
    );
    const first = deferred<void>();
    const second = deferred<void>();
    const proof = new Set([row.event_id]);
    const read = vi
      .spyOn(recallRepository, 'readCachedRedactedEventIds')
      .mockImplementationOnce(async () => {
        await first.promise;
        return proof;
      })
      .mockImplementationOnce(async () => {
        await second.promise;
        return proof;
      });
    const published = vi.fn();
    const history = startRecallHistory(mx, session, vi.fn(), published, vi.fn());
    const active = scenario === 'replaced room' ? new Room(roomId, mx, viewer) : room!;
    try {
      await vi.waitFor(() => expect(read).toHaveBeenCalledOnce());
      if (active !== room) {
        active.updateMyMembership(KnownMembership.Join);
        vi.mocked(mx.getRoom).mockReturnValue(active);
        vi.mocked(mx.getRooms).mockReturnValue([active]);
        mx.emit(ClientEvent.Room, active);
      } else {
        cacheChanges.notifyHistoryCacheChange(session, { roomId, ids: [row.event_id] });
      }
      first.resolve();
      await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(2));
      expect(room!.redactedBundledEdits).toEqual(new Set());
      expect(active.redactedBundledEdits).toEqual(new Set());
      expect(published).not.toHaveBeenCalled();
    } finally {
      history.stop();
      first.resolve();
      second.resolve();
    }
  }
);

it('invalidates projections synchronously and strips tool markers when agent trust arrives', async () => {
  const id = '!trust:example.test';
  const sender = '@service:example.test';
  const { mx } = setup(id);
  const event = {
    ...raw(id, '$tools', '🔧 read_file [1] Useful answer.'),
    sender,
    content: {
      msgtype: 'm.text',
      body: '🔧 read_file [1] Useful answer.',
      format: 'org.matrix.custom.html',
      formatted_body: '<p>🔧 <code>read_file</code> [1]<br>Useful answer.</p>',
    },
  };
  vi.spyOn(repository, 'loadRoomOfflineEventBatch').mockResolvedValue({
    events: [event],
    roomScopeIds: new Set(),
  });
  vi.spyOn(repository, 'loadCachedEventsAcrossRoomScopes').mockResolvedValue(
    new Map([['$tools', event]])
  );
  const history = startRecallHistory(mx, 'recall-trust', vi.fn(), vi.fn(), vi.fn());
  const text = () => [...history.entries.values()].map((entry) => entry.text);
  try {
    await vi.waitFor(() => expect(text()).toEqual(['🔧 read_file [1] Useful answer.']));
    const original = [...history.entries.values()][0]!;
    setKnownMindroomAgents(viewer, new Set([sender]));
    expect(history.current(original)).toBe(false);
    await vi.waitFor(() => expect(text()).toEqual(['Useful answer.']));
    setKnownMindroomAgents(viewer, new Set());
    await vi.waitFor(() => expect(text()).toEqual(['🔧 read_file [1] Useful answer.']));
  } finally {
    history.stop();
    setKnownMindroomAgents(viewer, new Set());
  }
});

it('reprojects a RAM-only SDK thread title after trust refresh', async () => {
  const roomId = '!ram-title:example.test';
  const session = 'ram-only-sdk-thread-title';
  const { mx, room } = coldRoom(roomId);
  const rootId = '$root';
  const text = 'A retained kingfisher';
  const root = new MatrixEvent(raw(roomId, rootId, 'earlier conversation'));
  const relation = { rel_type: 'm.thread', event_id: rootId };
  const state = (eventId: string, type: EventType, content: Record<string, unknown>) =>
    new MatrixEvent({ ...raw(roomId, eventId, ''), type, sender: viewer, state_key: '', content });
  const notice = new MatrixEvent({
    ...raw(roomId, '$title', ''),
    type: EventType.RoomMessageEncrypted,
    origin_server_ts: 2,
    content: { algorithm: 'm.megolm.v1.aes-sha2', 'm.relates_to': relation },
  });
  notice['setClearData']({
    clearEvent: {
      type: EventType.RoomMessage,
      content: {
        msgtype: 'm.notice',
        body: text,
        'io.mindroom.thread_summary': { version: 1, summary: text },
        'm.relates_to': relation,
      },
    },
  });
  room.currentState.setStateEvents([
    state('$encryption', EventType.RoomEncryption, { algorithm: 'm.megolm.v1.aes-sha2' }),
  ]);
  mx.reEmitter.reEmit(room, [RoomStateEvent.Events]);
  const support = Thread.hasServerSideSupport;
  Thread.hasServerSideSupport = FeatureSupport.Stable;
  vi.spyOn(mx, 'supportsThreads').mockReturnValue(true);
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  reportCacheWriteError('fixture', new DOMException('Full', 'QuotaExceededError'));
  const stopTrust = registerTrustClient(mx);
  let stopTitles: (() => void) | undefined;
  let history: ReturnType<typeof startRecallHistory> | undefined;
  try {
    expect(await saveRoomEventsToCacheCommitted(session, roomId, [root.event])).toBe(false);
    expect(await saveThreadEventsToCacheCommitted(session, roomId, rootId, [notice.event])).toBe(
      false
    );
    await room.addLiveEvents(
      [
        root,
        ...Array.from(
          { length: 200 },
          (_, i) =>
            new MatrixEvent({
              ...raw(roomId, `$recent-${i}`, 'recent conversation'),
              origin_server_ts: i + 3,
            })
        ),
      ],
      { addToState: false }
    );
    room.processThreadedEvents([notice], false);
    expect(room.getLiveTimeline().getEvents().slice(-200)).not.toContain(root);
    stopTitles = keepThreadTitles(mx, session);
    expect(getThreadSummaryStateSnapshot(session, roomId).get(rootId)).toMatchObject({
      eventId: notice.getId(),
      summaryText: text,
    });
    const recall = (history = startRecallHistory(mx, session, vi.fn(), vi.fn(), vi.fn()));
    const title = () => [...recall.entries.values()].find(({ kind }) => kind === 'title');
    const settled = () => vi.waitFor(() => expect(recall.coverage().warming).toBe(false));
    await settled();
    expect(title()).toMatchObject({ eventId: rootId, text });

    room.currentState.setStateEvents([
      state('$power', EventType.RoomPowerLevels, { users: { [viewer]: 100 } }),
    ]);
    expect(recall.coverage().warming).toBe(true);
    await settled();
    expect(room.findEventById(rootId)).toBe(root);
    expect(room.findEventById(notice.getId()!)).toBe(notice);
    expect(title()).toMatchObject({ eventId: rootId, text });
  } finally {
    history?.stop();
    stopTitles?.();
    stopTrust();
    Thread.hasServerSideSupport = support;
    resetCacheHealthForTesting();
  }
});
