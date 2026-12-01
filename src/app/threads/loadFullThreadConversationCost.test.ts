import 'fake-indexeddb/auto';
import {
  createClient,
  Direction,
  MatrixEvent,
  RelationType,
  Room,
  type Thread,
} from 'matrix-js-sdk';
import { expect, it, vi } from 'vitest';
import {
  saveThreadEventsToCache,
  loadThreadCachedSnapshot,
} from '../event-store/cache/eventRepository';
import { threadForkContent } from '../event-store/threads/threadFork';
import { mergeThreadHistoryEvents } from './fork/loadThreadHistory';
import {
  createBackfillScheduler,
  createEnginePersistFacade,
  enqueueThreadBackfillJob,
} from '../event-store/engine';
import { loadFullThreadConversationCost } from './loadFullThreadConversationCost';

it.each([false, true])(
  'reads a disconnected thread without changing its SDK cursor (cycle=%s)',
  async (cycle) => {
    const mx = createClient({ baseUrl: 'https://example.org', userId: '@viewer:example.org' });
    const room = new Room('!room:example.org', mx, '@viewer:example.org');
    const event = (id: number) => ({
      event_id: `$event${id}`,
      type: 'm.room.message',
      room_id: room.roomId,
      origin_server_ts: id,
      sender: '@mindroom_code:example.org',
      unsigned: {},
      content:
        id === 0
          ? { body: 'Root', msgtype: 'm.text' }
          : {
              body: `Reply ${id}`,
              msgtype: 'm.text',
              'm.relates_to': { rel_type: RelationType.Thread, event_id: '$event0' },
              'io.mindroom.ai_run': { version: 1, cost: { usd: '0.01' } },
            },
    });
    const root = new MatrixEvent(event(0));
    const latest = new MatrixEvent(event(55));
    const timelineSet = room.getUnfilteredTimelineSet();
    const live = timelineSet.getLiveTimeline();
    live.setPaginationToken('unlinked-tail', Direction.Backward);
    const thread = {
      rootEvent: root,
      events: [latest],
      timelineSet,
      getUnfilteredTimelineSet: () => timelineSet,
    };
    vi.spyOn(room, 'getThread').mockReturnValue(thread as unknown as Thread);
    const relations = vi
      .spyOn(mx, 'fetchRelations')
      .mockImplementation(async (_room, _thread, _rel, _type, options) => {
        const id = options?.from ? Number(options.from) : 55;
        return {
          chunk: [event(id)],
          next_batch: cycle && id === 53 ? '54' : id > 1 ? String(id - 1) : undefined,
        };
      });
    const persistThreadEventCache = vi.fn();
    const scheduler = createBackfillScheduler();
    const background = !cycle
      ? enqueueThreadBackfillJob({ mx, scheduler, room, threadId: '$event0' })
      : undefined;
    const result = await loadFullThreadConversationCost({
      mx,
      room,
      threadId: '$event0',
      sessionId: undefined,
      scheduler,
      ignoredUserIds: new Set(),
      viewerId: '@viewer:example.org',
      liveEvents: thread.events,
      isCurrent: () => true,
      persist: {
        persistThreadEventCache: vi.fn(),
        persistRoomEventCache: vi.fn(),
        forRoom: () => ({
          persistThreadEventCache,
          persistRoomEventCache: vi.fn(),
          isCurrent: () => true,
        }),
      },
    });
    if (cycle) {
      expect(relations).toHaveBeenCalledTimes(3);
      expect(result.failed).toBe(true);
      expect(persistThreadEventCache).not.toHaveBeenCalled();
    } else {
      expect((await background)?.nextBatchToken).toBe('5');
      expect(relations).toHaveBeenCalledTimes(105);
      expect(result.failed).toBe(false);
      expect(result.cost?.byEventId.get('$event55')).toEqual({
        usd: 0.55,
        replyCount: 55,
        hasUnknownCost: false,
      });
      expect(persistThreadEventCache).toHaveBeenCalledWith(
        '$event0',
        result.history.own.events,
        root,
        null,
        true,
        true,
        undefined,
        true
      );
    }
    expect(thread.events).toEqual([latest]);
    expect(live.getPaginationToken(Direction.Backward)).toBe('unlinked-tail');
  }
);

const fixture = (fork = false) => {
  const sessionId = fork ? 'fork-cost' : 'stale-cost';
  const viewerId = '@viewer:example.org';
  const mx = createClient({ baseUrl: 'https://example.org', userId: viewerId });
  const room = new Room('!room:example.org', mx, viewerId);
  const threadId = '$root';
  const raw = (id: string, ts: number, cost?: number) => ({
    type: 'm.room.message',
    event_id: id,
    room_id: room.roomId,
    sender: '@mindroom_code:example.org',
    origin_server_ts: ts,
    unsigned: {},
    content: {
      body: id,
      msgtype: 'm.text',
      ...(cost
        ? {
            'm.relates_to': { rel_type: RelationType.Thread, event_id: threadId },
            'io.mindroom.ai_run': { version: 1, cost: { usd: cost } },
          }
        : fork
          ? threadForkContent({
              roomId: '!unjoined:example.org',
              threadId: '$parent',
              eventId: '$parent',
            })
          : {}),
    },
  });
  const root = raw(threadId, 1);
  const current = raw('$current', 3, 2);
  vi.spyOn(room, 'findEventById').mockImplementation((id) =>
    id === threadId ? new MatrixEvent(root) : undefined
  );
  const relations = vi.spyOn(mx, 'fetchRelations').mockResolvedValue({ chunk: [current] });
  const args = {
    mx,
    room,
    sessionId,
    threadId,
    viewerId,
    ignoredUserIds: new Set<string>(),
    scheduler: createBackfillScheduler(),
    persist: createEnginePersistFacade({ sessionId }),
    isCurrent: () => true,
  };
  const readCache = () =>
    loadThreadCachedSnapshot({
      sessionId,
      roomId: room.roomId,
      threadId,
      limit: 100,
      maxPages: 1,
      mapEvent: mx.getEventMapper(),
    });
  return { args, raw, root, relations, readCache };
};

it('does not resurrect a cached $1 reply missing from the exhausted $2 server snapshot', async () => {
  const { args, raw, root, readCache } = fixture();
  const stale = raw('$stale', 2, 1);
  await saveThreadEventsToCache(
    args.sessionId,
    args.room.roomId,
    args.threadId,
    [stale],
    root,
    'partial'
  );
  const staleRendered = new MatrixEvent(stale);
  const result = await loadFullThreadConversationCost({ ...args, liveEvents: [staleRendered] });
  expect(result.cost?.complete).toBe(true);
  expect(result.cost?.byEventId.get('$current')?.usd).toBe(2);
  expect(result.cost?.byEventId.has('$stale')).toBe(false);
  // The already-open viewport still has the cached row; only genuine new SDK events can add IDs.
  const arrived = new MatrixEvent(raw('$arrived', 4, 3));
  expect(
    mergeThreadHistoryEvents(result.history.own, [staleRendered, arrived], [arrived]).map((event) =>
      event.getId()
    )
  ).toEqual(['$root', '$current', '$arrived']);
  await vi.waitFor(async () => {
    const cache = await readCache();
    expect(cache?.snapshotComplete).toBe(true);
    expect(cache?.events.map((event) => event.getId())).toEqual(['$root', '$current']);
  });
});

it('persists only fork-owned events even when the parent cannot be opened', async () => {
  const { args, relations, readCache } = fixture(true);
  const result = await loadFullThreadConversationCost(args);
  expect(result).toMatchObject({ failed: true, unavailable: true });
  await vi.waitFor(async () => {
    const cache = await readCache();
    expect(cache?.snapshotComplete).toBe(true);
    expect(cache?.events.map((event) => event.getId())).toEqual(['$root', '$current']);
  });
  await loadFullThreadConversationCost(args);
  expect(relations).toHaveBeenCalledOnce();
});
