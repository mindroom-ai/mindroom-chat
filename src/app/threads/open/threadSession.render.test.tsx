import { useEffect, useMemo } from 'react';
import { createClient, Direction, MatrixEvent, RelationType, Room } from 'matrix-js-sdk';
import { FeatureSupport, Thread } from 'matrix-js-sdk/lib/models/thread';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useThreadSession } from './useThreadSession';
import { useThreadTimelineState } from '../../timeline/useThreadTimelineState';
import { useRoomLiveRenderController } from '../../timeline/roomLiveRenderController';
import type { ThreadOpenRuntime } from './threadSessionTypes';
import { loadThreadCachedSnapshot } from '../../event-store/cache/eventRepository';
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
  function Harness({ threadId }: { threadId: string }) {
    const session = useThreadSession({ roomId: room.roomId, threadId, eventId });
    const timeline = useThreadTimelineState({
      room,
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
          requestLatestPin: () => undefined,
        },
      }),
      [
        timeline.resetThreadRenderState,
        timeline.setSupplementalThreadEvents,
        timeline.getThreadRenderEvents,
      ]
    );
    useEffect(() => session.commands.startOpen(runtime), [session.commands, runtime, threadId]);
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
    return (
      <div
        data-tail-loaded={session.snapshot.history.tailLoaded}
        data-highlight={
          target?.highlight && timeline.threadEventIndexMap.has(target.eventId) && target.eventId
        }
        data-history={timeline.ownThreadEvents.map((event) => event.getId()).join(' ')}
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
    history: () => renderer.root.findByType('div').props['data-history'] as string,
    highlight: () => renderer.root.findByType('div').props['data-highlight'] as string | undefined,
    tailLoaded: () => renderer.root.findByType('div').props['data-tail-loaded'] === true,
    switchTo: (threadId: string) => act(() => renderer.update(<Harness threadId={threadId} />)),
    unmount: () => act(() => renderer.unmount()),
  };
};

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
    vi.mocked(loadThreadCachedSnapshot).mockResolvedValue(undefined);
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
