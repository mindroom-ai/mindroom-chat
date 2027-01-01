// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { EventEmitter } from 'events';
import { StrictMode } from 'react';
import { render } from '@testing-library/react';
import {
  ClientEvent,
  createClient,
  Direction,
  EventTimeline,
  EventTimelineSet,
  EventStatus,
  KnownMembership,
  MatrixError,
  MatrixEvent,
  MatrixEventEvent,
  PendingEventOrdering,
  Room,
  RoomEvent,
  type IEvent,
} from 'matrix-js-sdk';
import { FeatureSupport, Thread, ThreadEvent } from 'matrix-js-sdk/lib/models/thread';
import { countLoadedThreadReplies } from '../../event-store/threads/threadUtils';
import { afterNextPaint } from '../../lib/nextPaint';
import { keepThreadReplyCounts } from '../../matrix/client/threadReplyCounts';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useThreadSession } from './useThreadSession';
import * as threadOpenCacheFirst from './threadOpenCacheFirst';
import { showThreadLoadOlderMessages } from '../../timeline/roomTimelineWindowController';
import type { ThreadOpenRuntime, ThreadRoute, ThreadSession } from './threadSessionTypes';
import { useThreadOpenLifecycleController } from './threadOpenLifecycleController';
import {
  loadCachedEventsAcrossRoomScopes,
  loadRoomCacheGap,
  loadThreadCachedSnapshot,
  type ThreadCachedSnapshot,
} from '../../event-store/cache/eventRepository';
import * as attachmentRepository from '../../event-store/cache/attachmentRepository';
import { hydrateLongTextSource } from '../../matrix/protocol/longText';
import { SILENT_SCHEDULE_RUN_EVENT_TYPE } from '../../matrix/protocol/silentScheduleRun';
import * as timelineDebug from '../../diagnostics/timelineDebug';
import { deferred } from './test-utils/deferred';
import { createRendererCleanup, threadMessage } from './test-utils/threadOpenFixtures';

const rendererCleanup = createRendererCleanup();

vi.mock('../../event-store/cache/eventRepository', async (original) => ({
  ...(await original<typeof import('../../event-store/cache/eventRepository')>()),
  loadCachedEventsAcrossRoomScopes: vi.fn(),
  loadRoomCacheGap: vi.fn(),
  loadThreadCachedSnapshot: vi.fn(),
}));

afterEach(rendererCleanup.unmountAll);

beforeEach(() => {
  vi.mocked(loadCachedEventsAcrossRoomScopes).mockReset().mockResolvedValue(new Map());
  vi.mocked(loadRoomCacheGap).mockReset().mockResolvedValue(undefined);
  vi.mocked(loadThreadCachedSnapshot).mockReset();
});

const EMPTY_HISTORY = {
  backwardBoundaryConfirmed: false,
  loadError: false,
  hasMoreCachedBack: false,
  hasOlderCachedPages: false,
  tailLoaded: false,
  initialBackwardLoading: false,
} satisfies ThreadSession['snapshot']['history'];

const threadReply = (roomId: string, id: string, ts: number) =>
  threadMessage(roomId, id, ts, { threadId: '$a' });

const cachedSnapshot = (root: MatrixEvent, replies: MatrixEvent[], complete = true) =>
  ({
    events: [root, ...replies],
    cachedPage: {
      events: replies.map((event) => event.event),
      rootEvent: root.event,
      hasMoreBefore: !complete,
      beforeToken: complete ? null : 'older',
      tailLoaded: complete,
      snapshotComplete: complete,
      relationSnapshotComplete: complete,
      expectedReplyCount: replies.length,
    },
  }) as unknown as ThreadCachedSnapshot;

const openFixture = () => {
  const mx = createClient({ baseUrl: 'https://example.org' });
  const room = new Room('!room:example.org', mx, '@user:example.org');
  mx.store.storeRoom(room);
  const root = threadMessage(room.roomId, '$a', 1, { body: 'Root' });
  const reply = threadMessage(room.roomId, '$reply', 2, { body: 'Reply', threadId: '$a' });
  const timeline = room.getLiveTimeline();
  const thread = {
    rootEvent: root,
    events: [reply],
    initialEventsFetched: false,
    initialize: (): Promise<void> | undefined => undefined,
    on: vi.fn(),
    removeListener: vi.fn(),
    getUnfilteredTimelineSet: () => room.getUnfilteredTimelineSet(),
  };
  const getThread = vi.spyOn(room, 'getThread').mockImplementation(() => thread as never);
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
    render: {
      reset: vi.fn(() => rendered.clear()),
      append: vi.fn((_id, events: MatrixEvent[]) =>
        events.forEach((event) => rendered.set(event.getId()!, event))
      ),
      getEvents: vi.fn(() => [...rendered.values()]),
    },
  };
  const cache = (complete = true) => cachedSnapshot(root, [reply], complete);
  return {
    runtime,
    root,
    reply,
    timeline,
    bootstrap,
    context,
    rendered,
    cache,
    getThread,
    thread,
    persist,
  };
};

const historyError = (status: 403 | 404) =>
  new MatrixError({ errcode: status === 403 ? 'M_FORBIDDEN' : 'M_NOT_FOUND' }, status);

const missingContextFixture = (status: 403 | 404 = 404) => {
  vi.mocked(loadThreadCachedSnapshot).mockReset().mockResolvedValue(undefined);
  const fixture = openFixture();
  fixture.getThread.mockReturnValue(null);
  vi.mocked(fixture.runtime.room.findEventById).mockReturnValue(undefined);
  fixture.context.mockRejectedValue(historyError(status));
  const route = { roomId: fixture.runtime.room.roomId, threadId: '$a', eventId: '$reply' };
  const fetchTarget = vi.spyOn(fixture.runtime.mx, 'fetchRoomEvent');
  const onThreadLoadError = vi.fn();
  fixture.runtime.onThreadLoadError = onThreadLoadError;
  return { ...fixture, route, fetchTarget, onThreadLoadError };
};

/** With `concurrent`, React renders state updates later, batched, as the app's root does. */
const renderOpen = (
  runtime: ThreadOpenRuntime,
  initialRoute: ThreadRoute = { roomId: runtime.room.roomId, threadId: '$a' },
  concurrent = false
) => {
  let session!: ThreadSession;
  let renderer!: ReactTestRenderer;
  const snapshots: ThreadSession['snapshot'][] = [];
  function Harness({ route }: { route: ThreadRoute }) {
    session = useThreadSession(route);
    snapshots.push(session.snapshot);
    useThreadOpenLifecycleController({ route, commands: session.commands, runtime });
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
    rerender(route: ThreadRoute) {
      snapshots.length = 0;
      act(() => renderer.update(<Harness route={route} />));
      return snapshots[0]!;
    },
    unmount: rendererCleanup.track(renderer),
  };
};

function renderSession(initialRoute: ThreadRoute) {
  let session: ThreadSession;
  let renderer!: ReactTestRenderer;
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
    unmount: rendererCleanup.track(renderer),
  };
}

const showsOlder = (
  view: ReturnType<typeof renderOpen>,
  fixture: ReturnType<typeof openFixture>,
  options: Omit<Parameters<typeof showThreadLoadOlderMessages>[0], 'history' | 'thread'>
) =>
  showThreadLoadOlderMessages({
    ...options,
    history: view.session.snapshot.history,
    thread: fixture.runtime.room.getThread('$a'),
  });

const scanCount = (spies: ReadonlyArray<{ mock: { calls: readonly unknown[] } }>) =>
  spies.reduce((sum, spy) => sum + spy.mock.calls.length, 0);

const expectNoReplyScans = (
  view: ReturnType<typeof renderOpen>,
  fixture: ReturnType<typeof openFixture>,
  readOlder: () => boolean,
  expected: boolean,
  relationSpies: Parameters<typeof scanCount>[0],
  redactedSpies: Parameters<typeof scanCount>[0]
) => {
  for (let i = 0; i < 20; i += 1) {
    view.rerender({ roomId: fixture.runtime.room.roomId, threadId: '$a' });
    expect(readOlder()).toBe(expected);
  }
  expect(scanCount(relationSpies)).toBe(0);
  expect(scanCount(redactedSpies)).toBe(0);
};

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
  it('holds incomplete rows immediately, defers click work past the frame, and cancels it on unmount', async () => {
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
    vi.mocked(loadThreadCachedSnapshot).mockReturnValue(new Promise(() => {}));
    const route = { roomId: fixture.runtime.room.roomId, threadId: '$a' };
    const open = renderOpen(fixture.runtime, undefined, true);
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
      open.unmount();
      expect(vi.getTimerCount()).toBe(0);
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
    fixture.getThread.mockReturnValue(null);
    vi.mocked(fixture.runtime.room.findEventById).mockReturnValue(undefined);
    const context = deferred<typeof fixture.timeline>();
    fixture.context.mockReturnValue(context.promise);
    vi.mocked(loadThreadCachedSnapshot).mockReturnValue(new Promise(() => {}));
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
      vi.mocked(loadThreadCachedSnapshot).mockResolvedValue({
        ...cache,
        // A count-proven page records its known start as hasMoreBefore: false, without a cursor.
        cachedPage: relationSnapshotComplete
          ? cache.cachedPage
          : { ...cache.cachedPage, relationSnapshotComplete, beforeToken: undefined },
      });
      const view = renderOpen(fixture.runtime);
      await act(async () => undefined);
      expect(view.session.snapshot.history.hasMoreCachedBack).toBe(false);
      await act(async () => bootstrap.resolve(false));
      expect(fixture.timeline.getPaginationToken(Direction.Backward)).toBeNull();
      expect(view.session.snapshot.history.hasMoreCachedBack).toBe(false);
    }
  );

  it('keeps the server cursor actionable when a count-proven cache starts after the loaded replies', async () => {
    const fixture = openFixture();
    const bootstrap = deferred<boolean>();
    fixture.bootstrap.mockReturnValue(bootstrap.promise);
    fixture.timeline.setPaginationToken('server-older', Direction.Backward);
    const cache = fixture.cache();
    const laterReply = { ...fixture.reply.event, event_id: '$later', origin_server_ts: 3 };
    vi.mocked(loadThreadCachedSnapshot).mockResolvedValue({
      ...cache,
      cachedPage: {
        ...cache.cachedPage,
        events: [laterReply],
        relationSnapshotComplete: false,
        beforeToken: undefined,
      },
    });
    const view = renderOpen(fixture.runtime);
    await act(async () => undefined);
    await act(async () => bootstrap.resolve(false));
    expect(fixture.timeline.getPaginationToken(Direction.Backward)).toBe('server-older');
    expect(view.session.snapshot.history).toMatchObject({
      backwardBoundaryConfirmed: false,
      hasMoreCachedBack: true,
    });
    expect(
      showsOlder(view, fixture, {
        token: fixture.timeline.getPaginationToken(Direction.Backward),
        liveRoot: fixture.root,
        loadedReplyCount: 1,
        targetedOpen: false,
      })
    ).toBe(true);
  });

  it.each(['settled', 'room reset', 'count increase', 'callback only'] as const)(
    'uses complete cache at the SDK join only once settled and still current (%s)',
    async (mode) => {
      const fixture = openFixture();
      const { room } = fixture.runtime;
      const timelines = new EventTimelineSet(room, { timelineSupport: true });
      fixture.thread.getUnfilteredTimelineSet = () => timelines;
      const initial = timelines.getLiveTimeline();
      const initialized = deferred<void>();
      fixture.thread.initialize = () => initialized.promise;
      vi.mocked(loadThreadCachedSnapshot).mockResolvedValue(fixture.cache());
      const settle = deferred<void>();
      const runCacheFirst = threadOpenCacheFirst.runThreadOpenCacheFirst;
      const cacheFirst =
        mode === 'callback only'
          ? vi
              .spyOn(threadOpenCacheFirst, 'runThreadOpenCacheFirst')
              .mockImplementationOnce(async (options) => {
                const page = await runCacheFirst(options);
                await settle.promise;
                return page;
              })
          : undefined;
      try {
        const view = renderOpen(fixture.runtime);
        await act(async () => undefined);
        expect(view.session.snapshot.open.initialCacheHydrated).toBe(true);
        expect(view.session.snapshot.history.backwardBoundaryConfirmed).toBe(true);
        await act(async () => {
          if (mode === 'room reset') room.getUnfilteredTimelineSet().resetLiveTimeline();
          if (mode === 'count increase') Object.assign(fixture.thread, { length: 2 });
          // SDK initialization replaces the thread segment, not the room's sync window.
          timelines.resetLiveTimeline();
          timelines.addEventsToTimeline(
            [fixture.reply],
            true,
            false,
            timelines.getLiveTimeline(),
            'partial-first-page'
          );
          fixture.thread.initialEventsFetched = true;
          initialized.resolve();
        });
        const live = timelines.getLiveTimeline();
        expect(live).not.toBe(initial);
        expect(view.session.snapshot.open.sdkReady).toBe(true);
        if (mode === 'settled') {
          expect(view.session.snapshot.history.backwardBoundaryConfirmed).toBe(true);
          expect(live.getPaginationToken(Direction.Backward)).toBeNull();
          expect(fixture.bootstrap).not.toHaveBeenCalled();
          // Bootstrap persists once. Refreshing the tail would persist again even without a cursor.
          expect(fixture.persist).toHaveBeenCalledOnce();
        } else {
          expect(live.getPaginationToken(Direction.Backward)).toBe('partial-first-page');
          expect(fixture.bootstrap).toHaveBeenCalledOnce();
        }
      } finally {
        cacheFirst?.mockRestore();
        await act(async () => settle.resolve());
      }
    }
  );

  it('reports server failure while storage remains pending', async () => {
    const fixture = openFixture();
    fixture.getThread.mockReturnValue(null);
    vi.mocked(fixture.runtime.room.findEventById).mockReturnValue(undefined);
    fixture.context.mockRejectedValue(new Error('server unavailable'));
    vi.mocked(loadThreadCachedSnapshot).mockReturnValue(new Promise(() => {}));
    const view = renderOpen(fixture.runtime);
    await act(async () => undefined);
    expect(view.session.snapshot.open.loadError).toBe(true);
  });

  it.each([false, true])(
    'opens at the SDK tail while backward pagination stalls and a late cache arrives (complete=%s)',
    async (complete) => {
      const fixture = openFixture();
      const pending = deferred<ReturnType<typeof fixture.cache>>();
      const olderPage = deferred<boolean>();
      vi.mocked(loadThreadCachedSnapshot).mockReturnValue(pending.promise);
      fixture.runtime.room
        .getUnfilteredTimelineSet()
        .addEventsToTimeline([fixture.reply], true, false, fixture.timeline, null);
      fixture.timeline.setPaginationToken('server-older', Direction.Backward);
      fixture.bootstrap.mockReturnValue(olderPage.promise);
      const view = renderOpen(fixture.runtime);
      try {
        await act(async () => undefined);
        expect(fixture.bootstrap).toHaveBeenCalledExactlyOnceWith(fixture.timeline, {
          backwards: true,
          limit: expect.any(Number),
        });
        expect(view.session.snapshot.open).toMatchObject({
          sdkReady: true,
          initialCacheHydrated: false,
        });
        const history = view.session.snapshot.history;
        expect(history).toMatchObject({ hasMoreCachedBack: true, tailLoaded: true });

        await act(async () => pending.resolve(fixture.cache(complete)));
        expect(view.session.snapshot.open.initialCacheHydrated).toBe(true);
        expect(fixture.timeline.getPaginationToken(Direction.Backward)).toBe('server-older');
        expect(view.session.snapshot.history).toMatchObject({
          tailLoaded: true,
          backwardBoundaryConfirmed: false,
          hasMoreCachedBack: true,
        });
        expect(fixture.rendered.get('$reply')).toBe(fixture.reply);

        await act(async () => olderPage.resolve(false));
      } finally {
        view.unmount();
        await act(async () => olderPage.resolve(false));
      }
    }
  );

  it('waits for the refresh before completing a latest open with an SDK forward gap', async () => {
    const fixture = openFixture();
    const cache = deferred<undefined>();
    const olderPage = deferred<boolean>();
    fixture.thread.initialEventsFetched = true;
    vi.mocked(loadThreadCachedSnapshot).mockReturnValue(cache.promise);
    fixture.runtime.room
      .getUnfilteredTimelineSet()
      .addEventsToTimeline([fixture.reply], true, false, fixture.timeline, null);
    fixture.timeline.setPaginationToken('older', Direction.Backward);
    fixture.timeline.setPaginationToken('newer', Direction.Forward);
    fixture.bootstrap.mockReturnValue(olderPage.promise);
    const view = renderOpen(fixture.runtime);
    try {
      await act(async () => undefined);
      expect(view.session.snapshot.open.sdkReady).toBe(true);
      await act(async () => cache.resolve(undefined));
      expect(view.session.snapshot.open).toMatchObject({
        initialCacheHydrated: true,
        settled: false,
      });
      expect(fixture.bootstrap).toHaveBeenCalledExactlyOnceWith(fixture.timeline, {
        backwards: true,
        limit: expect.any(Number),
      });
      expect(view.session.snapshot.history.initialBackwardLoading).toBe(false);
      expect(view.session.snapshot.history.tailLoaded).toBe(false);

      fixture.timeline.setPaginationToken(null, Direction.Forward);
      await act(async () => olderPage.resolve(false));
      expect(view.session.snapshot.open.settled).toBe(true);
      expect(view.session.snapshot.history.tailLoaded).toBe(true);
    } finally {
      view.unmount();
      await act(async () => olderPage.resolve(false));
    }
  });

  it.each(['cache-first', 'network-first'] as const)(
    'keeps a complete offline cache usable after server failure (%s)',
    async (order) => {
      const fixture = openFixture();
      Object.assign(fixture.runtime.room.getThread('$a')!, { events: [fixture.root] });
      const cache = deferred<ReturnType<typeof fixture.cache>>();
      const network = deferred<boolean>();
      vi.mocked(loadThreadCachedSnapshot).mockReturnValue(cache.promise);
      fixture.bootstrap.mockReturnValue(network.promise);
      vi.mocked(fixture.runtime.mx.fetchRelations).mockRejectedValue(new Error('offline'));
      const view = renderOpen(fixture.runtime);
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
    }
  );

  it.each(['cache-first', 'network-first'] as const)(
    'highlights the cached explicit reply when SDK context fails (%s)',
    async (order) => {
      const fixture = openFixture();
      fixture.getThread.mockReturnValue(null);
      vi.mocked(fixture.runtime.room.findEventById).mockReturnValue(undefined);
      const cache = deferred<ReturnType<typeof fixture.cache>>();
      const context = deferred<EventTimeline>();
      vi.mocked(loadThreadCachedSnapshot).mockReturnValue(cache.promise);
      fixture.context.mockReturnValue(context.promise);
      const view = renderOpen(fixture.runtime, {
        roomId: fixture.runtime.room.roomId,
        threadId: '$a',
        eventId: '$reply',
      });
      expect(fixture.context).toHaveBeenCalled();
      const settleCache = () => act(async () => cache.resolve(fixture.cache()));
      const failContext = () => act(async () => context.reject(new Error('offline')));
      if (order === 'network-first') await failContext();
      await settleCache();
      expect(fixture.rendered.get('$reply')).toBe(fixture.reply);
      const { targets } = view.session;
      expect(targets.getPending()).toMatchObject({ eventId: '$reply', highlight: true });
      act(() => targets.complete(targets.getPending()!.requestId, true));
      if (order === 'cache-first') await failContext();
      expect(targets.getPending()).toBeUndefined();
    }
  );

  it.each(['handled', 'new-jump', 'reader', 'route', 'wrong-thread', 'unmounted'] as const)(
    'does not jump to a late cached reply after %s',
    async (changed) => {
      const fixture = openFixture();
      const cache = deferred<ReturnType<typeof fixture.cache>>();
      const context = deferred<EventTimeline>();
      fixture.getThread.mockReturnValue(null);
      vi.mocked(fixture.runtime.room.findEventById).mockReturnValue(undefined);
      vi.mocked(loadThreadCachedSnapshot).mockReturnValueOnce(cache.promise);
      fixture.context.mockReturnValueOnce(context.promise);
      let gesture = 0;
      let focus: { eventId: string } | undefined;
      const runtime = {
        ...fixture.runtime,
        readGestureGeneration: () => gesture,
        readFocusToken: () => focus,
      };
      const route = { roomId: runtime.room.roomId, threadId: '$a', eventId: '$reply' };
      const view = renderOpen(runtime, route);
      const { targets } = view.session;
      if (changed === 'handled' || changed === 'new-jump' || changed === 'reader') {
        act(() => {
          targets.queue({ threadId: '$a', eventId: '$reply', highlight: true });
          if (changed === 'new-jump')
            targets.queue({ threadId: '$a', eventId: '$next', highlight: true });
          if (changed === 'handled') focus = { eventId: '$reply' };
          if (changed === 'reader') gesture += 1;
          targets.complete(targets.getPending()!.requestId, changed !== 'reader');
        });
      }
      if (changed === 'route') view.rerender({ ...route, eventId: undefined });
      if (changed === 'unmounted') view.unmount();
      const snapshot =
        changed === 'wrong-thread'
          ? cachedSnapshot(fixture.root, [
              threadMessage(runtime.room.roomId, '$reply', 2, { threadId: '$other' }),
            ])
          : fixture.cache();
      await act(async () => cache.resolve(snapshot));
      await act(async () => context.reject(new Error('offline')));
      expect(targets.getPending()).toBeUndefined();
    }
  );

  it.each(['saved', 'cache-gesture', 'sdk-gesture', 'older-saved', 'new-jump'] as const)(
    'retargets a mounted thread after a prior gesture (%s)',
    async (mode) => {
      const fixture = openFixture();
      const { room } = fixture.runtime;
      const olderSaved = mode === 'older-saved' || mode === 'new-jump';
      vi.spyOn(room, 'getMyMembership').mockReturnValue(KnownMembership.Join);
      const cache = deferred<ReturnType<typeof fixture.cache>>();
      const context = deferred<EventTimeline>();
      let gesture = 0;
      const route = { roomId: room.roomId, threadId: '$a' };
      const runtime = {
        ...fixture.runtime,
        readGestureGeneration: () => gesture,
      };
      const view = renderOpen(runtime, route);
      await act(async () => undefined);
      gesture += 1;
      vi.mocked(loadThreadCachedSnapshot).mockReturnValueOnce(cache.promise);
      if (olderSaved) {
        fixture.thread.events = [];
        const timelines = new EventTimelineSet(room, { timelineSupport: true });
        fixture.thread.getUnfilteredTimelineSet = () => timelines;
        const contextTimeline = timelines.addTimeline();
        timelines.addEventsToTimeline([fixture.reply], true, false, contextTimeline, null);
        expect(timelines.findEventById('$reply')).toBe(fixture.reply);
        expect(timelines.getLiveTimeline().getEvents()).toEqual([]);
        expect(contextTimeline.getNeighbouringTimeline(Direction.Forward)).toBeNull();
        const { mx } = runtime;
        vi.spyOn(mx, 'getUserId').mockReturnValue(room.myUserId);
        mx.store.storeRoom(room);
        room.currentState.setStateEvents([
          new MatrixEvent({
            event_id: '$join',
            room_id: room.roomId,
            origin_server_ts: 1,
            type: 'm.room.member',
            sender: room.myUserId,
            state_key: room.myUserId,
            content: { membership: 'join' },
          }),
        ]);
        const raw = { ...fixture.reply.event, event_id: '$reply', origin_server_ts: 2 };
        vi.mocked(loadCachedEventsAcrossRoomScopes).mockResolvedValue(
          new Map([[raw.event_id, raw]])
        );
      }
      if (mode === 'saved') {
        fixture.getThread.mockReturnValue(null);
        vi.mocked(room.findEventById).mockReturnValue(undefined);
      }
      const offline = olderSaved
        ? vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
        : undefined;
      try {
        fixture.context.mockClear().mockReturnValueOnce(context.promise);
        view.rerender({ ...route, eventId: '$reply' });
        await act(async () => undefined);
        if (olderSaved) expect(fixture.context).not.toHaveBeenCalled();
        else expect(fixture.context).toHaveBeenCalled();
        const { targets } = view.session;
        if (mode.endsWith('-gesture')) gesture += 1;
        if (mode === 'sdk-gesture') {
          fixture.rendered.set('$reply', fixture.reply);
          await act(async () => context.resolve(fixture.timeline));
        } else if (!olderSaved) {
          await act(async () => context.reject(new Error('offline')));
        }
        expect(targets.getPending()).toBeUndefined();
        if (olderSaved) {
          // The route controller gets the already indexed context and queues before storage.
          act(() => targets.queue({ threadId: '$a', eventId: '$reply', highlight: true }));
          if (mode === 'new-jump')
            act(() => targets.queue({ threadId: '$a', eventId: '$next', highlight: true }));
        }
        const pending = targets.getPending();
        await act(async () =>
          cache.resolve(olderSaved ? cachedSnapshot(fixture.root, []) : fixture.cache())
        );
        if (mode === 'new-jump') {
          expect(view.session.snapshot.open.initialCacheHydrated).toBe(true);
          expect(loadCachedEventsAcrossRoomScopes).not.toHaveBeenCalled();
          expect(view.session.snapshot.open.detachedTarget).toBeUndefined();
          expect(targets.getPending()).toBe(pending);
          expect(pending?.eventId).toBe('$next');
        } else if (mode.endsWith('-gesture')) {
          expect(targets.getPending()).toBeUndefined();
        } else {
          if (olderSaved) {
            await vi.waitFor(async () => {
              await act(async () => undefined);
              expect(view.session.snapshot.open.detachedTarget).toBe(fixture.reply);
            });
            expect(fixture.rendered.has('$reply')).toBe(false);
          }
          expect(targets.getPending()).toMatchObject({ eventId: '$reply', highlight: true });
        }
      } finally {
        offline?.mockRestore();
      }
    }
  );

  it('ignores a late cache read after unmounting and reopening the same thread', async () => {
    const fixture = openFixture();
    const oldCache = deferred<ReturnType<typeof fixture.cache>>();
    const newCache = deferred<ReturnType<typeof fixture.cache>>();
    vi.mocked(loadThreadCachedSnapshot)
      .mockReturnValueOnce(oldCache.promise)
      .mockReturnValueOnce(newCache.promise);
    const route = { roomId: fixture.runtime.room.roomId, threadId: '$a' };
    const first = renderOpen(fixture.runtime, route);
    const oldLease = first.session.commands.captureLease()!;
    first.unmount();
    expect(first.session.commands.isCurrent(oldLease)).toBe(false);
    const view = renderOpen(fixture.runtime, route);
    await act(async () => undefined);
    const stale = fixture.cache();
    stale.events.push(new MatrixEvent({ event_id: '$stale', origin_server_ts: 3 }));
    await act(async () => oldCache.resolve(stale));
    expect(fixture.rendered.has('$stale')).toBe(false);
    expect(view.session.snapshot.open.initialCacheHydrated).toBe(false);
    expect(fixture.runtime.reconcile).not.toHaveBeenCalled();
    await act(async () => newCache.resolve(fixture.cache()));
    expect(view.session.snapshot.open.initialCacheHydrated).toBe(true);
  });

  it('drops pending SDK and cache work from a replayed StrictMode opening', async () => {
    const fixture = openFixture();
    const { runtime, thread, reply } = fixture;
    const retiredCache = deferred<ReturnType<typeof fixture.cache>>();
    const retiredSdk = deferred<void>();
    const liveCache = deferred<ReturnType<typeof fixture.cache>>();
    const liveSdk = deferred<void>();
    vi.mocked(loadThreadCachedSnapshot)
      .mockReturnValue(liveCache.promise)
      .mockReturnValueOnce(retiredCache.promise);
    thread.initialize = vi.fn(() => liveSdk.promise).mockReturnValueOnce(retiredSdk.promise);
    const route = { roomId: runtime.room.roomId, threadId: '$a' };
    let session!: ThreadSession;
    function Harness() {
      session = useThreadSession(route);
      useThreadOpenLifecycleController({ route, commands: session.commands, runtime });
      return null;
    }
    const view = render(
      <StrictMode>
        <Harness />
      </StrictMode>
    );
    try {
      expect(session.snapshot.open).toMatchObject({
        sdkReady: false,
        initialCacheHydrated: false,
      });
      await act(async () => liveCache.resolve(fixture.cache()));
      expect(session.snapshot.open.initialCacheHydrated).toBe(true);
      await act(async () => liveSdk.resolve());
      expect(session.snapshot.open.sdkReady).toBe(true);
      expect(fixture.rendered.get('$reply')).toBe(reply);
      expect(runtime.reconcile).toHaveBeenCalled();

      const { timelineRevision } = session.snapshot;
      vi.mocked(runtime.render.append).mockClear();
      vi.mocked(runtime.reconcile).mockClear();
      const stale = fixture.cache();
      stale.events.push(threadReply(route.roomId, '$stale', 3));
      await act(async () => retiredCache.resolve(stale));
      await act(async () => retiredSdk.resolve());
      expect(runtime.render.append).not.toHaveBeenCalled();
      expect(runtime.reconcile).not.toHaveBeenCalled();
      expect(session.snapshot.timelineRevision).toBe(timelineRevision);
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
    vi.mocked(loadThreadCachedSnapshot).mockReturnValue(pending.promise);
    const view = renderOpen(fixture.runtime);
    try {
      await act(async () => undefined);
      expect(fixture.rendered.get('$reply')).toBe(fixture.reply);
      expect(view.session.snapshot.history.tailLoaded).toBe(true);
      expect(view.session.snapshot.open.settled).toBe(false);
      await act(async () => pending.resolve(fixture.cache()));
      expect(view.session.snapshot.open.settled).toBe(true);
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
    vi.mocked(loadThreadCachedSnapshot).mockResolvedValue(fixture.cache());
    const view = renderOpen(fixture.runtime);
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
    const fixture = openFixture();
    fixture.root.setStatus(EventStatus.SENDING);
    const cache = deferred<undefined>();
    vi.mocked(loadThreadCachedSnapshot).mockReturnValue(cache.promise);
    const view = renderOpen(fixture.runtime);
    expect(view.session.snapshot.history.tailLoaded).toBe(true);
    await act(async () => cache.resolve(undefined));
    expect(view.session.snapshot.history.tailLoaded).toBe(true);
    expect(view.session.snapshot.timelineRevision).toBe(1);
    expect(view.session.snapshot.open.sdkReady).toBe(true);
    expect(fixture.bootstrap).not.toHaveBeenCalled();
    expect(fixture.context).not.toHaveBeenCalled();
    expect(fixture.runtime.reconcile).toHaveBeenCalledTimes(1);
    view.unmount();
  });

  it.each(['navigate', 'switch rooms', 'unmount'] as const)(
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
            transition === 'navigate'
              ? { ...route, threadId: '$b' }
              : { ...route, roomId: '!other:example.org' }
          );
      });
      // No token means the helper has already persisted, before its owner's continuation.
      expect(fixture.runtime.beginCacheWrite()).toHaveBeenCalledExactlyOnceWith(
        '$a',
        [fixture.reply],
        fixture.root,
        undefined,
        true,
        false
      );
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
    const fixture = openFixture();
    const pending = deferred<ReturnType<typeof fixture.cache>>();
    vi.mocked(loadThreadCachedSnapshot).mockReturnValue(pending.promise);
    const route = { roomId: fixture.runtime.room.roomId, threadId: '$a' };
    const view = renderOpen(fixture.runtime, route);
    const lease = view.session.commands.captureLease()!;
    act(() => {
      expect(
        view.session.commands.commitPage(lease, {
          kind: 'back-cache',
          events: [fixture.reply],
          unbackedBackwardGap: false,
          hasOlderCachedPages: true,
        })
      ).toBe(true);
    });
    expect(fixture.rendered.get('$reply')).toBe(fixture.reply);
    expect(view.session.snapshot.history.hasMoreCachedBack).toBe(true);
    act(() => view.session.commands.markBackwardExhausted(lease));
    expect(view.session.snapshot.history.backwardBoundaryConfirmed).toBe(false);
    fixture.thread.initialEventsFetched = true;
    act(() => view.session.commands.markBackwardExhausted(lease));
    expect(view.session.snapshot.history).toMatchObject({
      backwardBoundaryConfirmed: true,
      hasMoreCachedBack: false,
    });
    view.unmount();
    act(() => {
      expect(view.session.commands.commitPage(lease, { kind: 'back-network' })).toBe(false);
    });
    expect(view.session.snapshot.history.tailLoaded).toBe(false);
    await act(async () => pending.resolve(fixture.cache()));
  });

  it('reports a missing SDK context and settles latest-open loading after cache miss', async () => {
    vi.mocked(loadThreadCachedSnapshot).mockResolvedValue(undefined);
    const fixture = openFixture();
    fixture.getThread.mockReturnValue(null);
    vi.mocked(fixture.runtime.room.findEventById).mockReturnValue(undefined);
    fixture.context.mockRejectedValue(new Error('context unavailable'));
    const view = renderOpen(fixture.runtime);
    await act(async () => {
      await Promise.resolve();
    });
    expect(view.session.snapshot.open).toMatchObject({
      loadError: true,
      initialCacheHydrated: true,
    });
    expect(fixture.runtime.reconcile).toHaveBeenCalledTimes(1);
    view.unmount();
  });

  it.each([
    [403, 403],
    [403, 404],
    [404, 403],
    [404, 404],
    [403, undefined],
  ] as const)('keeps root HTTP %i handling when target failure is %s', async (root, target) => {
    const { runtime, route, fetchTarget, onThreadLoadError } = missingContextFixture(root);
    if (target) fetchTarget.mockRejectedValue(historyError(target));
    const view = renderOpen(runtime, { ...route, eventId: target ? route.eventId : undefined });
    try {
      await act(async () => undefined);
      if (target) expect(fetchTarget).toHaveBeenCalledExactlyOnceWith(route.roomId, route.eventId);
      else expect(fetchTarget).not.toHaveBeenCalled();
      if (root === 404) expect(onThreadLoadError).toHaveBeenCalledExactlyOnceWith(route.threadId);
      else expect(onThreadLoadError).not.toHaveBeenCalled();
      expect(view.session.snapshot.open.loadError).toBe(true);
      expect(view.session.snapshot.open.detachedTarget).toBeUndefined();
      expect(view.session.targets.getPending()).toBeUndefined();
    } finally {
      view.unmount();
    }
  });

  it.each([403, 404] as const)(
    'reports unavailable history (HTTP %s) to the side host',
    async (status) => {
      const { runtime, route, fetchTarget, onThreadLoadError } = missingContextFixture(status);
      const onThreadHistoryUnavailable = vi.fn();
      runtime.onThreadHistoryUnavailable = onThreadHistoryUnavailable;
      const view = renderOpen(runtime, { roomId: route.roomId, threadId: route.threadId });
      try {
        await act(async () => undefined);
        expect(onThreadHistoryUnavailable).toHaveBeenCalledOnce();
        expect(onThreadLoadError).not.toHaveBeenCalled();
        expect(fetchTarget).not.toHaveBeenCalled();
      } finally {
        view.unmount();
      }
    }
  );

  it.each<[string, Partial<IEvent>]>([
    [
      'redacted',
      {
        unsigned: {
          redacted_because: {
            event_id: '$redaction',
            room_id: '!room:example.org',
            sender: '@user:example.org',
            type: 'm.room.redaction',
            origin_server_ts: 3,
            content: { redacts: '$reply' },
            unsigned: {},
          },
        },
      },
    ],
    ['hidden', { type: SILENT_SCHEDULE_RUN_EVENT_TYPE }],
    ['from a different room', { room_id: '!other:example.org' }],
    ['a different event', { event_id: '$other' }],
    [
      'in a different thread',
      { content: { 'm.relates_to': { rel_type: 'm.thread', event_id: '$other' } } },
    ],
    [
      'a reference, not a reply',
      { content: { 'm.relates_to': { rel_type: 'm.reference', event_id: '$a' } } },
    ],
  ])('reports the missing thread when the target is %s', async (_, overrides) => {
    const { runtime, route, reply, fetchTarget, onThreadLoadError } = missingContextFixture();
    fetchTarget.mockResolvedValue({ ...reply.event, ...overrides });
    const view = renderOpen(runtime, route);
    try {
      await act(async () => undefined);
      expect(fetchTarget).toHaveBeenCalledExactlyOnceWith(route.roomId, route.eventId);
      expect(onThreadLoadError).toHaveBeenCalledExactlyOnceWith(route.threadId);
      expect(runtime.render.append).not.toHaveBeenCalled();
      expect(view.session.snapshot.open.detachedTarget).toBeUndefined();
      expect(view.session.targets.getPending()).toBeUndefined();
    } finally {
      view.unmount();
    }
  });

  it.each(['untargeted', 'root-targeted', 'fork draft', 'wrong room'])(
    'keeps existing missing-thread handling for a %s open',
    async (kind) => {
      const { runtime, route, reply, root, fetchTarget, onThreadLoadError } =
        missingContextFixture();
      if (kind === 'fork draft') runtime.isForkDraft = true;
      if (kind === 'wrong room') {
        const owner = new Room('!other:example.org', runtime.mx, '@user:example.org');
        vi.spyOn(owner, 'getMyMembership').mockReturnValue(KnownMembership.Join);
        vi.spyOn(owner, 'findEventById').mockReturnValue(root);
        vi.spyOn(runtime.mx, 'getRooms').mockReturnValue([runtime.room, owner]);
      }
      fetchTarget.mockResolvedValue(reply.event);
      const view = renderOpen(runtime, {
        ...route,
        eventId:
          kind === 'untargeted'
            ? undefined
            : kind === 'root-targeted'
              ? route.threadId
              : route.eventId,
      });
      try {
        await act(async () => undefined);
        expect(fetchTarget).not.toHaveBeenCalled();
        expect(onThreadLoadError).toHaveBeenCalledExactlyOnceWith(route.threadId);
        expect(runtime.render.append).not.toHaveBeenCalled();
        expect(view.session.snapshot.open.detachedTarget).toBeUndefined();
        expect(view.session.targets.getPending()).toBeUndefined();
      } finally {
        view.unmount();
      }
    }
  );

  it('discards a reply that arrives after the route changes to a different target', async () => {
    const { runtime, route, reply, fetchTarget, onThreadLoadError } = missingContextFixture();
    const read = deferred<Partial<IEvent>>();
    fetchTarget.mockReturnValue(read.promise);
    const view = renderSession(route);
    let cleanup!: () => void;
    try {
      await act(async () => {
        cleanup = view.session.commands.startOpen(runtime);
      });
      expect(fetchTarget).toHaveBeenCalledExactlyOnceWith(route.roomId, route.eventId);
      // Changing just the target does not retire the data lease, and effect cleanup has not run.
      view.rerender({ ...route, eventId: '$new-target' });
      await act(async () => read.resolve(reply.event));
      expect(runtime.render.append).not.toHaveBeenCalled();
      expect(view.session.snapshot.open.detachedTarget).toBeUndefined();
      expect(onThreadLoadError).not.toHaveBeenCalled();
      expect(view.session.targets.getPending()).toBeUndefined();
    } finally {
      cleanup();
      view.unmount();
    }
  });

  it.each(['target', 'thread', 'local echo', 'room'] as const)(
    'hides a saved fallback and its scroll request immediately on a %s switch',
    async (switchKind) => {
      const { runtime, route, reply, fetchTarget, onThreadLoadError } = missingContextFixture();
      fetchTarget.mockResolvedValue(reply.event);
      const view = renderSession(route);
      let cleanup!: () => void;
      try {
        await act(async () => {
          cleanup = view.session.commands.startOpen(runtime);
        });
        expect(view.session.snapshot.open.detachedTarget?.getId()).toBe(route.eventId);
        expect(view.session.targets.getPending()?.eventId).toBe(route.eventId);
        expect(view.session.snapshot.history).toMatchObject({ ...EMPTY_HISTORY, loadError: true });
        expect(runtime.render.append).not.toHaveBeenCalled();
        expect(runtime.beginCacheWrite()).not.toHaveBeenCalled();
        expect(onThreadLoadError).not.toHaveBeenCalled();

        const lease = view.session.commands.captureLease()!;
        const nextRoute = {
          target: { ...route, eventId: '$next' },
          thread: { ...route, threadId: '$b' },
          'local echo': { ...route, threadId: '~local' },
          room: { ...route, roomId: '!other:example.org' },
        }[switchKind];
        // No effect reset has run. A detached row and pending jump belong to one permalink visit.
        view.rerender(nextRoute);
        expect(view.session.snapshot.open.detachedTarget).toBeUndefined();
        expect(view.session.targets.getPending()).toBeUndefined();
        expect(view.session.commands.isCurrent(lease)).toBe(switchKind === 'target');

        view.rerender(route);
        expect(view.session.snapshot.open.detachedTarget).toBeUndefined();
        expect(view.session.targets.getPending()).toBeUndefined();
      } finally {
        cleanup();
        view.unmount();
      }
      expect(runtime.room.getKnownEvent('$reply')).toBeUndefined();
    }
  );

  it('resets and seeds local echo roots without cache/bootstrap requests', () => {
    const log = vi.spyOn(timelineDebug, 'logTimelineDebug');
    const fixture = openFixture();
    const local = new MatrixEvent({ ...fixture.root.event, event_id: '~local' });
    vi.mocked(fixture.runtime.room.findEventById).mockReturnValue(local);
    const view = renderOpen(fixture.runtime, {
      roomId: fixture.runtime.room.roomId,
      threadId: '~local',
    });
    expect(fixture.rendered.get('~local')).toBe(local);
    expect(view.session.snapshot.open.editResetEpoch).toBe(1);
    expect(fixture.runtime.render.reset).toHaveBeenCalledExactlyOnceWith('~local');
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

  it('clears a pending older-history open when switching directly to a local echo root', async () => {
    const fixture = openFixture();
    const { room, render } = fixture.runtime;
    const localId = '~local-b';
    const local = threadMessage(room.roomId, localId, 3, { body: 'Pending root' });
    local.setStatus(EventStatus.SENDING);
    vi.mocked(room.findEventById).mockImplementation((id) =>
      id === '$a' ? fixture.root : id === localId ? local : undefined
    );
    fixture.getThread.mockImplementation((id) => (id === '$a' ? (fixture.thread as never) : null));
    const firstPage = deferred<void>();
    Object.assign(fixture.thread, { length: 3, initialize: vi.fn(() => firstPage.promise) });
    vi.mocked(loadThreadCachedSnapshot).mockResolvedValue(fixture.cache(false));

    const view = renderOpen(fixture.runtime);
    try {
      await act(async () => undefined);
      const previous = view.session.snapshot;
      expect(fixture.thread.initialize).toHaveBeenCalledOnce();
      expect(previous.open.firstPaintHeld).toBe(true);
      expect(previous.history).toMatchObject({
        initialBackwardLoading: true,
        hasMoreCachedBack: true,
        hasOlderCachedPages: true,
        cacheCoverage: { backwardToken: 'older' },
      });
      expect(
        showsOlder(view, fixture, {
          token: null,
          liveRoot: fixture.root,
          loadedReplyCount: 1,
          targetedOpen: false,
        })
      ).toBe(true);

      const firstRender = view.rerender({ roomId: room.roomId, threadId: localId });
      const opened = view.session.snapshot;
      await act(async () => firstPage.resolve());
      for (const { open, history } of [firstRender, opened, view.session.snapshot]) {
        expect(open).toMatchObject({ firstPaintHeld: false, loadError: false });
        expect(history).toMatchObject(EMPTY_HISTORY);
        expect(history.cacheCoverage).toBeUndefined();
        expect(
          showThreadLoadOlderMessages({
            history,
            token: null,
            thread: null,
            liveRoot: local,
            loadedReplyCount: 0,
            targetedOpen: false,
          })
        ).toBe(false);
      }
      expect(firstRender.open.editResetEpoch).toBe(previous.open.editResetEpoch);
      expect(view.session.snapshot.timelineRevision).toBe(previous.timelineRevision);
      expect(render.reset).toHaveBeenLastCalledWith(localId);
      expect([...fixture.rendered.values()]).toEqual([local]);
      expect(loadThreadCachedSnapshot).toHaveBeenCalledOnce();
    } finally {
      view.unmount();
      await act(async () => firstPage.resolve());
    }
  });

  it('does not expose an old load error on the first render of another server thread', async () => {
    const fixture = openFixture();
    fixture.getThread.mockReturnValue(null);
    vi.mocked(fixture.runtime.room.findEventById).mockReturnValue(undefined);
    fixture.context.mockRejectedValueOnce(new Error('Offline'));
    const view = renderOpen(fixture.runtime);
    await act(async () => undefined);
    expect(view.session.snapshot.open.loadError).toBe(true);

    const firstRender = view.rerender({ roomId: fixture.runtime.room.roomId, threadId: '$c' });
    expect(firstRender.open).toMatchObject({ firstPaintHeld: false, loadError: false });
    expect(firstRender.history).toMatchObject(EMPTY_HISTORY);
    await act(async () => undefined);
  });

  it.each([true, false])(
    'refreshes latest only with an SDK thread (present: %s)',
    async (present) => {
      const fixture = openFixture();
      if (!present) fixture.getThread.mockReturnValue(null);
      const fetchThread = vi.spyOn(fixture.runtime.mx, 'getThreadTimeline');
      const view = renderSession({ roomId: fixture.runtime.room.roomId, threadId: '$a' });
      await act(async () => {
        expect(await view.session.commands.refreshLatest('$a', fixture.runtime)).toBe(present);
      });
      expect(fetchThread).not.toHaveBeenCalled();
      expect(fixture.rendered.get('$reply')).toBe(present ? fixture.reply : undefined);
      expect(view.session.snapshot.history.tailLoaded).toBe(present);
      expect(fixture.runtime.beginCacheWrite()).toHaveBeenCalledTimes(Number(present));
    }
  );

  it('paints exact cache instances, schedules one repair, and does not restart for snapshot updates', async () => {
    const fixture = openFixture();
    const pending = deferred<ReturnType<typeof fixture.cache>>();
    vi.mocked(loadThreadCachedSnapshot).mockReturnValue(pending.promise);
    const route = { roomId: fixture.runtime.room.roomId, threadId: '$a' };
    const view = renderOpen(fixture.runtime, route);
    expect(view.session.snapshot.open.editResetEpoch).toBe(1);
    const lease = view.session.commands.captureLease()!;
    act(() => view.session.commands.notifyEventsChanged());
    expect(loadThreadCachedSnapshot).toHaveBeenCalledTimes(1);
    await act(async () => pending.resolve(fixture.cache()));
    expect(view.session.snapshot.open.initialCacheHydrated).toBe(true);
    expect(view.session.snapshot.history).toMatchObject({
      hasMoreCachedBack: false,
      tailLoaded: true,
    });
    expect(fixture.rendered.get('$reply')).toBe(fixture.reply);
    expect(fixture.runtime.reconcile).toHaveBeenCalledTimes(1);
    const args = vi.mocked(fixture.runtime.reconcile).mock.calls[0]![0];
    expect(args.cachedPage?.hydratedEvents?.[1]).toBe(fixture.reply);
    expect(args.onRepaired).toBeDefined();
    expect(fixture.bootstrap).toHaveBeenCalledTimes(1);
    expect(view.session.commands.isCurrent(lease)).toBe(true);
    view.unmount();
    expect(view.session.commands.isCurrent(lease)).toBe(false);

    renderOpen(fixture.runtime, route);
    await act(async () => undefined);
    const late = threadReply(route.roomId, '$late-repair', 3);
    const repair = [late];
    act(() => args.onRepaired!(repair));
    expect(fixture.rendered.has('$late-repair')).toBe(false);
    const [reopened] = vi.mocked(fixture.runtime.reconcile).mock.calls[1]!;
    act(() => reopened.onRepaired!(repair));
    expect(fixture.rendered.get('$late-repair')).toBe(late);
  });

  it('warms reconciled rows delivered after the cached thread has painted and warmed', async () => {
    const fixture = openFixture();
    const sidecar = (name: string) => ({
      url: `mxc://example.org/${name}`,
      'io.mindroom.long_text': { version: 2, encoding: 'matrix_event_content_json' },
    });
    Object.assign(fixture.reply.getContent(), sidecar('cached-reply'));
    const repaired = new MatrixEvent({
      ...fixture.reply.event,
      event_id: '$repaired',
      content: { ...fixture.reply.getContent(), ...sidecar('repaired-reply') },
    });
    const hydrate = vi
      .spyOn(attachmentRepository, 'hydrateCachedLongText')
      .mockImplementation((mx, source) =>
        hydrateLongTextSource(source, async () => '{"body":"Full reply"}', mx)
      );
    vi.mocked(loadThreadCachedSnapshot).mockResolvedValue(fixture.cache());
    const view = renderOpen(fixture.runtime);
    try {
      await act(async () => undefined);
      expect(hydrate).toHaveBeenCalledOnce();
      expect(view.session.snapshot.open.firstPaintHeld).toBe(false);
      expect(hydrate.mock.calls[0]?.[1].mxcUri).toBe('mxc://example.org/cached-reply');
      // Queue behind the initial post-paint worker so only a new warmup can see the repaired row.
      await act(async () => {
        await new Promise<void>((resolve) => {
          afterNextPaint(resolve);
        });
      });
      const { onRepaired } = vi.mocked(fixture.runtime.reconcile).mock.calls[0]![0];
      act(() => onRepaired?.([repaired]));
      expect(fixture.rendered.get('$repaired')).toBe(repaired);
      await vi.waitFor(() => expect(hydrate).toHaveBeenCalledTimes(2));
      expect(hydrate.mock.calls[1]?.[1].mxcUri).toBe('mxc://example.org/repaired-reply');
      expect(view.session.snapshot.open.firstPaintHeld).toBe(false);
    } finally {
      view.unmount();
      hydrate.mockRestore();
    }
  });

  it('keeps the tail of a complete cache when the SDK finishes before the next render', async () => {
    const fixture = openFixture();
    const cache = deferred<ReturnType<typeof fixture.cache>>();
    const sdk = deferred<boolean>();
    vi.mocked(loadThreadCachedSnapshot).mockReturnValue(cache.promise);
    fixture.bootstrap.mockReturnValue(sdk.promise);
    const view = renderOpen(fixture.runtime, undefined, true);
    const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
    // The cache lands complete, then the SDK finishes, and React renders only after both.
    await act(async () => {
      cache.resolve(fixture.cache());
      await settle();
      sdk.resolve(false);
      await settle();
    });
    expect(fixture.rendered.get('$reply')).toBe(fixture.reply);
    expect(view.session.snapshot.history).toMatchObject({
      hasMoreCachedBack: false,
      tailLoaded: true,
    });
  });

  it.each(['cached', 'activity', 'missing', 'latest', 'explicit'] as const)(
    'settles a moved reading target when SDK bootstrap fails (%s)',
    async (mode) => {
      const fixture = openFixture();
      const sdk = deferred<boolean>();
      fixture.bootstrap.mockReturnValue(sdk.promise);
      vi.mocked(loadThreadCachedSnapshot).mockResolvedValue(
        mode === 'missing' ? undefined : fixture.cache()
      );
      const finish = vi.fn();
      const place =
        mode === 'activity'
          ? { eventId: '$reply', offset: -41, finish, activityAnchor: '$audit' }
          : { eventId: '$reply', offset: -41, finish };
      let initial: typeof place | undefined = place;
      const runtime = { ...fixture.runtime, readInitialPlace: () => initial };
      const route = { roomId: runtime.room.roomId, threadId: '$a' };
      const view = renderOpen(runtime, route);
      await act(async () => undefined);
      if (mode === 'latest') initial = undefined;
      if (mode === 'explicit') {
        act(() =>
          view.session.targets.queue({ threadId: '$a', eventId: '$link', highlight: true })
        );
      }
      await act(async () => sdk.reject(new Error('network reset failed')));

      expect(view.session.snapshot.route).toEqual(route);
      expect(fixture.bootstrap).toHaveBeenCalledTimes(1);
      const target = view.session.targets.getPending();
      if (mode === 'cached' || mode === 'activity') {
        expect(target).toMatchObject({
          eventId: place.eventId,
          restoreOffset: -41,
          highlight: false,
        });
        if (mode === 'activity') {
          expect(target?.activityAnchor).toBe('$audit');
          expect(fixture.rendered.has('$audit')).toBe(false);
          expect(fixture.context).not.toHaveBeenCalled();
        }
        initial = undefined;
        act(() => view.session.targets.complete(target!.requestId, true));
      } else {
        expect(target?.eventId).toBe(mode === 'explicit' ? '$link' : undefined);
      }
      expect(finish).toHaveBeenCalledTimes(mode === 'latest' ? 0 : 1);
      view.rerender({ ...route });
      expect(fixture.bootstrap).toHaveBeenCalledTimes(1);
    }
  );

  it('loads ordinary context for an older saved activity anchor, not the audit', async () => {
    const fixture = openFixture();
    const context = deferred<EventTimeline>();
    const place = {
      eventId: '$older-wake',
      activityAnchor: '$audit',
      offset: -41,
      finish: vi.fn(),
    };
    fixture.context.mockReturnValue(context.promise);
    const view = renderOpen({ ...fixture.runtime, readInitialPlace: () => place });
    await act(async () => vi.waitFor(() => expect(fixture.context).toHaveBeenCalled()));
    expect(fixture.context.mock.calls.map(([, id]) => id)).toEqual([place.eventId]);
    expect(view.session.targets.getPending()).toBeUndefined();
    await act(async () => context.resolve(fixture.timeline));
    expect(view.session.targets.getPending()).toMatchObject({
      eventId: place.eventId,
      activityAnchor: '$audit',
    });
  });

  it.each(['completed', 'exhausted', 'gesture', 'newer jump'] as const)(
    'reevaluates an early cached permalink jump after SDK settlement (%s)',
    async (outcome) => {
      const fixture = openFixture();
      const sdk = deferred<boolean>();
      fixture.bootstrap.mockReturnValue(sdk.promise);
      vi.mocked(loadThreadCachedSnapshot).mockResolvedValue(fixture.cache());
      let gesture = 0;
      let focus: { eventId: string } | undefined;
      const view = renderOpen(
        { ...fixture.runtime, readGestureGeneration: () => gesture, readFocusToken: () => focus },
        { roomId: fixture.runtime.room.roomId, threadId: '$a', eventId: '$reply' }
      );
      await act(async () => undefined);
      const { targets } = view.session;
      const early = targets.getPending();
      expect(early).toMatchObject({ eventId: '$reply', highlight: true });
      act(() => {
        // The viewport consumed the saved-row jump before the SDK window changed.
        focus = { eventId: '$reply' };
        targets.complete(early!.requestId, outcome !== 'exhausted');
        if (outcome === 'gesture') gesture++;
        if (outcome === 'newer jump') {
          targets.queue({ threadId: '$a', eventId: '$other', highlight: true });
          focus = { eventId: '$other' };
          targets.complete(targets.getPending()!.requestId, true);
        }
      });
      await act(async () => sdk.resolve(false));
      expect(view.session.snapshot.open.settled).toBe(true);
      if (outcome === 'gesture' || outcome === 'newer jump') {
        expect(targets.getPending()).toBeUndefined();
      } else {
        expect(targets.getPending()).toMatchObject({
          eventId: '$reply',
          requestId: early!.requestId + 1,
          attempts: 0,
        });
      }
    }
  );

  it('queues a settled permalink jump for a cold /relations reply without an SDK thread', async () => {
    const fixture = openFixture();
    const { mx, room } = fixture.runtime;
    fixture.root.setUnsigned({
      'm.relations': { 'm.thread': { count: 1, latest_event: fixture.reply.event } },
    });
    fixture.getThread.mockReturnValue(null);
    vi.mocked(loadThreadCachedSnapshot).mockResolvedValue(undefined);
    vi.mocked(mx.fetchRelations).mockResolvedValue({ chunk: [fixture.reply.event as IEvent] });
    const view = renderOpen(fixture.runtime, {
      roomId: room.roomId,
      threadId: '$a',
      eventId: '$reply',
    });

    await act(async () => undefined);

    expect(fixture.context).toHaveBeenCalledExactlyOnceWith(room.getUnfilteredTimelineSet(), '$a');
    expect(mx.fetchRelations).toHaveBeenCalledTimes(1);
    expect(room.getThread('$a')).toBeNull();
    expect(fixture.rendered.get('$reply')?.getId()).toBe('$reply');
    expect(view.session.snapshot.open.settled).toBe(true);
    expect(view.session.targets.getPending()).toMatchObject({ eventId: '$reply', highlight: true });
  });

  it.each(['cold', 'saved'] as const)(
    'queues a settled permalink jump when context links the reply before the root fails (%s)',
    async (mode) => {
      const fixture = openFixture();
      const { mx, room } = fixture.runtime;
      const threadTimelines = new EventTimelineSet(room, { timelineSupport: true });
      const live = threadTimelines.getLiveTimeline();
      const newest = threadReply(room.roomId, '$newest', 3);
      threadTimelines.addEventsToTimeline([newest], true, false, live, null);
      fixture.thread.events = live.getEvents();
      fixture.thread.getUnfilteredTimelineSet = () => threadTimelines;
      const context = deferred<EventTimeline>();
      fixture.context.mockReturnValue(context.promise);
      const fetchExact = vi.spyOn(mx, 'fetchRoomEvent');
      vi.mocked(loadThreadCachedSnapshot).mockResolvedValue(
        mode === 'saved' ? fixture.cache(false) : undefined
      );
      let focus: { eventId: string } | undefined;
      const view = renderOpen(
        { ...fixture.runtime, readFocusToken: () => focus },
        { roomId: room.roomId, threadId: '$a', eventId: '$reply' }
      );
      await act(async () => undefined);
      expect(fixture.context).toHaveBeenCalledExactlyOnceWith(threadTimelines, '$reply');
      const { targets } = view.session;
      const early = targets.getPending();
      if (mode === 'saved') {
        expect(early).toMatchObject({ eventId: '$reply', highlight: true });
        act(() => {
          focus = { eventId: '$reply' };
          targets.complete(early!.requestId, true);
        });
      } else expect(early).toBeUndefined();

      await act(async () => {
        threadTimelines.addEventsToTimeline([fixture.reply], true, false, live, null);
        fixture.rendered.set('$reply', fixture.reply);
        context.reject(
          new MatrixError(
            { errcode: 'M_FORBIDDEN' },
            403,
            `https://example.org/_matrix/client/v3/rooms/${encodeURIComponent(room.roomId)}/event/%24a`
          )
        );
      });

      expect(live.getEvents()).toContain(fixture.reply);
      expect(fetchExact).not.toHaveBeenCalled();
      expect(view.session.snapshot.open.settled).toBe(true);
      expect(targets.getPending()).toMatchObject({
        eventId: '$reply',
        highlight: true,
        attempts: 0,
      });
      if (early) expect(targets.getPending()?.requestId).toBe(early.requestId + 1);
    }
  );

  it.each(['partial', 'error', 'complete'] as const)(
    'loads the target with %s cache hydration',
    async (mode) => {
      const fixture = openFixture();
      const { room } = fixture.runtime;
      const threadTimelines = new EventTimelineSet(room, { timelineSupport: true });
      fixture.thread.getUnfilteredTimelineSet = () => threadTimelines;
      fixture.context.mockImplementation(async () => {
        fixture.rendered.set('$reply', fixture.reply);
        return threadTimelines.getLiveTimeline();
      });
      const pending = deferred<ReturnType<typeof fixture.cache>>();
      const sdk = deferred<boolean>();
      vi.mocked(loadThreadCachedSnapshot).mockReturnValue(pending.promise);
      fixture.bootstrap.mockReturnValue(sdk.promise);
      const view = renderOpen(fixture.runtime, {
        roomId: room.roomId,
        threadId: '$a',
        eventId: '$reply',
      });
      await act(async () => {
        if (mode === 'error') pending.reject(new Error('cache unavailable'));
        // Even a full saved history must not suppress the SDK target lookup.
        else pending.resolve(fixture.cache(mode === 'complete'));
      });
      expect(view.session.snapshot.open.initialCacheHydrated).toBe(true);
      expect(view.session.snapshot.open.loadError).toBe(false);
      expect(fixture.bootstrap).toHaveBeenCalledTimes(1);
      expect(fixture.runtime.reconcile).toHaveBeenCalledTimes(1);
      if (mode === 'partial') {
        expect(fixture.rendered.get('$reply')).toBe(fixture.reply);
        expect(view.session.snapshot.history.hasMoreCachedBack).toBe(true);
      }
      const cachedTarget = view.session.targets.getPending();
      if (mode === 'error') expect(cachedTarget).toBeUndefined();
      else expect(cachedTarget).toMatchObject({ eventId: '$reply', highlight: true });
      await act(async () => sdk.resolve(false));
      expect(view.session.snapshot.history.tailLoaded).toBe(true);
      if (cachedTarget) expect(view.session.targets.getPending()).toBe(cachedTarget);
      const live = threadTimelines.getLiveTimeline();
      if (mode === 'partial') expect(live.getPaginationToken(Direction.Backward)).toBe('older');
      expect(fixture.context).toHaveBeenCalledExactlyOnceWith(threadTimelines, '$reply');
      expect(view.session.targets.getPending()?.eventId).toBe('$reply');
      view.unmount();
    }
  );

  it('does not repeat a completed SDK jump when the cache arrives later', async () => {
    const fixture = openFixture();
    const cache = deferred<ReturnType<typeof fixture.cache>>();
    vi.mocked(loadThreadCachedSnapshot).mockReturnValue(cache.promise);
    fixture.context.mockImplementation(async () => {
      fixture.rendered.set('$reply', fixture.reply);
      return fixture.timeline;
    });
    const view = renderOpen(fixture.runtime, {
      roomId: fixture.runtime.room.roomId,
      threadId: '$a',
      eventId: '$reply',
    });
    await act(async () => undefined);
    const { targets } = view.session;
    expect(targets.getPending()).toMatchObject({ eventId: '$reply', highlight: true });
    act(() => targets.complete(targets.getPending()!.requestId, true));
    await act(async () => cache.resolve(fixture.cache()));
    expect(targets.getPending()).toBeUndefined();
  });

  it.each([false, true])(
    'shows only real older IDB pages after an open error (local pages: %s)',
    async (hasMoreBefore) => {
      const fixture = openFixture();
      const partial = fixture.cache(false);
      vi.mocked(loadThreadCachedSnapshot).mockResolvedValue({
        ...partial,
        cachedPage: { ...partial.cachedPage, hasMoreBefore },
      });
      fixture.bootstrap.mockRejectedValue(new Error('Placeholder history error'));
      const view = renderOpen(fixture.runtime);
      await act(async () => undefined);
      const { history } = view.session.snapshot;
      expect(history).toMatchObject({ loadError: true, backwardBoundaryConfirmed: false });
      expect(
        showThreadLoadOlderMessages({
          history,
          token: 'cached-server-cursor',
          targetedOpen: false,
          thread: fixture.runtime.room.getThread('$a'),
          loadedReplyCount: 1,
        })
      ).toBe(hasMoreBefore);
    }
  );

  it('offers the replacement window cursor after limited sync even with zero known replies', () => {
    const replacementWindow = {
      history: EMPTY_HISTORY,
      token: 'converted:limited-sync',
      liveRoot: new MatrixEvent({
        event_id: '$previously-empty',
        unsigned: { 'm.relations': { 'm.thread': { count: 0 } } },
      }),
      thread: null,
      loadedReplyCount: 0,
      targetedOpen: false,
    };
    expect(showThreadLoadOlderMessages(replacementWindow)).toBe(true);
    expect(showThreadLoadOlderMessages({ ...replacementWindow, token: null })).toBe(false);
    expect(
      showThreadLoadOlderMessages({
        ...replacementWindow,
        history: { ...EMPTY_HISTORY, backwardBoundaryConfirmed: true },
      })
    ).toBe(false);
    expect(
      showThreadLoadOlderMessages({
        ...replacementWindow,
        history: { ...EMPTY_HISTORY, loadError: true },
      })
    ).toBe(false);
  });

  it('opens A, B, then A again without unmounting and keeps its permalink in the new data lifetime', async () => {
    const fixture = openFixture();
    const { runtime, root, rendered } = fixture;
    const { room, reconcile, render } = runtime;
    const route = { roomId: room.roomId, threadId: '$a' };
    const retiredA = deferred<ThreadCachedSnapshot>();
    const retiredB = deferred<ThreadCachedSnapshot>();
    const reopenedA = deferred<ThreadCachedSnapshot>();
    const staleA = threadReply(room.roomId, '$stale-a', 3);
    const staleB = threadMessage(room.roomId, '$stale-b', 4, { threadId: '$b' });
    const current = threadReply(room.roomId, '$current-a', 5);
    const currentPage = cachedSnapshot(root, [current]);
    const readCache = vi
      .mocked(loadThreadCachedSnapshot)
      .mockReturnValueOnce(retiredA.promise)
      .mockReturnValueOnce(retiredB.promise)
      .mockReturnValueOnce(reopenedA.promise)
      .mockResolvedValue(currentPage);
    fixture.getThread.mockImplementation((id) => (id === '$a' ? (fixture.thread as never) : null));
    const view = renderOpen(fixture.runtime, route);
    const firstLease = view.session.commands.captureLease()!;
    const firstRenderOfB = view.rerender({ ...route, threadId: '$b' });
    expect(firstRenderOfB.history).toMatchObject(EMPTY_HISTORY);
    expect(view.session.commands.isCurrent(firstLease)).toBe(false);
    view.rerender(route);
    await act(async () => undefined);
    const reopenedLease = view.session.commands.captureLease()!;
    expect(readCache.mock.calls.map(([request]) => request.threadId)).toEqual(['$a', '$b', '$a']);
    expect(view.session.commands.isCurrent(firstLease)).toBe(false);
    expect(reconcile).not.toHaveBeenCalled();
    expect(rendered.has('$current-a')).toBe(false);

    await act(async () => reopenedA.resolve(currentPage));
    expect(rendered.get('$current-a')).toBe(current);
    expect(reconcile).toHaveBeenCalledOnce();
    const repairedOpen = vi.mocked(reconcile).mock.calls[0]![0];
    expect(repairedOpen.threadId).toBe('$a');
    const repairRows = repairedOpen.cachedPage?.hydratedEvents;
    expect(repairRows?.find((event) => event.getId() === '$current-a')).toBe(current);

    vi.mocked(reconcile).mockClear();
    vi.mocked(render.append).mockClear();
    await act(async () => {
      retiredA.resolve(cachedSnapshot(root, [staleA]));
      retiredB.resolve(cachedSnapshot(threadMessage(room.roomId, '$b', 1), [staleB]));
    });
    expect(reconcile).not.toHaveBeenCalled();
    expect(render.append).not.toHaveBeenCalled();
    expect(rendered.get('$current-a')).toBe(current);
    expect(rendered.has('$stale-a')).toBe(false);
    expect(rendered.has('$stale-b')).toBe(false);

    const { editResetEpoch } = view.session.snapshot.open;
    expect(view.session.targets.getPending()).toBeUndefined();
    view.rerender({ ...route, eventId: '$current-a' });
    await act(async () => undefined);
    const pending = view.session.targets.getPending();
    expect(view.session.snapshot.open.editResetEpoch).toBe(editResetEpoch + 1);
    expect(pending).toMatchObject({ threadId: '$a', eventId: '$current-a', highlight: true });
    expect(rendered.get('$current-a')).toBe(current);
    act(() => view.session.commands.notifyEventsChanged());
    expect(view.session.targets.getPending()).toBe(pending);
    expect(view.session.commands.isCurrent(reopenedLease)).toBe(true);
  });

  it('offers older history when the root bundle is behind the SDK reply count', () => {
    const fixture = openFixture();
    fixture.root.setUnsigned({ 'm.relations': { 'm.thread': { count: 1 } } });
    Object.assign(fixture.thread, { length: 2 });

    expect(
      showThreadLoadOlderMessages({
        history: EMPTY_HISTORY,
        token: null,
        liveRoot: fixture.root,
        thread: fixture.runtime.room.getThread('$a'),
        loadedReplyCount: 1,
        targetedOpen: false,
      })
    ).toBe(true);
  });

  it.each([false, true])(
    'restores SDK readiness after a converted sync gap without pinning (forward gap: %s)',
    async (hasForwardGap) => {
      vi.mocked(loadThreadCachedSnapshot).mockResolvedValue(undefined);
      const fixture = openFixture();
      Object.assign(fixture.thread, { initialEventsFetched: true, length: 1 });
      fixture.bootstrap.mockRejectedValue(new Error('Offline'));
      const { room } = fixture.runtime;
      const view = renderOpen(fixture.runtime);
      await act(async () => undefined);
      expect(view.session.snapshot.open).toMatchObject({ loadError: true, sdkReady: false });
      expect(view.session.snapshot.history.tailLoaded).toBe(false);
      const revision = view.session.snapshot.timelineRevision;
      const timelineSet = room.getUnfilteredTimelineSet();
      timelineSet.resetLiveTimeline('converted:older');
      if (hasForwardGap)
        timelineSet.getLiveTimeline().setPaginationToken('newer', Direction.Forward);

      act(() => view.session.commands.confirmBackwardRecovery(room.getThread('$a')!));

      expect(view.session.snapshot.open).toMatchObject({ loadError: false, sdkReady: true });
      expect(view.session.snapshot.history.tailLoaded).toBe(!hasForwardGap);
      expect(view.session.snapshot.timelineRevision).toBe(revision + 1);
    }
  );

  it('does not let a stale root-only cache hide Load Older when the SDK has a backward cursor or higher thread length', async () => {
    const fixture = openFixture();
    fixture.root.setUnsigned({ 'm.relations': { 'm.thread': { count: 0 } } });
    const rootOnlyCache = {
      events: [fixture.root],
      cachedPage: {
        events: [],
        rootEvent: fixture.root.event,
        hasMoreBefore: false,
        beforeToken: undefined,
        tailLoaded: true,
        snapshotComplete: true,
        relationSnapshotComplete: false,
        expectedReplyCount: 0,
      },
    } as unknown as ThreadCachedSnapshot;

    // First: stale root-only cache hydrates when the SDK already knows the thread gained replies
    // and holds a valid backward pagination token.
    Object.assign(fixture.thread, { length: 5 });
    fixture.timeline.setPaginationToken('server-older', Direction.Backward);
    vi.mocked(loadThreadCachedSnapshot).mockResolvedValueOnce(rootOnlyCache);
    const bootstrap = deferred<boolean>();
    fixture.bootstrap.mockReturnValueOnce(bootstrap.promise);
    const view1 = renderOpen(fixture.runtime);
    try {
      await act(async () => undefined);
      await act(async () => bootstrap.resolve(false));
      expect(view1.session.snapshot.history.backwardBoundaryConfirmed).toBe(false);
      expect(
        showsOlder(view1, fixture, {
          token: fixture.timeline.getPaginationToken(Direction.Backward),
          liveRoot: fixture.root,
          loadedReplyCount: 1,
          targetedOpen: false,
        })
      ).toBe(true);
    } finally {
      view1.unmount();
    }

    // Second: root-only cache wins before an SDK thread model exists; once the thread model
    // arrives with higher Thread.length (with or without a cursor), Load Older must not stay hidden.
    const fixture2 = openFixture();
    fixture2.root.setUnsigned({ 'm.relations': { 'm.thread': { count: 0 } } });
    fixture2.getThread.mockReturnValue(null);
    Object.assign(fixture2.thread, { length: 4, events: [] });
    vi.mocked(loadThreadCachedSnapshot).mockResolvedValueOnce({
      ...rootOnlyCache,
      events: [fixture2.root],
      cachedPage: { ...rootOnlyCache.cachedPage, rootEvent: fixture2.root.event },
    });
    const view2 = renderOpen(fixture2.runtime);
    await act(async () => undefined);
    expect(view2.session.snapshot.history.backwardBoundaryConfirmed).toBe(true);

    act(() => {
      fixture2.getThread.mockReturnValue(fixture2.thread as never);
      view2.session.commands.notifyEventsChanged();
    });
    expect(view2.session.snapshot.history.backwardBoundaryConfirmed).toBe(false);
    expect(
      showsOlder(view2, fixture2, {
        token: null,
        liveRoot: fixture2.root,
        loadedReplyCount: 0,
        targetedOpen: false,
      })
    ).toBe(true);

    act(() => {
      fixture2.timeline.setPaginationToken('server-older', Direction.Backward);
      view2.session.commands.notifyEventsChanged();
    });
    expect(view2.session.snapshot.history.backwardBoundaryConfirmed).toBe(false);
    expect(
      showsOlder(view2, fixture2, {
        token: 'server-older',
        liveRoot: fixture2.root,
        loadedReplyCount: 1,
        targetedOpen: false,
      })
    ).toBe(true);
  });

  it('reopens the boundary when the same window gains a live backward cursor', async () => {
    vi.mocked(loadThreadCachedSnapshot).mockResolvedValue(undefined);
    const fixture = openFixture();
    const view = renderOpen(fixture.runtime);
    await act(async () => undefined);
    expect(view.session.snapshot.history.backwardBoundaryConfirmed).toBe(true);

    act(() => {
      fixture.timeline.setPaginationToken('older', Direction.Backward);
      view.session.commands.notifyEventsChanged();
    });

    expect(view.session.snapshot.history.backwardBoundaryConfirmed).toBe(false);
  });

  it.each([1, 0])(
    'confirms exhaustion immediately on terminal no-model /relations (%i returned vs 2 known), resists late partial cache, and reopens on a new SDK cursor',
    async (returnedReplies) => {
      vi.useFakeTimers();
      const fixture = openFixture();
      fixture.root.setUnsigned({
        'm.relations': {
          'm.thread': { count: 2, latest_event: fixture.reply.event },
        },
      });
      fixture.getThread.mockReturnValue(null);
      fixture.context.mockResolvedValue(null);
      vi.mocked(fixture.runtime.mx.fetchRelations).mockResolvedValue({
        chunk: returnedReplies === 1 ? [fixture.reply.event as IEvent] : [],
      });
      const lateCache = deferred<ReturnType<typeof fixture.cache>>();
      vi.mocked(loadThreadCachedSnapshot).mockReturnValue(lateCache.promise);

      const view = renderOpen(fixture.runtime);
      try {
        expect(view.session.snapshot.open.firstPaintHeld).toBe(true);
        await act(async () => undefined);
        // Released by terminal /relations confirmation, without waiting for the 600ms cap.
        expect(view.session.snapshot.open.firstPaintHeld).toBe(false);
        expect(view.session.snapshot.history.backwardBoundaryConfirmed).toBe(true);
        expect(view.session.snapshot.history.hasMoreCachedBack).toBe(false);
        expect(
          showThreadLoadOlderMessages({
            token: null,
            history: view.session.snapshot.history,
            thread: null,
            liveRoot: fixture.root,
            loadedReplyCount: returnedReplies,
            targetedOpen: false,
          })
        ).toBe(false);

        // A late partial cache hydration must not resurrect a dead Load Older control.
        await act(async () => lateCache.resolve(fixture.cache(false)));
        expect(view.session.snapshot.history.backwardBoundaryConfirmed).toBe(true);
        expect(view.session.snapshot.history.hasMoreCachedBack).toBe(false);
        expect(
          showThreadLoadOlderMessages({
            token: null,
            history: view.session.snapshot.history,
            thread: null,
            liveRoot: fixture.root,
            loadedReplyCount: returnedReplies,
            targetedOpen: false,
          })
        ).toBe(false);

        // A genuinely new SDK thread model with a backward cursor reopens pagination.
        act(() => {
          fixture.timeline.setPaginationToken('older', Direction.Backward);
          fixture.getThread.mockReturnValue(fixture.thread as never);
          view.session.commands.notifyEventsChanged();
        });
        expect(view.session.snapshot.history.backwardBoundaryConfirmed).toBe(false);
        expect(
          showThreadLoadOlderMessages({
            token: 'older',
            history: view.session.snapshot.history,
            thread: fixture.thread as never,
            liveRoot: fixture.root,
            loadedReplyCount: returnedReplies,
            targetedOpen: false,
          })
        ).toBe(true);
      } finally {
        view.unmount();
        vi.useRealTimers();
      }
    }
  );
});

describe('thread session first paint', () => {
  it('holds the first paint while its rows leave out known replies, until the first page is in', async () => {
    vi.mocked(loadThreadCachedSnapshot).mockResolvedValue(undefined);
    const fixture = openFixture();
    const thread = fixture.runtime.room.getThread('$a')!;
    const firstPage = deferred<void>();
    // Sync brought the newest of three replies; the two before it come with the first page.
    Object.assign(thread, { length: 3, initialize: () => firstPage.promise });
    const view = renderOpen(fixture.runtime);
    try {
      await act(async () => undefined);
      expect(view.session.snapshot.open.firstPaintHeld).toBe(true);
      await act(async () => {
        Object.assign(thread, {
          events: [
            threadReply(fixture.runtime.room.roomId, '$older', 0),
            threadReply(fixture.runtime.room.roomId, '$old', 1),
            fixture.reply,
          ],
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
    vi.mocked(loadThreadCachedSnapshot).mockReturnValue(new Promise(() => undefined));
    const fixture = openFixture();
    Object.assign(fixture.runtime.room.getThread('$a')!, { length: 1 });
    const view = renderOpen(fixture.runtime);
    expect(view.session.snapshot.open.firstPaintHeld).toBe(false);
    view.unmount();
  });

  it('paints what it has once the cap has passed without an answer', async () => {
    vi.useFakeTimers();
    vi.mocked(loadThreadCachedSnapshot).mockReturnValue(new Promise(() => undefined));
    const fixture = openFixture();
    Object.assign(fixture.runtime.room.getThread('$a')!, {
      length: 3,
      initialize: () => new Promise(() => undefined),
    });
    const view = renderOpen(fixture.runtime);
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
      expect(view.session.snapshot.history).toMatchObject({
        initialBackwardLoading: true,
        loadError: false,
        backwardBoundaryConfirmed: false,
      });
    } finally {
      view.unmount();
      vi.useRealTimers();
    }
  });

  it('avoids scanning thread.events on unchanged scroll re-renders while recomputing on SDK mutations', async () => {
    // 1. Live backward cursor: scroll-only re-renders must perform 0 scans.
    const cursorFixture = openFixture();
    const cursorReplies = Array.from({ length: 50 }, (_, i) =>
      threadReply('!room:example.org', `$cr-${i}`, 10 + i)
    );
    Object.assign(cursorFixture.thread, { id: '$a', length: 50, events: cursorReplies });
    cursorFixture.timeline.setPaginationToken('server-older', Direction.Backward);
    vi.mocked(loadThreadCachedSnapshot).mockResolvedValueOnce(undefined);
    const cursorView = renderOpen(cursorFixture.runtime);
    try {
      await act(async () => undefined);
      expect(cursorFixture.thread.on).not.toHaveBeenCalled();
      const relationSpies = cursorReplies.map((event) => vi.spyOn(event, 'isRelation'));
      const redactedSpies = cursorReplies.map((event) => vi.spyOn(event, 'isRedacted'));
      expectNoReplyScans(
        cursorView,
        cursorFixture,
        () =>
          showsOlder(cursorView, cursorFixture, {
            token: 'server-older',
            liveRoot: cursorFixture.root,
            loadedReplyCount: 50,
            targetedOpen: false,
          }),
        true,
        relationSpies,
        redactedSpies
      );
    } finally {
      cursorView.unmount();
    }

    // 2. Active completeCacheProof + no backward cursor (and direct showThreadLoadOlderMessages):
    // 20 unchanged scroll re-renders must perform 0 additional thread.events scans, while
    // pending->confirmed transitions, redactions, ThreadEvent.Update, and TimelineReset recompute.
    const cacheFixture = openFixture();
    const emitter = new EventEmitter();
    const r1 = threadReply('!room:example.org', '$r1', 10);
    const r2 = threadReply('!room:example.org', '$r2', 11);
    const pendingEcho = threadReply('!room:example.org', '~pending', 12);
    pendingEcho.setStatus(EventStatus.NOT_SENT);
    const threadEvents = [r1, r2, pendingEcho];
    // Replace segment so confirmedBackwardStart !== backwardStart and completeCacheProof is consulted.
    const secondSegment = new EventTimeline(cacheFixture.runtime.room.getUnfilteredTimelineSet());
    secondSegment.setPaginationToken(null, Direction.Backward);
    let currentTimeline = cacheFixture.timeline;
    Object.assign(cacheFixture.thread, {
      id: '$a',
      length: 3,
      events: threadEvents,
      on: emitter.on.bind(emitter),
      removeListener: emitter.removeListener.bind(emitter),
      getUnfilteredTimelineSet: () => ({
        ...cacheFixture.runtime.room.getUnfilteredTimelineSet(),
        getLiveTimeline: () => currentTimeline,
      }),
    });
    cacheFixture.root.setUnsigned({ 'm.relations': { 'm.thread': { count: 2 } } });
    vi.mocked(loadThreadCachedSnapshot).mockResolvedValueOnce({
      events: [cacheFixture.root, r1, r2],
      cachedPage: {
        events: [r1.event, r2.event],
        rootEvent: cacheFixture.root.event,
        hasMoreBefore: false,
        beforeToken: null,
        tailLoaded: true,
        snapshotComplete: true,
        relationSnapshotComplete: true,
        expectedReplyCount: 2,
      },
    } as unknown as ThreadCachedSnapshot);
    const cacheView = renderOpen(cacheFixture.runtime);
    await act(async () => undefined);
    // Move to a fresh segment without backward cursor so completeCacheProof drives confirmation.
    currentTimeline = secondSegment;
    cacheView.rerender({ roomId: cacheFixture.runtime.room.roomId, threadId: '$a' });
    expect(cacheView.session.snapshot.history.backwardBoundaryConfirmed).toBe(true);

    const relationSpies = threadEvents.map((event) => vi.spyOn(event, 'isRelation'));
    const redactedSpies = threadEvents.map((event) => vi.spyOn(event, 'isRedacted'));
    expectNoReplyScans(
      cacheView,
      cacheFixture,
      () =>
        showsOlder(cacheView, cacheFixture, {
          token: null,
          liveRoot: cacheFixture.root,
          loadedReplyCount: 2,
          targetedOpen: false,
        }),
      false,
      relationSpies,
      redactedSpies
    );

    // Pending -> confirmed transition recomputes confirmed count from 2 to 3 (> cached 2).
    act(() => {
      pendingEcho.setStatus(null);
    });
    expect(cacheView.session.snapshot.history.backwardBoundaryConfirmed).toBe(false);

    // Redaction via RoomEvent.Redaction recomputes confirmed count back to 2 (<= cached 2).
    act(() => {
      pendingEcho.makeRedacted(
        new MatrixEvent({
          event_id: '$redaction',
          room_id: cacheFixture.runtime.room.roomId,
          sender: '@user:example.org',
          origin_server_ts: 20,
          type: 'm.room.redaction',
          redacts: pendingEcho.getId(),
          content: {},
        }),
        cacheFixture.runtime.room
      );
      Object.assign(cacheFixture.thread, { length: 2 });
      cacheFixture.runtime.room.emit(
        RoomEvent.Redaction,
        new MatrixEvent({ event_id: '$redaction', type: 'm.room.redaction', content: {} }),
        cacheFixture.runtime.room,
        '$a'
      );
    });
    expect(cacheView.session.snapshot.history.backwardBoundaryConfirmed).toBe(true);

    // ThreadEvent.Update with a new confirmed reply recomputes to 3 -> unconfirmed, and
    // subsequent scroll-only showThreadLoadOlderMessages reuses cached confirmedSdkReplyCount.
    const r3 = threadReply('!room:example.org', '$r3', 30);
    act(() => {
      threadEvents.push(r3);
      Object.assign(cacheFixture.thread, { length: 3 });
      emitter.emit(ThreadEvent.Update);
    });
    expect(cacheView.session.snapshot.history.backwardBoundaryConfirmed).toBe(false);

    const postRelationSpies = threadEvents.map((event) => vi.spyOn(event, 'isRelation'));
    const postRedactedSpies = threadEvents.map((event) => vi.spyOn(event, 'isRedacted'));
    expect(relationSpies.reduce((sum, spy) => sum + spy.mock.calls.length, 0)).toBeGreaterThan(0);
    for (const spy of [...postRelationSpies, ...postRedactedSpies]) spy.mockClear();
    expectNoReplyScans(
      cacheView,
      cacheFixture,
      () =>
        showsOlder(cacheView, cacheFixture, {
          token: null,
          liveRoot: cacheFixture.root,
          loadedReplyCount: 2,
          targetedOpen: false,
        }),
      true,
      postRelationSpies,
      postRedactedSpies
    );

    // TimelineReset invalidates and recomputes against the reset thread slice.
    act(() => {
      Object.assign(cacheFixture.thread, { length: 2, events: [r1, r2] });
      cacheFixture.runtime.room.emit(
        RoomEvent.TimelineReset,
        cacheFixture.runtime.room,
        cacheFixture.runtime.room.getUnfilteredTimelineSet(),
        false
      );
    });
    expect(cacheView.session.snapshot.history.backwardBoundaryConfirmed).toBe(true);
  });

  it('tracks replacement pending event objects even when the event ID is unchanged', async () => {
    const fixture = openFixture();
    const pending = threadReply(fixture.runtime.room.roomId, '~pending', 10);
    const replacement = threadReply(fixture.runtime.room.roomId, '~pending', 10);
    pending.setStatus(EventStatus.NOT_SENT);
    replacement.setStatus(EventStatus.NOT_SENT);
    const events = [fixture.reply, pending];
    const thread = Object.assign(fixture.thread, { id: '$a', length: 2, events });
    const emitter = new EventEmitter();
    Object.assign(thread, {
      on: emitter.on.bind(emitter),
      removeListener: emitter.removeListener.bind(emitter),
    });
    fixture.thread.initialize = () => new Promise(() => {});
    const view = renderOpen(fixture.runtime);
    await act(async () => undefined);
    expect(view.session.snapshot.history.confirmedSdkReplyCount).toBe(1);
    act(() => {
      events[1] = replacement;
      emitter.emit(ThreadEvent.Update);
    });
    expect(pending.listenerCount(MatrixEventEvent.Status)).toBe(0);
    expect(replacement.listenerCount(MatrixEventEvent.Status)).toBe(1);
    expect(view.session.snapshot.history.confirmedSdkReplyCount).toBe(1);
    act(() => replacement.setStatus(null));
    expect(view.session.snapshot.history.confirmedSdkReplyCount).toBe(2);
  });

  it('refreshes a pending reply count after an in-place status change without an SDK emission', async () => {
    const fixture = openFixture();
    const pending = threadReply(fixture.runtime.room.roomId, '~pending', 10);
    pending.setStatus(EventStatus.SENDING);
    Object.assign(fixture.thread, { id: '$a', length: 2, events: [fixture.reply, pending] });
    fixture.thread.initialize = () => new Promise(() => {});
    const view = renderOpen(fixture.runtime);
    await act(async () => undefined);
    expect(view.session.snapshot.history.confirmedSdkReplyCount).toBe(1);
    pending.status = null;
    view.rerender({ roomId: fixture.runtime.room.roomId, threadId: '$a' });
    expect(view.session.snapshot.history.confirmedSdkReplyCount).toBe(2);
  });

  it('keeps Load Older visible when a partial chronological SDK thread with keepThreadReplyCounts has 11 confirmed replies, a lagging root bundle of 10, a stale cache of 10, and a failed NOT_SENT local echo', async () => {
    const prevSupport = Thread.hasServerSideSupport;
    Thread.hasServerSideSupport = FeatureSupport.Stable;
    const mx = createClient({
      baseUrl: 'https://example.org',
      userId: '@user:example.org',
      timelineSupport: true,
    });
    vi.spyOn(mx, 'supportsThreads').mockReturnValue(true);
    const stopKeep = keepThreadReplyCounts(mx);
    try {
      const room = new Room('!room:example.org', mx, '@user:example.org', {
        pendingEventOrdering: PendingEventOrdering.Chronological,
      });
      mx.store.storeRoom(room);
      mx.emit(ClientEvent.Room, room);

      // Cache has $r2..$r11 (10 replies), genuinely missing older reply $r1.
      const cachedReplies = Array.from({ length: 10 }, (_, idx) => {
        const replyEvent = threadReply(room.roomId, `$r${idx + 2}`, 100 + idx + 2);
        replyEvent.setThreadId('$a');
        return replyEvent;
      });
      const r10 = threadReply(room.roomId, '$r10', 110);
      const r11 = threadReply(room.roomId, '$r11', 111);
      const root = new MatrixEvent({
        event_id: '$a',
        room_id: room.roomId,
        sender: '@user:example.org',
        origin_server_ts: 1,
        type: 'm.room.message',
        content: { body: 'Root', msgtype: 'm.text' },
        unsigned: {
          'm.relations': {
            'm.thread': {
              count: 10,
              current_user_participated: true,
              latest_event: r10.event,
            },
          },
        },
      });

      const thread = room.createThread('$a', root, [r10, r11], false);
      // Keep initialize() pending so no SDK backward cursor is available yet and cache proof is checked.
      const initGate = deferred<void>();
      vi.spyOn(thread, 'initialize').mockImplementation(() => initGate.promise);
      vi.spyOn(room, 'findEventById').mockImplementation((id) => (id === '$a' ? root : undefined));
      vi.spyOn(mx, 'paginateEventTimeline').mockResolvedValue(false);
      vi.spyOn(mx, 'getEventTimeline').mockResolvedValue(thread.liveTimeline);
      vi.spyOn(mx, 'fetchRelations').mockResolvedValue({ chunk: [] });

      // Failed chronological local echo settles replyCount=11, pendingReplyCount=1, thread.length=12.
      const failedEcho = threadReply(room.roomId, '~local:failed', 120);
      failedEcho.setTxnId('txn-failed');
      failedEcho.setStatus(EventStatus.NOT_SENT);
      failedEcho.setThreadId('$a');
      thread.addEvent(failedEcho, false);
      expect(thread.length).toBe(12);

      // Stale cache claims history is complete at 10 replies (matching the lagging root bundle).
      vi.mocked(loadThreadCachedSnapshot).mockResolvedValueOnce({
        events: [root, ...cachedReplies],
        cachedPage: {
          events: cachedReplies.map((event) => event.event),
          rootEvent: root.event,
          hasMoreBefore: false,
          beforeToken: null,
          tailLoaded: true,
          snapshotComplete: true,
          relationSnapshotComplete: true,
          expectedReplyCount: 10,
        },
      } as unknown as ThreadCachedSnapshot);

      const rendered = new Map<string, MatrixEvent>();
      const runtime: ThreadOpenRuntime = {
        mx,
        room,
        sessionId: 'session',
        beginCacheWrite: () => vi.fn(),
        reconcile: vi.fn(async () => ({
          repaired: false,
          fetchedCount: 0,
          iterations: 1,
          aborted: false,
        })),
        render: {
          reset: vi.fn(() => rendered.clear()),
          append: vi.fn((_id, events: MatrixEvent[]) =>
            events.forEach((event) => rendered.set(event.getId()!, event))
          ),
          getEvents: vi.fn(() => [...rendered.values()]),
        },
      };

      const view = renderOpen(runtime);
      try {
        await act(async () => undefined);
        const loadedReplyCount = countLoadedThreadReplies(
          '$a',
          [root, ...cachedReplies],
          thread.events
        );
        expect(loadedReplyCount).toBe(10);
        expect(view.session.snapshot.history.backwardBoundaryConfirmed).toBe(false);
        expect(view.session.snapshot.history.confirmedSdkReplyCount).toBe(11);
        expect(
          showThreadLoadOlderMessages({
            token: null,
            history: view.session.snapshot.history,
            thread,
            liveRoot: root,
            loadedReplyCount,
            targetedOpen: false,
          })
        ).toBe(true);
      } finally {
        initGate.resolve();
        view.unmount();
      }
    } finally {
      stopKeep();
      Thread.hasServerSideSupport = prevSupport;
    }
  });
});
