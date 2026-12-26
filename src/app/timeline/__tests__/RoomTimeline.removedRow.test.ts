import React from 'react';
import { Direction, EventStatus, RoomEvent } from 'matrix-js-sdk';
import { act } from 'react-test-renderer';
import { describe, expect, it, vi } from 'vitest';
import {
  create,
  createControlledRoomTimelineHarness,
  flushAsyncWork,
  getRenderedEventIds,
  isTimelineAtLiveEndMock,
  loadCachedRoomPaginationTokenMock,
  makeEvent,
  makeRoom,
  makeThread,
  makeTimeline,
  matrixClientMock,
  roomTimelineVirtualizerState,
  scrollType,
  settingsState,
  type ViewModeControl,
  virtualPaginatorState,
} from '../test-utils/RoomTimeline.test.shared';
import { importBeforeTests } from '../../../test/utils/importBeforeTests';

// Room pages go through roomHistoryPageSdk, which has its own tests; here a page is the client
// mock's page, as the timeline loaded it before.
vi.mock('../../event-store/sdk/roomHistoryPageSdk', () => ({
  paginateRoomHistory: (
    mx: { paginateEventTimeline: (edge: unknown, opts: object) => Promise<boolean> },
    _room: unknown,
    edge: unknown,
    backwards: boolean,
    limit: number
  ) => mx.paginateEventTimeline(edge, { backwards, limit }),
}));

type TestEvent = ReturnType<typeof makeEvent>;
type TestTimeline = ReturnType<typeof makeTimeline>;
type TestRoom = ReturnType<typeof makeRoom>;
type Handler = (...args: unknown[]) => void;

/**
 * The shared room keeps one listener per event name, so the room's last listener hides the
 * others. This room keeps every listener, as the SDK does, and returns its emitter.
 */
const keepEveryListener = (room: TestRoom) => {
  const handlers = new Map<unknown, Set<Handler>>();
  Object.assign(room, {
    on: (name: unknown, handler: Handler) => {
      const named = handlers.get(name) ?? new Set<Handler>();
      named.add(handler);
      handlers.set(name, named);
    },
    removeListener: (name: unknown, handler: Handler) => {
      handlers.get(name)?.delete(handler);
    },
  });
  return (name: unknown, ...args: unknown[]) => {
    [...(handlers.get(name) ?? [])].forEach((handler) => handler(...args));
  };
};

const makeEvents = (count: number, prefix = '$e') =>
  Array.from({ length: count }, (_, index) => makeEvent(`${prefix}${index}`, { ts: index + 1 }));

const renderRoom = async (
  liveTimeline: TestTimeline,
  initialViewMode?: 'classic',
  {
    room = makeRoom({ liveTimeline }),
    eventId,
    viewModeControl,
    scrollElement,
  }: {
    room?: TestRoom;
    eventId?: string;
    viewModeControl?: ViewModeControl;
    scrollElement?: object;
  } = {}
) => {
  const emit = keepEveryListener(room);
  const { RoomTimeline } = await import('../RoomTimeline');
  const ControlledRoomTimeline = createControlledRoomTimelineHarness(RoomTimeline as never);
  let renderer: ReturnType<typeof create> | undefined;
  await act(async () => {
    renderer = create(
      React.createElement(ControlledRoomTimeline, {
        room,
        initialViewMode,
        eventId,
        viewModeControl,
      }),
      { createNodeMock: (element) => (element.type === scrollType ? scrollElement : null) }
    );
    await flushAsyncWork();
  });
  return { renderer: renderer!, room, emit };
};

/** Takes `event` out of the timeline in place and reports it, as `EventTimelineSet.removeEvent` does. */
const removeFromTimeline = (
  emit: ReturnType<typeof keepEveryListener>,
  room: TestRoom,
  timeline: TestTimeline,
  event: TestEvent
) => {
  const events = timeline.getEvents();
  events.splice(events.indexOf(event), 1);
  emit(RoomEvent.Timeline, event, room, undefined, true, { timeline });
};

const edges = (renderer: ReturnType<typeof create>) => {
  const shown = getRenderedEventIds(renderer);
  return [shown[0], shown.at(-1)];
};

importBeforeTests(() => import('../RoomTimeline'));

describe('RoomTimeline rows that leave the room timeline', () => {
  it('drops a removed event from the room at once', async () => {
    const events = makeEvents(5);
    const liveTimeline = makeTimeline(events);
    const { renderer, room, emit } = await renderRoom(liveTimeline);
    expect(getRenderedEventIds(renderer)).toContain('$e2');

    await act(async () => {
      removeFromTimeline(emit, room, liveTimeline, events[2]!);
      await flushAsyncWork(1);
    });

    expect(getRenderedEventIds(renderer)).toEqual(['$e0', '$e1', '$e3', '$e4']);
    act(() => renderer.unmount());
  });

  it('keeps the rows paged in above when a cancelled send leaves the newest place', async () => {
    const events = makeEvents(260);
    const liveTimeline = makeTimeline(events);
    const { renderer, room, emit } = await renderRoom(liveTimeline);
    // The reader paged back over every loaded row.
    await act(async () => {
      virtualPaginatorState.lastOptions?.onRangeChange({ start: 0, end: 260 });
      await flushAsyncWork(1);
    });
    expect(edges(renderer)).toEqual(['$e0', '$e259']);

    const echo = makeEvent('~txn-1', { ts: 300, isSending: true });
    await act(async () => {
      events.push(echo);
      emit(RoomEvent.Timeline, echo, room, false, false, {
        timeline: liveTimeline,
        liveEvent: true,
      });
      await flushAsyncWork(1);
    });
    expect(edges(renderer)).toEqual(['$e0', '~txn-1']);

    // Cancelling takes the echo out of the timeline, then reports the new status.
    await act(async () => {
      removeFromTimeline(emit, room, liveTimeline, echo);
      emit(RoomEvent.LocalEchoUpdated, echo, room, echo.getId(), EventStatus.NOT_SENT);
      await flushAsyncWork(1);
    });

    expect(edges(renderer)).toEqual(['$e0', '$e259']);
    const rendered = getRenderedEventIds(renderer);
    expect(rendered).not.toContain('~txn-1');
    act(() => renderer.unmount());
  });

  it('keeps the window on the rows around a failed send the reader deletes', async () => {
    const events = makeEvents(260);
    const failed = makeEvent('~txn-failed', { ts: 100 });
    events.splice(100, 0, failed);
    const liveTimeline = makeTimeline(events);
    const { renderer, room, emit } = await renderRoom(liveTimeline);
    await act(async () => {
      virtualPaginatorState.lastOptions?.onRangeChange({ start: 0, end: 261 });
      await flushAsyncWork(1);
    });

    await act(async () => {
      removeFromTimeline(emit, room, liveTimeline, failed);
      emit(RoomEvent.LocalEchoUpdated, failed, room, failed.getId(), EventStatus.NOT_SENT);
      await flushAsyncWork(1);
    });

    expect(edges(renderer)).toEqual(['$e0', '$e259']);
    const rendered = getRenderedEventIds(renderer);
    expect(rendered).not.toContain('~txn-failed');
    act(() => renderer.unmount());
  });

  it.each(['prepend', 'equal-count', 'failure'])(
    'repaints a deferred removal on back page settlement (%s)',
    async (result) => {
      const events = makeEvents(10);
      const deleted = events[5]!;
      const liveTimeline = makeTimeline(events, { backwardToken: 'before-e0' });
      loadCachedRoomPaginationTokenMock.mockResolvedValue(undefined);
      const { decryptAllTimelineEvent } = await import('../../matrix/room');
      vi.mocked(decryptAllTimelineEvent).mockResolvedValue(undefined);
      let finishPage: () => void = () => undefined;
      matrixClientMock.paginateEventTimeline.mockImplementation(
        (timeline: TestTimeline) =>
          new Promise<boolean>((resolve, throwPage) => {
            // The SDK adds the page's events before the request settles.
            if (result !== 'failure') {
              timeline.getEvents().unshift(...makeEvents(result === 'prepend' ? 5 : 1, '$older'));
              timeline.setPaginationToken(null, Direction.Backward);
            }
            finishPage = () => {
              if (result === 'failure') throwPage(new Error('request failed'));
              else resolve(false);
            };
          })
      );
      const { renderer, room, emit } = await renderRoom(liveTimeline);
      expect(edges(renderer)).toEqual(['$e0', '$e9']);

      let page: Promise<void> | void = undefined;
      await act(async () => {
        page = virtualPaginatorState.lastOptions?.onEnd?.(true);
        await flushAsyncWork();
      });
      expect(matrixClientMock.paginateEventTimeline).toHaveBeenCalled();

      await act(async () => {
        removeFromTimeline(emit, room, liveTimeline, deleted);
        await flushAsyncWork(1);
      });
      // The window waits for the page: its rows are not drawn again with the old range.
      expect(getRenderedEventIds(renderer)).toContain('$e5');

      await act(async () => {
        finishPage();
        await page;
        await flushAsyncWork();
      });

      const rendered = getRenderedEventIds(renderer);
      expect(rendered).not.toContain('$e5');
      expect(rendered).toContain('$e9');
      expect(rendered[0]).toBe('$e0');
      // The page is available without shifting the mounted conversation. The reader can page to it.
      if (result !== 'failure') {
        act(() =>
          virtualPaginatorState.lastOptions?.onRangeChange({ start: 0, end: events.length })
        );
        expect(getRenderedEventIds(renderer)[0]).toBe('$older0');
      }
      expect(matrixClientMock.paginateEventTimeline).toHaveBeenCalledTimes(1);
      act(() => renderer.unmount());
    }
  );

  it('keeps the same conversation when two earlier rows leave in one tick', async () => {
    const events = makeEvents(260);
    const live = makeTimeline(events);
    const { renderer, room, emit } = await renderRoom(live);
    act(() => virtualPaginatorState.lastOptions?.onRangeChange({ start: 40, end: 260 }));
    const shown = getRenderedEventIds(renderer);
    expect(shown[0]).toBe('$e40');
    expect(shown.at(-1)).toBe('$e259');

    act(() => {
      removeFromTimeline(emit, room, live, events[1]!);
      removeFromTimeline(emit, room, live, events[2]!);
    });
    expect(getRenderedEventIds(renderer)).toEqual(shown);
    act(() => renderer.unmount());
  });

  it('keeps the first Classic row when an earlier row leaves', async () => {
    const events = makeEvents(260);
    const live = makeTimeline(events);
    const { renderer, room, emit } = await renderRoom(live, 'classic');
    act(() => virtualPaginatorState.lastOptions?.onRangeChange({ start: 40, end: 260 }));
    const shown = getRenderedEventIds(renderer);
    expect(shown[0]).toBe('$e40');
    expect(shown.at(-1)).toBe('$e259');

    act(() => removeFromTimeline(emit, room, live, events[1]!));
    expect(getRenderedEventIds(renderer)).toEqual(shown);
    act(() => renderer.unmount());
  });

  it('keeps the first row and takes in a live arrival while a back page is in flight', async () => {
    const events = makeEvents(260);
    const live = makeTimeline(events, { backwardToken: 'before' });
    loadCachedRoomPaginationTokenMock.mockResolvedValue(undefined);
    const { decryptAllTimelineEvent } = await import('../../matrix/room');
    vi.mocked(decryptAllTimelineEvent).mockResolvedValue(undefined);
    let finishPage = () => {};
    matrixClientMock.paginateEventTimeline.mockImplementation(
      () =>
        new Promise<boolean>((resolve) => {
          finishPage = () => {
            events.unshift(...makeEvents(5, '$older'));
            live.setPaginationToken(null, Direction.Backward);
            resolve(false);
          };
        })
    );
    const { renderer, room, emit } = await renderRoom(live);
    const shown = getRenderedEventIds(renderer);
    expect(shown[0]).toBe('$e60');
    expect(shown.at(-1)).toBe('$e259');
    let page: Promise<void> | void;
    await act(async () => {
      page = virtualPaginatorState.lastOptions?.onEnd?.(true);
      await flushAsyncWork();
    });
    expect(matrixClientMock.paginateEventTimeline).toHaveBeenCalledTimes(1);
    const arrival = makeEvent('$arrival', { ts: 300 });
    act(() => {
      events.push(arrival);
      emit(RoomEvent.Timeline, arrival, room, false, false, { timeline: live, liveEvent: true });
    });
    await act(async () => {
      finishPage();
      await page;
      await flushAsyncWork();
    });
    expect(getRenderedEventIds(renderer)).toEqual([...shown, '$arrival']);
    act(() => renderer.unmount());
  });

  it('replaces a missing first anchor in chain order and does not restore it when it returns', async () => {
    const events = makeEvents(100);
    const departed = makeEvent('$skewed', { ts: 10000 });
    events.splice(40, 0, departed);
    const live = makeTimeline(events);
    const { renderer, room, emit } = await renderRoom(live);
    act(() => virtualPaginatorState.lastOptions?.onRangeChange({ start: 40, end: 81 }));
    expect(edges(renderer)).toEqual(['$skewed', '$e79']);
    act(() => removeFromTimeline(emit, room, live, departed));
    expect(edges(renderer)).toEqual(['$e40', '$e79']);
    act(() => {
      events.splice(40, 0, departed);
      emit(RoomEvent.Timeline, departed, room, false, false, { timeline: live, liveEvent: true });
    });
    expect(edges(renderer)).toEqual(['$e40', '$e79']);
    act(() => renderer.unmount());
  });

  it.each([1, 2])(
    'keeps the conversation when %i pending rows move between linked segments',
    async (count) => {
      const earlier = makeEvents(8);
      const pending = Array.from({ length: count }, (_, i) =>
        Object.assign(makeEvent(`~sending${i}`, { ts: 6, isSending: true, txnId: `local-${i}` }), {
          status: EventStatus.SENDING,
        })
      );
      earlier.splice(5, 0, ...pending);
      const older = makeTimeline(earlier);
      const newer = makeEvents(5, '$new');
      const live = makeTimeline(newer);
      Object.assign(older, {
        getNeighbouringTimeline: (dir: Direction) => (dir === Direction.Forward ? live : null),
      });
      Object.assign(live, {
        getNeighbouringTimeline: (dir: Direction) => (dir === Direction.Backward ? older : null),
      });
      const { renderer, room, emit } = await renderRoom(live);
      act(() =>
        virtualPaginatorState.lastOptions?.onRangeChange({
          start: 5,
          end: earlier.length + newer.length,
        })
      );
      expect(edges(renderer)).toEqual(['~sending0', '$new4']);
      act(() => {
        pending.forEach((row, i) => {
          removeFromTimeline(emit, room, older, row);
          Object.assign(row, { getId: () => `$echo${i}`, isSending: () => false, status: null });
          newer.push(row);
          emit(RoomEvent.Timeline, row, room, false, false, { timeline: live, liveEvent: true });
        });
      });
      expect(getRenderedEventIds(renderer)).toEqual([
        '$e5',
        '$e6',
        '$e7',
        '$new0',
        '$new1',
        '$new2',
        '$new3',
        '$new4',
        ...pending.map((row) => row.getId()),
      ]);
      act(() => renderer.unmount());
    }
  );

  it('keeps a newly appended survivor when the only older anchor moves to the right', async () => {
    const events = makeEvents(40);
    const pending = Object.assign(makeEvent('~sending', { isSending: true, txnId: 'local-1' }), {
      status: EventStatus.SENDING,
    });
    events.push(pending);
    const live = makeTimeline(events);
    const { renderer, room, emit } = await renderRoom(live);
    act(() => virtualPaginatorState.lastOptions?.onRangeChange({ start: 40, end: 41 }));
    expect(getRenderedEventIds(renderer)).toEqual(['~sending']);

    const arrival = makeEvent('$arrival');
    act(() => {
      events.push(arrival);
      emit(RoomEvent.Timeline, arrival, room, false, false, { timeline: live, liveEvent: true });
    });
    expect(getRenderedEventIds(renderer)).toEqual(['~sending', '$arrival']);

    act(() => {
      removeFromTimeline(emit, room, live, pending);
      Object.assign(pending, { getId: () => '$echo', isSending: () => false, status: null });
      events.push(pending);
      emit(RoomEvent.Timeline, pending, room, false, false, { timeline: live, liveEvent: true });
    });
    expect(getRenderedEventIds(renderer)).toEqual(['$arrival', '$echo']);
    act(() => renderer.unmount());
  });

  it.each(['visible', 'hidden', 'hidden with a filter change'] as const)(
    'keeps a historical window when its pending last row moves to live while %s',
    async (mode) => {
      const events = makeEvents(260);
      const pending = Object.assign(
        makeEvent('~sending', { ts: 80, isSending: true, txnId: 'local-1' }),
        { status: EventStatus.SENDING }
      );
      events.splice(80, 0, pending);
      const live = makeTimeline(events);
      const room = makeRoom({ liveTimeline: live });
      const emit = keepEveryListener(room);
      const { RoomTimeline } = await import('../RoomTimeline');
      const Controlled = createControlledRoomTimelineHarness(RoomTimeline as never);
      const resumeRanges: Array<{ start: number; end: number }> = [];
      const tree = (activityMode: 'visible' | 'hidden') =>
        // eslint-disable-next-line react/no-children-prop -- Activity requires children in its props type.
        React.createElement(React.Activity, {
          mode: activityMode,
          children: React.createElement(
            React.Profiler,
            {
              id: 'room window',
              onRender: () => {
                const range = virtualPaginatorState.lastOptions?.range;
                if (activityMode === 'visible' && range) resumeRanges.push(range);
              },
            },
            React.createElement(Controlled, { room })
          ),
        });
      let renderer!: ReturnType<typeof create>;
      await act(async () => {
        renderer = create(tree('visible'));
        await flushAsyncWork();
      });
      const show = async (activityMode: 'visible' | 'hidden') => {
        await act(async () => {
          renderer.update(tree(activityMode));
          await flushAsyncWork();
        });
      };
      act(() => virtualPaginatorState.lastOptions?.onRangeChange({ start: 40, end: 81 }));
      const shown = getRenderedEventIds(renderer);
      expect(shown[0]).toBe('$e40');
      expect(shown.at(-1)).toBe('~sending');
      if (mode !== 'visible') await show('hidden');
      if (mode === 'hidden with a filter change') {
        const readRows = vi.spyOn(live, 'getEvents');
        settingsState.showHiddenEvents = true;
        await show('hidden');
        expect(readRows).toHaveBeenCalled();
      }
      resumeRanges.length = 0;

      act(() => {
        removeFromTimeline(emit, room, live, pending);
        Object.assign(pending, { getId: () => '$echo', isSending: () => false, status: null });
        events.push(pending);
        emit(RoomEvent.Timeline, pending, room, false, false, { timeline: live, liveEvent: true });
      });
      if (mode !== 'visible') await show('visible');
      expect(resumeRanges.length).toBeGreaterThan(0);
      for (const range of resumeRanges) {
        expect(range.start).toBe(40);
        // The old projection can still show its 41st row before reconnect reads the SDK.
        expect([80, 81]).toContain(range.end);
      }
      expect(getRenderedEventIds(renderer)).toEqual(shown.slice(0, -1));
      act(() => renderer.unmount());
    }
  );

  it.each(['Jump to Latest', 'widening the window'])(
    'shows a backfilled Classic thread reply after %s',
    async (action) => {
      const root = makeEvent('$root', { ts: 1 });
      const live = makeTimeline([root, ...makeEvents(250), makeEvent('$tail', { ts: 300 })]);
      const known = makeEvent('$known', { ts: 280, threadRootId: '$root' });
      const thread = makeThread('$root', root, [known]);
      const room = Object.assign(makeRoom({ liveTimeline: live, threads: [thread] }), {
        threadsTimelineSets: [],
      });
      const timelineSet = thread.getUnfilteredTimelineSet();
      const threadTimeline = timelineSet.getLiveTimeline();
      Object.assign(thread, { liveTimeline: threadTimeline });
      const { renderer, emit } = await renderRoom(live, 'classic', { room });
      expect(getRenderedEventIds(renderer)).toContain('$known');
      act(() => virtualPaginatorState.lastOptions?.onRangeChange({ start: 0, end: 150 }));
      expect(getRenderedEventIds(renderer)).not.toContain('$tail');

      const backfill = makeEvent('$backfill', { ts: 270, threadRootId: '$root' });
      await act(async () => {
        timelineSet.addEventsToTimeline([backfill], true, false, threadTimeline, null);
        emit(RoomEvent.Timeline, backfill, room, true, false, {
          timeline: threadTimeline,
          liveEvent: false,
        });
        await flushAsyncWork();
      });
      expect(getRenderedEventIds(renderer)).not.toContain('$backfill');

      const { TimelineViewport } = await import('../TimelineViewport');
      await act(async () => {
        if (action === 'Jump to Latest') {
          const viewport = renderer.root.findByType(TimelineViewport);
          const { onJumpToLatest } = viewport.props as { onJumpToLatest: () => void };
          onJumpToLatest();
        } else {
          virtualPaginatorState.lastOptions?.onRangeChange(
            { start: 0, end: 253 },
            { start: 0, end: 150 }
          );
        }
        await flushAsyncWork();
      });
      expect(getRenderedEventIds(renderer)).toContain('$backfill');
      act(() => renderer.unmount());
    }
  );

  it('follows an arrival after a separate removal reaches the live end', async () => {
    const { isTimelineAtLiveEnd } = await vi.importActual<
      typeof import('../../event-store/timeline/timelineScrollUtils')
    >('../../event-store/timeline/timelineScrollUtils');
    isTimelineAtLiveEndMock.mockImplementation(isTimelineAtLiveEnd);
    const scrollElement = {
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      getBoundingClientRect: () => ({ top: 0, bottom: 600 }),
      querySelector: () => null,
      querySelectorAll: () => [],
      scrollHeight: 2000,
      clientHeight: 600,
      scrollTop: 1400,
      scrollTo: vi.fn(),
      style: {},
    };
    const events = makeEvents(230);
    const [target] = events.splice(29, 1);
    const live = makeTimeline(events);
    matrixClientMock.getEventTimeline.mockImplementationOnce(async () => {
      events.splice(29, 0, target!);
      return live;
    });
    const { renderer, room, emit } = await renderRoom(live, 'classic', {
      eventId: '$e29',
      scrollElement,
    });
    expect(edges(renderer)).toEqual(['$e0', '$e228']);
    act(() => removeFromTimeline(emit, room, live, events[229]!));
    expect(edges(renderer)).toEqual(['$e0', '$e228']);
    const pin = roomTimelineVirtualizerState.scrollToIndexMock;
    pin.mockClear();
    const arrival = makeEvent('$arrival', { ts: 40 });
    act(() => {
      events.push(arrival);
      emit(RoomEvent.Timeline, arrival, room, false, false, { timeline: live, liveEvent: true });
    });
    expect(edges(renderer)).toEqual(['$e0', '$arrival']);
    expect(pin).toHaveBeenCalledWith(roomTimelineVirtualizerState.lastOptions!.count - 1, {
      align: 'end',
    });
    act(() => renderer.unmount());
  });

  it('opens a fresh bounded window when the mounted room gets a limited reset', async () => {
    const history = makeEvents(220);
    const live = makeTimeline(history);
    const { renderer, room, emit } = await renderRoom(live);
    expect(edges(renderer)).toEqual(['$e20', '$e219']);
    const set = room.getUnfilteredTimelineSet();
    const next = makeTimeline([history[20]!, ...makeEvents(250, '$next')]);
    vi.spyOn(set, 'getLiveTimeline').mockReturnValue(next);
    act(() => emit(RoomEvent.TimelineReset, room, set));
    expect(edges(renderer)).toEqual(['$next50', '$next249']);
    act(() => renderer.unmount());
  });

  it.each([true, false])('bounds Classic reply merges on entry (initial: %s)', async (initial) => {
    const root = makeEvent('$root', { ts: 0 });
    const live = makeTimeline([root, ...makeEvents(3)]);
    const room = makeRoom({ liveTimeline: live });
    const replies = makeTimeline(
      Array.from({ length: 50 }, (_, i) =>
        makeEvent(`$reply${i}`, { ts: i + 10, threadRootId: '$root' })
      )
    );
    Object.assign(room.createThread('$root', root), { liveTimeline: replies });
    const viewModeControl: ViewModeControl = {};
    const { renderer } = await renderRoom(live, initial ? 'classic' : undefined, {
      room,
      viewModeControl,
    });
    if (!initial) {
      expect(edges(renderer)).toEqual(['$root', '$e2']);
      act(() => viewModeControl.setViewMode?.('classic'));
    }
    expect(getRenderedEventIds(renderer)).toEqual(['$reply46', '$reply47', '$reply48', '$reply49']);
    act(() => renderer.unmount());
  });

  it('centers a Classic permalink on its event rather than its unmerged room index', async () => {
    const root = makeEvent('$root', { ts: 1 });
    const target = makeEvent('$target', { ts: 500 });
    const events = [root, makeEvent('$last', { ts: 600 })];
    const live = makeTimeline(events);
    const room = makeRoom({ liveTimeline: live });
    const replies = makeTimeline(
      Array.from({ length: 300 }, (_, i) =>
        makeEvent(`$reply${i}`, { ts: i + 2, threadRootId: '$root' })
      )
    );
    Object.assign(room.createThread('$root', root), { liveTimeline: replies });
    matrixClientMock.getEventTimeline.mockImplementationOnce(async () => {
      events.splice(1, 0, target);
      return live;
    });
    const { renderer } = await renderRoom(live, 'classic', { room, eventId: '$target' });
    expect(edges(renderer)).toEqual(['$reply100', '$last']);
    expect(getRenderedEventIds(renderer).slice(-2)).toEqual(['$target', '$last']);
    act(() => renderer.unmount());
  });
});
