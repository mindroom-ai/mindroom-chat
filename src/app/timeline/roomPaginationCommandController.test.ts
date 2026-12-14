import React from 'react';
import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import { createClient, Room, MatrixEvent, type IRoomEvent, type MatrixClient } from 'matrix-js-sdk';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { describe, expect, it, vi } from 'vitest';
import { Direction, RoomEvent } from 'matrix-js-sdk';
import { useRoomLiveRenderController } from './roomLiveRenderController';
import { createDefaultThreadFilterState } from '../event-store/threads/roomThreadOverviewModel';
import { createEnginePersistFacade } from '../event-store/engine/enginePersistFacade';
import {
  clearRoomCachedContent,
  loadCachedRoomEvent,
  loadCachedRoomPaginationToken,
  loadLatestCachedThreadEvents,
  resetCacheStoreForTesting,
} from '../event-store/cache/db';
import { useRoomPaginationCommandController } from './roomPaginationCommandController';
import { useTimelinePagination } from './timelinePaginationController';
import { getLinkedTimelines } from '../event-store/timeline/linkedTimelines';
import type { Timeline } from '../event-store/timeline/timelinePagination';
import * as roomUtils from '../matrix/room';
import { useLatestRef } from '../lib/hooks/useLatestRef';
import {
  canPageRoom,
  useRetryAfterPageWithoutRows,
  useRoomWindowPaginator,
} from './roomTimelinePaginationWindow';
import type { ItemRange } from './useVirtualPaginator';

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

const makePaginationRoom = () => {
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
  return { mx, room, message };
};

const deferCacheSnapshot = () => {
  let finish!: (snapshot: unknown) => void;
  loadRoomCachedPaginationSnapshotMock.mockReturnValueOnce(
    new Promise((resolve) => {
      finish = resolve;
    })
  );
  return finish;
};

type PaginationWindowProps = {
  timeline: Timeline;
  setTimeline: React.Dispatch<React.SetStateAction<Timeline>>;
  paginateRoom: (backwards: boolean) => Promise<void>;
};

const mountRoomPagination = async (
  mx: MatrixClient,
  room: Room,
  initial: Timeline,
  Window?: React.ComponentType<PaginationWindowProps>
) => {
  const roomIdRef = { current: room.roomId };
  const roomPaginatingBackRef = { current: false };
  const filterOptsRef = { current: undefined };
  const setRoomHasMoreCachedBack = vi.fn();
  const handleTimelinePagination = vi.fn<(backwards: boolean) => Promise<void>>();
  const persistRoomEventCache = vi.fn();
  const view = { timeline: initial };
  let show!: (next: Timeline) => void;
  let paginate!: (backwards: boolean) => Promise<void>;
  let renderer!: ReactTestRenderer;
  function Harness() {
    const [timeline, setTimeline] = React.useState(initial);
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
      ? React.createElement(Window, { timeline, setTimeline, paginateRoom: paginate })
      : null;
  }
  await act(async () => {
    renderer = create(React.createElement(Harness));
  });
  return {
    view,
    show: (next: Timeline) => act(() => show(next)),
    paginate: (backwards: boolean) => paginate(backwards),
    unmount: () => act(() => renderer.unmount()),
    roomIdRef,
    roomPaginatingBackRef,
    setRoomHasMoreCachedBack,
    handleTimelinePagination,
    persistRoomEventCache,
  };
};

describe('useRoomPaginationCommandController', () => {
  it.each([
    'room change',
    'retired timeline',
    'retained live reset',
    'focus jump',
    'limited sync relink',
    'SDK relink before render',
    'earliest event change',
    'live tail append',
    'unrelated live reset in detached context',
    'live reset during decryption with the old chain still displayed',
    'live reset during decryption with the new chain displayed',
  ])('keeps cached pagination tied to the displayed rows after %s', async (changedBy) => {
    const { mx, room, message } = makePaginationRoom();
    const loaded = message(3);
    const overlap = message(2);
    const oldest = message(1);
    const timelineSet = room.getUnfilteredTimelineSet();
    const detached = changedBy === 'unrelated live reset in detached context';
    const beforeRender = changedBy === 'SDK relink before render';
    const first = detached ? timelineSet.addTimeline() : room.getLiveTimeline();
    timelineSet.addEventsToTimeline([loaded], true, false, first, 'before');
    const finishSnapshot = deferCacheSnapshot();
    const {
      view,
      show,
      paginate: callback,
      unmount,
      roomIdRef,
      roomPaginatingBackRef,
      setRoomHasMoreCachedBack,
      handleTimelinePagination,
    } = await mountRoomPagination(mx, room, {
      linkedTimelines: [first],
      range: { start: 0, end: 1 },
    });
    try {
      // The old rows can remain on screen while the new live timeline backfills.
      if (beforeRender) room.resetLiveTimeline('new-live', 'old-forward');
      const work = callback(true);
      const readAnchor = (earliestLoadedEvent: MatrixEvent) =>
        expect(loadRoomCachedPaginationSnapshotMock).toHaveBeenLastCalledWith(
          expect.objectContaining({ earliestLoadedEvent })
        );
      readAnchor(loaded);
      const relink = changedBy === 'limited sync relink' || beforeRender;
      if (changedBy === 'room change') roomIdRef.current = '!other:example.org';
      if (changedBy === 'retired timeline') room.resetLiveTimeline('new-live');
      if (changedBy === 'retained live reset' || detached) {
        room.resetLiveTimeline('new-live', 'old-forward');
        expect(timelineSet.getTimelines()).toContain(first);
      }
      if (changedBy === 'focus jump') {
        const context = timelineSet.addTimeline();
        timelineSet.addEventsToTimeline([message(6)], true, false, context, 'before-focus');
        show({ linkedTimelines: [context], range: { start: 0, end: 1 } });
      }
      const liveTailAppend = changedBy === 'live tail append';
      if (liveTailAppend) {
        await room.addLiveEvents([message(4)], { addToState: false });
        show({ linkedTimelines: [first], range: { start: 0, end: 2 } });
      }
      if (changedBy === 'earliest event change') {
        timelineSet.addEventsToTimeline([overlap], true, false, first, 'advanced');
      }
      if (relink) {
        if (!beforeRender) room.resetLiveTimeline('new-live', 'old-forward');
        await room.addLiveEvents([message(5)], { addToState: false });
        // Cover both a pure SDK relink and one that also advances the registered edge.
        timelineSet.addEventsToTimeline(
          [message(4), loaded, ...(beforeRender ? [] : [overlap])],
          true,
          false,
          room.getLiveTimeline(),
          'advanced'
        );
        expect(getLinkedTimelines(first)).toEqual([first, room.getLiveTimeline()]);
        expect(timelineSet.getTimelines()).toContain(first);
      }
      const relinked = {
        linkedTimelines: getLinkedTimelines(first),
        range: { start: 0, end: beforeRender ? 3 : 4 },
      };
      if (changedBy === 'limited sync relink') show(relinked);
      const shownBefore = view.timeline;
      const tokenBefore = first.getPaginationToken(Direction.Backward);
      const snapshot = {
        status: changedBy === 'earliest event change' ? 'start-known' : 'cache-hit',
        events: [overlap, oldest],
        beforeToken: null,
        hasMoreCachedBack: false,
      };

      const shownIds = () =>
        view.timeline.linkedTimelines.flatMap((tl) => tl.getEvents().map((e) => e.getId()));
      const keepsOldChain =
        changedBy === 'live reset during decryption with the old chain still displayed';
      const showsNewChain =
        changedBy === 'live reset during decryption with the new chain displayed';
      if (keepsOldChain || showsNewChain) {
        let finishDecryption!: () => void;
        vi.spyOn(room, 'hasEncryptionStateEvent').mockReturnValue(true);
        const decrypt = vi.spyOn(roomUtils, 'decryptAllTimelineEvent').mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              finishDecryption = resolve;
            })
        );
        await act(async () => {
          finishSnapshot(snapshot);
        });
        decrypt.mockRestore();
        expect(finishDecryption).toBeTypeOf('function');
        expect(shownIds()).toEqual(['$1', '$2', '$3']);
        expect(view.timeline).toBe(shownBefore);

        room.resetLiveTimeline('new-live', 'old-forward');
        expect(timelineSet.getTimelines()).toContain(first);
        if (showsNewChain) {
          const live = room.getLiveTimeline();
          timelineSet.addEventsToTimeline([message(4)], true, false, live, 'new-live');
          show({ linkedTimelines: [live], range: { start: 0, end: 1 } });
        }
        const shownAfterReset = view.timeline;
        await act(async () => {
          finishDecryption();
          await work;
        });

        if (keepsOldChain) {
          // A permalink can keep showing this registered chain after the live reset.
          expect(view.timeline.linkedTimelines).toEqual([first]);
          expect(view.timeline.range).toEqual({ start: 2, end: 3 });
          const { start, end } = view.timeline.range;
          expect(shownIds().slice(start, end)).toEqual(['$3']);
          expect(setRoomHasMoreCachedBack).toHaveBeenCalledExactlyOnceWith(false);
        } else {
          expect(view.timeline).toBe(shownAfterReset);
          expect(setRoomHasMoreCachedBack).not.toHaveBeenCalled();
        }
        return;
      }

      finishSnapshot(snapshot);
      await act(() => work);

      if (detached || liveTailAppend) {
        expect(shownIds()).toEqual(['$1', '$2', '$3', ...(liveTailAppend ? ['$4'] : [])]);
        expect(view.timeline.range).toEqual({ start: 2, end: liveTailAppend ? 4 : 3 });
        expect(setRoomHasMoreCachedBack).toHaveBeenCalledExactlyOnceWith(false);
        return;
      }

      expect(room.findEventById('$1')).toBeUndefined();
      expect(first.getPaginationToken(Direction.Backward)).toBe(tokenBefore);
      expect(view.timeline).toBe(shownBefore);
      expect(setRoomHasMoreCachedBack).not.toHaveBeenCalled();
      expect(handleTimelinePagination).not.toHaveBeenCalled();
      expect(roomPaginatingBackRef.current).toBe(false);

      if (relink) {
        if (beforeRender) show(relinked);
        loadRoomCachedPaginationSnapshotMock.mockResolvedValueOnce({
          status: 'cache-hit',
          events: beforeRender ? [overlap, oldest] : [oldest],
          beforeToken: null,
          hasMoreCachedBack: false,
        });
        await act(() => callback(true));
        readAnchor(beforeRender ? loaded : overlap);
        expect(shownIds()).toEqual(['$1', '$2', '$3', '$4', '$5']);
        expect(view.timeline.range).toEqual({ start: beforeRender ? 2 : 1, end: 5 });
        expect(first.getPaginationToken(Direction.Backward)).toBeNull();
        expect(setRoomHasMoreCachedBack).toHaveBeenCalledExactlyOnceWith(false);
      }
    } finally {
      unmount();
    }
  });

  it('recovers the tokenless live edge when an old forward page links it after a jump to latest', async () => {
    const { mx, room, message } = makePaginationRoom();
    mx.store.storeRoom(room);
    const timelineSet = room.getUnfilteredTimelineSet();
    const older = timelineSet.addTimeline();
    const live = timelineSet.getLiveTimeline();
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
    let reachBackEdge!: () => void;
    function Window({ timeline, setTimeline, paginateRoom }: PaginationWindowProps) {
      const { linkedTimelines, range } = timeline;
      const rows = linkedTimelines.flatMap((tl) => tl.getEvents());
      const rowsRef = useLatestRef(rows);
      // There is no cached history. The short window's back sentinel, if mounted, is in view.
      const showBack = range.start > 0 || canPageRoom(linkedTimelines[0], Direction.Backward);
      const scroller = {
        scrollTop: 0,
        offsetHeight: 720,
        getBoundingClientRect: () => ({ top: 0, bottom: 720, height: 720 }),
        querySelector: (selector: string) =>
          showBack && selector.includes('data-paginator-anchor="B"')
            ? { getBoundingClientRect: () => ({ top: 1, bottom: 2 }) }
            : null,
      } as unknown as HTMLElement;
      const { paginator, settledRoomPage } = useRoomWindowPaginator({
        alive: () => true,
        roomRows: rows,
        roomRowsRef: rowsRef,
        activeTimelineRange: range,
        activeRangeRef: useLatestRef(range),
        loadedRangeOfRef: React.useRef((next: ItemRange) => next),
        firstRoomTimelineRef: useLatestRef(linkedTimelines[0]),
        lastRoomTimelineRef: useLatestRef(linkedTimelines.at(-1)),
        scrollRef: useLatestRef(scroller as HTMLElement | null),
        setTimeline,
        paginateRoom,
        suppressFocusPaginationRef: React.useRef(false),
        windowLimit: 50,
        getScrollElement: () => scroller,
        deferAutomaticPagination: () => true,
        readAhead: true,
      });
      useRetryAfterPageWithoutRows(settledRoomPage, rowsRef, paginator.retryPagination);
      reachBackEdge = paginator.retryPagination;
      return null;
    }
    const { view, show, paginate, unmount, setRoomHasMoreCachedBack, persistRoomEventCache } =
      await mountRoomPagination(
        mx,
        room,
        { linkedTimelines: [older], range: { start: 0, end: 1 } },
        Window
      );
    try {
      const forward = paginate(false);
      const liveWindow = { linkedTimelines: [live], range: { start: 0, end: 1 } };
      show(liveWindow);
      act(() => reachBackEdge());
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
      expect(view.timeline.range).toEqual({ start: 2, end: 3 });
      expect(view.timeline.linkedTimelines).toEqual([older, live]);
      act(() => reachBackEdge());
      expect(view.timeline.range).toEqual({ start: 0, end: 3 });
      expect(
        view.timeline.linkedTimelines.flatMap((tl) => tl.getEvents().map((e) => e.getId()))
      ).toEqual(['$1', '$2', '$3']);
      expect(loadRoomCachedPaginationSnapshotMock).toHaveBeenCalledTimes(1);
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(setRoomHasMoreCachedBack).not.toHaveBeenCalled();
      expect(persistRoomEventCache).not.toHaveBeenCalled();
      expect(older.getPaginationToken(Direction.Backward)).toBe('older');
    } finally {
      unmount();
    }
  });

  it.each(['back', 'front'])(
    'can page at the %s after a live back page links an older context',
    async (edge) => {
      const { mx, room, message } = makePaginationRoom();
      mx.store.storeRoom(room);
      const timelineSet = room.getUnfilteredTimelineSet();
      const older = timelineSet.addTimeline();
      const live = timelineSet.getLiveTimeline();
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
      const reply =
        Promise.withResolvers<Awaited<ReturnType<MatrixClient['createMessagesRequest']>>>();
      const fetch = vi
        .spyOn(mx, 'createMessagesRequest')
        .mockReturnValueOnce(reply.promise)
        .mockResolvedValueOnce({
          start: 'older',
          end: 'more',
          chunk: [message(1).event as IRoomEvent],
        });
      loadRoomCachedPaginationSnapshotMock.mockResolvedValue({ status: 'cache-miss' });
      const { view, show, paginate, unmount } = await mountRoomPagination(mx, room, {
        linkedTimelines: [live],
        range: { start: 0, end: 1 },
      });
      try {
        let pending!: Promise<void>;
        await act(async () => {
          pending = paginate(true);
        });
        expect(fetch).toHaveBeenCalledTimes(1);
        const back = edge === 'back';
        const focused = {
          linkedTimelines: [older],
          range: back ? { start: 0, end: 2 } : { start: 2, end: 4 },
        };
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
        await act(() => paginate(back));
        expect(view.timeline.linkedTimelines).toEqual([older, live]);
        expect(view.timeline.range).toEqual(back ? { start: 1, end: 3 } : { start: 2, end: 4 });
        expect(
          view.timeline.linkedTimelines.flatMap((tl) =>
            tl.getEvents().map((event) => event.getId())
          )
        ).toEqual(
          back ? ['$1', '$2', '$3', '$4', '$5', '$6', '$7'] : ['$2', '$3', '$4', '$5', '$6', '$7']
        );
        expect(fetch).toHaveBeenCalledTimes(back ? 2 : 1);
      } finally {
        unmount();
      }
    }
  );

  it('joins and clears an active backward pagination', async () => {
    const timeline = makeTimeline([makeRoomEvent('$loaded')]);
    const initialTimeline: Timeline = {
      linkedTimelines: [timeline],
      range: { start: 0, end: 1 },
    };
    let callback: ((backwards: boolean) => Promise<void>) | undefined;
    let renderer: ReactTestRenderer | undefined;
    let rejectSnapshot: ((reason?: unknown) => void) | undefined;
    loadRoomCachedPaginationSnapshotMock.mockClear();
    loadRoomCachedPaginationSnapshotMock.mockImplementation(
      () =>
        new Promise((_resolve, reject) => {
          rejectSnapshot = reject;
        })
    );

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

    const first = callback?.(true);
    const second = callback?.(true);
    expect(second).toBe(first);
    const settled = Promise.allSettled([first, second]);
    let joinedSettled = false;
    void settled.then(() => {
      joinedSettled = true;
    });
    await Promise.resolve();

    expect(loadRoomCachedPaginationSnapshotMock).toHaveBeenCalledTimes(1);
    expect(joinedSettled).toBe(false);

    rejectSnapshot?.(new Error('cache failed'));
    let results: PromiseSettledResult<void>[] = [];
    await act(async () => {
      results = await settled;
    });

    expect(results).toEqual([
      expect.objectContaining({ status: 'rejected' }),
      expect.objectContaining({ status: 'rejected' }),
    ]);

    loadRoomCachedPaginationSnapshotMock.mockResolvedValue({ status: 'start-known' });
    await act(async () => {
      await callback?.(true);
    });
    renderer?.unmount();

    expect(loadRoomCachedPaginationSnapshotMock).toHaveBeenCalledTimes(2);
  });

  it('uses a bounded interactive cache page size when the preload target is large', async () => {
    const loaded = makeRoomEvent('$loaded');
    const timeline = makeTimeline([loaded]);
    const initialTimeline: Timeline = {
      linkedTimelines: [timeline],
      range: { start: 0, end: 1 },
    };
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
    const initialTimeline: Timeline = {
      linkedTimelines: [timeline],
      range: { start: 10, end: 20 },
    };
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

    // The classic rows keep the window's first row (placeClassicWindow): the page's thread
    // replies, which the cache keeps apart, join above it too.
    expect(timelineEvents).toEqual([older, root, reply]);
    expect(recalibratedTimeline?.linkedTimelines).toEqual([timeline]);
    expect(recalibratedTimeline?.range).toEqual({ start: 10, end: 20 });
  });

  it('keeps cached thread replies in the classic room timeline', async () => {
    const root = makeRoomEvent('$root');
    const olderRoot = makeRoomEvent('$older-root');
    const olderReply = makeRoomEvent('$older-reply', '$older-root');
    const timelineEvents: unknown[] = [root];
    const timeline = makeTimeline(timelineEvents);
    const initialTimeline: Timeline = {
      linkedTimelines: [timeline],
      range: { start: 1, end: 1 },
    };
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
        timeline: { linkedTimelines: [timeline], range: { start: 0, end: 1 } },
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
        timeline: { linkedTimelines: [timeline], range: { start: 0, end: 1 } },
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
    const initialTimeline: Timeline = {
      linkedTimelines: [timelineObj],
      range: { start: 0, end: 1 },
    };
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
    const timeline = { linkedTimelines: [edge], range: { start: 0, end: 1 } };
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
  const timeline = { linkedTimelines: [first], range: { start: 0, end: 1 } };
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
      roomThreadFilterActive: false,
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
      timelineAtLiveEnd: true,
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
