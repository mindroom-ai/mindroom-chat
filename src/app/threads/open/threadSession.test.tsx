import { useLayoutEffect } from 'react';
import {
  createClient,
  Direction,
  EventStatus,
  MatrixEvent,
  Room,
  type Thread,
  type IEvent,
} from 'matrix-js-sdk';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { describe, expect, it, vi, type MockInstance } from 'vitest';
import { useThreadSession } from './useThreadSession';
import type { ThreadOpenRuntime, ThreadRoute, ThreadSession } from './threadSessionTypes';
import { useThreadOpenLifecycleController } from './threadOpenLifecycleController';
import {
  loadThreadCachedSnapshot,
  type ThreadCachedSnapshot,
} from '../../event-store/cache/eventRepository';
import * as timelineDebug from '../../diagnostics/timelineDebug';
import { createBackfillScheduler } from '../../event-store/engine';
import { isThreadHistoryComplete } from '../../event-store/threads/threadSummaryTimeline';
import {
  readThreadConversationHistory,
  summarizeConversationHistory,
} from '../loadFullThreadConversationCost';

vi.mock('../../event-store/cache/eventRepository', async (original) => ({
  ...(await original<typeof import('../../event-store/cache/eventRepository')>()),
  loadThreadCachedSnapshot: vi.fn(),
}));

const deferred = <T,>() => {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
};

const openFixture = () => {
  const mx = createClient({ baseUrl: 'https://example.org' });
  const room = new Room('!room:example.org', mx, '@user:example.org');
  const root = new MatrixEvent({
    event_id: '$a',
    room_id: room.roomId,
    sender: '@user:example.org',
    origin_server_ts: 1,
    type: 'm.room.message',
    content: { body: 'Root', msgtype: 'm.text' },
  });
  const reply = new MatrixEvent({
    event_id: '$reply',
    room_id: room.roomId,
    sender: '@user:example.org',
    origin_server_ts: 2,
    type: 'm.room.message',
    content: {
      body: 'Reply',
      msgtype: 'm.text',
      'm.relates_to': { rel_type: 'm.thread', event_id: '$a' },
    },
  });
  const timeline = room.getLiveTimeline();
  const thread = {
    rootEvent: root,
    events: [reply],
    initialize: () => undefined,
    getUnfilteredTimelineSet: () => room.getUnfilteredTimelineSet(),
  };
  // The thread lookup is stubbed to return `undefined` where the SDK says `Thread | null`.
  const getThread = vi.spyOn(room, 'getThread') as unknown as MockInstance<
    (threadId: string) => Thread | null | undefined
  >;
  getThread.mockImplementation(() => thread as never);
  vi.spyOn(room, 'findEventById').mockImplementation((id) => (id === '$a' ? root : undefined));
  const bootstrap = vi.spyOn(mx, 'paginateEventTimeline').mockResolvedValue(false);
  const context = vi.spyOn(mx, 'getEventTimeline').mockResolvedValue(timeline);
  vi.spyOn(mx, 'fetchRelations').mockResolvedValue({ chunk: [] });
  const rendered = new Map<string, MatrixEvent>();
  const persist = vi.fn();
  const runtime: ThreadOpenRuntime = {
    mx,
    room,
    sessionId: 'session',
    beginCacheWrite: () => persist,
    reconcile: vi.fn(async () => ({
      repaired: false,
      fetchedCount: 0,
      iterations: 1,
      aborted: false,
    })),
    seed: { waitForExistingOrQueued: () => undefined },
    render: {
      reset: vi.fn(() => rendered.clear()),
      append: vi.fn((_id, events: MatrixEvent[]) =>
        events.forEach((event) => rendered.set(event.getId()!, event))
      ),
      getEvents: vi.fn(() => [...rendered.values()]),
    },
    viewport: { resetForOpen: vi.fn(), resetAfterLeave: vi.fn(), requestLatestPin: vi.fn() },
  };
  const cache = (
    complete = true,
    replies = [reply],
    page: Partial<ThreadCachedSnapshot['cachedPage']> = {}
  ) => {
    const cachedPage = {
      events: replies.map((event) => event.event),
      rootEvent: root.event,
      hasMoreBefore: !complete,
      beforeToken: complete ? null : 'older',
      tailLoaded: complete,
      snapshotComplete: complete,
      relationSnapshotComplete: complete,
      expectedReplyCount: 1,
      ...page,
    } as ThreadCachedSnapshot['cachedPage'];
    return { ...cachedPage, events: [root, ...replies], cachedPage };
  };
  return { runtime, root, reply, timeline, bootstrap, context, rendered, cache, getThread };
};

/** With `concurrent`, React renders state updates later, batched, as the app's root does. */
const renderOpen = (runtime: ThreadOpenRuntime, initialRoute: ThreadRoute, concurrent = false) => {
  let session!: ThreadSession;
  let renderer!: ReactTestRenderer;
  const index = new Map<string, number>();
  const targetIndexes: Array<number | undefined> = [];
  function Harness({ route }: { route: ThreadRoute }) {
    session = useThreadSession(route);
    useLayoutEffect(() => {
      index.set('$reply', 7);
    });
    useThreadOpenLifecycleController({ route, commands: session.commands, runtime });
    useLayoutEffect(() => {
      const pending = session.targets.getPending();
      if (pending) targetIndexes.push(index.get(pending.eventId));
    });
    return null;
  }
  act(() => {
    renderer = create(<Harness route={initialRoute} />, {
      unstable_isConcurrent: concurrent,
    } as unknown as Parameters<typeof create>[1]);
  });
  return {
    get session() {
      return session;
    },
    targetIndexes,
    rerender(route: ThreadRoute) {
      act(() => renderer.update(<Harness route={route} />));
    },
    unmount() {
      act(() => renderer.unmount());
    },
  };
};

function renderSession(initialRoute: ThreadRoute) {
  let session: ThreadSession;
  let renderer: ReactTestRenderer;
  function Harness({ route }: { route: ThreadRoute }) {
    session = useThreadSession(route);
    return null;
  }
  act(() => {
    renderer = create(<Harness route={initialRoute} />);
  });
  return {
    get session() {
      return session;
    },
    rerender(route: ThreadRoute) {
      act(() => renderer.update(<Harness route={route} />));
    },
    unmount() {
      act(() => renderer.unmount());
    },
  };
}

describe('thread session targets', () => {
  it('keeps replacement targets safe from an older completion and retry', () => {
    const view = renderSession({ roomId: '!room', threadId: '$a' });
    const onScroll = vi.fn();
    const { targets, commands } = view.session;
    act(() => targets.queue({ threadId: '$a', eventId: '$reply', highlight: true, onScroll }));
    const first = targets.getPending()!;
    act(() => targets.advanceAttempt(first.requestId));
    expect(targets.getPending()?.attempts).toBe(1);
    act(() => targets.queue({ threadId: '$a', eventId: '$next', highlight: false }));
    const revision = view.session.snapshot.targetRevision;
    act(() => {
      targets.complete(first.requestId, true);
      targets.wakeRetry(first.requestId);
    });
    expect(targets.getPending()?.eventId).toBe('$next');
    expect(view.session.snapshot.targetRevision).toBe(revision);
    expect(onScroll).not.toHaveBeenCalled();
    expect(view.session.targets).toBe(targets);
    expect(view.session.commands).toBe(commands);
    view.unmount();
  });

  it('completes exact requests once and discards silently', () => {
    const view = renderSession({ roomId: '!room', threadId: '$a' });
    const { targets } = view.session;
    const onScroll = vi.fn();
    act(() => targets.queue({ threadId: '$a', eventId: '$reply', highlight: true, onScroll }));
    const first = targets.getPending()!;
    expect(first).not.toHaveProperty('onScroll');
    const revision = view.session.snapshot.targetRevision;
    act(() => targets.wakeRetry(first.requestId));
    expect(view.session.snapshot.targetRevision).toBe(revision + 1);
    act(() => {
      targets.complete(first.requestId, false);
      targets.complete(first.requestId, true);
    });
    expect(onScroll).toHaveBeenCalledTimes(1);
    expect(onScroll).toHaveBeenCalledWith(false);
    expect(targets.getPending()).toBeUndefined();
    act(() => targets.queue({ threadId: '$a', eventId: '$reply', highlight: true, onScroll }));
    act(() => targets.discard(targets.getPending()!.requestId));
    expect(targets.getPending()).toBeUndefined();
    expect(onScroll).toHaveBeenCalledTimes(1);
    view.unmount();
  });

  it('does not expose a usable data lease before runtime binding', () => {
    const view = renderSession({ roomId: '!room', threadId: '$a' });
    expect(view.session.commands.captureLease()).toBeUndefined();
    view.unmount();
  });
});

describe('thread session opening', () => {
  it('holds incomplete rows immediately but starts click work after the frame and cancels a departed open', async () => {
    vi.useFakeTimers();
    const frames = new Map<number, FrameRequestCallback>();
    let nextFrame = 0;
    vi.stubGlobal('window', { event: { type: 'click' } });
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
      frames.set(++nextFrame, callback);
      return nextFrame;
    });
    vi.stubGlobal('cancelAnimationFrame', (id: number) => frames.delete(id));
    const fixture = openFixture();
    const thread = fixture.runtime.room.getThread('$a')!;
    Object.assign(thread, { length: 3, initialize: vi.fn(() => new Promise(() => {})) });
    vi.mocked(loadThreadCachedSnapshot)
      .mockReset()
      .mockReturnValue(new Promise(() => {}));
    const route = { roomId: fixture.runtime.room.roomId, threadId: '$a' };
    const open = renderOpen(fixture.runtime, route, true);
    try {
      expect(open.session.snapshot.open.firstPaintHeld).toBe(true);
      await act(async () => undefined);
      expect(loadThreadCachedSnapshot).not.toHaveBeenCalled();
      expect(thread.initialize).not.toHaveBeenCalled();
      const paint = () => {
        const pending = [...frames.values()];
        frames.clear();
        pending.forEach((callback) => callback(0));
      };
      act(paint);
      expect(loadThreadCachedSnapshot).not.toHaveBeenCalled();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1);
      });
      expect(loadThreadCachedSnapshot).toHaveBeenCalledTimes(1);
      expect(thread.initialize).toHaveBeenCalledTimes(1);
      open.rerender({ ...route, threadId: '$other' });
      act(paint);
      open.rerender({ roomId: route.roomId });
      await act(async () => {
        await vi.runAllTimersAsync();
      });
      expect(loadThreadCachedSnapshot).toHaveBeenCalledTimes(1);
      expect(thread.initialize).toHaveBeenCalledTimes(1);
    } finally {
      open.unmount();
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });

  it('rejects SDK publication after route ownership changes before cleanup', async () => {
    const fixture = openFixture();
    fixture.getThread.mockReturnValue(undefined);
    vi.mocked(fixture.runtime.room.findEventById).mockReturnValue(undefined);
    const context = deferred<typeof fixture.timeline>();
    fixture.context.mockReturnValue(context.promise);
    vi.mocked(loadThreadCachedSnapshot)
      .mockReset()
      .mockReturnValue(new Promise(() => {}));
    const route = { roomId: fixture.runtime.room.roomId, threadId: '$a' };
    const view = renderSession(route);
    let cleanup!: () => void;
    act(() => {
      cleanup = view.session.commands.startOpen(fixture.runtime);
    });
    view.rerender({ ...route, threadId: '$b' });
    try {
      await act(async () => context.reject(new Error('Old request failed')));
      expect(view.session.snapshot.open.loadError).toBe(false);
      expect(view.session.snapshot.timelineRevision).toBe(0);
    } finally {
      cleanup();
      view.unmount();
    }
  });

  it.each([true, false])(
    'joins complete cache coverage with a stale server backward cursor (relations proven: %s)',
    async (relationSnapshotComplete) => {
      const fixture = openFixture();
      const bootstrap = deferred<boolean>();
      fixture.bootstrap.mockReturnValue(bootstrap.promise);
      fixture.timeline.setPaginationToken('stale-older', Direction.Backward);
      const cache = fixture.cache();
      vi.mocked(loadThreadCachedSnapshot)
        .mockReset()
        .mockResolvedValue({
          ...cache,
          // A count-proven page records its known start as hasMoreBefore: false, without a cursor.
          cachedPage: relationSnapshotComplete
            ? cache.cachedPage
            : { ...cache.cachedPage, relationSnapshotComplete, beforeToken: undefined },
        });
      const view = renderOpen(fixture.runtime, {
        roomId: fixture.runtime.room.roomId,
        threadId: '$a',
      });
      try {
        await act(async () => undefined);
        expect(view.session.snapshot.history.hasMoreCachedBack).toBe(false);
        await act(async () => bootstrap.resolve(false));
        expect(fixture.timeline.getPaginationToken(Direction.Backward)).toBeNull();
        expect(view.session.snapshot.history.hasMoreCachedBack).toBe(false);
      } finally {
        view.unmount();
      }
    }
  );

  it('drains the server cursor when the complete cache starts after the loaded replies', async () => {
    const fixture = openFixture();
    const bootstrap = deferred<boolean>();
    fixture.bootstrap.mockReturnValueOnce(bootstrap.promise).mockImplementationOnce(async () => {
      fixture.timeline.setPaginationToken(null, Direction.Backward);
      return false;
    });
    fixture.timeline.setPaginationToken('server-older', Direction.Backward);
    const cache = fixture.cache();
    const laterReply = { ...fixture.reply.event, event_id: '$later', origin_server_ts: 3 };
    vi.mocked(loadThreadCachedSnapshot)
      .mockReset()
      .mockResolvedValue({
        ...cache,
        cachedPage: {
          ...cache.cachedPage,
          events: [laterReply],
          relationSnapshotComplete: false,
          beforeToken: undefined,
        },
      });
    const view = renderOpen(fixture.runtime, {
      roomId: fixture.runtime.room.roomId,
      threadId: '$a',
    });
    try {
      await act(async () => undefined);
      const pinsAfterCache = vi.mocked(fixture.runtime.viewport.requestLatestPin).mock.calls.length;
      expect(pinsAfterCache).toBeGreaterThan(0);
      await act(async () => bootstrap.resolve(false));
      expect(fixture.runtime.viewport.requestLatestPin).toHaveBeenCalledTimes(pinsAfterCache);
      expect(fixture.bootstrap).toHaveBeenCalledTimes(2);
      expect(fixture.timeline.getPaginationToken(Direction.Backward)).toBeNull();
      expect(view.session.snapshot.history.hasMoreCachedBack).toBe(false);
    } finally {
      view.unmount();
    }
  });

  it('clears the SDK backward availability on a targeted cache hit', async () => {
    const fixture = openFixture();
    const bootstrap = deferred<boolean>();
    fixture.bootstrap.mockReturnValue(bootstrap.promise);
    fixture.timeline.setPaginationToken('server-older', Direction.Backward);
    vi.mocked(loadThreadCachedSnapshot).mockResolvedValue(fixture.cache());
    const view = renderOpen(fixture.runtime, {
      roomId: fixture.runtime.room.roomId,
      threadId: '$a',
      eventId: '$reply',
    });
    try {
      await act(async () => undefined);
      await act(async () => bootstrap.resolve(false));
      expect(fixture.timeline.getPaginationToken(Direction.Backward)).toBeNull();
      expect(view.session.snapshot.history.hasMoreCachedBack).toBe(false);
    } finally {
      view.unmount();
    }
  });

  it('opens a complete cache without fetching again when the root count predates a live reply', async () => {
    const fixture = openFixture();
    const { mx, room, sessionId } = fixture.runtime;
    fixture.root.setUnsigned({ 'm.relations': { 'm.thread': { count: 1 } } });
    const later = new MatrixEvent({
      ...fixture.reply.event,
      event_id: '$later',
      origin_server_ts: 3,
    });
    fixture.getThread.mockReturnValue({
      ...room.getThread('$a'),
      events: [fixture.reply, later],
    } as Thread);
    vi.mocked(loadThreadCachedSnapshot).mockResolvedValue(
      fixture.cache(true, [fixture.reply, later])
    );
    const view = renderOpen(fixture.runtime, { roomId: room.roomId, threadId: '$a' });
    try {
      await act(async () => undefined);
      const { open, history } = view.session.snapshot;
      expect(open.completeCacheHydrated).toBe(true);
      expect(history.hasIncompleteSlice).not.toBe(true);
      expect(!history.hasIncompleteSlice && (open.sdkReady || open.completeCacheHydrated)).toBe(
        true
      );
      expect(fixture.rendered.has('$later')).toBe(true);
      const read = await readThreadConversationHistory({
        mx,
        room,
        sessionId,
        threadId: '$a',
        scheduler: createBackfillScheduler(),
        isCurrent: () => true,
      });
      expect(read.own.complete).toBe(true);
      expect(mx.fetchRelations).not.toHaveBeenCalled();
    } finally {
      view.unmount();
    }
  });

  it.each([
    { count: 3, olderCache: false },
    { count: 3, olderCache: true },
    { count: 4, olderCache: false },
  ])(
    'preserves a null SDK cursor when it covers the root or the cache adds no older replies (%j)',
    async ({ count, olderCache }) => {
      const fixture = openFixture();
      const { room } = fixture.runtime;
      const reply = (n: number) =>
        new MatrixEvent({ ...fixture.reply.event, event_id: `$r${n}`, origin_server_ts: n + 1 });
      const replies = [reply(2), reply(3), reply(4)];
      fixture.root.setUnsigned({ 'm.relations': { 'm.thread': { count } } });
      fixture.getThread.mockReturnValue({
        ...room.getThread('$a'),
        events: [fixture.root, ...replies],
      } as Thread);
      fixture.timeline.setPaginationToken(null, Direction.Backward);
      vi.mocked(loadThreadCachedSnapshot).mockResolvedValue(
        fixture.cache(false, [olderCache ? reply(1) : replies[2]!], {
          beforeToken: 'before-cached',
        })
      );
      const view = renderOpen(fixture.runtime, {
        roomId: room.roomId,
        threadId: '$a',
        eventId: '$r4',
      });
      try {
        await act(async () => undefined);
        const { open, history } = view.session.snapshot;
        const cursor = fixture.timeline.getPaginationToken(Direction.Backward);
        expect(cursor).toBeNull();
        if (count === 3) expect(history.hasMoreCachedBack).toBe(false);
        expect(
          isThreadHistoryComplete({
            sdkLoaded: open.sdkReady && !history.hasIncompleteSlice,
            canPaginateBack: typeof cursor === 'string',
            hasMoreCachedBack: history.hasMoreCachedBack,
          })
        ).toBe(count === 3);
      } finally {
        view.unmount();
      }
    }
  );

  it('uses a cache cursor at the same earliest reply of an incomplete SDK window', async () => {
    const fixture = openFixture();
    const { room } = fixture.runtime;
    const later = new MatrixEvent({
      ...fixture.reply.event,
      event_id: '$later',
      origin_server_ts: 3,
    });
    const replies = [fixture.reply, later];
    fixture.root.setUnsigned({ 'm.relations': { 'm.thread': { count: 3 } } });
    fixture.getThread.mockReturnValue({ ...room.getThread('$a'), events: replies } as Thread);
    fixture.timeline.setPaginationToken(null, Direction.Backward);
    vi.mocked(loadThreadCachedSnapshot).mockResolvedValue(
      fixture.cache(false, replies, { beforeToken: 'before-r2' })
    );
    const view = renderOpen(fixture.runtime, {
      roomId: room.roomId,
      threadId: '$a',
      eventId: '$later',
    });
    try {
      await act(async () => undefined);
      expect(fixture.timeline.getPaginationToken(Direction.Backward)).toBe('before-r2');
      expect(view.session.snapshot.history.hasMoreCachedBack).toBe(true);
    } finally {
      view.unmount();
    }
  });

  it('keeps older pages available when an SDK window contains an attached room reply', async () => {
    const fixture = openFixture();
    const { room } = fixture.runtime;
    const ordinary = new MatrixEvent({
      ...fixture.reply.event,
      event_id: '$ordinary',
      origin_server_ts: 3,
      content: {
        msgtype: 'm.text',
        body: 'Quoting the root',
        'm.relates_to': { 'm.in_reply_to': { event_id: '$a' } },
      },
    });
    ordinary.setThreadId('$a');
    fixture.root.setUnsigned({ 'm.relations': { 'm.thread': { count: 2 } } });
    fixture.getThread.mockReturnValue({
      ...room.getThread('$a'),
      events: [fixture.reply, ordinary],
    } as Thread);
    fixture.timeline.setPaginationToken(null, Direction.Backward);
    vi.mocked(loadThreadCachedSnapshot).mockResolvedValue(
      fixture.cache(false, [fixture.reply], { beforeToken: 'before-second' })
    );
    const view = renderOpen(fixture.runtime, {
      roomId: room.roomId,
      threadId: '$a',
      eventId: '$reply',
    });
    try {
      await act(async () => undefined);
      expect(fixture.timeline.getPaginationToken(Direction.Backward)).toBe('before-second');
      expect(view.session.snapshot.history.hasMoreCachedBack).toBe(true);
    } finally {
      view.unmount();
    }
  });

  it.each([
    { beforeToken: 'cached-older', count: 3, cachedCount: 1 },
    { beforeToken: undefined, count: 3, cachedCount: 1 },
    { beforeToken: 'before-older', count: undefined, cachedCount: 5 },
    { beforeToken: 'before-without-count', count: undefined, cachedCount: undefined },
  ])(
    'keeps older history available on a disjoint targeted open with no SDK cursor (%j)',
    async ({ beforeToken, count, cachedCount }) => {
      const fixture = openFixture();
      const older = new MatrixEvent({
        ...fixture.reply.event,
        event_id: '$older',
        origin_server_ts: 1,
      });
      if (count !== undefined)
        fixture.root.setUnsigned({ 'm.relations': { 'm.thread': { count } } });
      fixture.timeline.setPaginationToken(null, Direction.Backward);
      vi.mocked(loadThreadCachedSnapshot).mockResolvedValue(
        fixture.cache(false, [older], { beforeToken, expectedReplyCount: cachedCount })
      );
      const view = renderOpen(fixture.runtime, {
        roomId: fixture.runtime.room.roomId,
        threadId: '$a',
        eventId: '$reply',
      });
      try {
        await act(async () => undefined);
        expect(fixture.timeline.getPaginationToken(Direction.Backward)).toBe(beforeToken ?? null);
        expect(view.session.snapshot.history.hasMoreCachedBack).toBe(true);
        if (!beforeToken) expect(view.session.snapshot.history.hasIncompleteSlice).toBe(true);
      } finally {
        view.unmount();
      }
    }
  );

  it.each([null, 'cached-older'])(
    'keeps a targeted disjoint cache cursor (%s) from replacing the SDK cursor',
    async (beforeToken) => {
      const fixture = openFixture();
      const { mx, room, sessionId } = fixture.runtime;
      const makeReply = (n: number) =>
        new MatrixEvent({
          ...fixture.reply.event,
          event_id: `$r${n}`,
          origin_server_ts: n + 1,
          sender: '@mindroom_code:example.org',
          content: {
            ...fixture.reply.getContent(),
            'io.mindroom.ai_run': { version: 1, cost: { usd: '0.01' } },
          },
        });
      fixture.root.setUnsigned({ 'm.relations': { 'm.thread': { count: 100 } } });
      const replies = Array.from({ length: 100 }, (_, index) => makeReply(index + 1));
      fixture.getThread.mockReturnValue({
        ...room.getThread('$a'),
        events: replies.slice(50),
      } as Thread);
      const older = replies.slice(0, 10);
      vi.mocked(loadThreadCachedSnapshot).mockResolvedValue(
        fixture.cache(false, older, { beforeToken, hasMoreBefore: true })
      );
      fixture.timeline.setPaginationToken('toward-missing-middle', Direction.Backward);
      const view = renderOpen(fixture.runtime, {
        roomId: fixture.runtime.room.roomId,
        threadId: '$a',
        eventId: '$r100',
      });
      try {
        await act(async () => undefined);
        expect(view.session.snapshot.open.sdkReady).toBe(true);
        expect(fixture.timeline.getPaginationToken(Direction.Backward)).toBe(
          'toward-missing-middle'
        );
        expect(view.session.snapshot.history.hasMoreCachedBack).toBe(true);
        vi.mocked(mx.fetchRelations).mockResolvedValue({
          chunk: replies.map((event) => event.event as IEvent),
        });
        const read = await readThreadConversationHistory({
          mx,
          room,
          sessionId,
          threadId: '$a',
          scheduler: createBackfillScheduler(),
          liveEvents: older,
          isCurrent: () => true,
        });
        const cost = summarizeConversationHistory(
          { mx, room, viewerId: '@user:example.org', ignoredUserIds: new Set() },
          read
        );
        expect(cost?.complete).toBe(true);
        expect(cost?.byEventId.get('$r100')).toMatchObject({ usd: 1, replyCount: 100 });
        expect(fixture.timeline.getPaginationToken(Direction.Backward)).toBe(
          'toward-missing-middle'
        );
      } finally {
        view.unmount();
      }
    }
  );

  it('still requires verification after exhausting a disjoint cache cursor with one reply missing', async () => {
    const fixture = openFixture();
    const { room } = fixture.runtime;
    const reply = (n: number) =>
      new MatrixEvent({ ...fixture.reply.event, event_id: `$r${n}`, origin_server_ts: n + 1 });
    const [first, cached, latest] = [reply(1), reply(2), reply(4)];
    fixture.root.setUnsigned({ 'm.relations': { 'm.thread': { count: 4 } } });
    fixture.timeline.setPaginationToken(null, Direction.Backward);
    vi.mocked(loadThreadCachedSnapshot).mockResolvedValue(fixture.cache(false, [cached]));
    const thread = { ...room.getThread('$a'), events: [latest] } as Thread;
    fixture.getThread.mockReturnValue(thread);
    const view = renderOpen(fixture.runtime, {
      roomId: room.roomId,
      threadId: '$a',
      eventId: '$r4',
    });
    try {
      await act(async () => undefined);
      expect(fixture.timeline.getPaginationToken(Direction.Backward)).toBe('older');
      act(() => {
        thread.events.unshift(first);
        fixture.timeline.setPaginationToken(null, Direction.Backward);
        view.session.commands.commitPage(view.session.commands.captureLease()!, {
          kind: 'back-network',
          hasMoreCachedBack: false,
        });
      });
      expect(view.session.snapshot.history.hasIncompleteSlice).toBe(true);
    } finally {
      view.unmount();
    }
  });

  it.each([1, 3])(
    'compares the targeted SDK slice at the start with the known reply count (%s)',
    async (count) => {
      const fixture = openFixture();
      fixture.root.setUnsigned({ 'm.relations': { 'm.thread': { count } } });
      fixture.timeline.setPaginationToken(null, Direction.Backward);
      vi.mocked(loadThreadCachedSnapshot).mockResolvedValue(
        fixture.cache(false, [fixture.reply], { beforeToken: null, hasMoreBefore: false })
      );
      const view = renderOpen(fixture.runtime, {
        roomId: fixture.runtime.room.roomId,
        threadId: '$a',
        eventId: '$reply',
      });
      try {
        await act(async () => undefined);
        expect(view.session.snapshot.history.hasIncompleteSlice).toBe(
          count === 3 ? true : undefined
        );
        act(() => {
          const lease = view.session.commands.captureLease()!;
          view.session.commands.commitPage(lease, {
            kind: 'back-network',
            hasMoreCachedBack: false,
          });
        });
        expect(view.session.snapshot.history.hasIncompleteSlice).toBe(
          count === 3 ? true : undefined
        );
      } finally {
        view.unmount();
      }
    }
  );

  it.each([
    { beforeToken: null, liveCount: 3 },
    { beforeToken: 'cached-older', liveCount: 3 },
    { beforeToken: 'cached-older', liveCount: undefined },
  ])(
    'keeps the SDK tail incomplete after refresh and pagination when replies are missing (%j)',
    async ({ beforeToken, liveCount }) => {
      const fixture = openFixture();
      const bootstrap = deferred<boolean>();
      fixture.timeline.setPaginationToken('sdk-older', Direction.Backward);
      if (liveCount !== undefined)
        fixture.root.setUnsigned({ 'm.relations': { 'm.thread': { count: liveCount } } });
      const older = new MatrixEvent({
        ...fixture.reply.event,
        event_id: '$older',
        origin_server_ts: 1,
      });
      vi.mocked(loadThreadCachedSnapshot).mockResolvedValue(
        fixture.cache(false, [older], { beforeToken, expectedReplyCount: 3 })
      );
      fixture.bootstrap.mockReturnValueOnce(bootstrap.promise).mockImplementationOnce(async () => {
        expect(fixture.timeline.getPaginationToken(Direction.Backward)).toBe('sdk-older');
        fixture.timeline.setPaginationToken(null, Direction.Backward);
        return false;
      });
      const view = renderOpen(fixture.runtime, {
        roomId: fixture.runtime.room.roomId,
        threadId: '$a',
      });
      try {
        await act(async () => undefined);
        await act(async () => bootstrap.resolve(false));
        expect(fixture.bootstrap).toHaveBeenCalledTimes(2);
        expect(fixture.timeline.getPaginationToken(Direction.Backward)).toBeNull();
        expect(view.session.snapshot.history).toMatchObject({
          hasMoreCachedBack: false,
          hasIncompleteSlice: true,
        });
        expect(fixture.runtime.beginCacheWrite()).toHaveBeenLastCalledWith(
          '$a',
          [fixture.reply],
          fixture.root,
          null,
          true,
          false,
          3
        );
        act(() => {
          view.session.commands.commitPage(view.session.commands.captureLease()!, {
            kind: 'back-network',
            hasMoreCachedBack: false,
          });
        });
        expect(view.session.snapshot.history.hasIncompleteSlice).toBe(true);
      } finally {
        view.unmount();
      }
    }
  );

  it('reports server failure while storage remains pending', async () => {
    const fixture = openFixture();
    fixture.getThread.mockReturnValue(undefined);
    vi.mocked(fixture.runtime.room.findEventById).mockReturnValue(undefined);
    fixture.context.mockRejectedValue(new Error('server unavailable'));
    vi.mocked(loadThreadCachedSnapshot)
      .mockReset()
      .mockReturnValue(new Promise(() => {}));
    const view = renderOpen(fixture.runtime, {
      roomId: fixture.runtime.room.roomId,
      threadId: '$a',
    });
    try {
      await act(async () => undefined);
      expect(view.session.snapshot.open.loadError).toBe(true);
      expect(view.session.snapshot.open.latestPending).toBe(false);
    } finally {
      view.unmount();
    }
  });

  it('keeps complete cached history known while SDK bootstrap is pending and after it fails', async () => {
    const fixture = openFixture();
    const network = deferred<typeof fixture.timeline>();
    fixture.getThread.mockReturnValue(null);
    vi.mocked(fixture.runtime.room.findEventById).mockReturnValue(undefined);
    fixture.context.mockReturnValue(network.promise);
    vi.mocked(loadThreadCachedSnapshot).mockResolvedValue(fixture.cache());
    const view = renderOpen(fixture.runtime, {
      roomId: fixture.runtime.room.roomId,
      threadId: '$a',
    });
    try {
      await act(async () => undefined);
      expect(view.session.snapshot.open).toMatchObject({
        sdkReady: false,
        completeCacheHydrated: true,
      });
      await act(async () => network.reject(new Error('offline')));
      expect(view.session.snapshot.open).toMatchObject({
        sdkReady: false,
        completeCacheHydrated: true,
        loadError: false,
      });
      expect(view.session.snapshot.history.hasMoreCachedBack).toBe(false);
    } finally {
      view.unmount();
    }
  });

  it.each([false, true])(
    'late cache preserves server pagination (complete=%s)',
    async (complete) => {
      const fixture = openFixture();
      const pending = deferred<ReturnType<typeof fixture.cache>>();
      vi.mocked(loadThreadCachedSnapshot).mockReset().mockReturnValue(pending.promise);
      fixture.timeline.setPaginationToken('server-older', Direction.Backward);
      vi.spyOn(fixture.runtime.mx, 'paginateEventTimeline').mockResolvedValue(false);
      const view = renderOpen(fixture.runtime, {
        roomId: fixture.runtime.room.roomId,
        threadId: '$a',
      });
      try {
        await act(async () => undefined);
        const history = view.session.snapshot.history;
        expect(history).toMatchObject({ hasMoreCachedBack: true, tailLoaded: true });
        await act(async () => pending.resolve(fixture.cache(complete)));
        expect(fixture.timeline.getPaginationToken(Direction.Backward)).toBe('server-older');
        expect(view.session.snapshot.history).toEqual(history);
        expect(fixture.rendered.get('$reply')).toBe(fixture.reply);
      } finally {
        view.unmount();
      }
    }
  );

  it.each(['cache-first', 'network-first'] as const)(
    'keeps a complete offline cache usable after server failure (%s)',
    async (order) => {
      const fixture = openFixture();
      Object.assign(fixture.runtime.room.getThread('$a')!, { events: [fixture.root] });
      const cache = deferred<ReturnType<typeof fixture.cache>>();
      const network = deferred<boolean>();
      vi.mocked(loadThreadCachedSnapshot).mockReset().mockReturnValue(cache.promise);
      fixture.bootstrap.mockReturnValue(network.promise);
      vi.mocked(fixture.runtime.mx.fetchRelations).mockRejectedValue(new Error('offline'));
      const view = renderOpen(fixture.runtime, {
        roomId: fixture.runtime.room.roomId,
        threadId: '$a',
      });
      try {
        const settleCache = () => act(async () => cache.resolve(fixture.cache()));
        const settleNetwork = () => act(async () => network.reject(new Error('offline')));
        if (order === 'cache-first') {
          await settleCache();
          await settleNetwork();
        } else {
          await settleNetwork();
          await settleCache();
        }
        expect(fixture.rendered.get('$reply')).toBe(fixture.reply);
        expect(view.session.snapshot.history.tailLoaded).toBe(true);
        expect(view.session.snapshot.open.loadError).toBe(false);
        expect(view.session.snapshot.open.latestPending).toBe(false);
      } finally {
        view.unmount();
      }
    }
  );

  it('ignores a late cache read after leaving and reopening the same thread', async () => {
    const fixture = openFixture();
    const oldCache = deferred<ReturnType<typeof fixture.cache>>();
    const newCache = deferred<ReturnType<typeof fixture.cache>>();
    vi.mocked(loadThreadCachedSnapshot)
      .mockReset()
      .mockReturnValueOnce(oldCache.promise)
      .mockReturnValueOnce(newCache.promise);
    const route = { roomId: fixture.runtime.room.roomId, threadId: '$a' };
    const view = renderOpen(fixture.runtime, route);
    try {
      view.rerender({ roomId: route.roomId });
      view.rerender(route);
      await act(async () => undefined);
      const stale = fixture.cache();
      stale.events.push(new MatrixEvent({ event_id: '$stale', origin_server_ts: 3 }));
      await act(async () => oldCache.resolve(stale));
      expect(fixture.rendered.has('$stale')).toBe(false);
      expect(view.session.snapshot.open.initialCacheHydrated).toBe(false);
      expect(fixture.runtime.reconcile).not.toHaveBeenCalled();
      await act(async () => newCache.resolve(fixture.cache()));
      expect(view.session.snapshot.open.initialCacheHydrated).toBe(true);
    } finally {
      view.unmount();
    }
  });

  it('loads and publishes server replies while the cache read is still pending', async () => {
    const fixture = openFixture();
    const pending = deferred<ReturnType<typeof fixture.cache>>();
    const thread = fixture.runtime.room.getThread('$a')!;
    Object.assign(thread, { events: [fixture.root] });
    fixture.bootstrap.mockImplementation(async () => {
      Object.assign(thread, { events: [fixture.root, fixture.reply] });
      return false;
    });
    vi.mocked(loadThreadCachedSnapshot).mockReset().mockReturnValue(pending.promise);
    const view = renderOpen(fixture.runtime, {
      roomId: fixture.runtime.room.roomId,
      threadId: '$a',
    });
    try {
      await act(async () => undefined);
      expect(fixture.rendered.get('$reply')).toBe(fixture.reply);
      expect(view.session.snapshot.open.latestPending).toBe(false);
      expect(view.session.snapshot.history.tailLoaded).toBe(true);
    } finally {
      view.unmount();
      await act(async () => pending.resolve(fixture.cache()));
    }
  });

  it('paints cached replies while the SDK is still converting a sync gap token', async () => {
    const fixture = openFixture();
    const reset = deferred<void>();
    Object.assign(fixture.runtime.room.getThread('$a')!, {
      events: [],
      flushPendingTimelineReset: vi.fn().mockReturnValueOnce(reset.promise),
    });
    vi.mocked(loadThreadCachedSnapshot).mockReset().mockResolvedValue(fixture.cache());
    const view = renderOpen(fixture.runtime, {
      roomId: fixture.runtime.room.roomId,
      threadId: '$a',
    });
    try {
      await act(async () => undefined);
      expect(fixture.rendered.get('$reply')).toBe(fixture.reply);
      expect(fixture.bootstrap).not.toHaveBeenCalled();
      await act(async () => reset.resolve());
      expect(view.session.snapshot.open.initialCacheHydrated).toBe(true);
      expect(fixture.runtime.reconcile).toHaveBeenCalledTimes(1);
    } finally {
      view.unmount();
      await act(async () => reset.resolve());
    }
  });

  it('publishes SDK root-ready tail coverage and one timeline revision/invalidation for a confirmed pending root', async () => {
    vi.mocked(loadThreadCachedSnapshot).mockReset();
    const fixture = openFixture();
    fixture.root.setStatus(EventStatus.SENDING);
    const cache = deferred<undefined>();
    vi.mocked(loadThreadCachedSnapshot).mockReturnValue(cache.promise);
    const view = renderOpen(fixture.runtime, {
      roomId: fixture.runtime.room.roomId,
      threadId: '$a',
    });
    expect(view.session.snapshot.history.tailLoaded).toBe(true);
    await act(async () => cache.resolve(undefined));
    expect(view.session.snapshot.history.tailLoaded).toBe(true);
    expect(view.session.snapshot.timelineRevision).toBe(1);
    expect(fixture.runtime.viewport.requestLatestPin).toHaveBeenCalledTimes(1);
    expect(view.session.snapshot.open.sdkReady).toBe(true);
    expect(fixture.bootstrap).not.toHaveBeenCalled();
    expect(fixture.context).not.toHaveBeenCalled();
    expect(fixture.runtime.reconcile).toHaveBeenCalledTimes(1);
    expect(view.session.snapshot.open.latestPending).toBe(false);
    view.unmount();
  });

  it.each(['navigate', 'leave', 'unmount'] as const)(
    'rejects latest refresh UI publication after synchronous %s while retaining completed persistence',
    async (transition) => {
      const fixture = openFixture();
      const route = { roomId: fixture.runtime.room.roomId, threadId: '$a' };
      const view = renderSession(route);
      let refresh!: Promise<boolean>;
      act(() => {
        refresh = view.session.commands.refreshLatest('$a', fixture.runtime);
        if (transition === 'unmount') view.unmount();
        else
          view.rerender(
            transition === 'leave' ? { roomId: route.roomId } : { ...route, threadId: '$b' }
          );
      });
      // No token means the helper has already persisted, before its owner's continuation.
      expect(fixture.runtime.beginCacheWrite()).toHaveBeenCalledTimes(1);
      const snapshot = view.session.snapshot;
      await act(async () => {
        expect(await refresh).toBe(false);
      });
      expect(fixture.runtime.render.append).not.toHaveBeenCalled();
      expect(fixture.rendered.size).toBe(0);
      expect(view.session.snapshot.history).toEqual(snapshot.history);
      expect(view.session.snapshot.timelineRevision).toBe(snapshot.timelineRevision);
      if (transition !== 'unmount') view.unmount();
    }
  );

  it('commits cache pages by identity and rejects pages from a departed data lifetime', async () => {
    vi.mocked(loadThreadCachedSnapshot).mockReset();
    const fixture = openFixture();
    const pending = deferred<ReturnType<typeof fixture.cache>>();
    vi.mocked(loadThreadCachedSnapshot).mockReturnValue(pending.promise);
    const route = { roomId: fixture.runtime.room.roomId, threadId: '$a' };
    const view = renderOpen(fixture.runtime, route);
    const lease = view.session.commands.captureLease()!;
    act(() => view.session.commands.beginManualHistoryRead());
    expect(view.session.snapshot.open.latestPending).toBe(false);
    act(() => {
      expect(
        view.session.commands.commitPage(lease, {
          kind: 'back-cache',
          events: [fixture.reply],
          hasMoreCachedBack: true,
        })
      ).toBe(true);
    });
    expect(fixture.rendered.get('$reply')).toBe(fixture.reply);
    expect(view.session.snapshot.history.hasMoreCachedBack).toBe(true);
    act(() => view.session.commands.markBackwardExhausted(lease));
    expect(view.session.snapshot.history.hasMoreCachedBack).toBe(false);
    view.rerender({ roomId: route.roomId });
    act(() => {
      expect(
        view.session.commands.commitPage(lease, { kind: 'front-network', tailLoaded: true })
      ).toBe(false);
    });
    expect(view.session.snapshot.history.tailLoaded).toBe(false);
    view.unmount();
    await act(async () => pending.resolve(fixture.cache()));
  });

  it('reports a missing SDK context and settles latest-open loading after cache miss', async () => {
    vi.mocked(loadThreadCachedSnapshot).mockReset().mockResolvedValue(undefined);
    const fixture = openFixture();
    fixture.getThread.mockReturnValue(undefined);
    vi.mocked(fixture.runtime.room.findEventById).mockReturnValue(undefined);
    fixture.context.mockRejectedValue(new Error('context unavailable'));
    const view = renderOpen(fixture.runtime, {
      roomId: fixture.runtime.room.roomId,
      threadId: '$a',
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(view.session.snapshot.open).toMatchObject({
      loadError: true,
      initialCacheHydrated: true,
      latestPending: false,
    });
    expect(fixture.runtime.reconcile).toHaveBeenCalledTimes(1);
    view.unmount();
  });

  it('seeds local echo roots without server-thread resets or cache/bootstrap requests', () => {
    const log = vi.spyOn(timelineDebug, 'logTimelineDebug');
    vi.mocked(loadThreadCachedSnapshot).mockReset();
    const fixture = openFixture();
    const local = new MatrixEvent({ ...fixture.root.event, event_id: '~local' });
    vi.mocked(fixture.runtime.room.findEventById).mockReturnValue(local);
    const view = renderOpen(fixture.runtime, {
      roomId: fixture.runtime.room.roomId,
      threadId: '~local',
    });
    expect(fixture.rendered.get('~local')).toBe(local);
    expect(view.session.snapshot.open.editResetEpoch).toBe(0);
    expect(fixture.runtime.viewport.resetForOpen).not.toHaveBeenCalled();
    expect(loadThreadCachedSnapshot).not.toHaveBeenCalled();
    expect(fixture.bootstrap).not.toHaveBeenCalled();
    view.unmount();
    const phases = log.mock.calls.map((call) => call[1]);
    log.mockRestore();
    expect(phases).toEqual([
      'thread-open-start',
      'thread-open-complete',
      'thread-open-settled',
      'thread-open-close',
    ]);
  });

  it('refreshes latest while closed only when requested and retains hydrated event identities', async () => {
    const fixture = openFixture();
    const view = renderSession({ roomId: fixture.runtime.room.roomId });
    let refreshed = false;
    await act(async () => {
      refreshed = await view.session.commands.refreshLatest('$a', fixture.runtime);
    });
    expect(refreshed).toBe(false);
    await act(async () => {
      refreshed = await view.session.commands.refreshLatest('$a', fixture.runtime, {
        allowWhenThreadClosed: true,
      });
    });
    expect(refreshed).toBe(true);
    expect(fixture.rendered.get('$reply')).toBe(fixture.reply);
    expect(view.session.snapshot.history.tailLoaded).toBe(true);
    expect(fixture.runtime.beginCacheWrite()).toHaveBeenCalledTimes(1);
    view.unmount();
  });

  it('paints exact cache instances, schedules one repair, and does not restart for snapshot updates', async () => {
    vi.mocked(loadThreadCachedSnapshot).mockReset();
    const fixture = openFixture();
    const pending = deferred<ReturnType<typeof fixture.cache>>();
    vi.mocked(loadThreadCachedSnapshot).mockReturnValue(pending.promise);
    const route = { roomId: fixture.runtime.room.roomId, threadId: '$a' };
    const view = renderOpen(fixture.runtime, route);
    expect(view.session.snapshot.open.latestPending).toBe(true);
    expect(view.session.snapshot.open.editResetEpoch).toBe(1);
    const lease = view.session.commands.captureLease()!;
    act(() => view.session.commands.notifyEventsChanged());
    expect(loadThreadCachedSnapshot).toHaveBeenCalledTimes(1);
    await act(async () => pending.resolve(fixture.cache()));
    expect(view.session.snapshot.open.initialCacheHydrated).toBe(true);
    expect(view.session.snapshot.open.completeCacheHydrated).toBe(true);
    expect(view.session.snapshot.open.latestPending).toBe(false);
    expect(view.session.snapshot.history).toEqual({ hasMoreCachedBack: false, tailLoaded: true });
    expect(fixture.rendered.get('$reply')).toBe(fixture.reply);
    expect(fixture.runtime.reconcile).toHaveBeenCalledTimes(1);
    const args = vi.mocked(fixture.runtime.reconcile).mock.calls[0]![0];
    expect(args.cachedPage?.hydratedEvents?.[1]).toBe(fixture.reply);
    expect(fixture.bootstrap).toHaveBeenCalledTimes(1);
    expect(fixture.runtime.viewport.requestLatestPin).toHaveBeenCalled();
    expect(view.session.commands.isCurrent(lease)).toBe(true);
    view.unmount();
    expect(view.session.commands.isCurrent(lease)).toBe(false);
  });

  it('keeps the tail of a complete cache when the SDK finishes before the next render', async () => {
    vi.mocked(loadThreadCachedSnapshot).mockReset();
    const fixture = openFixture();
    const cache = deferred<ReturnType<typeof fixture.cache>>();
    const sdk = deferred<boolean>();
    vi.mocked(loadThreadCachedSnapshot).mockReturnValue(cache.promise);
    fixture.bootstrap.mockReturnValue(sdk.promise);
    const view = renderOpen(
      fixture.runtime,
      { roomId: fixture.runtime.room.roomId, threadId: '$a' },
      true
    );
    const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
    try {
      // The cache lands complete, then the SDK finishes, and React renders only after both.
      await act(async () => {
        cache.resolve(fixture.cache());
        await settle();
        sdk.resolve(false);
        await settle();
      });
      expect(fixture.rendered.get('$reply')).toBe(fixture.reply);
      expect(view.session.snapshot.history).toEqual({ hasMoreCachedBack: false, tailLoaded: true });
    } finally {
      view.unmount();
    }
  });

  it.each(['partial', 'error'] as const)(
    'falls through %s cache to deferred SDK bootstrap',
    async (mode) => {
      vi.mocked(loadThreadCachedSnapshot).mockReset();
      const fixture = openFixture();
      const pending = deferred<ReturnType<typeof fixture.cache>>();
      const sdk = deferred<boolean>();
      vi.mocked(loadThreadCachedSnapshot).mockReturnValue(pending.promise);
      fixture.bootstrap.mockReturnValue(sdk.promise);
      const view = renderOpen(fixture.runtime, {
        roomId: fixture.runtime.room.roomId,
        threadId: '$a',
        eventId: '$reply',
      });
      await act(async () => {
        if (mode === 'error') pending.reject(new Error('cache unavailable'));
        else pending.resolve(fixture.cache(false));
      });
      expect(view.session.snapshot.open.initialCacheHydrated).toBe(true);
      expect(view.session.snapshot.open.loadError).toBe(false);
      expect(fixture.bootstrap).toHaveBeenCalledTimes(1);
      expect(fixture.runtime.reconcile).toHaveBeenCalledTimes(1);
      if (mode === 'partial') {
        expect(fixture.rendered.get('$reply')).toBe(fixture.reply);
        expect(view.session.snapshot.history.hasMoreCachedBack).toBe(true);
      }
      await act(async () => sdk.resolve(false));
      expect(view.session.snapshot.history.tailLoaded).toBe(true);
      expect(view.session.targets.getPending()?.eventId).toBe('$reply');
      expect(view.targetIndexes.length).toBeGreaterThan(0);
      expect(new Set(view.targetIndexes)).toEqual(new Set([7]));
      view.unmount();
    }
  );

  it('leaves, reopens the same ID, and keeps event-only navigation in the same data lifetime', async () => {
    vi.mocked(loadThreadCachedSnapshot).mockReset();
    const fixture = openFixture();
    const first = deferred<ReturnType<typeof fixture.cache>>();
    vi.mocked(loadThreadCachedSnapshot)
      .mockReturnValueOnce(first.promise)
      .mockResolvedValue(fixture.cache());
    const route = { roomId: fixture.runtime.room.roomId, threadId: '$a' };
    const view = renderOpen(fixture.runtime, route);
    const firstLease = view.session.commands.captureLease()!;
    view.rerender({ roomId: route.roomId });
    expect(view.session.snapshot.open.editResetEpoch).toBe(2);
    expect(view.session.snapshot.history).toEqual({ hasMoreCachedBack: false, tailLoaded: false });
    expect(view.session.commands.isCurrent(firstLease)).toBe(false);
    expect(fixture.runtime.viewport.resetAfterLeave).toHaveBeenCalledTimes(1);
    view.rerender(route);
    await act(async () => {
      await Promise.resolve();
    });
    const reopened = view.session.commands.captureLease()!;
    expect(reopened.generation).toBeGreaterThan(firstLease.generation);
    expect(view.session.snapshot.open.editResetEpoch).toBe(3);
    await act(async () => first.resolve(fixture.cache()));
    expect(fixture.runtime.reconcile).toHaveBeenCalledTimes(1);
    expect(fixture.rendered.get('$reply')).toBe(fixture.reply);
    view.rerender({ ...route, eventId: '$reply' });
    await act(async () => {
      await Promise.resolve();
    });
    expect(view.session.commands.isCurrent(reopened)).toBe(true);
    expect(view.session.snapshot.open.editResetEpoch).toBe(4);
    view.unmount();
  });
});

describe('thread session first paint', () => {
  const extraReply = (fixture: ReturnType<typeof openFixture>, id: string, ts: number) =>
    new MatrixEvent({
      event_id: id,
      room_id: fixture.runtime.room.roomId,
      sender: '@user:example.org',
      origin_server_ts: ts,
      type: 'm.room.message',
      content: {
        body: id,
        msgtype: 'm.text',
        'm.relates_to': { rel_type: 'm.thread', event_id: '$a' },
      },
    });

  it('holds the first paint while its rows leave out known replies, until the first page is in', async () => {
    vi.mocked(loadThreadCachedSnapshot).mockReset().mockResolvedValue(undefined);
    const fixture = openFixture();
    const thread = fixture.runtime.room.getThread('$a')!;
    const firstPage = deferred<void>();
    // Sync brought the newest of three replies; the two before it come with the first page.
    Object.assign(thread, { length: 3, initialize: () => firstPage.promise });
    const view = renderOpen(fixture.runtime, {
      roomId: fixture.runtime.room.roomId,
      threadId: '$a',
    });
    try {
      await act(async () => undefined);
      expect(view.session.snapshot.open.firstPaintHeld).toBe(true);
      await act(async () => {
        Object.assign(thread, {
          events: [extraReply(fixture, '$older', 0), extraReply(fixture, '$old', 1), fixture.reply],
          initialEventsFetched: true,
        });
        firstPage.resolve();
      });
      await act(async () => undefined);
      expect(view.session.snapshot.open.firstPaintHeld).toBe(false);
    } finally {
      view.unmount();
      firstPage.resolve();
    }
  });

  it('paints at once when its rows hold every known reply', async () => {
    vi.mocked(loadThreadCachedSnapshot)
      .mockReset()
      .mockReturnValue(new Promise(() => undefined));
    const fixture = openFixture();
    Object.assign(fixture.runtime.room.getThread('$a')!, { length: 1 });
    const view = renderOpen(fixture.runtime, {
      roomId: fixture.runtime.room.roomId,
      threadId: '$a',
    });
    expect(view.session.snapshot.open.firstPaintHeld).toBe(false);
    view.unmount();
  });

  it('paints what it has once the cap has passed without an answer', async () => {
    vi.useFakeTimers();
    vi.mocked(loadThreadCachedSnapshot)
      .mockReset()
      .mockReturnValue(new Promise(() => undefined));
    const fixture = openFixture();
    Object.assign(fixture.runtime.room.getThread('$a')!, {
      length: 3,
      initialize: () => new Promise(() => undefined),
    });
    const view = renderOpen(fixture.runtime, {
      roomId: fixture.runtime.room.roomId,
      threadId: '$a',
    });
    try {
      expect(view.session.snapshot.open.firstPaintHeld).toBe(true);
      act(() => {
        vi.advanceTimersByTime(599);
      });
      expect(view.session.snapshot.open.firstPaintHeld).toBe(true);
      act(() => {
        vi.advanceTimersByTime(1);
      });
      expect(view.session.snapshot.open.firstPaintHeld).toBe(false);
    } finally {
      view.unmount();
      vi.useRealTimers();
    }
  });
});
