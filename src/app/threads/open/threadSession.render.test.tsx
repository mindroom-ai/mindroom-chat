import { useEffect, useMemo } from 'react';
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
import type { ThreadOpenRuntime } from './threadSessionTypes';
import { loadThreadCachedSnapshot } from '../../event-store/cache/eventRepository';
import { SILENT_SCHEDULE_RUN_EVENT_TYPE } from '../../matrix/protocol/silentScheduleRun';
import { hydrateCachedLongText } from '../../event-store/cache/attachmentRepository';

vi.mock('../../event-store/cache/eventRepository', async (original) => ({
  ...(await original<typeof import('../../event-store/cache/eventRepository')>()),
  loadThreadCachedSnapshot: vi.fn(() => new Promise(() => {})),
}));
vi.mock('../../event-store/cache/attachmentRepository', async (original) => ({
  ...(await original<typeof import('../../event-store/cache/attachmentRepository')>()),
  hydrateCachedLongText: vi.fn(async () => ({})),
}));
// Vitest 4's restoreAllMocks restores spies only; resetAllMocks clears the mocks' calls too.
afterEach(() => {
  vi.resetAllMocks();
  vi.restoreAllMocks();
});

const mountThreadSession = async ({
  mx,
  room,
  eventId,
}: {
  mx: ReturnType<typeof createClient>;
  room: Room;
  eventId?: string;
}) => {
  let renderer!: ReactTestRenderer;
  let paginateBack!: () => Promise<void>;
  const requestLatestPin = vi.fn();
  function Harness({ threadId }: { threadId: string }) {
    const route = { roomId: room.roomId, threadId, eventId };
    const session = useThreadSession(route);
    const timeline = useThreadTimelineState({
      onSyncGapRecovered: session.commands.confirmBackwardRecovery,
      room,
      threadId,
      threadInitialCacheHydrated: session.snapshot.open.initialCacheHydrated,
      threadInitialSdkLoaded: session.snapshot.open.sdkReady,
      threadFirstPaintHeld: session.snapshot.open.firstPaintHeld,
      timelineRevision: session.snapshot.timelineRevision,
    });
    const runtime = useMemo<ThreadOpenRuntime>(
      () => ({
        mx,
        room,
        sessionId: 'pending-storage',
        beginCacheWrite: () => vi.fn(),
        reconcile: vi.fn(async () => ({
          repaired: false,
          fetchedCount: 0,
          iterations: 0,
          aborted: false,
        })),
        seed: { waitForExistingOrQueued: () => undefined },
        render: {
          reset: timeline.resetThreadRenderState,
          append: timeline.setSupplementalThreadEvents,
          getEvents: timeline.getThreadRenderEvents,
        },
        viewport: {
          resetForOpen: () => undefined,
          resetAfterLeave: () => undefined,
          requestLatestPin,
        },
      }),
      [
        timeline.resetThreadRenderState,
        timeline.setSupplementalThreadEvents,
        timeline.getThreadRenderEvents,
      ]
    );
    useEffect(() => session.commands.startOpen(runtime), [session.commands, runtime, threadId]);
    const { pagination, bindRuntime } = useThreadPagination(session.commands, route);
    const { history } = session.snapshot;
    bindRuntime({
      mx,
      room,
      sessionId: runtime.sessionId,
      beginThreadCacheWrite: runtime.beginCacheWrite,
      thread: timeline.thread,
      threadEvents: timeline.ownThreadEvents,
      threadHasMoreCachedBack: history.hasMoreCachedBack,
      loadError: history.loadError,
      retryableLoadError: history.retryableLoadError,
      viewport: { begin: () => true, waitForQuiescence: async () => undefined, finish: () => {} },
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
    return (
      <div
        data-sdk-ready={session.snapshot.open.sdkReady}
        data-tail-loaded={session.snapshot.history.tailLoaded}
        data-backward-boundary-confirmed={session.snapshot.history.backwardBoundaryConfirmed}
        data-backward-token={timeline.threadBackwardPaginationToken}
        data-show-older={showOlder}
        data-load-error={session.snapshot.open.loadError}
        data-retryable-load-error={history.retryableLoadError}
      >
        {timeline.threadEvents.map((event) => (
          <span key={event.getId()}>{event.getContent().body}</span>
        ))}
      </div>
    );
  }
  await act(async () => {
    renderer = create(<Harness threadId="$root" />);
  });
  return {
    bodies: () => renderer.root.findAllByType('span').map((node) => node.children.join('')),
    sdkReady: () => renderer.root.findByType('div').props['data-sdk-ready'] === true,
    tailLoaded: () => renderer.root.findByType('div').props['data-tail-loaded'] === true,
    backwardBoundaryConfirmed: () =>
      renderer.root.findByType('div').props['data-backward-boundary-confirmed'] === true,
    backwardToken: () => renderer.root.findByType('div').props['data-backward-token'],
    hasLoadError: () => renderer.root.findByType('div').props['data-load-error'] === true,
    canRetryLoad: () => renderer.root.findByType('div').props['data-retryable-load-error'] === true,
    showsOlder: () => renderer.root.findByType('div').props['data-show-older'] === true,
    paginateBack: () => paginateBack(),
    requestLatestPin,
    switchTo: (threadId: string) => act(() => renderer.update(<Harness threadId={threadId} />)),
    unmount: () => act(() => renderer.unmount()),
  };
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
    const mx = createClient({ baseUrl: 'https://example.org', userId: '@reader:example.org' });
    const room = new Room('!room:example.org', mx, '@reader:example.org', {
      timelineSupport: true,
    });
    mx.store.storeRoom(room);
    vi.spyOn(mx, 'supportsThreads').mockReturnValue(true);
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
    const root = new MatrixEvent({
      ...message,
      event_id: '$root',
      origin_server_ts: 1,
      content: { body: 'Placeholder root', msgtype: 'm.text' },
      unsigned: {
        'm.relations': {
          'm.thread': { count: failed || drains || singlePage ? 2 : 1, latest_event: replyEvent },
        },
      },
    });
    const thread = room.createThread('$root', root, [], false);
    thread.initialEventsFetched = !failed && !drains && !singlePage;
    thread.replayEvents = null;
    const initialize = !thread.initialEventsFetched
      ? vi.spyOn(thread, 'initialize').mockRejectedValue(new Error('First page unavailable'))
      : undefined;
    const exhausted = thread.liveTimeline;
    thread.timelineSet.addEventsToTimeline([reply, root], true, false, exhausted, null);
    let finishConversion!: () => void;
    const conversion = new Promise<void>((resolve) => {
      finishConversion = resolve;
    });
    if (!failed) finishConversion();
    vi.spyOn(mx, 'createMessagesRequest').mockImplementation(async (_roomId, token) => {
      await conversion;
      return { chunk: [], start: `converted:${token}`, end: `converted:${token}` };
    });

    let finishDrain!: () => void;
    const drain = new Promise<void>((resolve) => {
      finishDrain = resolve;
    });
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
        view.requestLatestPin.mockClear();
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
        expect(view.requestLatestPin).not.toHaveBeenCalled();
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

it.each([
  ['same window', false],
  ['same window', true],
  ['replacement window', false],
] as const)(
  'exposes only a verified retry cursor after an initialized open fails (%s, forward gap: %s)',
  async (scenario, hasForwardGap) => {
    const support = Thread.hasServerSideSupport;
    Thread.hasServerSideSupport = FeatureSupport.Stable;
    const mx = createClient({ baseUrl: 'https://example.org', userId: '@reader:example.org' });
    const room = new Room('!room:example.org', mx, '@reader:example.org', {
      timelineSupport: true,
    });
    mx.store.storeRoom(room);
    vi.spyOn(mx, 'supportsThreads').mockReturnValue(true);
    vi.spyOn(mx, 'fetchRelations').mockResolvedValue({ chunk: [] });
    vi.mocked(loadThreadCachedSnapshot).mockResolvedValueOnce(undefined);
    const paginate = vi
      .spyOn(mx, 'paginateEventTimeline')
      .mockRejectedValueOnce(new Error('Offline'));
    const root = new MatrixEvent({
      event_id: '$root',
      room_id: room.roomId,
      sender: room.myUserId,
      type: 'm.room.message',
      origin_server_ts: 1,
      content: { body: 'Placeholder root', msgtype: 'm.text' },
      unsigned: { 'm.relations': { 'm.thread': { count: 0 } } },
    });
    const thread = room.createThread('$root', root, [], false);
    thread.initialEventsFetched = true;
    thread.replayEvents = null;
    const live = thread.liveTimeline;
    live.setPaginationToken('converted:older', Direction.Backward);
    if (hasForwardGap) live.setPaginationToken('newer', Direction.Forward);
    let finishConversion!: () => void;
    const conversion = new Promise<void>((resolve) => {
      finishConversion = resolve;
    });
    vi.spyOn(mx, 'createMessagesRequest').mockImplementation(async (_roomId, token) => {
      await conversion;
      return { chunk: [], start: `converted:${token}`, end: `converted:${token}` };
    });

    const view = await mountThreadSession({ mx, room });
    try {
      expect(paginate).toHaveBeenCalledExactlyOnceWith(live, { backwards: true });
      expect(view.hasLoadError()).toBe(true);
      expect(view.canRetryLoad()).toBe(true);
      expect(view.showsOlder()).toBe(true);
      expect(view.sdkReady()).toBe(false);

      if (scenario === 'replacement window') {
        await act(async () => room.resetLiveTimeline('limited-sync-back', 'limited-sync-forward'));
        expect(view.backwardToken()).toBe('limited-sync-back');
        expect(view.hasLoadError()).toBe(true);
        expect(view.canRetryLoad()).toBe(false);
        expect(view.showsOlder()).toBe(false);

        await act(async () => finishConversion());
        expect(view.backwardToken()).toBe('converted:limited-sync-back');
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
      expect(view.requestLatestPin).not.toHaveBeenCalled();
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
    const mx = createClient({ baseUrl: 'https://example.org', userId: '@reader:example.org' });
    const room = new Room('!room:example.org', mx, '@reader:example.org', {
      timelineSupport: true,
    });
    mx.store.storeRoom(room);
    vi.spyOn(mx, 'supportsThreads').mockReturnValue(true);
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
    const root = new MatrixEvent({
      ...message,
      event_id: '$root',
      origin_server_ts: 1,
      content: { msgtype: 'm.text', body: 'Placeholder root' },
      unsigned: { 'm.relations': { 'm.thread': { count: 2, latest_event: reply.event } } },
    });
    const thread = room.createThread('$root', root, [], false);
    thread.initialEventsFetched = initialized;
    // Leave SDK initialization in flight while the complete sync seed is already on screen.
    let initializedPage!: () => void;
    if (!initialized)
      vi.spyOn(thread, 'initialize').mockReturnValue(
        new Promise<void>((resolve) => {
          initializedPage = resolve;
        })
      );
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
      initializedPage?.();
      Thread.hasServerSideSupport = support;
    }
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
      let finishReplies!: () => void;
      const replyPage = new Promise<object>((resolve) => {
        finishReplies = () => resolve({ chunk: [...rawReplies].reverse(), next_batch: 'older' });
      });
      let finishHistory!: () => void;
      const historyPage = new Promise<object>((resolve) => {
        finishHistory = () => resolve({ chunk: [olderReply] });
      });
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
            ? replyPage
            : opts?.from === 'older'
              ? historyPage
              : new Promise(() => {})) as never);
      if (storage === 'missed')
        vi.mocked(loadThreadCachedSnapshot).mockResolvedValueOnce(undefined);

      view = await mountThreadSession({ mx, room });
      expect(view.bodies()).not.toContain('Reply 2');
      expect(view.tailLoaded()).toBe(false);
      await act(async () => finishReplies());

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
      await act(async () => finishHistory());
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
    let renderer!: ReactTestRenderer;
    let sdkReady = false;
    let cacheHydrated = false;
    function Harness() {
      const session = useThreadSession({
        roomId: room.roomId,
        threadId: '$root',
        eventId: mode !== 'root' ? '$reply' : undefined,
      });
      sdkReady = session.snapshot.open.sdkReady;
      cacheHydrated = session.snapshot.open.initialCacheHydrated;
      const timeline = useThreadTimelineState({
        room,
        threadId: '$root',
        threadInitialCacheHydrated: session.snapshot.open.initialCacheHydrated,
        threadInitialSdkLoaded: session.snapshot.open.sdkReady,
        threadFirstPaintHeld: session.snapshot.open.firstPaintHeld,
        timelineRevision: session.snapshot.timelineRevision,
      });
      const runtime = useMemo<ThreadOpenRuntime>(
        () => ({
          mx,
          room,
          sessionId: 'pending-storage',
          beginCacheWrite: () => persist,
          reconcile: vi.fn(async () => ({
            repaired: false,
            fetchedCount: 0,
            iterations: 0,
            aborted: false,
          })),
          seed: { waitForExistingOrQueued: () => undefined },
          render: {
            reset: timeline.resetThreadRenderState,
            append: timeline.setSupplementalThreadEvents,
            getEvents: timeline.getThreadRenderEvents,
          },
          viewport: {
            resetForOpen: () => undefined,
            resetAfterLeave: () => undefined,
            requestLatestPin: () => undefined,
          },
        }),
        [
          timeline.resetThreadRenderState,
          timeline.setSupplementalThreadEvents,
          timeline.getThreadRenderEvents,
        ]
      );
      useEffect(() => session.commands.startOpen(runtime), [session.commands, runtime]);
      return (
        <>
          {timeline.threadEvents.map((event) => (
            <span key={event.getId()}>{event.getContent().body}</span>
          ))}
        </>
      );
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
      expect(renderer.root.findAllByType('span').map((node) => node.children.join(''))).toContain(
        mode !== 'root' ? 'Fetched reply' : 'Root'
      );
    } finally {
      if (renderer) act(() => renderer.unmount());
      Thread.hasServerSideSupport = support;
    }
  }
);

describe('a first open without a thread model', () => {
  // Roots the client knows only from their cards: two replies each on the server, none here. As
  // notices they are no standalone roots, so the SDK bootstrap renders the relations fallback.
  const setup = () => {
    const mx = createClient({ baseUrl: 'https://example.org', userId: '@alice:example.org' });
    const room = new Room('!room:example.org', mx, '@alice:example.org', { timelineSupport: true });
    const makeRoot = (id: string) =>
      new MatrixEvent({
        event_id: id,
        room_id: room.roomId,
        sender: '@alice:example.org',
        type: 'm.room.message',
        origin_server_ts: 1,
        content: { body: `Root ${id}`, msgtype: 'm.notice' },
        unsigned: { 'm.relations': { 'm.thread': { count: 2 } } },
      });
    const roots = new Map(['$root', '$other'].map((id) => [id, makeRoot(id)]));
    vi.spyOn(room, 'findEventById').mockImplementation((id) => roots.get(id));
    vi.spyOn(mx, 'getEventTimeline').mockResolvedValue(room.getLiveTimeline());
    vi.mocked(loadThreadCachedSnapshot).mockResolvedValue(undefined);
    let answer!: () => void;
    const page = new Promise<object>((resolve) => {
      answer = () =>
        resolve({
          chunk: [3, 2].map((ts) => ({
            event_id: `$reply-${ts}`,
            room_id: room.roomId,
            sender: '@mindroom_dev:example.org',
            type: 'm.room.message',
            origin_server_ts: ts,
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
          })),
        });
    });
    vi.spyOn(mx, 'fetchRelations').mockImplementation(((
      _roomId: string,
      eventId: string,
      rel: RelationType | null
    ) =>
      rel === RelationType.Reference
        ? Promise.resolve({ chunk: [] })
        : eventId === '$root'
          ? page
          : new Promise(() => {})) as never);
    let finishSidecar!: () => void;
    vi.mocked(hydrateCachedLongText).mockReturnValue(
      new Promise((resolve) => {
        finishSidecar = () => resolve({});
      })
    );
    return { mx, room, answer, finishSidecar: () => finishSidecar() };
  };

  it('holds the paint until the relations page is in and its long reply has loaded', async () => {
    const { mx, room, answer, finishSidecar } = setup();
    const view = await mountThreadSession({ mx, room });
    try {
      expect(view.bodies()).toEqual([]);
      await act(async () => answer());
      expect(view.bodies()).toEqual([]);
      expect(vi.mocked(hydrateCachedLongText).mock.calls[0]?.[1].mxcUri).toBe(
        'mxc://example.org/long'
      );
      await act(async () => finishSidecar());
      expect(view.bodies()).toEqual(['Root $root', 'Reply 2', 'Reply 3']);
    } finally {
      await view.unmount();
    }
  });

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

  it('does not let the thread it left release the hold of the thread it switched to', async () => {
    const { mx, room, answer, finishSidecar } = setup();
    const view = await mountThreadSession({ mx, room });
    try {
      await act(async () => answer());
      expect(vi.mocked(hydrateCachedLongText)).toHaveBeenCalledTimes(1);
      expect(view.bodies()).toEqual([]);
      await view.switchTo('$other');
      await act(async () => finishSidecar());
      expect(view.bodies()).toEqual([]);
      // Its own cap lets it paint what it has.
      await act(() => new Promise((resolve) => setTimeout(resolve, 650)));
      expect(view.bodies()).toEqual(['Root $other']);
    } finally {
      await view.unmount();
    }
  });

  it('publishes nothing when the view unmounts while the long reply loads', async () => {
    const { mx, room, answer, finishSidecar } = setup();
    const errors = vi.spyOn(console, 'error');
    const view = await mountThreadSession({ mx, room });
    await act(async () => answer());
    expect(vi.mocked(hydrateCachedLongText)).toHaveBeenCalledTimes(1);
    expect(view.bodies()).toEqual([]);
    await view.unmount();
    await act(async () => finishSidecar());
    await act(() => new Promise((resolve) => setTimeout(resolve, 650)));
    expect(errors).not.toHaveBeenCalled();
  });
});
