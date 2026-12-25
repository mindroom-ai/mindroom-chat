// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { BroadcastChannel } from 'node:worker_threads';
import { webcrypto } from 'node:crypto';
import {
  ClientEvent,
  createClient,
  KnownMembership,
  MatrixEventEvent,
  MatrixEvent,
  Room,
  RoomEvent,
  SyncState,
} from 'matrix-js-sdk';
import { afterEach, expect, it, vi } from 'vitest';
import { setKnownMindroomAgents } from '../matrix/protocol/agentTrustStore';
import { createSyncEngine } from '../event-store/engine/syncEngine';
import {
  __setCacheStoreByteBudgetForTests,
  runCacheEvictionIfOverBudget,
  clearRoomCachedContent,
  markRoomTailDiscontinuity,
  clearRoomTailDiscontinuity,
} from '../event-store/cache/db';
import { saveRoomChunkToCacheCommitted } from '../event-store/cache/db/cacheStoreEvents';
import { updateRoomOfflineProgress } from '../event-store/cache/db/cacheStoreMeta';
import { serializeEventsForCache } from '../event-store/cache/eventCacheEditUtils';
import {
  captureRecallObservation,
  recordRecallSync,
  revokeRecallAccess,
} from '../event-store/cache/db/cacheStoreRecallAccess';
import * as cacheChanges from '../event-store/cache/historyCacheChanges';
import * as recallRepository from '../event-store/cache/recallRepository';
import * as repository from '../event-store/cache/eventRepository';
import { openCachedRoomPermalink } from '../timeline/roomCachedPermalink';
import { createThreadOpenTargetSession } from '../threads/open/threadOpenTargetEvent';
import { startRecallHistory } from './recallHistory';
import { RecallIndex } from './recallIndex';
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
  vi.spyOn(repository, 'bindRecallAccess').mockResolvedValue('fixture-grant');
  vi.spyOn(recallRepository, 'readExactRecallEvidence').mockImplementation(
    async (_session, _room, ids) => ({ admitted: new Set(ids), redacted: new Set() })
  );
  return { mx, rooms };
};

const coldRoom = (roomId: string) => {
  const {
    mx,
    rooms: [room],
  } = setup(roomId);
  vi.mocked(repository.bindRecallAccess).mockRestore();
  vi.mocked(recallRepository.readExactRecallEvidence).mockRestore();
  vi.stubGlobal('matchMedia', () => ({ matches: false }));
  vi.spyOn(mx, 'getSyncState').mockReturnValue(SyncState.Syncing);
  room!.currentState.setStateEvents([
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

it('indexes a downloaded message when the same membership is redelivered during bind', async () => {
  const roomId = '!redelivered:example.test';
  const sessionId = 'recall-redelivered-membership';
  const { mx, room } = coldRoom(roomId);
  const message = raw(roomId, '$saved', 'Downloaded prose');
  const observation = await captureRecallObservation(sessionId, mx, room);
  await repository.persistRoomChunkWithPreferLive({
    sessionId,
    mx,
    room,
    chunk: [message],
    recallObservation: observation.forEvents([message]),
  });
  await updateRoomOfflineProgress(sessionId, roomId, { exhausted: true });
  const { event } = room.getMember(viewer)!.events.member!;
  const bind = repository.bindRecallAccess;
  const binding = vi.spyOn(repository, 'bindRecallAccess').mockImplementationOnce((...args) => {
    const result = bind(...args);
    room.currentState.setStateEvents([new MatrixEvent({ ...event })]);
    return result;
  });
  const history = startRecallHistory(mx, sessionId, vi.fn(), vi.fn(), vi.fn());
  try {
    await vi.waitFor(() => {
      expect(binding).toHaveBeenCalledOnce();
      expect(history.coverage()).toMatchObject({ rooms: 1, warming: false, limited: false });
    });
    expect([...history.entries.values()]).toMatchObject([
      { eventId: '$saved', text: message.content.body },
    ]);
    expect(history.coverage().partial).toBe(false);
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

it.each(['bundled', 'standalone', 'unreceipted bundle', 'changed after projection'] as const)(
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
      const events = snapshot && scenario !== 'unreceipted bundle' ? [root, edit] : [original];
      const observation = await captureRecallObservation(session, mx, room);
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
          recallObservation: observation.forEvents(events),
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
    if (scenario === 'unreceipted bundle') {
      // The room row alone was receipted, not the winning replacement in meta.
      await expect(jump()).resolves.toBe(false);
      expect(open).not.toHaveBeenCalled();
      return;
    }
    const provider = fixtureProvider();
    const history = startRecallHistory(mx, session, vi.fn(), vi.fn(), vi.fn());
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
      if (scenario === 'standalone') {
        // A projection from before a receipt change is only a candidate hint.
        vi.spyOn(cacheChanges, 'notifyHistoryCacheChange').mockImplementation(() => {});
        await revokeRecallAccess(session, roomId);
        const renewed = await captureRecallObservation(session, mx, room);
        await recordRecallSync(session, roomId, renewed.forEvents([original]));
        expect(history.current(entry)).toBe(true);
        open.mockClear();
        await expect(jump()).resolves.toBe(false);
        expect(open).not.toHaveBeenCalled();
      }
    } finally {
      meaning.stop();
      history.stop();
    }
  }
);

it.each(['restart', 'committed while open'] as const)(
  'withholds an original behind a saved but unreceipted edit (%s)',
  async (scenario) => {
    const roomId = '!revision:example.test';
    const session = `recall-unverified-edit-${scenario}`;
    const { mx, room } = coldRoom(roomId);
    const original = { ...raw(roomId, '$original', 'Obsolete walrus'), origin_server_ts: 2 };
    const replacement = (eventId: string, body: string, ts: number) => ({
      ...raw(roomId, eventId, `* ${body}`),
      origin_server_ts: ts,
      content: {
        msgtype: 'm.text',
        body: `* ${body}`,
        'm.new_content': { msgtype: 'm.text', body },
        'm.relates_to': { rel_type: 'm.replace', event_id: original.event_id },
      },
    });
    const edit = replacement('$edit', 'Current narwhal', 3);
    const old = replacement('$older', 'Unrelated porpoise', 1);
    const forged = { ...replacement('$forged', 'Unrelated dolphin', 4), sender: viewer };
    const redaction = {
      ...raw(roomId, '$redaction', ''),
      type: 'm.room.redaction',
      origin_server_ts: 5,
      redacts: edit.event_id,
      content: { redacts: edit.event_id },
    };
    const writeLease = repository.captureCacheStoreWriteLease(session, roomId);
    const observe = async () => captureRecallObservation(session, mx, room);
    expect(
      await saveRoomChunkToCacheCommitted({
        sessionId: session,
        roomId,
        writeLease,
        roomSave: { rawEvents: [original] },
        threadSaves: [{ threadId: '$thread', rawEvents: [old, forged] }],
        recallObservation: (await observe()).forEvents([original]),
      })
    ).toBe(true);
    const saveEdit = async () => {
      // Reconciliation writes the standalone row, but did not observe it on the authenticated wire.
      expect(
        await saveRoomChunkToCacheCommitted({
          sessionId: session,
          roomId,
          writeLease,
          threadSaves: [{ threadId: '$thread', rawEvents: [edit] }],
        })
      ).toBe(true);
    };
    if (scenario === 'restart') await saveEdit();
    const provider = fixtureProvider();
    let meaning: ReturnType<typeof createRecallMeaning> | undefined;
    const history = startRecallHistory(
      mx,
      session,
      vi.fn(),
      (entry) => meaning?.put(entry),
      (key) => meaning?.remove(key)
    );
    const index = new RecallIndex();
    vi.spyOn(history.worker, 'send').mockImplementation(async (work) => {
      if (work.action === 'search')
        return { id: 0, ranks: index.search(work.query, work.titlesOnly) };
      if (work.action !== 'update') return undefined;
      work.removes.forEach((key) => index.remove(key));
      return {
        id: 0,
        admitted: work.puts.filter(({ key, parts }) => index.put(key, parts)).map(({ key }) => key),
      };
    });
    const keyword = (query: string) =>
      history.worker.send({ action: 'search', query, titlesOnly: false });
    const startMeaning = () => {
      meaning = createRecallMeaning(mx, session, history, () => true, vi.fn(), vi.fn());
      meaning.ready(provider);
      history.entries.forEach((entry) => meaning?.put(entry));
    };
    const settle = async () => vi.waitFor(() => expect(history.coverage().warming).toBe(false));
    try {
      if (scenario === 'committed while open') {
        await settle();
        expect((await keyword('walrus'))?.ranks).toHaveLength(1);
        startMeaning();
        await saveEdit();
      } else startMeaning();
      await settle();
      await new Promise((resolve) => window.setTimeout(resolve, 850));
      const open = vi.fn(() => true);
      await expect(
        openCachedRoomPermalink(
          mx,
          room,
          writeLease,
          original.event_id,
          () => true,
          () => true,
          open
        )
      ).resolves.toBe(false);
      expect(open).not.toHaveBeenCalled();
      expect({
        passages: history.entries.size,
        oldHits: (await keyword('walrus'))?.ranks,
        unverifiedHits: (await keyword('narwhal'))?.ranks,
        sends: provider.embed.mock.calls.map((call) => call.slice(0, 2)),
      }).toEqual({ passages: 0, oldHits: [], unverifiedHits: [], sends: [] });

      if (scenario === 'restart') {
        await recordRecallSync(session, roomId, (await observe()).forEvents([edit]));
      } else {
        expect(
          await saveRoomChunkToCacheCommitted({
            sessionId: session,
            roomId,
            writeLease,
            roomSave: { rawEvents: [redaction] },
          })
        ).toBe(true);
      }
      const restored =
        scenario === 'restart' ? edit.content['m.new_content'].body : original.content.body;
      const token = scenario === 'restart' ? 'narwhal' : 'walrus';
      await vi.waitFor(async () => expect((await keyword(token))?.ranks).toHaveLength(1));
      await vi.waitFor(
        () =>
          expect(provider.embed).toHaveBeenCalledExactlyOnceWith(
            'document',
            [restored],
            expect.any(AbortSignal),
            expect.any(Function)
          ),
        { timeout: 2000 }
      );
    } finally {
      meaning?.stop();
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
    const observation = await captureRecallObservation(session, mx, room);
    expect(
      await saveRoomChunkToCacheCommitted({
        sessionId: session,
        roomId,
        writeLease: lease,
        roomSave: { rawEvents: kind === 'message' ? [original, ...filler] : filler },
        threadSaves: [{ threadId, rawEvents: kind === 'reply' ? [original, edit] : [edit] }],
        recallObservation: observation.forEvents([original, edit]),
      })
    ).toBe(true);
    const read = repository.loadRoomOfflineEventBatch;
    let releasePage!: () => void;
    const held = new Promise<void>((resolve) => {
      releasePage = resolve;
    });
    const later = vi.fn();
    vi.spyOn(repository, 'loadRoomOfflineEventBatch').mockImplementation(async (...args) => {
      const page = await read(...args);
      if (args[2]) {
        later(page.events.map(({ event_id }) => event_id));
        await held;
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
      releasePage();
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
      releasePage();
      meaning?.stop();
      history.stop();
    }
  }
);

it.each([
  'key',
  'superseded',
  'standalone',
  'unreceipted standalone',
  'original unlocks first',
  'initially unlocked',
  'unreceipted bundle already unlocked',
  'unreceipted bundle unlocks first',
] as const)(
  'reprojects locked SDK events and edits without indexing old text (%s)',
  async (scenario) => {
    const roomId = '!bundled:example.test';
    const missingBundle =
      scenario === 'unreceipted bundle already unlocked' ||
      scenario === 'unreceipted bundle unlocks first';
    const session = missingBundle ? `recall-${scenario}` : 'fixture';
    const { mx, room } = missingBundle
      ? coldRoom(roomId)
      : (() => {
          const { mx, rooms } = setup(roomId);
          return { mx, room: rooms[0]! };
        })();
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
    const initiallyUnlocked =
      scenario === 'initially unlocked' || scenario === 'unreceipted bundle already unlocked';
    if (initiallyUnlocked) decryptParent(liveParent);
    const liveEdit = new MatrixEvent(wire);
    const standalone = scenario === 'standalone' || scenario === 'unreceipted standalone';
    let editReceipted = scenario !== 'unreceipted standalone';
    if (!missingBundle) {
      vi.mocked(recallRepository.readExactRecallEvidence).mockImplementation(
        async (_session, _room, ids) => ({
          admitted: new Set(ids.filter((id) => id !== wire.event_id || editReceipted)),
          redacted: new Set(),
        })
      );
    }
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
    if (missingBundle) {
      const observation = await captureRecallObservation(session, mx, room);
      expect(
        await saveRoomChunkToCacheCommitted({
          sessionId: session,
          roomId,
          writeLease: repository.captureCacheStoreWriteLease(session, roomId),
          roomSave: { rawEvents: rows },
          recallObservation: observation.forEvents([original, unrelated]),
        })
      ).toBe(true);
    } else {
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
    }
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
          if (
            scenario !== 'original unlocks first' &&
            scenario !== 'unreceipted bundle unlocks first'
          ) {
            decryptParent(copy);
          }
        }
      }
    });
    const send = vi.fn();
    const history = startRecallHistory(mx, session, vi.fn(), send, vi.fn());
    const worker = vi.spyOn(history.worker, 'send');
    const postedText = () =>
      worker.mock.calls.flatMap(([work]) =>
        work.action === 'update'
          ? work.puts.flatMap(({ parts }) => parts.map(({ text }) => text))
          : []
      );
    try {
      if (missingBundle) {
        if (!initiallyUnlocked) {
          await vi.waitFor(() =>
            expect(history.coverage()).toMatchObject({ warming: false, missingKeys: true })
          );
          reads.mockClear();
          decryptParent(liveParent);
          mx.emit(MatrixEventEvent.Decrypted, liveParent);
          await vi.waitFor(() =>
            expect(reads).toHaveBeenCalledWith(
              session,
              roomId,
              [original.event_id],
              undefined,
              'background',
              true
            )
          );
        }
        await vi.waitFor(() =>
          expect(history.coverage()).toMatchObject({ warming: false, missingKeys: false })
        );
        expect([...history.entries.values()].map(({ text }) => text)).toEqual([
          'Unchanged private text',
        ]);
        expect(postedText()).toContain('Unchanged private text');
        expect(postedText()).not.toContain('Previous private text');
        expect(editCopy).toBeUndefined();
        expect(send).not.toHaveBeenCalledWith(expect.objectContaining({ eventId: '$original' }));

        const observation = await captureRecallObservation(session, mx, room);
        const receipt = observation.forEvents([wire]);
        expect(receipt?.ids).toEqual([wire.event_id]);
        const committed = vi.fn();
        const stop = recallRepository.subscribeHistoryCacheChanges(session, committed);
        try {
          await recordRecallSync(session, roomId, receipt);
          expect(committed).toHaveBeenCalledWith(
            expect.objectContaining({ roomId, ids: [wire.event_id] })
          );
        } finally {
          stop();
        }
      }
      if (!editReceipted) {
        await vi.waitFor(() =>
          expect(history.coverage()).toMatchObject({ warming: false, missingKeys: false })
        );
        expect([...history.entries.values()].map(({ text }) => text)).toEqual([
          'Unchanged private text',
        ]);
        expect(editCopy).toBeUndefined();
        editReceipted = true;
        cacheChanges.notifyHistoryCacheChange('fixture', { roomId, ids: [wire.event_id] });
      }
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
            undefined,
            'background',
            true
          );
          expect(history.coverage().warming).toBe(false);
        });
        expect([...history.entries.values()].map(({ text }) => text)).toEqual([
          'Unchanged private text',
        ]);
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
        scenario === 'original unlocks first' || missingBundle || initiallyUnlocked
          ? clear.content
          : null
      );
      expect(liveParent.replacingEvent()).toBeNull();
      expect(liveEdit.getClearContent()).toBeNull();
      expect(send).not.toHaveBeenCalledWith(expect.objectContaining({ eventId: '$original' }));
      expect(JSON.stringify(rows)).not.toContain('Current private text');
      if (missingBundle) {
        expect(postedText()).toContain('Current private text');
        expect(postedText()).not.toContain('Previous private text');
        return;
      }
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

it('rescans retained downloads after replacing the engine but not after rejoin or a cache clear', async () => {
  const roomId = '!retained:example.test';
  const mx = createClient({ baseUrl: 'https://replacement.example.test', userId: viewer });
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
  vi.spyOn(mx, 'getRoom').mockReturnValue(room);
  vi.spyOn(mx, 'getRooms').mockReturnValue([room]);
  let engine = createSyncEngine({ mx });
  engine.start();
  const { sessionId } = engine;
  const old = raw(roomId, '$old', 'Retained download');
  const save = async () => {
    const observation = await captureRecallObservation(sessionId, mx, room);
    await repository.persistRoomChunkWithPreferLive({
      mx,
      sessionId,
      room,
      chunk: [old],
      recallObservation: observation.forEvents([old]),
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

    await revokeRecallAccess(sessionId, roomId);
    join('$rejoined', 2);
    await expectPassages(0);
    await save();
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
});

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
  // Establish a real access record; the ordinary cursor was downloaded under this grant.
  vi.mocked(repository.bindRecallAccess).mockRestore();
  const room = mx.getRoom(roomId)!;
  room.currentState.setStateEvents([
    new MatrixEvent({
      room_id: roomId,
      sender: viewer,
      state_key: viewer,
      type: 'm.room.member',
      event_id: '$joined',
      origin_server_ts: 1,
      content: { membership: 'join' },
    }),
  ]);
  await repository.bindRecallAccess(session, mx, room);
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
    let releaseFirst!: () => void;
    let releaseSecond!: () => void;
    const first = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const second = new Promise<void>((resolve) => {
      releaseSecond = resolve;
    });
    const proof = {
      admitted: new Set<string>(),
      redacted: new Set([row.event_id]),
    };
    const read = vi
      .mocked(recallRepository.readExactRecallEvidence)
      .mockImplementationOnce(async () => {
        await first;
        return proof;
      })
      .mockImplementationOnce(async () => {
        await second;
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
      releaseFirst();
      await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(2));
      expect(room!.redactedBundledEdits).toEqual(new Set());
      expect(active.redactedBundledEdits).toEqual(new Set());
      expect(published).not.toHaveBeenCalled();
    } finally {
      history.stop();
      releaseFirst();
      releaseSecond();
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
