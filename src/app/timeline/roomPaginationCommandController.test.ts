import React from 'react';
import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import {
  createClient,
  Room,
  MatrixEvent,
  type IRoomEvent,
  type MatrixClient,
  type EventTimeline,
} from 'matrix-js-sdk';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { Direction, RoomEvent } from 'matrix-js-sdk';
import { useRoomLiveRenderController } from './roomLiveRenderController';
import { createDefaultThreadFilterState } from '../event-store/threads/roomThreadOverviewModel';
import { createEnginePersistFacade } from '../event-store/engine/enginePersistFacade';
import {
  clearRoomCachedContent,
  deleteCacheStoreDb,
  loadCachedRoomEvent,
  loadCachedRoomPaginationToken,
  loadLatestCachedThreadEvents,
  resetCacheStoreForTesting,
  saveRoomEventsToCache,
  saveThreadEventsToCache,
} from '../event-store/cache/db';
import { useRoomPaginationCommandController } from './roomPaginationCommandController';
import { useTimelinePagination } from './timelinePaginationController';
import { getLinkedTimelines } from '../event-store/timeline/linkedTimelines';
import { getHistoryReplies } from '../event-store/timeline/classicHistoryReplies';
import {
  anchorTimelineWindow,
  captureTimelineRows,
  resolveTimelineWindow,
  type RecalibrateFilterOpts,
  type Timeline,
} from '../event-store/timeline/timelinePagination';
import * as roomUtils from '../matrix/room';
import { useLatestRef } from '../lib/hooks/useLatestRef';
import {
  canPageRoom,
  useRetryAfterPageWithoutRows,
  useRoomWindowPaginator,
} from './roomTimelinePaginationWindow';
import type { ItemRange } from './useVirtualPaginator';
import { getRoomRowEntries } from './roomTimelineClassicRows';
import {
  event,
  ids as timelineIds,
  mockMessages,
  reply,
  setup,
} from './test-utils/matrixSdkContextTimelineFixture';
import { deferred } from '../threads/open/test-utils/deferred';

const { loadRoomCachedPaginationSnapshotMock, hydrateCachedEventsMock, reconcileMock } = vi.hoisted(
  () => ({
    loadRoomCachedPaginationSnapshotMock: vi.fn(),
    hydrateCachedEventsMock: vi.fn(() => []),
    reconcileMock: vi.fn(),
  })
);

vi.mock('../event-store/cache/eventRepository', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../event-store/cache/eventRepository')>();
  return {
    ...actual,
    loadRoomCachedPaginationSnapshot: loadRoomCachedPaginationSnapshotMock,
  };
});

vi.mock('../event-store/cache/eventCacheEditUtils', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../event-store/cache/eventCacheEditUtils')>();
  return {
    ...actual,
    hydrateCachedEvents: hydrateCachedEventsMock,
    reconcileRelationEventsWithAggregation: reconcileMock,
  };
});

const makeRoomEvent = (eventId: string, threadRootId?: string) =>
  ({
    event: { event_id: eventId, origin_server_ts: 1 },
    getId: () => eventId,
    getSender: () => '@sender:server',
    getType: () => 'm.room.message',
    getContent: () => ({ msgtype: 'm.text', body: eventId }),
    getStateKey: () => undefined,
    getRelation: () => undefined,
    getServerAggregatedRelation: () => undefined,
    getTs: () => 1,
    isRedacted: () => false,
    isRedaction: () => false,
    threadRootId,
  }) as never;

const makeTimeline = (events: unknown[]) =>
  ({
    getEvents: () => events,
    getBackwardPaginationTokenForCache: () => 'before-token',
    getPaginationToken: (direction: Direction) =>
      direction === Direction.Backward ? 'before-token' : undefined,
    setPaginationToken: vi.fn(),
    getNeighbouringTimeline: () => null,
  }) as never;

const anchored = (
  linkedTimelines: EventTimeline[],
  start = 0,
  end = 1,
  live = false
): Timeline => ({
  linkedTimelines,
  window: anchorTimelineWindow(
    captureTimelineRows(linkedTimelines.flatMap((part) => part.getEvents())),
    { start, end },
    live
  ),
});

const shownIds = (timeline: Timeline, live = false) => {
  const rows = timeline.linkedTimelines.flatMap((part) => part.getEvents());
  const { start, end } = resolveTimelineWindow(timeline.window, rows, live, 50);
  return rows.slice(start, end).map((row) => row.getId());
};

const makePaginationRoom = (seed?: 'live' | 'detached') => {
  const userId = '@alice:example.org';
  const mx = createClient({ baseUrl: 'http://127.0.0.1:1', userId, timelineSupport: true });
  const room = new Room('!room:example.org', mx, userId, { timelineSupport: true });
  const message = (n: number) =>
    new MatrixEvent({
      event_id: `$${n}`,
      room_id: room.roomId,
      sender: userId,
      type: 'm.room.message',
      origin_server_ts: n,
      content: { msgtype: 'm.text', body: `${n}` },
    });
  const timelineSet = room.getUnfilteredTimelineSet();
  const live = timelineSet.getLiveTimeline();
  const first = seed === 'detached' ? timelineSet.addTimeline() : live;
  const loaded = message(3);
  if (seed) timelineSet.addEventsToTimeline([loaded], true, false, first, 'before');
  const initial = anchored([first], 0, 1, seed === 'live');
  const cacheHit = {
    status: 'cache-hit',
    events: [message(2), message(1)],
    beforeToken: null,
    hasMoreCachedBack: false,
  };
  return { mx, room, message, timelineSet, live, first, loaded, initial, cacheHit };
};

const roomFilters = (room: Room, classic = false): RecalibrateFilterOpts => ({
  room,
  threadId: undefined,
  ignoredUsersSet: new Set(),
  showHiddenEvents: false,
  hideMembershipEvents: false,
  hideNickAvatarEvents: false,
  showThreadRepliesInRoom: classic,
});

const deferCacheSnapshot = () => {
  const { promise, resolve } = deferred<unknown>();
  loadRoomCachedPaginationSnapshotMock.mockReturnValueOnce(promise);
  return resolve;
};

const expectCacheReadFrom = (earliestLoadedEvent: MatrixEvent) =>
  expect(loadRoomCachedPaginationSnapshotMock).toHaveBeenLastCalledWith(
    expect.objectContaining({ earliestLoadedEvent })
  );

type PaginationWindowProps = {
  timeline: Timeline;
  hasCachedBack: boolean;
  setTimeline: React.Dispatch<React.SetStateAction<Timeline>>;
  paginateRoom: (backwards: boolean) => Promise<void>;
};

const mountRoomPagination = async (
  mx: MatrixClient,
  room: Room,
  initial: Timeline,
  Window?: React.ComponentType<PaginationWindowProps>,
  filters?: RecalibrateFilterOpts,
  initialCachedBack = false
) => {
  const roomIdRef = { current: room.roomId };
  const roomPaginatingBackRef = { current: false };
  const filterOptsRef = { current: filters };
  const setRoomHasMoreCachedBack = vi.fn();
  const handleTimelinePagination = vi.fn<(backwards: boolean) => Promise<void>>();
  const persistRoomEventCache = vi.fn();
  const view = { timeline: initial };
  let show!: (next: Timeline) => void;
  let paginate!: (backwards: boolean) => Promise<void>;
  let renderer!: ReactTestRenderer;
  function Harness() {
    const [timeline, setTimeline] = React.useState(initial);
    const [hasCachedBack, setHasCachedBack] = React.useState(initialCachedBack);
    setRoomHasMoreCachedBack.mockImplementation(setHasCachedBack);
    view.timeline = timeline;
    show = setTimeline;
    const sdkPaginate = useTimelinePagination(mx, timeline, setTimeline, 50, filterOptsRef);
    handleTimelinePagination.mockImplementation(sdkPaginate);
    paginate = useRoomPaginationCommandController({
      alive: () => true,
      handleTimelinePagination,
      mx,
      beginRoomCacheWrite: () => persistRoomEventCache,
      recalibrateFilterOptsRef: filterOptsRef,
      room,
      roomIdRef,
      roomPaginatingBackRef,
      prefetchDepthRef: { current: 50 },
      sessionId: 'session',
      setRoomHasMoreCachedBack,
      setTimeline,
      timeline,
    });
    return Window
      ? React.createElement(Window, {
          timeline,
          hasCachedBack,
          setTimeline,
          paginateRoom: paginate,
        })
      : null;
  }
  await act(async () => {
    renderer = create(React.createElement(Harness));
  });
  return {
    view,
    show: (next: Timeline) => act(() => show(next)),
    paginate: (backwards: boolean) => paginate(backwards),
    unmount: async () => {
      await act(async () => renderer.unmount());
    },
    roomIdRef,
    roomPaginatingBackRef,
    setRoomHasMoreCachedBack,
    handleTimelinePagination,
    persistRoomEventCache,
  };
};

const makeSentinelWindow = (
  direction = Direction.Backward,
  filters?: RecalibrateFilterOpts,
  onDispatch?: (back: boolean, shown: readonly (string | undefined)[]) => void
) => {
  let reachEdge!: () => void;
  let shown: (string | undefined)[] = [];
  let bothInView = false;
  function Window({ timeline, hasCachedBack, setTimeline, paginateRoom }: PaginationWindowProps) {
    const { linkedTimelines } = timeline;
    const classic = filters?.showThreadRepliesInRoom;
    const liveLinked = !filters || linkedTimelines.includes(filters.room.getLiveTimeline());
    const rows = React.useMemo(
      () =>
        filters
          ? getRoomRowEntries(timeline.linkedTimelines, filters).renderableEventEntries.map(
              ({ event }) => event
            )
          : timeline.linkedTimelines.flatMap((tl) => tl.getEvents()),
      [timeline]
    );
    const rowsRef = useLatestRef(rows);
    const range = resolveTimelineWindow(timeline.window, rows, liveLinked, 50, classic);
    const back = direction === Direction.Backward;
    const isBackVisible = () =>
      (back || bothInView) &&
      (range.start > 0 || canPageRoom(linkedTimelines[0], Direction.Backward) || hasCachedBack);
    const isFrontVisible = () =>
      (!back || bothInView) &&
      (range.end < rows.length || canPageRoom(linkedTimelines.at(-1), Direction.Forward));
    const scroller = {
      scrollTop: 0,
      offsetHeight: 720,
      getBoundingClientRect: () => ({ top: 0, bottom: 720, height: 720 }),
      querySelector: (selector: string) => {
        const visible = selector.includes('data-paginator-anchor="B"')
          ? isBackVisible()
          : selector.includes('data-paginator-anchor="F"') && isFrontVisible();
        return visible ? { getBoundingClientRect: () => ({ top: 1, bottom: 2 }) } : null;
      },
    } as unknown as HTMLElement;
    const { paginator, settledRoomPage } = useRoomWindowPaginator({
      alive: () => true,
      roomRows: rows,
      anchorRows: captureTimelineRows(rows),
      timeline,
      liveTimelineLinked: liveLinked,
      classic,
      roomRowsRef: rowsRef,
      activeTimelineRange: range,
      activeRangeRef: useLatestRef(range),
      loadedRangeOfRef: React.useRef((next: ItemRange) => next),
      firstRoomTimelineRef: useLatestRef(linkedTimelines[0]),
      lastRoomTimelineRef: useLatestRef(linkedTimelines.at(-1)),
      scrollRef: useLatestRef(scroller as HTMLElement | null),
      setTimeline,
      paginateRoom: (back) => {
        onDispatch?.(back, shown);
        return paginateRoom(back);
      },
      suppressFocusPaginationRef: React.useRef(false),
      windowLimit: 50,
      getScrollElement: () => scroller,
      deferAutomaticPagination: () => back,
      readAhead: true,
    });
    useRetryAfterPageWithoutRows(settledRoomPage, rowsRef, paginator.retryPagination);
    reachEdge = paginator.retryPagination;
    shown = paginator.getItems().map((index) => rows[index]?.getId());
    return null;
  }
  return {
    Window,
    reachEdge: () => reachEdge(),
    showBothSentinels: () => {
      bothInView = true;
    },
    shown: () => shown,
  };
};

describe('useRoomPaginationCommandController', () => {
  it.each([
    { reason: 'the reader switches rooms', leftRoom: true },
    { reason: 'the target is retired', retainOnReset: false },
    { reason: 'live resets but retains the old timeline', retainOnReset: true },
    { reason: 'the reader jumps to a context', focus: true },
    { reason: 'limited sync relinks the displayed chain', renderedRelink: true },
    { reason: 'the SDK relinks before React renders it', renderedRelink: false },
    { reason: 'an older event invalidates the room-start proof', startKnown: true },
  ])('discards the cache read when $reason', async (change) => {
    const { mx, room, timelineSet, first, loaded, message, initial, cacheHit } =
      makePaginationRoom('live');
    const finish = deferCacheSnapshot();
    const page = await mountRoomPagination(mx, room, initial);
    onTestFinished(page.unmount);
    const { renderedRelink } = change;
    // In the SDK-only case the read starts after the reset, so live identity alone can't reject it.
    if (renderedRelink === false) room.resetLiveTimeline('new-live', 'old-forward');
    const work = page.paginate(true);
    expectCacheReadFrom(loaded);
    if (change.leftRoom) page.roomIdRef.current = '!other:example.org';
    if (change.retainOnReset !== undefined) {
      room.resetLiveTimeline('new-live', change.retainOnReset ? 'old-forward' : undefined);
      expect(timelineSet.getTimelines().includes(first)).toBe(change.retainOnReset);
    }
    if (change.focus) {
      const context = timelineSet.addTimeline();
      timelineSet.addEventsToTimeline([message(6)], true, false, context, 'before-focus');
      page.show({ ...initial, linkedTimelines: [context] });
    }
    const overlap = message(2);
    if (change.startKnown)
      timelineSet.addEventsToTimeline([overlap], true, false, first, 'advanced');
    let relinked: Timeline | undefined;
    if (renderedRelink !== undefined) {
      if (renderedRelink) room.resetLiveTimeline('new-live', 'old-forward');
      const live = room.getLiveTimeline();
      await room.addLiveEvents([message(5)], { addToState: false });
      const backfill = [message(4), loaded, ...(renderedRelink ? [overlap] : [])];
      timelineSet.addEventsToTimeline(backfill, true, false, live, 'advanced');
      const linkedTimelines = getLinkedTimelines(first);
      expect(linkedTimelines).toEqual([first, live]);
      expect(timelineSet.getTimelines()).toContain(first);
      relinked = anchored(linkedTimelines, 0, backfill.length + 1, true);
      if (renderedRelink) page.show(relinked);
    }

    const shown = page.view.timeline;
    const token = first.getPaginationToken(Direction.Backward);
    // Cache order can put a later live event in this page, even at the same millisecond.
    const incoming = change.retainOnReset
      ? new MatrixEvent({ ...overlap.event, origin_server_ts: loaded.getTs() })
      : undefined;
    finish(
      change.startKnown
        ? { status: 'start-known' }
        : incoming
          ? { ...cacheHit, events: [incoming, message(1)] }
          : cacheHit
    );
    await act(() => work);
    if (incoming) {
      await room.addLiveEvents([new MatrixEvent(incoming.event)], { addToState: false });
      expect(timelineSet.getTimelineForEvent(incoming.getId())).toBe(room.getLiveTimeline());
    }
    expect(room.findEventById('$1')).toBeUndefined();
    expect(first.getPaginationToken(Direction.Backward)).toBe(token);
    expect(page.view.timeline).toBe(shown);
    expect(page.setRoomHasMoreCachedBack).not.toHaveBeenCalled();
    expect(page.handleTimelinePagination).not.toHaveBeenCalled();
    expect(page.roomPaginatingBackRef.current).toBe(false);

    if (relinked) {
      if (!renderedRelink) page.show(relinked);
      const events = renderedRelink ? [message(1)] : cacheHit.events;
      loadRoomCachedPaginationSnapshotMock.mockResolvedValueOnce({ ...cacheHit, events });
      await act(() => page.paginate(true));
      expectCacheReadFrom(renderedRelink ? overlap : loaded);
      expect(page.view.timeline.linkedTimelines.flatMap(timelineIds)).toEqual([
        '$1',
        '$2',
        '$3',
        '$4',
        '$5',
      ]);
      expect(shownIds(page.view.timeline, true)).toEqual(
        renderedRelink ? ['$2', '$3', '$4', '$5'] : ['$3', '$4', '$5']
      );
      expect(first.getPaginationToken(Direction.Backward)).toBeNull();
      expect(page.setRoomHasMoreCachedBack).toHaveBeenCalledExactlyOnceWith(false);
    }
  });

  it.each([
    ['a live tail append', 'live', ['$1', '$2', '$3', '$4']],
    ['an unrelated live reset', 'detached', ['$1', '$2', '$3']],
  ] as const)('keeps the reader anchored through %s', async (_, seed, ids) => {
    const { mx, room, message, timelineSet, first, loaded, initial, cacheHit } =
      makePaginationRoom(seed);
    const finish = deferCacheSnapshot();
    const page = await mountRoomPagination(mx, room, initial);
    onTestFinished(page.unmount);
    const work = page.paginate(true);
    expectCacheReadFrom(loaded);
    if (seed === 'detached') {
      room.resetLiveTimeline('new-live', 'old-forward');
      expect(timelineSet.getTimelines()).toContain(first);
    } else {
      await room.addLiveEvents([message(4)], { addToState: false });
    }
    finish(cacheHit);
    await act(() => work);
    expect(shownIds(page.view.timeline, seed === 'live')).toEqual(ids.slice(2));
    expect(timelineIds(first)).toEqual(ids);
    expect(page.setRoomHasMoreCachedBack).toHaveBeenCalledExactlyOnceWith(false);
  });

  it.each([
    { window: 'old view', moved: false },
    { window: 'new live view', moved: true },
  ])('settles a page when live resets during decryption ($window)', async ({ moved }) => {
    const { mx, room, message, timelineSet, first, loaded, initial, cacheHit } =
      makePaginationRoom('live');
    const finish = deferCacheSnapshot();
    const page = await mountRoomPagination(mx, room, initial);
    onTestFinished(page.unmount);
    const pending = deferred<void>();
    vi.spyOn(room, 'hasEncryptionStateEvent').mockReturnValue(true);
    const decrypt = vi
      .spyOn(roomUtils, 'decryptAllTimelineEvent')
      .mockReturnValueOnce(pending.promise);
    onTestFinished(() => decrypt.mockRestore());
    const work = page.paginate(true);
    expectCacheReadFrom(loaded);
    await act(async () => finish(cacheHit));
    expect(decrypt).toHaveBeenCalledExactlyOnceWith(mx, first);
    expect(timelineIds(first)).toEqual(['$1', '$2', '$3']);
    expect(page.view.timeline).toBe(initial);

    room.resetLiveTimeline('new-live', 'old-forward');
    expect(timelineSet.getTimelines()).toContain(first);
    if (moved) {
      const live = room.getLiveTimeline();
      timelineSet.addEventsToTimeline([message(4)], true, false, live, 'new-live');
      page.show({ ...initial, linkedTimelines: [live] });
    }
    const shown = page.view.timeline;
    await act(() => {
      pending.resolve();
      return work;
    });
    if (moved) {
      expect(page.view.timeline).toBe(shown);
      expect(page.setRoomHasMoreCachedBack).not.toHaveBeenCalled();
    } else {
      expect(shownIds(page.view.timeline)).toEqual(['$3']);
      expect(page.setRoomHasMoreCachedBack).toHaveBeenCalledExactlyOnceWith(false);
    }
  });

  it('keeps a prepended Classic reply with its SDK timeline after a context jump', async () => {
    const { mx, room, message, timelineSet, first, initial, cacheHit } = makePaginationRoom('live');
    const root = message(1).event;
    const reply = {
      ...message(2).event,
      event_id: '$reply',
      content: {
        msgtype: 'm.text',
        body: 'Reply',
        'm.relates_to': { rel_type: 'm.thread', event_id: '$1' },
      },
    };
    await saveThreadEventsToCache('session', room.roomId, '$1', [reply], root);
    onTestFinished(() => deleteCacheStoreDb('session'));
    const page = await mountRoomPagination(mx, room, initial, undefined, roomFilters(room, true));
    onTestFinished(page.unmount);
    const finish = deferCacheSnapshot();
    const pending = deferred<void>();
    const encrypted = vi.spyOn(room, 'hasEncryptionStateEvent').mockReturnValue(true);
    const decrypt = vi
      .spyOn(roomUtils, 'decryptAllTimelineEvent')
      .mockReturnValueOnce(pending.promise);
    onTestFinished(() => {
      encrypted.mockRestore();
      decrypt.mockRestore();
    });
    const work = page.paginate(true);
    await act(async () => finish({ ...cacheHit, cachedPage: { events: [root] } }));
    expect(decrypt).toHaveBeenCalledExactlyOnceWith(mx, first);
    expect(timelineIds(first)).toEqual(['$1', '$2', '$3']);

    const context = timelineSet.addTimeline();
    timelineSet.addEventsToTimeline([message(6)], true, false, context, 'before-context');
    const focused = { ...initial, linkedTimelines: [context] };
    page.show(focused);
    await act(() => {
      pending.resolve();
      return work;
    });
    expect(page.view.timeline).toBe(focused);
    expect(page.setRoomHasMoreCachedBack).not.toHaveBeenCalled();

    page.show(initial);
    expect(timelineSet.getTimelines()).toContain(first);
    expect(getHistoryReplies(page.view.timeline.linkedTimelines).map((e) => e.getId())).toEqual([
      '$reply',
    ]);
  });

  it.each([
    { source: 'cache', older: '$older', ts: 900, token: 'cached-before', classic: true },
    { source: 'cache', older: '$z', ts: 1000, token: 'back', classic: true },
    { source: 'server', older: '$older', ts: 900, token: 'server-before', classic: true },
    { source: 'cache', older: '$z', ts: 1000, token: 'back', classic: false },
  ])('pages a detached time jump through $source ($older, Classic: $classic)', async (fixture) => {
    const { source, older, ts, token, classic } = fixture;
    const { mx, room, open } = await setup([event('$live', 5000)]);
    const root = event('$old1', 1000);
    const target = event('$target', 2000);
    const first = (await open(target, [root], [event('$after', 3000)]))!;
    const initial = anchored([first], 1, 3);
    const olderEvent = event(older, ts);
    const boundary = reply('$reply', 1000);
    const { request, queuePage } = mockMessages(mx);
    onTestFinished(() => deleteCacheStoreDb('session'));
    await saveThreadEventsToCache(
      'session',
      room.roomId,
      '$old1',
      [boundary.event, reply('$outside', 1001).event],
      root.event
    );
    if (source === 'cache') {
      await saveRoomEventsToCache('session', room.roomId, [olderEvent.event], 'cached-before');
    } else {
      queuePage('back', token, [olderEvent]);
    }
    const { loadRoomCachedPaginationSnapshot } = await vi.importActual<
      typeof import('../event-store/cache/eventRepository')
    >('../event-store/cache/eventRepository');
    loadRoomCachedPaginationSnapshotMock.mockImplementationOnce(loadRoomCachedPaginationSnapshot);
    const filters = roomFilters(room, classic);
    const page = await mountRoomPagination(mx, room, initial, undefined, filters);
    onTestFinished(page.unmount);
    const rows = () =>
      getRoomRowEntries(page.view.timeline.linkedTimelines, filters).renderableEventEntries.map(
        ({ event: row }) => row
      );

    // A historical event open has no latest-room hydration and the SDK does not hold the reply.
    expect(rows().map((row) => row.getId())).toEqual(['$old1', '$target', '$after']);
    await act(() => page.paginate(true));

    expect(first.getPaginationToken(Direction.Backward)).toBe(token);
    expect(request).toHaveBeenCalledTimes(source === 'server' ? 1 : 0);
    expect(page.view.timeline.window).toBe(initial.window);
    const expected = [
      ...(classic && ts === 1000 ? ['$reply'] : []),
      older,
      '$old1',
      ...(classic && ts < 1000 ? ['$reply'] : []),
      '$target',
      '$after',
    ];
    expect(rows().map((row) => row.getId())).toEqual(expected);

    if (classic && older === '$z') {
      // The suffix-only page leaves the server cursor available for the next request.
      vi.spyOn(mx, 'supportsThreads').mockReturnValue(true);
      const thread = room.createThread('$old1', root, [], false);
      thread.timelineSet.addEventsToTimeline([boundary], true, false, thread.liveTimeline);
      queuePage('back', 'older-before', [event('$earliest', 800)]);
      loadRoomCachedPaginationSnapshotMock.mockImplementationOnce(loadRoomCachedPaginationSnapshot);
      await act(() => page.paginate(true));
      expect(first.getPaginationToken(Direction.Backward)).toBe('older-before');
      expect(rows().map((row) => row.getId())).toEqual(['$earliest', ...expected]);
      expect(rows().find((row) => row.getId() === '$reply')).toBe(boundary);
    }
  });

  it.each([false, true])(
    'retries older history when a permalink keeps showing the former live timeline (linked: %s)',
    async (linked) => {
      const { mx, room, message, timelineSet, first, loaded, initial, cacheHit } =
        makePaginationRoom('live');
      loadRoomCachedPaginationSnapshotMock.mockClear();
      const finish = deferCacheSnapshot();
      loadRoomCachedPaginationSnapshotMock.mockResolvedValueOnce(cacheHit);
      const { Window, reachEdge } = makeSentinelWindow();
      const page = await mountRoomPagination(mx, room, initial, Window);
      onTestFinished(page.unmount);

      act(reachEdge);
      room.resetLiveTimeline('new-live', 'old-forward');
      await room.addLiveEvents([message(4)], { addToState: false });
      expect(first.getPaginationToken(Direction.Backward)).toBe('before');
      const live = room.getLiveTimeline();
      if (linked) {
        timelineSet.addEventsToTimeline([loaded], true, false, live, 'linked');
      }
      expect(getLinkedTimelines(first)).toEqual(linked ? [first, live] : [first]);
      expect(page.view.timeline).toBe(initial);
      await act(async () => finish({ ...cacheHit, events: [message(0)] }));

      expect(room.findEventById('$0')).toBeUndefined();
      expect(timelineIds(first)).toEqual(['$1', '$2', '$3']);
      expect(shownIds(page.view.timeline)).toEqual(['$3']);
      expect(loadRoomCachedPaginationSnapshotMock).toHaveBeenCalledTimes(2);
    }
  );

  it('recovers the tokenless live edge when an old forward page links it after a jump to latest', async () => {
    const { mx, room, message, timelineSet, live } = makePaginationRoom();
    mx.store.storeRoom(room);
    const older = timelineSet.addTimeline();
    const latest = message(3);
    timelineSet.addEventsToTimeline([message(1)], true, false, older, 'older');
    older.setPaginationToken('forward', Direction.Forward);
    timelineSet.addEventsToTimeline([latest], true, false, live, 'before-live');
    const fetch = vi.spyOn(mx, 'createMessagesRequest').mockResolvedValue({
      start: 'forward',
      end: 'end',
      chunk: [message(2).event as IRoomEvent, latest.event as IRoomEvent],
    });
    loadRoomCachedPaginationSnapshotMock.mockClear().mockResolvedValue({ status: 'cache-miss' });
    const finishSnapshot = deferCacheSnapshot();
    const { Window, reachEdge } = makeSentinelWindow();
    const { view, show, paginate, unmount, setRoomHasMoreCachedBack, persistRoomEventCache } =
      await mountRoomPagination(mx, room, anchored([older]), Window);
    try {
      const forward = paginate(false);
      const liveWindow = anchored([live], 0, 1, true);
      show(liveWindow);
      act(() => reachEdge());
      await act(() => forward);
      expect(getLinkedTimelines(live)).toHaveLength(2);
      expect(live.getPaginationToken(Direction.Backward)).toBeNull();
      expect(view.timeline).toBe(liveWindow);

      await act(async () => {
        finishSnapshot({
          status: 'cache-hit',
          events: [message(0)],
          beforeToken: null,
          hasMoreCachedBack: false,
        });
      });
      expect(room.findEventById('$0')).toBeUndefined();

      // The page settle retries via the mounted sentinel, without a direct pagination command.
      expect(shownIds(view.timeline, true)).toEqual(['$3']);
      expect(view.timeline.linkedTimelines).toEqual([older, live]);
      act(() => reachEdge());
      expect(shownIds(view.timeline, true)).toEqual(['$1', '$2', '$3']);
      expect(view.timeline.linkedTimelines.flatMap(timelineIds)).toEqual(['$1', '$2', '$3']);
      expect(loadRoomCachedPaginationSnapshotMock).toHaveBeenCalledTimes(1);
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(setRoomHasMoreCachedBack).not.toHaveBeenCalled();
      expect(persistRoomEventCache).not.toHaveBeenCalled();
      expect(older.getPaginationToken(Direction.Backward)).toBe('older');
    } finally {
      await unmount();
    }
  });

  it.each(['back', 'front'])(
    'can page at the %s after a live back page links an older context',
    async (edge) => {
      const { mx, room, message, timelineSet, live } = makePaginationRoom();
      mx.store.storeRoom(room);
      const older = timelineSet.addTimeline();
      const overlap = message(5);
      timelineSet.addEventsToTimeline(
        [overlap, message(4), message(3), message(2)],
        true,
        false,
        older,
        'older'
      );
      older.setPaginationToken('forward', Direction.Forward);
      timelineSet.addEventsToTimeline([message(7)], true, false, live, 'before-live');
      const reply = deferred<Awaited<ReturnType<MatrixClient['createMessagesRequest']>>>();
      const fetch = vi
        .spyOn(mx, 'createMessagesRequest')
        .mockReturnValueOnce(reply.promise)
        .mockResolvedValueOnce({
          start: 'older',
          end: 'more',
          chunk: [message(1).event as IRoomEvent],
        });
      loadRoomCachedPaginationSnapshotMock.mockResolvedValue({ status: 'cache-miss' });
      const back = edge === 'back';
      const { Window, reachEdge } = makeSentinelWindow(Direction.Forward);
      const { view, show, paginate, unmount } = await mountRoomPagination(
        mx,
        room,
        anchored([live]),
        back ? undefined : Window
      );
      try {
        let pending!: Promise<void>;
        await act(async () => {
          pending = paginate(true);
        });
        expect(fetch).toHaveBeenCalledTimes(1);
        const focused = back ? anchored([older], 0, 2) : anchored([older], 2, 4);
        show(focused);
        await act(async () => {
          reply.resolve({
            start: 'before-live',
            end: 'middle',
            chunk: [message(6).event as IRoomEvent, overlap.event as IRoomEvent],
          });
          await pending;
        });
        expect(view.timeline).toBe(focused);
        expect(older.getPaginationToken(Direction.Forward)).toBeNull();
        expect(canPageRoom(older, back ? Direction.Backward : Direction.Forward)).toBe(true);

        // At the back, the front is still outside the window. One request must fetch older rows.
        if (back) await act(() => paginate(true));
        else await act(async () => reachEdge());
        expect(view.timeline.linkedTimelines).toEqual([older, live]);
        expect(shownIds(view.timeline, true)).toEqual(
          back ? ['$2', '$3'] : ['$4', '$5', '$6', '$7']
        );
        expect(view.timeline.linkedTimelines.flatMap(timelineIds)).toEqual(
          back ? ['$1', '$2', '$3', '$4', '$5', '$6', '$7'] : ['$2', '$3', '$4', '$5', '$6', '$7']
        );
        expect(fetch).toHaveBeenCalledTimes(back ? 2 : 1);
      } finally {
        await unmount();
      }
    }
  );

  it('shows a detached forward page before asking a still-visible back sentinel', async () => {
    const { mx, room, message, first, initial } = makePaginationRoom('detached');
    first.setPaginationToken('after', Direction.Forward);
    const filters = roomFilters(room);
    loadRoomCachedPaginationSnapshotMock.mockResolvedValue({ status: 'cache-miss' });
    const forward = deferred<Awaited<ReturnType<MatrixClient['createMessagesRequest']>>>();
    const shownAtBack: (readonly (string | undefined)[])[] = [];
    const { Window, reachEdge, showBothSentinels, shown } = makeSentinelWindow(
      Direction.Forward,
      filters,
      (back, visible) => {
        if (back) shownAtBack.push(visible);
      }
    );
    const fetch = vi
      .spyOn(mx, 'createMessagesRequest')
      .mockReturnValueOnce(forward.promise)
      .mockRejectedValue(new Error('offline'));
    const page = await mountRoomPagination(mx, room, initial, Window, filters);
    onTestFinished(page.unmount);
    act(reachEdge);
    expect(fetch).toHaveBeenCalledTimes(1);
    showBothSentinels();

    await act(async () => {
      forward.resolve({ start: 'after', end: 'more', chunk: [message(4).event as IRoomEvent] });
    });

    expect(shown()).toEqual(['$3', '$4']);
    expect(shownAtBack[0]).toEqual(['$3', '$4']);
    expect(page.view.timeline.window.followEnd).toBe(false);
    expect(fetch.mock.calls.map(([, , , direction]) => direction)).toEqual([
      Direction.Forward,
      Direction.Backward,
    ]);
  });

  it('does not retry a forward page after the reader opens an unrelated context', async () => {
    const { mx, room, timelineSet, first, initial, message } = makePaginationRoom('detached');
    first.setPaginationToken('after', Direction.Forward);
    const filters = roomFilters(room);
    const forward = deferred<Awaited<ReturnType<MatrixClient['createMessagesRequest']>>>();
    const fetch = vi
      .spyOn(mx, 'createMessagesRequest')
      .mockReturnValueOnce(forward.promise)
      .mockRejectedValue(new Error('offline'));
    const { Window, reachEdge, shown } = makeSentinelWindow(Direction.Forward, filters);
    const page = await mountRoomPagination(mx, room, initial, Window, filters);
    onTestFinished(page.unmount);
    act(reachEdge);
    expect(fetch).toHaveBeenCalledTimes(1);

    const context = timelineSet.addTimeline();
    timelineSet.addEventsToTimeline([message(10)], true, false, context, 'before-context');
    page.show(anchored([context]));
    // Give the new context a visible forward sentinel without firing the observer.
    context.setPaginationToken('after-context', Direction.Forward);
    await act(async () => forward.resolve({ start: 'after', end: 'more', chunk: [] }));

    expect(first.getPaginationToken(Direction.Forward)).not.toBe('after');
    expect(shown()).toEqual(['$10']);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it.each(['more', 'after'])(
    'shows a reply-only Classic forward page (next token: %s)',
    async (end) => {
      const { mx, room, message, first, initial } = makePaginationRoom('detached');
      vi.spyOn(mx, 'supportsThreads').mockReturnValue(true);
      first.setPaginationToken('after', Direction.Forward);
      const filters = roomFilters(room, true);
      const reply = {
        ...(message(4).event as IRoomEvent),
        content: {
          msgtype: 'm.text',
          body: 'Reply',
          'm.relates_to': { rel_type: 'm.thread', event_id: '$3' },
        },
      };
      const fetch = vi
        .spyOn(mx, 'createMessagesRequest')
        .mockResolvedValueOnce({ start: 'after', end, chunk: [reply] })
        .mockResolvedValueOnce({ start: end, end, chunk: [reply] })
        .mockRejectedValue(new Error('offline'));
      const { Window, reachEdge, shown } = makeSentinelWindow(Direction.Forward, filters);
      const page = await mountRoomPagination(
        mx,
        room,
        {
          ...initial,
          window: { ...initial.window, classic: true },
        },
        Window,
        filters
      );
      onTestFinished(page.unmount);
      expect(shown()).toEqual(['$3']);

      await act(async () => reachEdge());

      expect(timelineIds(first)).toEqual(['$3']);
      expect(getHistoryReplies([first]).map((event) => event.getId())).toEqual(['$4']);
      expect(shown()).toEqual(['$3', '$4']);
      expect(fetch).toHaveBeenCalledTimes(2);
    }
  );

  it('shares one server page when the backward cache read rejects', async () => {
    const { mx, room, first, loaded, message, initial } = makePaginationRoom('live');
    const snapshot = deferred<unknown>();
    loadRoomCachedPaginationSnapshotMock.mockClear().mockReturnValueOnce(snapshot.promise);
    const fetch = vi.spyOn(mx, 'createMessagesRequest').mockResolvedValue({
      start: 'before',
      end: 'older',
      chunk: [message(2).event as IRoomEvent],
    });
    const page = await mountRoomPagination(mx, room, initial, undefined, roomFilters(room));
    onTestFinished(page.unmount);

    const work = page.paginate(true);
    const joined = page.paginate(true);
    const settled = Promise.allSettled([work, joined]);
    expect(joined).toBe(work);
    expect(loadRoomCachedPaginationSnapshotMock).toHaveBeenCalledTimes(1);
    expectCacheReadFrom(loaded);
    expect(page.roomPaginatingBackRef.current).toBe(true);
    expect(fetch).not.toHaveBeenCalled();

    await act(async () => {
      snapshot.reject(new Error('IndexedDB blocked'));
      expect(await settled).toEqual([
        { status: 'fulfilled', value: undefined },
        { status: 'fulfilled', value: undefined },
      ]);
    });
    expect(fetch).toHaveBeenCalledExactlyOnceWith(
      room.roomId,
      'before',
      50,
      Direction.Backward,
      undefined
    );
    expect(timelineIds(first)).toEqual(['$2', '$3']);
    expect(first.getPaginationToken(Direction.Backward)).toBe('older');
    expect(page.roomPaginatingBackRef.current).toBe(false);

    loadRoomCachedPaginationSnapshotMock.mockResolvedValueOnce({ status: 'start-known' });
    await act(() => page.paginate(true));
    expect(loadRoomCachedPaginationSnapshotMock).toHaveBeenCalledTimes(2);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('keeps the tokenless cache sentinel available for a later scroll without spinning', async () => {
    const { mx, room, first, initial, cacheHit } = makePaginationRoom('live');
    first.setPaginationToken(null, Direction.Backward);
    const snapshot = deferred<unknown>();
    loadRoomCachedPaginationSnapshotMock
      .mockClear()
      .mockReturnValueOnce(snapshot.promise)
      .mockRejectedValueOnce(new Error('IndexedDB blocked'))
      .mockResolvedValueOnce(cacheHit);
    const fetch = vi.spyOn(mx, 'createMessagesRequest');
    const { Window, reachEdge } = makeSentinelWindow();
    const page = await mountRoomPagination(mx, room, initial, Window, undefined, true);
    onTestFinished(page.unmount);

    act(() => {
      reachEdge();
      reachEdge();
    });
    expect(loadRoomCachedPaginationSnapshotMock).toHaveBeenCalledTimes(1);
    await act(async () => snapshot.reject(new Error('IndexedDB blocked')));
    // One recheck is allowed for a joined scroll, but another failed read cannot loop.
    expect(loadRoomCachedPaginationSnapshotMock).toHaveBeenCalledTimes(2);
    expect(timelineIds(first)).toEqual(['$3']);
    expect(page.setRoomHasMoreCachedBack).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();

    await act(async () => reachEdge());
    expect(loadRoomCachedPaginationSnapshotMock).toHaveBeenCalledTimes(3);
    expect(timelineIds(first)).toEqual(['$1', '$2', '$3']);
    expect(page.setRoomHasMoreCachedBack).toHaveBeenCalledExactlyOnceWith(false);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('does not fetch after a failed cache read for a stale SDK chain', async () => {
    const { mx, room, first, loaded, initial } = makePaginationRoom('live');
    const snapshot = deferred<unknown>();
    loadRoomCachedPaginationSnapshotMock.mockReturnValueOnce(snapshot.promise);
    const fetch = vi.spyOn(mx, 'createMessagesRequest');
    const page = await mountRoomPagination(mx, room, initial, undefined, roomFilters(room));
    onTestFinished(page.unmount);

    const work = page.paginate(true);
    expectCacheReadFrom(loaded);
    room.resetLiveTimeline('new-live', 'old-forward');
    expect(room.getUnfilteredTimelineSet().getTimelines()).toContain(first);
    await act(() => {
      snapshot.reject(new Error('IndexedDB blocked'));
      return work;
    });

    expect(fetch).not.toHaveBeenCalled();
    expect(first.getPaginationToken(Direction.Backward)).toBe('before');
    expect(page.setRoomHasMoreCachedBack).not.toHaveBeenCalled();
    expect(page.roomPaginatingBackRef.current).toBe(false);
  });

  it('clears joined backward pagination after the page handler rejects', async () => {
    const { mx, room, initial } = makePaginationRoom('live');
    loadRoomCachedPaginationSnapshotMock
      .mockClear()
      .mockResolvedValueOnce({ status: 'cache-miss' });
    const page = await mountRoomPagination(mx, room, initial);
    onTestFinished(page.unmount);
    const error = new Error('page failed');
    page.handleTimelinePagination.mockRejectedValueOnce(error);

    const work = page.paginate(true);
    const joined = page.paginate(true);
    expect(joined).toBe(work);
    await act(async () => {
      await expect(work).rejects.toBe(error);
    });
    expect(page.handleTimelinePagination).toHaveBeenCalledExactlyOnceWith(true);
    expect(page.roomPaginatingBackRef.current).toBe(false);

    loadRoomCachedPaginationSnapshotMock.mockResolvedValueOnce({ status: 'start-known' });
    await act(() => page.paginate(true));
    expect(loadRoomCachedPaginationSnapshotMock).toHaveBeenCalledTimes(2);
  });

  it('retries the same cursor after a Matrix page request rejects', async () => {
    const { mx, room, first, message, initial } = makePaginationRoom('live');
    loadRoomCachedPaginationSnapshotMock.mockResolvedValue({ status: 'cache-miss' });
    const request = deferred<Awaited<ReturnType<MatrixClient['createMessagesRequest']>>>();
    const fetch = vi
      .spyOn(mx, 'createMessagesRequest')
      .mockReturnValueOnce(request.promise)
      .mockResolvedValueOnce({
        start: 'before',
        end: 'older',
        chunk: [message(2).event as IRoomEvent],
      });
    const page = await mountRoomPagination(mx, room, initial, undefined, roomFilters(room));
    onTestFinished(page.unmount);

    let work!: Promise<void>;
    await act(async () => {
      work = page.paginate(true);
      expect(page.paginate(true)).toBe(work);
    });
    expect(fetch).toHaveBeenCalledTimes(1);
    await act(() => {
      request.reject(new Error('offline'));
      return work;
    });
    expect(page.roomPaginatingBackRef.current).toBe(false);
    expect(timelineIds(first)).toEqual(['$3']);
    expect(first.getPaginationToken(Direction.Backward)).toBe('before');

    await act(() => page.paginate(true));
    expect(fetch.mock.calls.map(([, cursor]) => cursor)).toEqual(['before', 'before']);
    expect(timelineIds(first)).toEqual(['$2', '$3']);
    expect(first.getPaginationToken(Direction.Backward)).toBe('older');
  });

  it('uses a bounded interactive cache page size when the preload target is large', async () => {
    const loaded = makeRoomEvent('$loaded');
    const timeline = makeTimeline([loaded]);
    const initialTimeline: Timeline = anchored([timeline]);
    let callback: ((backwards: boolean) => Promise<void>) | undefined;
    let renderer: ReactTestRenderer | undefined;

    loadRoomCachedPaginationSnapshotMock.mockResolvedValue({
      status: 'start-known',
    });

    const room = {
      roomId: '!room:server',
      getUnfilteredTimelineSet: () => ({
        getTimelines: () => [timeline],
        getLiveTimeline: () => timeline,
      }),
      partitionThreadedEvents: vi.fn((events) => [events, [], []]),
      addEventsToTimeline: vi.fn(),
      processThreadRoots: vi.fn(),
      hasEncryptionStateEvent: () => false,
      relations: {},
    } as never;
    const mx = {
      getEventMapper: () => (rawEvent: unknown) => rawEvent,
      processAggregatedTimelineEvents: vi.fn(),
    } as never;

    function Harness() {
      callback = useRoomPaginationCommandController({
        alive: () => true,
        handleTimelinePagination: vi.fn(),
        mx,
        beginRoomCacheWrite: () => vi.fn(),
        recalibrateFilterOptsRef: {
          current: {
            room,
            threadId: undefined,
            ignoredUsersSet: new Set(),
            showHiddenEvents: false,
            hideMembershipEvents: false,
            hideNickAvatarEvents: false,
            showThreadRepliesInRoom: true,
          },
        },
        room,
        roomIdRef: { current: '!room:server' },
        roomPaginatingBackRef: { current: false },
        prefetchDepthRef: { current: 10000 },
        sessionId: 'session',
        setRoomHasMoreCachedBack: vi.fn(),
        setTimeline: vi.fn(),
        threadId: undefined,
        threadIdRef: { current: undefined },
        timeline: initialTimeline,
      });
      return null;
    }

    await act(async () => {
      renderer = create(React.createElement(Harness));
    });

    await act(async () => {
      await callback?.(true);
    });

    renderer?.unmount();

    expect(loadRoomCachedPaginationSnapshotMock).toHaveBeenCalledWith(
      expect.objectContaining({ limit: 200 })
    );
  });

  it('prepends a known off-timeline root from cache and leaves the classic window to the classic rows', async () => {
    const root = makeRoomEvent('$root');
    const reply = makeRoomEvent('$reply', '$root');
    const older = makeRoomEvent('$older');
    const timelineEvents: unknown[] = [root, reply];
    const timeline = makeTimeline(timelineEvents);
    const initialTimeline = anchored([timeline], 0, 2);
    let callback: ((backwards: boolean) => Promise<void>) | undefined;
    let recalibratedTimeline: Timeline | undefined;
    let renderer: ReactTestRenderer | undefined;

    loadRoomCachedPaginationSnapshotMock.mockResolvedValue({
      status: 'cache-hit',
      events: [older],
      beforeToken: 'older-before-token',
      hasMoreCachedBack: true,
    });

    const room = {
      roomId: '!room:server',
      eventShouldLiveIn: () => ({ shouldLiveInRoom: true, shouldLiveInThread: false }),
      findEventById: (id: string) => (id === '$older' ? older : undefined),
      getUnfilteredTimelineSet: () => ({
        getTimelines: () => [timeline],
        getLiveTimeline: () => timeline,
        findEventById: () => undefined,
      }),
      partitionThreadedEvents: vi.fn((events) => [events, [], []]),
      addEventsToTimeline: vi.fn((events) => {
        timelineEvents.unshift(...events);
      }),
      processThreadRoots: vi.fn(),
      hasEncryptionStateEvent: () => false,
      relations: {},
    } as never;
    const mx = {
      getEventMapper: () => (rawEvent: unknown) => rawEvent,
      processAggregatedTimelineEvents: vi.fn(),
    } as never;

    function Harness() {
      callback = useRoomPaginationCommandController({
        alive: () => true,
        handleTimelinePagination: vi.fn(),
        mx,
        beginRoomCacheWrite: () => vi.fn(),
        recalibrateFilterOptsRef: {
          current: {
            room,
            threadId: undefined,
            ignoredUsersSet: new Set(),
            showHiddenEvents: false,
            hideMembershipEvents: false,
            hideNickAvatarEvents: false,
            showThreadRepliesInRoom: true,
          },
        },
        room,
        roomIdRef: { current: '!room:server' },
        roomPaginatingBackRef: { current: false },
        prefetchDepthRef: { current: 50 },
        sessionId: 'session',
        setRoomHasMoreCachedBack: vi.fn(),
        setTimeline: (update) => {
          recalibratedTimeline = typeof update === 'function' ? update(initialTimeline) : update;
        },
        threadId: undefined,
        threadIdRef: { current: undefined },
        timeline: initialTimeline,
      });
      return null;
    }

    await act(async () => {
      renderer = create(React.createElement(Harness));
    });

    await act(async () => {
      await callback?.(true);
    });

    renderer?.unmount();

    // Rows added above do not change which events the window anchors to.
    expect(timelineEvents).toEqual([older, root, reply]);
    expect(recalibratedTimeline?.linkedTimelines).toEqual([timeline]);
    expect(recalibratedTimeline?.window).toBe(initialTimeline.window);
  });

  it('keeps cached thread replies in the classic room timeline', async () => {
    const root = makeRoomEvent('$root');
    const olderRoot = makeRoomEvent('$older-root');
    const olderReply = makeRoomEvent('$older-reply', '$older-root');
    const timelineEvents: unknown[] = [root];
    const timeline = makeTimeline(timelineEvents);
    const initialTimeline = anchored([timeline]);
    let callback: ((backwards: boolean) => Promise<void>) | undefined;
    let renderer: ReactTestRenderer | undefined;

    loadRoomCachedPaginationSnapshotMock.mockResolvedValue({
      status: 'cache-hit',
      events: [olderRoot, olderReply],
      beforeToken: 'older-before-token',
      hasMoreCachedBack: true,
    });

    const room = {
      roomId: '!room:server',
      eventShouldLiveIn: () => ({ shouldLiveInRoom: true, shouldLiveInThread: false }),
      findEventById: () => undefined,
      getUnfilteredTimelineSet: () => ({
        getTimelines: () => [timeline],
        getLiveTimeline: () => timeline,
        findEventById: () => undefined,
      }),
      partitionThreadedEvents: vi.fn(() => [[olderRoot], [], [olderReply]]),
      addEventsToTimeline: vi.fn((events) => {
        timelineEvents.unshift(...events);
      }),
      processThreadRoots: vi.fn(),
      hasEncryptionStateEvent: () => false,
      relations: {},
    } as unknown as Room;
    const mx = {
      getEventMapper: () => (rawEvent: unknown) => rawEvent,
      processAggregatedTimelineEvents: vi.fn(),
    } as never;

    function Harness() {
      callback = useRoomPaginationCommandController({
        alive: () => true,
        handleTimelinePagination: vi.fn(),
        mx,
        beginRoomCacheWrite: () => vi.fn(),
        recalibrateFilterOptsRef: {
          current: {
            room,
            threadId: undefined,
            ignoredUsersSet: new Set(),
            showHiddenEvents: false,
            hideMembershipEvents: false,
            hideNickAvatarEvents: false,
            showThreadRepliesInRoom: true,
          },
        },
        room,
        roomIdRef: { current: '!room:server' },
        roomPaginatingBackRef: { current: false },
        prefetchDepthRef: { current: 50 },
        sessionId: 'session',
        setRoomHasMoreCachedBack: vi.fn(),
        setTimeline: vi.fn(),
        threadId: undefined,
        threadIdRef: { current: undefined },
        timeline: initialTimeline,
      });
      return null;
    }

    await act(async () => {
      renderer = create(React.createElement(Harness));
    });

    await act(async () => {
      await callback?.(true);
    });

    renderer?.unmount();

    expect(room.addEventsToTimeline).toHaveBeenCalledWith(
      [olderRoot, olderReply],
      true,
      false,
      timeline,
      'older-before-token'
    );
    expect(timelineEvents).toEqual([olderRoot, olderReply, root]);
  });

  it('pages from the server when the room timeline takes none of a cached page', async () => {
    const mx = createClient({ baseUrl: 'https://example.org', userId: '@alice:example.org' });
    vi.spyOn(mx, 'supportsThreads').mockReturnValue(true);
    const room = new Room('!room:example.org', mx, '@alice:example.org');
    const addEventsToTimeline = vi
      .spyOn(room, 'addEventsToTimeline')
      .mockImplementation(() => undefined);
    // An edit of a thread reply, cached in the room scope while its reply was unknown: the room
    // timeline drops it, so a page of it alone adds no row and leaves the earliest event in place.
    const orphanEdit = new MatrixEvent({
      event_id: '$edit',
      room_id: room.roomId,
      sender: '@agent:example.org',
      type: 'm.room.message',
      origin_server_ts: 1,
      content: {
        msgtype: 'm.text',
        body: '* final answer',
        'm.new_content': { msgtype: 'm.text', body: 'final answer' },
        'm.relates_to': { rel_type: 'm.replace', event_id: '$reply' },
      },
    });
    loadRoomCachedPaginationSnapshotMock.mockResolvedValue({
      status: 'cache-hit',
      events: [orphanEdit],
      beforeToken: 'token-before-the-edit',
      hasMoreCachedBack: false,
    });
    const handleTimelinePagination = vi.fn(async () => undefined);
    const timeline = room.getLiveTimeline();
    let callback!: (backwards: boolean) => Promise<void>;
    let renderer!: ReactTestRenderer;
    function Harness() {
      callback = useRoomPaginationCommandController({
        alive: () => true,
        handleTimelinePagination,
        mx,
        beginRoomCacheWrite: () => vi.fn(),
        recalibrateFilterOptsRef: { current: undefined },
        room,
        roomIdRef: { current: room.roomId },
        roomPaginatingBackRef: { current: false },
        prefetchDepthRef: { current: 50 },
        sessionId: 'session',
        setRoomHasMoreCachedBack: vi.fn(),
        setTimeline: vi.fn(),
        threadId: undefined,
        threadIdRef: { current: undefined },
        timeline: anchored([timeline]),
      });
      return null;
    }
    await act(async () => {
      renderer = create(React.createElement(Harness));
    });

    await act(async () => {
      await callback(true);
    });
    act(() => renderer.unmount());

    // Prepending it would only move the timeline's back token to the cached one, before the
    // edit, and every later page would read the same edit again.
    expect(addEventsToTimeline).not.toHaveBeenCalled();
    expect(handleTimelinePagination).toHaveBeenCalledWith(true);
  });

  it('pages from the server when a cached page holds only events the room has loaded', async () => {
    const mx = createClient({ baseUrl: 'https://example.org', userId: '@alice:example.org' });
    vi.spyOn(mx, 'supportsThreads').mockReturnValue(true);
    const room = new Room('!room:example.org', mx, '@alice:example.org');
    // Cached pages run in (sent time, event ID) order. A membership sent in the same millisecond
    // as the room's creation, with a lower ID, comes back "before" the creation the room shows
    // first, though the room's timeline holds it already.
    const membership = {
      event_id: '$A-membership',
      room_id: room.roomId,
      sender: '@alice:example.org',
      type: 'm.room.member',
      state_key: '@alice:example.org',
      origin_server_ts: 5,
      content: { membership: 'join' },
    };
    await room.addLiveEvents([new MatrixEvent(membership)], { addToState: false });
    const addEventsToTimeline = vi
      .spyOn(room, 'addEventsToTimeline')
      .mockImplementation(() => undefined);
    loadRoomCachedPaginationSnapshotMock.mockResolvedValue({
      status: 'cache-hit',
      events: [new MatrixEvent(membership)],
      beforeToken: 'token-before-the-membership',
      hasMoreCachedBack: false,
    });
    const handleTimelinePagination = vi.fn(async () => undefined);
    const timeline = room.getLiveTimeline();
    let callback!: (backwards: boolean) => Promise<void>;
    let renderer!: ReactTestRenderer;
    function Harness() {
      callback = useRoomPaginationCommandController({
        alive: () => true,
        handleTimelinePagination,
        mx,
        beginRoomCacheWrite: () => vi.fn(),
        recalibrateFilterOptsRef: { current: undefined },
        room,
        roomIdRef: { current: room.roomId },
        roomPaginatingBackRef: { current: false },
        prefetchDepthRef: { current: 50 },
        sessionId: 'session',
        setRoomHasMoreCachedBack: vi.fn(),
        setTimeline: vi.fn(),
        threadId: undefined,
        threadIdRef: { current: undefined },
        timeline: anchored([timeline]),
      });
      return null;
    }
    await act(async () => {
      renderer = create(React.createElement(Harness));
    });

    await act(async () => {
      await callback(true);
    });
    act(() => renderer.unmount());

    // The page adds no row, so the pager would stop at the top with older history unread.
    expect(addEventsToTimeline).not.toHaveBeenCalled();
    expect(handleTimelinePagination).toHaveBeenCalledWith(true);
  });
});

// ISSUE-207 P3.3 review (PR #69): the explicit persist point for network
// back-pagination must (a) collect the NEWLY FETCHED events — which are
// OLDER than the pre-fetch earliest and sit at the start of the timeline
// when the SDK extends in place — and (b) pass the timeline's backward
// token as the continuity proof for the new overall-earliest cached event.
describe('network back-pagination persist point (ISSUE-207 P3.3)', () => {
  it('persists the newly fetched older slice with the backward token', async () => {
    const root = makeRoomEvent('$root');
    const fetchedOld1 = makeRoomEvent('$old-1');
    const fetchedOld2 = makeRoomEvent('$old-2');
    const timelineEvents: unknown[] = [root];
    const timelineObj = {
      getEvents: () => timelineEvents,
      getBackwardPaginationTokenForCache: () => 'deeper-before-token',
      setPaginationToken: vi.fn(),
      getNeighbouringTimeline: () => null,
    } as never;
    const initialTimeline: Timeline = anchored([timelineObj]);
    let callback: ((backwards: boolean) => Promise<void>) | undefined;
    let renderer: ReactTestRenderer | undefined;

    loadRoomCachedPaginationSnapshotMock.mockResolvedValue({ status: 'cache-miss' });
    const persistRoomEventCache = vi.fn();
    const handleTimelinePagination = vi.fn(async () => {
      // SDK extends the same timeline in place: older events prepend.
      timelineEvents.unshift(fetchedOld1, fetchedOld2);
    });

    const room = {
      roomId: '!room:server',
      getUnfilteredTimelineSet: () => ({
        getTimelines: () => [timelineObj],
        getLiveTimeline: () => timelineObj,
      }),
      partitionThreadedEvents: vi.fn((events) => [events, [], []]),
      addEventsToTimeline: vi.fn(),
      processThreadRoots: vi.fn(),
      hasEncryptionStateEvent: () => false,
      relations: {},
    } as never;
    const mx = {
      getEventMapper: () => (rawEvent: unknown) => rawEvent,
      processAggregatedTimelineEvents: vi.fn(),
    } as never;

    function Harness() {
      callback = useRoomPaginationCommandController({
        alive: () => true,
        handleTimelinePagination,
        mx,
        beginRoomCacheWrite: () => persistRoomEventCache,
        recalibrateFilterOptsRef: { current: undefined },
        room,
        roomIdRef: { current: '!room:server' },
        roomPaginatingBackRef: { current: false },
        prefetchDepthRef: { current: 50 },
        sessionId: 'session',
        setRoomHasMoreCachedBack: vi.fn(),
        setTimeline: vi.fn(),
        threadId: undefined,
        threadIdRef: { current: undefined },
        timeline: initialTimeline,
      });
      return null;
    }

    await act(async () => {
      renderer = create(React.createElement(Harness));
    });
    await act(async () => {
      await callback?.(true);
    });
    renderer?.unmount();

    expect(handleTimelinePagination).toHaveBeenCalledWith(true);
    expect(persistRoomEventCache).toHaveBeenCalledTimes(1);
    const [persisted, token] = persistRoomEventCache.mock.calls[0]!;
    // Oldest -> newest, only the newly fetched slice.
    expect((persisted as Array<{ getId: () => string }>).map((e) => e.getId())).toEqual([
      '$old-1',
      '$old-2',
    ]);
    expect(token).toBe('deeper-before-token');
  });
});

it.each([
  { app: false, barrier: true },
  { app: false, barrier: false },
  { app: true, barrier: true },
  { app: true, barrier: false },
])(
  'persists a backward page without mistaking the live barrier for exhaustion (app: $app, barrier: $barrier)',
  async ({ app, barrier }) => {
    globalThis.indexedDB = new IDBFactory();
    resetCacheStoreForTesting();
    const sessionId = 'session';
    const userId = '@alice:example.org';
    const mx = createClient({ baseUrl: 'https://example.org', userId, timelineSupport: true });
    const room = new Room('!room:example.org', mx, userId, { timelineSupport: true });
    mx.store.storeRoom(room);
    const message = (id: string, ts: number): IRoomEvent => ({
      event_id: id,
      room_id: room.roomId,
      sender: userId,
      type: 'm.room.message',
      origin_server_ts: ts,
      content: { msgtype: 'm.text', body: id },
    });
    const overlap = message('$live', barrier ? 2 : 5);
    await room.addLiveEvents([new MatrixEvent(overlap)], { addToState: false });
    const set = room.getUnfilteredTimelineSet();
    const edge = set.addTimeline();
    set.addEventsToTimeline([new MatrixEvent(message('$anchor', 4))], true, false, edge, 'back');
    vi.spyOn(mx, 'createMessagesRequest').mockResolvedValue({
      start: 'back',
      end: barrier ? 'more' : undefined,
      chunk: [message('$accepted', 3), ...(barrier ? [overlap, message('$skipped', 1)] : [])],
    });
    loadRoomCachedPaginationSnapshotMock.mockResolvedValue({ status: 'cache-miss' });
    const facade = createEnginePersistFacade({ sessionId });
    const timeline = anchored([edge]);
    const filterOptsRef = {
      current: app
        ? {
            room,
            threadId: undefined,
            ignoredUsersSet: new Set<string>(),
            showHiddenEvents: false,
            hideMembershipEvents: false,
            hideNickAvatarEvents: false,
          }
        : undefined,
    };
    let callback!: (backwards: boolean) => Promise<void>;
    let renderer!: ReactTestRenderer;
    function Harness() {
      const setTimeline = vi.fn();
      const handleTimelinePagination = useTimelinePagination(
        mx,
        timeline,
        setTimeline,
        50,
        filterOptsRef
      );
      callback = useRoomPaginationCommandController({
        alive: () => true,
        handleTimelinePagination,
        mx,
        beginRoomCacheWrite: () => facade.forRoom(room).persistRoomEventCache,
        recalibrateFilterOptsRef: filterOptsRef,
        room,
        roomIdRef: { current: room.roomId },
        roomPaginatingBackRef: { current: false },
        prefetchDepthRef: { current: 50 },
        sessionId,
        setRoomHasMoreCachedBack: vi.fn(),
        setTimeline,
        timeline,
      });
      return null;
    }
    await act(async () => {
      renderer = create(React.createElement(Harness));
    });
    await act(() => callback(true));
    act(() => renderer.unmount());

    expect(edge.getPaginationToken(Direction.Backward)).toBeNull();
    expect(edge.getEvents().map((event) => event.getId())).toEqual(['$accepted', '$anchor']);
    await vi.waitFor(async () =>
      expect(await loadCachedRoomEvent(sessionId, room.roomId, '$accepted')).toBeDefined()
    );
    expect(await loadCachedRoomEvent(sessionId, room.roomId, '$skipped')).toBeUndefined();
    expect(await loadCachedRoomPaginationToken(sessionId, room.roomId, '$accepted')).toBe(
      barrier ? undefined : null
    );
  }
);

it('fences an old page after clear and saves a new page in the same mounted view', async () => {
  globalThis.indexedDB = new IDBFactory();
  resetCacheStoreForTesting();
  const sessionId = 'pagination-clear';
  const mx = createClient({ baseUrl: 'https://example.org', userId: '@alice:example.org' });
  const room = new Room('!room:example.org', mx, '@alice:example.org');
  const message = (id: string) =>
    new MatrixEvent({
      event_id: id,
      room_id: room.roomId,
      sender: '@alice:example.org',
      type: 'm.room.message',
      origin_server_ts: 1,
      content: { msgtype: 'm.text', body: id },
    });
  await room.addLiveEvents([message('$root')], { addToState: false });
  const first = room.getLiveTimeline();
  first.setPaginationToken('before-token', Direction.Backward);
  const events = first.getEvents();
  const timeline = anchored([first]);
  const facade = createEnginePersistFacade({ sessionId });
  let release!: () => void;
  let nextId = '$old';
  const paginate = vi.fn(async () => {
    await new Promise<void>((resolve) => {
      release = resolve;
    });
    const reply = new MatrixEvent({
      ...message(nextId + '-reply').event,
      content: {
        msgtype: 'm.text',
        body: nextId,
        'm.relates_to': { rel_type: 'm.thread', event_id: '$root' },
      },
    });
    events.unshift(message(nextId), reply);
    room.emit(RoomEvent.Timeline, reply, room, true, false, {
      liveEvent: false,
      timeline: first,
    } as never);
  });
  loadRoomCachedPaginationSnapshotMock.mockResolvedValue({ status: 'cache-miss' });
  let callback!: (backwards: boolean) => Promise<void>;
  let renderer!: ReactTestRenderer;
  function Harness() {
    useRoomLiveRenderController({
      atBottomRef: { current: true },
      atLiveEndRef: { current: true },
      effectiveThreadFilterState: createDefaultThreadFilterState(),
      hideActivity: false,
      hideMembershipEvents: false,
      hideNickAvatarEvents: false,
      ignoredUsersSet: new Set(),
      markLiveExpansionCandidate: vi.fn(),
      mx,
      normalThreadRecordMap: new Map(),
      onStoreThreadSummary: vi.fn<() => void>(),
      room,
      scrollRef: { current: null },
      scrollToBottomRef: { current: { count: 0, smooth: false } },
      setSupplementalThreadEvents: vi.fn(),
      observeLiveTail: vi.fn(),
      notifyThreadEventsChanged: vi.fn(),
      setTimeline: vi.fn(),
      setUnreadInfo: vi.fn(),
      showHiddenEvents: false,
      threadEventIndexMapRef: { current: new Map() },
      threadId: undefined,
      threadResolutionMap: new Map(),
      unreadInfo: undefined,
    });
    callback = useRoomPaginationCommandController({
      alive: () => true,
      handleTimelinePagination: paginate,
      mx,
      beginRoomCacheWrite: () => facade.forRoom(room).persistRoomEventCache,
      recalibrateFilterOptsRef: { current: undefined },
      room,
      roomIdRef: { current: room.roomId },
      roomPaginatingBackRef: { current: false },
      prefetchDepthRef: { current: 200 },
      sessionId,
      setRoomHasMoreCachedBack: vi.fn(),
      setTimeline: vi.fn(),
      threadId: undefined,
      threadIdRef: { current: undefined },
      timeline,
    });
    return null;
  }
  await act(async () => {
    renderer = create(React.createElement(Harness));
  });
  const old = callback(true);
  await vi.waitFor(() => expect(paginate).toHaveBeenCalledOnce());
  await clearRoomCachedContent(sessionId, room.roomId);
  release();
  await old;
  expect(await loadCachedRoomEvent(sessionId, room.roomId, '$old')).toBeUndefined();
  expect((await loadLatestCachedThreadEvents(sessionId, room.roomId, '$root', 10)).events).toEqual(
    []
  );
  nextId = '$new';
  const next = callback(true);
  await vi.waitFor(() => expect(paginate).toHaveBeenCalledTimes(2));
  release();
  await next;
  await vi.waitFor(async () =>
    expect(await loadCachedRoomEvent(sessionId, room.roomId, '$new')).toBeDefined()
  );
  await vi.waitFor(async () =>
    expect(
      (await loadLatestCachedThreadEvents(sessionId, room.roomId, '$root', 10)).events.map(
        (event) => event.event_id
      )
    ).toContain('$new-reply')
  );
  act(() => renderer.unmount());
});
