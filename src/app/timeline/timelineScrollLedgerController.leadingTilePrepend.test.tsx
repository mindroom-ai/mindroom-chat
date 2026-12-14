// @vitest-environment jsdom
import { useCallback, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  Virtualizer,
  type VirtualItem,
  _resetIOSDetectionForTests,
  elementScroll,
  observeElementOffset,
  observeElementRect,
} from '@tanstack/virtual-core';
import {
  EXPAND_ALL_LINE_ESTIMATE_PX,
  ROOM_INTRO_KEY,
  THREAD_LOAD_OLDER_KEY,
} from './roomTimelineRows';
import * as threadHistoryAnchorPlan from './threadHistoryAnchorPlan';
import { useTimelineScrollLedgerController } from './timelineScrollLedgerController';
import {
  applyVirtualizerScrollAdjustment,
  readUnseenLiveOffset,
  readVirtualizerHoldOffset,
} from './virtualizerPort';
import { useVirtualPaginator } from './useVirtualPaginator';
import { THREAD_HEADER_BOTTOM_GAP_ATTRIBUTE } from '../ui/styles/threadHeaderInset';

const ROW_HEIGHT = 100;
const THREAD_LOAD_OLDER_PX = 40;
const VIEWPORT_HEIGHT = 600;
const estimateAnswer = (key: string, height: number) => (key === '$answer' ? ROW_HEIGHT : height);
const rangeKeys = (prefix: string, count: number) =>
  Array.from({ length: count }, (_, i) => `${prefix}${i}`);
type ActGlobal = { IS_REACT_ACT_ENVIRONMENT?: boolean };
const SAFARI_MAC_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15';
const setNavigator = (userAgent: string, platform: string, maxTouchPoints: number) =>
  Object.defineProperties(navigator, {
    userAgent: { value: userAgent, configurable: true },
    platform: { value: platform, configurable: true },
    maxTouchPoints: { value: maxTouchPoints, configurable: true },
  });

const makeRect = (top: number, height: number) =>
  ({
    top,
    bottom: top + height,
    left: 0,
    right: 390,
    width: 390,
    height,
    x: 0,
    y: top,
    toJSON: () => ({}),
  }) as DOMRect;
class NoopObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}
const setHeight = (node: HTMLElement | null, value: number) => {
  if (node) Object.defineProperty(node, 'offsetHeight', { value, configurable: true });
};
// Model a DOM height that can change on commit without reattaching the measurement ref.
const useTileMeasurement = (
  measureElement: (node: Element | null) => void,
  onAttach?: (node: Element) => void
) =>
  useCallback(
    (node: HTMLDivElement | null) => {
      if (node) {
        Object.defineProperty(node, 'offsetHeight', {
          get: () => Number(node.dataset.height),
          configurable: true,
        });
        onAttach?.(node);
      }
      measureElement(node);
    },
    [measureElement, onAttach]
  );
const renderTiles = (
  items: readonly VirtualItem[],
  measureElement: (node: HTMLDivElement | null) => void,
  heightFor: (key: string) => number
) =>
  items.map((item) => (
    <div
      key={String(item.key)}
      data-index={item.index}
      data-key={String(item.key)}
      data-height={heightFor(String(item.key))}
      ref={measureElement}
      style={{ position: 'absolute', top: item.start }}
    >
      {String(item.key)}
    </div>
  ));

const createScrollElement = (getTotalHeight: () => number, initialScrollTop = 0) => {
  const scrollElement = document.createElement('div');
  scrollElement.scrollTop = initialScrollTop;
  Object.defineProperties(scrollElement, {
    clientWidth: { value: 390, configurable: true },
    clientHeight: { value: VIEWPORT_HEIGHT, configurable: true },
    offsetWidth: { value: 390, configurable: true },
    offsetHeight: { value: VIEWPORT_HEIGHT, configurable: true },
    scrollHeight: { get: getTotalHeight, configurable: true },
  });
  scrollElement.getBoundingClientRect = () => makeRect(0, VIEWPORT_HEIGHT);
  scrollElement.scrollTo = vi.fn((options?: ScrollToOptions | number) => {
    if (typeof options === 'object' && options.top !== undefined) {
      const max = Math.max(0, scrollElement.scrollHeight - scrollElement.clientHeight);
      scrollElement.scrollTop = Math.min(Math.max(0, options.top), max);
    }
  });
  document.body.appendChild(scrollElement);
  return scrollElement;
};

describe('stable leading tile prepend anchoring in oldest-first timelines', () => {
  let dispose: (() => void) | undefined;
  const origUA = navigator.userAgent;
  const origPlatform = navigator.platform;
  const origTouchPoints = navigator.maxTouchPoints;

  afterEach(() => {
    dispose?.();
    dispose = undefined;
    vi.useRealTimers();
    _resetIOSDetectionForTests();
    vi.unstubAllGlobals();
    setNavigator(origUA, origPlatform, origTouchPoints);
    document.body.replaceChildren();
  });

  const mountRoot = (scrollElement: HTMLElement) => {
    const prevActEnv = (globalThis as ActGlobal).IS_REACT_ACT_ENVIRONMENT;
    (globalThis as ActGlobal).IS_REACT_ACT_ENVIRONMENT = false;
    const root = createRoot(scrollElement);
    dispose = () => {
      flushSync(() => root.unmount());
      (globalThis as ActGlobal).IS_REACT_ACT_ENVIRONMENT = prevActEnv;
    };
    return root;
  };

  const mountTimeline = async ({
    initialKeys,
    initialScrollTop = 0,
    headerHeight = 0,
    rootHeight = ROW_HEIGHT,
    thread = false,
    latestAtTop = false,
    initialBoundary = false,
    initialCanLoadOlder,
    suspendThreadHistoryAnchor = false,
    heightFor = () => ROW_HEIGHT,
    estimateHeightFor = (key, height) => height - (key === '$question' ? 18 : 0),
    stableKeyExtractor = false,
  }: {
    initialKeys: string[];
    initialScrollTop?: number;
    headerHeight?: number;
    rootHeight?: number;
    thread?: boolean;
    latestAtTop?: boolean;
    initialBoundary?: boolean;
    initialCanLoadOlder?: boolean;
    suspendThreadHistoryAnchor?: boolean;
    heightFor?: (key: string) => number;
    estimateHeightFor?: (key: string, height: number) => number;
    stableKeyExtractor?: boolean;
  }) => {
    const leadingKey = thread ? THREAD_LOAD_OLDER_KEY : ROOM_INTRO_KEY;
    const leadingHeight = thread ? THREAD_LOAD_OLDER_PX : EXPAND_ALL_LINE_ESTIMATE_PX;
    const onAttach = vi.fn<(node: Element) => void>();
    const onResizeReport = vi.fn();
    const resizeReports = new Map<Element, ResizeObserverCallback>();
    class Observer extends NoopObserver {
      private report: ResizeObserverCallback;
      constructor(report: ResizeObserverCallback) {
        super();
        this.report = (entries, observer) => {
          onResizeReport();
          report(entries, observer);
        };
      }
      override observe(...[target]: [] | [Element]) {
        if (target) resizeReports.set(target, this.report);
      }
      override unobserve(...[target]: [] | [Element]) {
        if (target) resizeReports.delete(target);
      }
    }
    vi.stubGlobal('ResizeObserver', Observer);
    let totalHeight = initialKeys.length * ROW_HEIGHT;
    const scrollElement = createScrollElement(() => headerHeight + totalHeight, initialScrollTop);
    scrollElement.style.scrollPaddingTop = `${headerHeight}px`;
    const root = mountRoot(scrollElement);

    let folded = new Set<string>();
    let closed = new Set<string>();
    let virtualizer: ReturnType<typeof useTimelineScrollLedgerController>['virtualizer'];
    let boundary = initialBoundary;
    let explicitFoldIntent: object | undefined;
    let canLoadOlder = initialCanLoadOlder ?? !latestAtTop;
    function Harness({ keys }: { keys: string[] }) {
      const getScrollElement = useCallback(() => scrollElement, []);
      const keysRef = useRef(keys);
      keysRef.current = keys;
      const tileHeight = (key: string) => {
        if (folded.has(key)) return 0;
        if (closed.has(key)) return 42;
        if (key === leadingKey) return leadingHeight;
        if (key === '$thread-root') return rootHeight + (boundary ? THREAD_LOAD_OLDER_PX : 0);
        return heightFor(key);
      };
      const stableGetItemKey = useCallback((index: number) => keysRef.current[index] ?? index, []);
      const stableEstimateSize = useCallback((index = 0) => {
        const key = keysRef.current[index] ?? '';
        if (key === leadingKey) return leadingHeight + 0.5;
        return estimateHeightFor(key, tileHeight(key));
      }, []);
      const controller = useTimelineScrollLedgerController({
        estimateSize: stableKeyExtractor
          ? stableEstimateSize
          : (index = 0) => {
              const key = keys[index] ?? '';
              if (key === leadingKey) return leadingHeight + 0.5;
              return estimateHeightFor(key, tileHeight(key));
            },
        foldedRowKeys: folded,
        closedBreakKeys: closed,
        explicitFoldIntent,
        inlineBoundaryKey: boundary ? '$thread-root' : undefined,
        getItemKey: stableKeyExtractor ? stableGetItemKey : (index) => keys[index] ?? index,
        getScrollElement,
        itemCount: keys.length,
        latestAtTop,
        roomId: '!room:example.org',
        threadId: thread ? '$thread-root' : undefined,
        suspendThreadHistoryAnchor,
        pinThreadLeadingItem: thread && (keys[0] === THREAD_LOAD_OLDER_KEY || boundary),
        anchorSkipLeading: latestAtTop
          ? 0
          : thread
            ? (keys[0] === THREAD_LOAD_OLDER_KEY ? 1 : 0) + (keys.includes('$thread-root') ? 1 : 0)
            : keys[0] === ROOM_INTRO_KEY
              ? 1
              : 0,
        canLoadOlder,
      });
      virtualizer = controller.virtualizer;
      totalHeight = virtualizer.getTotalSize();
      const measureTile = useTileMeasurement(controller.measureElement, onAttach);

      return (
        <>
          {headerHeight > 0 && (
            <div
              data-testid="thread-header"
              ref={(node) => setHeight(node, headerHeight)}
              style={{ height: headerHeight }}
            />
          )}
          <div
            ref={(node) => {
              controller.virtualInnerRef.current = node;
              if (node && headerHeight > 0) {
                node.getBoundingClientRect = () =>
                  makeRect(headerHeight - scrollElement.scrollTop, totalHeight);
              }
            }}
            style={{ position: 'relative', height: totalHeight }}
          >
            {renderTiles(virtualizer.getVirtualItems(), measureTile, tileHeight)}
          </div>
        </>
      );
    }

    let currentKeys = initialKeys;
    const render = (nextKeys = currentKeys) => {
      currentKeys = nextKeys;
      flushSync(() => root.render(<Harness keys={currentKeys} />));
    };

    render();
    await Promise.resolve();
    scrollElement.scrollTop = initialScrollTop;
    scrollElement.dispatchEvent(new Event('scroll'));
    render();
    await Promise.resolve();

    const getTile = (key: string) =>
      scrollElement.querySelector<HTMLElement>(`[data-key="${key}"]`)!;
    const getTileY = (key: string) =>
      headerHeight + Number.parseFloat(getTile(key).style.top) - scrollElement.scrollTop;
    const flushKeys = async (
      nextKeys: string[],
      options?: {
        fold?: string[];
        close?: string[];
        boundary?: boolean;
        canLoadOlder?: boolean;
        explicitFold?: boolean;
        onCommit?: () => void;
      }
    ) => {
      if (options?.explicitFold) explicitFoldIntent = {};
      if (options?.fold) folded = new Set(options.fold);
      if (options?.close) closed = new Set(options.close);
      if (options?.boundary !== undefined) boundary = options.boundary;
      if (options?.canLoadOlder !== undefined) canLoadOlder = options.canLoadOlder;
      render(nextKeys);
      options?.onCommit?.();
      await Promise.resolve();
      render();
    };
    const reportTile = async (key: string, height: number) => {
      const target = getTile(key);
      const report = resizeReports.get(target)!;
      const size = [{ inlineSize: 390, blockSize: height }];
      const entry: ResizeObserverEntry = {
        target,
        borderBoxSize: size,
        contentBoxSize: size,
        contentRect: makeRect(0, height),
        devicePixelContentBoxSize: size,
      };
      report([entry], new ResizeObserver(report));
      await Promise.resolve();
      render();
    };
    return {
      scrollElement,
      flushKeys,
      getVirtualizer: () => virtualizer,
      getTile,
      getTileY,
      onAttach,
      onResizeReport,
      reportTile,
      isScrolling: () => virtualizer.isScrolling,
      readCachedSize: (key: string) => virtualizer.itemSizeCache.get(key),
      getTileHeight: (key: string) => getTile(key).offsetHeight,
    };
  };

  const prependQuestion = (keys: string[]) => [keys[0]!, '$question', ...keys.slice(1)];
  const progressChain = (extraRows: string[] = []) => [
    '$thread-root',
    '$progress-1',
    '$progress-2',
    ...extraRows,
    '$answer',
    '$reader',
    ...rangeKeys('$tail-', 20),
  ];
  const closeProgressChain = { close: ['$progress-1'], fold: ['$progress-2'] };

  const webKitWheelTimers = () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    setNavigator(SAFARI_MAC_UA, 'MacIntel', 0);
  };
  const tallRootTimeline = async (
    initialScrollTop: number,
    estimateDelta: number,
    suspended = false
  ) => {
    const initialKeys = ['$thread-root', ...rangeKeys('$reply-', 20)];
    const view = await mountTimeline({
      initialKeys,
      initialScrollTop,
      initialBoundary: true,
      suspendThreadHistoryAnchor: suspended,
      rootHeight: 900,
      thread: true,
      estimateHeightFor: (key, height) =>
        key === '$thread-root' ? height + estimateDelta : height,
    });
    return { initialKeys, view };
  };

  it.each([
    ['S1, 164px at the top', 0, [52, 60, 52], 'combined'],
    ['S3, stale 52px at scrollTop=150', 150, [52], 'combined'],
    ['fold first', 150, [52], 'fold'],
    ['page first', 150, [52], 'page'],
    ['page first at the top, with the prepend shorter than the root', 0, [52], 'page'],
  ] as const)(
    'preserves the surviving reply: %s',
    async (_label, initialScrollTop, sizes, order) => {
      vi.useFakeTimers({ toFake: ['requestAnimationFrame', 'cancelAnimationFrame'] });
      const foldingRows = sizes.map((_, i) => `$progress-${i}`);
      const initialKeys = ['$thread-root', ...foldingRows, '$reader', ...rangeKeys('$tail-', 20)];
      const prepended = prependQuestion(initialKeys);
      const questionHeight = order === 'page' && initialScrollTop === 0 ? 78 : 230;
      const view = await mountTimeline({
        initialKeys,
        initialScrollTop,
        thread: true,
        heightFor: (key) =>
          key === '$question' ? questionHeight : (sizes[foldingRows.indexOf(key)] ?? ROW_HEIGHT),
      });
      const before = view.getTileY('$reader');
      if (order === 'fold') await view.flushKeys(initialKeys, { fold: foldingRows });
      if (order === 'page') await view.flushKeys(prepended);
      expect(view.getTileY('$reader')).toBe(before);
      // A finishing edit can fold the old rows after the prepend's measurement guard expires.
      vi.advanceTimersToNextFrame();
      vi.advanceTimersToNextFrame();
      await view.flushKeys(prepended, { fold: foldingRows });
      expect(view.getTileY('$reader')).toBe(before);
    }
  );

  it.each(['simultaneous', 'delayed'] as const)(
    'anchors below a same-sender answer gaining a header after a %s fold',
    async (timing) => {
      vi.useFakeTimers({ toFake: ['requestAnimationFrame', 'cancelAnimationFrame'] });
      const initialKeys = progressChain(['$reaction']);
      const prepended = prependQuestion(initialKeys);
      let answerHeight = ROW_HEIGHT;
      const view = await mountTimeline({
        initialKeys,
        initialScrollTop: 140,
        thread: true,
        heightFor: (key) =>
          key === '$answer'
            ? answerHeight
            : key === '$reaction'
              ? 0
              : key === '$question'
                ? 230
                : ROW_HEIGHT,
        estimateHeightFor: estimateAnswer,
      });
      const before = view.getTileY('$reader');
      if (timing === 'delayed') {
        await view.flushKeys(prepended);
        vi.advanceTimersToNextFrame();
        vi.advanceTimersToNextFrame();
      }
      expect(view.getTileY('$reader')).toBe(before);
      expect(view.readCachedSize('$answer')).toBe(ROW_HEIGHT);
      answerHeight += 68;
      const expectStill = () => {
        expect(view.readCachedSize('$answer')).toBe(answerHeight);
        expect(view.getTileY('$reader')).toBe(before);
        expect(view.getTileY('$answer') + view.getTileHeight('$answer')).toBe(before);
      };
      await view.flushKeys(prepended, {
        ...closeProgressChain,
        onCommit: expectStill,
      });
      expectStill();

      // A late ResizeObserver correction must move the top of the answer, not its body or reader.
      answerHeight += 2;
      await view.reportTile('$answer', answerHeight);
      expectStill();
      vi.advanceTimersToNextFrame();
      vi.advanceTimersToNextFrame();
      expectStill();
    }
  );

  it('keeps an already-headered answer with reactions measured through an automatic fold', async () => {
    const initialKeys = progressChain();
    const prepended = prependQuestion(initialKeys);
    // The gap between messages already gave this answer a header; its reactions exceed the estimate.
    const answerHeight = ROW_HEIGHT + 54;
    const view = await mountTimeline({
      initialKeys,
      initialScrollTop: 140,
      thread: true,
      heightFor: (key) => (key === '$answer' ? answerHeight : ROW_HEIGHT),
      estimateHeightFor: estimateAnswer,
    });
    const answer = view.getTile('$answer');
    const before = view.getTileY('$reader');
    expect(view.readCachedSize('$answer')).toBe(answerHeight);
    view.onAttach.mockClear();
    view.scrollElement.dispatchEvent(new Event('scroll'));
    expect(view.isScrolling()).toBe(true);
    const expectStill = () => {
      expect(view.getTile('$answer')).toBe(answer);
      expect(view.onAttach).not.toHaveBeenCalledWith(answer);
      expect(view.onResizeReport).not.toHaveBeenCalled();
      expect(view.getTileHeight('$answer')).toBe(answerHeight);
      expect(view.readCachedSize('$answer')).toBe(answerHeight);
      expect(view.getTileY('$answer') + answerHeight).toBe(view.getTileY('$reader'));
      expect(view.getTileY('$reader')).toBe(before);
    };
    await view.flushKeys(prepended, {
      ...closeProgressChain,
      onCommit: expectStill,
    });
    expectStill();
  });

  it('leaves an offscreen answer evicted when its predecessor folds', async () => {
    const initialKeys = [
      ...rangeKeys('$lead-', 80),
      '$progress',
      '$answer',
      ...rangeKeys('$tail-', 20),
    ];
    const view = await mountTimeline({
      initialKeys,
      initialScrollTop: 80 * ROW_HEIGHT,
      thread: true,
      heightFor: (key) => (key === '$answer' ? ROW_HEIGHT + 54 : ROW_HEIGHT),
      estimateHeightFor: estimateAnswer,
    });
    const answer = view.getTile('$answer');
    view.scrollElement.scrollTop = 0;
    view.scrollElement.dispatchEvent(new Event('scroll'));
    await view.flushKeys(initialKeys);
    expect(answer.isConnected).toBe(false);
    expect(view.readCachedSize('$answer')).toBe(ROW_HEIGHT + 54);
    await view.flushKeys(initialKeys, { fold: ['$progress'] });
    expect(view.readCachedSize('$answer')).toBeUndefined();
    view.scrollElement.scrollTop = 80 * ROW_HEIGHT;
    view.scrollElement.dispatchEvent(new Event('scroll'));
    await view.flushKeys(initialKeys);
    expect(view.readCachedSize('$answer')).toBe(ROW_HEIGHT + 54);
  });

  it.each([false, true])('uses the reconciled fold offset (active hold: %s)', async (held) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    if (held) setNavigator(SAFARI_MAC_UA, 'MacIntel', 0);
    const keys = ['$thread-root', '$progress', '$answer', '$reader', ...rangeKeys('$tail-', 20)];
    const view = await mountTimeline({ initialKeys: keys, initialScrollTop: 150, thread: true });
    const virtualizer = view.getVirtualizer();
    if (held) {
      view.scrollElement.dispatchEvent(new WheelEvent('wheel', { deltaY: 20 }));
      applyVirtualizerScrollAdjustment(virtualizer, 20);
      expect(readVirtualizerHoldOffset(virtualizer)).toBe(20);
    }
    expect(virtualizer.scrollOffset).toBe(held ? 170 : 150);
    view.scrollElement.scrollTop = 185; // Still unseen by the scroll observer.
    expect(readUnseenLiveOffset(virtualizer)).toBe(held ? null : 185);
    const readAnchor = vi.spyOn(virtualizer, 'getVirtualItemForOffset');

    await view.flushKeys(keys, {
      fold: ['$progress'],
      onCommit: () => {
        expect(readAnchor).toHaveBeenNthCalledWith(1, held ? 170 : 185);
        expect(virtualizer.scrollOffset).toBe(held ? 70 : 85);
        expect(view.scrollElement.scrollTop).toBe(held ? 185 : 85);
      },
    });
    readAnchor.mockRestore();
  });

  it('keeps a reply visible through the sticky header gap anchored when progress below it folds', async () => {
    const keys = [
      '$thread-root',
      '$human-reply',
      '$progress-1',
      '$progress-2',
      '$answer',
      ...rangeKeys('$tail-', 20),
    ];
    const view = await mountTimeline({
      initialKeys: keys,
      initialScrollTop: 220,
      headerHeight: 100,
      thread: true,
    });
    view.scrollElement.setAttribute(THREAD_HEADER_BOTTOM_GAP_ATTRIBUTE, '60');
    const replyY = view.getTileY('$human-reply');
    // The reply ends at y=80, below the painted header (40) but within its wrapper (100).
    expect(replyY + ROW_HEIGHT).toBe(80);

    await view.flushKeys(keys, { fold: ['$progress-1', '$progress-2'] });

    expect(view.scrollElement.scrollTop).toBe(220);
    expect(view.getTileY('$human-reply')).toBe(replyY);
  });

  it('keeps the reheadered final answer as the fallback anchor', async () => {
    const initialKeys = ['$thread-root', '$progress-1', '$progress-2', '$answer'];
    let answerHeight = 700;
    const view = await mountTimeline({
      initialKeys,
      initialScrollTop: 140,
      thread: true,
      heightFor: (key) =>
        key === '$answer' ? answerHeight : key === '$question' ? 230 : ROW_HEIGHT,
    });
    const before = view.getTileY('$answer');
    answerHeight += 68;
    await view.flushKeys(['$thread-root', '$question', ...initialKeys.slice(1)], {
      close: ['$progress-1'],
      fold: ['$progress-2'],
    });
    expect(view.getTileY('$answer')).toBe(before);
  });

  it.each([100, 900])(
    'remeasures the inline boundary without shifting a reader (root %dpx)',
    async (rootHeight) => {
      const initialKeys = ['$thread-root', ...rangeKeys('$reply-', 20)];
      const view = await mountTimeline({
        initialKeys,
        initialScrollTop: 150,
        rootHeight,
        thread: true,
      });
      await view.flushKeys(initialKeys, { boundary: true });
      const readingKey = rootHeight === 900 ? '$thread-root' : '$reply-0';
      const before = view.getTileY(readingKey);
      await view.flushKeys(initialKeys, { boundary: false });
      expect(view.getTileY(readingKey)).toBe(before);
    }
  );

  it.each([
    { estimateDelta: -100, held: false, suspended: false },
    { estimateDelta: 100, held: false, suspended: false },
    { estimateDelta: -100, held: true, suspended: false },
    { estimateDelta: 100, held: true, suspended: false },
    { estimateDelta: -100, held: false, suspended: true },
    { estimateDelta: 100, held: false, suspended: true },
  ])(
    'keeps a reader partway through a tall root steady when inline boundary ends (estimateDelta=$estimateDelta, held=$held, suspended=$suspended)',
    async ({ estimateDelta, held, suspended }) => {
      if (held) webKitWheelTimers();
      const { initialKeys, view } = await tallRootTimeline(150, estimateDelta, suspended);
      const virtualizer = view.getVirtualizer();
      expect(view.getTileY('$thread-root')).toBe(-150);
      if (held) {
        view.scrollElement.dispatchEvent(new WheelEvent('wheel', { deltaY: 20 }));
      }
      await view.flushKeys(initialKeys, { boundary: false });
      expect(view.getTileY('$thread-root')).toBe(-150);
      expect(view.scrollElement.scrollTop).toBe(150);
      expect(readVirtualizerHoldOffset(virtualizer)).toBe(0);
    }
  );

  it('keeps a reader partway through a tall root steady when inline boundary ends (suspended=false, explicit fold)', async () => {
    const { initialKeys, view } = await tallRootTimeline(150, 100);
    expect(view.getTileY('$thread-root')).toBe(-150);
    // An explicit fold bypasses the automatic anchor plan but still evicts the inline boundary.
    await view.flushKeys(initialKeys, { boundary: false, fold: ['$reply-3'], explicitFold: true });
    expect(view.getTileY('$thread-root')).toBe(-150);
    expect(view.scrollElement.scrollTop).toBe(150);
    expect(readVirtualizerHoldOffset(view.getVirtualizer())).toBe(0);
  });

  it.each([
    { estimateDelta: -100, held: false },
    { estimateDelta: 100, held: false },
    { estimateDelta: -100, held: true },
    { estimateDelta: 100, held: true },
  ])(
    'still compensates a tall root strictly above the reader when inline boundary ends (estimateDelta=$estimateDelta, held=$held)',
    async ({ estimateDelta, held }) => {
      if (held) webKitWheelTimers();
      const { initialKeys, view } = await tallRootTimeline(960, estimateDelta);
      const virtualizer = view.getVirtualizer();
      const before = view.getTileY('$reply-0');
      expect(before).toBe(-20);
      if (held) {
        view.scrollElement.dispatchEvent(new WheelEvent('wheel', { deltaY: 20 }));
      }
      await view.flushKeys(initialKeys, { boundary: false });
      if (held) {
        expect(readVirtualizerHoldOffset(virtualizer)).toBe(-THREAD_LOAD_OLDER_PX);
      } else {
        expect(view.getTileY('$reply-0')).toBe(before);
        expect(view.scrollElement.scrollTop).toBe(960 - THREAD_LOAD_OLDER_PX);
        expect(readVirtualizerHoldOffset(virtualizer)).toBe(0);
      }
    }
  );

  it.each([0, 2])(
    'evicts the offscreen root cached size when the inline boundary ends under suspended anchoring (prepended=%i)',
    async (prependedCount) => {
      const replies = rangeKeys('$reply-', 25);
      const initialKeys = ['$thread-root', ...replies];
      const view = await mountTimeline({
        initialKeys,
        initialScrollTop: 2040,
        initialBoundary: true,
        suspendThreadHistoryAnchor: true,
        rootHeight: 100,
        thread: true,
      });
      const virtualizer = view.getVirtualizer();
      expect(virtualizer.itemSizeCache.get('$thread-root')).toBe(100 + THREAD_LOAD_OLDER_PX);
      expect(virtualizer.getTotalSize()).toBe(100 + THREAD_LOAD_OLDER_PX + 25 * ROW_HEIGHT);

      const older = rangeKeys('$older-', prependedCount);
      await view.flushKeys(['$thread-root', ...older, ...replies], { boundary: false });

      expect(view.scrollElement.querySelector('[data-key="$thread-root"]')).toBeNull();
      expect(virtualizer.itemSizeCache.has('$thread-root')).toBe(false);
      expect(virtualizer.getTotalSize()).toBe(100 + (25 + prependedCount) * ROW_HEIGHT);
      expect(Number.parseFloat(view.getTile('$reply-24').style.top)).toBe(
        100 + (24 + prependedCount) * ROW_HEIGHT
      );
    }
  );

  const expectItem0PrependHolds = async (initialScrollTop: number, thread: boolean) => {
    const leadingKey = thread ? THREAD_LOAD_OLDER_KEY : ROOM_INTRO_KEY;
    const leadingHeight = thread ? THREAD_LOAD_OLDER_PX : EXPAND_ALL_LINE_ESTIMATE_PX;
    const prefix = thread ? '$reply-' : '$ev-';
    const rows = rangeKeys(prefix, 40);
    const { scrollElement, flushKeys, getTileY } = await mountTimeline({
      initialKeys: [leadingKey, ...rows],
      initialScrollTop,
      thread,
    });
    const anchorKey = initialScrollTop < leadingHeight ? `${prefix}0` : `${prefix}2`;
    const before = getTileY(anchorKey);
    if (initialScrollTop === 0) expect(before).toBe(leadingHeight);
    expect(before).toBeGreaterThanOrEqual(0);
    expect(before).toBeLessThan(ROW_HEIGHT);

    const older = rangeKeys(`$older-${prefix.slice(1)}`, 8);
    await flushKeys([leadingKey, ...older, ...rows]);
    expect(getTileY(anchorKey)).toBeCloseTo(before, 0);
    expect(scrollElement.scrollTop).toBeCloseTo(initialScrollTop + older.length * ROW_HEIGHT, 0);
  };

  it.each([0, 12, 200])(
    'holds the oldest visible room message when a backward page lands after [+all] at scrollTop=%i',
    (scrollTop) => expectItem0PrependHolds(scrollTop, false)
  );

  it.each([0, 20, 200])(
    'holds the oldest visible thread reply when Load Older prepends after item 0 at scrollTop=%i',
    (scrollTop) => expectItem0PrependHolds(scrollTop, true)
  );

  it.each([0, 20, 60])(
    'holds the oldest visible thread reply after [Load Older, thread root] when older replies prepend at scrollTop=%i',
    async (initialScrollTop) => {
      const replies = rangeKeys('$reply-', 40);
      const { scrollElement, flushKeys, getTileY } = await mountTimeline({
        initialKeys: [THREAD_LOAD_OLDER_KEY, '$thread-root', ...replies],
        initialScrollTop,
        thread: true,
      });
      const before = getTileY('$reply-0');
      expect(before).toBe(THREAD_LOAD_OLDER_PX + ROW_HEIGHT - initialScrollTop);

      const older = rangeKeys('$older-reply-', 8);
      await flushKeys([THREAD_LOAD_OLDER_KEY, '$thread-root', ...older, ...replies]);
      expect(getTileY('$reply-0')).toBeCloseTo(before, 0);
      expect(scrollElement.scrollTop).toBeCloseTo(initialScrollTop + older.length * ROW_HEIGHT, 0);
    }
  );

  it.each([
    [300, 100],
    [200, 200],
  ])(
    'keeps the paragraph in view when older replies arrive below a tall expanded thread root at scrollTop=%i',
    async (initialScrollTop, expectedParagraphY) => {
      const replies = rangeKeys('$reply-', 40);
      const { scrollElement, flushKeys, getTileY } = await mountTimeline({
        initialKeys: [THREAD_LOAD_OLDER_KEY, '$thread-root', ...replies],
        thread: true,
        rootHeight: 1200,
        initialScrollTop,
      });
      const paragraphY = () => getTileY('$thread-root') + 360;
      expect(paragraphY()).toBe(expectedParagraphY);
      expect(getTileY('$reply-0')).toBeGreaterThan(VIEWPORT_HEIGHT);

      await flushKeys([
        THREAD_LOAD_OLDER_KEY,
        '$thread-root',
        ...rangeKeys('$older-', 8),
        ...replies,
      ]);
      expect(scrollElement.scrollTop).toBe(initialScrollTop);
      expect(paragraphY()).toBe(expectedParagraphY);
    }
  );

  it('keeps scrollTop at 500 when a 120 px thread header pushes the first reply off screen at y=660', async () => {
    const replies = rangeKeys('$reply-', 40);
    const { scrollElement, flushKeys, getTileY } = await mountTimeline({
      initialKeys: [THREAD_LOAD_OLDER_KEY, '$thread-root', ...replies],
      thread: true,
      headerHeight: 120,
      rootHeight: 1000,
      initialScrollTop: 500,
    });
    const rootYBefore = getTileY('$thread-root');
    expect(getTileY('$reply-0')).toBe(660);
    expect(getTileY('$reply-0')).toBeGreaterThan(VIEWPORT_HEIGHT);

    await flushKeys([
      THREAD_LOAD_OLDER_KEY,
      '$thread-root',
      ...rangeKeys('$older-', 10),
      ...replies,
    ]);
    expect(scrollElement.scrollTop).toBe(500);
    expect(getTileY('$thread-root')).toBe(rootYBefore);
  });

  it('keeps the first message at y=22 when useVirtualPaginator widens backward at scrollTop=0', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    setNavigator(SAFARI_MAC_UA, 'MacIntel', 0);
    vi.stubGlobal('ResizeObserver', NoopObserver);
    vi.stubGlobal('IntersectionObserver', NoopObserver);
    const allRows = rangeKeys('$ev-', 80);
    let totalHeight = 41 * ROW_HEIGHT;
    const scrollElement = createScrollElement(() => totalHeight, 1000);
    const root = mountRoot(scrollElement);

    const mounted: {
      virtualizer?: ReturnType<typeof useTimelineScrollLedgerController>['virtualizer'];
      range?: { start: number; end: number };
    } = {};

    function PaginatedRoomHarness() {
      const [range, setRange] = useState({ start: 40, end: 80 });
      mounted.range = range;
      const windowRows = allRows.slice(range.start, range.end);
      const keys = [ROOM_INTRO_KEY, ...windowRows];
      const getScrollElement = useCallback(() => scrollElement, []);
      const controller = useTimelineScrollLedgerController({
        estimateSize: (index = 0) =>
          keys[index] === ROOM_INTRO_KEY ? EXPAND_ALL_LINE_ESTIMATE_PX + 0.5 : ROW_HEIGHT,
        getItemKey: (index) => keys[index] ?? index,
        getScrollElement,
        itemCount: keys.length,
        roomId: '!room:example.org',
        anchorSkipLeading: 1,
        canLoadOlder: range.start > 0,
      });
      mounted.virtualizer = controller.virtualizer;
      totalHeight = controller.virtualizer.getTotalSize();
      const measureTile = useTileMeasurement(controller.measureElement);

      const paginator = useVirtualPaginator({
        count: allRows.length,
        limit: 8,
        range,
        onRangeChange: (next) => setRange(next),
        getScrollElement,
        getItemElement: () => undefined,
        readAhead: true,
        externalBackwardScrollRestore: true,
      });

      const holdOffset = readVirtualizerHoldOffset(controller.virtualizer);
      const tileHeight = (key: string) =>
        key === ROOM_INTRO_KEY ? EXPAND_ALL_LINE_ESTIMATE_PX : ROW_HEIGHT;
      return (
        <div ref={controller.virtualInnerRef} style={{ position: 'relative', height: totalHeight }}>
          {range.start > 0 && (
            <div
              ref={(el) => {
                if (el) {
                  el.getBoundingClientRect = () =>
                    makeRect(-holdOffset - scrollElement.scrollTop, 1);
                }
                paginator.observeBackAnchor(el);
              }}
              style={{ position: 'absolute', top: -holdOffset, height: 1 }}
            />
          )}
          {renderTiles(controller.virtualizer.getVirtualItems(), measureTile, tileHeight)}
        </div>
      );
    }

    flushSync(() => root.render(<PaginatedRoomHarness />));
    await Promise.resolve();
    expect(mounted.range).toEqual({ start: 40, end: 80 });

    const yOf = (key: string) => {
      const el = scrollElement.querySelector<HTMLElement>(`[data-key="${key}"]`);
      return el ? Number.parseFloat(el.style.top) - scrollElement.scrollTop : undefined;
    };

    // Scrolling to 0 widens one page (40 -> 32) without cascading and keeps $ev-40 at y=22.
    flushSync(() => {
      scrollElement.scrollTop = 0;
      scrollElement.dispatchEvent(new Event('scroll'));
    });
    expect(mounted.range!.start).toBe(32);
    expect(scrollElement.scrollTop).toBe(800);
    expect(yOf('$ev-40')).toBe(EXPAND_ALL_LINE_ESTIMATE_PX);

    // Same at scrollTop=0 during a live desktop WebKit wheel: holds +800 then flushes cleanly.
    scrollElement.dispatchEvent(new WheelEvent('wheel', { deltaY: -120 }));
    flushSync(() => {
      scrollElement.scrollTop = 0;
      scrollElement.dispatchEvent(new Event('scroll'));
    });
    expect(mounted.range!.start).toBe(24);
    expect(scrollElement.scrollTop).toBe(0);
    expect(readVirtualizerHoldOffset(mounted.virtualizer!)).toBe(800);
    expect(yOf('$ev-32')).toBe(EXPAND_ALL_LINE_ESTIMATE_PX);

    vi.advanceTimersByTime(300);
    expect(readVirtualizerHoldOffset(mounted.virtualizer!)).toBe(0);
    expect(scrollElement.scrollTop).toBe(800);
    expect(yOf('$ev-32')).toBe(EXPAND_ALL_LINE_ESTIMATE_PX);
  });

  const runDirectVirtualizerPrepend = (extra?: {
    anchorTo?: 'start' | 'end';
    anchorSkipLeading?: number;
  }) => {
    const baseRows = rangeKeys('$ev-', 12);
    let keys = [ROOM_INTRO_KEY, ...baseRows];
    let totalHeight = 1300;
    const scrollElement = createScrollElement(() => totalHeight, 0);
    const opts = () => ({
      count: keys.length,
      getScrollElement: () => scrollElement,
      estimateSize: (index: number) => (keys[index] === ROOM_INTRO_KEY ? 22 : ROW_HEIGHT),
      getItemKey: (index: number) => keys[index]!,
      anchorTo: 'end' as const,
      scrollEndThreshold: -1,
      ...extra,
      observeElementRect,
      observeElementOffset,
      scrollToFn: elementScroll,
    });
    const virtualizer = new Virtualizer(opts());
    dispose = virtualizer._didMount();
    virtualizer._willUpdate();
    totalHeight = virtualizer.getTotalSize();
    const rawItem1 = (virtualizer as unknown as { _singleLaneMeasurements: { items: unknown[] } })
      ._singleLaneMeasurements.items[1];
    keys = [ROOM_INTRO_KEY, '$older-0', '$older-1', '$older-2', ...baseRows];
    virtualizer.setOptions(opts());
    totalHeight = virtualizer.getTotalSize();
    virtualizer._willUpdate();
    return { scrollElement, virtualizer, rawItem1 };
  };

  it('anchors on item 1 even when single-lane lazy measurements have not materialized index 1', () => {
    const { scrollElement, virtualizer, rawItem1 } = runDirectVirtualizerPrepend({
      anchorSkipLeading: 1,
    });
    expect(rawItem1).toBe('$ev-0');
    expect(scrollElement.scrollTop).toBe(300);
    const ev0 = virtualizer.getVirtualItems().find((item) => item.key === '$ev-0');
    expect(ev0!.start - scrollElement.scrollTop).toBe(22);
  });

  it('defaults anchorSkipLeading to 0 (upstream behaviour: anchors on item 0)', () => {
    const { scrollElement } = runDirectVirtualizerPrepend();
    expect(scrollElement.scrollTop).toBe(0);
  });

  it('does not adjust scrollTop on anchorTo: start even with anchorSkipLeading set', async () => {
    expect(
      runDirectVirtualizerPrepend({ anchorTo: 'start', anchorSkipLeading: 1 }).scrollElement
        .scrollTop
    ).toBe(0);
    const rows = rangeKeys('$ev-', 40);
    const { scrollElement, flushKeys } = await mountTimeline({
      initialKeys: [ROOM_INTRO_KEY, ...rows],
      initialScrollTop: 0,
      latestAtTop: true,
    });
    await flushKeys([ROOM_INTRO_KEY, ...rangeKeys('$inserted-', 8), ...rows]);
    expect(scrollElement.scrollTop).toBe(0);
  });

  it('keeps scroll offset put on a same-count reorder moving the first content row to the end', async () => {
    const rows = rangeKeys('$ev-', 50);
    const { scrollElement, flushKeys } = await mountTimeline({
      initialKeys: [ROOM_INTRO_KEY, ...rows],
      initialScrollTop: 20,
    });
    await flushKeys([ROOM_INTRO_KEY, ...rows.slice(1), rows[0]!]);
    expect(scrollElement.scrollTop).toBe(20);
  });

  const mountClampedHoldTimeline = async (inline: boolean) => {
    webKitWheelTimers();
    const openingReplies = rangeKeys('$ev-', 31);
    const initialKeys = [inline ? '$thread-root' : THREAD_LOAD_OLDER_KEY, ...openingReplies];
    const view = await mountTimeline({
      initialKeys,
      initialScrollTop: 1200,
      ...(inline ? { rootHeight: 500 } : {}),
      thread: true,
      initialBoundary: inline,
      initialCanLoadOlder: true,
    });
    return { ...view, initialKeys, openingReplies };
  };

  it('clears a clamped negative _holdOffset at scrollTop=0 when thread Load Older is inline', async () => {
    const { initialKeys, openingReplies, scrollElement, flushKeys, getVirtualizer, getTileY } =
      await mountClampedHoldTimeline(true);
    const v = getVirtualizer();

    // During an upward desktop WebKit wheel, a row above shrinks and banks a negative hold.
    scrollElement.dispatchEvent(new WheelEvent('wheel', { deltaY: -120 }));
    v.resizeItem(1, 20);
    expect(readVirtualizerHoldOffset(v)).toBe(-80);

    // Reader reaches scrollTop=0 at the root; when wheel quiescence lands, no older page can ever
    // prepend above index 0 while Load Older is inline after the root, so the hold must clear now.
    scrollElement.scrollTop = 0;
    scrollElement.dispatchEvent(new Event('scroll'));
    await flushKeys(initialKeys);
    vi.advanceTimersByTime(200);
    await flushKeys(initialKeys);
    expect(scrollElement.scrollTop).toBe(0);
    expect(readVirtualizerHoldOffset(v)).toBe(0);

    // Placing the reader at scrollTop=20 inside the root and landing the final inline history page
    // (dropping the inline boundary and setting canLoadOlder=false) must keep the root in place.
    scrollElement.dispatchEvent(new WheelEvent('wheel', { deltaY: -1 }));
    scrollElement.scrollTop = 20;
    scrollElement.dispatchEvent(new Event('scroll'));
    await flushKeys(initialKeys);
    const rootYBefore = getTileY('$thread-root');

    vi.advanceTimersByTime(200);
    await flushKeys(['$thread-root', ...rangeKeys('$older-', 20), ...openingReplies], {
      boundary: false,
      canLoadOlder: false,
    });
    expect(readVirtualizerHoldOffset(v)).toBe(0);
    expect(getTileY('$thread-root')).toBe(rootYBefore);
  });

  it('keeps a clamped negative _holdOffset at scrollTop=0 while a standalone leading Load Older can still prepend above', async () => {
    const { initialKeys, scrollElement, flushKeys, getVirtualizer } =
      await mountClampedHoldTimeline(false);
    const v = getVirtualizer();

    scrollElement.dispatchEvent(new WheelEvent('wheel', { deltaY: -120 }));
    v.resizeItem(1, 20);
    expect(readVirtualizerHoldOffset(v)).toBe(-80);

    scrollElement.scrollTop = 0;
    scrollElement.dispatchEvent(new Event('scroll'));
    await flushKeys(initialKeys);
    vi.advanceTimersByTime(200);
    await flushKeys(initialKeys);
    expect(scrollElement.scrollTop).toBe(0);
    expect(readVirtualizerHoldOffset(v)).toBe(-80);
  });

  it('skips full thread history planning and unmeasured re-estimation on unchanged fold Sets and tail appends', async () => {
    const initialKeys = ['$thread-root', ...rangeKeys('$ev-', 500)];
    const estimateSpy = vi.fn((_key: string, height: number) => height);
    const planSpy = vi.spyOn(threadHistoryAnchorPlan, 'planThreadHistoryAnchor');
    try {
      const { flushKeys } = await mountTimeline({
        initialKeys,
        initialScrollTop: 12_000,
        thread: true,
        estimateHeightFor: estimateSpy,
        stableKeyExtractor: true,
      });

      // Fresh folded/closed Set objects with identical contents must not plan or re-estimate.
      estimateSpy.mockClear();
      planSpy.mockClear();
      await flushKeys(initialKeys, { fold: [], close: [] });
      expect(planSpy.mock.results.map(({ value }) => value)).toEqual([undefined]);
      expect(estimateSpy).not.toHaveBeenCalled();

      // Appending a single reply at the tail must skip full-history planning (no extra reheader pass).
      estimateSpy.mockClear();
      planSpy.mockClear();
      const withTail = [...initialKeys, '$tail-new'];
      await flushKeys(withTail, { fold: [], close: [] });
      expect(planSpy.mock.results.map(({ value }) => value)).toEqual([undefined]);
      const callsByKey = new Map<string, number>();
      for (const [key] of estimateSpy.mock.calls) {
        callsByKey.set(key, (callsByKey.get(key) ?? 0) + 1);
      }
      expect(Math.max(0, ...callsByKey.values())).toBeLessThanOrEqual(1);
    } finally {
      planSpy.mockRestore();
    }
  });

  it('resolves the active prepend survivor without linearly rescanning measurementsCache on every row resize', async () => {
    const initialKeys = ['$thread-root', ...rangeKeys('$ev-', 80)];
    const { flushKeys, getVirtualizer } = await mountTimeline({
      initialKeys,
      initialScrollTop: 1_500,
      thread: true,
    });

    // Prepend 40 older rows so survivorAnchorRef is active during settlement.
    const prepended = ['$thread-root', ...rangeKeys('$older-', 40), ...initialKeys.slice(1)];
    await flushKeys(prepended);

    const v = getVirtualizer();
    const findIndexSpy = vi.spyOn(Array.prototype, 'findIndex');
    try {
      for (let index = 1; index <= 10; index += 1) {
        v.resizeItem(index, 120);
      }
      expect(findIndexSpy).not.toHaveBeenCalled();
    } finally {
      findIndexSpy.mockRestore();
    }
  });
});
