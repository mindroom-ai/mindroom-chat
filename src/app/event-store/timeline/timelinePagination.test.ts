import { Direction, EventStatus, MatrixEvent, type EventTimeline } from 'matrix-js-sdk';
import { describe, expect, it } from 'vitest';
import {
  anchorTimelineWindow,
  captureTimelineRows,
  resolveTimelineWindow,
  getEmptyTimeline,
  getFocusedRoomEventIndex,
  adoptLinkedTimelines,
  type Timeline,
} from './timelinePagination';
import { getFirstLinkedTimeline, getLinkedTimelines } from './linkedTimelines';

const makeEvent = (eventId: string) => new MatrixEvent({ event_id: eventId });

const makeTimeline = () =>
  ({
    getEvents: () => [],
    getNeighbouringTimeline: () => null,
  }) as never;

const makeLinkedTimeline = () => {
  const neighbours = new Map<Direction, EventTimeline>();
  const timeline = {
    getEvents: () => [],
    getNeighbouringTimeline: (direction: Direction) => neighbours.get(direction) ?? null,
  } as unknown as EventTimeline;

  return {
    timeline,
    setNeighbour: (direction: Direction, neighbour: EventTimeline) => {
      neighbours.set(direction, neighbour);
    },
  };
};

describe('timeline pagination helpers', () => {
  const rows = ['$old', '$first', '$middle', '$last', '$new'].map(makeEvent);
  const shown = (
    next: typeof rows,
    window = getEmptyTimeline().window,
    live = true,
    classic = false
  ) => {
    const { start, end } = resolveTimelineWindow(window, next, live, 2, classic);
    return next.slice(start, end).map((row) => row.getId());
  };

  it('opens at the bounded newest rows when no anchors survive', () => {
    expect(shown(rows)).toEqual(['$last', '$new']);
    expect(shown(rows.slice(0, 1))).toEqual(['$old']);
    const window = anchorTimelineWindow(captureTimelineRows(rows), { start: 1, end: 3 }, false);
    expect(shown([rows[0]!, ...rows.slice(3)], window)).toEqual(['$last', '$new']);
    expect(shown([], window)).toEqual([]);
  });

  it.each([false, true])(
    'keeps the opposite edge and takes the nearest survivors in chain order (Classic: %s)',
    (classic) => {
      const window = anchorTimelineWindow(captureTimelineRows(rows), { start: 1, end: 4 }, false);
      expect(
        shown(
          rows.filter((row) => row !== rows[1]),
          window,
          true,
          classic
        )
      ).toEqual(['$middle', '$last']);
      expect(
        shown(
          rows.filter((row) => row !== rows[3]),
          window,
          true,
          classic
        )
      ).toEqual(['$first', '$middle']);
    }
  );

  it.each([false, true])(
    'keeps a stationary own-send anchor when an intervening row becomes visible (echo in batch: %s)',
    (echoInBatch) => {
      const old = makeEvent('$old');
      const own = makeEvent(echoInBatch ? '~send' : '$own');
      own.setTxnId('local-1');
      if (echoInBatch) own.setStatus(EventStatus.SENDING);
      const latest = makeEvent('$latest');
      const window = anchorTimelineWindow(
        captureTimelineRows([old, own, latest]),
        { start: 1, end: 3 },
        true
      );

      if (echoInBatch) own.handleRemoteEcho({ event_id: '$own' });
      const membership = new MatrixEvent({ type: 'm.room.member', event_id: '$membership' });
      expect(shown([old, own, membership, latest], window)).toEqual([
        '$own',
        '$membership',
        '$latest',
      ]);
    }
  );

  it('keeps a pending edge when an outside pending row crosses it', () => {
    const outside = makeEvent('~outside');
    const first = makeEvent('~first');
    outside.setStatus(EventStatus.SENDING);
    first.setStatus(EventStatus.SENDING);
    const latest = makeEvent('$latest');
    const window = anchorTimelineWindow(
      captureTimelineRows([outside, first, latest]),
      { start: 1, end: 3 },
      true
    );

    outside.handleRemoteEcho({ event_id: '$echo' });
    expect(shown([first, latest, outside], window)).toEqual(['~first', '$latest', '$echo']);
  });

  it('does not import a detached context tail until the reader pages into it', () => {
    const window = anchorTimelineWindow(
      captureTimelineRows(rows.slice(0, -1)),
      { start: 1, end: 4 },
      false
    );
    expect(shown(rows, window, false)).toEqual(['$first', '$middle', '$last']);
    expect(shown(rows, window)).toEqual(['$first', '$middle', '$last']);
  });

  it('resolves focused events against the filtered room order', () => {
    expect(getFocusedRoomEventIndex([makeEvent('$a'), makeEvent('$b')], '$b', 5)).toBe(1);
    expect(getFocusedRoomEventIndex([makeEvent('$a')], '$missing', 5)).toBe(5);
    expect(getFocusedRoomEventIndex([makeEvent('$a')], undefined, 5)).toBe(5);
  });

  it('builds an empty timeline placeholder', () => {
    expect(getEmptyTimeline()).toEqual({
      linkedTimelines: [],
      window: { anchors: [], followEnd: false },
    });
  });

  it('falls back to the starting timeline when backward links form a cycle', () => {
    const first = makeLinkedTimeline();
    const second = makeLinkedTimeline();
    first.setNeighbour(Direction.Backward, second.timeline);
    second.setNeighbour(Direction.Backward, first.timeline);

    expect(getFirstLinkedTimeline(first.timeline, Direction.Backward)).toBe(first.timeline);
  });

  it('walks a deep valid backward chain without consuming the call stack', () => {
    const linkedTimelines = Array.from({ length: 20_000 }, makeLinkedTimeline);
    for (let index = 1; index < linkedTimelines.length; index += 1) {
      linkedTimelines[index]!.setNeighbour(
        Direction.Backward,
        linkedTimelines[index - 1]!.timeline
      );
    }

    expect(
      getFirstLinkedTimeline(
        linkedTimelines[linkedTimelines.length - 1]!.timeline,
        Direction.Backward
      )
    ).toBe(linkedTimelines[0]!.timeline);
  });

  it('collects each timeline once when forward links form a cycle', () => {
    let forwardReads = 0;
    const timeline = {
      getEvents: () => [],
      getNeighbouringTimeline: (direction: Direction) => {
        if (direction === Direction.Backward) return null;
        forwardReads += 1;
        if (forwardReads > 2) throw new Error('forward cycle was not stopped');
        return timeline;
      },
    } as unknown as EventTimeline;

    expect(getLinkedTimelines(timeline)).toEqual([timeline]);
    expect(forwardReads).toBe(1);
  });

  it('does not replace a newer linked chain with a stale pagination result', () => {
    const staleTimeline = makeTimeline();
    const focusedTimeline = makeTimeline();
    const focusedState: Timeline = {
      linkedTimelines: [focusedTimeline],
      window: { anchors: [makeEvent('$focus')], followEnd: false },
    };
    let currentState = focusedState;

    adoptLinkedTimelines(
      (update) => {
        currentState = typeof update === 'function' ? update(currentState) : update;
      },
      [staleTimeline],
      staleTimeline
    );

    expect(currentState).toBe(focusedState);
  });
});
