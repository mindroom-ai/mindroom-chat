import { Direction, MatrixError, MatrixEvent, Room, type MatrixClient } from 'matrix-js-sdk';
import { FeatureSupport, Thread } from 'matrix-js-sdk/lib/models/thread';
import { describe, expect, it, vi } from 'vitest';
import {
  makeEvent,
  makeRoom,
  makeTimeline,
} from '../../timeline/test-utils/RoomTimeline.test.shared';
import { runThreadOpenSdkBootstrap } from './threadOpenSdkBootstrap';
import { deferred } from './test-utils/deferred';

type BootstrapOptions = Parameters<typeof runThreadOpenSdkBootstrap>[0];
const makeOptions = (
  mx: object,
  room: object,
  overrides: Partial<Omit<BootstrapOptions, 'mx' | 'room'>> = {}
): BootstrapOptions => ({
  mx: mx as MatrixClient,
  room: room as Room,
  debugTraceId: undefined,
  isMounted: () => true,
  threadId: '$root',
  persistThreadEventCache: vi.fn(),
  pinThreadToBottomOnOpen: vi.fn(),
  setSupplementalThreadEvents: vi.fn(),
  onBootstrap: vi.fn(),
  shouldScrollToLatestOnOpen: true,
  ...overrides,
});

const flushAsyncWork = async () => {
  for (let index = 0; index < 5; index += 1) {
    await Promise.resolve();
  }
};

describe('runThreadOpenSdkBootstrap', () => {
  it.each(['terminal', 'live barrier', 'offline'] as const)(
    'requests a cursor-less first page for a tiny live slice (%s)',
    async (outcome) => {
      const offline = outcome === 'offline';
      const cacheToken = outcome === 'live barrier' ? undefined : null;
      const root = makeEvent('$root', { isThreadRoot: true });
      const replies = Array.from({ length: 8 }, (_, index) =>
        makeEvent(`$reply-${index}`, {
          relation: { rel_type: 'm.thread', event_id: '$root' },
          threadRootId: '$root',
        })
      );
      const timeline = {
        getEvents: () => replies,
        getNeighbouringTimeline: () => null,
        getBackwardPaginationTokenForCache: () => cacheToken,
        getPaginationToken: (direction: Direction) =>
          direction === Direction.Backward ? null : undefined,
        setPaginationToken: vi.fn(),
      };
      const thread = {
        id: '$root',
        rootEvent: root,
        events: replies,
        length: 80,
        initialEventsFetched: false,
        initialize: () => undefined,
        getUnfilteredTimelineSet: () => ({
          getLiveTimeline: () => timeline,
        }),
      };
      const room = makeRoom({ liveEvents: [root], threads: [thread] });
      const paginateEventTimeline = offline
        ? vi.fn().mockRejectedValue(new Error('offline'))
        : vi.fn().mockResolvedValue(false);
      const persistThreadEventCache = vi.fn();
      const onBootstrap = vi.fn();
      expect(
        await runThreadOpenSdkBootstrap(
          makeOptions({ paginateEventTimeline }, room, {
            persistThreadEventCache,
            onBootstrap,
          })
        )
      ).toBe(!offline);
      expect(paginateEventTimeline).toHaveBeenCalledExactlyOnceWith(timeline, { backwards: true });
      if (offline) {
        expect(onBootstrap).toHaveBeenCalledWith({ kind: 'load-error' });
        expect(persistThreadEventCache).not.toHaveBeenCalled();
      } else {
        expect(persistThreadEventCache).toHaveBeenCalledWith('$root', replies, root, cacheToken);
        if (outcome === 'live barrier') {
          expect(onBootstrap).not.toHaveBeenCalledWith(
            expect.objectContaining({ kind: 'backward-boundary' })
          );
        }
      }
      expect(timeline.setPaginationToken).not.toHaveBeenCalled();
    }
  );

  it('loads replies through relations without a context request when only the root is loaded', async () => {
    const root = makeEvent('$root', { isThreadRoot: true, ts: 1 });
    const reply = makeEvent('$reply', {
      relation: { rel_type: 'm.thread', event_id: '$root' },
      threadRootId: '$root',
      ts: 2,
    });
    const events: Array<ReturnType<typeof makeEvent> | MatrixEvent> = [root];
    let backward: string | null = null;
    const timeline = {
      getEvents: () => events,
      getNeighbouringTimeline: () => null,
      getPaginationToken: () => backward,
      getBackwardPaginationTokenForCache: () => backward,
      setPaginationToken: (value: string | null) => {
        backward = value;
      },
    };
    const thread = {
      initialize: vi.fn(() => undefined),
      id: '$root',
      rootEvent: root,
      events,
      setEventMetadata: vi.fn(),
      flushPendingTimelineReset: vi.fn(),
      getUnfilteredTimelineSet: () => ({
        getLiveTimeline: () => timeline,
        addEventsToTimeline: (
          incoming: MatrixEvent[],
          _backwards: boolean,
          _state: boolean,
          _timeline: unknown,
          token: string | null
        ) => {
          incoming.forEach((event) => {
            if (!events.some((existing) => existing.getId() === event.getId()))
              events.unshift(event);
          });
          backward = token;
        },
      }),
    };
    const room = makeRoom({ liveEvents: [root], threads: [thread] });
    const mx = {
      paginateEventTimeline: vi.fn(),
      fetchRelations: vi.fn().mockResolvedValue({ chunk: [reply.event], next_batch: 'older' }),
      getEventMapper: () => () => reply,
    };
    const result = await runThreadOpenSdkBootstrap(makeOptions(mx, room));
    expect(result).toBe(true);
    expect(mx.paginateEventTimeline).not.toHaveBeenCalled();
    expect(events.map((event) => event.getId())).toEqual(['$reply', '$root']);
    expect(backward).toBe('older');
  });

  it.each([
    {
      hasChunk: true,
      nextBatch: undefined,
      expectedToken: null,
      expectedHasMore: false,
      expectedConfirmed: null,
    },
    {
      hasChunk: false,
      nextBatch: undefined,
      expectedToken: null,
      expectedHasMore: false,
      expectedConfirmed: null,
    },
    {
      hasChunk: true,
      nextBatch: 'older',
      expectedToken: 'older',
      expectedHasMore: true,
      expectedConfirmed: undefined,
    },
  ])(
    'reconciles backward availability and confirmation in no-model relations fallback (hasChunk=$hasChunk, next_batch=$nextBatch)',
    async ({ hasChunk, nextBatch, expectedToken, expectedHasMore, expectedConfirmed }) => {
      const root = makeEvent('$root', { isThreadRoot: true, ts: 1 });
      const reply = makeEvent('$reply', {
        relation: { rel_type: 'm.thread', event_id: '$root' },
        threadRootId: '$root',
        ts: 2,
      });
      const room = makeRoom({ liveEvents: [root], threads: [] });
      const mx = {
        getEventTimeline: vi.fn().mockResolvedValue(null),
        fetchRelations: vi
          .fn()
          .mockResolvedValue({ chunk: hasChunk ? [reply.event] : [], next_batch: nextBatch }),
        getEventMapper: () => () => reply,
      };
      const persistThreadEventCache = vi.fn();
      const setSupplementalThreadEvents = vi.fn();
      const onBootstrap = vi.fn();

      const result = await runThreadOpenSdkBootstrap(
        makeOptions(mx, room, {
          missingKnownReplies: () => true,
          persistThreadEventCache,
          setSupplementalThreadEvents,
          onBootstrap,
        })
      );

      expect(result).toBe(true);
      if (hasChunk) {
        expect(setSupplementalThreadEvents).toHaveBeenCalledExactlyOnceWith('$root', [reply]);
        expect(persistThreadEventCache).toHaveBeenCalledExactlyOnceWith(
          '$root',
          [reply],
          root,
          expectedToken
        );
      } else {
        expect(setSupplementalThreadEvents).not.toHaveBeenCalled();
        expect(persistThreadEventCache).not.toHaveBeenCalled();
      }
      expect(onBootstrap).toHaveBeenCalledExactlyOnceWith(
        expectedHasMore
          ? { kind: 'no-model-cursor' }
          : { kind: 'backward-boundary', confirmedBackwardStart: expectedConfirmed }
      );
    }
  );

  it('does not publish backward availability or exhaustion for an empty nonterminal no-model relations page', async () => {
    const root = makeEvent('$root', { isThreadRoot: true, ts: 1 });
    const room = makeRoom({ liveEvents: [root], threads: [] });
    const mx = {
      getEventTimeline: vi.fn().mockResolvedValue(null),
      fetchRelations: vi.fn().mockResolvedValue({ chunk: [], next_batch: 'older' }),
      getEventMapper: () => vi.fn(),
    };
    const persistThreadEventCache = vi.fn();
    const setSupplementalThreadEvents = vi.fn();
    const onBootstrap = vi.fn();

    const result = await runThreadOpenSdkBootstrap(
      makeOptions(mx, room, {
        missingKnownReplies: () => true,
        persistThreadEventCache,
        setSupplementalThreadEvents,
        onBootstrap,
      })
    );

    expect(result).toBe(true);
    expect(setSupplementalThreadEvents).not.toHaveBeenCalled();
    expect(persistThreadEventCache).not.toHaveBeenCalled();
    expect(onBootstrap).not.toHaveBeenCalled();
  });

  it.each(['context', 'missing-thread-relations', 'empty-thread-relations'])(
    'stops after cancellation during %s without mapping or publishing fetched events',
    async (phase) => {
      const { promise: pending, resolve: finishFetch } = deferred<unknown>();
      const threadTimeline = makeTimeline([]);
      const thread = {
        initialize: vi.fn(() => undefined),
        id: '$root',
        events: [],
        getUnfilteredTimelineSet: () => ({
          getLiveTimeline: () => threadTimeline,
        }),
      };
      const room = makeRoom({
        liveEvents: [],
        threads: phase === 'empty-thread-relations' ? [thread] : [],
      });
      const mx = {
        getEventTimeline: vi.fn(() => (phase === 'context' ? pending : Promise.resolve())),
        fetchRelations: vi.fn(() => pending),
        paginateEventTimeline: vi.fn().mockResolvedValue(false),
        getEventMapper: vi.fn(),
      };
      let mounted = true;
      const persistThreadEventCache = vi.fn();
      const setSupplementalThreadEvents = vi.fn();
      const onBootstrap = vi.fn();
      const work = runThreadOpenSdkBootstrap(
        makeOptions(mx, room, {
          debugTraceId: 'test',
          isMounted: () => mounted,
          persistThreadEventCache,
          setSupplementalThreadEvents,
          onBootstrap,
          shouldScrollToLatestOnOpen: false,
        })
      );
      await flushAsyncWork();
      if (phase !== 'context') expect(mx.fetchRelations).toHaveBeenCalledOnce();
      mounted = false;
      finishFetch({ chunk: [{ event_id: '$reply' }], next_batch: 'older' });

      expect(await work).toBe(false);
      expect(mx.getEventMapper).not.toHaveBeenCalled();
      expect(persistThreadEventCache).not.toHaveBeenCalled();
      expect(setSupplementalThreadEvents).not.toHaveBeenCalled();
      expect(onBootstrap).not.toHaveBeenCalledWith({ kind: 'load-error' });
      expect(thread.events).toEqual([]);
      expect(threadTimeline.setPaginationToken).not.toHaveBeenCalled();
    }
  );

  it.each([true, false])(
    'initializes an unopened SDK thread before reading its timeline (mounted=%s)',
    async (stayMounted) => {
      const root = makeEvent('$root', { isThreadRoot: true, ts: 1 });
      const { promise: initialization, resolve: finishInitialization } = deferred<void>();
      const threadTimeline = makeTimeline([]);
      const thread = {
        id: '$root',
        events: [root],
        rootEvent: root,
        initialize: vi.fn(() => initialization),
        flushPendingTimelineReset: vi.fn(),
        setEventMetadata: vi.fn(),
        getUnfilteredTimelineSet: () => ({
          getLiveTimeline: () => threadTimeline,
          addEventsToTimeline: vi.fn(),
        }),
      };
      const room = makeRoom({ liveEvents: [root], threads: [thread] });
      const mx = {
        fetchRelations: vi.fn().mockResolvedValue({ chunk: [] }),
        getEventMapper: () => (event: ConstructorParameters<typeof MatrixEvent>[0]) =>
          new MatrixEvent(event),
        getEventTimeline: vi.fn(),
        paginateEventTimeline: vi.fn().mockResolvedValue(false),
      };
      let mounted = true;
      const work = runThreadOpenSdkBootstrap(
        makeOptions(mx, room, {
          debugTraceId: 'test',
          isMounted: () => mounted,
        })
      );
      await flushAsyncWork();
      // A recorded sync gap is materialized first, so its conversion errors still reach the open.
      expect(thread.flushPendingTimelineReset.mock.invocationCallOrder[0]).toBeLessThan(
        thread.initialize.mock.invocationCallOrder[0]!
      );
      expect(mx.paginateEventTimeline).not.toHaveBeenCalled();

      mounted = stayMounted;
      finishInitialization();

      expect(await work).toBe(stayMounted);
      expect(mx.paginateEventTimeline).toHaveBeenCalledTimes(stayMounted ? 1 : 0);
    }
  );

  it('creates an initialized SDK thread and runs first-open timeline bootstrap', async () => {
    const root = makeEvent('$root', { isThreadRoot: true, ts: 1 });
    const room = makeRoom({ liveEvents: [root] });
    const onBootstrap = vi.fn();
    const pinThreadToBottomOnOpen = vi.fn();
    const mx = {
      fetchRelations: vi.fn().mockResolvedValue(undefined),
      getEventMapper: vi.fn(),
      getEventTimeline: vi.fn(),
      paginateEventTimeline: vi.fn().mockResolvedValue(false),
    };

    const options = makeOptions(mx, room, {
      debugTraceId: 'test',
      pinThreadToBottomOnOpen,
      onBootstrap,
    });
    const shouldContinue = await runThreadOpenSdkBootstrap(options);

    expect(shouldContinue).toBe(true);
    expect(room.createThread).toHaveBeenCalledOnce();
    expect(room.createThread).toHaveBeenCalledWith('$root', root, [], false);
    expect(onBootstrap).toHaveBeenCalledWith({ kind: 'root-ready' });
    expect(pinThreadToBottomOnOpen).toHaveBeenCalledTimes(1);
    expect(mx.getEventTimeline).not.toHaveBeenCalled();
    expect(mx.paginateEventTimeline).toHaveBeenCalledOnce();
    expect(mx.fetchRelations).toHaveBeenCalledOnce();

    const createdThread = room.createThread.mock.results[0]?.value;
    expect(createdThread).toBeDefined();
    expect(room.getThread('$root')).toBe(createdThread);
    expect(createdThread?.initialEventsFetched).toBe(true);
    expect(createdThread?.replayEvents).toBeNull();

    const secondShouldContinue = await runThreadOpenSdkBootstrap(options);

    expect(secondShouldContinue).toBe(true);
    expect(room.getThread('$root')).toBe(createdThread);
    expect(room.createThread).toHaveBeenCalledOnce();
  });

  it('keeps an in-timeline root with no known replies usable when both offline requests fail', async () => {
    const root = makeEvent('$root', { isThreadRoot: true, ts: 1 });
    const room = makeRoom({ liveEvents: [root] });
    const onBootstrap = vi.fn();
    const mx = {
      getEventTimeline: vi.fn(),
      paginateEventTimeline: vi.fn().mockRejectedValue(new Error('offline')),
      fetchRelations: vi.fn().mockRejectedValue(new Error('offline')),
    };
    expect(await runThreadOpenSdkBootstrap(makeOptions(mx, room, { onBootstrap }))).toBe(false);
    expect(mx.paginateEventTimeline).toHaveBeenCalledOnce();
    expect(mx.fetchRelations).toHaveBeenCalledOnce();
    expect(onBootstrap.mock.calls).toEqual([[{ kind: 'root-ready' }]]);
  });

  it.each([
    'unanchored recovery cursor',
    'forward gap',
    'initialized',
    'initialized during open',
  ] as const)('only publishes offline root readiness without a live cursor (%s)', async (mode) => {
    const hasForwardGap = mode === 'forward gap';
    const unanchored = mode === 'unanchored recovery cursor';
    const hasCursor = unanchored || hasForwardGap;
    const root = makeEvent('$root', {
      isThreadRoot: true,
      ts: 1,
      unsigned: hasCursor ? { 'm.relations': { 'm.thread': { count: 0 } } } : undefined,
    });
    const timeline = {
      getEvents: () => [],
      getNeighbouringTimeline: () => null,
      getBackwardPaginationTokenForCache: () =>
        unanchored ? undefined : hasCursor ? 'converted:older' : null,
      getPaginationToken: (direction: Direction) => {
        if (direction === Direction.Backward) return hasCursor ? 'converted:older' : null;
        return hasForwardGap ? 'newer' : null;
      },
    };
    const detached = { ...timeline, getEvents: () => [root] };
    const thread = {
      id: '$root',
      rootEvent: root,
      events: [],
      length: 0,
      initialEventsFetched: mode !== 'initialized during open',
      async initialize() {
        this.initialEventsFetched = true;
      },
      getUnfilteredTimelineSet: () => ({
        getLiveTimeline: () => timeline,
        getTimelines: () => (hasForwardGap ? [detached, timeline] : [timeline]),
      }),
    };
    const room = makeRoom({ liveEvents: [root], threads: [thread] });
    const mx = {
      paginateEventTimeline: vi.fn().mockRejectedValue(new Error('Offline')),
      fetchRelations: vi.fn().mockRejectedValue(new Error('Offline')),
    };
    const onBootstrap = vi.fn();

    expect(await runThreadOpenSdkBootstrap(makeOptions(mx, room, { onBootstrap }))).toBe(false);
    expect(mx.paginateEventTimeline).toHaveBeenCalledExactlyOnceWith(timeline, {
      backwards: true,
    });
    expect(mx.fetchRelations).toHaveBeenCalledTimes(hasCursor ? 0 : 1);
    expect(onBootstrap).toHaveBeenCalledExactlyOnceWith(
      hasCursor ? { kind: 'load-error', retryableCursor: true } : { kind: 'root-ready' }
    );
  });

  it.each([undefined, 'older'])(
    'keeps a successful fallback reply after the initial request fails (next batch: %s)',
    async (next_batch) => {
      const root = makeEvent('$root', { isThreadRoot: true, ts: 1 });
      const reply = makeEvent('$reply', {
        relation: { rel_type: 'm.thread', event_id: '$root' },
        threadRootId: '$root',
        ts: 2,
      });
      const room = makeRoom({ liveEvents: [root] });
      const mx = {
        paginateEventTimeline: vi.fn().mockRejectedValue(new Error('Placeholder page error')),
        fetchRelations: vi.fn().mockResolvedValue({ chunk: [reply.event], next_batch }),
        getEventMapper: () => () => reply,
      };
      const onBootstrap = vi.fn();
      const persistThreadEventCache = vi.fn();
      const result = await runThreadOpenSdkBootstrap(
        makeOptions(mx, room, {
          persistThreadEventCache,
          onBootstrap,
        })
      );

      expect(result).toBe(true);
      expect(onBootstrap).not.toHaveBeenCalledWith({ kind: 'load-error' });
      expect((room as unknown as Room).getThread('$root')?.events).toContain(reply);
      expect(persistThreadEventCache).toHaveBeenCalledExactlyOnceWith(
        '$root',
        [reply],
        root,
        next_batch ?? null
      );
    }
  );

  it.each(['reply page', 'request failure', 'missing chunk'] as const)(
    'falls back for an empty cursorless window with known replies (%s)',
    async (outcome) => {
      const root = makeEvent('$root', {
        isThreadRoot: true,
        unsigned: { 'm.relations': { 'm.thread': { count: 3 } } },
      });
      const reply = makeEvent('$reply', {
        relation: { rel_type: 'm.thread', event_id: '$root' },
        threadRootId: '$root',
      });
      const room = makeRoom({ liveEvents: [root] });
      room.createThread('$root', root);
      const success = outcome === 'reply page';
      const unavailable = outcome === 'missing chunk';
      const offline = new Error('Offline');
      const mx = {
        paginateEventTimeline: vi
          .fn()
          .mockRejectedValue(
            unavailable ? new MatrixError({ errcode: 'M_FORBIDDEN' }, 403) : offline
          ),
        fetchRelations:
          success || unavailable
            ? vi.fn().mockResolvedValue(success ? { chunk: [reply.event] } : {})
            : vi.fn().mockRejectedValue(offline),
        getEventMapper: () => () => reply,
      };
      const onHistoryUnavailable = vi.fn();
      const onBootstrap = vi.fn();

      expect(
        await runThreadOpenSdkBootstrap(
          makeOptions(mx, room, { onBootstrap, onHistoryUnavailable })
        )
      ).toBe(success);
      expect(mx.fetchRelations).toHaveBeenCalledOnce();
      expect((room as unknown as Room).getThread('$root')?.events).toEqual(success ? [reply] : []);
      if (success) expect(onBootstrap).not.toHaveBeenCalledWith({ kind: 'load-error' });
      else expect(onBootstrap).toHaveBeenCalledExactlyOnceWith({ kind: 'load-error' });
      if (unavailable) expect(onHistoryUnavailable).toHaveBeenCalledExactlyOnceWith(false);
      else expect(onHistoryUnavailable).not.toHaveBeenCalled();
    }
  );

  it('does not create another SDK thread when the root already has one', async () => {
    const root = makeEvent('$root', { isThreadRoot: true, ts: 1 });
    const reply = makeEvent('$reply', {
      relation: { rel_type: 'm.thread', event_id: '$root' },
      threadRootId: '$root',
      ts: 2,
    });
    const threadTimeline = makeTimeline([]);
    const thread = {
      initialize: vi.fn(() => undefined),
      id: '$root',
      events: [reply],
      rootEvent: root,
      getUnfilteredTimelineSet: () => ({
        getLiveTimeline: () => threadTimeline,
      }),
    };
    const room = makeRoom({ liveEvents: [root], threads: [thread] });
    vi.spyOn(room, 'findEventById');
    const mx = {
      fetchRelations: vi.fn(),
      getEventMapper: vi.fn(),
      getEventTimeline: vi.fn(),
      paginateEventTimeline: vi.fn().mockResolvedValue(false),
    };

    const shouldContinue = await runThreadOpenSdkBootstrap(
      makeOptions(mx, room, { debugTraceId: 'test' })
    );

    expect(shouldContinue).toBe(true);
    expect(room.createThread).not.toHaveBeenCalled();
    // Only the pending-local-echo check needs the room-wide lookup.
    expect(room.findEventById).toHaveBeenCalledTimes(1);
  });

  it('keeps first-open backfill and a racing reply when SDK metadata initialization completes', async () => {
    const previousThreadSupport = Thread.hasServerSideSupport;
    Thread.hasServerSideSupport = FeatureSupport.Stable;

    const { promise: rootFetch, resolve: resolveRootFetch } = deferred<Record<string, unknown>>();
    // The open's first page; the SDK's own initialization would page a second time.
    const paginateEventTimeline = vi.fn(async () => {
      const existingReply = new MatrixEvent({
        content: {
          body: 'Existing reply',
          msgtype: 'm.text',
          'm.relates_to': { event_id: '$root', rel_type: 'm.thread' },
        },
        event_id: '$existing-reply',
        origin_server_ts: 2,
        room_id: room.roomId,
        sender: '@bob:example.org',
        type: 'm.room.message',
      });
      room.getThread('$root')?.addEvent(existingReply, false);
      return false;
    });
    const client = {
      canSupport: new Map(),
      fetchRoomEvent: vi.fn(() => rootFetch),
      fetchRelations: vi.fn().mockResolvedValue(undefined),
      getEventMapper:
        () =>
        (event: Record<string, unknown>): MatrixEvent =>
          event instanceof MatrixEvent ? event : new MatrixEvent(event),
      getUserId: () => '@alice:example.org',
      paginateEventTimeline,
      supportsThreads: () => true,
    } as unknown as MatrixClient;
    const room = new Room('!room:example.org', client, '@alice:example.org');
    const root = new MatrixEvent({
      content: { body: 'Root', msgtype: 'm.text' },
      event_id: '$root',
      origin_server_ts: 1,
      room_id: room.roomId,
      sender: '@alice:example.org',
      type: 'm.room.message',
    });
    room.getUnfilteredTimelineSet().addEventToTimeline(root, room.getLiveTimeline(), {
      addToState: false,
      roomState: room.currentState,
      toStartOfTimeline: false,
    });

    try {
      await runThreadOpenSdkBootstrap(makeOptions(client, room, { debugTraceId: 'test' }));

      const thread = room.getThread('$root');
      expect(thread).not.toBeNull();
      expect(thread?.events.map((event) => event.getId())).toContain('$existing-reply');

      const reply = new MatrixEvent({
        content: {
          body: 'Reply',
          msgtype: 'm.text',
          'm.relates_to': { event_id: '$root', rel_type: 'm.thread' },
        },
        event_id: '$reply',
        origin_server_ts: 2,
        room_id: room.roomId,
        sender: '@alice:example.org',
        type: 'm.room.message',
      });
      thread?.addEvent(reply, false);
      expect(thread?.events).toContain(reply);

      resolveRootFetch(root.event);
      await flushAsyncWork();

      expect(thread?.events).toContain(reply);
      expect(thread?.events.map((event) => event.getId())).toContain('$existing-reply');
      expect(paginateEventTimeline).toHaveBeenCalledOnce();
    } finally {
      Thread.hasServerSideSupport = previousThreadSupport;
    }
  });
});
