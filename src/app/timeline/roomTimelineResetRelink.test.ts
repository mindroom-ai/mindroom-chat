import { EventEmitter } from 'events';
import React from 'react';
import {
  createClient,
  Direction,
  MatrixEvent,
  Room,
  RoomEvent,
  EventTimeline,
} from 'matrix-js-sdk';
import { act, create } from 'react-test-renderer';
import { describe, expect, it, vi } from 'vitest';
import { getLinkedTimelines } from '../event-store/timeline/linkedTimelines';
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
    window: { anchors: [], followEnd: true },
  };
  const rebuiltTimeline: Timeline = {
    linkedTimelines: [newLiveTimeline],
    window: { anchors: [], followEnd: true },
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
    ['pinned', true, 1, true],
    ['scrolled up', false, 0, undefined],
    ['unknown', undefined, 0, undefined],
  ])(
    'keeps a %s reader bottom-pin state',
    (_label, atBottom, expectedCount, expectedFollowGrowth) => {
      const state = setup();
      const scrollToBottomRef: HarnessProps['scrollToBottomRef'] = {
        current: { count: 0, smooth: true },
      };
      state.mount({ isViewportAtBottomNow: () => atBottom, scrollToBottomRef });
      state.setLiveTimeline(state.newLiveTimeline);

      act(() => {
        state.room.emit(RoomEvent.TimelineReset, state.room, state.timelineSet);
      });

      expect(scrollToBottomRef.current.count).toBe(expectedCount);
      expect(scrollToBottomRef.current.smooth).toBe(!atBottom);
      expect(scrollToBottomRef.current.followGrowth).toBe(expectedFollowGrowth);
    }
  );

  it('recovers when the live timeline changed before the passive subscription', () => {
    const state = setup();
    state.setLiveTimeline(state.newLiveTimeline);

    state.mount();

    expect(state.setRelinkedTimeline).toHaveBeenCalledWith(state.rebuiltTimeline);
  });
});

const detached = ({ targetFirst = true } = {}) => {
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
  const target = makeEvent('$target', targetFirst ? 1 : 3);
  const first = makeEvent('$B', targetFirst ? 3 : 1);
  const last = makeEvent('$C', 4);
  const set = room.getUnfilteredTimelineSet();
  set.addLiveEvent(makeEvent('$old', 0), { addToState: false });
  const live = set.getLiveTimeline();
  const ctx = set.addTimeline();
  const window = { anchors: [], followEnd: false };
  set.addEventsToTimeline(targetFirst ? [first, target] : [target, first], true, false, ctx, null);
  ctx.setPaginationToken('forward', Direction.Forward);
  const sync = (batch = [target, first]) => room.addLiveEvents(batch, { addToState: false });
  const rebuildTimeline = vi.fn(() => ({
    linkedTimelines: getLinkedTimelines(set.getLiveTimeline()),
    window,
  }));
  const setRelinkedTimeline = vi.fn();
  const applyLoadedEventTimeline = vi.fn<HarnessProps['applyLoadedEventTimeline']>();
  const mount = async (overrides: Partial<HarnessProps> = {}) => {
    await act(async () => {
      create(
        React.createElement(Harness, {
          room,
          eventId: '$target',
          liveTimelineLinked: false,
          timeline: { linkedTimelines: [ctx], window },
          focusItemRef: { current: undefined },
          applyLoadedEventTimeline,
          rebuildTimeline,
          setRelinkedTimeline,
          isViewportAtBottomNow: () => false,
          scrollToBottomRef: { current: { count: 0, smooth: true } },
          ...overrides,
        })
      );
    });
  };
  return {
    mx,
    room,
    target,
    first,
    last,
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
  };
};

describe('useRoomTimelineResetRelink with a detached context', () => {
  it('keeps a display-only permalink until the SDK can rebind its exact row', async () => {
    const state = detached();
    const savedRow = new EventTimeline(state.timelineSet);
    savedRow.getEvents().push(state.target);
    await state.mount({
      timeline: {
        cachedPermalinkEventId: '$target',
        linkedTimelines: [savedRow],
        window: { anchors: [], followEnd: true },
      },
    });
    expect(state.setRelinkedTimeline).not.toHaveBeenCalled();
    await act(() => state.sync());
    expect(state.applyLoadedEventTimeline).toHaveBeenCalledWith('$target', [state.live], 1, {
      highlight: false,
      scrollTo: true,
    });
  });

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

  it.each([true, false])(
    'waits for an async live batch before handling a missing anchor (target arrives: %s)',
    async (targetArrives) => {
      const state = detached({ targetFirst: false });
      vi.spyOn(state.mx, 'supportsThreads').mockReturnValue(true);
      const reaction = new MatrixEvent({
        ...state.target.event,
        event_id: '$reaction',
        origin_server_ts: 2,
        type: 'm.reaction',
        content: { 'm.relates_to': { rel_type: 'm.annotation', event_id: '$parent', key: '+1' } },
      });
      // The fetched parent is itself an unresolved edit, so the reaction emits no live event.
      const parent = {
        ...state.target.event,
        event_id: '$parent',
        content: { 'm.relates_to': { rel_type: 'm.replace', event_id: '$original' } },
      };
      let resolveParent!: () => void;
      const fetchParent = vi.spyOn(state.mx, 'fetchRoomEvent').mockReturnValue(
        new Promise<typeof parent>((resolve) => {
          resolveParent = () => resolve(parent);
        })
      );
      await state.mount();

      let batch!: Promise<void>;
      await act(async () => {
        batch = state.sync([state.first, reaction, ...(targetArrives ? [state.target] : [])]);
      });
      expect(fetchParent).toHaveBeenCalledExactlyOnceWith(state.room.roomId, '$parent');
      expect(state.ctx.getEvents()).toEqual([]);
      expect(state.timelineSet.getTimelineForEvent('$target')).toBeNull();
      expect(state.setRelinkedTimeline).not.toHaveBeenCalled();
      expect(state.rebuildTimeline).not.toHaveBeenCalled();
      expect(state.applyLoadedEventTimeline).not.toHaveBeenCalled();

      await act(async () => {
        resolveParent();
        await batch;
      });
      if (targetArrives) {
        expect(state.applyLoadedEventTimeline).toHaveBeenCalledExactlyOnceWith(
          '$target',
          [state.live],
          2,
          { highlight: false, scrollTo: true }
        );
        expect(state.rebuildTimeline).not.toHaveBeenCalled();
        expect(state.setRelinkedTimeline).not.toHaveBeenCalled();
      } else {
        expect(state.live.getEvents().map((event) => event.getId())).toEqual(['$old', '$B']);
        expect(state.rebuildTimeline).toHaveBeenCalledOnce();
        expect(state.setRelinkedTimeline).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ linkedTimelines: [state.live] })
        );
        expect(state.applyLoadedEventTimeline).not.toHaveBeenCalled();
      }
    }
  );

  const syncFromOverlap = async (state: ReturnType<typeof detached>) => {
    await act(async () => {
      state.reset('old-forward');
      await state.sync([state.first, state.last]);
    });
    return state.timelineSet.getLiveTimeline();
  };

  it('rebinds at the focused event when a limited batch links the retained context', async () => {
    const state = detached();
    await state.mount({ eventId: undefined, focusItemRef: { current: { eventId: '$target' } } });
    const live = await syncFromOverlap(state);

    expect(state.applyLoadedEventTimeline).toHaveBeenCalledExactlyOnceWith(
      '$target',
      [state.ctx, live],
      0,
      { highlight: false, scrollTo: true }
    );
    expect(state.rebuildTimeline).not.toHaveBeenCalled();
  });

  it('rebuilds the linked chain when retained context joins live without an anchor', async () => {
    const state = detached();
    await state.mount({ eventId: undefined });
    const live = await syncFromOverlap(state);

    expect(state.ctx.getNeighbouringTimeline(Direction.Forward)).toBe(live);
    expect(state.rebuildTimeline).toHaveBeenCalledOnce();
    expect(state.setRelinkedTimeline).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ linkedTimelines: [state.ctx, live] })
    );
    expect(state.applyLoadedEventTimeline).not.toHaveBeenCalled();
  });

  it('keeps sparse context with no forward token detached on mount', async () => {
    const state = detached();
    await state.sync([state.later]);
    state.ctx.setPaginationToken(null, Direction.Forward);
    state.live.setPaginationToken('live_back', Direction.Backward);

    await state.mount();

    expect(state.timelineSet.getTimelineForEvent('$target')).toBe(state.ctx);
    expect(state.ctx.getNeighbouringTimeline(Direction.Forward)).toBeNull();
    expect(state.rebuildTimeline).not.toHaveBeenCalled();
    expect(state.setRelinkedTimeline).not.toHaveBeenCalled();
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
