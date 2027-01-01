// @vitest-environment jsdom
import {
  Virtualizer,
  _resetIOSDetectionForTests,
  elementScroll,
  observeElementOffset,
} from '@tanstack/react-virtual';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  appendMeasuredRow,
  scrollGeometry,
  visualTopOf,
} from './test-utils/virtualizerScrollFixture';
import { readVirtualizerHoldOffset } from './virtualizerPort';

let dispose: (() => void) | undefined;

const simulateIOS = () => {
  vi.stubGlobal('navigator', { userAgent: 'Mozilla/5.0 (iPhone) AppleWebKit/605.1.15' });
  _resetIOSDetectionForTests();
};

beforeEach(() => {
  vi.useFakeTimers({
    toFake: ['setTimeout', 'clearTimeout', 'requestAnimationFrame', 'cancelAnimationFrame'],
  });
});

afterEach(() => {
  dispose?.();
  dispose = undefined;
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  _resetIOSDetectionForTests();
  document.body.replaceChildren();
});

const mount = (
  shouldDeferResizeObserve?: () => boolean,
  activeOffsetSampling = true,
  getHeight = () => 5000
) => {
  const geometry = scrollGeometry(getHeight, 600);
  const { element, scrollTo } = geometry;
  const onChange = vi.fn();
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
    activeOffsetSampling,
    holdExternalScrollFirstMeasurement: true,
    externalScrollKey: 'first',
    shouldDeferResizeObserve,
    onExternalScroll,
    onChange,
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
  return { ...geometry, v, onExternalScroll, onChange, move };
};

it('measures scroll quiet after the synchronous scroll callback finishes', () => {
  const { v, move, onExternalScroll, writes } = mount();
  onExternalScroll.mockImplementation((_offset, moving) => {
    if (!moving) return;
    v.resizeItem(0, 160); // A cold row measures in the scroll callback.
    vi.advanceTimersByTime(110);
  });

  move(800);
  vi.advanceTimersByTime(40); // 150 ms after the event, but only 40 ms after the callback.
  expect(v.isScrolling).toBe(true);
  expect(readVirtualizerHoldOffset(v)).toBe(60);
  expect(writes()).toEqual([]);

  vi.advanceTimersByTime(109);
  expect(readVirtualizerHoldOffset(v)).toBe(60);
  expect(writes()).toEqual([]);
  vi.advanceTimersByTime(1);
  expect(v.isScrolling).toBe(false);
  expect(readVirtualizerHoldOffset(v)).toBe(0);
  expect(writes()).toEqual([860]);
  expect(vi.getTimerCount()).toBe(0);
});

it('does not arm the quiet timer after unmount inside the scroll callback', () => {
  const { v, move, onExternalScroll, writes } = mount();
  onExternalScroll.mockImplementation((_offset, moving) => {
    if (moving) {
      dispose?.();
      dispose = undefined;
    }
  });

  move(800);
  expect(v.scrollElement).toBeNull();
  expect(vi.getTimerCount()).toBe(0);
  expect(writes()).toEqual([]);
});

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

it.each([
  ['touchend', 'desktop'],
  ['touchcancel', 'desktop'],
  ['touchend', 'iOS WebKit'],
  ['touchcancel', 'iOS WebKit'],
] as const)(
  'retires sampling and the measurement hold after %s on a detached row (%s)',
  (release, browser) => {
    if (browser === 'iOS WebKit') simulateIOS();
    const { element, v, move, writes } = mount();
    const row = appendMeasuredRow(element, 10, 100);
    row.dispatchEvent(new TouchEvent('touchstart', { bubbles: true }));
    move(800);
    v.resizeItem(0, 160);
    expect(readVirtualizerHoldOffset(v)).toBe(60);
    expect(writes()).toEqual([]);

    row.remove();
    vi.advanceTimersByTime(150);
    expect(v.isScrolling).toBe(false);
    expect(readVirtualizerHoldOffset(v)).toBe(60);
    expect(vi.getTimerCount()).toBeGreaterThan(0);

    // The original target still receives the event, but it cannot bubble to window.
    row.dispatchEvent(new TouchEvent(release, { bubbles: true }));
    vi.advanceTimersByTime(150);
    expect(vi.getTimerCount()).toBe(0);
    expect(readVirtualizerHoldOffset(v)).toBe(0);
    expect(writes()).toEqual([860]);

    move(860); // Read back the hold write before measuring another cold row.
    v.resizeItem(1, 125);
    expect(writes()).toEqual([860, 885]);
  }
);

it('retires each detached touch target without ending contact until the last finger lifts', () => {
  const { element, v, move, writes } = mount();
  const row = appendMeasuredRow(element, 10, 100);
  const otherRow = appendMeasuredRow(element, 11, 100);
  const otherTouch: Touch = {
    identifier: 2,
    target: otherRow,
    clientX: 0,
    clientY: 0,
    pageX: 0,
    pageY: 0,
    screenX: 0,
    screenY: 0,
    force: 1,
    radiusX: 1,
    radiusY: 1,
    rotationAngle: 0,
  };
  const removeListener = vi.spyOn(row, 'removeEventListener');
  row.dispatchEvent(new TouchEvent('touchstart', { bubbles: true }));
  otherRow.dispatchEvent(new TouchEvent('touchstart', { bubbles: true }));
  move(800);
  v.resizeItem(0, 160);
  row.remove();
  row.dispatchEvent(new TouchEvent('touchend', { bubbles: true, touches: [otherTouch] }));
  expect(removeListener.mock.calls.map(([type]) => type)).toEqual(['touchend', 'touchcancel']);
  vi.advanceTimersByTime(150);
  expect(readVirtualizerHoldOffset(v)).toBe(60);
  expect(writes()).toEqual([]);

  otherRow.remove();
  otherRow.dispatchEvent(new TouchEvent('touchend', { bubbles: true }));
  vi.advanceTimersByTime(150);
  expect(readVirtualizerHoldOffset(v)).toBe(0);
  expect(writes()).toEqual([860]);
  expect(vi.getTimerCount()).toBe(0);
});

it.each(['disconnect', 'replace', 'unmount'] as const)(
  'clears contact listeners and pending sampling on %s',
  (change) => {
    if (change === 'disconnect') simulateIOS();
    const { element, v, move } = mount();
    const row = appendMeasuredRow(element, 10, 100);
    const removeListener = vi.spyOn(row, 'removeEventListener');
    row.dispatchEvent(new TouchEvent('touchstart', { bubbles: true }));
    move(800);
    v.resizeItem(0, 160);
    expect(readVirtualizerHoldOffset(v)).toBe(60);
    vi.advanceTimersByTime(150); // No quiet timer is pending, just the contact sampler.
    expect(vi.getTimerCount()).toBe(1);

    if (change === 'disconnect') element.remove();
    else if (change === 'replace') {
      const replacement = scrollGeometry(() => 5000, 600).element;
      v.setOptions({ ...v.options, getScrollElement: () => replacement });
      v._willUpdate();
    } else dispose?.();

    vi.advanceTimersByTime(150);
    expect(removeListener.mock.calls.map(([type]) => type)).toEqual(['touchend', 'touchcancel']);
    expect(readVirtualizerHoldOffset(v)).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  }
);

it.each(['touchend', 'unmount'] as const)(
  'disables sampling and releases the desktop hold, keeping listeners until %s',
  (release) => {
    const { element, v, move, writes } = mount();
    const row = appendMeasuredRow(element, 10, 100);
    const removeListener = vi.spyOn(row, 'removeEventListener');
    row.dispatchEvent(new TouchEvent('touchstart', { bubbles: true }));
    move(800);
    v.resizeItem(0, 160);
    expect(readVirtualizerHoldOffset(v)).toBe(60);
    row.remove();

    v.setOptions({ ...v.options, activeOffsetSampling: false });
    v._willUpdate();
    vi.advanceTimersToNextFrame();
    expect(vi.getTimerCount()).toBe(0);
    expect(readVirtualizerHoldOffset(v)).toBe(0);
    expect(writes()).toEqual([860]);
    expect(removeListener).not.toHaveBeenCalled();

    if (release === 'touchend') row.dispatchEvent(new TouchEvent('touchend', { bubbles: true }));
    else dispose?.();
    expect(removeListener.mock.calls.map(([type]) => type)).toEqual(['touchend', 'touchcancel']);
    expect(vi.getTimerCount()).toBe(0);
  }
);

it('releases the iOS hold when sampling is disabled before touchend on a detached row', () => {
  simulateIOS();
  const { element, v, move, writes } = mount();
  const row = appendMeasuredRow(element, 10, 100);
  const removeListener = vi.spyOn(row, 'removeEventListener');
  row.dispatchEvent(new TouchEvent('touchstart', { bubbles: true }));
  move(800);
  v.resizeItem(0, 160);
  expect(readVirtualizerHoldOffset(v)).toBe(60);
  row.remove();

  v.setOptions({ ...v.options, activeOffsetSampling: false });
  v._willUpdate();
  vi.advanceTimersToNextFrame();
  expect(vi.getTimerCount()).toBe(0);
  expect(readVirtualizerHoldOffset(v)).toBe(60); // The iOS drag is still active.
  expect(writes()).toEqual([]);

  row.dispatchEvent(new TouchEvent('touchend', { bubbles: true }));
  vi.advanceTimersByTime(150);
  expect(readVirtualizerHoldOffset(v)).toBe(0);
  expect(writes()).toEqual([860]);
  expect(removeListener.mock.calls.map(([type]) => type)).toEqual(['touchend', 'touchcancel']);
  expect(vi.getTimerCount()).toBe(0);
});

it('wakes sampling only on primary mouse down and retires the hold without pointerup', () => {
  const { element, v, writes } = mount();
  element.dispatchEvent(
    new PointerEvent('pointerdown', { pointerType: 'mouse', pointerId: 1, button: 2 })
  );
  expect(vi.getTimerCount()).toBe(0);
  element.dispatchEvent(new PointerEvent('pointerdown', { pointerType: 'mouse', pointerId: 1 }));
  element.scrollTop = 800; // No native scroll event: pointerdown must have woken the sampler.
  vi.advanceTimersToNextFrame();
  expect(v.scrollOffset).toBe(800);
  v.resizeItem(0, 160);
  expect(readVirtualizerHoldOffset(v)).toBe(60);
  expect(writes()).toEqual([]);

  vi.advanceTimersByTime(150);
  expect(v.isScrolling).toBe(false);
  expect(readVirtualizerHoldOffset(v)).toBe(0);
  expect(writes()).toEqual([860]);
  expect(vi.getTimerCount()).toBe(0);
});

it.each([
  ['pagehide', 'desktop'],
  ['visibilitychange', 'desktop'],
  ['pagehide', 'iOS WebKit'],
  ['visibilitychange', 'iOS WebKit'],
] as const)('clears touch contact after %s without touchend (%s)', (event, browser) => {
  const ios = browser === 'iOS WebKit';
  if (ios) simulateIOS();
  const addListener = vi.spyOn(window, 'addEventListener');
  const removeListener = vi.spyOn(window, 'removeEventListener');
  const { element, v, move, writes } = mount();
  const row = appendMeasuredRow(element, 10, 100);
  const removeRowListener = vi.spyOn(row, 'removeEventListener');
  row.dispatchEvent(new TouchEvent('touchstart', { bubbles: true }));
  move(800);
  v.resizeItem(0, 160);
  expect(readVirtualizerHoldOffset(v)).toBe(60);
  expect(v).toHaveProperty('_externalScrollHold', !ios);
  expect(writes()).toEqual([]);
  row.remove();

  const target = event === 'visibilitychange' ? document : window;
  target.dispatchEvent(new Event(event));
  expect(v.isScrolling).toBe(false);
  expect(vi.getTimerCount()).toBe(ios ? 1 : 0); // Only the platform's iOS tail can remain.
  if (ios) vi.advanceTimersByTime(150);
  expect(vi.getTimerCount()).toBe(0);
  expect(readVirtualizerHoldOffset(v)).toBe(0);
  expect(writes()).toEqual([860]);
  expect(removeRowListener.mock.calls.map(([type]) => type)).toEqual(['touchend', 'touchcancel']);

  dispose?.();
  dispose = undefined;
  for (const type of ['visibilitychange', 'pagehide', 'touchend', 'touchcancel']) {
    const calls = addListener.mock.calls.filter(([name]) => name === type);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.[2]).toEqual({ capture: true, passive: true });
    expect(removeListener).toHaveBeenCalledWith(type, calls[0]?.[1], true);
  }
  expect(vi.getTimerCount()).toBe(0);
});

it('installs sampling listeners only once when an existing scroller opts in', () => {
  const addListener = vi.spyOn(window, 'addEventListener');
  const { element, v } = mount(undefined, false);
  const lifecycleListeners = () => addListener.mock.calls.filter(([type]) => type === 'pagehide');
  expect(lifecycleListeners()).toHaveLength(0);
  element.dispatchEvent(new PointerEvent('pointerdown', { pointerType: 'mouse', pointerId: 1 }));
  expect(vi.getTimerCount()).toBe(0);

  v.setOptions({ ...v.options, activeOffsetSampling: true });
  v._willUpdate();
  v._willUpdate();
  expect(lifecycleListeners()).toHaveLength(1);
  element.dispatchEvent(new PointerEvent('pointerdown', { pointerType: 'mouse', pointerId: 1 }));
  element.scrollTop = 800;
  vi.advanceTimersToNextFrame();
  expect(v.scrollOffset).toBe(800);
  vi.advanceTimersByTime(150);
  expect(vi.getTimerCount()).toBe(0);
});

it('reports the virtual distance from the end when end anchoring on resize is disabled', () => {
  const { v, move } = mount();
  const internals = v as unknown as { getVirtualDistanceFromEnd: () => number };
  expect(internals.getVirtualDistanceFromEnd()).toBe(3400);
  move(4400);
  expect(internals.getVirtualDistanceFromEnd()).toBe(0);
  expect(v.isAtEnd()).toBe(false);
});

it('notifies on each negative clamp step even while touch keeps the range at zero', () => {
  const { element, v, move, writes, onChange } = mount();
  element.dispatchEvent(new Event('touchstart'));
  move(800);
  v.resizeItem(0, 25);
  expect(readVirtualizerHoldOffset(v)).toBe(-75);

  move(40);
  const range = v.range;
  expect(v.scrollOffset).toBe(0);
  expect(readVirtualizerHoldOffset(v)).toBe(-40);
  for (const top of [20, 0]) {
    onChange.mockClear();
    move(top);
    expect(v.scrollOffset).toBe(0);
    expect(v.range).toEqual(range);
    expect(readVirtualizerHoldOffset(v)).toBe(top === 0 ? 0 : -top);
    expect(onChange).toHaveBeenCalledExactlyOnceWith(v, true);
  }
  expect(v).toHaveProperty('_externalScrollHold', false);
  expect(writes()).toEqual([]);
  window.dispatchEvent(new Event('touchend'));
  vi.advanceTimersByTime(150);
  expect(readVirtualizerHoldOffset(v)).toBe(0);
  expect(writes()).toEqual([]);
});

it('keeps a positive top-edge hold when touch starts between the release frames', () => {
  const { element, v, move, writes } = mount();
  move(800);
  v.resizeItem(0, 160);
  move(0);
  vi.advanceTimersToNextFrame();
  element.dispatchEvent(new Event('touchstart')); // No further offset report before frame two.
  vi.advanceTimersByTime(150);
  expect(v.isScrolling).toBe(false);
  expect(v).toHaveProperty('_externalScrollHold', true);
  expect(readVirtualizerHoldOffset(v)).toBe(60);
  expect(writes()).toEqual([]);

  window.dispatchEvent(new Event('touchend'));
  vi.advanceTimersByTime(150);
  expect(v).toHaveProperty('_externalScrollHold', false);
  expect(readVirtualizerHoldOffset(v)).toBe(0);
  expect(writes()).toEqual([60]);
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

it.each([1500, 1599])(
  'does not take the browser moving the offset to the end of a list shortened to %i px for a scroll',
  (shortened) => {
    let height = 5000;
    const { v, move, writes, onExternalScroll } = mount(undefined, true, () => height);
    height = shortened;
    const end = height - 600;
    move(end); // The old offset, 1000, is past the new end.
    expect(onExternalScroll).not.toHaveBeenCalled();
    v.resizeItem(0, 160); // Cold row above the fold.
    expect(readVirtualizerHoldOffset(v)).toBe(0);
    expect(writes()).toEqual([end + 60]);
  }
);

it('reports a scroll already in progress up to the end of a shortened list and keeps holding cold rows', () => {
  let height = 5000;
  const { v, move, writes, onExternalScroll } = mount(undefined, true, () => height);
  move(950);
  height = 1500;
  move(900);
  expect(onExternalScroll.mock.lastCall?.slice(0, 2)).toEqual([900, true]);
  v.resizeItem(0, 160);
  expect(readVirtualizerHoldOffset(v)).toBe(60);
  expect(writes()).toEqual([]);
});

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
