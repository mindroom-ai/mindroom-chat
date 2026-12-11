import { EventEmitter } from 'events';
import React, { type Dispatch, type SetStateAction } from 'react';
import { createClient, MatrixEvent, Room, RoomEvent, type EventTimeline } from 'matrix-js-sdk';
import { act, create } from 'react-test-renderer';
import { describe, expect, it, vi } from 'vitest';
import { getEmptyTimeline, type Timeline } from '../event-store/timeline/timelinePagination';
import {
  useDetachedRoomTimelineRelink,
  useRoomTimelineResetRelink,
} from './roomTimelineResetRelink';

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

type HarnessProps = {
  room: Room;
  threadId?: string;
  eventId?: string;
  timeline: Timeline;
  rebuildTimeline: () => Timeline;
  setTimeline: Dispatch<SetStateAction<Timeline>>;
  atBottom?: boolean;
  scrollToBottomRef?: { current: { count: number; smooth: boolean } };
};

const Harness = ({
  room,
  threadId,
  eventId,
  timeline,
  rebuildTimeline,
  setTimeline,
  atBottom = false,
  scrollToBottomRef = { current: { count: 0, smooth: true } },
}: HarnessProps) => {
  useRoomTimelineResetRelink({
    room,
    threadId,
    eventId,
    timeline,
    rebuildTimeline,
    setTimeline,
    isViewportAtBottomNow: () => atBottom,
    scrollToBottomRef,
  });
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
  const setTimeline = vi.fn();
  const mount = (overrides: Partial<HarnessProps> = {}) => {
    act(() => {
      create(
        React.createElement(Harness, {
          room,
          timeline,
          rebuildTimeline,
          setTimeline,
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
    setTimeline,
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
    expect(state.setTimeline).toHaveBeenCalledWith(state.rebuiltTimeline);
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

    expect(state.setTimeline).not.toHaveBeenCalled();
  });

  it.each([
    ['pinned', true, 1],
    ['scrolled up', false, 0],
  ])('keeps a %s reader bottom-pin state', (_label, atBottom, expectedCount) => {
    const state = setup();
    const scrollToBottomRef = { current: { count: 0, smooth: true } };
    state.mount({ atBottom, scrollToBottomRef });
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

    expect(state.setTimeline).toHaveBeenCalledWith(state.rebuiltTimeline);
  });
});

const detached = () => {
  const userId = '@alice:example.org';
  const mx = createClient({ baseUrl: 'https://example.org', userId, timelineSupport: true });
  const room = new Room('!room:example.org', mx, userId, { timelineSupport: true });
  const events = ['$old', '$msg1', '$msg2', '$later'].map(
    (id, i) =>
      new MatrixEvent({
        event_id: id,
        room_id: room.roomId,
        sender: userId,
        type: 'm.room.message',
        origin_server_ts: i,
        content: { msgtype: 'm.text', body: id },
      })
  );
  const set = room.getUnfilteredTimelineSet();
  set.addLiveEvent(events[0]!, { addToState: false });
  const live = set.getLiveTimeline();
  const ctx = set.addTimeline();
  const range = { start: 0, end: 2 };
  set.addEventsToTimeline(events.slice(1, 3).reverse(), true, false, ctx, null);
  const sync = (batch = events.slice(1, 3)) => room.addLiveEvents(batch, { addToState: false });
  const rebuildTimeline = vi.fn(() => ({ linkedTimelines: [set.getLiveTimeline()], range }));
  const setRelinkedTimeline = vi.fn();
  const applyLoadedEventTimeline =
    vi.fn<Parameters<typeof useDetachedRoomTimelineRelink>[0]['applyLoadedEventTimeline']>();
  const mount = async (
    overrides: Partial<Parameters<typeof useDetachedRoomTimelineRelink>[0]> = {}
  ) => {
    const DetachedHarness = () => {
      useDetachedRoomTimelineRelink({
        room,
        eventId: '$msg1',
        timeline: { linkedTimelines: [ctx], range },
        focusItemRef: { current: undefined },
        applyLoadedEventTimeline,
        rebuildTimeline,
        setRelinkedTimeline,
        ...overrides,
      });
      return null;
    };
    await act(async () => {
      create(React.createElement(DetachedHarness));
    });
  };
  return {
    events,
    live,
    ctx,
    timelineSet: set,
    reset: (forwardToken?: string) => room.resetLiveTimeline('back', forwardToken),
    sync,
    mount,
    rebuildTimeline,
    setRelinkedTimeline,
    applyLoadedEventTimeline,
  };
};

describe('useDetachedRoomTimelineRelink', () => {
  it('coalesces the sync batch and rebinds at the target without rebuilding', async () => {
    const state = detached();
    state.applyLoadedEventTimeline.mockImplementation(() => {
      expect(state.live.getEvents().at(-1)?.getId()).toBe('$msg2');
    });
    await state.mount();
    await act(() => state.sync());
    expect(state.applyLoadedEventTimeline).toHaveBeenCalledExactlyOnceWith(
      '$msg1',
      [state.live],
      1,
      { highlight: false, scrollTo: true }
    );
    expect(state.rebuildTimeline).not.toHaveBeenCalled();
  });

  it('recovers a promotion before subscribing, using the current focus without a route', async () => {
    const state = detached();
    await state.sync();
    await state.mount({ eventId: undefined, focusItemRef: { current: { eventId: '$msg1' } } });
    expect(state.applyLoadedEventTimeline).toHaveBeenCalledExactlyOnceWith(
      '$msg1',
      [state.live],
      1,
      { highlight: false, scrollTo: true }
    );
  });

  it.each([
    ['$msg2', '$msg2', 2],
    ['$missing', '$msg1', 1],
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
    await state.mount({ eventId: undefined, focusItemRef: { current: { eventId: '$msg2' } } });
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
      await act(() =>
        state.sync(mode === 'historical permalink' ? state.events.slice(-1) : undefined)
      );
      expect(state.applyLoadedEventTimeline).not.toHaveBeenCalled();
      expect(state.rebuildTimeline).not.toHaveBeenCalled();
    }
  );
});
