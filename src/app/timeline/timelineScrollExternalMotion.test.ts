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
import { readVirtualizerHoldOffset } from './timelineScrollLedgerController';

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
  vi.unstubAllGlobals();
  _resetIOSDetectionForTests();
  document.body.replaceChildren();
});

const mount = (shouldDeferResizeObserve?: () => boolean) => {
  const geometry = scrollGeometry(() => 5000, 600);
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
    activeOffsetSampling: true,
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

it('releases a held mouse drag on window blur without treating descendant blur as release', () => {
  const { element, v, move, writes } = mount();
  const button = document.createElement('button');
  element.append(button);
  button.dispatchEvent(
    new PointerEvent('pointerdown', { bubbles: true, pointerType: 'mouse', pointerId: 1 })
  );
  move(800);
  v.resizeItem(0, 160);
  expect(readVirtualizerHoldOffset(v)).toBe(60);

  button.dispatchEvent(new FocusEvent('blur'));
  vi.advanceTimersByTime(150);
  expect(v.isScrolling).toBe(false);
  expect(readVirtualizerHoldOffset(v)).toBe(60);
  expect(writes()).toEqual([]);
  expect(vi.getTimerCount()).toBe(1);

  // Focus left the window, so the pointer release is never delivered here.
  const blur = new Event('blur');
  // Vitest aliases defaultView to its global object, but jsdom targets its underlying Window.
  Object.defineProperty(blur, 'target', { value: window });
  window.dispatchEvent(blur);
  vi.advanceTimersByTime(150);
  expect(readVirtualizerHoldOffset(v)).toBe(0);
  expect(writes()).toEqual([860]);
  expect(vi.getTimerCount()).toBe(0);
});

it('notifies when a stationary pointer releases a negative hold clamped at the top', () => {
  const { element, v, move, writes, onChange } = mount();
  element.dispatchEvent(new PointerEvent('pointerdown', { pointerType: 'mouse', pointerId: 1 }));
  move(800);
  v.resizeItem(0, 25);
  move(0);
  vi.advanceTimersByTime(150);
  expect(v.isScrolling).toBe(false);
  expect(readVirtualizerHoldOffset(v)).toBe(-75);
  expect(writes()).toEqual([]);
  onChange.mockClear();

  window.dispatchEvent(new PointerEvent('pointerup', { pointerType: 'mouse', pointerId: 1 }));
  vi.advanceTimersByTime(150);
  expect(v.isScrolling).toBe(false);
  expect(readVirtualizerHoldOffset(v)).toBe(-75); // The list decides whether older rows can prepend.
  expect(writes()).toEqual([]);
  expect(onChange).toHaveBeenCalledExactlyOnceWith(v, true);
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
