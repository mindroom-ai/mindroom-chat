import { EventEmitter } from 'events';
import React from 'react';
import {
  createClient,
  Direction,
  MatrixEvent,
  Room,
  RoomEvent,
  type EventTimeline,
} from 'matrix-js-sdk';
import { act, create } from 'react-test-renderer';
import { describe, expect, it, vi } from 'vitest';
import { getEmptyTimeline, type Timeline } from '../event-store/timeline/timelinePagination';
import { useRoomTimelineResetRelink } from './roomTimelineResetRelink';

const makeEventTimeline = (): EventTimeline => ({ __timeline: true }) as unknown as EventTimeline;

const makeRoom = (initialLiveTimeline: EventTimeline) => {
  let liveTimeline = initialLiveTimeline;
  const timelineSet = { getLiveTimeline: () => liveTimeline };
  const room = Object.assign(new EventEmitter(), {
    roomId: '!room:example.org',
    getUnfilteredTimelineSet: () => timelineSet,
  }) as unknown as Room & EventEmitter;
  return {
    room,
    setLiveTimeline: (next: EventTimeline) => {
      liveTimeline = next;
    },
    timelineSet,
  };
};

type HarnessProps = Parameters<typeof useRoomTimelineResetRelink>[0];

const Harness = (props: HarnessProps) => {
  useRoomTimelineResetRelink(props);
  return null;
};

const setup = () => {
  const oldLiveTimeline = makeEventTimeline();
  const newLiveTimeline = makeEventTimeline();
  const { room, setLiveTimeline, timelineSet } = makeRoom(oldLiveTimeline);
  const timeline: Timeline = {
    linkedTimelines: [oldLiveTimeline],
    range: { start: 0, end: 1 },
  };
  const rebuiltTimeline: Timeline = {
    linkedTimelines: [newLiveTimeline],
    range: { start: 0, end: 1 },
  };
  const rebuildTimeline = vi.fn(() => rebuiltTimeline);
  const setRelinkedTimeline = vi.fn();
  const mount = (overrides: Partial<HarnessProps> = {}) => {
    act(() => {
      create(
        React.createElement(Harness, {
          room,
          timeline,
          liveTimelineLinked: true,
          rebuildTimeline,
          setRelinkedTimeline,
          focusItemRef: { current: undefined },
          applyLoadedEventTimeline: vi.fn(),
          paginateLiveBack: vi.fn(),
          isViewportAtBottomNow: () => false,
          scrollToBottomRef: { current: { count: 0, smooth: true } },
          ...overrides,
        })
      );
    });
  };
  return {
    newLiveTimeline,
    rebuildTimeline,
    rebuiltTimeline,
    room,
    setLiveTimeline,
    setRelinkedTimeline,
    timelineSet,
    mount,
  };
};

describe('useRoomTimelineResetRelink', () => {
  it('rebuilds an orphaned room timeline once across duplicate reset events', () => {
    const state = setup();
    state.mount();
    state.setLiveTimeline(state.newLiveTimeline);

    act(() => {
      state.room.emit(RoomEvent.TimelineReset, state.room, state.timelineSet);
      state.room.emit(RoomEvent.TimelineReset, state.room, state.timelineSet);
    });

    expect(state.rebuildTimeline).toHaveBeenCalledTimes(1);
    expect(state.setRelinkedTimeline).toHaveBeenCalledWith(state.rebuiltTimeline);
  });

  it.each([
    ['linked timeline', {}, false, false],
    ['thread view', { threadId: '$thread' }, true, false],
    ['event view', { eventId: '$event' }, true, false],
    ['different timeline set', {}, true, true],
  ])('ignores %s resets', (_label, overrides, orphaned, foreignSet) => {
    const state = setup();
    state.mount(overrides);
    if (orphaned) state.setLiveTimeline(state.newLiveTimeline);

    act(() => {
      state.room.emit(
        RoomEvent.TimelineReset,
        state.room,
        foreignSet ? { getLiveTimeline: () => state.newLiveTimeline } : state.timelineSet
      );
    });

    expect(state.setRelinkedTimeline).not.toHaveBeenCalled();
  });

  it.each([
    ['pinned', true, 1],
    ['scrolled up', false, 0],
  ])('keeps a %s reader bottom-pin state', (_label, atBottom, expectedCount) => {
    const state = setup();
    const scrollToBottomRef = { current: { count: 0, smooth: true } };
    state.mount({ isViewportAtBottomNow: () => atBottom, scrollToBottomRef });
    state.setLiveTimeline(state.newLiveTimeline);

    act(() => {
      state.room.emit(RoomEvent.TimelineReset, state.room, state.timelineSet);
    });

    expect(scrollToBottomRef.current.count).toBe(expectedCount);
    expect(scrollToBottomRef.current.smooth).toBe(!atBottom);
  });

  it('recovers when the live timeline changed before the passive subscription', () => {
    const state = setup();
    state.setLiveTimeline(state.newLiveTimeline);

    state.mount();

    expect(state.setRelinkedTimeline).toHaveBeenCalledWith(state.rebuiltTimeline);
  });
});

const detached = () => {
  const userId = '@alice:example.org';
  const mx = createClient({ baseUrl: 'https://example.org', userId, timelineSupport: true });
  const room = new Room('!room:example.org', mx, userId, { timelineSupport: true });
  const makeEvent = (id: string, ts: number) =>
    new MatrixEvent({
      event_id: id,
      room_id: room.roomId,
      sender: userId,
      type: 'm.room.message',
      origin_server_ts: ts,
      content: { msgtype: 'm.text', body: id },
    });
  const target = makeEvent('$target', 1);
  const first = makeEvent('$B', 3);
  const last = makeEvent('$C', 4);
  const set = room.getUnfilteredTimelineSet();
  set.addLiveEvent(makeEvent('$old', 0), { addToState: false });
  const live = set.getLiveTimeline();
  const ctx = set.addTimeline();
  const range = { start: 0, end: 2 };
  set.addEventsToTimeline([first, target], true, false, ctx, null);
  ctx.setPaginationToken('forward', Direction.Forward);
  const sync = (batch = [target, first]) => room.addLiveEvents(batch, { addToState: false });
  const rebuildTimeline = vi.fn(() => ({ linkedTimelines: [set.getLiveTimeline()], range }));
  const setRelinkedTimeline = vi.fn();
  const applyLoadedEventTimeline = vi.fn<HarnessProps['applyLoadedEventTimeline']>();
  const paginateLiveBack = vi.fn<HarnessProps['paginateLiveBack']>().mockResolvedValue(false);
  const mount = async (overrides: Partial<HarnessProps> = {}) => {
    await act(async () => {
      create(
        React.createElement(Harness, {
          room,
          eventId: '$target',
          liveTimelineLinked: false,
          timeline: { linkedTimelines: [ctx], range },
          focusItemRef: { current: undefined },
          applyLoadedEventTimeline,
          rebuildTimeline,
          setRelinkedTimeline,
          paginateLiveBack,
          isViewportAtBottomNow: () => false,
          scrollToBottomRef: { current: { count: 0, smooth: true } },
          ...overrides,
        })
      );
    });
  };
  return {
    target,
    first,
    last,
    earlier: makeEvent('$earlier', 2),
    later: makeEvent('$later', 5),
    live,
    ctx,
    timelineSet: set,
    reset: (forwardToken?: string) => room.resetLiveTimeline('back', forwardToken),
    sync,
    mount,
    rebuildTimeline,
    setRelinkedTimeline,
    applyLoadedEventTimeline,
    paginateLiveBack,
  };
};

describe('useRoomTimelineResetRelink with a detached context', () => {
  it('coalesces the sync batch and rebinds at the target without rebuilding', async () => {
    const state = detached();
    state.applyLoadedEventTimeline.mockImplementation(() => {
      expect(state.live.getEvents().at(-1)?.getId()).toBe('$B');
    });
    await state.mount();
    await act(() => state.sync());
    expect(state.applyLoadedEventTimeline).toHaveBeenCalledExactlyOnceWith(
      '$target',
      [state.live],
      1,
      { highlight: false, scrollTo: true }
    );
    expect(state.rebuildTimeline).not.toHaveBeenCalled();
  });

  it('rebinds at the retained target when a limited batch starts inside context', async () => {
    const state = detached();
    await state.mount();
    await act(async () => {
      state.reset('old-forward');
      await state.sync([state.first, state.last]);
    });

    const live = state.timelineSet.getLiveTimeline();
    expect(state.applyLoadedEventTimeline).toHaveBeenCalledExactlyOnceWith(
      '$target',
      [state.ctx, live],
      0,
      { highlight: false, scrollTo: true }
    );
    expect(state.rebuildTimeline).not.toHaveBeenCalled();
    expect(state.paginateLiveBack).not.toHaveBeenCalled();
  });

  const truncateContext = async (state: ReturnType<typeof detached>) => {
    await act(async () => {
      state.reset('old-forward');
      // The new live timeline starts before the first overlapping event, but after the target.
      await state.sync([state.earlier, state.first]);
    });
    return state.timelineSet.getLiveTimeline();
  };

  it('follows advancing backward tokens and rebinds at the target even on the last page', async () => {
    const state = detached();
    let finishFirstPage!: () => void;
    state.paginateLiveBack
      .mockImplementationOnce(
        (edge) =>
          new Promise((resolve) => {
            expect(edge.getPaginationToken(Direction.Backward)).toBe('back');
            finishFirstPage = () => {
              edge.setPaginationToken('next', Direction.Backward);
              resolve(true);
            };
          })
      )
      .mockImplementationOnce(async (edge) => {
        expect(edge.getPaginationToken(Direction.Backward)).toBe('next');
        state.timelineSet.addEventsToTimeline([state.target], true, false, edge, null);
        return false;
      });
    await state.mount();
    const live = await truncateContext(state);
    expect(state.ctx.getEvents().map((event) => event.getId())).toEqual(['$target']);
    expect(state.ctx.getPaginationToken(Direction.Forward)).toBeNull();
    expect(state.ctx.getNeighbouringTimeline(Direction.Forward)).toBeNull();
    expect(state.paginateLiveBack).toHaveBeenCalledExactlyOnceWith(live);
    expect(state.applyLoadedEventTimeline).not.toHaveBeenCalled();

    await act(() => state.sync([state.last]));
    expect(state.paginateLiveBack).toHaveBeenCalledOnce();
    await act(async () => finishFirstPage());
    expect(state.paginateLiveBack.mock.calls).toEqual([[live], [live]]);
    expect(state.applyLoadedEventTimeline).toHaveBeenCalledExactlyOnceWith(
      '$target',
      [state.ctx, live],
      0,
      { highlight: false, scrollTo: true }
    );
    expect(state.rebuildTimeline).not.toHaveBeenCalled();
  });

  it.each([true, false])(
    'stops after an unchanged token or a terminal page (more: %s)',
    async (more) => {
      const state = detached();
      state.paginateLiveBack.mockImplementation(async (edge) => {
        if (!more) edge.setPaginationToken('next', Direction.Backward);
        return more;
      });
      await state.mount();
      const live = await truncateContext(state);
      await act(() => state.sync([state.later]));
      expect(state.paginateLiveBack).toHaveBeenCalledExactlyOnceWith(live);
      expect(state.applyLoadedEventTimeline).not.toHaveBeenCalled();
    }
  );

  it('pages the oldest segment of the live chain when live already has a backward neighbour', async () => {
    const state = detached();
    state.live.setPaginationToken('older', Direction.Backward);
    await state.mount();
    await act(async () => {
      state.reset('old-forward');
      const live = state.timelineSet.getLiveTimeline();
      state.live.setNeighbouringTimeline(live, Direction.Forward);
      live.setNeighbouringTimeline(state.live, Direction.Backward);
      await state.sync([state.earlier, state.first]);
    });

    expect(state.paginateLiveBack).toHaveBeenCalledExactlyOnceWith(state.live);
    expect(state.applyLoadedEventTimeline).not.toHaveBeenCalled();
  });

  it('recovers a promotion before subscribing, using the current focus without a route', async () => {
    const state = detached();
    await state.sync();
    await state.mount({ eventId: undefined, focusItemRef: { current: { eventId: '$target' } } });
    expect(state.applyLoadedEventTimeline).toHaveBeenCalledExactlyOnceWith(
      '$target',
      [state.live],
      1,
      { highlight: false, scrollTo: true }
    );
  });

  it.each([
    ['$B', '$B', 2],
    ['$missing', '$target', 1],
  ])(
    'uses the focused event %s if it is in the live chain, otherwise the route',
    async (focus, anchor, index) => {
      const state = detached();
      await state.mount({ focusItemRef: { current: { eventId: focus } } });
      await act(() => state.sync());

      expect(state.applyLoadedEventTimeline).toHaveBeenCalledExactlyOnceWith(
        anchor,
        [state.live],
        index,
        { highlight: false, scrollTo: true }
      );
      expect(state.rebuildTimeline).not.toHaveBeenCalled();
    }
  );

  it('rebuilds a detached non-route view after a full reset with no live events', async () => {
    const state = detached();
    await state.mount({ eventId: undefined, focusItemRef: { current: { eventId: '$B' } } });
    await act(async () => {
      state.reset();
    });

    const live = state.timelineSet.getLiveTimeline();
    expect(live.getEvents()).toEqual([]);
    expect(state.timelineSet.getTimelines()).not.toContain(state.ctx);
    expect(state.setRelinkedTimeline).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ linkedTimelines: [live] })
    );
    expect(state.applyLoadedEventTimeline).not.toHaveBeenCalled();
  });

  it('keeps a detached view that survives a limited reset with no live events', async () => {
    const state = detached();
    await state.mount({ eventId: undefined });
    await act(async () => {
      state.reset('forward');
    });

    expect(state.timelineSet.getLiveTimeline().getEvents()).toEqual([]);
    expect(state.timelineSet.getTimelines()).toContain(state.ctx);
    expect(state.paginateLiveBack).not.toHaveBeenCalled();
    expect(state.rebuildTimeline).not.toHaveBeenCalled();
    expect(state.applyLoadedEventTimeline).not.toHaveBeenCalled();
  });

  it('rebuilds if the displayed segment drains without a live anchor', async () => {
    const state = detached();
    await state.mount({ eventId: '$missing' });
    await act(() => state.sync());
    expect(state.setRelinkedTimeline).toHaveBeenCalledExactlyOnceWith(
      state.rebuildTimeline.mock.results[0]?.value
    );
    expect(state.applyLoadedEventTimeline).not.toHaveBeenCalled();
  });

  it.each(['open in flight', 'historical permalink', 'thread view'])(
    'does not interfere with a %s',
    async (mode) => {
      const state = detached();
      await state.mount(
        mode === 'open in flight'
          ? { timeline: getEmptyTimeline() }
          : mode === 'thread view'
            ? { threadId: '$thread' }
            : {}
      );
      await act(() => state.sync(mode === 'historical permalink' ? [state.later] : undefined));
      expect(state.applyLoadedEventTimeline).not.toHaveBeenCalled();
      expect(state.rebuildTimeline).not.toHaveBeenCalled();
    }
  );
});
