import { useLayoutEffect, useMemo } from 'react';
import {
  createClient,
  Direction,
  MatrixEvent,
  RelationType,
  Room,
  type IEvent,
} from 'matrix-js-sdk';
import { FeatureSupport, Thread } from 'matrix-js-sdk/lib/models/thread';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useThreadPagination } from './useThreadPagination';
import { useThreadSession } from './useThreadSession';
import { useThreadTimelineState } from '../../timeline/useThreadTimelineState';
import { showThreadLoadOlderMessages } from '../../timeline/roomTimelineWindowController';
import { useRoomLiveRenderController } from '../../timeline/roomLiveRenderController';
import type { ThreadOpenRuntime } from './threadSessionTypes';
import {
  loadThreadCachedPaginationSnapshot,
  loadThreadCachedSnapshot,
  normalizeCachedThreadEvents,
  type ThreadCachedSnapshot,
} from '../../event-store/cache/eventRepository';
import { revokeRoomCacheStoreWrites } from '../../event-store/cache/db';
import { THREAD_BATCH_SIZE } from '../../event-store/cache/preloadSettings';
import {
  getThreadOpenSeedSnapshot,
  saveThreadOpenSeedSnapshot,
} from '../../event-store/cache/threadOpenSeedCache';
import { SILENT_SCHEDULE_RUN_EVENT_TYPE } from '../../matrix/protocol/silentScheduleRun';
import { getLongTextSource, hydrateLongTextSource } from '../../matrix/protocol/longText';
import { hydrateCachedLongText } from '../../event-store/cache/attachmentRepository';
import { THREAD_FIRST_PAINT_CAP_MS } from './threadOpenFirstPaint';
import { deferred } from './test-utils/deferred';
import * as deepTrace from '../../diagnostics/deepTrace';
import * as nativeBridge from '../../diagnostics/nativeDiagnosticsBridge';
import { createRendererCleanup, threadMessage } from './test-utils/threadOpenFixtures';

const rendererCleanup = createRendererCleanup();

vi.mock('../../event-store/cache/eventRepository', async (original) => ({
  ...(await original<typeof import('../../event-store/cache/eventRepository')>()),
  loadThreadCachedSnapshot: vi.fn(() => new Promise(() => {})),
  loadThreadCachedPaginationSnapshot: vi.fn(),
}));
vi.mock('../../event-store/cache/attachmentRepository', async (original) => ({
  ...(await original<typeof import('../../event-store/cache/attachmentRepository')>()),
  hydrateCachedLongText: vi.fn(async () => ({})),
}));
// Vitest 4's restoreAllMocks restores spies only; resetAllMocks clears the mocks' calls too.
afterEach(() => {
  rendererCleanup.unmountAll();
  vi.resetAllMocks();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const beginUntrackedCacheWrite = () => vi.fn();
const renderEngine = { sessionId: 'pending-storage' };
type OpenWorkOptions = {
  deferWork?: boolean;
};

const useRenderedThreadSession = ({
  mx,
  room,
  threadId,
  eventId,
  beginCacheWrite = beginUntrackedCacheWrite,
  publishSyncGapRecovery = false,
  deferWork,
}: Pick<ThreadOpenRuntime, 'mx' | 'room'> &
  OpenWorkOptions & {
    threadId: string;
    eventId?: string;
    beginCacheWrite?: ThreadOpenRuntime['beginCacheWrite'];
    publishSyncGapRecovery?: boolean;
  }) => {
  const route = { roomId: room.roomId, threadId, eventId };
  const session = useThreadSession(route);
  const timeline = useThreadTimelineState({
    onSyncGapRecovered: publishSyncGapRecovery
      ? session.commands.confirmBackwardRecovery
      : undefined,
    room,
    engine: renderEngine,
    threadId,
    threadInitialCacheHydrated: session.snapshot.open.initialCacheHydrated,
    threadInitialSdkLoaded: session.snapshot.open.sdkReady,
    threadFirstPaintHeld: session.snapshot.open.firstPaintHeld,
    timelineRevision: session.snapshot.timelineRevision,
    detachedTarget: session.snapshot.open.detachedTarget,
  });
  const runtime = useMemo<ThreadOpenRuntime>(
    () => ({
      mx,
      room,
      sessionId: renderEngine.sessionId,
      beginCacheWrite,
      reconcile: vi.fn(async () => ({
        repaired: false,
        fetchedCount: 0,
        iterations: 0,
        aborted: false,
      })),
      render: {
        reset: timeline.resetThreadRenderState,
        append: timeline.setSupplementalThreadEvents,
        getEvents: timeline.getThreadRenderEvents,
      },
    }),
    [
      mx,
      room,
      beginCacheWrite,
      timeline.resetThreadRenderState,
      timeline.setSupplementalThreadEvents,
      timeline.getThreadRenderEvents,
    ]
  );
  useLayoutEffect(
    () => session.commands.startOpen(runtime, deferWork),
    [session.commands, runtime, threadId, eventId, deferWork]
  );
  return { route, session, timeline, runtime };
};

const renderBodies = (events: MatrixEvent[]) =>
  events.map((event) => <span key={event.getId()}>{event.getContent().body}</span>);
const readBodies = (renderer: ReactTestRenderer) =>
  renderer.root.findAllByType('span').map((node) => node.children.join(''));

const mountThreadSession = async ({
  mx,
  room,
  eventId,
  beginCacheWrite,
  ...workOptions
}: {
  mx: ReturnType<typeof createClient>;
  room: Room;
  eventId?: string;
  beginCacheWrite?: ThreadOpenRuntime['beginCacheWrite'];
} & OpenWorkOptions) => {
  let renderer!: ReactTestRenderer;
  let paginateBack!: () => Promise<void>;
  let firstTargetIndex: number | undefined | null = null;
  function Harness({ threadId, eventId }: { threadId: string; eventId?: string }) {
    const { route, session, timeline, runtime } = useRenderedThreadSession({
      mx,
      room,
      threadId,
      eventId,
      publishSyncGapRecovery: true,
      beginCacheWrite,
      ...workOptions,
    });
    const { history } = session.snapshot;
    const pagination = useThreadPagination(session.commands, route, {
      mx,
      room,
      sessionId: runtime.sessionId,
      beginThreadCacheWrite: runtime.beginCacheWrite,
      thread: timeline.thread,
      threadEvents: timeline.ownThreadEvents,
      loadError: history.loadError,
      retryableLoadError: history.retryableLoadError,
      viewport: { onAccepted: () => {}, waitForQuiescence: async () => undefined },
    });
    paginateBack = pagination.paginateBack;
    const showOlder = showThreadLoadOlderMessages({
      token: timeline.threadBackwardPaginationToken,
      history: session.snapshot.history,
      thread: timeline.thread,
      liveRoot: timeline.thread?.rootEvent,
      loadedReplyCount: timeline.loadedReplyCount,
      targetedOpen: !!eventId,
    });
    useRoomLiveRenderController({
      mx,
      room,
      threadId,
      atBottomRef: { current: false },
      atLiveEndRef: { current: false },
      timelineAtLiveEnd: false,
      hideActivity: false,
      hideMembershipEvents: false,
      hideNickAvatarEvents: false,
      ignoredUsersSet: new Set(),
      markLiveExpansionCandidate: () => {},
      onStoreThreadSummary: () => {},
      scrollRef: { current: null },
      scrollToBottomRef: { current: { count: 0, smooth: false } },
      setTimeline: () => {},
      setSupplementalThreadEvents: timeline.setSupplementalThreadEvents,
      notifyThreadEventsChanged: session.commands.notifyEventsChanged,
      threadEventIndexMapRef: timeline.ownThreadEventIndexMapRef,
      showHiddenEvents: false,
    });
    const target = session.targets.getPending();
    useLayoutEffect(() => {
      // Capture the first available row, even if its committed ref is missing the index.
      if (firstTargetIndex === null && target && timeline.threadEventIndexMap.has(target.eventId)) {
        firstTargetIndex = timeline.threadEventIndexMapRef.current.get(target.eventId);
      }
    });
    return (
      <div
        data-sdk-ready={session.snapshot.open.sdkReady}
        data-first-paint-held={session.snapshot.open.firstPaintHeld}
        data-tail-loaded={session.snapshot.history.tailLoaded}
        data-backward-boundary-confirmed={session.snapshot.history.backwardBoundaryConfirmed}
        data-backward-token={timeline.threadBackwardPaginationToken}
        data-show-older={showOlder}
        data-load-error={session.snapshot.open.loadError}
        data-retryable-load-error={history.retryableLoadError}
        data-highlight={
          target?.highlight && timeline.threadEventIndexMap.has(target.eventId) && target.eventId
        }
        data-history={timeline.ownThreadEvents.map((event) => event.getId()).join(' ')}
      >
        {renderBodies(timeline.threadEvents)}
      </div>
    );
  }
  await act(async () => {
    renderer = create(<Harness threadId="$root" eventId={eventId} />);
  });
  return {
    bodies: () => readBodies(renderer),
    firstPaintHeld: () => renderer.root.findByType('div').props['data-first-paint-held'] === true,
    sdkReady: () => renderer.root.findByType('div').props['data-sdk-ready'] === true,
    history: () => renderer.root.findByType('div').props['data-history'] as string,
    highlight: () => renderer.root.findByType('div').props['data-highlight'] as string | undefined,
    firstTargetIndex: () => firstTargetIndex,
    tailLoaded: () => renderer.root.findByType('div').props['data-tail-loaded'] === true,
    backwardBoundaryConfirmed: () =>
      renderer.root.findByType('div').props['data-backward-boundary-confirmed'] === true,
    backwardToken: () => renderer.root.findByType('div').props['data-backward-token'],
    hasLoadError: () => renderer.root.findByType('div').props['data-load-error'] === true,
    canRetryLoad: () => renderer.root.findByType('div').props['data-retryable-load-error'] === true,
    showsOlder: () => renderer.root.findByType('div').props['data-show-older'] === true,
    paginateBack: () => paginateBack(),
    switchTo: (threadId: string, targetId = eventId) =>
      act(() => renderer.update(<Harness threadId={threadId} eventId={targetId} />)),
    unmount: rendererCleanup.track(renderer),
  };
};

const placeholderRoot = (room: Room, count: number, latestEvent?: Partial<IEvent>) =>
  threadMessage(room.roomId, '$root', 1, {
    sender: room.myUserId,
    body: 'Placeholder root',
    unsigned: {
      'm.relations': { 'm.thread': { count, ...(latestEvent && { latest_event: latestEvent }) } },
    },
  });

const makeReaderRoom = () => {
  const userId = '@reader:example.org';
  const mx = createClient({ baseUrl: 'https://example.org', userId });
  const room = new Room('!room:example.org', mx, userId, { timelineSupport: true });
  mx.store.storeRoom(room);
  vi.spyOn(mx, 'supportsThreads').mockReturnValue(true);
  return { mx, room };
};

const partialHistoryFixture = (source: 'open' | 'pagination' | 'late open') => {
  const { mx, room } = makeReaderRoom();
  const root = placeholderRoot(room, 3);
  const reply = (id: string, ts: number, body: string) =>
    threadMessage(room.roomId, id, ts, { body, threadId: '$root' });
  const latest = reply('$latest', 4, 'SDK reply');
  const cached = reply('$cached', 3, 'Cached reply');
  const older: IEvent = {
    event_id: '$older',
    room_id: room.roomId,
    sender: room.myUserId,
    type: 'm.room.message',
    origin_server_ts: 2,
    unsigned: {},
    content: {
      body: 'Older server reply',
      msgtype: 'm.text',
      'm.relates_to': { rel_type: 'm.thread', event_id: '$root' },
    },
  };
  const thread = room.createThread('$root', root, [], false, true);
  thread.initialEventsFetched = true;
  thread.replayEvents = null;
  const start = thread.liveTimeline;
  thread.timelineSet.addEventsToTimeline([latest, root], true, false, start, null);
  const cachedPage = { events: [], hasMoreBefore: false, beforeToken: 'cached-older' };
  const cache = vi.mocked(loadThreadCachedPaginationSnapshot);
  cache.mockResolvedValue({
    status: 'cache-miss',
    events: [],
    cachedPage: { events: [], hasMoreBefore: false },
  });
  const initialReplies = source === 'pagination' ? [latest] : [cached, latest];
  const initial: ThreadCachedSnapshot = {
    events: [root, ...initialReplies],
    cachedPage: {
      ...cachedPage,
      beforeToken: source === 'pagination' ? 'cached-tail' : cachedPage.beforeToken,
      hasMoreBefore: source === 'pagination',
      events: normalizeCachedThreadEvents(initialReplies.map((event) => event.event)),
      rootEvent: root.event,
    },
  };
  const storage = deferred<typeof initial>();
  if (source === 'late open')
    vi.mocked(loadThreadCachedSnapshot).mockReturnValueOnce(storage.promise);
  else vi.mocked(loadThreadCachedSnapshot).mockResolvedValueOnce(initial);
  if (source === 'pagination')
    cache.mockResolvedValueOnce({ status: 'cache-hit', cachedPage, events: [cached] });
  const relations = vi.spyOn(mx, 'fetchRelations').mockResolvedValue({ chunk: [] });
  const paginateSdk = vi.spyOn(mx, 'paginateEventTimeline').mockResolvedValue(false);
  return {
    mx,
    room,
    start,
    older,
    relations,
    paginateSdk,
    loadCache: () => storage.resolve(initial),
  };
};

it.each(['open', 'pagination', 'late open'] as const)(
  'reaches server history from a cache cursor learned during %s without lending it to the SDK',
  async (source) => {
    const f = partialHistoryFixture(source);
    const view = await mountThreadSession(f);
    f.relations.mockClear();
    if (source === 'pagination') {
      // The open proved the original SDK edge. The replacement SDK window has no visit proof.
      const set = f.room.getThread('$root')!.getUnfilteredTimelineSet();
      const events = [...f.start.getEvents()];
      act(() => {
        set.resetLiveTimeline();
        set.addEventsToTimeline(events, true, false, set.getLiveTimeline(), null);
      });
      expect(view.showsOlder()).toBe(true);
      await act(async () => view.paginateBack());
      expect(f.relations).not.toHaveBeenCalled();
    }
    if (source === 'late open') await act(async () => f.loadCache());
    expect(view.bodies()).toContain('Cached reply');
    expect(view.showsOlder()).toBe(true);
    expect(view.backwardBoundaryConfirmed()).toBe(false);
    expect(view.backwardToken()).toBeNull();

    f.relations
      .mockRejectedValueOnce(new Error('Offline'))
      .mockResolvedValueOnce({ chunk: [f.older], next_batch: 'server-older' });
    await act(async () => view.paginateBack());
    expect(view.showsOlder()).toBe(true);
    expect(view.bodies()).not.toContain('Older server reply');
    await act(async () => view.paginateBack());
    expect(f.relations.mock.calls.map((call) => call[4]?.from)).toEqual([
      'cached-older',
      'cached-older',
    ]);
    expect(view.bodies()).toContain('Older server reply');
    expect(view.showsOlder()).toBe(true);
    f.relations.mockResolvedValueOnce({ chunk: [] });
    await act(async () => view.paginateBack());
    expect(f.relations).toHaveBeenLastCalledWith(
      f.room.roomId,
      '$root',
      null,
      null,
      expect.objectContaining({
        dir: Direction.Backward,
        from: 'server-older',
        limit: THREAD_BATCH_SIZE,
      })
    );
    expect(view.showsOlder()).toBe(false);
    expect(view.backwardBoundaryConfirmed()).toBe(true);
    expect(f.paginateSdk).not.toHaveBeenCalled();
    expect(f.room.getThread('$root')?.liveTimeline.getBackwardPaginationTokenForCache()).toBeNull();

    act(() => revokeRoomCacheStoreWrites(renderEngine.sessionId, f.room.roomId));
    expect(view.bodies()).not.toContain('Cached reply');
    expect(view.bodies()).toContain('Older server reply');
    // Clear revokes the continuation's proof, not an independent proof for the same SDK edge.
    expect(view.backwardBoundaryConfirmed()).toBe(source !== 'pagination');
    expect(view.showsOlder()).toBe(false);
    expect(view.backwardToken()).toBeNull();
  }
);

it('keeps useful rows but does not persist a repeated cache continuation', async () => {
  const f = partialHistoryFixture('open');
  const persist = vi.fn();
  const view = await mountThreadSession({ ...f, beginCacheWrite: () => persist });
  expect(view.backwardBoundaryConfirmed()).toBe(false);
  persist.mockClear();
  f.relations.mockClear().mockResolvedValueOnce({ chunk: [f.older], next_batch: 'cached-older' });

  await act(async () => view.paginateBack());
  expect(view.bodies()).toContain('Older server reply');
  expect(view.showsOlder()).toBe(false);
  expect(f.start.getBackwardPaginationTokenForCache()).toBeNull();
  expect(persist).not.toHaveBeenCalled();
  await act(async () => view.paginateBack());
  expect(f.relations).toHaveBeenCalledOnce();
});

it.each(['clear', 'new SDK cursor', 'replaced SDK window', 'thread switch'] as const)(
  'rejects a late cache cursor response after %s',
  async (change) => {
    const f = partialHistoryFixture('open');
    const view = await mountThreadSession(f);
    const response = deferred<Awaited<ReturnType<typeof f.mx.fetchRelations>>>();
    f.relations.mockImplementation((_roomId, _threadId, _relationType, _eventType, options) =>
      options?.from === 'cached-older' ? response.promise : Promise.resolve({ chunk: [] })
    );
    const requests = () =>
      f.relations.mock.calls.filter((call) => call[4]?.from === 'cached-older');
    let pending!: Promise<void>;
    await act(async () => {
      pending = view.paginateBack();
    });
    expect(requests()).toHaveLength(1);
    if (change === 'clear')
      act(() => revokeRoomCacheStoreWrites(renderEngine.sessionId, f.room.roomId));
    else if (change === 'thread switch') {
      vi.spyOn(f.mx, 'getEventTimeline').mockReturnValue(new Promise(() => {}));
      view.switchTo('$other');
    } else if (change === 'new SDK cursor') {
      f.start.setPaginationToken('genuine', Direction.Backward);
    } else {
      act(() => f.room.getThread('$root')!.getUnfilteredTimelineSet().resetLiveTimeline());
    }
    await act(async () => {
      response.resolve({ chunk: [f.older], next_batch: 'late-cursor' });
      await pending;
    });
    expect(view.bodies()).not.toContain('Older server reply');
    if (change === 'clear') {
      expect(view.bodies()).not.toContain('Cached reply');
      expect(view.showsOlder()).toBe(false);
      await act(async () => view.paginateBack());
      expect(f.relations.mock.calls.some((call) => call[4]?.from === 'late-cursor')).toBe(false);
    }
    if (change === 'new SDK cursor') {
      expect(view.showsOlder()).toBe(true);
      await act(async () => view.paginateBack());
      expect(f.paginateSdk).toHaveBeenCalledExactlyOnceWith(
        f.start,
        expect.objectContaining({ backwards: true })
      );
      expect(f.start.getPaginationToken(Direction.Backward)).toBe('genuine');
    }
    expect(requests()).toHaveLength(1);
  }
);

it('keeps a fresh open deferred but commits a same-thread reset before returning to the browser', async () => {
  const { mx, room } = makeReaderRoom();
  const sdkReply = threadMessage(room.roomId, '$sdk', 2, { threadId: '$root' });
  const cacheReply = threadMessage(room.roomId, '$cache', 3, { threadId: '$root' });
  const root = placeholderRoot(room, 1, sdkReply.event);
  const thread = room.createThread('$root', root, [], false);
  thread.initialEventsFetched = true;
  thread.replayEvents = null;
  thread.timelineSet.addEventsToTimeline([sdkReply, root], true, false, thread.liveTimeline, null);
  vi.spyOn(mx, 'fetchRelations').mockResolvedValue({ chunk: [] });
  vi.mocked(loadThreadCachedSnapshot).mockImplementation(() => new Promise(() => {}));

  type SyncRenderer = ReactTestRenderer & { unstable_flushSync(callback: () => void): void };
  let renderer!: SyncRenderer;
  let append!: ThreadOpenRuntime['render']['append'];
  function Harness({ eventId }: { eventId?: string }) {
    const { session, timeline } = useRenderedThreadSession({
      mx,
      room,
      threadId: '$root',
      eventId,
      deferWork: true,
    });
    useLayoutEffect(() => {
      append = timeline.setSupplementalThreadEvents;
    }, [timeline.setSupplementalThreadEvents]);
    return (
      <div data-reset={session.snapshot.open.editResetEpoch}>
        {renderBodies(timeline.threadEvents)}
      </div>
    );
  }
  const resetEpoch = () => renderer.root.findByType('div').props['data-reset'];
  await act(async () => {
    const target = <Harness eventId="$sdk" />;
    renderer = create(target) as SyncRenderer;
    rendererCleanup.track(renderer);
    renderer.unstable_flushSync(() => renderer.update(target));
    // The urgent mount has committed, but its fresh-open transition has not.
    expect(resetEpoch()).toBe(0);
  });
  expect(resetEpoch()).toBe(1);
  await act(async () => append('$root', [cacheReply]));
  expect(readBodies(renderer)).toEqual(['Placeholder root', '$sdk', '$cache']);

  await act(async () => {
    renderer.unstable_flushSync(() => renderer.update(<Harness />));
    // Check before act drains the transition or another browser task could measure the old DOM.
    expect(readBodies(renderer)).toEqual(['Placeholder root', '$sdk']);
    expect(resetEpoch()).toBe(2);
  });
});

const mockCursorConversion = (mx: ReturnType<typeof createClient>, held = true) => {
  const { promise, resolve } = deferred<void>();
  if (!held) resolve();
  vi.spyOn(mx, 'createMessagesRequest').mockImplementation(async (_roomId, token) => {
    await promise;
    return { chunk: [], start: `converted:${token}`, end: `converted:${token}` };
  });
  return resolve;
};

it.each([
  ['exhausted', false],
  ['failed offline', false],
  ['normal reconnect', false],
  ['normal reconnect', true],
  ['direct fallback drains', false],
  ['direct fallback exhausts', false],
] as const)(
  'reconciles the history boundary after %s (forward gap: %s)',
  async (mode, hasForwardGap) => {
    const failed = mode === 'failed offline' || mode === 'normal reconnect';
    const drains = mode === 'direct fallback drains';
    const singlePage = mode === 'direct fallback exhausts';
    const support = Thread.hasServerSideSupport;
    Thread.hasServerSideSupport = FeatureSupport.Stable;
    const { mx, room } = makeReaderRoom();
    const relations = vi.spyOn(mx, 'fetchRelations');
    if (failed) {
      relations.mockRejectedValue(new Error('Offline placeholder'));
      vi.spyOn(mx, 'paginateEventTimeline').mockRejectedValue(new Error('Offline placeholder'));
      vi.mocked(loadThreadCachedSnapshot).mockResolvedValueOnce(undefined);
    } else relations.mockResolvedValue({ chunk: [] });
    const message = {
      room_id: room.roomId,
      sender: '@reader:example.org',
      type: 'm.room.message',
    };
    const replyEvent: IEvent = {
      ...message,
      event_id: '$reply',
      origin_server_ts: 3,
      unsigned: {},
      content: {
        body: 'Placeholder reply',
        msgtype: 'm.text',
        'm.relates_to': { rel_type: 'm.thread', event_id: '$root' },
      },
    };
    const reply = new MatrixEvent(replyEvent);
    const root = placeholderRoot(room, failed || drains || singlePage ? 2 : 1, replyEvent);
    const thread = room.createThread('$root', root, [], false);
    thread.initialEventsFetched = !failed && !drains && !singlePage;
    thread.replayEvents = null;
    const initialize = !thread.initialEventsFetched
      ? vi.spyOn(thread, 'initialize').mockRejectedValue(new Error('First page unavailable'))
      : undefined;
    const exhausted = thread.liveTimeline;
    thread.timelineSet.addEventsToTimeline([reply, root], true, false, exhausted, null);
    const finishConversion = mockCursorConversion(mx, failed);
    const { promise: drain, resolve: finishDrain } = deferred<void>();
    if (singlePage) {
      relations.mockResolvedValue({
        chunk: [
          replyEvent,
          {
            ...replyEvent,
            event_id: '$older',
            origin_server_ts: 2,
            content: { ...replyEvent.content, body: 'Older reply' },
          },
        ],
      });
      vi.spyOn(mx, 'paginateEventTimeline');
    } else if (drains) {
      vi.spyOn(mx, 'paginateEventTimeline').mockImplementation(async (timeline) => {
        if (!timeline.getPaginationToken(Direction.Backward)) {
          timeline.setPaginationToken('older-server-cursor', Direction.Backward);
          return true;
        }
        await drain;
        timeline.setPaginationToken(null, Direction.Backward);
        return false;
      });
    }
    const view = await mountThreadSession({ mx, room });
    try {
      if (singlePage) {
        const paginate = vi.mocked(mx.paginateEventTimeline);
        expect(paginate).toHaveBeenCalledExactlyOnceWith(exhausted, { backwards: true });
        await expect(paginate.mock.results[0]!.value).resolves.toBe(false);
        expect(thread.initialEventsFetched).toBe(false);
        expect(thread.liveTimeline.getPaginationToken(Direction.Backward)).toBeNull();
        expect(view.bodies()).toContain('Older reply');
        expect(view.backwardBoundaryConfirmed()).toBe(true);
        expect(view.showsOlder()).toBe(false);
        return;
      }
      if (drains) {
        expect(initialize).toHaveBeenCalledBefore(vi.mocked(mx.paginateEventTimeline));
        expect(thread.initialEventsFetched).toBe(false);
        expect(view.backwardToken()).toBe('older-server-cursor');
        expect(view.showsOlder()).toBe(true);
        await act(async () => finishDrain());
        expect(thread.initialEventsFetched).toBe(false);
        expect(thread.liveTimeline.getPaginationToken(Direction.Backward)).toBeNull();
        expect(view.showsOlder()).toBe(false);
        return;
      }
      expect(view.hasLoadError()).toBe(failed);
      if (mode === 'normal reconnect') {
        expect(view.sdkReady()).toBe(false);
        expect(view.tailLoaded()).toBe(false);
        initialize?.mockRestore();
        vi.spyOn(mx, 'fetchRoomEvent').mockResolvedValue(root.event);
        vi.mocked(mx.paginateEventTimeline).mockImplementation(async (timeline) => {
          timeline.setPaginationToken('executable-server-cursor', Direction.Backward);
          if (hasForwardGap) timeline.setPaginationToken('forward-cursor', Direction.Forward);
          return true;
        });
        await act(async () => {
          await thread.initialize();
        });
        expect(thread.initialEventsFetched).toBe(true);
        expect(view.sdkReady()).toBe(true);
        expect(view.tailLoaded()).toBe(!hasForwardGap);
        expect(view.backwardToken()).toBe('executable-server-cursor');
        expect(view.hasLoadError()).toBe(false);
        expect(view.showsOlder()).toBe(true);
        return;
      }
      expect(view.showsOlder()).toBe(false);
      exhausted.setPaginationToken('restored-cursor', Direction.Backward);
      view.switchTo('$root');
      expect(view.showsOlder()).toBe(!failed);

      await act(async () => room.resetLiveTimeline('limited-sync-back', 'limited-sync-forward'));
      if (failed) {
        // The raw sync token on the replacement window is not yet usable for relations.
        expect(thread.liveTimeline.getPaginationToken(Direction.Backward)).toBe(
          'limited-sync-back'
        );
        expect(view.hasLoadError()).toBe(true);
        expect(view.showsOlder()).toBe(false);
        await act(async () => finishConversion());
      }

      expect(thread.liveTimeline.getNeighbouringTimeline(Direction.Backward)).toBeNull();
      expect(thread.liveTimeline.getPaginationToken(Direction.Backward)).toBe(
        'converted:limited-sync-back'
      );
      expect(view.hasLoadError()).toBe(false);
      expect(view.showsOlder()).toBe(true);
    } finally {
      finishConversion();
      finishDrain();
      view.unmount();
      Thread.hasServerSideSupport = support;
    }
  }
);

it('keeps late settlement with the original open when the same thread retargets', async () => {
  vi.spyOn(deepTrace, 'getDeepTraceRuntimeStatus').mockReturnValue('recording');
  const native = vi.spyOn(nativeBridge, 'recordNativeThreadMilestone').mockImplementation(() => {});
  const support = Thread.hasServerSideSupport;
  Thread.hasServerSideSupport = FeatureSupport.Stable;
  const { mx, room } = makeReaderRoom();
  const first = deferred<boolean>();
  const second = deferred<boolean>();
  const paginate = vi
    .spyOn(mx, 'paginateEventTimeline')
    .mockReturnValueOnce(first.promise)
    .mockReturnValueOnce(second.promise);
  const thread = room.createThread('$root', placeholderRoot(room, 2), [], false);
  thread.initialEventsFetched = true;
  thread.replayEvents = null;
  thread.liveTimeline.setPaginationToken('older', Direction.Backward);
  const view = await mountThreadSession({ mx, room, eventId: '$first' });
  try {
    await view.switchTo('$root', '$second');
    expect(paginate).toHaveBeenCalledTimes(2);
    const starts = native.mock.calls.filter(([, phase]) => phase === 'thread.open.start');
    expect(starts).toHaveLength(2);
    const firstOpen = starts[0]![0];
    const secondOpen = starts[1]![0];
    expect(secondOpen).not.toBe(firstOpen);
    const terminalSteps = () =>
      native.mock.calls
        .filter(([, phase]) =>
          ['thread.open.close', 'thread.open.error', 'thread.open.settled'].includes(phase)
        )
        .map(([open, phase]) => [open, phase]);

    await act(async () => first.reject(new Error('Old visit')));
    expect(terminalSteps()).toEqual([
      [firstOpen, 'thread.open.close'],
      [firstOpen, 'thread.open.settled'],
    ]);
    await act(async () => second.reject(new Error('Current visit')));
    expect(view.hasLoadError()).toBe(true);
    expect(terminalSteps()).toEqual([
      [firstOpen, 'thread.open.close'],
      [firstOpen, 'thread.open.settled'],
      [secondOpen, 'thread.open.error'],
      [secondOpen, 'thread.open.settled'],
    ]);
  } finally {
    first.resolve(false);
    second.resolve(false);
    view.unmount();
    Thread.hasServerSideSupport = support;
  }
});

it.each([
  ['same window', false],
  ['same window', true],
  ['replacement window', false],
] as const)(
  'exposes only a verified retry cursor after an initialized open fails (%s, forward gap: %s)',
  async (scenario, hasForwardGap) => {
    const support = Thread.hasServerSideSupport;
    Thread.hasServerSideSupport = FeatureSupport.Stable;
    const { mx, room } = makeReaderRoom();
    vi.spyOn(mx, 'fetchRelations').mockResolvedValue({ chunk: [] });
    vi.mocked(loadThreadCachedSnapshot).mockResolvedValueOnce(undefined);
    const paginate = vi
      .spyOn(mx, 'paginateEventTimeline')
      .mockRejectedValueOnce(new Error('Offline'));
    const root = placeholderRoot(room, 0);
    const thread = room.createThread('$root', root, [], false);
    thread.initialEventsFetched = true;
    thread.replayEvents = null;
    const live = thread.liveTimeline;
    live.setPaginationToken('converted:older', Direction.Backward);
    if (hasForwardGap) live.setPaginationToken('newer', Direction.Forward);
    const finishConversion = mockCursorConversion(mx);

    const view = await mountThreadSession({ mx, room });
    try {
      expect(paginate).toHaveBeenCalledExactlyOnceWith(live, { backwards: true });
      expect(view.hasLoadError()).toBe(true);
      expect(view.canRetryLoad()).toBe(true);
      expect(view.showsOlder()).toBe(true);
      expect(view.sdkReady()).toBe(false);

      if (scenario === 'replacement window') {
        await act(async () => room.resetLiveTimeline('limited-sync-back', 'limited-sync-forward'));
        expect(thread.liveTimeline).not.toBe(live);
        expect(view.backwardToken()).toBe('limited-sync-back');
        expect(view.hasLoadError()).toBe(true);
        expect(view.canRetryLoad()).toBe(false);
        expect(view.showsOlder()).toBe(false);

        await act(async () => finishConversion());
        // The forward cursor belongs to the old segment, not the replacement live tail.
        expect(live.getPaginationToken(Direction.Forward)).toBe('converted:limited-sync-forward');
        expect(thread.liveTimeline.getPaginationToken(Direction.Forward)).toBeNull();
        expect(view.backwardToken()).toBe('converted:limited-sync-back');
        expect(view.tailLoaded()).toBe(true);
        expect(view.hasLoadError()).toBe(false);
        expect(view.showsOlder()).toBe(true);
        expect(paginate).toHaveBeenCalledOnce();
      } else {
        // Initialization is already complete, so a manual page must recover the same window.
        expect(thread.initialize()).toBeUndefined();
        paginate.mockImplementationOnce(async (timeline) => {
          timeline.setPaginationToken(null, Direction.Backward);
          return false;
        });
        await act(async () => view.paginateBack());

        expect(paginate).toHaveBeenNthCalledWith(
          2,
          live,
          expect.objectContaining({ backwards: true })
        );
        expect(thread.liveTimeline).toBe(live);
        expect(view.hasLoadError()).toBe(false);
        expect(view.canRetryLoad()).toBe(false);
        expect(view.tailLoaded()).toBe(!hasForwardGap);
        expect(view.backwardBoundaryConfirmed()).toBe(true);
        expect(view.showsOlder()).toBe(false);
      }
      expect(view.sdkReady()).toBe(true);
    } finally {
      finishConversion();
      view.unmount();
      Thread.hasServerSideSupport = support;
    }
  }
);

it.each([true, false])(
  'counts a loaded silent reply that has no projected row (first page loaded: %s)',
  async (initialized) => {
    const support = Thread.hasServerSideSupport;
    Thread.hasServerSideSupport = FeatureSupport.Stable;
    const { mx, room } = makeReaderRoom();
    vi.spyOn(mx, 'fetchRelations').mockResolvedValue({ chunk: [] });
    const message = { room_id: room.roomId, sender: room.myUserId, type: 'm.room.message' };
    const reply = new MatrixEvent({
      ...message,
      event_id: '$reply',
      origin_server_ts: 2,
      content: {
        msgtype: 'm.text',
        body: 'Placeholder reply',
        'm.relates_to': { rel_type: 'm.thread', event_id: '$root' },
      },
    });
    const silent = new MatrixEvent({
      ...message,
      event_id: '$silent',
      origin_server_ts: 3,
      type: SILENT_SCHEDULE_RUN_EVENT_TYPE,
      content: {
        body: 'Placeholder silent run',
        'm.relates_to': { rel_type: 'm.thread', event_id: '$root' },
      },
    });
    const root = placeholderRoot(room, 2, reply.event);
    const thread = room.createThread('$root', root, [], false);
    thread.initialEventsFetched = initialized;
    // Leave SDK initialization in flight while the complete sync seed is already on screen.
    const firstPage = initialized ? undefined : deferred<void>();
    if (firstPage) vi.spyOn(thread, 'initialize').mockReturnValue(firstPage.promise);
    thread.replayEvents = null;
    thread.timelineSet.addEventsToTimeline(
      [silent, reply, root],
      true,
      false,
      thread.liveTimeline,
      null
    );

    const view = await mountThreadSession({ mx, room });
    try {
      expect(thread.initialEventsFetched).toBe(initialized);
      expect(thread.liveTimeline.getEvents()).toContain(silent);
      expect(root.getUnsigned()['m.relations']?.['m.thread']?.count).toBe(2);
      expect(view.bodies()).toEqual(['Placeholder root', 'Placeholder reply']);
      expect(view.hasLoadError()).toBe(false);
      expect(view.showsOlder()).toBe(false);
    } finally {
      view.unmount();
      firstPage?.resolve();
      Thread.hasServerSideSupport = support;
    }
  }
);

const hiddenRootCases = [
  ['no model', 404],
  ['empty model', 404],
  ['newer reply in sync', 404],
  ['SDK page available', 404],
  ['no model', 403],
  ['empty model', 403],
  ['newer reply in sync', 403],
] as const;

it.each(hiddenRootCases)(
  'shows a readable permalink to a hidden root with %s (history HTTP %i)',
  async (mode, historyStatus) => {
    const sdkPageAvailable = mode === 'SDK page available';
    const newerInSync = mode === 'newer reply in sync' || sdkPageAvailable;
    const sender = '@alice:example.org';
    const roomId = '!room:example.org';
    const older = {
      event_id: '$reply',
      room_id: roomId,
      sender,
      type: 'm.room.message',
      origin_server_ts: 1,
      content: {
        body: 'Readable reply',
        msgtype: 'm.text',
        'm.relates_to': { rel_type: 'm.thread', event_id: '$root' },
      },
    };
    const newer = {
      ...older,
      event_id: '$newer',
      origin_server_ts: 2,
      content: { ...older.content, body: 'Newer reply' },
    };
    const requestPaths: string[] = [];
    const mx = createClient({
      baseUrl: 'https://example.org',
      userId: '@reader:example.org',
      timelineSupport: true,
      fetchFn: async (input) => {
        const path = decodeURIComponent(new URL(String(input)).pathname);
        requestPaths.push(path);
        const body = path.endsWith('/event/$reply')
          ? older
          : path.endsWith('/context/$reply')
            ? {
                event: older,
                events_before: [],
                events_after: [],
                state: [],
                start: 'before',
                end: 'after',
              }
            : sdkPageAvailable && path.endsWith('/relations/$root')
              ? { chunk: [newer, older] }
              : undefined;
        const errcode = historyStatus === 403 ? 'M_FORBIDDEN' : 'M_NOT_FOUND';
        return new Response(JSON.stringify(body ?? { errcode }), {
          status: body ? 200 : historyStatus,
          headers: { 'Content-Type': 'application/json' },
        });
      },
    });
    const room = new Room(roomId, mx, '@reader:example.org', { timelineSupport: true });
    mx.store.storeRoom(room);
    vi.spyOn(mx, 'supportsThreads').mockReturnValue(true);
    if (sdkPageAvailable) {
      vi.mocked(loadThreadCachedSnapshot).mockRejectedValue(new Error('Cache unavailable'));
    } else vi.mocked(loadThreadCachedSnapshot).mockResolvedValue(undefined);
    const support = Thread.hasServerSideSupport;
    const forwardSupport = Thread.hasServerSideFwdPaginationSupport;
    Thread.hasServerSideSupport = FeatureSupport.Stable;
    Thread.hasServerSideFwdPaginationSupport = FeatureSupport.Stable;
    let view: Awaited<ReturnType<typeof mountThreadSession>> | undefined;
    try {
      if (newerInSync) {
        await room.addLiveEvents([new MatrixEvent(structuredClone(newer))], { addToState: false });
      } else if (mode === 'empty model') {
        room.createThread('$root', undefined, [], false, true);
      }
      const thread = room.getThread('$root');
      expect(thread?.events.map((event) => event.getId()) ?? []).toEqual(
        newerInSync ? ['$newer'] : []
      );
      expect(thread?.rootEvent).toBeUndefined();
      view = await mountThreadSession({ mx, room, eventId: '$reply' });
      if (thread) {
        expect(requestPaths.some((path) => path.endsWith('/relations/$root'))).toBe(true);
      }
      expect(view.bodies()).toEqual(
        newerInSync ? ['Readable reply', 'Newer reply'] : ['Readable reply']
      );
      expect(view.highlight()).toBe('$reply');
      expect(room.getThread('$root')).toBe(thread);
      expect(view.tailLoaded()).toBe(newerInSync);
      if (sdkPageAvailable) {
        expect(loadThreadCachedSnapshot).toHaveBeenCalled();
        expect(view.firstTargetIndex()).toBe(0);
        expect(thread?.events.map((event) => event.getId())).toEqual(['$reply', '$newer']);
        expect(view.history()).toBe('$reply $newer');
        expect(requestPaths.some((path) => path.endsWith('/event/$reply'))).toBe(false);
        return;
      }
      if (newerInSync) {
        expect(requestPaths.some((path) => path.endsWith('/context/$reply'))).toBe(true);
      }
      expect(view.history()).toBe(newerInSync ? '$newer' : '');
      expect(requestPaths.some((path) => path.endsWith('/event/$reply'))).toBe(true);
      expect(room.getTimelineForEvent('$reply')).toBeNull();
      expect(thread?.findEventById('$reply')).toBeUndefined();

      if (newerInSync) {
        await act(() =>
          room.addLiveEvents([new MatrixEvent(structuredClone(older))], { addToState: false })
        );
        expect(thread?.findEventById('$reply')).toBeDefined();
        expect(view.history()).toBe('$reply $newer');
        expect(view.bodies()).toEqual(['Readable reply', 'Newer reply']);
      }

      const redaction = mx.getEventMapper()({
        event_id: '$redaction',
        room_id: room.roomId,
        sender,
        type: 'm.room.redaction',
        origin_server_ts: 3,
        redacts: '$reply',
        content: {},
      });
      await act(() => room.addLiveEvents([redaction], { addToState: false }));

      expect(view.bodies()).not.toContain('Readable reply');
      expect(room.findEventById('$reply')?.isRedacted()).toBe(true);
      expect(room.findEventById('$root')).toBeUndefined();
      if (mode !== 'empty model') expect(room.getThread('$root')).toBe(thread);
      expect(view.tailLoaded()).toBe(newerInSync);
    } finally {
      await view?.unmount();
      Thread.hasServerSideSupport = support;
      Thread.hasServerSideFwdPaginationSupport = forwardSupport;
    }
    expect(room.getKnownEvent('$reply')).toBeUndefined();
  }
);

it.each(['pending', 'missed'] as const)(
  "renders SDK-loaded replies while the open's history refresh stalls and storage is %s",
  async (storage) => {
    const support = Thread.hasServerSideSupport;
    const forwardSupport = Thread.hasServerSideFwdPaginationSupport;
    Thread.hasServerSideSupport = FeatureSupport.Stable;
    Thread.hasServerSideFwdPaginationSupport = FeatureSupport.Stable;
    let view: Awaited<ReturnType<typeof mountThreadSession>> | undefined;
    try {
      const mx = createClient({ baseUrl: 'https://example.org', userId: '@alice:example.org' });
      const room = new Room('!room:example.org', mx, '@alice:example.org', {
        timelineSupport: true,
      });
      mx.store.storeRoom(room);
      vi.spyOn(mx, 'supportsThreads').mockReturnValue(true);
      const rawRoot = {
        unsigned: {},
        event_id: '$root',
        room_id: room.roomId,
        sender: '@alice:example.org',
        type: 'm.room.message',
        origin_server_ts: 1,
        content: { body: 'Root', msgtype: 'm.text' },
      };
      const sidecar = (name: string) => ({
        url: `mxc://example.org/${name}`,
        'io.mindroom.long_text': { version: 2, encoding: 'matrix_event_content_json' },
      });
      const rawReplies = [2, 3].map((index) => ({
        ...rawRoot,
        event_id: `$reply-${index}`,
        origin_server_ts: index * 10,
        content: {
          body: `Reply ${index}`,
          msgtype: 'm.text',
          'm.relates_to': { rel_type: 'm.thread', event_id: '$root' },
          ...(index === 3 ? sidecar('recent') : {}),
        },
      }));
      const olderReply = {
        ...rawReplies[0]!,
        event_id: '$older',
        origin_server_ts: 15,
        content: { ...rawReplies[0]!.content, ...sidecar('older'), body: 'Older reply' },
      };
      rawRoot.unsigned = {
        'm.relations': {
          'm.thread': { count: 2, current_user_participated: true, latest_event: rawReplies[1] },
        },
      };
      const root = new MatrixEvent(rawRoot);
      vi.spyOn(room, 'findEventById').mockImplementation((id) =>
        id === '$root' ? root : undefined
      );
      const thread = room.createThread('$root', root, [], false);
      thread.initialEventsFetched = true;
      thread.replayEvents = null;
      thread.timelineSet.addEventsToTimeline([root], true, false, thread.liveTimeline, null);
      // Cold start on iOS: the reply page arrives late, the SDK then indexes every reply,
      // and the open's next history page stays queued behind background thread fetches.
      const replyPage = deferred<object>();
      const historyPage = deferred<object>();
      vi.spyOn(mx, 'fetchRelations').mockImplementation(((
        _roomId: string,
        _eventId: string,
        rel: RelationType | null,
        _type: unknown,
        opts?: { dir?: Direction; from?: string }
      ) =>
        rel === RelationType.Reference
          ? Promise.resolve({ chunk: [] })
          : opts?.dir === Direction.Backward && !opts.from
            ? replyPage.promise
            : opts?.from === 'older'
              ? historyPage.promise
              : new Promise(() => {})) as never);
      if (storage === 'missed')
        vi.mocked(loadThreadCachedSnapshot).mockResolvedValueOnce(undefined);

      view = await mountThreadSession({ mx, room });
      expect(view.bodies()).not.toContain('Reply 2');
      expect(view.tailLoaded()).toBe(false);
      await act(async () =>
        replyPage.resolve({ chunk: [...rawReplies].reverse(), next_batch: 'older' })
      );

      expect(thread.events.map((event) => event.getId()).sort()).toEqual([
        '$reply-2',
        '$reply-3',
        '$root',
      ]);
      expect(mx.fetchRelations).toHaveBeenCalledWith(
        room.roomId,
        '$root',
        null,
        null,
        expect.objectContaining({ dir: Direction.Backward, from: 'older' })
      );
      expect(view.bodies()).toEqual(['Root', 'Reply 2', 'Reply 3']);
      expect(view.tailLoaded()).toBe(true);

      const warmed = () =>
        vi
          .mocked(hydrateCachedLongText)
          .mock.calls.flatMap(([, source, signal]) => (signal ? [source.mxcUri] : []));
      await vi.waitFor(() => expect(warmed()).toContain('mxc://example.org/recent'));
      expect(warmed()).not.toContain('mxc://example.org/older');
      await act(async () => historyPage.resolve({ chunk: [olderReply] }));
      expect(view.bodies()).toEqual(['Root', 'Older reply', 'Reply 2', 'Reply 3']);
      await vi.waitFor(() => expect(warmed()).toContain('mxc://example.org/older'));
    } finally {
      await view?.unmount();
      Thread.hasServerSideSupport = support;
      Thread.hasServerSideFwdPaginationSupport = forwardSupport;
    }
  }
);

it.each(['reply', 'root', 'first-page-reply', 'pending-bootstrap'] as const)(
  'renders the available %s through the real render hook while storage stays pending',
  async (mode) => {
    const support = Thread.hasServerSideSupport;
    Thread.hasServerSideSupport =
      mode === 'first-page-reply' || mode === 'pending-bootstrap'
        ? FeatureSupport.Stable
        : FeatureSupport.None;
    const mx = createClient({
      baseUrl: 'https://example.org',
      userId: '@alice:example.org',
    });
    const room = new Room('!room:example.org', mx, '@alice:example.org', { timelineSupport: true });
    vi.spyOn(mx, 'supportsThreads').mockReturnValue(true);
    const rawRoot = {
      unsigned: {},
      event_id: '$root',
      room_id: room.roomId,
      sender: '@alice:example.org',
      type: 'm.room.message',
      origin_server_ts: 1,
      content: { body: 'Root', msgtype: 'm.text' },
    };
    const root = new MatrixEvent(rawRoot);
    const rawReply = {
      ...rawRoot,
      event_id: '$reply',
      origin_server_ts: 2,
      content: {
        body: 'Fetched reply',
        msgtype: 'm.text',
        'm.relates_to': { rel_type: 'm.thread', event_id: '$root' },
      },
    };
    const reply = new MatrixEvent(rawReply);
    vi.spyOn(mx, 'fetchRoomEvent').mockImplementation(() =>
      mode === 'pending-bootstrap' ? new Promise(() => {}) : Promise.resolve(rawRoot)
    );
    // The fallback page never answers, so a rendered reply comes from the SDK's timeline.
    const relations = vi
      .spyOn(mx, 'fetchRelations')
      .mockImplementation((_roomId, _eventId, rel) =>
        rel === RelationType.Reference ? Promise.resolve({ chunk: [] }) : new Promise(() => {})
      );
    vi.spyOn(room, 'findEventById').mockImplementation((id) => (id === '$root' ? root : undefined));
    const thread =
      mode === 'reply' || mode === 'pending-bootstrap'
        ? room.createThread('$root', root, [], false)
        : undefined;
    vi.spyOn(mx, 'paginateEventTimeline').mockImplementation(async (timeline) => {
      if (mode === 'first-page-reply') {
        // The open's first page goes into the live timeline of the thread it created, root first.
        timeline.getTimelineSet().addEventsToTimeline([reply, root], true, false, timeline, null);
        return false;
      }
      if (!thread) return new Promise<boolean>(() => {});
      // The first page fills the timeline directly, without Thread.NewReply.
      thread.timelineSet.addEventsToTimeline([reply], true, false, thread.liveTimeline, null);
      return false;
    });
    vi.spyOn(mx, 'getEventTimeline').mockResolvedValue(room.getLiveTimeline());
    const persist = vi.fn();
    const beginCacheWrite = () => persist;
    let renderer!: ReactTestRenderer;
    let sdkReady = false;
    let cacheHydrated = false;
    function Harness() {
      const { session, timeline } = useRenderedThreadSession({
        mx,
        room,
        threadId: '$root',
        eventId: mode !== 'root' ? '$reply' : undefined,
        beginCacheWrite,
      });
      sdkReady = session.snapshot.open.sdkReady;
      cacheHydrated = session.snapshot.open.initialCacheHydrated;
      return <>{renderBodies(timeline.threadEvents)}</>;
    }
    try {
      await act(async () => {
        renderer = create(<Harness />);
      });
      expect(vi.mocked(loadThreadCachedSnapshot)).toHaveBeenCalled();
      if (mode === 'first-page-reply') {
        expect(room.getThread('$root')!.events).toEqual([root, reply]);
        // The live timeline holds a reply, so no fallback page is needed.
        expect(
          relations.mock.calls.filter(([, , relation]) => relation !== RelationType.Reference)
        ).toEqual([]);
      }
      if (mode === 'pending-bootstrap') {
        // The open waits for the SDK's own initialization, whose root request never returns.
        expect(mx.paginateEventTimeline).not.toHaveBeenCalled();
        await act(async () => {
          thread!.timelineSet.addEventsToTimeline([reply], true, false, thread!.liveTimeline, null);
        });
        expect(sdkReady).toBe(false);
        expect(cacheHydrated).toBe(false);
      }
      if (thread) expect(thread.events).toContain(reply);
      expect(readBodies(renderer)).toContain(mode !== 'root' ? 'Fetched reply' : 'Root');
    } finally {
      if (renderer) act(() => renderer.unmount());
      Thread.hasServerSideSupport = support;
    }
  }
);

describe('the first paint of a thread', () => {
  const tick = (ms: number) =>
    act(async () => {
      await vi.advanceTimersByTimeAsync(ms);
    });

  // Roots the client knows only from their cards: two replies each on the server, none here. As
  // notices they are no standalone roots, so the SDK bootstrap renders the relations fallback.
  const setup = (mode: 'gap' | 'sdk' | 'seed' | 'seed with silent replies' = 'gap') => {
    const mx = createClient({ baseUrl: 'https://example.org', userId: '@alice:example.org' });
    const room = new Room('!room:example.org', mx, '@alice:example.org', { timelineSupport: true });
    mx.store.storeRoom(room);
    const silentReplyCount = mode === 'seed with silent replies' ? 10 : 0;
    const makeRoot = (id: string) =>
      threadMessage(room.roomId, id, 1, {
        sender: '@alice:example.org',
        body: `Root ${id}`,
        msgtype: 'm.notice',
        unsigned: {
          'm.relations': { 'm.thread': { count: id === '$root' ? 2 + silentReplyCount : 2 } },
        },
      });
    const roots = new Map(['$root', '$other'].map((id) => [id, makeRoot(id)]));
    vi.spyOn(room, 'findEventById').mockImplementation((id) => roots.get(id));
    vi.spyOn(mx, 'getEventTimeline').mockResolvedValue(room.getLiveTimeline());
    const replies = [3, 2].map((ts) => ({
      event_id: `$reply-${ts}`,
      room_id: room.roomId,
      sender: '@mindroom_dev:example.org',
      type: 'm.room.message',
      origin_server_ts: ts,
      unsigned: {},
      content: {
        body: `Reply ${ts}`,
        msgtype: 'm.text',
        'm.relates_to': { rel_type: 'm.thread', event_id: '$root' },
        ...(ts === 2
          ? {
              url: 'mxc://example.org/long',
              info: { mimetype: 'application/json' },
              'io.mindroom.long_text': { version: 2, encoding: 'matrix_event_content_json' },
            }
          : {}),
      },
    }));
    const page = deferred<Awaited<ReturnType<typeof mx.fetchRelations>>>();
    const answer = () => page.resolve({ chunk: replies });
    const relations = vi
      .spyOn(mx, 'fetchRelations')
      .mockImplementation((_roomId, eventId, rel) =>
        rel === RelationType.Reference
          ? Promise.resolve({ chunk: [] })
          : eventId === '$root'
            ? page.promise
            : new Promise(() => {})
      );
    if (mode === 'gap') vi.mocked(loadThreadCachedSnapshot).mockResolvedValue(undefined);
    else {
      const root = roots.get('$root')!;
      const newest = new MatrixEvent(replies[0]);
      const long = replies[1]!;
      if (mode === 'sdk') {
        vi.spyOn(mx, 'supportsThreads').mockReturnValue(true);
        const thread = room.createThread('$root', root, [], false, true);
        thread.initialEventsFetched = true;
        const plain = threadMessage(room.roomId, long.event_id, 2, {
          threadId: '$root',
          sender: long.sender,
          body: 'Reply 2',
        });
        thread.timelineSet.addEventsToTimeline(
          [newest, plain, root],
          true,
          false,
          thread.liveTimeline,
          null
        );
        thread.liveTimeline.setPaginationToken('older', Direction.Backward);
        const roomSet = room.getUnfilteredTimelineSet();
        roomSet.relations.aggregateChildEvent(
          new MatrixEvent({
            ...long,
            event_id: '$edit',
            origin_server_ts: 4,
            content: {
              'm.new_content': long.content,
              'm.relates_to': { rel_type: 'm.replace', event_id: plain.getId() },
            },
          }),
          roomSet
        );
      } else {
        room
          .getUnfilteredTimelineSet()
          .addEventsToTimeline([newest, root], true, false, room.getLiveTimeline(), null);
        // The server counts these replies, but the renderer hides the trusted agent's wakes.
        const silentReplies = Array.from(
          { length: silentReplyCount },
          (_, index) =>
            new MatrixEvent({
              ...newest.event,
              event_id: `$silent-${index}`,
              origin_server_ts: newest.getTs() + index + 1,
              content: { ...newest.getContent(), 'io.mindroom.silent_scheduled': true },
            })
        );
        saveThreadOpenSeedSnapshot(room, '$root', [new MatrixEvent(long), ...silentReplies]);
      }
    }
    const sidecar = deferred<Record<string, unknown>>();
    const finishSidecar = () => sidecar.resolve({});
    vi.mocked(hydrateCachedLongText).mockReturnValue(sidecar.promise);
    return {
      mx,
      room,
      answer,
      finishSidecar,
      sidecar,
      relations,
      source: getLongTextSource(replies[1]!.content)!,
    };
  };

  const deferUntilAfterFrame = () => {
    vi.stubGlobal('requestAnimationFrame', (frame: FrameRequestCallback) =>
      setTimeout(() => frame(16), 16)
    );
    vi.stubGlobal('cancelAnimationFrame', clearTimeout);
  };

  const addPrewarmedReply = (room: Room) => {
    const seed = getThreadOpenSeedSnapshot(room, '$root');
    saveThreadOpenSeedSnapshot(room, '$root', [
      ...seed,
      threadMessage(room.roomId, '$prewarmed', 1.5, { threadId: '$root', body: 'Prewarmed' }),
    ]);
  };

  it('reads a longer seed that arrives in the deferred open frame', async () => {
    vi.useFakeTimers();
    deferUntilAfterFrame();
    const { mx, room, source } = setup('seed');
    await hydrateLongTextSource(
      source,
      async () => JSON.stringify({ msgtype: 'm.text', body: 'Full reply' }),
      mx
    );
    const view = await mountThreadSession({ mx, room, deferWork: true });
    await tick(16);
    expect(loadThreadCachedSnapshot).not.toHaveBeenCalled();
    expect(view.bodies()).not.toContain('Prewarmed');
    addPrewarmedReply(room);
    await tick(1);
    expect(view.bodies()).toEqual(['Root $root', 'Prewarmed', 'Reply 2', 'Reply 3']);
  });

  it('holds the paint until the relations page is in and its long reply has loaded', async () => {
    const { mx, room, answer, finishSidecar } = setup();
    const view = await mountThreadSession({ mx, room });
    expect(view.bodies()).toEqual([]);
    await act(async () => answer());
    expect(view.bodies()).toEqual([]);
    expect(vi.mocked(hydrateCachedLongText).mock.calls[0]?.[1].mxcUri).toBe(
      'mxc://example.org/long'
    );
    await act(async () => finishSidecar());
    expect(view.bodies()).toEqual(['Root $root', 'Reply 2', 'Reply 3']);
  });

  it.each([
    ['sdk', false],
    ['seed', false],
    ['seed', true],
    ['seed with silent replies', true],
  ] as const)(
    'holds a gap-free %s paint for its cold tail (deferred: %s)',
    async (mode, deferWork) => {
      const { mx, room, finishSidecar, relations } = setup(mode);
      vi.useFakeTimers();
      if (deferWork) deferUntilAfterFrame();
      const view = await mountThreadSession({ mx, room, deferWork });
      expect(view.firstPaintHeld()).toBe(true);
      expect(view.bodies()).toEqual([]);
      if (deferWork) {
        await tick(16);
        expect(hydrateCachedLongText).not.toHaveBeenCalled();
        expect(view.bodies()).toEqual([]);
        addPrewarmedReply(room);
        await tick(1);
      }
      expect(loadThreadCachedSnapshot).toHaveBeenCalled();
      expect(
        relations.mock.calls.some(([, id, rel]) => id === '$root' && rel !== RelationType.Reference)
      ).toBe(true);
      expect(hydrateCachedLongText).toHaveBeenCalledExactlyOnceWith(
        mx,
        expect.objectContaining({
          mxcUri: 'mxc://example.org/long',
          owner: expect.objectContaining({ revisionId: mode === 'sdk' ? '$edit' : '' }),
        })
      );
      expect(view.bodies()).toEqual([]);
      await act(async () => finishSidecar());
      expect(view.firstPaintHeld()).toBe(false);
      expect(view.bodies()).toEqual(['Root $root', 'Reply 2', 'Reply 3']);
    }
  );

  it('paints a gap-free seed immediately when the parsed tail is warm', async () => {
    const { mx, room, source } = setup('seed');
    await hydrateLongTextSource(
      source,
      async () => JSON.stringify({ msgtype: 'm.text', body: 'Full reply' }),
      mx
    );
    const view = await mountThreadSession({ mx, room });
    expect(view.firstPaintHeld()).toBe(false);
    expect(view.bodies()).toEqual(['Root $root', 'Reply 2', 'Reply 3']);
    expect(hydrateCachedLongText).not.toHaveBeenCalled();
  });

  it.each(['fails', 'hangs'] as const)(
    'paints a gap-free seed if the sidecar %s',
    async (failure) => {
      vi.useFakeTimers();
      const { mx, room, sidecar } = setup('seed');
      const view = await mountThreadSession({ mx, room });
      await tick(THREAD_FIRST_PAINT_CAP_MS - 1);
      expect(view.bodies()).toEqual([]);
      if (failure === 'fails')
        await act(async () => sidecar.reject(new Error('Sidecar unavailable')));
      else await tick(1);
      expect(view.bodies()).toEqual(['Root $root', 'Reply 2', 'Reply 3']);
      expect(hydrateCachedLongText).toHaveBeenCalledTimes(1);
    }
  );

  it('warms loaded rows without holding a targeted paint and aborts when leaving', async () => {
    const { mx, room, answer, finishSidecar } = setup();
    const view = await mountThreadSession({ mx, room, eventId: '$root' });
    try {
      await act(async () => answer());
      expect(view.bodies()).toEqual(['Root $root', 'Reply 2', 'Reply 3']);
      await vi.waitFor(() => expect(hydrateCachedLongText).toHaveBeenCalled());
      const signal = vi.mocked(hydrateCachedLongText).mock.calls[0]?.[2];
      expect(signal?.aborted).toBe(false);
      await view.switchTo('$other');
      expect(signal?.aborted).toBe(true);
    } finally {
      await view.unmount();
      finishSidecar();
    }
  });

  it.each(['gap', 'seed'] as const)(
    'does not let the thread it left release the hold of the thread it switched to (%s)',
    async (mode) => {
      vi.useFakeTimers();
      const { mx, room, answer, finishSidecar } = setup(mode);
      const view = await mountThreadSession({ mx, room });
      if (mode === 'gap') await act(async () => answer());
      expect(vi.mocked(hydrateCachedLongText)).toHaveBeenCalledTimes(1);
      expect(view.bodies()).toEqual([]);
      await view.switchTo('$other');
      await act(async () => finishSidecar());
      expect(view.bodies()).toEqual([]);
      // Its own cap lets it paint what it has.
      await tick(THREAD_FIRST_PAINT_CAP_MS);
      expect(view.bodies()).toEqual(['Root $other']);
    }
  );

  it.each(['gap', 'seed'] as const)(
    'publishes nothing when the view unmounts while the long reply loads (%s)',
    async (mode) => {
      vi.useFakeTimers();
      const { mx, room, answer, finishSidecar } = setup(mode);
      const errors = vi.spyOn(console, 'error');
      const view = await mountThreadSession({ mx, room });
      if (mode === 'gap') await act(async () => answer());
      expect(vi.mocked(hydrateCachedLongText)).toHaveBeenCalledTimes(1);
      expect(view.bodies()).toEqual([]);
      await view.unmount();
      await act(async () => finishSidecar());
      await tick(THREAD_FIRST_PAINT_CAP_MS);
      expect(errors).not.toHaveBeenCalled();
    }
  );
});
