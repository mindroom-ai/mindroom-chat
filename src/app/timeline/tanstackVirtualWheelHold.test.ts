// @vitest-environment jsdom
import {
  _resetIOSDetectionForTests,
  elementScroll,
  observeElementOffset,
  observeElementRect,
  Virtualizer,
} from '@tanstack/virtual-core';
import { createElement } from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import type { MatrixEvent } from 'matrix-js-sdk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PluginMessageGroup, PluginMessageGroupPlan } from './pluginMessageGroups';
import { installControllableResizeObserver } from './test-utils/virtualizerScrollFixture';
import { useTimelineRowMeasurementResets } from './timelineRowMeasurements';
import {
  applyVirtualizerScrollAdjustment,
  canWriteScroll,
  clearPendingVirtualizerAnchor,
  clearVirtualizerHoldOffset,
  hasAnySmoothScrollPhase,
  hasPendingVirtualizerAnchor,
  isActiveSmoothScroll,
  isProgrammaticTargetScroll,
  markItemSizeCacheInvalidated,
  readItemSizeCacheVersion,
  readLiveClassificationOffset,
  readVirtualizerHoldOffset,
  readVirtualizerMeasurements,
} from './virtualizerPort';

const SAFARI_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15';

const CHROMIUM_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const wheel = (el: HTMLElement) => el.dispatchEvent(new WheelEvent('wheel', { deltaY: -120 }));
const scroll = (el: HTMLElement) => el.dispatchEvent(new Event('scroll'));

let unmount: (() => void) | undefined;

const mountVirtualizer = (
  anchorTo: 'start' | 'end' = 'start',
  initialOffset = 200,
  estimateSize = (_index: number) => 100,
  activeOffsetSampling = false,
  count = 20
) => {
  const el = document.createElement('div');
  Object.defineProperties(el, {
    clientWidth: { value: 300 },
    clientHeight: { value: activeOffsetSampling ? 600 : 300 },
    scrollHeight: { value: count * 100, configurable: true },
  });
  const scrollTo = vi.fn((options?: ScrollToOptions | number, y?: number) => {
    const top = (typeof options === 'number' ? y : options?.top) ?? el.scrollTop;
    el.scrollTop = Math.min(el.scrollHeight - el.clientHeight, Math.max(0, top));
  });
  el.scrollTo = scrollTo;
  const onChange = vi.fn();
  const v = new Virtualizer<HTMLDivElement, HTMLElement>({
    count,
    estimateSize,
    getScrollElement: () => el,
    anchorTo,
    initialOffset,
    activeOffsetSampling,
    holdExternalScrollFirstMeasurement: activeOffsetSampling,
    observeElementRect,
    observeElementOffset,
    scrollToFn: elementScroll,
    onChange,
  });
  document.body.append(el);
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

describe('TanStack virtual-core end anchor across estimate rebuilds', () => {
  it('keeps the first visible row in place when an unmeasured row above grows', () => {
    const { el, v } = mountVirtualizer('end');
    const visualTop = () => v.measurementsCache[2]!.start - el.scrollTop;
    const before = visualTop();
    v.setOptions({
      ...v.options,
      getItemKey: (i) => i,
      estimateSize: (i) => (i === 0 ? 150 : 100),
    });
    v._willUpdate();

    expect(el.scrollTop).toBe(250);
    expect(visualTop()).toBe(before);
  });

  it('anchors to the visible row rather than zero-height rows at the same offset', () => {
    const { el, v } = mountVirtualizer('end', 400, (i) => (i === 4 || i === 5 ? 0 : 100));
    expect(v.measurementsCache[6]!.start - el.scrollTop).toBe(0);
    v.setOptions({ ...v.options, getItemKey: (i) => i, estimateSize: () => 100 });
    v._willUpdate();
    v.getTotalSize();

    expect(v.measurementsCache[6]!.start - el.scrollTop).toBe(0);
  });

  it('does not write during negative overscroll when the anchor did not move', () => {
    const { el, v, scrollTo } = mountVirtualizer('end', 0);
    scroll(el);
    el.scrollTop = -20;
    v.setOptions({ ...v.options, getItemKey: (i) => i });
    v._willUpdate();

    expect(scrollTo).not.toHaveBeenCalled();
    expect(el.scrollTop).toBe(-20);
  });
});

afterEach(() => {
  unmount?.();
  unmount = undefined;
  document.body.replaceChildren();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  vi.restoreAllMocks();
  _resetIOSDetectionForTests();
});

describe('TanStack virtual-core wheel holds', () => {
  it.each([
    { count: 20, deltaX: 1, deltaY: 0 },
    { count: 3, deltaX: 0, deltaY: 1 },
  ])('ignores wheel ($deltaX, $deltaY) with $count rows', ({ count, deltaX, deltaY }) => {
    const { el, v } = mountVirtualizer('start', 0, undefined, false, count);
    el.dispatchEvent(new WheelEvent('wheel', { deltaX, deltaY }));
    expect(canWriteScroll(v)).toBe(true);
  });

  it('holds on an outward wheel at a scrollable edge', () => {
    const { el, v } = mountVirtualizer('start', 0);
    el.dispatchEvent(new WheelEvent('wheel', { deltaY: -1 }));
    expect(canWriteScroll(v)).toBe(false);
  });

  it('holds adjustments without an opt-in and flushes after 150 ms of rest', () => {
    const { el, v, scrollTo } = mountVirtualizer();
    wheel(el);
    v.resizeItem(0, 140);

    vi.advanceTimersByTime(149);
    el.dispatchEvent(new WheelEvent('wheel', { deltaX: 1 }));
    expect(scrollTo).not.toHaveBeenCalled();
    expect(el.scrollTop).toBe(200);

    vi.advanceTimersByTime(1);
    expect(el.scrollTop).toBe(240);
  });

  it('rebases a held adjustment on the live offset when the wheel comes to rest', () => {
    const { el, v } = mountVirtualizer();
    scroll(el);
    vi.advanceTimersByTime(20);
    wheel(el);
    v.resizeItem(0, 140);

    // The real debounce reads scrollTop before the wheel timer fires.
    el.scrollTop = 210;
    vi.advanceTimersByTime(130);
    expect(v.isScrolling).toBe(false);
    expect(el.scrollTop).toBe(210);

    el.scrollTop = 220;
    vi.advanceTimersByTime(20);
    expect(el.scrollTop).toBe(260);
  });

  describe.each(['wheel rest', 'top-edge flush'] as const)('at %s', (release) => {
    const shrinkAboveAndReturnToTop = (anchorTo: 'start' | 'end') => {
      const list = mountVirtualizer(anchorTo, 0);
      const { el, v, onChange } = list;
      el.scrollTop = 200;
      scroll(el);
      wheel(el);
      v.resizeItem(0, 40);
      expect(readVirtualizerHoldOffset(v)).toBe(-60);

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
      return list;
    };

    it('notifies once without snapping a clamped negative hold in an end-anchored list', () => {
      const { el, v, scrollTo, onChange } = shrinkAboveAndReturnToTop('end');
      expect(onChange).toHaveBeenCalledExactlyOnceWith(v, true);
      expect(scrollTo).not.toHaveBeenCalled();
      expect(el.scrollTop).toBe(0);
      expect(v.getVirtualItems().find((item) => item.index === 1)?.start).toBe(100);
    });

    it('clears the negative hold without leaving a blank gap in a start-anchored list', () => {
      const { el, v } = shrinkAboveAndReturnToTop('start');
      expect(el.scrollTop).toBe(0);
      expect(v.getVirtualItems()[0]?.start).toBe(0);
      expect(readVirtualizerHoldOffset(v)).toBe(0);
    });
  });

  it('releases a cold negative correction at the WebKit top edge while upward wheels continue', () => {
    const { el, v, onChange } = mountVirtualizer('end', 1_000, (i) => (i === 0 ? 760 : 100), true);
    const upwardWheel = () => el.dispatchEvent(new WheelEvent('wheel', { deltaY: -120 }));
    scroll(el); // Initial write readback.
    vi.advanceTimersByTime(150);
    upwardWheel();
    el.scrollTop = 800;
    scroll(el);
    v.resizeItem(0, 100);
    expect(v).toHaveProperty('_holdOffset', -660);
    expect(v).toHaveProperty('_externalScrollHold', false);

    el.scrollTop = 0;
    scroll(el);
    upwardWheel();
    onChange.mockClear();
    vi.advanceTimersToNextFrame();
    expect(canWriteScroll(v)).toBe(false);
    expect(onChange).not.toHaveBeenCalled();
    upwardWheel();
    vi.advanceTimersToNextFrame();
    expect(canWriteScroll(v)).toBe(true);
    expect(onChange).toHaveBeenCalledExactlyOnceWith(v, true);
    expect(el.scrollTop).toBe(0);
    expect(v).toHaveProperty('_holdOffset', -660); // The consumer can now clear or prepend into it.
  });

  it.each(['start', 'end'] as const)(
    'caps a Chromium cold shrink at the top without writing scrollTop (anchor: %s)',
    (anchorTo) => {
      vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue(CHROMIUM_UA);
      const { el, v, onChange, scrollTo } = mountVirtualizer(anchorTo, 7_000, () => 100, true, 100);
      scroll(el); // Initial write readback.
      vi.advanceTimersByTime(150);
      wheel(el);
      el.scrollTop = 6_800;
      scroll(el);
      for (let i = 0; i < 60; i += 1) v.resizeItem(i, 89);
      expect(v).toHaveProperty('_holdOffset', -660);
      expect(v).toHaveProperty('_wheelTimer', null);

      el.scrollTop = 400;
      scroll(el);
      expect(v).toHaveProperty('_holdOffset', -400);
      vi.advanceTimersToNextFrame();
      wheel(el);
      vi.advanceTimersToNextFrame();
      expect(v).toHaveProperty('_holdOffset', -400); // The native scroll still owns the offset.
      expect(scrollTo).not.toHaveBeenCalled();

      onChange.mockClear();
      el.scrollTop = 0;
      scroll(el);
      expect(v).toHaveProperty('_holdOffset', 0);
      expect(v).toHaveProperty('_externalScrollHold', false);
      expect(onChange).toHaveBeenCalledExactlyOnceWith(v, true);

      // A header inset can put another cold row above the readable fold even at physical top.
      v.shouldAdjustScrollPositionOnItemSizeChange = (item) => item.index === 60;
      v.resizeItem(60, 89);
      expect(v.itemSizeCache.get(60)).toBe(89);
      expect(v).toHaveProperty('_holdOffset', 0);
      expect(canWriteScroll(v)).toBe(true);
      expect(scrollTo).not.toHaveBeenCalled();
    }
  );

  it('releases a positive Chromium hold after two top-edge frames while upward wheels continue', () => {
    vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue(CHROMIUM_UA);
    const { el, v, onChange, scrollTo } = mountVirtualizer('end', 1_000, () => 100, true);
    const upwardWheel = () => el.dispatchEvent(new WheelEvent('wheel', { deltaY: -120 }));
    scroll(el); // Initial write readback.
    vi.advanceTimersByTime(150);
    upwardWheel();
    el.scrollTop = 800;
    scroll(el);
    v.resizeItem(0, 300);
    expect(v).toHaveProperty('_holdOffset', 200);
    expect(v).toHaveProperty('_wheelTimer', null);

    el.scrollTop = 0;
    scroll(el);
    upwardWheel();
    onChange.mockClear();
    vi.advanceTimersToNextFrame();
    expect(canWriteScroll(v)).toBe(false);
    expect(onChange).not.toHaveBeenCalled();
    upwardWheel();
    vi.advanceTimersToNextFrame();
    expect(canWriteScroll(v)).toBe(true);
    expect(onChange).toHaveBeenCalledExactlyOnceWith(v, true);
    expect(el.scrollTop).toBe(200);
    expect(scrollTo).toHaveBeenCalledTimes(1);
    expect(v).toHaveProperty('_holdOffset', 0);
  });

  it('hands an outstanding external adjustment to the WebKit wheel timer', () => {
    const { el, v, scrollTo } = mountVirtualizer('end', 1_000, () => 100, true);
    scroll(el);
    vi.advanceTimersByTime(150);
    el.scrollTop = 800;
    scroll(el);
    v.resizeItem(0, 160);
    expect(v).toHaveProperty('_externalScrollHold', true);

    vi.advanceTimersByTime(20);
    wheel(el);
    expect(v).toHaveProperty('_externalScrollHold', false);
    expect(v).toHaveProperty('_holdOffset', 60);
    vi.advanceTimersByTime(149);
    expect(scrollTo).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(el.scrollTop).toBe(860);
  });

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

describe('TanStack DOM measurement provenance', () => {
  it.each(['ref', 'observer'])(
    'records exact measurements from the %s without shifting a straddling row',
    (path) => {
      let report: ((entries: ResizeObserverEntry[]) => void) | undefined;
      vi.stubGlobal(
        'ResizeObserver',
        class {
          constructor(callback: typeof report) {
            report = callback;
          }
          observe() {}
          unobserve() {}
          disconnect() {}
        }
      );
      const { el, v, scrollTo, onChange } = mountVirtualizer('start', 150);
      onChange.mockClear();
      const row = document.createElement('div');
      row.dataset.index = '1';
      Object.defineProperty(row, 'offsetHeight', { value: 100 });
      el.append(row);
      const version = readItemSizeCacheVersion(v);
      v.isScrolling = path === 'observer';
      v.measureElement(row);
      if (path === 'observer') {
        expect(v.itemSizeCache.has(1)).toBe(false);
        const size = { blockSize: 100, inlineSize: 300 };
        report!([
          {
            target: row,
            borderBoxSize: [size],
            contentBoxSize: [size],
            devicePixelContentBoxSize: [size],
            contentRect: new DOMRect(0, 0, size.inlineSize, size.blockSize),
          },
        ]);
      }
      expect(v.itemSizeCache.get(1)).toBe(100);
      expect(readItemSizeCacheVersion(v)).toBe(version);
      expect(onChange).not.toHaveBeenCalled();
      v.resizeItem(1, 240);
      expect(scrollTo).not.toHaveBeenCalled();
    }
  );

  it('does not mistake estimates and a display:none zero for real DOM measurements', () => {
    const { el, v, scrollTo } = mountVirtualizer('start', 100, (i) => (i === 1 ? 0 : 100));
    const row = document.createElement('div');
    row.dataset.index = '0';
    el.append(row);
    v.resizeItem(0, 100); // Turn/approval fold estimate.
    v.resizeItem(1, 0); // Synthetic hidden row size.
    v.setOptions({ ...v.options, useCachedMeasurements: true });
    v.measureElement(row);
    expect(v.itemSizeCache.size).toBe(0);
    v.setOptions({ ...v.options, useCachedMeasurements: false });
    row.dataset.index = '1';
    row.style.display = 'none';
    v.measureElement(row);
    expect(v.measurementsCache[1]).toMatchObject({ start: 100, end: 100 });
    expect(v.itemSizeCache.has(1)).toBe(false);
    v.resizeItem(1, 100); // Revealed exactly at the fold, not above it.
    expect(scrollTo).not.toHaveBeenCalled();
  });
});

it.each([-60, 60])(
  'classifies from live scrollTop with %dpx held even after an iOS tail sample',
  (hold) => {
    vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('iPhone AppleWebKit/605.1.15');
    _resetIOSDetectionForTests();
    const { el, v, scrollTo } = mountVirtualizer();
    const classificationOffset = () => readLiveClassificationOffset(v);
    scroll(el); // Clear the initial write readback and let the scroll debounce finish.
    vi.advanceTimersByTime(150);
    el.dispatchEvent(new Event('touchstart'));
    v.resizeItem(0, 100 + hold);
    expect(readVirtualizerHoldOffset(v)).toBe(hold);
    expect(classificationOffset()).toBe(200 + hold);
    el.dispatchEvent(new Event('touchend'));
    el.scrollTop = 170; // No scroll event yet.
    expect(classificationOffset()).toBe(170 + hold);
    vi.advanceTimersByTime(150);
    expect(v).toHaveProperty('_lastElementOffset', 170);
    expect(v.scrollOffset).toBe(200 + hold);
    expect(classificationOffset()).toBe(170 + hold);
    expect(scrollTo).not.toHaveBeenCalled();
  }
);

describe('virtualizerPort contract against real patched Virtualizer', () => {
  it('distinguishes active smooth flight, landed smooth reconciliation, and scrollToEnd', () => {
    const { el, v } = mountVirtualizer('start', 200);
    expect(isActiveSmoothScroll(v)).toBe(false);
    expect(hasAnySmoothScrollPhase(v)).toBe(false);
    expect(isProgrammaticTargetScroll(v)).toBe(false);

    v.scrollToIndex(15, { align: 'start', behavior: 'smooth' });
    expect(isActiveSmoothScroll(v)).toBe(true);
    expect(hasAnySmoothScrollPhase(v)).toBe(true);
    expect(isProgrammaticTargetScroll(v)).toBe(true);

    // Once the scroll reaches its target, virtual-core enters smoothLanded before clearing.
    scroll(el);
    vi.advanceTimersToNextFrame();
    expect(isActiveSmoothScroll(v)).toBe(false);
    expect(hasAnySmoothScrollPhase(v)).toBe(true);
    expect(isProgrammaticTargetScroll(v)).toBe(true);

    vi.advanceTimersToNextFrame();
    expect(hasAnySmoothScrollPhase(v)).toBe(false);
    expect(isProgrammaticTargetScroll(v)).toBe(false);

    v.scrollToEnd({ behavior: 'smooth' });
    expect(isActiveSmoothScroll(v)).toBe(true);
    expect(hasAnySmoothScrollPhase(v)).toBe(true);
    expect(isProgrammaticTargetScroll(v)).toBe(false);
  });

  it('ends at the last row while the drawn list still has the room of a row that shrank', () => {
    const { el, v, scrollTo } = mountVirtualizer('end', 1600);
    expect(v.getTotalSize()).toBe(2000);
    v.resizeItem(18, 40);
    v.scrollToEnd();
    expect(el.scrollTop).toBe(1640);
    scroll(el);
    vi.advanceTimersToNextFrame();

    Object.defineProperty(el, 'scrollHeight', { value: v.getTotalSize() });
    vi.advanceTimersByTime(200);
    expect(el.scrollTop).toBe(1640);
    expect(scrollTo).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0); // The command is done, not waiting for its time limit.
  });

  it('rebuilds measurements after evicting itemSizeCache entries via markItemSizeCacheInvalidated', () => {
    const { v } = mountVirtualizer('start', 0);
    v.resizeItem(0, 180);
    expect(readVirtualizerMeasurements(v)[1]?.start).toBe(180);

    const versionBefore = readItemSizeCacheVersion(v);
    v.itemSizeCache.delete(0);
    markItemSizeCacheInvalidated(v);
    expect(readItemSizeCacheVersion(v)).toBeGreaterThan(versionBefore);
    expect(readVirtualizerMeasurements(v)[1]?.start).toBe(100);
  });

  it('detects and cancels a pending prepend scroll anchor before _willUpdate writes', () => {
    const keys = Array.from({ length: 20 }, (_, i) => `k${i}`);
    const { el, v } = mountVirtualizer('end', 200);
    v.setOptions({ ...v.options, count: keys.length, getItemKey: (i) => keys[i]! });
    v._willUpdate();
    expect(hasPendingVirtualizerAnchor(v)).toBe(false);

    keys.unshift('prep-1', 'prep-2');
    v.setOptions({ ...v.options, count: keys.length, getItemKey: (i) => keys[i]! });
    expect(hasPendingVirtualizerAnchor(v)).toBe(true);

    clearPendingVirtualizerAnchor(v);
    expect(hasPendingVirtualizerAnchor(v)).toBe(false);
    v._willUpdate();
    expect(el.scrollTop).toBe(200);
  });

  it('banks adjustments during wheel hold, writes at rest, and cancels post-quiescence flush on clear', () => {
    const { el, v } = mountVirtualizer('start', 200);
    expect(canWriteScroll(v)).toBe(true);
    expect(applyVirtualizerScrollAdjustment(v, 50)).toBe(true);
    expect(el.scrollTop).toBe(250);
    expect(readVirtualizerHoldOffset(v)).toBe(0);

    scroll(el);
    wheel(el);
    expect(canWriteScroll(v)).toBe(false);
    expect(applyVirtualizerScrollAdjustment(v, 140)).toBe(true);
    expect(el.scrollTop).toBe(250);
    expect(readVirtualizerHoldOffset(v)).toBe(140);

    clearVirtualizerHoldOffset(v);
    expect(readVirtualizerHoldOffset(v)).toBe(0);
    expect(v.scrollOffset).toBe(250);
    vi.advanceTimersByTime(200);
    expect(el.scrollTop).toBe(250);
  });

  it('clears an external scroll hold even when _holdOffset has canceled to zero', () => {
    const { el, v, onChange, scrollTo } = mountVirtualizer('end', 1_000, () => 100, true);
    scroll(el);
    vi.advanceTimersByTime(150);

    el.scrollTop = 800;
    scroll(el);
    v.resizeItem(0, 160);
    expect(readVirtualizerHoldOffset(v)).toBe(60);
    expect(canWriteScroll(v)).toBe(false);

    v.resizeItem(1, 40);
    expect(readVirtualizerHoldOffset(v)).toBe(0);
    expect(canWriteScroll(v)).toBe(false);
    expect(v).toHaveProperty('_externalScrollHold', true);

    onChange.mockClear();
    scrollTo.mockClear();
    clearVirtualizerHoldOffset(v);
    expect(v).toHaveProperty('_externalScrollHold', false);
    expect(canWriteScroll(v)).toBe(true);
    expect(readVirtualizerHoldOffset(v)).toBe(0);
    expect(onChange).not.toHaveBeenCalled();

    expect(applyVirtualizerScrollAdjustment(v, 50)).toBe(true);
    expect(el.scrollTop).toBe(850);
    expect(scrollTo).toHaveBeenCalledTimes(1);
    expect(readVirtualizerHoldOffset(v)).toBe(0);
  });

  it('preserves reader visual position and visibility-first order on combined offscreen transitions', () => {
    const { el, v } = mountVirtualizer('end', 600);
    const events = Array.from({ length: 20 }, (_, i) => ({ getId: () => `k${i}` }) as MatrixEvent);
    v.setOptions({ ...v.options, getItemKey: (i) => events[i]!.getId()! });
    v._willUpdate();

    const connectedEl = document.createElement('div');
    el.append(connectedEl);
    v.elementsCache.set('k6', connectedEl);

    const visualTop = () => readVirtualizerMeasurements(v)[6]!.start - el.scrollTop;
    const before = visualTop();
    const resizeSpy = vi.spyOn(v, 'resizeItem');
    const makeAnchor = (contentKey: string) => ({ contentKey }) as unknown as PluginMessageGroup;

    function Probe({
      hiddenIds,
      pluginAnchors,
      estimate,
    }: {
      hiddenIds: ReadonlySet<string>;
      pluginAnchors: PluginMessageGroupPlan['byAnchor'];
      estimate: (index: number) => number;
    }) {
      useTimelineRowMeasurementResets({
        virtualizer: v,
        events,
        estimate,
        hiddenIds,
        pluginAnchors,
      });
      return null;
    }

    let renderer!: ReactTestRenderer;
    act(() => {
      renderer = create(
        createElement(Probe, {
          hiddenIds: new Set<string>(),
          pluginAnchors: new Map(),
          estimate: () => 100,
        })
      );
    });

    // Combine an offscreen anchor growth (k1: 100 -> 160), an offscreen hidden tail (k2: 100 -> 0),
    // and a connected visible anchor change (k6, must not be reset).
    act(() => {
      renderer.update(
        createElement(Probe, {
          hiddenIds: new Set(['k2']),
          pluginAnchors: new Map([
            ['k1', makeAnchor('g1')],
            ['k6', makeAnchor('g6')],
          ]),
          estimate: (i) => (i === 1 ? 160 : i === 2 ? 0 : i === 6 ? 180 : 100),
        })
      );
    });

    expect(resizeSpy.mock.calls).toEqual([
      [2, 0],
      [1, 160],
    ]);
    expect(el.scrollTop).toBe(560);
    expect(visualTop()).toBe(before);

    resizeSpy.mockClear();
    act(() => {
      renderer.update(
        createElement(Probe, {
          hiddenIds: new Set<string>(),
          pluginAnchors: new Map(),
          estimate: () => 100,
        })
      );
    });

    expect(resizeSpy.mock.calls).toEqual([
      [2, 100],
      [1, 100],
    ]);
    expect(el.scrollTop).toBe(600);
    expect(visualTop()).toBe(before);
    act(() => renderer.unmount());
  });

  it('passes sync=false from ResizeObserver notifications when deferResizeObserverSync is enabled', () => {
    const { instances } = installControllableResizeObserver();
    const mount = (deferResizeObserverSync: boolean) => {
      const el = document.createElement('div');
      Object.defineProperties(el, {
        clientWidth: { value: 300, configurable: true },
        clientHeight: { value: 300, configurable: true },
        scrollHeight: { value: 2000, configurable: true },
      });
      el.scrollTo = vi.fn((o?: ScrollToOptions | number, y?: number) => {
        const top = (typeof o === 'number' ? y : o?.top) ?? el.scrollTop;
        el.scrollTop = Math.min(el.scrollHeight - el.clientHeight, Math.max(0, top));
      });
      let onRectCb: ((rect: { width: number; height: number }) => void) | undefined;
      const onChange = vi.fn();
      const v = new Virtualizer<HTMLDivElement, HTMLElement>({
        count: 20,
        estimateSize: () => 100,
        getScrollElement: () => el,
        initialOffset: 500,
        deferResizeObserverSync,
        observeElementRect: (_inst, cb) => {
          onRectCb = cb;
          cb({ width: 300, height: 300 });
          return () => undefined;
        },
        observeElementOffset,
        scrollToFn: elementScroll,
        onChange,
      });
      document.body.append(el);
      const stop = v._didMount();
      v._willUpdate();
      const row = document.createElement('div');
      row.dataset.index = '1';
      Object.defineProperty(row, 'offsetHeight', { value: 100, configurable: true });
      el.append(row);
      v.measureElement(row);
      onChange.mockClear();
      const rowRo = instances.find((o) => o.targets.has(row))!;
      Object.defineProperty(row, 'offsetHeight', { value: 160, configurable: true });
      rowRo.callback(
        [
          {
            target: row,
            borderBoxSize: [{ blockSize: 160, inlineSize: 300 }],
          } as unknown as ResizeObserverEntry,
        ],
        {} as ResizeObserver
      );
      const rowSyncArgs = onChange.mock.calls.map(([, sync]) => sync);
      const scrollAfterRow = el.scrollTop;
      onChange.mockClear();
      v.isScrolling = true;
      onRectCb!({ width: 300, height: 500 });
      const rectSyncArgs = onChange.mock.calls.map(([, sync]) => sync);
      stop();
      el.remove();
      return { rowSyncArgs, rectSyncArgs, scrollAfterRow };
    };

    const deferred = mount(true);
    expect(deferred.scrollAfterRow).toBe(560);
    expect(deferred.rowSyncArgs).toEqual([false]);
    expect(deferred.rectSyncArgs).toEqual([false]);

    const immediate = mount(false);
    expect(immediate.rowSyncArgs).toEqual([true]);
    expect(immediate.rectSyncArgs).toEqual([true]);
  });
});
