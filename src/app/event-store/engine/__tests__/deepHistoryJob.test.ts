import { filterRecallObservations } from '../../cache/db/__tests__/recallObservations';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import 'fake-indexeddb/auto';
import { IDBFactory, IDBObjectStore } from 'fake-indexeddb';
import { createClient, Direction, KnownMembership, MatrixEvent, Room } from 'matrix-js-sdk';
import type { IEvent, IRoomEvent, MatrixClient } from 'matrix-js-sdk';
import { saveAttachmentOwner } from '../../cache/__tests__/attachmentFixtures';
import { createBackfillScheduler } from '../backfillScheduler';
import { createGapFillExecutor } from '../gapFillExecutor';
import { enqueueRoomDeepHistoryJob } from '../deepHistoryJob';
import { StateEvent } from '../../../matrix/types/room';
import {
  captureCacheStoreWriteLease,
  clearRoomCachedContent,
  loadCachedRoomEvent,
  loadRoomTailDiscontinuity,
  markRoomTailDiscontinuity,
  loadLatestCachedThreadEvents,
  openCacheStore,
  readSessionTotalCachedBytes,
  resetCacheStoreForTesting,
} from '../../cache/db';
import { getCacheProbeSnapshot, resetCacheProbe } from '../../cache/cacheProbe';
import {
  bindRecallAccess,
  readRecallVerification,
  revokeRecallAccess,
} from '../../cache/db/cacheStoreRecallAccess';
import { readRoomOfflineProgress, updateRoomOfflineProgress } from '../../cache/db/cacheStoreMeta';
import {
  clearThreadOpenSeedSnapshotsForTests,
  getThreadOpenSeedSnapshot,
} from '../../cache/threadOpenSeedCache';

const SESSION_ID = 'session-p43';

// A job with the lease, run check and page reservation the offline controller passes.
const deepHistory = (
  args: Omit<
    Parameters<typeof enqueueRoomDeepHistoryJob>[0],
    'writeLease' | 'canRun' | 'reservePage'
  >
) =>
  enqueueRoomDeepHistoryJob({
    writeLease: captureCacheStoreWriteLease(args.sessionId, args.roomId),
    canRun: () => true,
    reservePage: () => ({ limit: 200, settle: () => undefined }),
    ...args,
  });

// ISSUE-207 P7.2 audit finding #3: deep-history now maps each raw
// chunk event through `createPreferLiveEventMapper` before persisting.
// `findEventById` is required on the room stub (returns null → mapper
// stays on the "clone the raw event" branch for these unit fixtures,
// which never simulate a live SDK instance).
const makeRoom = (
  roomId: string,
  createSender: string,
  encrypted = false,
  liveBackToken: string | undefined = undefined
): Room =>
  ({
    roomId,
    findEventById: () => null,
    redactedBundledEdits: new Set<string>(),
    getThread: () => null,
    hasEncryptionStateEvent: () => encrypted,
    getLiveTimeline: () => ({
      getState: () => ({
        getStateEvents: (eventType: StateEvent) => {
          if (eventType !== StateEvent.RoomCreate) return undefined;
          return { getSender: () => createSender } as unknown as MatrixEvent;
        },
      }),
      getPaginationToken: (dir: Direction) => (dir === Direction.Backward ? liveBackToken : null),
    }),
    getLastActiveTimestamp: () => 0,
  }) as unknown as Room;

type MockClient = MatrixClient & {
  __rooms: Map<string, Room>;
  __calls: Array<{ roomId: string; fromToken: string | null; limit: number | undefined }>;
};

const rawEvent = (id: string, ts: number): IRoomEvent => ({
  event_id: id,
  origin_server_ts: ts,
  type: 'm.room.message',
  sender: '@alice:mindroom.chat',
  room_id: '!room:mindroom.chat',
  content: { body: id },
});

const rawThreadReply = (id: string, ts: number, threadRootId: string): Partial<IEvent> => ({
  event_id: id,
  origin_server_ts: ts,
  type: 'm.room.message',
  sender: '@alice:mindroom.chat',
  room_id: '!room:mindroom.chat',
  content: {
    body: id,
    'm.relates_to': { event_id: threadRootId, rel_type: 'm.thread' },
  },
});

const createMockClient = (
  responder: (call: number) => { end?: string; chunk: Partial<IEvent>[] }
): MockClient => {
  const rooms = new Map<string, Room>();
  const calls: MockClient['__calls'] = [];
  const client = {
    getDomain: () => 'mindroom.chat',
    getRoom: (roomId: string) => rooms.get(roomId) ?? null,
    // ISSUE-207 P7.2 audit finding #3: preferLive mapper is resolved via
    // this hook inside `persistRoomChunkWithPreferLive`.
    getEventMapper: () => (raw: Partial<IEvent>) => new MatrixEvent(raw),
    createMessagesRequest: vi
      .fn()
      .mockImplementation(
        async (roomId: string, fromToken: string | null, limit: number, _dir: Direction) => {
          calls.push({ roomId, fromToken, limit });
          return responder(calls.length - 1);
        }
      ),
    __rooms: rooms,
    __calls: calls,
  } as unknown as MockClient;
  return client;
};

describe('enqueueRoomDeepHistoryJob (ISSUE-207 P4.3)', () => {
  beforeEach(() => {
    globalThis.indexedDB = new IDBFactory();
    resetCacheStoreForTesting();
    resetCacheProbe();
    clearThreadOpenSeedSnapshotsForTests();
  });
  afterEach(() => {
    resetCacheStoreForTesting();
    resetCacheProbe();
    clearThreadOpenSeedSnapshotsForTests();
  });

  it('fetches one page backward per job and persists each page', async () => {
    const mx = createMockClient((call) => {
      if (call === 0) return { end: 'tok-1', chunk: [rawEvent('$a', 1), rawEvent('$b', 2)] };
      if (call === 1) return { end: 'tok-2', chunk: [rawEvent('$c', 3)] };
      return { chunk: [] }; // end undefined → stop
    });
    mx.__rooms.set('!room:mindroom.chat', makeRoom('!room:mindroom.chat', '@alice:mindroom.chat'));

    const scheduler = createBackfillScheduler({ mx });
    await deepHistory({
      mx,
      sessionId: SESSION_ID,
      scheduler,
      roomId: '!room:mindroom.chat',
    });
    await deepHistory({
      mx,
      sessionId: SESSION_ID,
      scheduler,
      roomId: '!room:mindroom.chat',
    });

    expect(mx.__calls.map((call) => call.fromToken)).toEqual([null, 'tok-1']);
    for (const id of ['$a', '$b', '$c']) {
      // eslint-disable-next-line no-await-in-loop
      const row = await loadCachedRoomEvent(SESSION_ID, '!room:mindroom.chat', id);
      expect(row?.event_id).toBe(id);
    }
    expect(getCacheProbeSnapshot().schedulerCompleted).toBe(2);
  });

  it('advances past an all-foreign page without saving or counting its events', async () => {
    const roomId = '!room:mindroom.chat';
    const foreign = { ...rawEvent('$foreign', 1), room_id: '!other:example.test' };
    const mx = createMockClient((call) => ({
      end: call === 0 ? 'next' : undefined,
      chunk: call === 0 ? [foreign] : [foreign, rawEvent('$local', 2)],
    }));
    mx.__rooms.set(roomId, makeRoom(roomId, '@alice:mindroom.chat'));
    const scheduler = createBackfillScheduler({ mx });
    const settle = vi.fn();
    const run = () =>
      enqueueRoomDeepHistoryJob({
        mx,
        sessionId: SESSION_ID,
        scheduler,
        roomId,
        writeLease: captureCacheStoreWriteLease(SESSION_ID, roomId),
        canRun: () => true,
        reservePage: () => ({ limit: 200, settle }),
      });

    expect(await run()).toEqual({ events: [], exhausted: false });
    expect(await readRoomOfflineProgress(SESSION_ID, roomId)).toMatchObject({
      nextToken: 'next',
      savedEvents: 0,
    });
    expect(await run()).toMatchObject({ events: [expect.any(MatrixEvent)], exhausted: true });
    expect(mx.__calls.map((call) => call.fromToken)).toEqual([null, 'next']);
    expect(await readRoomOfflineProgress(SESSION_ID, roomId)).toMatchObject({ savedEvents: 1 });
    expect(settle.mock.calls).toEqual([[0], [1]]);
    expect(await loadCachedRoomEvent(SESSION_ID, roomId, '$foreign')).toBeUndefined();
    expect(await loadCachedRoomEvent(SESSION_ID, roomId, '$local')).toBeDefined();
  });

  it('persists thread replies from swept chunks into their thread cache scopes (2026-07-06 eager-cache fix)', async () => {
    // The cold-start regression: the deep-history sweep downloads all
    // room history — thread replies included — but used to persist ONLY
    // the room scope (serializeRoomCacheEvents filters thread activity),
    // throwing the thread content away. Opening a thread then re-
    // downloaded everything the sweep had already fetched. The sweep
    // must teach the thread caches from the same chunks.
    const root = rawEvent('$root', 10);
    const reply1 = rawThreadReply('$reply-1', 20, '$root');
    const reply2 = rawThreadReply('$reply-2', 30, '$root');
    const mx = createMockClient((call) => {
      if (call === 0) return { end: 'tok-1', chunk: [reply2, reply1, root] };
      return { chunk: [] };
    });
    const room = makeRoom('!room:mindroom.chat', '@alice:mindroom.chat');
    mx.__rooms.set('!room:mindroom.chat', room);

    const scheduler = createBackfillScheduler({ mx });
    const db = (await openCacheStore(SESSION_ID))!;
    const transactions = vi.spyOn(db, 'transaction');
    await deepHistory({
      mx,
      sessionId: SESSION_ID,
      scheduler,
      roomId: '!room:mindroom.chat',
    });
    expect(transactions.mock.calls.filter(([, mode]) => mode === 'readwrite')).toHaveLength(1);
    expect(await readRoomOfflineProgress(SESSION_ID, room.roomId)).toMatchObject({
      nextToken: 'tok-1',
      savedEvents: 3,
    });

    // Thread scope holds the replies, with the tail claim recorded (the
    // sweep descends from the live tail, so every encountered thread's
    // newest replies are covered) and NO completeness over-claim.
    const threadPage = await loadLatestCachedThreadEvents(
      SESSION_ID,
      '!room:mindroom.chat',
      '$root',
      10
    );
    expect(threadPage.events.map((event) => event.event_id)).toEqual(['$reply-1', '$reply-2']);
    expect(threadPage.tailLoaded).toBe(true);
    expect(threadPage.snapshotComplete).toBe(false);
    expect(threadPage.relationSnapshotComplete).toBe(false);

    // Room scope keeps its existing shape: root persisted, thread-only
    // replies still filtered out of the room slice.
    const rootRow = await loadCachedRoomEvent(SESSION_ID, '!room:mindroom.chat', '$root');
    expect(rootRow?.event_id).toBe('$root');
    const replyRow = await loadCachedRoomEvent(SESSION_ID, '!room:mindroom.chat', '$reply-1');
    expect(replyRow).toBeUndefined();

    // The in-memory seed store must NOT pin sweep events (a 10k-event
    // sweep would otherwise leak its whole mapped batch into memory).
    expect(getThreadOpenSeedSnapshot(room, '$root')).toHaveLength(0);
  });

  it('allows encrypted history through SDK mapping', async () => {
    const mx = createMockClient(() => ({ chunk: [] }));
    mx.__rooms.set(
      '!e2e:mindroom.chat',
      makeRoom('!e2e:mindroom.chat', '@alice:mindroom.chat', true)
    );
    const scheduler = createBackfillScheduler({ mx });

    await deepHistory({
      mx,
      sessionId: SESSION_ID,
      scheduler,
      roomId: '!e2e:mindroom.chat',
    });

    expect(mx.__calls.length).toBe(1);
  });

  it('deduplicates concurrent deep-history requests (AC8)', async () => {
    // Slow-response mock so both enqueues land while the first job is
    // still in-flight.
    const rooms = new Map<string, Room>();
    rooms.set('!room:mindroom.chat', makeRoom('!room:mindroom.chat', '@alice:mindroom.chat'));
    const mx = {
      getDomain: () => 'mindroom.chat',
      getRoom: (roomId: string) => rooms.get(roomId) ?? null,
      createMessagesRequest: vi.fn().mockImplementation(
        () =>
          new Promise((resolve) => {
            setTimeout(() => resolve({ chunk: [] }), 30);
          })
      ),
    } as unknown as MatrixClient;
    const scheduler = createBackfillScheduler({ mx });

    const first = deepHistory({
      mx,
      sessionId: SESSION_ID,
      scheduler,
      roomId: '!room:mindroom.chat',
    });
    const second = deepHistory({
      mx,
      sessionId: SESSION_ID,
      scheduler,
      roomId: '!room:mindroom.chat',
    });
    expect(second).toBe(first);
    expect(getCacheProbeSnapshot().schedulerDeduped).toBe(1);

    await first;
  });

  it('asks for no more events than its page reservation allows', async () => {
    const mx = createMockClient(() => ({ chunk: [] }));
    mx.__rooms.set('!room:mindroom.chat', makeRoom('!room:mindroom.chat', '@alice:mindroom.chat'));

    await enqueueRoomDeepHistoryJob({
      mx,
      sessionId: SESSION_ID,
      scheduler: createBackfillScheduler({ mx }),
      roomId: '!room:mindroom.chat',
      writeLease: captureCacheStoreWriteLease(SESSION_ID, '!room:mindroom.chat'),
      canRun: () => true,
      reservePage: () => ({ limit: 50, settle: () => undefined }),
    });

    expect(mx.__calls.map((call) => call.limit)).toEqual([50]);
  });

  it('saves thread replies even when SDK room pagination already passed them', async () => {
    const mx = createMockClient(() => ({ chunk: [] }));
    const reply = rawThreadReply('$missed-reply', 20, '$root');
    vi.mocked(mx.createMessagesRequest).mockImplementation(async (_roomId, from) => ({
      chunk: from === null ? [reply as IEvent] : [],
    }));
    mx.__rooms.set(
      '!room:mindroom.chat',
      makeRoom('!room:mindroom.chat', '@alice:mindroom.chat', false, 'live-back-token')
    );
    const scheduler = createBackfillScheduler({ mx });

    await deepHistory({
      mx,
      sessionId: SESSION_ID,
      scheduler,
      roomId: '!room:mindroom.chat',
    });

    const page = await loadLatestCachedThreadEvents(SESSION_ID, '!room:mindroom.chat', '$root', 10);
    expect(page.events.map((event) => event.event_id)).toEqual(['$missed-reply']);
    expect(mx.createMessagesRequest).toHaveBeenCalledWith(
      '!room:mindroom.chat',
      null,
      200,
      Direction.Backward
    );
  });

  it('resumes from the committed page after failure with a new scheduler', async () => {
    const mx = createMockClient((call) => {
      if (call === 0) return { end: 'older-1', chunk: [rawEvent('$saved', 1)] };
      if (call === 1) throw new Error('offline');
      return { chunk: [] };
    });
    mx.__rooms.set('!room:mindroom.chat', makeRoom('!room:mindroom.chat', '@alice:mindroom.chat'));
    const args = { mx, sessionId: SESSION_ID, roomId: '!room:mindroom.chat' };
    await deepHistory({ ...args, scheduler: createBackfillScheduler({ mx }) });
    await expect(
      deepHistory({ ...args, scheduler: createBackfillScheduler({ mx }) })
    ).rejects.toThrow('offline');
    expect(await loadCachedRoomEvent(SESSION_ID, args.roomId, '$saved')).toBeDefined();
    resetCacheStoreForTesting();
    await deepHistory({ ...args, scheduler: createBackfillScheduler({ mx }) });
    expect(mx.__calls.map((call) => call.fromToken)).toEqual([null, 'older-1', 'older-1']);
  });

  it('bounds pagination checkpoints while rejecting recent token cycles', async () => {
    const mx = createMockClient((call) => ({
      end: call < 20 ? 'token-' + (call + 1) : 'token-19',
      chunk: [rawEvent('$page-' + call, call + 1)],
    }));
    const roomId = '!room:mindroom.chat';
    mx.getEventMapper = () => (event) => new MatrixEvent(event);
    mx.__rooms.set(roomId, makeRoom(roomId, '@alice:mindroom.chat'));
    const args = { mx, sessionId: SESSION_ID, scheduler: createBackfillScheduler({ mx }), roomId };
    for (let i = 0; i < 20; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      await deepHistory(args);
    }
    const progress = await readRoomOfflineProgress(SESSION_ID, roomId);
    expect(progress.savedEvents).toBe(20);
    expect(progress.recentTokens!.length).toBeLessThanOrEqual(8);
    expect(progress.nextToken).toBe('token-20');
    await expect(deepHistory(args)).rejects.toThrow('History pagination did not advance');
    expect(await readRoomOfflineProgress(SESSION_ID, roomId)).toEqual(progress);
    expect(await loadCachedRoomEvent(SESSION_ID, roomId, '$page-20')).toBeUndefined();
  });

  it('attributes an edit to a reply first encountered on a later history page', async () => {
    const edit = {
      ...rawEvent('$edit', 30),
      content: {
        'm.relates_to': { rel_type: 'm.replace', event_id: '$reply' },
        'm.new_content': { msgtype: 'm.text', body: 'edited historical reply' },
      },
    };
    const mx = createMockClient((call) =>
      call === 0
        ? { chunk: [edit], end: 'older' }
        : { chunk: [rawThreadReply('$reply', 20, '$root')], end: 'oldest' }
    );
    mx.getEventMapper = () => (raw) => new MatrixEvent(raw);
    mx.__rooms.set('!room:mindroom.chat', makeRoom('!room:mindroom.chat', '@alice:mindroom.chat'));
    const args = {
      mx,
      sessionId: SESSION_ID,
      scheduler: createBackfillScheduler({ mx }),
      roomId: '!room:mindroom.chat',
    };
    await deepHistory(args);
    await deepHistory(args);
    const page = await loadLatestCachedThreadEvents(SESSION_ID, args.roomId, '$root', 20);
    expect(
      page.events.find((event) => event.event_id === '$reply')?.unsigned?.['m.relations']?.[
        'm.replace'
      ]
    ).toMatchObject({
      event_id: '$edit',
      content: { 'm.new_content': { body: 'edited historical reply' } },
    });
  });

  it('retracts a compacted edit before accepting the surviving original attachment', async () => {
    const original = {
      ...rawEvent('$original', 10),
      content: {
        msgtype: 'm.text',
        body: 'original',
        url: 'mxc://test/original',
        'io.mindroom.long_text': { version: 2, encoding: 'matrix_event_content_json' },
      },
    };
    const edit = {
      ...rawEvent('$edit', 30),
      content: {
        'm.relates_to': { rel_type: 'm.replace', event_id: '$original' },
        'm.new_content': { ...original.content, url: 'mxc://test/edited' },
      },
    };
    const redaction = {
      ...rawEvent('$redaction', 40),
      type: 'm.room.redaction',
      redacts: '$edit',
      content: { redacts: '$edit' },
    };
    const mx = createMockClient((call) =>
      call === 0 ? { chunk: [original, edit], end: 'older' } : { chunk: [redaction] }
    );
    mx.getEventMapper = () => (raw) => new MatrixEvent(raw);
    const room = makeRoom('!room:mindroom.chat', '@alice:mindroom.chat');
    mx.__rooms.set(room.roomId, room);
    const args = {
      mx,
      sessionId: SESSION_ID,
      scheduler: createBackfillScheduler({ mx }),
      roomId: room.roomId,
    };
    await deepHistory(args);
    await saveAttachmentOwner(
      SESSION_ID,
      room.roomId,
      '$original',
      30,
      [{ mxcUri: 'mxc://test/edited', essential: true }],
      undefined,
      { revisionId: '$edit' }
    );
    await deepHistory(args);
    expect(
      await saveAttachmentOwner(SESSION_ID, room.roomId, '$original', 10, [
        { mxcUri: 'mxc://test/original', essential: true },
      ])
    ).toBe(true);
    expect(
      await saveAttachmentOwner(
        SESSION_ID,
        room.roomId,
        '$original',
        30,
        [{ mxcUri: 'mxc://test/edited', essential: true }],
        undefined,
        { revisionId: '$edit' }
      )
    ).toBe(true);
    const cached = await loadCachedRoomEvent(SESSION_ID, room.roomId, '$original');
    expect(cached?.unsigned?.['m.relations']?.['m.replace']).toBeUndefined();
  });
});

it.each(['download', 'verify', 'rejoin', 'revoke', 'cancel', 'clear'] as const)(
  'settles a downloaded page under the original grant (%s)',
  async (scenario) => {
    const sessionId = `deep-profile-${scenario}`;
    const roomId = '!room:mindroom.chat';
    const mx = createClient({ baseUrl: 'https://example.test', userId: '@reader:example.test' });
    const reader = mx.getSafeUserId();
    const room = new Room(roomId, mx, reader);
    const scheduler = createBackfillScheduler({ mx });
    vi.spyOn(mx, 'getRoom').mockReturnValue(room);
    const join = (id: string, ts: number, replaces?: string) => {
      room.currentState.setStateEvents([
        new MatrixEvent({
          type: 'm.room.member',
          room_id: roomId,
          sender: reader,
          state_key: reader,
          event_id: id,
          origin_server_ts: ts,
          content: { membership: 'join', displayname: id },
          unsigned: replaces
            ? { replaces_state: replaces, prev_content: { membership: 'join' } }
            : undefined,
        }),
      ]);
      room.updateMyMembership(KnownMembership.Join);
    };
    join('$join', 1);
    const verify = scenario === 'verify';
    const offline = { nextToken: 'saved', savedEvents: 250, exhausted: verify };
    await updateRoomOfflineProgress(sessionId, roomId, offline);
    const generation = await bindRecallAccess(sessionId, mx, room);
    expect(generation).toBeTruthy();
    const request = vi.spyOn(mx, 'createMessagesRequest').mockImplementation(async () => {
      if (scenario === 'revoke') await revokeRecallAccess(sessionId, roomId);
      if (scenario === 'rejoin') {
        room.updateMyMembership(KnownMembership.Leave);
        join('$rejoin', 3);
      } else if (scenario !== 'revoke') join('$profile', 2, '$join');
      if (scenario === 'clear') await clearRoomCachedContent(sessionId, roomId);
      if (scenario === 'cancel') scheduler.abortAll();
      return {
        start: 'start',
        end: verify ? undefined : 'next',
        chunk: [rawEvent('$page', 10)],
      };
    });
    const page = await deepHistory({
      mx,
      sessionId,
      roomId,
      scheduler,
      verificationGeneration: verify ? generation! : undefined,
    });
    expect(request).toHaveBeenCalledOnce();
    const cached = await loadCachedRoomEvent(sessionId, roomId, '$page');
    const receipts = await filterRecallObservations(sessionId, roomId, generation, ['$page']);
    const after = await readRoomOfflineProgress(sessionId, roomId);
    if (scenario === 'download' || verify) {
      expect(page).toMatchObject({ exhausted: verify });
      expect(cached?.event_id).toBe('$page');
      expect(receipts).toEqual(new Set(['$page']));
      expect(after).toMatchObject(verify ? offline : { nextToken: 'next', savedEvents: 251 });
      if (verify)
        expect(await readRecallVerification(sessionId, roomId, generation)).toEqual({
          exhausted: true,
        });
    } else {
      expect(page).toBeUndefined();
      expect(cached).toBeUndefined();
      expect(receipts.size).toBe(0);
      expect(after).toEqual(scenario === 'clear' ? {} : expect.objectContaining(offline));
    }
  }
);

it('does not advance past a final page if its recall receipts fail to commit', async () => {
  const sessionId = 'recall-page-atomic';
  const roomId = '!room:mindroom.chat';
  const mx = createClient({ baseUrl: 'https://example.test', userId: '@reader:example.test' });
  const reader = mx.getSafeUserId();
  const room = new Room(roomId, mx, reader);
  room.currentState.setStateEvents([
    new MatrixEvent({
      type: 'm.room.member',
      room_id: roomId,
      sender: reader,
      state_key: reader,
      event_id: '$joined',
      origin_server_ts: 1,
      content: { membership: 'join' },
    }),
  ]);
  room.updateMyMembership(KnownMembership.Join);
  vi.spyOn(mx, 'getRoom').mockReturnValue(room);
  const request = vi.spyOn(mx, 'createMessagesRequest').mockResolvedValue({
    start: 'initial',
    chunk: [
      {
        event_id: '$last',
        origin_server_ts: 3,
        type: 'm.room.message',
        sender: reader,
        room_id: roomId,
        content: { msgtype: 'm.text', body: 'Last page' },
      },
    ],
  });
  // The user already has a complete offline download, but it has no receipts.
  const offline = { exhausted: true, nextToken: null, savedEvents: 250 };
  await updateRoomOfflineProgress(sessionId, roomId, offline);
  await revokeRecallAccess(sessionId, roomId);
  const generation = await bindRecallAccess(sessionId, mx, room);
  expect(generation).toBeTruthy();
  const put = IDBObjectStore.prototype.put;
  let failed = false;
  const writes = vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (
    this: IDBObjectStore,
    value: unknown,
    key?: IDBValidKey
  ) {
    const write = put.call(this, value, key);
    if (!failed && value && typeof value === 'object' && 'recallGeneration' in value) {
      failed = true;
      write.addEventListener('success', () => this.transaction.abort(), { once: true });
    }
    return write;
  });
  const args = {
    mx,
    sessionId,
    roomId,
    scheduler: createBackfillScheduler({ mx }),
    verificationGeneration: generation!,
  };
  try {
    await expect(deepHistory(args)).rejects.toThrow('cache chunk did not commit');
    expect(failed).toBe(true);
    expect(await readRoomOfflineProgress(sessionId, roomId)).toMatchObject(offline);
    expect(await loadCachedRoomEvent(sessionId, roomId, '$last')).toBeUndefined();
    expect(await readSessionTotalCachedBytes(sessionId)).toBe(0);
    expect(await filterRecallObservations(sessionId, roomId, generation, ['$last'])).toEqual(
      new Set()
    );
    await expect(deepHistory(args)).resolves.toMatchObject({ exhausted: true });
    expect(request.mock.calls.map(([, from]) => from)).toEqual([null, null]);
    expect(await readRoomOfflineProgress(sessionId, roomId)).toMatchObject(offline);
    expect(await filterRecallObservations(sessionId, roomId, generation, ['$last'])).toEqual(
      new Set(['$last'])
    );
  } finally {
    writes.mockRestore();
    request.mockRestore();
  }
});

it('downloads and repairs a gap without secure-context crypto or a search consumer', async () => {
  const sessionId = 'ordinary-lan-page';
  const roomId = '!room:mindroom.chat';
  const mx = createClient({ baseUrl: 'https://example.test', userId: '@reader:example.test' });
  const reader = mx.getSafeUserId();
  const room = new Room(roomId, mx, reader);
  room.currentState.setStateEvents([
    new MatrixEvent({
      type: 'm.room.member',
      room_id: roomId,
      sender: reader,
      state_key: reader,
      event_id: '$joined',
      origin_server_ts: 1,
      content: { membership: 'join' },
    }),
  ]);
  room.updateMyMembership(KnownMembership.Join);
  vi.spyOn(mx, 'getRoom').mockReturnValue(room);
  const request = vi.spyOn(mx, 'createMessagesRequest').mockResolvedValue({
    start: 'initial',
    chunk: [
      {
        event_id: '$last',
        origin_server_ts: 3,
        type: 'm.room.message',
        sender: reader,
        room_id: roomId,
        content: { msgtype: 'm.text', body: 'Last page' },
      },
    ],
  });
  const { crypto } = globalThis;
  vi.stubGlobal('crypto', { getRandomValues: crypto.getRandomValues.bind(crypto) });
  try {
    const scheduler = createBackfillScheduler({ mx });
    await expect(deepHistory({ mx, sessionId, roomId, scheduler })).resolves.toMatchObject({
      exhausted: true,
    });
    expect(await readRoomOfflineProgress(sessionId, roomId)).toMatchObject({ exhausted: true });
    expect(await loadCachedRoomEvent(sessionId, roomId, '$last')).toBeDefined();
    await markRoomTailDiscontinuity(sessionId, roomId, { markedAt: 1, prevBatch: 'gap' });
    const gap = createGapFillExecutor({
      mx,
      sessionId,
      scheduler,
      pageAllowance: () => 200,
      reservePage: () => ({ limit: 200, settle: () => undefined }),
      canSavePage: async () => true,
    });
    try {
      gap.enqueue({ roomId, markedAt: 1, prevBatch: 'gap', reason: 'limited-sync' });
      await vi.waitFor(async () => {
        expect(await loadRoomTailDiscontinuity(sessionId, roomId)).toBeUndefined();
      });
      expect(request.mock.calls.map(([, from]) => from)).toEqual([null, 'gap']);
    } finally {
      gap.stop();
    }
  } finally {
    vi.unstubAllGlobals();
  }
});
