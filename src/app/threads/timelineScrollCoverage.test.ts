// @vitest-environment jsdom
import React from 'react';
import { act, create } from 'react-test-renderer';
import {
  _resetIOSDetectionForTests,
  Virtualizer,
  type VirtualizerOptions,
} from '@tanstack/react-virtual';
import { describe, expect, it, vi } from 'vitest';
import { useTimelineScrollLedgerController } from '../timeline/timelineScrollLedgerController';
import { readVirtualizerHoldOffset } from '../timeline/virtualizerPort';
import { appendMeasuredRow, scrollGeometry } from '../timeline/test-utils/virtualizerScrollFixture';
import {
  createThreadScrollProjector,
  firstThreadWindowEventIndex,
  threadScrollRange,
} from '../timeline/threadScrollRange';

vi.mock('@tanstack/react-virtual', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@tanstack/react-virtual')>();
  return {
    ...actual,
    useVirtualizer: (options: VirtualizerOptions<HTMLDivElement, Element>) =>
      actual.useVirtualizer({
        ...options,
        initialRect: { width: 390, height: 600 },
        initialOffset: 6000,
      }),
  };
});

const measureCoverage = (
  sizes: number[],
  threadId: string | null = '$thread',
  steps = [{ offset: 6000, height: 600, margin: 0 }]
) => {
  let instance: Virtualizer<HTMLDivElement, Element>;
  const Harness = () => {
    const controller = useTimelineScrollLedgerController({
      estimateSize: (index = 0) => sizes[index]!,
      getItemKey: (index) => index,
      getScrollElement: () => null,
      itemCount: sizes.length,
      roomId: '!room:example.org',
      threadId: threadId ?? undefined,
    });
    instance = controller.virtualizer;
    return null;
  };
  let renderer: ReturnType<typeof create>;
  act(() => {
    renderer = create(React.createElement(Harness));
  });
  const coverages = steps.map(({ offset, height, margin }) => {
    act(() => renderer.update(React.createElement(Harness)));
    instance!.scrollOffset = offset;
    instance!.scrollRect = { width: 390, height };
    instance!.setOptions({ ...instance!.options, scrollMargin: margin });
    const items = instance!.getVirtualItems();
    return {
      before: offset - items[0]!.start,
      after: items[items.length - 1]!.end - (offset + height),
      indexes: items.map((item) => item.index),
    };
  });
  act(() => renderer!.unmount());
  return coverages;
};

describe('thread scroll coverage with real virtual-core ranges', () => {
  it.each([undefined, '$thread'])(
    'refreshes same-row resize coverage across room/thread navigation (initial thread: %s)',
    async (initialThreadId) => {
      let rootHeight = 600;
      let rootWidth = 390;
      const root = document.createElement('div');
      root.scrollTop = 6000;
      root.getBoundingClientRect = () => new DOMRect(0, 0, rootWidth, rootHeight);
      Object.defineProperties(root, {
        scrollHeight: { value: 15000 },
        clientWidth: { get: () => rootWidth },
        clientHeight: { get: () => rootHeight },
        offsetWidth: { get: () => rootWidth },
        offsetHeight: { get: () => rootHeight },
      });
      const observers = new Map<Element, ResizeObserverCallback>();
      class ControlledResizeObserver {
        constructor(private readonly callback: ResizeObserverCallback) {}

        observe(element: Element) {
          observers.set(element, this.callback);
        }

        unobserve(element: Element) {
          observers.delete(element);
        }

        disconnect() {
          observers.clear();
        }
      }
      vi.stubGlobal('ResizeObserver', ControlledResizeObserver);
      const resize = (height: number, width = 390) => {
        rootHeight = height;
        rootWidth = width;
        act(() => {
          observers.get(root)!(
            [
              {
                target: root,
                borderBoxSize: [{ inlineSize: width, blockSize: height }],
              } as unknown as ResizeObserverEntry,
            ],
            {} as ResizeObserver
          );
        });
      };
      const sizes = [...Array<number>(60).fill(100), 3000, ...Array<number>(60).fill(100)];
      const getScrollElement = () => root;
      const key = (index: number) => index;
      const rewrappedKey = (index: number) => index;
      let renderedBefore = 0;
      let renders = 0;
      let instance: Virtualizer<HTMLDivElement, Element>;
      const Harness = ({ threadId }: { threadId?: string }) => {
        renders += 1;
        const controller = useTimelineScrollLedgerController({
          estimateSize: (index = 0) => {
            // Rewrap two rows inside the leading buffer without moving the visible tall row.
            if (rootWidth === 320 && index === 47) return 150;
            if (rootWidth === 320 && index === 50) return 50;
            return sizes[index]!;
          },
          getItemKey: rootWidth === 320 ? rewrappedKey : key,
          getScrollElement,
          itemCount: sizes.length,
          roomId: '!room:example.org',
          threadId,
        });
        instance = controller.virtualizer;
        renderedBefore = 6000 - instance.getVirtualItems()[0]!.start;
        return null;
      };
      let renderer: ReturnType<typeof create> | undefined;
      try {
        act(() => {
          renderer = create(React.createElement(Harness, { threadId: initialThreadId }));
        });
        if (!initialThreadId) {
          expect(renderedBefore).toBe(1000);
          act(() => renderer!.update(React.createElement(Harness, { threadId: '$thread' })));
        }
        expect(instance!.range).toEqual({ startIndex: 60, endIndex: 60 });
        expect(renderedBefore).toBe(1200);
        const extractor = instance!.options.rangeExtractor;
        act(() => renderer!.update(React.createElement(Harness, { threadId: '$thread' })));
        expect(instance!.options.rangeExtractor).toBe(extractor);
        // Two rapid scrolls stay in the same 3,000 px row. The second still extends the
        // projected range, without moving the first event used by the paginator.
        const baseWindow = instance!.getVirtualItems().map((item) => item.index);
        const firstEvent = firstThreadWindowEventIndex(instance!, 0);
        const range = { ...instance!.range!, count: sizes.length, overscan: 10, lanes: 1 };
        const forward = threadScrollRange(range, instance!, false, 100_000);
        const backward = threadScrollRange(range, instance!, false, -100_000);
        // At most 7H ahead and exactly 1H behind for reversal, even at extreme velocity.
        expect([forward[0], forward.at(-1)]).toEqual([54, 103]);
        expect([backward[0], backward.at(-1)]).toEqual([18, 67]);
        let now = 100;
        const clock = vi.spyOn(window.performance, 'now').mockImplementation(() => now);
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        try {
          act(() => {
            root.scrollTop = 6_050;
            root.dispatchEvent(new Event('scroll'));
          });
          expect(instance!.getVirtualItems().map((item) => item.index)).toEqual(baseWindow);
          act(() => {
            now += 16;
            root.scrollTop = 7_600;
            root.dispatchEvent(new Event('scroll'));
          });
          expect(instance!.range).toEqual({ startIndex: 60, endIndex: 60 });
          expect(instance!.getVirtualItems().at(-1)?.index).toBeGreaterThan(baseWindow.at(-1)!);
          expect(firstThreadWindowEventIndex(instance!, 0)).toBe(firstEvent);
          act(() => {
            vi.advanceTimersByTime(150);
          });
          expect(instance!.getVirtualItems().map((item) => item.index)).toEqual(baseWindow);
          expect(instance!.options.rangeExtractor).toBe(extractor);
        } finally {
          vi.useRealTimers();
          clock.mockRestore();
        }
        // Growing the last buffered row pushes its neighbor out without changing visible rows.
        expect(instance!.getVirtualItems().at(-1)?.index).toBe(73);
        await act(async () => {
          instance!.resizeItem(72, 150);
          await Promise.resolve();
        });
        expect(instance!.range).toEqual({ startIndex: 60, endIndex: 60 });
        expect(instance!.getVirtualItems().at(-1)?.index).toBe(72);
        resize(600, 320);
        expect(instance!.range).toEqual({ startIndex: 60, endIndex: 60 });
        expect(renderedBefore).toBe(1300);
        resize(1000);
        expect(instance!.range).toEqual({ startIndex: 60, endIndex: 60 });
        expect(renderedBefore).toBeGreaterThanOrEqual(2000);

        act(() => renderer!.update(React.createElement(Harness, {})));
        expect(renderedBefore).toBe(1000);
        const roomRenders = renders;
        resize(600);
        expect(renders).toBe(roomRenders);
        expect(renderedBefore).toBe(1000);

        act(() => renderer!.update(React.createElement(Harness, { threadId: '$other-thread' })));
        expect(renderedBefore).toBe(1200);
        resize(1000);
        expect(renderedBefore).toBeGreaterThanOrEqual(2000);
      } finally {
        act(() => renderer?.unmount());
        vi.unstubAllGlobals();
      }
      expect(observers.size).toBe(0);
    }
  );

  it.each([
    {
      name: 'single shrink at the true start',
      sizes: [25],
      offset: 0,
      older: false,
      held: 0,
      released: 0,
      settledTop: 0,
    },
    {
      name: 'multiple shrinks at the true start',
      sizes: Array<number>(7).fill(35),
      offset: 0,
      older: false,
      held: 0,
      released: 0,
      settledTop: 0,
    },
    {
      name: 'partial clamp before the true start',
      sizes: [25],
      offset: 20,
      older: false,
      held: -20,
      released: 0,
      settledTop: 0,
    },
    {
      name: 'top with an older page available',
      sizes: [25],
      offset: 0,
      older: true,
      held: 0,
      released: 0,
      settledTop: 0,
    },
    {
      name: 'paginated top after 40 cold shrinks, followed by a 50-row prepend',
      sizes: Array<number>(40).fill(80),
      offset: 0,
      older: true,
      held: 0,
      released: 0,
      settledTop: 0,
      prependCount: 50,
    },
    {
      name: 'mid-thread',
      sizes: [25],
      offset: 800,
      older: false,
      held: -75,
      released: 0,
      settledTop: 725,
    },
  ])(
    'handles Android touch measurement holds: $name',
    async ({ sizes, offset, older, held, released, settledTop, prependCount }) => {
      vi.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout', 'requestAnimationFrame', 'cancelAnimationFrame'],
      });
      const userAgent = vi
        .spyOn(navigator, 'userAgent', 'get')
        .mockReturnValue(
          'Mozilla/5.0 (Linux; Android 15; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36'
        );
      const platform = vi.spyOn(navigator, 'platform', 'get').mockReturnValue('Linux armv8l');
      _resetIOSDetectionForTests();
      let keys = Array.from({ length: 100 }, (_, index) => index);
      let measuredCorrection = 0;
      const { element, writes, scrollTo } = scrollGeometry(
        () => keys.length * 100 + measuredCorrection,
        600
      );
      let instance: Virtualizer<HTMLDivElement, Element>;
      let measureElement: (node: Element | null) => void;
      let rowZeroTop: number | undefined;
      const getScrollElement = () => element;
      const estimateSize = () => 100;
      const leading = prependCount ? 1 : 0;
      const Harness = ({ rows }: { rows: number[] }) => {
        const getItemKey = React.useCallback((index: number) => rows[index]!, [rows]);
        const controller = useTimelineScrollLedgerController({
          estimateSize,
          getItemKey,
          getScrollElement,
          itemCount: rows.length,
          anchorSkipLeading: leading,
          roomId: '!room:example.org',
          threadId: '$thread',
          canLoadOlder: older,
        });
        instance = controller.virtualizer;
        measureElement = controller.measureElement;
        const rowZero = instance.getVirtualItems().find(({ index }) => index === 0);
        rowZeroTop = rowZero && rowZero.start - element.scrollTop;
        return null;
      };
      const move = (top: number) => {
        element.scrollTop = top;
        element.dispatchEvent(new Event('scroll'));
      };
      const expectCovered = () => {
        let coveredThrough = element.scrollTop;
        const bottom = coveredThrough + element.clientHeight;
        for (const { start, end } of instance!.getVirtualItems()) {
          if (end <= coveredThrough) continue;
          expect(start).toBeLessThanOrEqual(coveredThrough);
          coveredThrough = end;
          if (coveredThrough >= bottom) break;
        }
        expect(coveredThrough).toBeGreaterThanOrEqual(bottom);
      };
      let renderer: ReturnType<typeof create> | undefined;
      try {
        act(() => {
          renderer = create(React.createElement(Harness, { rows: keys }));
        });
        act(() => {
          move(6000); // Initial write readback.
          vi.advanceTimersByTime(150);
        });
        scrollTo.mockClear();
        const approach = prependCount ? 4800 : 800;
        await act(async () => {
          element.dispatchEvent(new Event('touchstart'));
          move(approach);
          sizes.forEach((size, index) =>
            measureElement!(appendMeasuredRow(element, leading + index, size))
          );
          await Promise.resolve(); // The controller batches cold rows mounted during a scroll.
        });
        const coldHold = sizes.reduce((sum, size) => sum + size - 100, 0);
        measuredCorrection = coldHold;
        expect(readVirtualizerHoldOffset(instance!)).toBe(coldHold);
        expect(instance!).toHaveProperty('_externalScrollHold', true);
        expect(writes()).toEqual([]);

        const sameRange = offset <= 20 && sizes.length === 1 && !older;
        if (sameRange) act(() => move(80)); // The layout offset is 5, in the same range as 0.
        const before = instance!.range;
        if (offset !== approach) act(() => move(offset));
        if (sameRange) expect(instance!.range).toEqual(before);
        expect(readVirtualizerHoldOffset(instance!)).toBe(held);
        expect(instance!.scrollOffset).toBe(offset + held);
        expect(rowZeroTop).toBeCloseTo(-offset - held);
        expect(writes()).toEqual([]);
        if (prependCount) expectCovered();

        act(() => {
          vi.advanceTimersByTime(150);
        });
        expect(instance!.isScrolling).toBe(false);
        expect(readVirtualizerHoldOffset(instance!)).toBe(held); // Still touching.
        expect(writes()).toEqual([]);

        act(() => {
          window.dispatchEvent(new Event('touchend'));
          vi.advanceTimersByTime(150);
        });
        expect(readVirtualizerHoldOffset(instance!)).toBe(released);
        expect(instance!).toHaveProperty('_externalScrollHold', false);
        expect(element.scrollTop).toBe(settledTop);
        expect(rowZeroTop).toBeCloseTo(-settledTop - released);
        expect(writes()).toEqual(offset === settledTop ? [] : [settledTop]);

        if (prependCount) {
          expectCovered();
          const firstMessageTop = () =>
            instance!.getVirtualItems().find(({ key }) => key === 1)!.start - element.scrollTop;
          const readerTop = firstMessageTop();
          expect(readerTop).toBe(100);
          // Leave the leading control (key 0) in place; the first real message must anchor.
          keys = [0, ...Array.from({ length: prependCount }, (_, i) => -(i + 1)), ...keys.slice(1)];
          act(() => renderer!.update(React.createElement(Harness, { rows: keys })));
          expect(readVirtualizerHoldOffset(instance!)).toBe(0);
          expect(element.scrollTop).toBe(5_000);
          expect(firstMessageTop()).toBe(readerTop);
          expectCovered();
        }
      } finally {
        act(() => renderer?.unmount());
        element.remove();
        vi.useRealTimers();
        userAgent.mockRestore();
        platform.mockRestore();
        _resetIOSDetectionForTests();
      }
    }
  );

  it('keeps two screens of messages ready across dense invisible streaming edits', () => {
    const sizes = Array.from({ length: 200 }, () => [100, ...Array<number>(80).fill(0)]).flat();
    const coverage = measureCoverage(sizes)[0]!;
    expect(coverage.before).toBeGreaterThanOrEqual(1200);
    expect(coverage.after).toBeGreaterThanOrEqual(1200);
    expect(coverage.before).toBeLessThanOrEqual(1400);
    expect(coverage.after).toBeLessThanOrEqual(1400);
    // Preserve sequential render context and the original event indices.
    expect(
      coverage.indexes.every((index, i) => i === 0 || index === coverage.indexes[i - 1]! + 1)
    ).toBe(true);
  });

  it('keeps short messages buffered by distance instead of ten row indices', () => {
    const coverage = measureCoverage(Array<number>(1000).fill(24))[0]!;
    expect(coverage.before).toBeGreaterThanOrEqual(1200);
    expect(coverage.after).toBeGreaterThanOrEqual(1200);
  });

  it('preserves the existing room timeline range', () => {
    const coverage = measureCoverage(Array<number>(1000).fill(24), null)[0]!;
    expect(coverage.before).toBe(240);
    expect(coverage.after).toBeLessThanOrEqual(264);
  });

  it('tracks rapid reverse scrolling, viewport resize, and a shifted ledger', () => {
    const sizes = Array.from({ length: 400 }, (_, i) => [
      i % 2 ? 24 : 180,
      ...Array<number>(50).fill(0),
    ]).flat();
    const steps = [
      { offset: 20000, height: 600, margin: 0 },
      { offset: 16000, height: 600, margin: 0 },
      { offset: 18000, height: 600, margin: 0 },
      { offset: 18000, height: 400, margin: 0 },
      { offset: 16000, height: 800, margin: -3400 },
    ];
    measureCoverage(sizes, '$thread', steps).forEach((coverage, index) => {
      expect(coverage.before).toBeGreaterThanOrEqual(steps[index]!.height * 2);
      expect(coverage.after).toBeGreaterThanOrEqual(steps[index]!.height * 2);
      expect(coverage.before).toBeLessThan(steps[index]!.height * 2 + 360);
      expect(coverage.after).toBeLessThan(steps[index]!.height * 2 + 360);
    });
  });

  it('clamps to loaded content at either edge without inventing rows', () => {
    const sizes = Array.from({ length: 40 }, () => [100, ...Array<number>(20).fill(0)]).flat();
    const [start, end] = measureCoverage(sizes, '$thread', [
      { offset: 0, height: 600, margin: 0 },
      { offset: 3400, height: 600, margin: 0 },
    ]);
    expect(start!.indexes[0]).toBe(0);
    expect(start!.before).toBe(0);
    expect(end!.indexes.at(-1)).toBe(sizes.length - 1);
    expect(end!.after).toBe(0);
  });
});

it('derives projection from delivery, acceleration and commit cost, and resets on reversal', () => {
  const projector = createThreadScrollProjector();
  projector.sample(10_000, 100, 'backward', 600);
  expect(projector.distance()).toBe(0);
  projector.committed(108);
  projector.sample(9_000, 116, 'backward', 600);
  expect(projector.distance()).toBe(-1_500);
  projector.committed(132);
  projector.sample(7_000, 132, 'backward', 600);
  expect(projector.distance()).toBe(-6_000);
  expect(projector.sample(7_500, 148, 'forward', 600)).toBe(true);
  expect(projector.distance()).toBe(0);
  projector.sample(9_500, 164, 'forward', 600);
  expect(projector.distance()).toBe(4_000);
  expect(projector.sample(9_500, 314, null, 600)).toBe(true);
  expect(projector.distance()).toBe(0);
});
