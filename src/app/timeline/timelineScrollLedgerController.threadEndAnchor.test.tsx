// @vitest-environment jsdom
import { useCallback, useEffect, useReducer, useRef } from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import {
  Virtualizer,
  _resetIOSDetectionForTests,
  elementScroll,
  observeElementOffset,
  observeElementRect,
} from '@tanstack/react-virtual';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  readVirtualizerHoldOffset,
  useTimelineScrollLedgerController,
} from './timelineScrollLedgerController';
import {
  useRoomFocusScrollController,
  type ScrollToBottomState,
} from './roomFocusScrollController';
import { useThreadBackPaginationController } from './threadBackPaginationController';
import { useViewScopedFlag } from './roomTimelineViewScope';
import { useGestureBottomPins, useThreadOpenedAtLatest } from './roomTimelineScroll';
import { useTimelineLiveEnd } from './timelineLiveEnd';
import type { ThreadTargetCommands } from '../threads/open/threadSessionTypes';

const ROW_HEIGHT = 100;
const VIEWPORT_HEIGHT = 600;
const HEADER_PX = 120;
const COMPOSER_PX = 120;
const REAL_BOTTOM = HEADER_PX + 50 * ROW_HEIGHT + COMPOSER_PX - VIEWPORT_HEIGHT;
const IPHONE_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.4 Mobile/15E148 Safari/604.1';
const DESKTOP_CHROME_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36';

const STUB_KEYS = ['$root', '$latest'];
const PAGE_ONE = Array.from({ length: 29 }, (_, i) => `$page-1-${i}`);
const SAFARI_MAC_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15';

const scrollGeometry = (getHeight: () => number) => {
  const viewport = { height: VIEWPORT_HEIGHT };
  const element = document.createElement('div');
  Object.defineProperties(element, {
    clientWidth: { value: 390 },
    clientHeight: { get: () => viewport.height },
    offsetWidth: { value: 390 },
    offsetHeight: { get: () => viewport.height },
    scrollHeight: { get: () => (viewport.height > 0 ? Math.max(viewport.height, getHeight()) : 0) },
  });
  const scrollTo = vi.fn((options?: ScrollToOptions | number) => {
    if (typeof options === 'object' && options.top !== undefined && options.behavior !== 'smooth') {
      element.scrollTop = Math.max(
        0,
        Math.min(options.top, element.scrollHeight - element.clientHeight)
      );
    }
  });
  element.scrollTo = scrollTo;
  document.body.appendChild(element);
  const writes = () => scrollTo.mock.calls.map(([options]) => (options as ScrollToOptions).top);
  return { element, viewport, scrollTo, writes };
};

const scrollInternals = (v: Virtualizer<HTMLDivElement, Element>) =>
  v as unknown as {
    _clampedAdjustment: { target: number; maxAtWrite: number } | null;
    _trailing: number;
    _readElementOffset: () => number | null;
    _retryClampedAdjustment: () => void;
    applyScrollAdjustment: (delta: number) => void;
    pendingWrite: unknown;
  };

const visualTopOf = (v: Virtualizer<HTMLDivElement, Element>, el: HTMLElement, index: number) =>
  v.getVirtualItems().find((item) => item.index === index)!.start - el.scrollTop;

const dragTouchTo = (el: HTMLElement, top: number) => {
  el.dispatchEvent(new Event('touchstart'));
  el.scrollTop = top;
  el.dispatchEvent(new Event('scroll'));
};

const appendMeasuredRow = (el: HTMLElement, index: number, height: number) => {
  const node = document.createElement('div');
  node.dataset.index = String(index);
  Object.defineProperty(node, 'offsetHeight', { value: height, configurable: true });
  el.appendChild(node);
  return node;
};

const setRect = (element: HTMLElement, top: number, height: number) => {
  Object.defineProperty(element, 'offsetHeight', { configurable: true, value: height });
  element.getBoundingClientRect = () =>
    ({ top, bottom: top + height, height, left: 0, right: 0, width: 0 }) as DOMRect;
};

const mountTiles = (
  scrollElement: HTMLElement,
  listHeight: number,
  tiles: readonly { index: number; top: number; height: number }[]
) => {
  const inner = scrollElement.firstElementChild;
  if (!(inner instanceof HTMLElement)) throw new Error('Virtual inner element never mounted');
  setRect(inner, 0, listHeight);
  const nodes = tiles.map(({ index, top, height }) => {
    const tile = document.createElement('div');
    tile.dataset.index = String(index);
    setRect(tile, top, height);
    return tile;
  });
  inner.replaceChildren(...nodes);
};

const mountShrunkNewestTile = (
  scrollElement: HTMLElement,
  listHeight: number,
  newestIndex: number,
  shrunkHeight: number
) =>
  mountTiles(scrollElement, listHeight, [
    { index: newestIndex, top: newestIndex * ROW_HEIGHT, height: shrunkHeight },
  ]);

const stubUserAgent = (userAgent: string, platform: string, maxTouchPoints: number) => {
  Object.defineProperty(navigator, 'userAgent', { value: userAgent, configurable: true });
  Object.defineProperty(navigator, 'platform', { value: platform, configurable: true });
  Object.defineProperty(navigator, 'maxTouchPoints', {
    value: maxTouchPoints,
    configurable: true,
  });
  _resetIOSDetectionForTests();
};

const noTargets: ThreadTargetCommands = {
  getPending: () => undefined,
  queue: () => undefined,
  complete: () => undefined,
  discard: () => undefined,
  advanceAttempt: () => undefined,
  wakeRetry: () => undefined,
};

describe('thread end-anchoring delegates bottom-following to the thread pin hooks', () => {
  let dispose: (() => void) | undefined;
  const origUA = navigator.userAgent;
  const origPlatform = navigator.platform;
  const origTouchPoints = navigator.maxTouchPoints;

  afterEach(() => {
    dispose?.();
    dispose = undefined;
    vi.useRealTimers();
    stubUserAgent(origUA, origPlatform, origTouchPoints);
    document.body.replaceChildren();
  });

  const mountThread = async (
    initialScrollTop?: number,
    opensAtLatest = false,
    coldStub = false
  ) => {
    const reactGlobal = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
    const prevActEnv = reactGlobal.IS_REACT_ACT_ENVIRONMENT;
    reactGlobal.IS_REACT_ACT_ENVIRONMENT = false;

    const mounted: {
      virtualizer?: ReturnType<typeof useTimelineScrollLedgerController>['virtualizer'];
    } = {};
    let renderedListHeight = 0;
    let nextRefCommit: (() => void) | undefined;

    const {
      element: scrollElement,
      scrollTo,
      writes,
    } = scrollGeometry(() => HEADER_PX + renderedListHeight + COMPOSER_PX);
    scrollElement.scrollTop = initialScrollTop ?? 0;

    const root = createRoot(scrollElement);
    dispose = () => {
      flushSync(() => root.unmount());
      reactGlobal.IS_REACT_ACT_ENVIRONMENT = prevActEnv;
    };

    const pins: { current: ScrollToBottomState } = { current: { count: 0, smooth: false } };
    const initialKeys = coldStub
      ? STUB_KEYS
      : Array.from({ length: opensAtLatest ? 192 : 50 }, (_, i) => `$m-${i}`);
    let firstRows: number[] | undefined;

    function ThreadHarness({
      keys,
      openPending,
      tick,
    }: {
      keys: string[];
      openPending: boolean;
      tick: number;
    }) {
      void tick;
      const scrollRef = useRef<HTMLDivElement | null>(scrollElement);
      const alive = useCallback(() => true, []);
      const getScrollElement = useCallback(() => scrollElement, []);
      const backController = useThreadBackPaginationController();
      const readerScrolledRef = useViewScopedFlag('!room:example.org|$thread-1');
      const [, forceRender] = useReducer((v: number) => v + 1, 0);
      const opened = useThreadOpenedAtLatest('!room:example.org|$thread-1', openPending);
      const { startOpen } = opened;
      useEffect(() => startOpen(), [startOpen]);

      const controller = useTimelineScrollLedgerController({
        estimateSize: () => ROW_HEIGHT,
        getItemKey: (index) => keys[index] ?? index,
        getScrollElement,
        itemCount: keys.length,
        roomId: '!room:example.org',
        threadId: '$thread-1',
        opensAtLatest,
        anchorSkipLeading: coldStub ? 1 : 0,
      });
      mounted.virtualizer = controller.virtualizer;
      renderedListHeight = controller.virtualizer.getTotalSize();
      const rows = controller.virtualizer.getVirtualItems();
      if (rows.length) firstRows ??= rows.map((row) => row.index);

      const gesturePins = useGestureBottomPins({
        backController,
        scrollToBottomRef: pins,
        readerScrolledRef,
        onFirstGesture: forceRender,
        onThreadTakeover: () => controller.virtualizer.cancelScroll(),
      });

      const scrollThreadToEnd = useCallback(
        (smooth = false) => {
          controller.virtualizer.scrollToEnd({ behavior: smooth ? 'smooth' : 'auto' });
        },
        [controller.virtualizer]
      );

      useRoomFocusScrollController({
        alive,
        atBottomAnchorRef: { current: null },
        focusScrollResetToken: '!room:example.org',
        threadTargets: noTargets,
        pendingThreadOpenTick: 0,
        retryPagination: () => undefined,
        roomId: '!room:example.org',
        scrollRef,
        scrollThreadToEnd,
        scrollToBottomRef: pins,
        scrollToElement: () => false,
        scrollToItem: () => false,
        setAtBottom: () => undefined,
        setFocusItem: () => undefined,
        suppressFocusPaginationRef: { current: false },
        isThreadOpenBottomPinSuppressed: backController.isOpenBottomPinSuppressed,
        requestThreadOpenBottomPin: () => backController.requestOpenBottomPin(pins),
        cancelThreadOpenBottomPin: gesturePins.onThreadGesture,
        shouldApplyThreadBottomPin: gesturePins.shouldApplyBottomPin,
        threadEventIndexMapRef: { current: new Map(keys.map((id, i) => [id, i])) },
        threadEventsLength: keys.length,
        threadFilteredEvents: [],
        threadFilteredEventsRef: { current: [] },
        threadId: '$thread-1',
        threadInitialRenderMode: 'live',
        threadLatestOpenPending: opened.latestOpenPending,
        threadOpenedAtLatest: opened.openedAtLatest,
        threadUserScrolled: readerScrolledRef.current.value,
        threadTimelineTick: 0,
        timelineAtLiveEnd: true,
        readMeasurementCorrectionPx: controller.readMeasurementCorrectionPx,
      });

      useTimelineLiveEnd({
        surface: readerScrolledRef.current.value ? 'thread' : undefined,
        itemCount: keys.length,
        virtualizer: controller.virtualizer,
        opensAtLatest: true,
        roomId: '!room:example.org',
        scrollElement,
        scrollToBottomRef: pins,
        committedView: '!room:example.org|$thread-1|threaded',
        focusItem: undefined,
        onReaderGesture: gesturePins.onRoomGesture,
      });

      return (
        <div
          ref={(node) => {
            controller.virtualInnerRef.current = node;
            if (node && nextRefCommit) {
              const fn = nextRefCommit;
              nextRefCommit = undefined;
              fn();
            }
          }}
          style={{ height: renderedListHeight }}
        />
      );
    }

    let tick = 0;
    let currentKeys = initialKeys;
    const render = (keys = currentKeys, openPending = false, onRefCommit?: () => void) => {
      currentKeys = keys;
      nextRefCommit = onRefCommit;
      tick += 1;
      flushSync(() =>
        root.render(<ThreadHarness keys={keys} openPending={openPending} tick={tick} />)
      );
    };
    render(initialKeys, true);
    await new Promise((resolve) => setTimeout(resolve, 0));
    render(initialKeys, true);
    render(initialKeys, false);
    await new Promise((resolve) => setTimeout(resolve, 0));
    if (initialScrollTop !== undefined) {
      scrollElement.dispatchEvent(new Event('pointerdown'));
      scrollElement.scrollTop = initialScrollTop;
      scrollElement.dispatchEvent(new Event('scroll'));
      render(initialKeys, false);
    } else if (!coldStub) {
      scrollElement.dispatchEvent(new Event('scroll'));
      render(initialKeys, false);
    }

    return {
      scrollElement,
      scrollTo,
      writes,
      pins,
      initialKeys,
      firstRows,
      render,
      getVirtualizer: () => {
        if (!mounted.virtualizer) throw new Error('Virtualizer never mounted');
        return mounted.virtualizer;
      },
    };
  };

  const mountIOSThread = async (initialScrollTop?: number) => {
    stubUserAgent(IPHONE_UA, 'iPhone', 5);
    const mountedThread = await mountThread(initialScrollTop);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    return mountedThread;
  };

  it.each([false, true])(
    'opens an underfilled cold stub (reader takeover: %s)',
    async (takeover) => {
      const { scrollElement, getVirtualizer, render, scrollTo, writes } = await mountThread(
        undefined,
        false,
        true
      );
      const v = getVirtualizer();
      expect(scrollElement.scrollHeight).toBe(scrollElement.clientHeight);
      expect(scrollInternals(v)._trailing).toBe(0);
      if (takeover) scrollElement.dispatchEvent(new Event('pointerdown'));
      scrollTo.mockClear();

      render(['$root', ...PAGE_ONE, '$latest']);

      const bottom = HEADER_PX + 31 * ROW_HEIGHT + COMPOSER_PX - VIEWPORT_HEIGHT;
      expect([...new Set(writes())]).toEqual(takeover ? [] : [bottom]);
      expect(scrollElement.scrollTop).toBe(takeover ? 0 : bottom);
      expect(v.scrollOffset ?? Infinity).toBeLessThanOrEqual(bottom);
      expect(scrollInternals(v)._clampedAdjustment).toBeNull();
    }
  );

  const mountCore = (
    keys = ['$root', '$latest', ...PAGE_ONE.slice(0, 18)],
    anchorSkipLeading = 0
  ) => {
    let listHeight = 0;
    const footer = { height: 0 };
    const geometry = scrollGeometry(() => listHeight + footer.height);
    const { element, scrollTo } = geometry;
    const options = (rows: string[]) => ({
      count: rows.length,
      getItemKey: (index: number) => rows[index]!,
      estimateSize: () => ROW_HEIGHT,
      getScrollElement: () => element,
      observeElementRect,
      observeElementOffset,
      scrollToFn: elementScroll,
      anchorTo: 'end' as const,
      scrollEndThreshold: -1,
      anchorSkipLeading,
    });
    const v = new Virtualizer<HTMLDivElement, Element>(options(keys));
    const commitLayout = () => {
      listHeight = v.getTotalSize();
    };
    dispose = v._didMount();
    commitLayout();
    v._willUpdate();
    scrollTo.mockClear();
    let currentKeys = keys;
    const prepend = (rows: string[]) => {
      currentKeys = [...rows, ...currentKeys];
      v.setOptions(options(currentKeys));
    };
    const internals = scrollInternals(v);
    const incurClamp = () => {
      element.scrollTop = element.scrollHeight - element.clientHeight;
      v.scrollOffset = element.scrollTop;
      v.resizeItem(0, ROW_HEIGHT + 50); // DOM still uses the old sizer.
      expect(internals._clampedAdjustment).toEqual({ target: 1450, maxAtWrite: 1400 });
      scrollTo.mockClear();
    };
    return { ...geometry, footer, v, internals, commitLayout, prepend, options, incurClamp };
  };

  it('preserves sampled footer when hidden and only caps it on visible underfill', () => {
    const { element, viewport, footer, v, internals, commitLayout, options } = mountCore();
    footer.height = 160;
    viewport.height += 20; // The live client height has changed ahead of its ResizeObserver.
    element.dispatchEvent(new Event('scroll'));
    expect(internals._trailing).toBe(160);

    viewport.height = 0;
    element.dispatchEvent(new Event('scroll'));
    expect(internals._trailing).toBe(160);

    viewport.height = VIEWPORT_HEIGHT;
    v.setOptions(options(['$root', '$latest', ...PAGE_ONE.slice(0, 3)]));
    commitLayout();
    footer.height = 0;
    element.dispatchEvent(new Event('scroll'));
    expect(internals._trailing).toBe(100);
  });

  it('still skips the stable root at the top of a tall list', () => {
    const keys = ['$root', '$latest', ...PAGE_ONE.slice(0, 18)];
    const { element, v, options, commitLayout, writes } = mountCore(keys, 1);
    v.setOptions(options(['$root', '$older', ...keys.slice(1)]));
    commitLayout();
    v._willUpdate();
    expect(writes()).toEqual([100]);
    expect(visualTopOf(v, element, 2)).toBe(ROW_HEIGHT);
  });

  it('does not retain an unreachable short-to-tall prepend anchor even without anchorSkipLeading', () => {
    const { element, v, internals, prepend, commitLayout, writes } = mountCore(STUB_KEYS);
    prepend(PAGE_ONE);
    commitLayout();
    v._willUpdate();
    expect(writes()).toEqual([2900]); // DOM clips the initial write at the committed end.
    expect(element.scrollTop).toBe(2500);
    expect(v.scrollOffset).toBe(2500);
    expect(internals._clampedAdjustment).toBeNull();
    prepend(['$another-older']);
    commitLayout();
    v._willUpdate();
    expect(writes()).toEqual([2900, 2600]);
  });

  it.each(['writable', 'held', 'smooth'] as const)(
    'does not replay a pre-anchor clamp through a %s pending anchor',
    (mode) => {
      stubUserAgent(SAFARI_MAC_UA, 'MacIntel', 0);
      const { element, v, internals, prepend, commitLayout, incurClamp, scrollTo, writes } =
        mountCore();
      incurClamp();
      if (mode === 'smooth') v.scrollToOffset(400, { behavior: 'smooth' });
      scrollTo.mockClear();
      prepend(['$older-a', '$older-b']);
      expect(internals._clampedAdjustment).toBeNull();
      // An adjustment between setOptions and _willUpdate creates new debt in the new layout.
      if (mode !== 'writable') internals.applyScrollAdjustment(30);
      if (mode === 'held') element.dispatchEvent(new WheelEvent('wheel', { deltaY: -20 }));
      commitLayout();
      v._willUpdate();
      expect(internals._clampedAdjustment).toBeNull();
      expect(writes()).toEqual(mode === 'writable' ? [1650] : [1680]);
      expect(readVirtualizerHoldOffset(v)).toBe(mode === 'held' ? 200 : 0);
    }
  );

  it('keeps new mount-ref debt on a writable anchor and retries only after commit', () => {
    const { element, v, internals, footer, prepend, commitLayout, incurClamp, writes } =
      mountCore();
    incurClamp();
    prepend(['$older-a', '$older-b']);
    commitLayout();
    v.measureElement(appendMeasuredRow(element, 0, ROW_HEIGHT + 30));
    expect(internals._clampedAdjustment).toEqual({ target: 1680, maxAtWrite: 1650 });
    footer.height = 30; // The DOM max can grow before the queued anchor writes.
    internals._retryClampedAdjustment();
    expect(writes()).toEqual([1680]);
    footer.height = 0;
    v._willUpdate();
    expect(writes()).toEqual([1680, 1680]);
    commitLayout();
    v._willUpdate();
    expect(writes()).toEqual([1680, 1680, 1680]);
    expect(element.scrollTop).toBe(1680);
    expect(internals._clampedAdjustment).toBeNull();
  });

  it.each([1.4, 1.5])('rebases held prepend debt after a %spx scroll echo', (departure) => {
    stubUserAgent(SAFARI_MAC_UA, 'MacIntel', 0);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { element, v, internals, prepend, commitLayout, incurClamp, writes } = mountCore();
    incurClamp();
    element.dispatchEvent(new WheelEvent('wheel', { deltaY: -20 }));
    prepend(['$older']);
    expect(internals._clampedAdjustment).toEqual({ target: 1550, maxAtWrite: 1500 });
    element.scrollTop -= departure;
    element.dispatchEvent(new Event('scroll'));
    const keepsDebt = departure < 1.5;
    expect(internals._clampedAdjustment !== null).toBe(keepsDebt);
    commitLayout();
    v.options.onChange = commitLayout;
    vi.advanceTimersByTime(200);
    expect(writes()).toEqual([1500 - departure + (keepsDebt ? 50 : 0)]);
    expect(internals._clampedAdjustment).toBeNull();
    expect(readVirtualizerHoldOffset(v)).toBe(0);
  });

  it.each(['retry', 'resize', 'prepend', 'unreadable'] as const)(
    'handles live departure before the scroll event (%s)',
    (next) => {
      const { element, v, internals, prepend, commitLayout, incurClamp, writes } = mountCore();
      incurClamp();
      element.scrollTop -= 1.5;
      const pendingWrite = internals.pendingWrite;
      if (next === 'unreadable') vi.spyOn(internals, '_readElementOffset').mockReturnValue(null);
      if (next === 'resize') {
        v.resizeItem(1, ROW_HEIGHT + 20);
        expect(writes()).toEqual([1418.5]);
      } else {
        if (next === 'prepend') prepend(['$older']);
        commitLayout();
        v._willUpdate();
        expect(writes()).toEqual(next === 'prepend' ? [1498.5] : next === 'retry' ? [] : [1450]);
      }
      if (next === 'retry') {
        expect(internals.pendingWrite).toBe(pendingWrite);
        expect(v.scrollOffset).toBe(1450);
        element.dispatchEvent(new Event('scroll'));
        expect(v.scrollDirection).toBe('backward');
      }
      if (next !== 'resize') expect(internals._clampedAdjustment).toBeNull();
    }
  );

  it('starts a long warm thread with the newest virtual rows, before the opening pin', async () => {
    const { firstRows, initialKeys } = await mountThread(undefined, true);
    expect(firstRows?.at(-1)).toBe(initialKeys.length - 1);
    expect(firstRows?.[0]).toBeGreaterThan(100);
  });

  it('does not pull a reader 120px above the real bottom when the last reply grows by 200px', async () => {
    const readerTop = REAL_BOTTOM - 120;
    const { scrollElement, getVirtualizer, render } = await mountThread(readerTop);
    expect(scrollElement.scrollTop).toBe(4520);

    getVirtualizer().resizeItem(49, ROW_HEIGHT + 200);
    render();

    expect(scrollElement.scrollTop).toBe(4520);
  });

  it('follows a growing last reply while the opening pin is active', async () => {
    const { scrollElement, getVirtualizer, render } = await mountThread();
    expect(scrollElement.scrollTop).toBe(4640);

    getVirtualizer().resizeItem(49, ROW_HEIGHT + 200);
    render();

    expect(scrollElement.scrollTop).toBe(4840);
  });

  it('unfolds a visible row in place at the bottom after a click releases the pin', async () => {
    const { scrollElement, getVirtualizer, render } = await mountThread();
    expect(scrollElement.scrollTop).toBe(4640);

    // Clicking a visible tool block fires pointerdown and releases the bottom pin.
    scrollElement.dispatchEvent(new Event('pointerdown'));
    render();

    getVirtualizer().resizeItem(49, ROW_HEIGHT + 200);
    render();

    expect(scrollElement.scrollTop).toBe(4640);
  });

  it('follows live-reply growth while latest-row pin holds, then unfolds in place after a click', async () => {
    const { scrollElement, pins, getVirtualizer, render } = await mountThread();
    scrollElement.dispatchEvent(new Event('pointerdown'));
    render();

    // A live reply / send activates the latest-row pin.
    pins.current = { count: pins.current.count + 1, smooth: false };
    render();
    expect(scrollElement.scrollTop).toBe(4640);

    getVirtualizer().resizeItem(49, ROW_HEIGHT + 200);
    render();
    expect(scrollElement.scrollTop).toBe(4840);

    // Clicking a visible row releases the pin; subsequent expansion unfolds in place.
    scrollElement.dispatchEvent(new Event('pointerdown'));
    render();
    getVirtualizer().resizeItem(49, ROW_HEIGHT + 400);
    render();
    expect(scrollElement.scrollTop).toBe(4840);
  });

  it('keeps key-based prepend anchoring while scrolled 120px above the real bottom', async () => {
    const readerTop = REAL_BOTTOM - 120;
    const { scrollElement, initialKeys, render } = await mountThread(readerTop);
    expect(scrollElement.scrollTop).toBe(4520);

    const prepended = [...Array.from({ length: 10 }, (_, i) => `$older-${i}`), ...initialKeys];
    render(prepended);

    expect(scrollElement.scrollTop).toBe(4520 + 10 * ROW_HEIGHT);
  });

  it('does not apply pastEndCorrection in threads when collapsing a visible penultimate reply', async () => {
    const { scrollElement, getVirtualizer, render } = await mountThread();
    const v = getVirtualizer();
    // Release the opening pin, expand penultimate row 48 to 720px (row 49 is 80px), and position
    // row 48 at viewport y = 120px (scrollTop = 4800, document y = HEADER_PX + 4800 = 4920).
    scrollElement.dispatchEvent(new Event('pointerdown'));
    v.resizeItem(48, 720);
    v.resizeItem(49, 80);
    render();
    scrollElement.scrollTop = 4800;
    scrollElement.dispatchEvent(new Event('scroll'));
    render();
    expect(HEADER_PX + 4800 - scrollElement.scrollTop).toBe(120);

    // Mount real tiles for rows 48 and 49 so listShrinkAfterResize hits index < reach.newest ->
    // undefined (not empty virtualInnerRef). Collapsing row 48 (720px -> 120px) must not run
    // pastEndCorrection; the browser's own max-scroll clamp leaves it visible at 280px.
    mountTiles(scrollElement, 48 * ROW_HEIGHT + 720 + 80, [
      { index: 48, top: 48 * ROW_HEIGHT, height: 120 },
      { index: 49, top: 48 * ROW_HEIGHT + 720, height: 80 },
    ]);
    v.resizeItem(48, 120);
    render();
    const maxScrollAfter = Math.max(0, scrollElement.scrollHeight - VIEWPORT_HEIGHT);
    const clampedTop = Math.min(scrollElement.scrollTop, maxScrollAfter);
    const visualTopAfter = HEADER_PX + 4800 - clampedTop;
    expect(scrollElement.scrollTop).toBe(4800);
    expect(visualTopAfter).toBe(280);
  });

  it('clamps scrollTop by exact shrink before paint when a thread newest row shrinks in place at bottom', async () => {
    const { scrollElement, getVirtualizer } = await mountThread();
    expect(scrollElement.scrollTop).toBe(REAL_BOTTOM);

    mountShrunkNewestTile(scrollElement, 50 * ROW_HEIGHT, 49, ROW_HEIGHT - 35);
    getVirtualizer().resizeItem(49, ROW_HEIGHT - 35);
    expect(scrollElement.scrollTop).toBe(REAL_BOTTOM - 35);

    await Promise.resolve();
    expect(scrollElement.scrollTop).toBe(REAL_BOTTOM - 35);
  });

  it('leaves scrollTop unchanged when a thread newest row shrinks while scrolled well above bottom', async () => {
    const readerTop = REAL_BOTTOM - 120;
    const { scrollElement, getVirtualizer } = await mountThread(readerTop);
    expect(scrollElement.scrollTop).toBe(readerTop);

    mountShrunkNewestTile(scrollElement, 50 * ROW_HEIGHT, 49, ROW_HEIGHT - 35);
    getVirtualizer().resizeItem(49, ROW_HEIGHT - 35);
    expect(scrollElement.scrollTop).toBe(readerTop);

    await Promise.resolve();
    expect(scrollElement.scrollTop).toBe(readerTop);
  });

  it('applies pastEndCorrection on iOS at rest, and skips it during an active touch gesture', async () => {
    const { scrollElement, getVirtualizer } = await mountIOSThread();
    const v = getVirtualizer();
    const canWriteScroll = () =>
      (v as unknown as { _canWriteScroll: () => boolean })._canWriteScroll();

    // At rest on iOS (_canWriteScroll() === true), newest-row shrink clamps scrollTop before paint.
    expect(scrollElement.scrollTop).toBe(REAL_BOTTOM);
    expect(canWriteScroll()).toBe(true);
    mountShrunkNewestTile(scrollElement, 50 * ROW_HEIGHT, 49, ROW_HEIGHT - 35);
    v.resizeItem(49, ROW_HEIGHT - 35);
    expect(scrollElement.scrollTop).toBe(REAL_BOTTOM - 35);
    expect(readVirtualizerHoldOffset(v)).toBe(0);
    await Promise.resolve();
    expect(scrollElement.scrollTop).toBe(REAL_BOTTOM - 35);

    // During an active touch gesture (_canWriteScroll() === false), skip pastEndCorrection
    // instead of writing scrollTop or banking a negative _holdOffset.
    mountShrunkNewestTile(scrollElement, 50 * ROW_HEIGHT - 35, 49, ROW_HEIGHT - 65);
    dragTouchTo(scrollElement, REAL_BOTTOM - 35);
    expect(canWriteScroll()).toBe(false);
    v.resizeItem(49, ROW_HEIGHT - 65);
    expect(scrollElement.scrollTop).toBe(REAL_BOTTOM - 35);
    expect(readVirtualizerHoldOffset(v)).toBe(0);
  });

  it('keeps iOS _holdOffset open while fling moves scrollTop without scroll events, then flushes from live', async () => {
    const { scrollElement, getVirtualizer } = await mountIOSThread(2000);
    const v = getVirtualizer();
    dragTouchTo(scrollElement, 1900);
    v.resizeItem(5, ROW_HEIGHT + 200);
    expect(readVirtualizerHoldOffset(v)).toBe(200);
    // Let observeOffset debounce settle while finger is down so only the touchend tail timer runs.
    vi.advanceTimersByTime(160);
    scrollElement.dispatchEvent(new Event('touchend'));
    // Fling advances upward by 20px with no scroll event; visual offset of row 20 is now 120px.
    scrollElement.scrollTop = 1880;
    const row20VisualBeforeFlush = visualTopOf(v, scrollElement, 20);
    // Tail must stay open rather than flushing mid-fling.
    vi.advanceTimersByTime(150);
    expect(readVirtualizerHoldOffset(v)).toBe(200);
    expect(scrollElement.scrollTop).toBe(1880);
    // Once scrollTop settles for 150ms, hold flushes from live (1880 + 200 = 2080, not stale 2100).
    vi.advanceTimersByTime(150);
    expect(readVirtualizerHoldOffset(v)).toBe(0);
    expect(scrollElement.scrollTop).toBe(2080);
    expect(visualTopOf(v, scrollElement, 20)).toBe(row20VisualBeforeFlush);
  });

  it('keeps iOS _holdOffset open after a post-touchend momentum scroll even when observeOffset idle debounce fires first', async () => {
    const { scrollElement, getVirtualizer } = await mountIOSThread(2000);
    const v = getVirtualizer();
    dragTouchTo(scrollElement, 1900);
    v.resizeItem(5, ROW_HEIGHT + 200);
    expect(readVirtualizerHoldOffset(v)).toBe(200);
    scrollElement.dispatchEvent(new Event('touchend'));
    // Post-touchend momentum scroll fires at 1880 (scheduling observeOffset debounce before _openTail).
    scrollElement.scrollTop = 1880;
    scrollElement.dispatchEvent(new Event('scroll'));
    // Fling keeps moving to 1860 without another scroll event.
    scrollElement.scrollTop = 1860;
    const row20VisualBeforeFlush = visualTopOf(v, scrollElement, 20);
    // observeOffset idle debounce fires right before the tail timer at 150ms; tail must stay open.
    vi.advanceTimersByTime(150);
    expect(readVirtualizerHoldOffset(v)).toBe(200);
    expect(scrollElement.scrollTop).toBe(1860);
    // Once scrollTop stays steady at 1860 for another 150ms, hold flushes cleanly to 2060.
    vi.advanceTimersByTime(150);
    expect(readVirtualizerHoldOffset(v)).toBe(0);
    expect(scrollElement.scrollTop).toBe(2060);
    expect(visualTopOf(v, scrollElement, 20)).toBe(row20VisualBeforeFlush);
  });

  it('rebases cleanly from live on quiet iOS tail close and preserves pre-touch clamped shortfall', async () => {
    const { scrollElement, getVirtualizer, render } = await mountIOSThread(2000);
    const v = getVirtualizer();
    // Part 1: sub-1px quiet-tail drift without a scroll event rebases from live on tail close.
    dragTouchTo(scrollElement, 1900);
    v.resizeItem(5, ROW_HEIGHT + 200);
    expect(readVirtualizerHoldOffset(v)).toBe(200);
    vi.advanceTimersByTime(160);
    scrollElement.dispatchEvent(new Event('touchend'));
    scrollElement.scrollTop = 1899.5;
    const row20VisualBeforeFlush = visualTopOf(v, scrollElement, 20);
    vi.advanceTimersByTime(150);
    expect(readVirtualizerHoldOffset(v)).toBe(0);
    expect(scrollElement.scrollTop).toBe(2099.5);
    expect(visualTopOf(v, scrollElement, 20)).toBe(row20VisualBeforeFlush);
    // Part 2: pre-touch clamped adjustment shortfall at maxScroll survives the iOS live rebase.
    const maxAtBottom = scrollElement.scrollHeight - scrollElement.clientHeight;
    scrollElement.scrollTop = maxAtBottom;
    scrollElement.dispatchEvent(new Event('scroll'));
    render();
    vi.advanceTimersByTime(200);
    v.measureElement(appendMeasuredRow(scrollElement, 10, ROW_HEIGHT + 50));
    expect(scrollElement.scrollTop).toBe(maxAtBottom);
    expect((v as unknown as { _clampedAdjustment: unknown })._clampedAdjustment).toEqual({
      target: maxAtBottom + 50,
      maxAtWrite: maxAtBottom,
    });
    scrollElement.dispatchEvent(new Event('touchstart'));
    v.resizeItem(4, ROW_HEIGHT + 50);
    expect(readVirtualizerHoldOffset(v)).toBe(50);
    scrollElement.dispatchEvent(new Event('scroll')); // Stationary echo in held layout coordinates.
    expect(scrollInternals(v)._clampedAdjustment).toEqual({
      target: maxAtBottom + 100,
      maxAtWrite: maxAtBottom + 50,
    });
    scrollElement.dispatchEvent(new Event('touchend'));
    vi.advanceTimersByTime(150);
    expect(readVirtualizerHoldOffset(v)).toBe(0);
    expect(scrollElement.scrollTop).toBe(maxAtBottom + 100);
  });

  it('reconciles an unseen live scrollTop move during iOS lateFling before applyScrollAdjustment', async () => {
    const { scrollElement, getVirtualizer } = await mountIOSThread(1100);
    const v = getVirtualizer();
    dragTouchTo(scrollElement, 1000);
    scrollElement.dispatchEvent(new Event('touchend'));
    vi.advanceTimersByTime(150);
    const gesture = (
      v as unknown as { _iosGesture: { touch: { phase: string } | null; inMotion: () => boolean } }
    )._iosGesture;
    expect(gesture.touch?.phase).toBe('lateFling');
    expect(gesture.inMotion()).toBe(false);
    expect(readVirtualizerHoldOffset(v)).toBe(0);
    scrollElement.scrollTop = 960;
    v.resizeItem(2, ROW_HEIGHT + 80);
    expect(scrollElement.scrollTop).toBe(1040);
  });

  it('reconciles a direct scrollTop mutation before scroll event in applyScrollAdjustment on desktop', async () => {
    stubUserAgent(DESKTOP_CHROME_UA, 'MacIntel', 0);
    const { scrollElement, getVirtualizer } = await mountThread(1000);
    const v = getVirtualizer();
    scrollElement.scrollTop += 200;
    v.resizeItem(2, ROW_HEIGHT - 20);
    expect(scrollElement.scrollTop).toBe(1180);
  });

  it('anchors a prepend from the unseen live position during iOS lateFling', async () => {
    const { scrollElement, initialKeys, render } = await mountIOSThread(600);
    dragTouchTo(scrollElement, 500);
    scrollElement.dispatchEvent(new Event('touchend'));
    vi.advanceTimersByTime(150);
    scrollElement.scrollTop = 460;

    render(['$older', ...initialKeys]);

    expect(scrollElement.scrollTop).toBe(560);
  });

  it('does not compensate a growing row that an unseen iOS fling just brought into view', async () => {
    const { scrollElement, getVirtualizer } = await mountIOSThread(1100);
    dragTouchTo(scrollElement, 1020);
    scrollElement.dispatchEvent(new Event('touchend'));
    vi.advanceTimersByTime(150);
    scrollElement.scrollTop = 980;

    getVirtualizer().resizeItem(10, ROW_HEIGHT + 80);

    expect(scrollElement.scrollTop).toBe(980);
  });

  it('preserves pendingScrollAnchor delta when reconciling an unseen live move before _willUpdate', async () => {
    const { scrollElement, initialKeys, getVirtualizer, render } = await mountIOSThread(400);
    const v = getVirtualizer();
    dragTouchTo(scrollElement, 300);
    scrollElement.dispatchEvent(new Event('touchend'));
    vi.advanceTimersByTime(150);
    // Unseen lateFling move (300 -> 280), prepend +1000px, and measure a newly mounted row +50px during ref commit before _willUpdate.
    scrollElement.scrollTop = 280;
    const rowNode = appendMeasuredRow(scrollElement, 2, ROW_HEIGHT + 50);
    const prepended = [...Array.from({ length: 10 }, (_, i) => `$older-${i}`), ...initialKeys];
    render(prepended, false, () => v.measureElement(rowNode));
    expect(scrollElement.scrollTop).toBe(1330);
  });

  it('makes zero scroll writes while positive iOS _holdOffset reaches scrollTop=0 mid-gesture and keeps anchor visual Y across rest flush', async () => {
    const { scrollElement, getVirtualizer } = await mountIOSThread(1000);
    const v = getVirtualizer();
    const scrollToSpy = scrollElement.scrollTo as ReturnType<typeof vi.fn>;
    scrollToSpy.mockClear();

    let currentTop = scrollElement.scrollTop;
    let gestureDriven = false;
    let programmaticScrollTopWrites = 0;
    Object.defineProperty(scrollElement, 'scrollTop', {
      configurable: true,
      get: () => currentTop,
      set: (value: number) => {
        if (!gestureDriven) programmaticScrollTopWrites += 1;
        currentTop = value;
      },
    });
    const moveGestureTo = (top: number) => {
      gestureDriven = true;
      scrollElement.scrollTop = top;
      gestureDriven = false;
      scrollElement.dispatchEvent(new Event('scroll'));
    };

    scrollElement.dispatchEvent(new Event('touchstart'));
    moveGestureTo(600);
    // Rows above the viewport measure far taller than estimated, banking +900 px positive _holdOffset.
    v.resizeItem(2, ROW_HEIGHT + 300);
    v.resizeItem(3, ROW_HEIGHT + 300);
    v.resizeItem(4, ROW_HEIGHT + 300);
    expect(readVirtualizerHoldOffset(v)).toBe(900);

    // Fast upward flick hits scrollTop = 0 mid-gesture while +900 px remains held.
    moveGestureTo(0);
    expect(scrollElement.scrollTop).toBe(0);
    expect(readVirtualizerHoldOffset(v)).toBe(900);
    expect(programmaticScrollTopWrites).toBe(0);
    expect(scrollToSpy).not.toHaveBeenCalled();

    const anchorItem = v
      .getVirtualItems()
      .find((item) => item.start - scrollElement.scrollTop >= 0);
    expect(anchorItem).toBeDefined();
    const anchorVisualBeforeFlush = visualTopOf(v, scrollElement, anchorItem!.index);

    // End gesture; wait for iOS rest tail flush (150ms) and verify anchor stays visually fixed.
    scrollElement.dispatchEvent(new Event('touchend'));
    vi.advanceTimersByTime(150);
    expect(readVirtualizerHoldOffset(v)).toBe(0);
    expect(scrollElement.scrollTop).toBe(900);
    expect(visualTopOf(v, scrollElement, anchorItem!.index)).toBe(anchorVisualBeforeFlush);
  });
});
