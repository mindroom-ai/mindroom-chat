import { Direction, MatrixEvent, Room, type MatrixClient } from 'matrix-js-sdk';
import { FeatureSupport, Thread } from 'matrix-js-sdk/lib/models/thread';
import { describe, expect, it, vi } from 'vitest';
import { makeEvent, makeRoom } from '../../timeline/test-utils/RoomTimeline.test.shared';
import { runThreadOpenSdkBootstrap } from './threadOpenSdkBootstrap';

const flushAsyncWork = async (cycles = 5) => {
  for (let index = 0; index < cycles; index += 1) {
    await Promise.resolve();
  }
};

describe('runThreadOpenSdkBootstrap', () => {
  it.each([false, true])(
    'requests a cursor-less first page for a tiny live slice (offline: %s)',
    async (offline) => {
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
          getTimelines: () => [timeline],
        }),
      };
      const room = makeRoom({ liveEvents: [root], threads: [thread] });
      const paginateEventTimeline = offline
        ? vi.fn().mockRejectedValue(new Error('offline'))
        : vi.fn().mockResolvedValue(false);
      const persistThreadEventCache = vi.fn();
      const onBootstrap = vi.fn();
      expect(
        await runThreadOpenSdkBootstrap({
          debugTraceId: undefined,
          isMounted: () => true,
          mx: { paginateEventTimeline } as never,
          room: room as never,
          threadId: '$root',
          persistThreadEventCache,
          pinThreadToBottomOnOpen: vi.fn(),
          setSupplementalThreadEvents: vi.fn(),
          onBootstrap,
          shouldScrollToLatestOnOpen: true,
        })
      ).toBe(!offline);
      expect(paginateEventTimeline).toHaveBeenCalledExactlyOnceWith(timeline, { backwards: true });
      if (offline) {
        expect(onBootstrap).toHaveBeenCalledWith({ kind: 'load-error' });
        expect(persistThreadEventCache).not.toHaveBeenCalled();
      } else expect(persistThreadEventCache).toHaveBeenCalledWith('$root', replies, root, null);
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
        getTimelines: () => [timeline],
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
    const result = await runThreadOpenSdkBootstrap({
      debugTraceId: undefined,
      isMounted: () => true,
      mx: mx as never,
      room: room as never,
      threadId: '$root',
      persistThreadEventCache: vi.fn(),
      pinThreadToBottomOnOpen: vi.fn(),
      setSupplementalThreadEvents: vi.fn(),
      onBootstrap: vi.fn(),
      shouldScrollToLatestOnOpen: true,
    });
    expect(result).toBe(true);
    expect(mx.paginateEventTimeline).not.toHaveBeenCalled();
    expect(events.map((event) => event.getId())).toEqual(['$reply', '$root']);
    expect(backward).toBe('older');
  });

  it.each(['context', 'missing-thread-relations', 'empty-thread-relations'])(
    'stops after cancellation during %s without mapping or publishing fetched events',
    async (phase) => {
      let finishFetch!: (value: unknown) => void;
      const pending = new Promise((resolve) => {
        finishFetch = resolve;
      });
      const threadTimeline = {
        getEvents: () => [],
        getNeighbouringTimeline: () => null,
        getPaginationToken: () => null,
        setPaginationToken: vi.fn(),
      };
      const thread = {
        initialize: vi.fn(() => undefined),
        id: '$root',
        events: [],
        addEvents: vi.fn(),
        getUnfilteredTimelineSet: () => ({
          getLiveTimeline: () => threadTimeline,
          getTimelines: () => [threadTimeline],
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
      const work = runThreadOpenSdkBootstrap({
        debugTraceId: 'test',
        isMounted: () => mounted,
        mx: mx as never,
        persistThreadEventCache,
        pinThreadToBottomOnOpen: vi.fn(),
        room: room as never,
        setSupplementalThreadEvents,
        onBootstrap,
        shouldScrollToLatestOnOpen: false,
        threadId: '$root',
      });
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
      expect(thread.addEvents).not.toHaveBeenCalled();
      expect(threadTimeline.setPaginationToken).not.toHaveBeenCalled();
    }
  );

  it.each([true, false])(
    'initializes an unopened SDK thread before reading its timeline (mounted=%s)',
    async (stayMounted) => {
      const root = makeEvent('$root', { isThreadRoot: true, ts: 1 });
      let finishInitialization!: () => void;
      const initialization = new Promise<void>((resolve) => {
        finishInitialization = resolve;
      });
      const threadTimeline = {
        getEvents: () => [],
        getNeighbouringTimeline: () => null,
        getPaginationToken: () => null,
        setPaginationToken: vi.fn(),
      };
      const thread = {
        id: '$root',
        events: [root],
        rootEvent: root,
        initialize: vi.fn(() => initialization),
        flushPendingTimelineReset: vi.fn(),
        setEventMetadata: vi.fn(),
        getUnfilteredTimelineSet: () => ({
          getLiveTimeline: () => threadTimeline,
          getTimelines: () => [threadTimeline],
          addEventsToTimeline: vi.fn(),
        }),
      };
      const room = makeRoom({ liveEvents: [root], threads: [thread] });
      const mx = {
        fetchRelations: vi.fn().mockResolvedValue({ chunk: [] }),
        getEventMapper: vi.fn(),
        getEventTimeline: vi.fn(),
        paginateEventTimeline: vi.fn().mockResolvedValue(false),
      };
      let mounted = true;
      const work = runThreadOpenSdkBootstrap({
        debugTraceId: 'test',
        isMounted: () => mounted,
        mx: mx as never,
        persistThreadEventCache: vi.fn(),
        pinThreadToBottomOnOpen: vi.fn(),
        room: room as never,
        setSupplementalThreadEvents: vi.fn(),
        onBootstrap: vi.fn(),
        shouldScrollToLatestOnOpen: true,
        threadId: '$root',
      });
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

    const options = {
      debugTraceId: 'test',
      isMounted: () => true,
      mx: mx as never,
      persistThreadEventCache: vi.fn(),
      pinThreadToBottomOnOpen,
      room: room as never,
      setSupplementalThreadEvents: vi.fn(),
      onBootstrap,
      shouldScrollToLatestOnOpen: true,
      threadId: '$root',
    };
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
    expect(
      await runThreadOpenSdkBootstrap({
        debugTraceId: undefined,
        isMounted: () => true,
        mx: mx as never,
        room: room as never,
        onBootstrap,
        persistThreadEventCache: vi.fn(),
        pinThreadToBottomOnOpen: vi.fn(),
        setSupplementalThreadEvents: vi.fn(),
        shouldScrollToLatestOnOpen: true,
        threadId: '$root',
      })
    ).toBe(false);
    expect(mx.paginateEventTimeline).toHaveBeenCalledOnce();
    expect(mx.fetchRelations).toHaveBeenCalledOnce();
    expect(onBootstrap.mock.calls).toEqual([[{ kind: 'root-ready' }]]);
  });

  it.each(['live cursor', 'detached history', 'initialized', 'initialized during open'] as const)(
    'only publishes offline root readiness without a live cursor (%s)',
    async (mode) => {
      const hasDetachedHistory = mode === 'detached history';
      const hasCursor = mode === 'live cursor' || hasDetachedHistory;
      const root = makeEvent('$root', {
        isThreadRoot: true,
        ts: 1,
        unsigned: hasCursor ? { 'm.relations': { 'm.thread': { count: 0 } } } : undefined,
      });
      const timeline = {
        getEvents: () => [],
        getNeighbouringTimeline: () => null,
        getPaginationToken: (direction: Direction) => {
          if (direction === Direction.Backward) return hasCursor ? 'converted:older' : null;
          return hasDetachedHistory ? 'newer' : null;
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
          getTimelines: () => (hasDetachedHistory ? [detached, timeline] : [timeline]),
        }),
      };
      const room = makeRoom({ liveEvents: [root], threads: [thread] });
      const mx = {
        paginateEventTimeline: vi.fn().mockRejectedValue(new Error('Offline')),
        fetchRelations: vi.fn().mockRejectedValue(new Error('Offline')),
      };
      const onBootstrap = vi.fn();

      expect(
        await runThreadOpenSdkBootstrap({
          debugTraceId: undefined,
          isMounted: () => true,
          mx: mx as never,
          room: room as never,
          threadId: '$root',
          persistThreadEventCache: vi.fn(),
          pinThreadToBottomOnOpen: vi.fn(),
          setSupplementalThreadEvents: vi.fn(),
          onBootstrap,
          shouldScrollToLatestOnOpen: true,
        })
      ).toBe(false);
      expect(mx.paginateEventTimeline).toHaveBeenCalledExactlyOnceWith(timeline, {
        backwards: true,
      });
      expect(mx.fetchRelations).toHaveBeenCalledTimes(hasCursor ? 0 : 1);
      expect(onBootstrap).toHaveBeenCalledExactlyOnceWith(
        hasCursor ? { kind: 'load-error', retryableCursor: true } : { kind: 'root-ready' }
      );
    }
  );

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
      const result = await runThreadOpenSdkBootstrap({
        debugTraceId: undefined,
        isMounted: () => true,
        mx: mx as never,
        room: room as never,
        threadId: '$root',
        persistThreadEventCache,
        pinThreadToBottomOnOpen: vi.fn(),
        setSupplementalThreadEvents: vi.fn(),
        onBootstrap,
        shouldScrollToLatestOnOpen: true,
      });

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

  it('does not create another SDK thread when the root already has one', async () => {
    const root = makeEvent('$root', { isThreadRoot: true, ts: 1 });
    const reply = makeEvent('$reply', {
      relation: { rel_type: 'm.thread', event_id: '$root' },
      threadRootId: '$root',
      ts: 2,
    });
    const threadTimeline = {
      getEvents: () => [],
      getNeighbouringTimeline: () => null,
      getPaginationToken: () => null,
      setPaginationToken: vi.fn(),
    };
    const thread = {
      initialize: vi.fn(() => undefined),
      id: '$root',
      events: [reply],
      rootEvent: root,
      addEvents: vi.fn(),
      getUnfilteredTimelineSet: () => ({
        getLiveTimeline: () => threadTimeline,
        getTimelines: () => [threadTimeline],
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

    const shouldContinue = await runThreadOpenSdkBootstrap({
      debugTraceId: 'test',
      isMounted: () => true,
      mx: mx as never,
      persistThreadEventCache: vi.fn(),
      pinThreadToBottomOnOpen: vi.fn(),
      room: room as never,
      setSupplementalThreadEvents: vi.fn(),
      onBootstrap: vi.fn(),
      shouldScrollToLatestOnOpen: true,
      threadId: '$root',
    });

    expect(shouldContinue).toBe(true);
    expect(room.createThread).not.toHaveBeenCalled();
    // Only the pending-local-echo check needs the room-wide lookup.
    expect(room.findEventById).toHaveBeenCalledTimes(1);
  });

  it('keeps first-open backfill and a racing reply when SDK metadata initialization completes', async () => {
    const previousThreadSupport = Thread.hasServerSideSupport;
    Thread.hasServerSideSupport = FeatureSupport.Stable;

    let resolveRootFetch: ((event: Record<string, unknown>) => void) | undefined;
    const rootFetch = new Promise<Record<string, unknown>>((resolve) => {
      resolveRootFetch = resolve;
    });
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
      await runThreadOpenSdkBootstrap({
        debugTraceId: 'test',
        isMounted: () => true,
        mx: client,
        persistThreadEventCache: vi.fn(),
        pinThreadToBottomOnOpen: vi.fn(),
        room,
        setSupplementalThreadEvents: vi.fn(),
        onBootstrap: vi.fn(),
        shouldScrollToLatestOnOpen: true,
        threadId: '$root',
      });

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

      resolveRootFetch?.(root.event);
      await flushAsyncWork();

      expect(thread?.events).toContain(reply);
      expect(thread?.events.map((event) => event.getId())).toContain('$existing-reply');
      expect(paginateEventTimeline).toHaveBeenCalledOnce();
    } finally {
      Thread.hasServerSideSupport = previousThreadSupport;
    }
  });
});
