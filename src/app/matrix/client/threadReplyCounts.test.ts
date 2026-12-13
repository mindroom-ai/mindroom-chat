import {
  ClientEvent,
  createClient,
  Direction,
  EventStatus,
  PendingEventOrdering,
  type IEvent,
  type MatrixClient,
  MatrixEvent,
  Room,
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
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadRoomThreads } from '../../event-store/threads/roomThreadList';
import { buildThreadRecord, getThreadReplyCount } from '../../event-store/threads/threadRecord';
import {
  confirmedSdkThreadReplyCount,
  keepThreadReplyCounts,
  reconcileThreadReplyCount,
} from './threadReplyCounts';
import { defined } from '../../../test/utils/defined';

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
const json = (body: unknown) =>
  new Response(JSON.stringify(body), { headers: { 'Content-Type': 'application/json' } });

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
  const server: { replies: IEvent[]; pageGate?: Promise<void>; pageSize?: number } = {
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
  const deliver = async (events: IEvent[]) => {
    batch += 1;
    const response = {
      next_batch: `batch-${batch}`,
      rooms: { join: { [roomId]: joinedRoom(events) } },
    };
    const waiting = waitingSyncs.shift();
    if (waiting) waiting(json(response));
    else pendingSyncs.push(response);
    await settle();
  };
  const start = async (keep = true) => {
    if (keep) keepThreadReplyCounts(mx);
    void mx.startClient({ threadSupport: true, lazyLoadMembers: true });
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
    } finally {
      Thread.hasServerSideSupport = prevSupport;
    }
  });
});
