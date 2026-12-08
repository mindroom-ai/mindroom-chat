// @vitest-environment jsdom
import { act, renderHook } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { STATUS_BAR_SCROLL_TOP_EVENT } from '../native/statusBarTapScroll';
import { THREAD_LOAD_OLDER_KEY } from './roomTimelineRows';
import { useTimelineFlowScroll } from './useTimelineFlowScroll';

const fixture = (
  opensAtLatest = false,
  prepend?: { rootHeight: number; scrollTop: number; isPrepending?: () => boolean }
) => {
  const pane = document.body.appendChild(document.createElement('div'));
  const content = pane.appendChild(document.createElement('div'));
  const rows = content.appendChild(document.createElement('div'));
  const heights = new Map<Element, number>();
  let top = prepend?.scrollTop ?? 300;
  let width = 390;
  let height = prepend ? 600 : 180;
  let header = 0;
  let resize!: () => void;
  const onReader = vi.fn();
  const written = vi.fn((value: number) => {
    top = value;
  });
  const scrollTo = vi.fn(({ top: position, behavior }: ScrollToOptions) => {
    if (behavior === 'instant' && position !== undefined) top = position;
  });
  const bounds = () => new DOMRect(0, 0, width, height);
  pane.getBoundingClientRect = bounds;
  pane.style.scrollPaddingTop = '30px';
  Object.defineProperties(pane, {
    scrollTop: { get: () => top, set: written },
    scrollTo: { value: scrollTo },
    scrollHeight: {
      get: () =>
        header +
        [...heights.values()].reduce((a, b) => a + b, 0) +
        (Number.parseFloat(content.style.paddingBottom) || 0),
    },
    clientHeight: { get: () => height },
    clientWidth: { get: () => width },
  });
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(callback: () => void) {
        resize = callback;
      }
      observe() {}
      disconnect() {}
    }
  );
  const frames = new Map<number, FrameRequestCallback>();
  let counter = 0;
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
    frames.set(++counter, cb);
    return counter;
  });
  vi.stubGlobal('cancelAnimationFrame', (id: number) => {
    frames.delete(id);
  });
  const add = (key: string, height: number, prepend = false) => {
    const row = document.createElement('div');
    row.dataset.flowRow = key;
    const message = row.appendChild(document.createElement('div'));
    message.dataset.messageId = key;
    message.getBoundingClientRect = () => row.getBoundingClientRect();
    heights.set(row, height);
    if (prepend) rows.prepend(row);
    else rows.append(row);
    row.getBoundingClientRect = () => {
      let start = header - top;
      for (let el = row.previousElementSibling; el; el = el.previousElementSibling)
        start += heights.get(el) ?? 0;
      return new DOMRect(0, start, width, heights.get(row));
    };
    return row;
  };
  const above = prepend ? add(THREAD_LOAD_OLDER_KEY, 40) : add('$above', 300);
  const reading = prepend ? add('$thread-root', prepend.rootHeight) : add('$reading', 150);
  const tail = prepend ? add('$reply-0', 100) : add('$tail', 400);
  if (prepend) add('$later-replies', 1000);
  const opts = {
    viewKey: '$thread',
    scrollRef: { current: pane },
    scrollElement: pane,
    contentRef: { current: content },
    rowsRef: { current: rows },
    anchorSkipLeading: prepend ? 2 : 0,
    isPrepending: prepend?.isPrepending,
    opensAtLatest,
    onReader,
    onAtLatest: vi.fn(),
  };
  const hook = renderHook(() => useTimelineFlowScroll(opts));
  return {
    ...hook,
    pane,
    content,
    above,
    reading,
    tail,
    add,
    heights,
    written,
    scrollTo,
    onReader,
    opts,
    report: () => act(resize),
    nativeScroll: (position: number) => {
      top = position;
    },
    scroll: (position: number) => {
      top = position;
      act(() => {
        pane.dispatchEvent(new Event('scroll'));
      });
    },
    resizeWidth: (value: number) => {
      width = value;
    },
    resizeHeight: (value: number) => {
      height = value;
    },
    resizeHeader: (value: number) => {
      header = value;
    },
    runFrame: () =>
      act(() => {
        const queued = [...frames.values()];
        frames.clear();
        queued.forEach((cb) => cb(0));
      }),
  };
};

afterEach(() => {
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

const clickLoadOlder = (row: HTMLElement) => {
  const button = row.appendChild(document.createElement('button'));
  button.getBoundingClientRect = () => row.getBoundingClientRect();
  act(() => button.click());
};

const renderOlderReplies = (f: ReturnType<typeof fixture>) => {
  for (let i = 0; i < 8; i += 1) f.tail.before(f.add(`$older-reply-${i}`, 100));
  f.rerender();
};

it.each([
  { scrollTop: 0, clicked: false },
  { scrollTop: 20, clicked: false },
  { scrollTop: 60, clicked: false },
  { scrollTop: 0, clicked: true },
])(
  'holds the first reply below a short root on prepend at $scrollTop (clicked: $clicked)',
  ({ scrollTop, clicked }) => {
    const f = fixture(false, { rootHeight: 100, scrollTop });
    if (clicked) clickLoadOlder(f.above);
    expect(f.tail.getBoundingClientRect().top).toBe(140 - scrollTop);
    f.result.current.beforeLayout();
    renderOlderReplies(f);
    expect(f.pane.scrollTop).toBe(scrollTop + 800);
    expect(f.tail.getBoundingClientRect().top).toBe(140 - scrollTop);
  }
);

it.each([200, 300])(
  'holds the reading block inside a tall thread root on prepend at %i',
  (scrollTop) => {
    const f = fixture(false, { rootHeight: 1200, scrollTop });
    const paragraph = f.reading.appendChild(document.createElement('p'));
    paragraph.getBoundingClientRect = () =>
      new DOMRect(0, f.reading.getBoundingClientRect().top + 360, 390, 80);
    const before = 400 - scrollTop;
    expect(paragraph.getBoundingClientRect().top).toBe(before);
    expect(f.tail.getBoundingClientRect().top).toBeGreaterThan(f.pane.clientHeight);
    f.result.current.beforeLayout();
    renderOlderReplies(f);
    expect(f.pane.scrollTop).toBe(scrollTop);
    expect(paragraph.getBoundingClientRect().top).toBe(before);
  }
);

it.each([false, true])(
  'holds the first reply when the SDK prepends before scroll quiescence (in-flight scroll: %s)',
  (inFlightScroll) => {
    let pending = false;
    const f = fixture(false, { rootHeight: 100, scrollTop: 0, isPrepending: () => pending });
    clickLoadOlder(f.above);
    pending = true;
    f.result.current.beforeLayout(true); // onBegin runs before starting network pagination.
    if (inFlightScroll) {
      f.scroll(6);
      f.runFrame();
      f.scroll(0);
      f.runFrame();
    }
    const before = f.tail.getBoundingClientRect().top;
    renderOlderReplies(f); // The SDK event renders before the quiescence callback runs.
    expect(f.tail.getBoundingClientRect().top).toBe(before);
    expect(f.pane.scrollTop).toBe(800);

    f.result.current.beforeLayout(); // Scroll has now settled.
    pending = false;
    f.scroll(0);
    f.runFrame();
    f.heights.set(f.reading, 130);
    f.report();
    expect(f.pane.scrollTop).toBe(0); // Normal reading may anchor to the root again.
  }
);

it('takes over follow at pagination start but preserves a later Jump to Latest at quiescence', () => {
  let pending = false;
  const f = fixture(true, { rootHeight: 100, scrollTop: 0, isPrepending: () => pending });
  const initialEnd = f.pane.scrollTop;
  pending = true;
  f.result.current.beforeLayout(true);
  f.add('$new-1', 100);
  f.report();
  expect(f.pane.scrollTop).toBe(initialEnd);

  f.result.current.port.followLatest(false);
  expect(f.pane.scrollTop).toBe(initialEnd + 100);
  f.result.current.beforeLayout(false);
  f.add('$new-2', 100);
  f.report();
  expect(f.pane.scrollTop).toBe(initialEnd + 200);
});

it.each([false, true])(
  'holds the keyed row through prepend and resize (native anchoring: %s)',
  (native) => {
    const f = fixture();
    const before = f.reading.getBoundingClientRect().top;
    f.add('$older', 120, true);
    if (native) f.nativeScroll(420);
    f.rerender();
    expect(f.reading.getBoundingClientRect().top).toBeCloseTo(before, 1);
    expect(f.written).toHaveBeenCalledTimes(native ? 0 : 1);
    f.heights.set(f.above, 1100);
    if (native) f.nativeScroll(1220);
    f.report();
    expect(f.reading.getBoundingClientRect().top).toBeCloseTo(before, 1);
    expect(f.written).toHaveBeenCalledTimes(native ? 0 : 2);
    f.written.mockClear();
    f.heights.set(f.tail, 1200);
    f.report();
    expect(f.written).not.toHaveBeenCalled();
  }
);

it('does not relinquish latest on a native scroll before resize notification', () => {
  const f = fixture(true);
  f.heights.set(f.tail, 500);
  f.nativeScroll(640);
  void act(() => f.pane.dispatchEvent(new Event('scroll')));
  f.runFrame();
  expect(f.pane.scrollTop).toBe(770);
  f.heights.set(f.tail, 600);
  f.report();
  expect(f.pane.scrollTop).toBe(870);
});

it('releases follow when the pane scrolls without receiving the input, as with iframe chaining', () => {
  const f = fixture(true);
  f.scroll(490);
  expect(f.onReader).toHaveBeenCalledOnce();
  f.runFrame();
  expect(f.pane.scrollTop).toBe(490);
  f.heights.set(f.tail, 620);
  f.report();
  expect(f.pane.scrollTop).toBe(490);
});

it('interrupts a smooth follow when the reader scrolls backwards without pane input', () => {
  const f = fixture();
  f.result.current.port.followLatest(true);
  expect(f.scrollTo).toHaveBeenCalledExactlyOnceWith({ top: 670, behavior: 'smooth' });
  f.scroll(480); // The smooth follow has moved forward.
  expect(f.onReader).not.toHaveBeenCalled();

  f.scroll(440); // A native scroll then moves against it, but not past the original offset.
  expect(f.onReader).toHaveBeenCalledOnce();
  expect(f.scrollTo).toHaveBeenLastCalledWith({ top: 440, behavior: 'instant' });
  void act(() => f.pane.dispatchEvent(new Event('scrollend')));
  f.runFrame();
  f.heights.set(f.tail, 620);
  f.report();
  expect(f.pane.scrollTop).toBe(440);
});

it('interrupts an upward smooth reveal when the reader scrolls down without pane input', () => {
  vi.useFakeTimers();
  try {
    const f = fixture();
    expect(f.result.current.port.revealKey('$above', { behavior: 'smooth' })).toBe(true);
    expect(f.scrollTo).toHaveBeenCalledExactlyOnceWith({ top: 0, behavior: 'smooth' });
    f.scroll(150);
    expect(f.onReader).not.toHaveBeenCalled();

    f.scroll(200);
    expect(f.onReader).toHaveBeenCalledOnce();
    expect(f.scrollTo).toHaveBeenLastCalledWith({ top: 200, behavior: 'instant' });
    act(() => {
      f.pane.dispatchEvent(new Event('scrollend'));
      vi.advanceTimersByTime(750);
    });
    f.runFrame();
    expect(f.pane.scrollTop).toBe(200);
  } finally {
    vi.useRealTimers();
  }
});

it.each(['reveal', 'follow'])('releases smooth %s on scrollend short of its target', (kind) => {
  const f = fixture();
  if (kind === 'reveal') f.result.current.port.revealKey('$above', { behavior: 'smooth' });
  else f.result.current.port.followLatest(true);
  const target = kind === 'reveal' ? 0 : 670;
  const stoppedAt = kind === 'reveal' ? 150 : 480;
  expect(f.scrollTo).toHaveBeenCalledExactlyOnceWith({ top: target, behavior: 'smooth' });

  // An iframe wheel can end the animation without pane input or a reversal.
  f.scroll(stoppedAt);
  expect(f.onReader).not.toHaveBeenCalled();
  void act(() => f.pane.dispatchEvent(new Event('scrollend')));
  expect(f.onReader).toHaveBeenCalledOnce();
  f.runFrame();
  expect(f.pane.scrollTop).toBe(stoppedAt);
});

it('reengages follow when the reader scrolls toward the live end and reaches it', () => {
  const f = fixture();
  f.scroll(669);
  f.runFrame();
  f.heights.set(f.tail, 520);
  f.report();
  expect(f.pane.scrollTop).toBe(790);
});

it('does not treat a programmatic focus restore as reader scrolling', () => {
  const f = fixture(true);
  const older = f.above.appendChild(document.createElement('button'));
  older.getBoundingClientRect = () => f.above.getBoundingClientRect();
  act(() => older.focus({ preventScroll: true }));
  f.heights.set(f.tail, 500);
  f.report();
  expect(f.onReader).not.toHaveBeenCalled();
  expect(f.pane.scrollTop).toBe(770);
});

it('returns a near-latest reader to the end when the pane narrows', () => {
  const f = fixture(true);
  void act(() => f.pane.dispatchEvent(new WheelEvent('wheel', { deltaY: -40 })));
  f.nativeScroll(630);
  void act(() => f.pane.dispatchEvent(new Event('scroll')));
  f.runFrame();
  expect(f.opts.onAtLatest).toHaveBeenLastCalledWith(true);
  expect(f.pane.scrollTop).toBe(630);

  f.resizeWidth(265);
  f.heights.set(f.tail, 600);
  // Native compensation can fire a scroll event before the resize observer runs.
  f.nativeScroll(640);
  void act(() => f.pane.dispatchEvent(new Event('scroll')));
  f.runFrame();
  f.report();
  expect(f.pane.scrollTop).toBe(870);
  expect(f.opts.onAtLatest).toHaveBeenLastCalledWith(true);
});

it.each([true, false])(
  'shifts for composer and keyboard clearance only near latest, not for replies (near latest: %s)',
  (nearLatest) => {
    const f = fixture(true);
    const readingTop = nearLatest ? 630 : 450;
    void act(() => f.pane.dispatchEvent(new WheelEvent('wheel', { deltaY: -40 })));
    f.scroll(readingTop);
    f.runFrame();
    expect(f.opts.onAtLatest).toHaveBeenLastCalledWith(nearLatest);

    f.heights.set(f.tail, 425);
    f.report();
    expect(f.pane.scrollTop).toBe(readingTop);

    f.content.style.paddingBottom = '60px';
    f.report();
    expect(f.pane.scrollTop).toBe(readingTop + (nearLatest ? 60 : 0));

    f.resizeHeight(90);
    f.report();
    expect(f.pane.scrollTop).toBe(readingTop + (nearLatest ? 150 : 0));
  }
);

it('preserves a clicked link near latest instead of pinning the end on reflow', () => {
  const f = fixture(true);
  void act(() => f.pane.dispatchEvent(new WheelEvent('wheel', { deltaY: -40 })));
  f.nativeScroll(630);
  f.runFrame();
  const link = f.tail.appendChild(document.createElement('button'));
  let offset = 250;
  link.getBoundingClientRect = () =>
    new DOMRect(0, f.tail.getBoundingClientRect().top + offset, 120, 20);
  void act(() => link.click());
  const before = link.getBoundingClientRect().top;

  f.resizeWidth(265);
  offset += 80;
  f.heights.set(f.tail, 600);
  f.report();
  expect(link.getBoundingClientRect().top).toBe(before);
  expect(f.pane.scrollTop).toBe(710);
});

it.each(['width reflow', 'edit backfill'])(
  'preserves a jump target near latest through %s',
  (change) => {
    const f = fixture(true);
    const target = f.add('$late', 80);
    expect(f.result.current.port.revealKey('$late', { align: 'start', offset: 90 })).toBe(true);
    const before = target.getBoundingClientRect().top;
    expect(f.opts.onAtLatest).toHaveBeenLastCalledWith(true);

    if (change === 'width reflow') f.resizeWidth(265);
    f.heights.set(f.tail, 500);
    f.heights.set(target, 180);
    f.rerender();
    expect(target.getBoundingClientRect().top).toBe(before);
    expect(f.pane.scrollTop).toBe(830);
  }
);

it.each([
  ['wheel down', () => new WheelEvent('wheel', { deltaY: 40 })],
  ['touchstart', () => new Event('touchstart')],
  ['End', () => new KeyboardEvent('keydown', { key: 'End' })],
  ['Space', () => new KeyboardEvent('keydown', { key: ' ' })],
  ['ArrowDown', () => new KeyboardEvent('keydown', { key: 'ArrowDown' })],
  ['PageDown', () => new KeyboardEvent('keydown', { key: 'PageDown' })],
])('keeps following growth after %s at the end', (_input, event) => {
  const f = fixture(true);
  void act(() => f.pane.dispatchEvent(event()));
  f.runFrame();
  f.heights.set(f.tail, 520);
  f.report();
  expect(f.onReader).not.toHaveBeenCalled();
  expect(f.pane.scrollTop).toBe(790);
});

it.each(['PageUp', 'ArrowUp', 'Home', 'Shift+Space', 'wheel up'])(
  'lets %s leave the end even when native scrolling starts late',
  (key) => {
    const f = fixture(true);
    const event =
      key === 'wheel up'
        ? new WheelEvent('wheel', { deltaY: -40 })
        : new KeyboardEvent(
            'keydown',
            key === 'Shift+Space' ? { key: ' ', shiftKey: true } : { key }
          );
    void act(() => f.pane.dispatchEvent(event));
    f.runFrame();
    expect(f.pane.scrollTop).toBe(670);

    f.nativeScroll(630);
    void act(() => f.pane.dispatchEvent(new Event('scroll')));
    f.runFrame();
    f.heights.set(f.tail, 520);
    f.report();
    expect(f.pane.scrollTop).toBe(630);
  }
);

it('keeps following immediately if the tail grows during a stationary touch', () => {
  const f = fixture(true);
  void act(() => f.pane.dispatchEvent(new Event('touchstart')));
  f.heights.set(f.tail, 520);
  f.report();
  expect(f.pane.scrollTop).toBe(790);
  f.runFrame();
  expect(f.pane.scrollTop).toBe(790);
});

it('follows the first growth out of a non-scrollable viewport after a tap', () => {
  const f = fixture(true);
  for (const row of f.heights.keys()) f.heights.set(row, 30);
  f.report();
  expect(f.pane.scrollTop).toBe(0);
  void act(() => f.pane.dispatchEvent(new Event('touchstart')));
  f.runFrame();
  f.heights.set(f.tail, 320);
  f.report();
  expect(f.pane.scrollTop).toBe(200);
});

it('hands a drag to the reader even if they paused at the end after touching down', () => {
  const f = fixture(true);
  void act(() => f.pane.dispatchEvent(new Event('touchstart')));
  f.runFrame();
  f.scroll(610);
  f.runFrame();
  f.heights.set(f.tail, 520);
  f.report();
  expect(f.pane.scrollTop).toBe(610);
});

it('holds a clicked link through width changes and a sticky header resize', () => {
  const f = fixture();
  f.nativeScroll(325);
  let paragraphOffset = 75;
  const link = f.reading.appendChild(document.createElement('a'));
  link.href = '#example';
  link.getBoundingClientRect = () =>
    new DOMRect(0, f.reading.getBoundingClientRect().top + paragraphOffset, 120, 20);
  void act(() => link.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true })));
  const before = link.getBoundingClientRect().top;
  f.resizeWidth(265);
  paragraphOffset += 85;
  f.heights.set(f.reading, 250);
  f.report();
  expect(link.getBoundingClientRect().top).toBeCloseTo(before, 1);
  f.result.current.beforeHeaderResize();
  const top = f.pane.scrollTop;
  f.resizeHeader(60);
  f.report();
  expect(f.pane.scrollTop).toBe(top + 60);
  expect(link.getBoundingClientRect().top).toBeCloseTo(before, 1);
});

it.each(['wheel', 'touchstart', 'keydown', 'pointerdown', STATUS_BAR_SCROLL_TOP_EVENT])(
  'cancels pending reveals on %s',
  (type) => {
    const f = fixture(true);
    expect(f.pane.scrollTop).toBe(670);
    f.heights.set(f.tail, 500);
    f.report();
    expect(f.pane.scrollTop).toBe(770);
    f.result.current.port.revealKey('$pending');
    f.written.mockClear();
    const event = type === 'keydown' ? new KeyboardEvent(type, { key: 'Home' }) : new Event(type);
    void act(() => f.pane.dispatchEvent(event));
    f.add('$pending', 400, true);
    f.report();
    expect(f.written).not.toHaveBeenCalled();
    expect(f.onReader).toHaveBeenCalledTimes(1);
  }
);

it.each(['Escape', 'Meta'])('does not cancel a pending reveal on %s', (key) => {
  const f = fixture();
  expect(f.result.current.port.revealKey('$pending', { align: 'start' })).toBe(false);
  void act(() => f.pane.dispatchEvent(new KeyboardEvent('keydown', { key })));
  const row = f.add('$pending', 400);
  f.report();
  expect(row.getBoundingClientRect().top).toBe(30);
  expect(f.onReader).not.toHaveBeenCalled();
});

it('retains the reading position across resize but never writes into an inert or zero-size pane', () => {
  const f = fixture();
  const before = f.reading.getBoundingClientRect().top;
  f.pane.setAttribute('inert', '');
  f.heights.set(f.above, 550);
  f.report();
  expect(f.result.current.port.canWrite()).toBe(false);
  f.pane.removeAttribute('inert');
  f.resizeWidth(0);
  f.report();
  expect(f.written).not.toHaveBeenCalled();
  f.resizeWidth(390);
  f.report();
  expect(f.reading.getBoundingClientRect().top).toBeCloseTo(before, 1);
});

it('reanchors to reader scroll once per frame and reveals within the sticky inset', () => {
  const f = fixture();
  f.nativeScroll(0);
  void act(() => f.pane.dispatchEvent(new Event('scroll')));
  f.runFrame();
  expect(f.result.current.port.revealKey('$reading')).toBe(true);
  expect(f.reading.getBoundingClientRect().top).toBe(30);
  expect(f.reading.getBoundingClientRect().bottom).toBe(180);
});

it('drops a stale opening owner when the same scroller shows another thread', () => {
  const f = fixture(true);
  const old = f.result.current.port;
  expect(f.pane.scrollTop).toBe(670);

  f.opts.viewKey = '$different';
  f.opts.opensAtLatest = false;
  f.nativeScroll(300);
  f.written.mockClear();
  f.rerender();
  old.followLatest();
  expect(old.canWrite()).toBe(false);
  expect(f.pane.scrollTop).toBe(300);
  expect(f.written).not.toHaveBeenCalled();
});
