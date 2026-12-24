import { Direction, MatrixEvent } from 'matrix-js-sdk';
import type { EventTimeline, MatrixClient, Room } from 'matrix-js-sdk';
import { describe, expect, it, vi } from 'vitest';
import { hydrateThreadFromCache, refreshLatestThreadSlice } from './threadOpenCacheController';
import { holdUnsavedRoomCacheGap } from '../../event-store/cache/db';
import { reconcileCachedThreadBackwardToken } from './threadOpenSdkBootstrap';
import {
  loadThreadCachedSnapshot,
  type ThreadCachedSnapshot,
} from '../../event-store/cache/eventRepository';

vi.mock('../../event-store/cache/eventRepository', async (original) => ({
  ...(await original<typeof import('../../event-store/cache/eventRepository')>()),
  loadThreadCachedSnapshot: vi.fn(),
}));

const ROOM_ID = '!room:example.org';
const THREAD_ID = '$thread-root:example.org';

const makeMessageEvent = (eventId: string, ts: number, threadRootId?: string) =>
  new MatrixEvent({
    content: {
      body: eventId,
      msgtype: 'm.text',
      ...(threadRootId ? { 'm.relates_to': { event_id: threadRootId, rel_type: 'm.thread' } } : {}),
    },
    event_id: eventId,
    origin_server_ts: ts,
    room_id: ROOM_ID,
    sender: '@alice:example.org',
    type: 'm.room.message',
  });

/**
 * Minimal EventTimeline stand-in: single timeline (no neighbours) with a
 * mutable backward pagination token.
 */
const makeTimeline = (initialBackwardToken: string | null) => {
  let backwardToken = initialBackwardToken;
  const timeline = {
    getPaginationToken: vi.fn((dir: Direction) =>
      dir === Direction.Backward ? backwardToken : null
    ),
    getBackwardPaginationTokenForCache: vi.fn((): string | null | undefined => backwardToken),
    setPaginationToken: vi.fn((token: string | null, dir: Direction) => {
      if (dir === Direction.Backward) backwardToken = token;
    }),
    getNeighbouringTimeline: vi.fn(() => null),
  };
  return timeline as unknown as EventTimeline & typeof timeline;
};

describe('refreshLatestThreadSlice', () => {
  const setup = (
    initialBackwardToken: string | null,
    exhaustAfterPaginateCall?: number,
    initialEventsFetched = true
  ) => {
    const timeline = makeTimeline(initialBackwardToken);
    const rootEvent = makeMessageEvent(THREAD_ID, 1_000);
    const replyEvent = makeMessageEvent('$reply-1:example.org', 2_000, THREAD_ID);
    const thread = {
      getUnfilteredTimelineSet: () => ({ getLiveTimeline: () => timeline }),
      events: [replyEvent],
      initialEventsFetched,
      rootEvent,
    };
    const room = {
      roomId: ROOM_ID,
      getThread: vi.fn((threadId: string) => (threadId === THREAD_ID ? thread : null)),
      findEventById: vi.fn((eventId: string) => (eventId === THREAD_ID ? rootEvent : undefined)),
    } as unknown as Room;
    const paginateEventTimeline = vi.fn(async () => {
      if (
        exhaustAfterPaginateCall !== undefined &&
        paginateEventTimeline.mock.calls.length >= exhaustAfterPaginateCall
      ) {
        timeline.setPaginationToken(null, Direction.Backward);
      }
      return true;
    });
    const mx = { paginateEventTimeline } as unknown as MatrixClient;
    const persistThreadEventCache = vi.fn();
    const refresh = () =>
      refreshLatestThreadSlice(
        { mx, room, persistThreadEventCache, shouldAbortRefresh: () => false },
        THREAD_ID
      );
    return {
      mx,
      timeline,
      rootEvent,
      replyEvent,
      paginateEventTimeline,
      persistThreadEventCache,
      refresh,
    };
  };

  it.each([
    ['token-deep-history', 3],
    ['token-last-page', 1],
  ] as const)(
    'records a complete snapshot when %s exhausts after %i pages',
    async (token, pages) => {
      // If prefetch has not reached the start, the open caches the remaining history.
      const { paginateEventTimeline, persistThreadEventCache, refresh } = setup(token, pages);

      const result = await refresh();

      expect(paginateEventTimeline).toHaveBeenCalledTimes(pages);
      expect(persistThreadEventCache).toHaveBeenCalledTimes(1);
      const [threadId, , , beforeToken, tailLoaded, snapshotComplete] =
        persistThreadEventCache.mock.calls[0]!;
      expect(threadId).toBe(THREAD_ID);
      expect(beforeToken).toBeNull();
      expect(tailLoaded).toBe(true);
      expect(snapshotComplete).toBe(true);
      expect(result?.confirmedBackwardStart?.getPaginationToken(Direction.Backward)).toBeNull();
    }
  );

  it('does not persist a continuation that resumes inside a reconnected segment', async () => {
    const {
      timeline,
      rootEvent,
      replyEvent,
      paginateEventTimeline,
      persistThreadEventCache,
      refresh,
    } = setup('interior');
    timeline.getBackwardPaginationTokenForCache.mockReturnValue(undefined);
    paginateEventTimeline.mockResolvedValueOnce(false);

    expect((await refresh())?.confirmedBackwardStart).toBeUndefined();

    expect(paginateEventTimeline).toHaveBeenCalledOnce();
    expect(persistThreadEventCache).toHaveBeenCalledExactlyOnceWith(
      THREAD_ID,
      [replyEvent],
      rootEvent,
      undefined,
      true,
      false
    );
    expect(timeline.getPaginationToken(Direction.Backward)).toBe('interior');
  });

  it('does not treat an unopened thread with an anchored null cursor as terminal', async () => {
    const { paginateEventTimeline, persistThreadEventCache, refresh, replyEvent, rootEvent } =
      setup(null, undefined, false);

    expect((await refresh())?.confirmedBackwardStart).toBeUndefined();
    expect(paginateEventTimeline).not.toHaveBeenCalled();
    expect(persistThreadEventCache).toHaveBeenCalledExactlyOnceWith(
      THREAD_ID,
      [replyEvent],
      rootEvent,
      undefined,
      true,
      false
    );
  });

  it('skips pagination entirely when the SDK has no backward token', async () => {
    const { paginateEventTimeline, persistThreadEventCache, refresh } = setup(null);

    const result = await refresh();

    expect(result?.confirmedBackwardStart?.getPaginationToken(Direction.Backward)).toBeNull();
    expect(paginateEventTimeline).not.toHaveBeenCalled();
    expect(persistThreadEventCache).toHaveBeenCalledTimes(1);
  });

  it('discards a page that loses its backward token during background cancellation', async () => {
    const { mx, timeline, paginateEventTimeline, persistThreadEventCache, refresh } =
      setup('token-last-page');
    const controller = new AbortController();
    Object.assign(mx, { getBackgroundAbortSignal: () => controller.signal });
    paginateEventTimeline.mockImplementationOnce(async () => {
      timeline.setPaginationToken(null, Direction.Backward);
      controller.abort();
      return false;
    });

    const result = await refresh();

    expect(result).toBeUndefined();
    expect(persistThreadEventCache).not.toHaveBeenCalled();
  });

  it('does not confirm exhaustion when a later page clears the token and fails', async () => {
    const {
      timeline,
      rootEvent,
      replyEvent,
      paginateEventTimeline,
      persistThreadEventCache,
      refresh,
    } = setup('older');
    paginateEventTimeline.mockResolvedValueOnce(true).mockImplementationOnce(async () => {
      timeline.setPaginationToken(null, Direction.Backward);
      throw new Error('Placeholder page failed');
    });

    const result = await refresh();

    expect(paginateEventTimeline).toHaveBeenCalledTimes(2);
    expect(result).toEqual({
      events: [replyEvent],
      pageFailed: true,
      confirmedBackwardStart: undefined,
    });
    expect(persistThreadEventCache).toHaveBeenCalledExactlyOnceWith(
      THREAD_ID,
      [replyEvent],
      rootEvent,
      undefined,
      true,
      false
    );
  });
});

describe('reconcileCachedThreadBackwardToken', () => {
  it.each([null, 'cached-older'])('preserves a live barrier when cache has %s', (backwardToken) => {
    const timeline = makeTimeline(null);
    timeline.getBackwardPaginationTokenForCache.mockReturnValue(undefined);
    reconcileCachedThreadBackwardToken(
      timeline,
      {
        cacheCoverage: {
          eventCount: 1,
          backwardToken,
          tailLoaded: true,
          relationSnapshotComplete: false,
        },
        events: [makeMessageEvent('$older', 1_000, THREAD_ID).event],
        hasMoreBefore: false,
      },
      [],
      THREAD_ID
    );
    expect(timeline.setPaginationToken).not.toHaveBeenCalled();
  });

  it.each([false, true])('takes the cached cursor unless a sync gap is above it (%s)', (gap) => {
    const timeline = makeTimeline('before-newest');
    const cacheCoverage = {
      eventCount: 1,
      backwardToken: 'before-cached',
      tailLoaded: true,
      relationSnapshotComplete: false,
      hasSyncGap: gap,
    };
    reconcileCachedThreadBackwardToken(
      timeline,
      {
        cacheCoverage,
        events: [makeMessageEvent('$older', 1_000, THREAD_ID).event],
        hasMoreBefore: false,
      },
      [makeMessageEvent('$newest', 9_000, THREAD_ID)],
      THREAD_ID
    );
    expect(timeline.getPaginationToken(Direction.Backward)).toBe(
      gap ? 'before-newest' : 'before-cached'
    );
  });
});

describe('hydrateThreadFromCache', () => {
  it('does not treat a stale root-only cache as complete when live Thread.length is higher', async () => {
    const rootEvent = makeMessageEvent(THREAD_ID, 1_000);
    rootEvent.setUnsigned({ 'm.relations': { 'm.thread': { count: 0 } } });
    vi.mocked(loadThreadCachedSnapshot).mockResolvedValueOnce({
      events: [rootEvent],
      cachedPage: {
        events: [],
        rootEvent: rootEvent.event,
        beforeToken: undefined,
        hasMoreBefore: false,
        expectedReplyCount: 0,
        snapshotComplete: true,
        relationSnapshotComplete: false,
        tailLoaded: true,
      },
    });

    const room = {
      roomId: ROOM_ID,
      getThread: vi.fn((threadId: string) =>
        threadId === THREAD_ID ? { length: 4, rootEvent } : null
      ),
      findEventById: vi.fn((eventId: string) => (eventId === THREAD_ID ? rootEvent : undefined)),
    } as unknown as Room;
    const mx = {
      getEventMapper: () => (event: ConstructorParameters<typeof MatrixEvent>[0]) =>
        new MatrixEvent(event),
    } as unknown as MatrixClient;

    const hydrated = await hydrateThreadFromCache(
      { mx, room, sessionId: 'session', isCurrentThread: () => true },
      THREAD_ID
    );

    expect(hydrated?.cacheCoverage).toMatchObject({
      snapshotComplete: false,
      expectedReplyCount: 0,
      backwardToken: undefined,
    });
  });

  it('keeps an explicitly incomplete count-less cached tail incomplete and preserves the SDK cursor when thread.length is 0', async () => {
    const rootEvent = makeMessageEvent(THREAD_ID, 1_000);
    const cachedReplies = Array.from({ length: 30 }, (_, index) =>
      makeMessageEvent(`$reply-${index + 1}:example.org`, 2_000 + index, THREAD_ID)
    );
    const timeline = makeTimeline('valid-server-older');
    vi.mocked(loadThreadCachedSnapshot).mockResolvedValueOnce({
      events: cachedReplies,
      cachedPage: {
        events: cachedReplies.map((event) => event.event),
        rootEvent: rootEvent.event,
        beforeToken: undefined,
        hasMoreBefore: false,
        expectedReplyCount: undefined,
        snapshotComplete: false,
        relationSnapshotComplete: false,
        tailLoaded: true,
      },
    } as unknown as ThreadCachedSnapshot);

    const room = {
      roomId: ROOM_ID,
      getThread: vi.fn((threadId: string) =>
        threadId === THREAD_ID ? { id: THREAD_ID, length: 0, events: [], rootEvent } : null
      ),
      findEventById: vi.fn((eventId: string) => (eventId === THREAD_ID ? rootEvent : undefined)),
    } as unknown as Room;
    const mx = {
      getEventMapper: () => (event: ConstructorParameters<typeof MatrixEvent>[0]) =>
        new MatrixEvent(event),
    } as unknown as MatrixClient;

    const hydrated = await hydrateThreadFromCache(
      { mx, room, sessionId: 'session', isCurrentThread: () => true },
      THREAD_ID
    );

    expect(hydrated?.cacheCoverage).toMatchObject({
      snapshotComplete: false,
      expectedReplyCount: undefined,
      backwardToken: undefined,
    });

    expect(hydrated).toBeDefined();
    reconcileCachedThreadBackwardToken(timeline, hydrated!, [cachedReplies[29]!], THREAD_ID);

    expect(timeline.getPaginationToken(Direction.Backward)).toBe('valid-server-older');
  });

  it("takes a cached copy across a sync gap as incomplete unless the server's summary covers it", async () => {
    const rootEvent = makeMessageEvent(THREAD_ID, 1_000);
    rootEvent.setUnsigned({ 'm.relations': { 'm.thread': { count: 2 } } });
    const replies = [1, 2].map((index) =>
      makeMessageEvent(`$reply-${index}:example.org`, 1_000 + index, THREAD_ID)
    );
    vi.mocked(loadThreadCachedSnapshot).mockResolvedValue({
      events: [rootEvent, ...replies],
      cachedPage: {
        events: replies.map((event) => event.event),
        rootEvent: rootEvent.event,
        beforeToken: null,
        hasMoreBefore: false,
        expectedReplyCount: 2,
        snapshotComplete: true,
        relationSnapshotComplete: false,
        tailLoaded: true,
      },
    } as unknown as ThreadCachedSnapshot);
    const thread: Record<string, unknown> = {
      id: THREAD_ID,
      length: 2,
      events: [],
      rootEvent,
      getUnfilteredTimelineSet: () => ({ getLiveTimeline: () => makeTimeline(null) }),
    };
    const room = {
      roomId: ROOM_ID,
      getThread: () => thread,
      findEventById: () => undefined,
    } as unknown as Room;
    thread.room = room;
    const mx = { getEventMapper: () => vi.fn() } as unknown as MatrixClient;
    const readCoverage = async () =>
      (
        await hydrateThreadFromCache(
          { mx, room, sessionId: 'session', isCurrentThread: () => true },
          THREAD_ID
        )
      )?.cacheCoverage;
    const summary = (index: number, count: number) => ({
      count,
      latest_event: { event_id: `$reply-${index}:example.org`, origin_server_ts: 1_000 + index },
    });

    expect(await readCoverage()).toMatchObject({ snapshotComplete: true, hasSyncGap: false });
    const release = holdUnsavedRoomCacheGap('session', ROOM_ID);
    try {
      expect(await readCoverage()).toMatchObject({ snapshotComplete: false, hasSyncGap: true });
      // A summary from before reply 2, one that names a reply the cache lacks, one that counts more.
      for (const stale of [summary(1, 1), summary(3, 2), summary(2, 3)]) {
        thread.serverThreadSummary = stale;
        // eslint-disable-next-line no-await-in-loop -- Each summary has its own read.
        expect(await readCoverage()).toMatchObject({ snapshotComplete: false, hasSyncGap: true });
      }
      thread.serverThreadSummary = summary(2, 2);
      expect(await readCoverage()).toMatchObject({ snapshotComplete: true, hasSyncGap: false });
      // The cache gets a live reply only after the gap's marker, so the thread can hold more.
      thread.events = [makeMessageEvent('$newest:example.org', 9_000, THREAD_ID)];
      expect(await readCoverage()).toMatchObject({ snapshotComplete: false, hasSyncGap: true });
    } finally {
      release();
    }
  });
});
