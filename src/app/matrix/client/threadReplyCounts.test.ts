import 'fake-indexeddb/auto';
import {
  ClientEvent,
  createClient,
  Direction,
  EventStatus,
  PendingEventOrdering,
  MatrixEventEvent,
  type IEvent,
  type MatrixClient,
  MatrixEvent,
  Room,
  RoomEvent,
} from 'matrix-js-sdk';
import {
  FeatureSupport,
  FILTER_RELATED_BY_REL_TYPES,
  FILTER_RELATED_BY_SENDERS,
  THREAD_RELATION_TYPE,
  Thread,
  ThreadEvent,
} from 'matrix-js-sdk/lib/models/thread';
import type { ISavedSync } from 'matrix-js-sdk/lib/store';
import { MemoryStore } from 'matrix-js-sdk/lib/store/memory';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import {
  deleteCacheStoreDb,
  loadCachedThreadEvent,
  saveThreadEventsToCache,
} from '../../event-store/cache/db';
import { persistRoomChunkWithPreferLive } from '../../event-store/cache/eventRepository';
import { createSyncEngine } from '../../event-store/engine/syncEngine';
import { deferred } from '../../threads/open/test-utils/deferred';
import { loadRoomThreads } from '../../event-store/threads/roomThreadList';
import { buildThreadRecord, getThreadReplyCount } from '../../event-store/threads/threadRecord';
import {
  confirmedSdkThreadReplyCount,
  keepThreadReplyCounts,
  reconcileThreadReplyCount,
} from './threadReplyCounts';
import { defined } from '../../../test/utils/defined';
import { startClient } from './clientSyncPolicy';
import { closeClient } from './closeClient';

const roomId = '!room:example.org';
const userId = '@alice:example.org';
const rootId = '$root';

const message = (eventId: string, ts: number, content: Record<string, unknown> = {}): IEvent => ({
  event_id: eventId,
  room_id: roomId,
  sender: userId,
  type: 'm.room.message',
  origin_server_ts: ts,
  unsigned: {},
  content: { msgtype: 'm.text', body: eventId, ...content },
});
const reply = (index: number): IEvent =>
  message(`$reply-${index}`, 100 + index, {
    'm.relates_to': { rel_type: 'm.thread', event_id: rootId },
  });
const edit = (index: number, body: string, ts: number): IEvent =>
  message(`$edit-${ts}`, ts, {
    body: `* ${body}`,
    'm.new_content': { msgtype: 'm.text', body },
    'm.relates_to': { rel_type: 'm.replace', event_id: `$reply-${index}` },
  });
const redaction = (index: number, ts: number): IEvent => ({
  ...message(`$redaction-${ts}`, ts),
  type: 'm.room.redaction',
  redacts: `$reply-${index}`,
  content: { redacts: `$reply-${index}` },
});
/** The root as the server sends it: its unsigned summary counts the replies the server has. */
const summarizedRoot = (replies: IEvent[]): IEvent => ({
  ...message(rootId, 1),
  unsigned: replies.length
    ? {
        'm.relations': {
          'm.thread': {
            count: replies.length,
            current_user_participated: true,
            latest_event: replies[replies.length - 1],
          },
        },
      }
    : {},
});
const membership: IEvent = {
  type: 'm.room.member',
  event_id: '$membership',
  room_id: roomId,
  sender: userId,
  state_key: userId,
  origin_server_ts: 0,
  content: { membership: 'join' },
} as IEvent;
const joinedRoom = (events: IEvent[], state: IEvent[] = []) => ({
  state: { events: [membership, ...state] },
  timeline: { events, prev_batch: 'before', limited: false },
  ephemeral: { events: [] },
  account_data: { events: [] },
});
const savedSync = (events: IEvent[], state: IEvent[] = []): ISavedSync => ({
  nextBatch: 'saved',
  accountData: [],
  roomsData: {
    join: { [roomId]: joinedRoom(events, state) as never },
    invite: {},
    leave: {},
    knock: {},
  },
});

const settle = async () => {
  for (let i = 0; i < 20; i += 1) {
    await new Promise((resolve) => {
      setTimeout(resolve, 0);
    });
  }
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

type FixtureOptions = {
  /** The thread's replies on the server. */
  replies: IEvent[];
  /** What a reload replays from the store, if anything. */
  saved?: ISavedSync;
  /** The `/versions` answer kept from the last session, as the app hands it to the SDK. */
  cachedVersions?: boolean;
};

const clients: MatrixClient[] = [];

/** A real SDK client against a fake homeserver whose /sync answers come from `deliver`. */
const fixture = ({ replies, saved, cachedVersions = true }: FixtureOptions) => {
  // `pageGate`, while set, holds the answers for the thread's reply pages.
  const server: {
    replies: IEvent[];
    pageGate?: Promise<void>;
    pageSize?: number;
    redact?: Promise<Response>;
  } = {
    replies: [...replies],
  };
  const pendingSyncs: unknown[] = [];
  const waitingSyncs: Array<(response: Response) => void> = [];
  let batch = 0;
  const store = new MemoryStore();
  // The browser's IndexedDB answers after server discovery has ended.
  vi.spyOn(store, 'getSavedSync').mockImplementation(
    () =>
      new Promise((resolve) => {
        setTimeout(() => resolve(saved ? structuredClone(saved) : null), 20);
      })
  );
  vi.spyOn(store, 'getSavedSyncToken').mockResolvedValue(saved?.nextBatch ?? null);
  const mx = createClient({
    baseUrl: 'https://example.org',
    userId,
    accessToken: 'token',
    timelineSupport: true,
    store,
    fetchFn: async (input) => {
      const url = new URL(String(input));
      const path = decodeURIComponent(url.pathname);
      if (path.includes('/redact/') && server.redact) return server.redact;
      if (path.endsWith('/versions')) return json({ versions: ['v1.4'], unstable_features: {} });
      if (path.endsWith('/pushrules/')) return json({ global: {} });
      if (path.endsWith('/filter')) return json({ filter_id: 'filter' });
      if (path.endsWith('/capabilities')) return json({ capabilities: {} });
      if (path.endsWith('/sync')) {
        const next = pendingSyncs.shift();
        if (next) return json(next);
        return new Promise<Response>((resolve) => {
          waitingSyncs.push(resolve);
        });
      }
      if (path.endsWith('/messages')) return json({ chunk: [], start: 'start', end: 'end' });
      if (path.endsWith('/threads')) return json({ chunk: [summarizedRoot(server.replies)] });
      if (path.endsWith(`/event/${rootId}`)) return json(summarizedRoot(server.replies));
      if (path.includes(`/relations/${rootId}`)) {
        await server.pageGate;
        const chunk = [...server.replies].reverse();
        const { pageSize } = server;
        return pageSize && chunk.length > pageSize
          ? json({ chunk: chunk.slice(0, pageSize), next_batch: 'older' })
          : json({ chunk });
      }
      throw new Error(`Unexpected request ${path}`);
    },
  });
  clients.push(mx);
  if (cachedVersions) {
    (mx as MatrixClient & { serverVersionsPromise?: Promise<unknown> }).serverVersionsPromise =
      Promise.resolve({ versions: ['v1.4'], unstable_features: {} });
  }

  /** Answers the client's next /sync with these room events, as the server sends them. */
  const deliver = async (
    events: IEvent[],
    timeline?: Partial<ReturnType<typeof joinedRoom>['timeline']>
  ) => {
    const joined = joinedRoom(events);
    Object.assign(joined.timeline, timeline);
    batch += 1;
    const response = {
      next_batch: `batch-${batch}`,
      rooms: { join: { [roomId]: joined } },
    };
    const waiting = waitingSyncs.shift();
    if (waiting) waiting(json(response));
    else pendingSyncs.push(response);
    await settle();
  };
  const start = async (keep: boolean | 'app' = true) => {
    if (keep === 'app') await startClient(mx);
    else {
      if (keep) keepThreadReplyCounts(mx);
      void mx.startClient({ threadSupport: true, lazyLoadMembers: true });
    }
    // Started: the saved rooms are back and the first /sync is waiting for an answer.
    await vi.waitFor(() => expect(waitingSyncs.length > 0 || pendingSyncs.length > 0).toBe(true));
    await settle();
  };
  const room = (): Room => mx.getRoom(roomId)!;
  const thread = (): Thread => room().getThread(rootId)!;
  /** The count a thread card or badge shows for the root. */
  const shownCount = () => getThreadReplyCount(room(), room().findEventById(rootId)!);
  return { mx, server, deliver, start, room, thread, shownCount };
};

const threadNamespaces = [
  FILTER_RELATED_BY_REL_TYPES,
  FILTER_RELATED_BY_SENDERS,
  THREAD_RELATION_TYPE,
];

describe('thread reply counts', () => {
  let support: [FeatureSupport, FeatureSupport, FeatureSupport];
  let namespaces: boolean[];
  beforeEach(() => {
    namespaces = threadNamespaces.map((value) => value.name === value.unstable);
    support = [
      Thread.hasServerSideSupport,
      Thread.hasServerSideListSupport,
      Thread.hasServerSideFwdPaginationSupport,
    ];
    Thread.hasServerSideSupport = FeatureSupport.None;
    Thread.hasServerSideListSupport = FeatureSupport.None;
    Thread.hasServerSideFwdPaginationSupport = FeatureSupport.None;
  });
  afterEach(() => {
    clients.splice(0).forEach((mx) => mx.stopClient());
    [
      Thread.hasServerSideSupport,
      Thread.hasServerSideListSupport,
      Thread.hasServerSideFwdPaginationSupport,
    ] = support;
    threadNamespaces.forEach((value, index) =>
      value.setPreferUnstable(defined(namespaces[index], 'a saved namespace preference'))
    );
    vi.restoreAllMocks();
  });

  it.each(['initial', 'saved'])('forwards redactions once after %s sync', async (source) => {
    const root = message(rootId, 1);
    const f = fixture({ replies: [], saved: source === 'saved' ? savedSync([root]) : undefined });
    await f.start();
    if (source === 'initial') await f.deliver([root]);

    // The mapper already forwards events arriving after their room is stored.
    const second = message('$second', 2);
    await f.deliver([second]);
    const before = vi.fn((event: MatrixEvent) => event.getId());
    f.room().on(MatrixEventEvent.BeforeRedaction, before);
    await f.deliver(
      [root, second].map(({ event_id: id }) => ({
        ...message(`$delete-${id}`, 3),
        type: 'm.room.redaction',
        redacts: id,
        content: { redacts: id },
      }))
    );

    expect(before.mock.results.map(({ value }) => value)).toEqual([rootId, '$second']);
  });

  it('counts the replies that come with their root once', async () => {
    const replies = [reply(1), reply(2), reply(3)];
    const f = fixture({ replies });
    await f.start();
    await f.deliver([summarizedRoot(replies), ...replies]);

    expect(f.thread().initialEventsFetched).toBe(false);
    expect(f.thread().length).toBe(3);
    expect(f.shownCount()).toBe(3);
  });

  it('counts each new reply once', async () => {
    const replies = [reply(1), reply(2)];
    const f = fixture({ replies });
    await f.start();
    await f.deliver([summarizedRoot(replies), ...replies]);

    await f.deliver([reply(3)]);
    expect(f.thread().length).toBe(3);
    await f.deliver([reply(4), reply(5)]);
    expect(f.thread().length).toBe(5);
    expect(f.shownCount()).toBe(5);
  });

  it('counts a detached reply when live sync promotes it after an intervening live reply', async () => {
    const replies = [reply(1), reply(2)];
    const f = fixture({ replies });
    await f.start();
    await f.deliver([summarizedRoot(replies), ...replies, reply(3)]);

    const thread = f.thread();
    const timelineSet = thread.getUnfilteredTimelineSet();
    const context = timelineSet.addTimeline();
    context.setPaginationToken('forward', Direction.Forward);
    vi.spyOn(f.mx, 'fetchRelations').mockResolvedValueOnce({
      chunk: [reply(4)],
      next_batch: 'more',
    });
    await expect(f.mx.paginateEventTimeline(context, { backwards: false })).resolves.toBe(true);
    expect(timelineSet.getTimelineForEvent('$reply-4')).toBe(context);
    expect(thread.length).toBe(3);

    await f.deliver([reply(5)]);
    expect(thread.length).toBe(4);
    expect(timelineSet.getTimelineForEvent('$reply-4')).toBe(context);

    await f.deliver([reply(4)]);
    expect(timelineSet.getTimelineForEvent('$reply-4')).toBe(thread.liveTimeline);
    expect(thread.initialEventsFetched).toBe(false);
    expect(thread.length).toBe(5);
    expect(f.shownCount()).toBe(5);
  });

  it('does not count a reply again when the event cache adds it later', async () => {
    const replies = [reply(1), reply(2), reply(3)];
    const f = fixture({ replies });
    await f.start();
    // A short sync window holds only the latest reply.
    await f.deliver([summarizedRoot(replies), reply(3)]);
    expect(f.thread().length).toBe(3);

    await f.room().addLiveEvents([reply(1), reply(2)].map(f.mx.getEventMapper()), {
      addToState: false,
      fromCache: true,
    });
    await settle();
    expect(f.thread().length).toBe(3);
  });

  describe('after a reload', () => {
    // The saved root's summary dates from the sync that first brought it; a reply came after it.
    const replies = [reply(1), reply(2), reply(3)];
    const saved = savedSync([summarizedRoot(replies.slice(0, 2)), ...replies]);

    it('counts the saved replies once', async () => {
      const f = fixture({ replies, saved });
      await f.start();

      expect(f.thread().length).toBe(3);
      expect(f.shownCount()).toBe(3);
    });

    it('applies a saved redaction of a reply saved with it', async () => {
      const f = fixture({
        replies: [defined(replies[0], 'reply 1'), defined(replies[2], 'reply 3')],
        saved: savedSync([summarizedRoot(replies.slice(0, 2)), ...replies, redaction(2, 300)]),
      });
      await f.start();

      expect(f.room().findEventById('$reply-2')?.isRedacted()).toBe(true);
      expect(f.thread().length).toBe(2);
      expect(f.shownCount()).toBe(2);
    });

    it.each([
      ['applies', 'a moderator who left after it', 50],
      ['does not apply', 'a member without the right', 0],
    ])('%s a saved redaction of a reply by %s', async (applies, _, power) => {
      const moderator = '@moderator:elsewhere.org';
      const state = (type: string, stateKey: string, content: object, extra = {}) =>
        ({
          type,
          state_key: stateKey,
          event_id: `$${type}-${stateKey}-${JSON.stringify(content)}`,
          room_id: roomId,
          sender: moderator,
          origin_server_ts: 0,
          content,
          ...extra,
        }) as IEvent;
      const leave = state(
        'm.room.member',
        moderator,
        { membership: 'leave' },
        { unsigned: { prev_content: { membership: 'join' } } }
      );
      const f = fixture({
        replies: [defined(replies[0], 'reply 1'), defined(replies[2], 'reply 3')],
        saved: savedSync(
          [
            summarizedRoot(replies.slice(0, 2)),
            ...replies,
            { ...redaction(2, 300), sender: moderator },
            leave,
          ],
          [
            state('m.room.create', '', { creator: userId, room_version: '10' }),
            state('m.room.member', moderator, { membership: 'join' }),
            state('m.room.power_levels', '', { users: { [moderator]: power }, redact: 50 }),
          ]
        ),
      });
      await f.start();

      expect(f.room().findEventById('$reply-2')?.isRedacted()).toBe(applies === 'applies');
      expect(f.thread().length).toBe(applies === 'applies' ? 2 : 3);
    });

    it('keeps the replies after the summary while server discovery is pending', async () => {
      const f = fixture({ replies, saved, cachedVersions: false });
      await f.start();
      // The SDK reads the summary again once discovery ends, before the first /sync.
      await vi.waitFor(() => expect(Thread.hasServerSideSupport).toBe(FeatureSupport.Stable));
      await settle();

      expect(f.thread().length).toBe(3);
    });
  });

  it.each(['ack first', 'echo first', 'failed'] as const)(
    'counts a loaded reply deletion on the sync echo (%s)',
    async (order) => {
      const replies = [reply(1), reply(2), reply(3)];
      const f = fixture({ replies });
      await f.start();
      await f.deliver([summarizedRoot(replies), ...replies]);
      await f.thread().initialize();
      const engine = createSyncEngine({
        mx: f.mx,
        getPrefetchConfig: () => ({ scope: 'current-room-only' }),
      });
      const { sessionId } = engine;
      const targetId = '$reply-1';
      const target = defined(f.room().findEventById(targetId), 'loaded oldest reply');
      const original = structuredClone(target.event);
      const cached = () => loadCachedThreadEvent(sessionId, roomId, rootId, targetId);
      const response = deferred<Response>();
      f.server.redact = response.promise;
      await saveThreadEventsToCache(sessionId, roomId, rootId, replies, summarizedRoot(replies));
      engine.start();
      try {
        const echo = { ...redaction(1, 200), unsigned: { transaction_id: 'withdraw' } };
        const deliverEcho = () => {
          f.server.replies.shift();
          return f.deliver([echo]);
        };
        expect(f.shownCount()).toBe(3);
        const send = f.mx.redactEvent(roomId, targetId, 'withdraw');
        if (order === 'failed') {
          response.resolve(json({ errcode: 'M_FORBIDDEN' }, 403));
          await expect(send).rejects.toMatchObject({ errcode: 'M_FORBIDDEN' });
          expect(f.thread().length).toBe(3);
          expect(f.shownCount()).toBe(3);
          expect((await cached())?.content).toEqual(original.content);
          return;
        }
        if (order === 'echo first') {
          await deliverEcho();
          expect(f.thread().length).toBe(2);
          expect(f.shownCount()).toBe(2);
        }
        response.resolve(json({ event_id: echo.event_id }));
        await send;
        if (order === 'ack first') {
          expect(target.event).toEqual(original);
          expect(f.shownCount()).toBe(3);
          await deliverEcho();
        }
        await vi.waitFor(async () =>
          expect((await cached())?.unsigned?.redacted_because?.event_id).toBe(echo.event_id)
        );
        expect((await cached())?.content?.body).toBeUndefined();
        expect.soft(f.thread().length).toBe(2);
        expect(f.shownCount()).toBe(2);
      } finally {
        engine.stop();
        await deleteCacheStoreDb(sessionId);
      }
    }
  );

  it('applies a server-page redaction when limited sync skipped the echo', async () => {
    const replies = [reply(1), reply(2), reply(3)];
    const f = fixture({ replies });
    await f.start();
    await f.deliver([summarizedRoot(replies), ...replies]);
    await f.thread().initialize();
    const engine = createSyncEngine({
      mx: f.mx,
      getPrefetchConfig: () => ({ scope: 'current-room-only' }),
    });
    const { sessionId } = engine;
    const room = f.room();
    const targetId = '$reply-1';
    const echo = { ...redaction(1, 200), unsigned: { transaction_id: 'withdraw' } };
    await saveThreadEventsToCache(sessionId, roomId, rootId, replies, summarizedRoot(replies));
    engine.start();
    try {
      expect(f.shownCount()).toBe(3);
      f.server.redact = Promise.resolve(json({ event_id: echo.event_id }));
      await f.mx.redactEvent(roomId, targetId, 'withdraw');
      f.server.replies.shift();
      await f.deliver([message('$new', 300)], { limited: true, prev_batch: 'gap' });
      await persistRoomChunkWithPreferLive({
        mx: f.mx,
        sessionId,
        room,
        chunk: [message('$gap', 210), echo],
        roomTailLoaded: true,
        beforeTokenForEarliest: 'older',
      });
      expect(room.getEventForTxnId('withdraw')?.status).toBe(EventStatus.SENT);
      expect.soft(room.findEventById(targetId)?.isRedacted()).toBe(true);
      expect(f.shownCount()).toBe(2);
    } finally {
      engine.stop();
      await deleteCacheStoreDb(sessionId);
    }
  });

  it('lowers the count and the summary when a reply is redacted', async () => {
    const replies = [reply(1), reply(2), reply(3)];
    const f = fixture({ replies });
    await f.start();
    await f.deliver([summarizedRoot(replies), ...replies]);

    await f.deliver([redaction(1, 200)]);
    expect(f.thread().length).toBe(2);
    expect(f.shownCount()).toBe(2);

    // The summary's latest reply: the SDK reads the summary again.
    await f.deliver([redaction(3, 201)]);
    expect(f.thread().length).toBe(1);
    expect(f.shownCount()).toBe(1);
  });

  it('does not count edits', async () => {
    const replies = [reply(1), reply(2)];
    const f = fixture({ replies });
    await f.start();
    await f.deliver([summarizedRoot(replies), ...replies]);

    await f.deliver([edit(2, 'streamed', 150), edit(2, 'streamed more', 151)]);
    expect(f.thread().length).toBe(2);
    expect(f.shownCount()).toBe(2);
  });

  it('keeps the count when the thread opens, then counts its new replies and redactions', async () => {
    const replies = [reply(1), reply(2), reply(3)];
    const f = fixture({ replies });
    await f.start();
    await f.deliver([summarizedRoot(replies), ...replies]);

    await f.thread().initialize();
    await settle();
    expect(f.thread().initialEventsFetched).toBe(true);
    expect(f.thread().length).toBe(3);

    f.server.replies.push(reply(4));
    await f.deliver([reply(4)]);
    expect(f.thread().length).toBe(4);
    expect(f.shownCount()).toBe(4);

    f.server.replies.splice(0, 1);
    await f.deliver([redaction(1, 200)]);
    expect(f.thread().length).toBe(3);
    expect(f.shownCount()).toBe(3);

    await f.deliver([edit(4, 'edited', 201)]);
    expect(f.thread().length).toBe(3);
  });

  it('counts a reply once when sync brings it while the thread opens', async () => {
    const replies = [reply(1), reply(2), reply(3)];
    const f = fixture({ replies });
    await f.start();
    await f.deliver([summarizedRoot(replies), ...replies]);

    // A fourth reply reaches the server. The opening thread reads the root, whose summary counts
    // it, and sync brings the reply before the thread's first page.
    f.server.replies.push(reply(4));
    let releasePage = () => {};
    f.server.pageGate = new Promise<void>((resolve) => {
      releasePage = resolve;
    });
    const opening = f.thread().initialize();
    await settle();
    await f.deliver([reply(4)]);
    expect(f.thread().length).toBe(4);
    expect(f.shownCount()).toBe(4);

    releasePage();
    await opening;
    await settle();
    expect(f.thread().initialEventsFetched).toBe(true);
    expect(f.thread().length).toBe(4);
    expect(f.shownCount()).toBe(4);
  });

  it('agrees with the server thread list', async () => {
    const replies = [reply(1), reply(2), reply(3)];
    const f = fixture({ replies });
    await f.start();
    await f.deliver([summarizedRoot(replies), ...replies]);
    await f.deliver([reply(4)]);
    f.server.replies.push(reply(4));

    await loadRoomThreads(f.room());
    await settle();
    expect(f.thread().length).toBe(4);
    expect(f.shownCount()).toBe(4);
  });

  it('retires a deleted listed thread without affecting a replacement with the same root', async () => {
    const replies = [reply(1)];
    const f = fixture({ replies });
    await f.start(false);
    await f.deliver([message(rootId, 1)]);
    const room = f.room();
    const roomEvents = [
      MatrixEventEvent.BeforeRedaction,
      RoomEvent.Redaction,
      RoomEvent.LocalEchoUpdated,
      RoomEvent.TimelineReset,
    ] as const;
    const roomListeners = () => roomEvents.map((event) => room.listeners(event));
    const before = roomListeners();

    await f.deliver(replies);
    const retired = f.thread();
    const timelineListeners = () => retired.timelineSet.listeners(RoomEvent.Timeline);
    const sdkTimeline = timelineListeners();
    const sdkAdded = roomListeners().map((listeners, i) =>
      listeners.filter((fn) => !before[i]?.includes(fn))
    );
    onTestFinished(keepThreadReplyCounts(f.mx));
    await loadRoomThreads(room);
    const active = roomListeners();
    expect(sdkAdded.map((listeners) => listeners.length)).toEqual([1, 1, 1, 1]);
    expect(timelineListeners()).toHaveLength(sdkTimeline.length + 1);
    const directUpdate = vi.fn();
    const roomUpdate = vi.fn();
    const roomDelete = vi.fn();
    retired.on(ThreadEvent.Update, directUpdate);
    room.on(ThreadEvent.Update, roomUpdate);
    room.on(ThreadEvent.Delete, roomDelete);

    expect(room.findEventById('$reply-1')).toBeDefined();
    // eslint-disable-next-line dot-notation
    const hints = room['threadByFoundEventId'];
    expect(hints.get('$reply-1')).toBe(retired);
    f.server.replies = [];
    await f.deliver([redaction(1, 200)]);
    expect([...hints.values()].some((thread) => thread === retired)).toBe(false);
    expect(room.getThread(rootId)).toBeNull();
    expect(roomDelete).toHaveBeenCalledOnce();
    expect
      .soft(roomListeners())
      .toEqual(active.map((listeners, i) => listeners.filter((fn) => !sdkAdded[i]?.includes(fn))));
    expect.soft(timelineListeners()).toEqual(sdkTimeline);

    f.server.replies = [reply(2), reply(3)];
    await f.deliver(f.server.replies);
    const replacement = f.thread();
    expect(replacement).not.toBe(retired);
    expect(f.shownCount()).toBe(2);

    directUpdate.mockClear();
    roomUpdate.mockClear();
    retired.emit(ThreadEvent.Update, retired);
    expect.soft(directUpdate).toHaveBeenCalledOnce();
    expect.soft(roomUpdate).not.toHaveBeenCalled();
    // Work already dispatched to the room must not put the old count listener back.
    room.emit(ThreadEvent.Update, retired);
    expect.soft(timelineListeners()).toEqual(sdkTimeline);

    roomDelete.mockClear();
    f.server.replies = [reply(3)];
    await f.deliver([redaction(2, 201)]);
    expect.soft(roomDelete).not.toHaveBeenCalled();
    expect(room.getThread(rootId)).toBe(replacement);
    expect(f.shownCount()).toBe(1);

    room.emit(ThreadEvent.Delete, retired);
    expect(room.getThread(rootId)).toBe(replacement);
  });

  it('reuses a pre-list thread after Delete and releases the count listener on client close', async () => {
    const replies = [reply(1)];
    const f = fixture({ replies });
    const timelineListeners = () => f.thread().timelineSet.listeners(RoomEvent.Timeline);
    let released: ReturnType<typeof timelineListeners> = [];
    try {
      await f.start('app');
      await f.deliver([summarizedRoot(replies), ...replies]);
      const room = f.room();
      const thread = f.thread();
      const active = timelineListeners();
      const onDelete = vi.fn(() => {
        released = timelineListeners();
      });
      room.on(ThreadEvent.Delete, onDelete);

      f.server.replies = [];
      await f.deliver([redaction(1, 200)]);
      expect(onDelete).toHaveBeenCalledOnce();
      expect(room.getThread(rootId)).toBe(thread);
      // Capture the release inside Delete, before the next valid update can bind again.
      expect(released).toHaveLength(active.length - 1);
      expect(active).toEqual(expect.arrayContaining(released));

      f.server.replies = [reply(2)];
      await f.deliver(f.server.replies);
      expect(room.getThread(rootId)).toBe(thread);
      expect(f.shownCount()).toBe(1);
      expect(timelineListeners()).toHaveLength(active.length);
    } finally {
      closeClient(f.mx);
    }
    expect(timelineListeners()).toEqual(released);
  });

  it('reconciles a retained listing count with the root refreshed while opening a paginated thread', async () => {
    const replies = Array.from({ length: 50 }, (_, i) => reply(i + 1));
    const f = fixture({ replies });
    await f.start();
    await f.deliver([summarizedRoot(replies), reply(50)]);
    await loadRoomThreads(f.room());
    const thread = f.thread();
    const retained = reconcileThreadReplyCount(thread);
    expect(retained?.count).toBe(50);

    // An older reply disappeared since /threads; the first page still won't reach it.
    f.server.replies.shift();
    f.server.pageSize = 3;
    await thread.initialize();
    expect(thread.length).toBe(49);
    expect(
      thread.getUnfilteredTimelineSet().getLiveTimeline().getPaginationToken(Direction.Backward)
    ).toBe('older');
    expect(reconcileThreadReplyCount(thread, retained, retained?.observation)?.count).toBe(49);
  });

  // The SDK patch itself no longer counts a reply its root's summary counts (P3-webkit-cards-F008);
  // before it, the SDK alone counted 4 here, and 4 again once this module stopped.
  it('agrees with the SDK, which counts a summarized reply once', async () => {
    const replies = [reply(1), reply(2), reply(3)];
    const f = fixture({ replies });
    await f.start(false);
    await f.deliver([summarizedRoot(replies), reply(3)]);
    expect(f.thread().length).toBe(3);

    const stop = keepThreadReplyCounts(f.mx);
    expect(f.thread().length).toBe(3);
    stop();
    await f.room().addLiveEvents([reply(1)].map(f.mx.getEventMapper()), { addToState: false });
    await settle();
    expect(f.thread().length).toBe(3);
  });

  it('lets go of a room the account forgets', async () => {
    const replies = [reply(1)];
    const f = fixture({ replies });
    await f.start(false);
    await f.deliver([summarizedRoot(replies)]);
    const room = f.room();
    const before = room.listenerCount(ThreadEvent.New);
    keepThreadReplyCounts(f.mx);
    expect(room.listenerCount(ThreadEvent.New)).toBe(before + 1);

    // What the SDK announces once `forget` takes the room out of the store.
    f.mx.emit(ClientEvent.DeleteRoom, roomId);
    expect(room.listenerCount(ThreadEvent.New)).toBe(before);
  });
});

it('reconciles lists without a latest event and excludes redacted and pending replies from confirmed evidence', async () => {
  const mx = createClient({ baseUrl: 'https://example.org', userId });
  const room = new Room(roomId, mx, userId);
  const root = new MatrixEvent(message(rootId, 1));
  const thread = room.createThread(rootId, root, [], false);
  const one = new MatrixEvent(reply(1));
  const redacted = new MatrixEvent(reply(2));
  const pending = new MatrixEvent(reply(3));
  redacted.makeRedacted(new MatrixEvent(redaction(2, 104)), room);
  pending.status = EventStatus.SENDING;
  const events = vi.spyOn(thread, 'events', 'get').mockReturnValue([root, one, redacted, pending]);
  Object.assign(thread, { serverThreadSummary: { count: 0 }, pendingReplyCount: 1 });
  const retained = reconcileThreadReplyCount(thread);
  expect(retained?.count).toBe(1);
  const sameListing = reconcileThreadReplyCount(thread)?.observation;
  expect(reconcileThreadReplyCount(thread, retained, sameListing)?.count).toBe(1);
  await thread.resetLiveTimeline(null, null);
  events.mockReturnValueOnce([root]);
  expect(reconcileThreadReplyCount(thread, retained, sameListing)?.count).toBe(1);
  const title = new MatrixEvent(
    message('$title', 105, {
      msgtype: 'm.notice',
      'io.mindroom.thread_summary': { version: 1, summary: 'Seedlings' },
      'm.relates_to': { rel_type: 'm.thread', event_id: rootId },
    })
  );
  events.mockReturnValueOnce([root, one, title]);
  expect(reconcileThreadReplyCount(thread, retained, sameListing)).toMatchObject({
    count: 2,
    through: { eventId: '$title', ts: 105 },
  });
  expect(
    buildThreadRecord({ room, threadRootId: rootId, evidence: { exactReplyCount: 1 } })
  ).toMatchObject({
    status: { replyCount: 2 },
    presentation: { messageCount: 2 },
  });
  Object.assign(thread, { serverThreadSummary: { count: 2 } });
  expect(reconcileThreadReplyCount(thread)).toBeUndefined();
  Object.assign(thread, { serverThreadSummary: { count: 0 } });
  root.setUnsigned(summarizedRoot([reply(1)]).unsigned);
  expect(reconcileThreadReplyCount(thread)?.count).toBe(1);
});

describe('confirmedSdkThreadReplyCount', () => {
  it('excludes pending and failed local echoes in Detached, Chronological, and mock threads', async () => {
    expect(confirmedSdkThreadReplyCount(null)).toBeUndefined();
    expect(confirmedSdkThreadReplyCount(undefined)).toBeUndefined();

    const prevSupport = Thread.hasServerSideSupport;
    Thread.hasServerSideSupport = FeatureSupport.Stable;
    try {
      for (const ordering of [PendingEventOrdering.Detached, PendingEventOrdering.Chronological]) {
        const mx = createClient({ baseUrl: 'https://example.org', userId, timelineSupport: true });
        vi.spyOn(mx, 'supportsThreads').mockReturnValue(true);
        const room = new Room(roomId, mx, userId, { pendingEventOrdering: ordering });
        const root = new MatrixEvent(message(rootId, 1));
        const r1 = new MatrixEvent(reply(1));
        const r2 = new MatrixEvent(reply(2));
        const thread = room.createThread(rootId, root, [r1, r2], false);

        const pending = new MatrixEvent(reply(3));
        pending.setTxnId('txn-pending');
        pending.setStatus(EventStatus.SENDING);
        pending.setThreadId(rootId);
        if (ordering === PendingEventOrdering.Detached) {
          room.addPendingEvent(pending, 'txn-pending');
          room.updatePendingEvent(pending, EventStatus.NOT_SENT);
        } else {
          pending.setStatus(EventStatus.NOT_SENT);
          thread.addEvent(pending, false);
        }

        expect(thread.length).toBeGreaterThan(2);
        expect(confirmedSdkThreadReplyCount(thread)).toBe(2);
      }

      const mockRoot = new MatrixEvent(message(rootId, 1));
      const mockR1 = new MatrixEvent(reply(1));
      const mockR2 = new MatrixEvent(reply(2));
      const mockQueued = new MatrixEvent(reply(3));
      mockQueued.setStatus(EventStatus.QUEUED);
      const mockThreadWithEvents = {
        id: rootId,
        length: 3,
        events: [mockRoot, mockR1, mockR2, mockQueued],
      } as unknown as Thread;
      expect(confirmedSdkThreadReplyCount(mockThreadWithEvents)).toBe(2);

      const mockThreadCountOnly = { length: 5 } as unknown as Thread;
      expect(confirmedSdkThreadReplyCount(mockThreadCountOnly)).toBe(5);

      const mockPartialWithEvents = {
        id: rootId,
        length: 12,
        events: [mockR1, mockR2, mockQueued],
      } as unknown as Thread;
      expect(confirmedSdkThreadReplyCount(mockPartialWithEvents)).toBe(11);

      const mockPartialWithCounter = {
        id: rootId,
        length: 12,
        pendingReplyCount: 1,
        events: [mockR1, mockR2, mockQueued],
      } as unknown as Thread;
      expect(confirmedSdkThreadReplyCount(mockPartialWithCounter)).toBe(11);
    } finally {
      Thread.hasServerSideSupport = prevSupport;
    }
  });

  it('keeps the confirmed event floor when a detached SDK counter lags the loaded replies', () => {
    const prevSupport = Thread.hasServerSideSupport;
    Thread.hasServerSideSupport = FeatureSupport.Stable;
    try {
      const mx = createClient({ baseUrl: 'https://example.org', userId, timelineSupport: true });
      vi.spyOn(mx, 'supportsThreads').mockReturnValue(true);
      const room = new Room(roomId, mx, userId, {
        pendingEventOrdering: PendingEventOrdering.Detached,
      });
      const root = new MatrixEvent(message(rootId, 1));
      const replies = [new MatrixEvent(reply(1)), new MatrixEvent(reply(2))];
      const thread = room.createThread(rootId, root, replies, false);
      expect(thread.events).toEqual(expect.arrayContaining(replies));
      vi.spyOn(thread, 'length', 'get').mockReturnValue(1);
      expect(confirmedSdkThreadReplyCount(thread)).toBe(2);
    } finally {
      Thread.hasServerSideSupport = prevSupport;
    }
  });

  it('does not double-subtract chronological local echoes on partial timelines with keepThreadReplyCounts or opened threads', async () => {
    const prevSupport = Thread.hasServerSideSupport;
    Thread.hasServerSideSupport = FeatureSupport.Stable;
    try {
      const summaryReplies = Array.from({ length: 10 }, (_, i) => reply(i + 1));
      const makePartialFixture = (
        ordering: PendingEventOrdering,
        opts: { keep?: boolean; opened?: boolean } = {}
      ) => {
        const mx = createClient({ baseUrl: 'https://example.org', userId, timelineSupport: true });
        vi.spyOn(mx, 'supportsThreads').mockReturnValue(true);
        const stopKeep = opts.keep ? keepThreadReplyCounts(mx) : undefined;
        const room = new Room(roomId, mx, userId, { pendingEventOrdering: ordering });
        mx.store.storeRoom(room);
        mx.emit(ClientEvent.Room, room);
        const root = new MatrixEvent(summarizedRoot(summaryReplies));
        const r10 = new MatrixEvent(reply(10));
        const r11 = new MatrixEvent(reply(11));
        const thread = room.createThread(rootId, root, [r10, r11], false);
        if (opts.opened) thread.initialEventsFetched = true;
        return { mx, room, root, thread, stopKeep };
      };
      const makePending = (id: string, ts: number, status: EventStatus) => {
        const pending = new MatrixEvent(
          message(id, ts, {
            'm.relates_to': { rel_type: 'm.thread', event_id: rootId },
          })
        );
        pending.setTxnId(`txn-${id}`);
        pending.setStatus(status);
        pending.setThreadId(rootId);
        return pending;
      };

      // (a) Chronological unopened + keepThreadReplyCounts + partial SDK timeline + failed NOT_SENT echo.
      // SDK settles replyCount=11, pendingReplyCount=1, length=12; confirmed MUST stay 11 (not 10).
      const chronoUnopened = makePartialFixture(PendingEventOrdering.Chronological, {
        keep: true,
        opened: false,
      });
      try {
        const failed = makePending('~local:failed', 120, EventStatus.NOT_SENT);
        chronoUnopened.thread.addEvent(failed, false);
        expect(chronoUnopened.thread.length).toBe(12);
        expect(confirmedSdkThreadReplyCount(chronoUnopened.thread)).toBe(11);

        // Adding a second pending echo still preserves 11 confirmed replies.
        const sending = makePending('~local:sending', 121, EventStatus.SENDING);
        chronoUnopened.thread.addEvent(sending, false);
        expect(chronoUnopened.thread.length).toBe(13);
        expect(confirmedSdkThreadReplyCount(chronoUnopened.thread)).toBe(11);

        // A newer confirmed reply arriving alongside the failed echo advances confirmed count to 12.
        chronoUnopened.thread.addEvent(new MatrixEvent(reply(12)), false);
        expect(confirmedSdkThreadReplyCount(chronoUnopened.thread)).toBe(12);
      } finally {
        chronoUnopened.stopKeep?.();
      }

      // (b1) Chronological opened (initialEventsFetched=true) + keepThreadReplyCounts + partial timeline:
      // SDK onTimelineEvent double-counts thread.addEvent(pending) into both replyCount (12) and
      // pendingReplyCount (1), giving length=13; confirmed MUST still be 11 (no overcount or undercount).
      const chronoOpened = makePartialFixture(PendingEventOrdering.Chronological, {
        keep: true,
        opened: true,
      });
      try {
        const failed = makePending('~local:opened-failed', 120, EventStatus.NOT_SENT);
        chronoOpened.thread.addEvent(failed, false);
        expect(chronoOpened.thread.length).toBe(13);
        expect(confirmedSdkThreadReplyCount(chronoOpened.thread)).toBe(11);

        // (b2) Clock-skewed local echo older than summaryLatest.ts is not counted by onTimelineEvent,
        // so replyCount stays 12 and pendingReplyCount becomes 2 (length=14); confirmed MUST stay 11.
        const skewed = makePending('~local:skewed', 50, EventStatus.SENDING);
        chronoOpened.thread.addEvent(skewed, false);
        expect(chronoOpened.thread.length).toBe(14);
        expect(confirmedSdkThreadReplyCount(chronoOpened.thread)).toBe(11);
      } finally {
        chronoOpened.stopKeep?.();
      }

      // (b3) Chronological opened + room.addPendingEvent keeps echo outside thread.events (length=11).
      const chronoRoomPending = makePartialFixture(PendingEventOrdering.Chronological, {
        keep: true,
        opened: true,
      });
      try {
        const sending = makePending('~local:room-pending', 120, EventStatus.SENDING);
        chronoRoomPending.room.addPendingEvent(sending, 'txn-~local:room-pending');
        chronoRoomPending.room.updatePendingEvent(sending, EventStatus.NOT_SENT);
        expect(chronoRoomPending.thread.length).toBe(11);
        expect(confirmedSdkThreadReplyCount(chronoRoomPending.thread)).toBe(11);
      } finally {
        chronoRoomPending.stopKeep?.();
      }

      // (b4) Chronological opened + sync gap evicting $r10/$r11 + $r12 (12 confirmed) + NOT_SENT echo.
      const chronoGap = makePartialFixture(PendingEventOrdering.Chronological, {
        keep: true,
        opened: true,
      });
      try {
        await chronoGap.thread.resetLiveTimeline(null, null);
        chronoGap.thread.addEvent(new MatrixEvent(reply(12)), false);
        const failed = makePending('~local:gap-failed', 130, EventStatus.NOT_SENT);
        chronoGap.thread.addEvent(failed, false);
        expect(chronoGap.thread.length).toBe(14);
        expect(confirmedSdkThreadReplyCount(chronoGap.thread)).toBe(12);
      } finally {
        chronoGap.stopKeep?.();
      }

      // (c) Detached (both unopened with keepThreadReplyCounts and opened) + partial timeline + pending echo.
      for (const opened of [false, true]) {
        const detached = makePartialFixture(PendingEventOrdering.Detached, { keep: true, opened });
        try {
          const pending = makePending('~local:detached', 120, EventStatus.SENDING);
          detached.room.addPendingEvent(pending, 'txn-~local:detached');
          expect(detached.thread.length).toBe(12);
          const relationReads = detached.thread.events.map((event) =>
            vi.spyOn(event, 'isRelation')
          );
          expect(confirmedSdkThreadReplyCount(detached.thread)).toBe(11);
          relationReads.forEach((spy) => {
            expect(spy).not.toHaveBeenCalled();
            spy.mockRestore();
          });
          detached.room.updatePendingEvent(pending, EventStatus.NOT_SENT);
          expect(detached.thread.length).toBe(12);
          expect(confirmedSdkThreadReplyCount(detached.thread)).toBe(11);
        } finally {
          detached.stopKeep?.();
        }
      }
    } finally {
      Thread.hasServerSideSupport = prevSupport;
    }
  });
});
