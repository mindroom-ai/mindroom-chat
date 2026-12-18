// @vitest-environment jsdom
import { useLayoutEffect, useState } from 'react';
import { MatrixEvent } from 'matrix-js-sdk';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as deepTrace from '../diagnostics/deepTrace';
import * as timelineDebug from '../diagnostics/timelineDebug';
import { reactionOrEditEvent } from '../matrix/room';
import { createBottomFollowOwner } from './bottomFollowOwner';
import { createThreadViewportTrace, type ThreadViewportTrace } from './threadViewportTrace';
import { useTimelineLiveEnd } from './timelineLiveEnd';
import { THREAD_REVEAL_AFTER_MS, useThreadOpeningReveal } from './useThreadOpeningReveal';

type Geometry = {
  scrollHeight: number;
  clientHeight: number;
  scrollTop: number;
  mounted?: number[];
};
const scrollArea = ({ mounted = [20], ...geometry }: Geometry) => {
  const area = document.createElement('div');
  Object.defineProperties(
    area,
    Object.fromEntries(Object.entries(geometry).map(([key, value]) => [key, { value }]))
  );
  for (const index of mounted) {
    const tile = document.createElement('div');
    tile.dataset.index = `${index}`;
    tile.dataset.messageId = `$${index}`;
    area.append(tile);
  }
  return area;
};
const messages = (count: number) =>
  Array.from(
    { length: count },
    (_, index) =>
      new MatrixEvent({
        event_id: `$${index}`,
        type: 'm.room.message',
        content: { body: `${index}` },
      })
  );
const edit = (index: number) =>
  new MatrixEvent({
    event_id: `$edit${index}`,
    type: 'm.room.message',
    content: { body: '* edited', 'm.relates_to': { rel_type: 'm.replace', event_id: '$1' } },
  });

const present = vi.fn();
let opening: ReturnType<typeof useThreadOpeningReveal>;
let owner: ReturnType<typeof createBottomFollowOwner>;
function Harness({
  trace,
  visit = '!room|$thread',
  opensAtLatest = true,
  rows = messages(21),
  geometry,
  selecting = false,
}: {
  trace?: ThreadViewportTrace;
  visit?: string;
  opensAtLatest?: boolean;
  rows?: MatrixEvent[];
  geometry: Geometry;
  selecting?: boolean;
}) {
  const [bottomFollow] = useState(createBottomFollowOwner);
  owner = bottomFollow;
  const area = scrollArea(geometry);
  opening = useThreadOpeningReveal({
    visit,
    trace,
    opensAtLatest,
    selectUnread: selecting,
    bottomFollow,
    rowCount: rows.length,
    scrollRef: { current: area },
    onPresented: present,
  });
  const { complete, phase } = opening;
  useLayoutEffect(() => {
    bottomFollow.commitThreadVisit(visit, opensAtLatest, () => complete.current('canceled'));
  }, [bottomFollow, complete, opensAtLatest, visit]);
  const last = rows.findLastIndex((row) => !reactionOrEditEvent(row));
  useTimelineLiveEnd({
    surface: 'thread',
    bottomFollow,
    scrollElement: area,
    threadOpening: {
      visit,
      hasRows: rows.length > 0,
      lastTile: last,
      ...(phase === 'placing' && !selecting ? { landed: () => complete.current('landed') } : {}),
      scrollThreadToEnd: () => undefined,
      setAtBottom: () => undefined,
    },
  });
  return null;
}

const AT_TOP = { scrollHeight: 2400, clientHeight: 800, scrollTop: 0 };
const AT_END = { scrollHeight: 2400, clientHeight: 800, scrollTop: 1600 };

describe('useThreadOpeningReveal', () => {
  let renderer: ReactTestRenderer | undefined;
  const render = (props: Parameters<typeof Harness>[0]) =>
    act(() => {
      if (renderer) renderer.update(<Harness {...props} />);
      else renderer = create(<Harness {...props} />);
    });

  beforeEach(() => {
    vi.useFakeTimers();
    present.mockClear();
  });
  afterEach(() => {
    act(() => renderer?.unmount());
    renderer = undefined;
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('waits for the measured end and its last tile, then keeps the thread shown', () => {
    render({ geometry: AT_TOP });
    expect(opening.phase).toBe('placing');
    render({ geometry: { ...AT_END, mounted: [0, 1, 2] } });
    expect(opening.phase).toBe('placing');
    render({ geometry: AT_END });
    expect(opening.phase).toBe('shown');
    render({ geometry: AT_TOP });
    expect(opening.phase).toBe('shown');
  });

  it('shows a targeted open at once', () => {
    render({ geometry: AT_TOP, opensAtLatest: false });
    expect(opening.phase).toBe('shown');
  });

  it('keeps an empty list hidden, then shows a short thread that fits', () => {
    const geometry = { scrollHeight: 800, clientHeight: 800, scrollTop: 0, mounted: [0, 1] };
    render({ geometry, rows: [] });
    expect(opening.phase).toBe('placing');
    render({ geometry, rows: messages(2) });
    expect(opening.phase).toBe('shown');
  });

  it('shows the rows at Latest even when the trailing edits have no tiles', () => {
    const rows = [...messages(21), edit(21), edit(22), edit(23)];
    render({ geometry: { ...AT_END, mounted: [0, 1, 2] }, rows });
    expect(opening.phase).toBe('placing');
    render({ geometry: { ...AT_END, mounted: [18, 19, 20] }, rows });
    expect(opening.phase).toBe('shown');
  });

  it.each(['landed', 'canceled', 'deadline'] as const)(
    'reveals once on %s, but only a landing commits the frozen receipt',
    (reason) => {
      const trace = vi.fn<ThreadViewportTrace>();
      render({ geometry: AT_TOP, selecting: true, trace });
      act(() => {
        vi.advanceTimersByTime(THREAD_REVEAL_AFTER_MS - 1);
      });
      const events = messages(2);
      const receipt = { events, target: events[1] };
      act(() => opening.choose({ eventId: '$1', receipt }));
      expect(opening.phase).toBe('placing');
      expect(present).not.toHaveBeenCalled();
      act(() => {
        if (reason === 'deadline') vi.advanceTimersByTime(1);
        else if (reason === 'canceled') owner.disarm();
        else opening.complete.current('landed');
      });
      expect(opening.phase).toBe('shown');
      expect(opening.eventId).toBe(reason === 'landed' ? '$1' : undefined);
      render({ geometry: AT_END, selecting: true, trace });
      expect(present.mock.calls).toEqual(reason === 'landed' ? [[receipt]] : []);
      expect(trace).toHaveBeenCalledExactlyOnceWith('reveal', expect.objectContaining(AT_TOP), {
        timedOut: reason === 'deadline',
        rowCount: 21,
        openingActive: reason !== 'canceled',
        readyAtEnd: false,
      });
    }
  );

  it('reveals without logging when deep trace recording is disabled', () => {
    vi.spyOn(deepTrace, 'isDeepTraceRecording').mockReturnValue(false);
    const log = vi.spyOn(timelineDebug, 'logTimelineDebug');
    render({ geometry: AT_TOP, trace: createThreadViewportTrace('thread-open#1#synthetic') });
    act(() => owner.disarm());
    expect(opening.phase).toBe('shown');
    expect(log).not.toHaveBeenCalled();
  });
});
