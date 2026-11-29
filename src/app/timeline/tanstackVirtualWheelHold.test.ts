// @vitest-environment jsdom
import {
  _resetIOSDetectionForTests,
  elementScroll,
  observeElementOffset,
  observeElementRect,
  Virtualizer,
} from '@tanstack/virtual-core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const SAFARI_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15';

const wheel = (el: HTMLElement) => el.dispatchEvent(new WheelEvent('wheel'));
const scroll = (el: HTMLElement) => el.dispatchEvent(new Event('scroll'));

let unmount: (() => void) | undefined;

const mountVirtualizer = () => {
  const el = document.createElement('div');
  Object.defineProperties(el, {
    clientWidth: { value: 300 },
    clientHeight: { value: 300 },
    scrollHeight: { value: 2000 },
  });
  const scrollTo = vi.fn((options?: ScrollToOptions | number, y?: number) => {
    const top = (typeof options === 'number' ? y : options?.top) ?? el.scrollTop;
    el.scrollTop = Math.min(el.scrollHeight - el.clientHeight, Math.max(0, top));
  });
  el.scrollTo = scrollTo;
  const onChange = vi.fn();
  const v = new Virtualizer<HTMLDivElement, HTMLElement>({
    count: 20,
    estimateSize: () => 100,
    getScrollElement: () => el,
    initialOffset: 200,
    observeElementRect,
    observeElementOffset,
    scrollToFn: elementScroll,
    onChange,
  });
  unmount = v._didMount();
  v._willUpdate();
  scrollTo.mockClear();
  return { el, v, scrollTo, onChange };
};

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue(SAFARI_UA);
  _resetIOSDetectionForTests();
});

afterEach(() => {
  unmount?.();
  unmount = undefined;
  vi.useRealTimers();
  vi.restoreAllMocks();
  _resetIOSDetectionForTests();
});

describe('TanStack virtual-core WebKit wheel hold', () => {
  it('holds adjustments without an opt-in and flushes after 150 ms of rest', () => {
    const { el, v, scrollTo } = mountVirtualizer();
    wheel(el);
    v.resizeItem(0, 140);

    vi.advanceTimersByTime(149);
    expect(scrollTo).not.toHaveBeenCalled();
    expect(el.scrollTop).toBe(200);

    vi.advanceTimersByTime(1);
    expect(el.scrollTop).toBe(240);
  });

  it('keeps the last observed offset through idle debounce while the wheel timer is active', () => {
    const { el, v } = mountVirtualizer();
    scroll(el);
    vi.advanceTimersByTime(20);
    wheel(el);
    v.resizeItem(0, 140);

    // The real debounce reads scrollTop before the wheel timer fires.
    el.scrollTop = 210;
    vi.advanceTimersByTime(130);
    expect(v.isScrolling).toBe(false);
    expect(v).not.toHaveProperty('_wheelTimer', null);
    expect(v).toHaveProperty('_lastElementOffset', 200);

    el.scrollTop = 220;
    vi.advanceTimersByTime(20);
    expect(el.scrollTop).toBe(260);
  });

  it.each(['wheel rest', 'top-edge flush'] as const)(
    'notifies once without snapping a clamped negative hold at %s',
    (release) => {
      const { el, v, scrollTo, onChange } = mountVirtualizer();
      wheel(el);
      v.resizeItem(0, 40);
      // At t=140 the rest timer will fire before the two-frame top-edge flush.
      if (release === 'wheel rest') vi.advanceTimersByTime(140);
      el.scrollTop = 0;
      scroll(el);
      onChange.mockClear();

      if (release === 'wheel rest') {
        vi.advanceTimersByTime(10);
      } else {
        vi.advanceTimersToNextFrame();
        expect(onChange).not.toHaveBeenCalled();
        vi.advanceTimersToNextFrame();
      }

      expect(onChange).toHaveBeenCalledTimes(1);
      expect(onChange).toHaveBeenCalledWith(v, true);
      expect(scrollTo).not.toHaveBeenCalled();
      expect(el.scrollTop).toBe(0);
      expect(v.getVirtualItems().find((item) => item.index === 1)?.start).toBe(100);
    }
  );

  it('flushes the wheel hold before writing an explicit scroll command', () => {
    const { el, v, scrollTo } = mountVirtualizer();
    wheel(el);
    v.resizeItem(0, 140);
    expect(scrollTo).not.toHaveBeenCalled();

    v.scrollToOffset(500);
    expect(v).toHaveProperty('_wheelTimer', null);
    expect(scrollTo).toHaveBeenNthCalledWith(1, { top: 240, behavior: undefined });
    expect(scrollTo).toHaveBeenNthCalledWith(2, { top: 500, behavior: 'auto' });
    expect(el.scrollTop).toBe(500);
  });
});
