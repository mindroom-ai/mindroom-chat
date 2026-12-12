// @vitest-environment jsdom
import { Virtualizer, elementScroll, observeElementOffset } from '@tanstack/react-virtual';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  appendMeasuredRow,
  scrollGeometry,
  visualTopOf,
} from './test-utils/virtualizerScrollFixture';
import { readVirtualizerHoldOffset } from './timelineScrollLedgerController';

let dispose: (() => void) | undefined;

beforeEach(() => {
  vi.useFakeTimers({
    toFake: ['setTimeout', 'clearTimeout', 'requestAnimationFrame', 'cancelAnimationFrame'],
  });
});

afterEach(() => {
  dispose?.();
  dispose = undefined;
  vi.useRealTimers();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

const mount = (shouldDeferResizeObserve?: () => boolean) => {
  const geometry = scrollGeometry(() => 5000, 600);
  const { element, scrollTo } = geometry;
  const onExternalScroll = vi.fn<(offset: number, moving: boolean) => void>();
  const v = new Virtualizer<HTMLDivElement, Element>({
    count: 50,
    estimateSize: () => 100,
    getScrollElement: () => element,
    observeElementRect: (_instance, report) => report({ width: 390, height: 600 }),
    observeElementOffset,
    scrollToFn: elementScroll,
    initialOffset: 1000,
    anchorTo: 'end',
    scrollEndThreshold: -1,
    activeOffsetSampling: true,
    holdExternalScrollFirstMeasurement: true,
    externalScrollKey: 'first',
    shouldDeferResizeObserve,
    onExternalScroll,
  });
  dispose = v._didMount();
  v._willUpdate();
  element.dispatchEvent(new Event('scroll')); // Initial write readback.
  vi.advanceTimersByTime(150);
  scrollTo.mockClear();
  const move = (offset: number) => {
    element.scrollTop = offset;
    element.dispatchEvent(new Event('scroll'));
  };
  return { ...geometry, v, onExternalScroll, move };
};

it('samples raw movement after stationary contact and through released-contact momentum', () => {
  const { element, v, onExternalScroll, writes } = mount();
  const native = vi.fn();
  element.addEventListener('scroll', native);
  element.dispatchEvent(new Event('touchstart'));
  vi.advanceTimersByTime(220);
  expect(v.isScrolling).toBe(false);
  expect(onExternalScroll).not.toHaveBeenCalled();

  element.scrollTop = 775;
  vi.advanceTimersToNextFrame();
  expect(v.scrollOffset).toBe(775);
  expect(v.isScrolling).toBe(true);
  element.dispatchEvent(new Event('scroll')); // The native report of the same move is redundant.
  window.dispatchEvent(new Event('touchend'));
  element.scrollTop = 550;
  vi.advanceTimersToNextFrame();
  expect(v.scrollOffset).toBe(550);
  vi.advanceTimersByTime(150);
  expect(v.isScrolling).toBe(false);
  expect(onExternalScroll.mock.calls.map(([offset, moving]) => [offset, moving])).toEqual([
    [775, true],
    [550, true],
    [550, false],
  ]);
  expect(native).toHaveBeenCalledTimes(1);
  expect(writes()).toEqual([]);
  expect(vi.getTimerCount()).toBe(0);

  element.dispatchEvent(new Event('wheel')); // No movement: retire the sampler after quiet.
  vi.advanceTimersByTime(150);
  expect(vi.getTimerCount()).toBe(0);
  element.dispatchEvent(new Event('touchstart'));
  v._didMount()();
  expect(vi.getTimerCount()).toBe(0);
});

it.each(['idle', 'explicit scroll', 'new view'] as const)(
  'holds a cold adjustment without holding cached adjustments, and retires it at %s',
  (release) => {
    const { element, v, move, writes, scrollTo, onExternalScroll } = mount();
    v.measureElement(appendMeasuredRow(element, 0, 100)); // Real size equals the estimate.
    move(1100);
    v.resizeItem(0, 120);
    expect(writes()).toEqual([1120]);
    move(1120); // Own write, not external motion.
    expect(onExternalScroll).toHaveBeenCalledTimes(1);
    scrollTo.mockClear();

    v.resizeItem(1, 160); // Cold row above the fold.
    move(820);
    expect(readVirtualizerHoldOffset(v)).toBe(60);
    expect(v.scrollOffset).toBe(880);
    expect(writes()).toEqual([]);
    const visualTop = visualTopOf(v, element, 10);
    if (release === 'idle') {
      vi.advanceTimersByTime(150);
      expect(writes()).toEqual([880]);
      expect(visualTopOf(v, element, 10)).toBe(visualTop);
    } else if (release === 'explicit scroll') {
      v.scrollToOffset(1200, { behavior: 'smooth' });
      expect(writes()).toEqual([880, 1200]);
      const movementCalls = onExternalScroll.mock.calls.filter(([, moving]) => moving).length;
      move(960); // A travelling frame of the explicit command isn't external motion.
      expect(onExternalScroll.mock.calls.filter(([, moving]) => moving)).toHaveLength(
        movementCalls
      );
    } else {
      v.setOptions({ ...v.options, externalScrollKey: 'second' });
      v._willUpdate();
      expect(v.scrollOffset).toBe(820);
      expect(writes()).toEqual([]);
    }
    expect(readVirtualizerHoldOffset(v)).toBe(0);
  }
);

it('defers only native row observation, skipping replacements and detached rows and canceling on cleanup', () => {
  const observe = vi.fn();
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe = observe;
      unobserve = vi.fn();
      disconnect = vi.fn();
    }
  );
  const { v, element } = mount(() => true);
  const detached = appendMeasuredRow(element, 14, 140);
  const replaced = appendMeasuredRow(element, 15, 150);
  const retained = appendMeasuredRow(element, 15, 170);
  v.measureElement(detached);
  v.measureElement(replaced);
  v.measureElement(retained);
  detached.remove();
  v.measureElement(null);
  expect(v.itemSizeCache.get(14)).toBe(140);
  expect(v.elementsCache.get(15)).toBe(retained);
  expect(observe).not.toHaveBeenCalled();
  vi.advanceTimersToNextFrame();
  expect(observe).toHaveBeenCalledExactlyOnceWith(retained, { box: 'border-box' });

  v.measureElement(appendMeasuredRow(element, 16, 180));
  v._didMount()();
  vi.advanceTimersToNextFrame();
  expect(observe).toHaveBeenCalledTimes(1);
});
