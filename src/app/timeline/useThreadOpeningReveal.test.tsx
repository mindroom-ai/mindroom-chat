// @vitest-environment jsdom
import { MatrixEvent } from 'matrix-js-sdk';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as deepTrace from '../diagnostics/deepTrace';
import * as timelineDebug from '../diagnostics/timelineDebug';
import { createThreadViewportTrace, type ThreadViewportTrace } from './threadViewportTrace';
import { THREAD_REVEAL_AFTER_MS, useThreadOpeningReveal } from './useThreadOpeningReveal';

type Geometry = {
  scrollHeight: number;
  clientHeight: number;
  scrollTop: number;
  /** The virtual list's mounted rows, by index. */
  mounted?: number[];
};

/** A scroll area whose geometry and mounted rows the test sets. */
const scrollArea = ({ mounted = [20], ...geometry }: Geometry) =>
  ({
    ...geometry,
    querySelector: (selector: string) =>
      mounted.some((index) => selector === `[data-index="${index}"]`) ? {} : null,
  }) as unknown as HTMLElement;

const message = (index: number) =>
  new MatrixEvent({ event_id: `$${index}`, type: 'm.room.message', content: { body: `${index}` } });
const edit = (index: number) =>
  new MatrixEvent({
    event_id: `$edit${index}`,
    type: 'm.room.message',
    content: { body: '* edited', 'm.relates_to': { rel_type: 'm.replace', event_id: '$1' } },
  });
const messages = (count: number) => Array.from({ length: count }, (_, index) => message(index));

type Props = {
  trace?: ThreadViewportTrace;
  viewKey?: string;
  opensAtLatest?: boolean;
  rows?: MatrixEvent[];
  geometry: Geometry;
  tookOver?: boolean;
  onDeadline?: () => boolean;
  foldedIds?: Set<string>;
};

const shown: { hidden?: boolean } = {};

function Harness({
  trace,
  viewKey = '!room|$thread',
  opensAtLatest = true,
  rows = messages(21),
  geometry,
  tookOver = false,
  onDeadline,
  foldedIds,
}: Props) {
  shown.hidden = useThreadOpeningReveal({
    viewKey,
    trace,
    placement: opensAtLatest ? 'latest' : undefined,
    rows,
    onDeadline,
    foldedIds,
    scrollRef: { current: scrollArea(geometry) },
    readerTookOver: () => tookOver,
  });
  return null;
}

const AT_TOP = { scrollHeight: 2400, clientHeight: 800, scrollTop: 0 };
const AT_END = { scrollHeight: 2400, clientHeight: 800, scrollTop: 1600 };

describe('useThreadOpeningReveal', () => {
  let renderer: ReactTestRenderer | undefined;
  const render = (props: Props) =>
    act(() => {
      if (renderer) renderer.update(<Harness {...props} />);
      else renderer = create(<Harness {...props} />);
    });

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    act(() => renderer?.unmount());
    renderer = undefined;
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('hides the rows of a thread opening at its newest reply until they rest at the end', () => {
    render({ geometry: AT_TOP });
    expect(shown.hidden).toBe(true);

    // At the end of the range while the list still holds the rows of the top.
    render({ geometry: { ...AT_END, mounted: [0, 1, 2] } });
    expect(shown.hidden).toBe(true);

    render({ geometry: AT_END });
    expect(shown.hidden).toBe(false);

    // Shown once, the rows stay shown, wherever the reader goes.
    render({ geometry: AT_TOP });
    expect(shown.hidden).toBe(false);
  });

  it('reads geometry only when the view, rows or virtual range can change the reveal', () => {
    const rows = messages(21);
    const scroll = scrollArea({ ...AT_END, mounted: [] });
    const scrollRef = { current: scroll };
    const readerTookOver = () => false;
    const lastMounted = vi.spyOn(scroll, 'querySelector');
    function Stable({ rangeEnd }: { rangeEnd: number }) {
      shown.hidden = useThreadOpeningReveal({
        viewKey: 'view',
        placement: 'latest',
        rows,
        scrollRef,
        readerTookOver,
        rangeEnd,
      });
      return null;
    }
    act(() => {
      renderer = create(<Stable rangeEnd={5} />);
    });
    expect(shown.hidden).toBe(true);
    expect(lastMounted).toHaveBeenCalledTimes(1);
    act(() => renderer?.update(<Stable rangeEnd={5} />));
    expect(lastMounted).toHaveBeenCalledTimes(1);
    lastMounted.mockReturnValue({} as Element);
    act(() => renderer?.update(<Stable rangeEnd={20} />));
    expect(shown.hidden).toBe(false);
    expect(lastMounted).toHaveBeenCalledTimes(2);
  });

  it('reveals a measured unread landing even when the layout inputs have not moved', () => {
    let placingUnread = true;
    const scrollRef = { current: scrollArea(AT_TOP) };
    const rows = messages(21);
    const readerTookOver = () => !placingUnread;
    function Unread() {
      shown.hidden = useThreadOpeningReveal({
        viewKey: 'view',
        placement: placingUnread ? 'divider' : undefined,
        rows,
        scrollRef,
        readerTookOver,
      });
      return null;
    }

    act(() => {
      renderer = create(<Unread />);
    });
    expect(shown.hidden).toBe(true);

    placingUnread = false;
    act(() => renderer?.update(<Unread />));
    expect(shown.hidden).toBe(false);
  });

  it('shows the rows of a thread opened at a target event at once', () => {
    render({ geometry: AT_TOP, opensAtLatest: false });
    expect(shown.hidden).toBe(false);
  });

  it('keeps an empty list hidden at the end, and shows a short thread that fits', () => {
    render({ geometry: { scrollHeight: 800, clientHeight: 800, scrollTop: 0 }, rows: [] });
    expect(shown.hidden).toBe(true);
    render({
      geometry: { scrollHeight: 800, clientHeight: 800, scrollTop: 0, mounted: [0, 1] },
      rows: messages(2),
    });
    expect(shown.hidden).toBe(false);
  });

  it('does not spend the reveal budget while the first history is still loading', () => {
    const onDeadline = vi.fn(() => false);
    render({ geometry: AT_TOP, rows: [], onDeadline });
    act(() => {
      vi.advanceTimersByTime(THREAD_REVEAL_AFTER_MS);
    });
    expect(onDeadline).not.toHaveBeenCalled();

    // Even if the fetch took longer than the budget, don't flash the earlier window.
    render({ geometry: AT_TOP, onDeadline });
    expect(shown.hidden).toBe(true);
    expect(onDeadline).not.toHaveBeenCalled();

    // A real window that never lands must still come out of hiding.
    act(() => {
      vi.advanceTimersByTime(THREAD_REVEAL_AFTER_MS);
    });
    expect(onDeadline).toHaveBeenCalledOnce();
    expect(shown.hidden).toBe(false);
  });

  it('shows the rows at the end of a thread whose last rows are edits, which have no tiles', () => {
    // Streamed replies leave their edits at the end of the list; once they measure to no height
    // they have no tile, so the last tile is the last message's.
    const rows = [...messages(21), edit(21), edit(22), edit(23)];
    render({ geometry: { ...AT_END, mounted: [0, 1, 2] }, rows });
    expect(shown.hidden).toBe(true);

    render({ geometry: { ...AT_END, mounted: [18, 19, 20] }, rows });
    expect(shown.hidden).toBe(false);
  });

  it('uses the last visible tile, not an omitted folded tail row', () => {
    render({
      geometry: AT_END,
      rows: messages(23),
      foldedIds: new Set(['$21', '$22']),
    });
    expect(shown.hidden).toBe(false);
  });

  it('reveals without logging when deep trace recording is disabled', () => {
    vi.spyOn(deepTrace, 'isDeepTraceRecording').mockReturnValue(false);
    const log = vi.spyOn(timelineDebug, 'logTimelineDebug');
    const trace = createThreadViewportTrace('thread-open#1#synthetic');
    render({ geometry: AT_TOP, trace });
    render({ geometry: AT_TOP, tookOver: true, trace });
    expect(shown.hidden).toBe(false);
    expect(log).not.toHaveBeenCalled();
  });

  it('shows the rows when the reader takes over, or after a while', () => {
    const trace = vi.fn<ThreadViewportTrace>();
    const nextView = { viewKey: '!room|$other', trace };
    render({ ...nextView, geometry: AT_TOP });
    expect(shown.hidden).toBe(true);
    act(() => {
      vi.advanceTimersByTime(THREAD_REVEAL_AFTER_MS - 1);
    });
    const changed = { ...AT_TOP, scrollHeight: 3100 };
    render({ ...nextView, geometry: changed, rows: messages(28) });
    expect(shown.hidden).toBe(true);
    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(shown.hidden).toBe(false);
    expect(trace.mock.calls).toEqual([
      [
        'reveal',
        expect.objectContaining(changed),
        { timedOut: true, rowCount: 28, openingActive: true },
      ],
    ]);

    render({ viewKey: '!room|$last', geometry: AT_TOP, tookOver: true, trace });
    expect(shown.hidden).toBe(false);
    expect(trace.mock.lastCall?.[2]).toMatchObject({
      timedOut: false,
      readyAtEnd: false,
      openingActive: false,
    });
  });
});
