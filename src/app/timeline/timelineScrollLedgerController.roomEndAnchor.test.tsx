// @vitest-environment jsdom
import { useCallback, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { _resetIOSDetectionForTests } from '@tanstack/react-virtual';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createBottomFollowOwner,
  requestBottomPin,
  type ScrollToBottomState,
} from './bottomFollowOwner';
import { ROOM_INTRO_KEY } from './roomTimelineRows';
import { useTimelineRowJumps } from './roomTimelineScroll';
import { useHeldRowsLayout, useThreadOpeningPin, useTimelineLiveEnd } from './timelineLiveEnd';
import {
  type WidthReflowControl,
  useTimelineScrollLedgerController,
} from './timelineScrollLedgerController';
import { domRect, installControllableResizeObserver } from './test-utils/virtualizerScrollFixture';
import {
  canWriteScroll,
  markItemSizeCacheInvalidated,
  readVirtualizerHoldOffset,
} from './virtualizerPort';

const ROW_HEIGHT = 100;
const INTRO_ESTIMATE_PX = 160.5;
const VIEWPORT_HEIGHT = 600;
const SAFARI_MAC_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15';
const CHROME_MAC_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36';
const IPHONE_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.4 Mobile/15E148 Safari/604.1';

const stubUserAgent = (userAgent: string, platform = 'MacIntel', maxTouchPoints = 0) => {
  Object.defineProperty(navigator, 'userAgent', { value: userAgent, configurable: true });
  Object.defineProperty(navigator, 'platform', { value: platform, configurable: true });
  Object.defineProperty(navigator, 'maxTouchPoints', {
    value: maxTouchPoints,
    configurable: true,
  });
  _resetIOSDetectionForTests();
};

describe('oldest-first room anchoring with real virtualizer', () => {
  let dispose: (() => void) | undefined;

  const origUA = navigator.userAgent;
  const origPlatform = navigator.platform;
  const origTouchPoints = navigator.maxTouchPoints;

  afterEach(() => {
    dispose?.();
    dispose = undefined;
    vi.useRealTimers();
    vi.unstubAllGlobals();
    Object.defineProperty(navigator, 'userAgent', { value: origUA, configurable: true });
    Object.defineProperty(navigator, 'platform', { value: origPlatform, configurable: true });
    Object.defineProperty(navigator, 'maxTouchPoints', {
      value: origTouchPoints,
      configurable: true,
    });
    _resetIOSDetectionForTests();
    document.body.replaceChildren();
  });

  const mountRoom = async ({
    initialKeys = Array.from({ length: 40 }, (_, i) => `$ev-${i}`),
    initialScrollTop = 1200,
    withRowJumps = false,
    canLoadOlder = false,
    withHeldEndSpacer = false,
    clampScrollTop = false,
    opensAtLatest = false,
    withThreadOpeningPin = false,
    threadOpenedAtLatest = true,
  }: {
    initialKeys?: string[];
    initialScrollTop?: number;
    withRowJumps?: boolean;
    canLoadOlder?: boolean;
    withHeldEndSpacer?: boolean;
    clampScrollTop?: boolean;
    opensAtLatest?: boolean;
    withThreadOpeningPin?: boolean;
    threadOpenedAtLatest?: boolean;
  } = {}) => {
    const reactGlobal = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
    const prevActEnv = reactGlobal.IS_REACT_ACT_ENVIRONMENT;
    reactGlobal.IS_REACT_ACT_ENVIRONMENT = false;

    const { fireRowBatch, fireElementResize } = installControllableResizeObserver();
    let scrollWidth = 390;
    let totalHeight = initialKeys.length * ROW_HEIGHT;
    let renderCount = 0;
    let clampedScrollTop = initialScrollTop;
    const scrollWrites: number[] = [];
    const widthReflowRef = { current: {} as WidthReflowControl };
    let threadOpenSuppressed = false;
    const mounted: {
      virtualizer?: ReturnType<typeof useTimelineScrollLedgerController>['virtualizer'];
      jumps?: ReturnType<typeof useTimelineRowJumps>;
      spacerRef?: ReturnType<typeof useTimelineScrollLedgerController>['heldEndSpacerRef'];
      innerRef?: ReturnType<typeof useTimelineScrollLedgerController>['virtualInnerRef'];
      queuePendingState?: () => void;
      committedPending?: number;
    } = {};

    const scrollElement = document.createElement('div');
    if (clampScrollTop) {
      Object.defineProperty(scrollElement, 'scrollTop', {
        get: () => clampedScrollTop,
        set: (value: number) => {
          const max = Math.max(0, scrollElement.scrollHeight - scrollElement.clientHeight);
          clampedScrollTop = Math.min(Math.max(0, value), max);
        },
        configurable: true,
      });
    } else {
      scrollElement.scrollTop = initialScrollTop;
    }
    Object.defineProperties(scrollElement, {
      clientWidth: { get: () => Math.round(scrollWidth), configurable: true },
      clientHeight: { value: VIEWPORT_HEIGHT, configurable: true },
      offsetWidth: { get: () => Math.round(scrollWidth), configurable: true },
      offsetHeight: { value: VIEWPORT_HEIGHT, configurable: true },
      scrollHeight: {
        get: () =>
          totalHeight +
          (withHeldEndSpacer
            ? Number.parseFloat(mounted.spacerRef?.current?.style.height ?? '') || 0
            : 0),
        configurable: true,
      },
    });
    scrollElement.getBoundingClientRect = () => domRect(0, VIEWPORT_HEIGHT, scrollWidth);
    scrollElement.scrollTo = vi.fn((options?: ScrollToOptions | number) => {
      if (typeof options === 'object' && options.top !== undefined) {
        const max = Math.max(0, scrollElement.scrollHeight - scrollElement.clientHeight);
        const clamped = Math.min(Math.max(0, options.top), max);
        scrollWrites.push(clamped);
        scrollElement.scrollTop = clamped;
      }
    });
    document.body.appendChild(scrollElement);

    const root = createRoot(scrollElement);
    dispose = () => {
      flushSync(() => root.unmount());
      reactGlobal.IS_REACT_ACT_ENVIRONMENT = prevActEnv;
    };

    const pins: { current: ScrollToBottomState } = { current: { count: 0, smooth: false } };
    const bottomFollow = createBottomFollowOwner(() => pins.current.count);
    const setAtBottom = () => undefined;
    const isThreadOpenBottomPinSuppressed = () => threadOpenSuppressed;
    const requestThreadOpenBottomPin = () => !threadOpenSuppressed;

    function RoomHarness({ keys, tick }: { keys: string[]; tick: number }) {
      void tick;
      renderCount += 1;
      const [pending, setPending] = useState(0);
      const [, setHeldTick] = useState(0);
      const forceRender = useCallback(() => setHeldTick((n) => n + 1), []);
      mounted.queuePendingState = () => setPending((n) => n + 1);
      mounted.committedPending = pending;
      const getScrollElement = useCallback(() => scrollElement, []);
      const controller = useTimelineScrollLedgerController({
        estimateSize: (index = 0) =>
          keys[index] === ROOM_INTRO_KEY ? INTRO_ESTIMATE_PX : ROW_HEIGHT,
        getItemKey: (index) => keys[index] ?? index,
        getScrollElement,
        itemCount: keys.length,
        canLoadOlder,
        roomId: '!room:example.org',
        threadId: withThreadOpeningPin ? '$thread-1' : undefined,
        widthReflowRef,
      });
      mounted.virtualizer = controller.virtualizer;
      mounted.spacerRef = controller.heldEndSpacerRef;
      mounted.innerRef = controller.virtualInnerRef;
      const heldLayout = useHeldRowsLayout({
        ledger: controller,
        itemCount: keys.length,
        contentRef: controller.virtualInnerRef,
        latestAtTop: false,
        startAligned: false,
        forceRender,
      });
      totalHeight = withHeldEndSpacer
        ? heldLayout.listHeight
        : controller.virtualizer.getTotalSize();

      const activeRangeRef = useRef({ start: 0, end: keys.length });
      activeRangeRef.current = { start: 0, end: keys.length };
      const virtualizerRef = useRef(controller.virtualizer);
      virtualizerRef.current = controller.virtualizer;
      const threadEventIndexMapRef = useRef(new Map<string, number>());
      const roomRowsRef = useRef(keys.map((id) => ({ getId: () => id })));
      roomRowsRef.current = keys.map((id) => ({ getId: () => id }));

      const jumps = useTimelineRowJumps({
        paginator: {
          scrollToItem: () => false,
          scrollToElement: () => true,
          cancelScroll: () => undefined,
        },
        activeRangeRef,
        virtualizerRef,
        threadEventIndexMapRef,
        rows: {
          getScrollElement,
          getRowElement: () => undefined,
          roomRowsRef,
        },
      });
      if (withRowJumps) mounted.jumps = jumps;

      const scrollRef = useRef<HTMLDivElement | null>(scrollElement);
      useThreadOpeningPin({
        scrollRef,
        setAtBottom,
        threadId: withThreadOpeningPin ? '$thread-1' : undefined,
        threadEventsLength: keys.length,
        threadInitialRenderMode: threadOpenedAtLatest ? 'live' : 'cached',
        threadLatestOpenPending: false,
        threadOpenedAtLatest,
        threadUserScrolled: false,
        isThreadOpenBottomPinSuppressed,
        requestThreadOpenBottomPin,
        readMeasurementCorrectionPx: controller.readMeasurementCorrectionPx,
        listHeightHeld: heldLayout.listHeightHeld,
        pendingListShrinkPx: heldLayout.pendingListShrinkPx,
        registerLiveEndPin: controller.registerLiveEndPin,
        widthReflowRef,
      });

      useTimelineLiveEnd({
        bottomFollow,
        surface: withThreadOpeningPin ? undefined : 'room',
        itemCount: keys.length,
        virtualizer: controller.virtualizer,
        listHeightHeld: heldLayout.listHeightHeld,
        opensAtLatest,
        roomId: '!room:example.org',
        scrollElement,
        scrollToBottomRef: pins,
        registerLiveEndPin: controller.registerLiveEndPin,
        pendingListShrinkPx: heldLayout.pendingListShrinkPx,
        committedView: '!room:example.org|classic',
        focusItem: undefined,
        onReaderGesture: () => undefined,
      });

      const items = withHeldEndSpacer
        ? heldLayout.virtualItems
        : controller.virtualizer.getVirtualItems();
      return (
        <>
          <div
            ref={(node) => {
              controller.virtualInnerRef.current = node;
              if (node) {
                node.getBoundingClientRect = () =>
                  domRect(-scrollElement.scrollTop, totalHeight, scrollWidth);
              }
            }}
            style={{ position: 'relative', height: totalHeight }}
          >
            {items.map((item) => (
              <div
                key={String(item.key)}
                data-index={item.index}
                data-key={String(item.key)}
                ref={(node) => {
                  if (node && !Object.prototype.hasOwnProperty.call(node, 'offsetHeight')) {
                    const rowHeight = item.key === ROOM_INTRO_KEY ? 160 : ROW_HEIGHT;
                    Object.defineProperty(node, 'offsetHeight', {
                      value: rowHeight,
                      configurable: true,
                    });
                    node.getBoundingClientRect = () =>
                      domRect(
                        (Number.parseFloat(node.style.top) || 0) - scrollElement.scrollTop,
                        node.offsetHeight,
                        scrollWidth
                      );
                  }
                  controller.measureElement(node);
                }}
                style={{ position: 'absolute', top: item.start }}
              >
                {String(item.key)}
              </div>
            ))}
          </div>
          {withHeldEndSpacer && (
            <div
              ref={controller.heldEndSpacerRef}
              data-held-end-spacer={heldLayout.heldEndSpacer > 0 ? '' : undefined}
              style={{ height: heldLayout.heldEndSpacer }}
            />
          )}
        </>
      );
    }

    let currentKeys = initialKeys;
    let tick = 0;
    const render = (nextKeys = currentKeys) => {
      currentKeys = nextKeys;
      tick += 1;
      flushSync(() => root.render(<RoomHarness keys={currentKeys} tick={tick} />));
    };

    render();
    await Promise.resolve();
    scrollElement.scrollTop = initialScrollTop;
    scrollElement.dispatchEvent(new Event('scroll'));
    render();
    await Promise.resolve();
    scrollWrites.length = 0;

    return {
      scrollElement,
      scrollWrites,
      pins,
      widthReflowRef,
      fireRowBatch,
      fireScrollResize: (width: number) => {
        scrollWidth = width;
        fireElementResize(scrollElement, width, VIEWPORT_HEIGHT);
      },
      render,
      finishThreadOpen: () => {
        threadOpenedAtLatest = true;
        render();
      },
      getVirtualizer: () => mounted.virtualizer!,
      getJumps: () => mounted.jumps!,
      getRenderCount: () => renderCount,
      getInnerHeight: () => mounted.innerRef?.current?.style.height ?? '',
      getSpacer: () => mounted.spacerRef?.current ?? null,
      suppressThreadOpeningPin: () => {
        threadOpenSuppressed = true;
      },
      queuePendingState: () => mounted.queuePendingState?.(),
      getCommittedPending: () => mounted.committedPending ?? 0,
      getTileTop: (key: string) => {
        const el = scrollElement.querySelector<HTMLElement>(`[data-key="${key}"]`);
        return el ? Number.parseFloat(el.style.top) : undefined;
      },
    };
  };

  it('compensates a two-row ResizeObserver batch above the viewport at rest', async () => {
    const { scrollElement, fireRowBatch, getVirtualizer, getTileTop } = await mountRoom({
      initialScrollTop: 1200,
    });
    const row8 = scrollElement.querySelector('[data-index="8"]')!;
    const row9 = scrollElement.querySelector('[data-index="9"]')!;
    expect(row8).not.toBeNull();
    expect(row9).not.toBeNull();

    // Pre-measure both above-viewport rows into itemSizeCache at ROW_HEIGHT.
    getVirtualizer().itemSizeCache.set('$ev-8', ROW_HEIGHT);
    getVirtualizer().itemSizeCache.set('$ev-9', ROW_HEIGHT);
    const visualBefore = getTileTop('$ev-12')! - scrollElement.scrollTop;

    // One ResizeObserver batch reports both rows growing (+60 and +80 = +140).
    fireRowBatch([
      { target: row8, height: ROW_HEIGHT + 60 },
      { target: row9, height: ROW_HEIGHT + 80 },
    ]);

    expect(scrollElement.scrollTop).toBe(1340);
    expect(getTileTop('$ev-12')! - scrollElement.scrollTop).toBe(visualBefore);
  });

  it('holds a two-row ResizeObserver batch in _holdOffset during a desktop WebKit forward wheel and flushes cleanly', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    stubUserAgent(SAFARI_MAC_UA);
    const { scrollElement, scrollWrites, fireRowBatch, getVirtualizer, getTileTop } =
      await mountRoom({ initialScrollTop: 1200 });
    const v = getVirtualizer();
    const row8 = scrollElement.querySelector('[data-index="8"]')!;
    const row9 = scrollElement.querySelector('[data-index="9"]')!;
    v.itemSizeCache.set('$ev-8', ROW_HEIGHT);
    v.itemSizeCache.set('$ev-9', ROW_HEIGHT);
    const visualBefore = getTileTop('$ev-12')! - scrollElement.scrollTop;

    // Active forward wheel engages virtual-core wheel-hold (_canWriteScroll() === false).
    scrollElement.dispatchEvent(new WheelEvent('wheel', { deltaY: 40 }));
    scrollWrites.length = 0;

    fireRowBatch([
      { target: row8, height: ROW_HEIGHT + 60 },
      { target: row9, height: ROW_HEIGHT + 80 },
    ]);

    // No DOM scrollTop write while wheel is live; _holdOffset absorbs the full +140 batch.
    expect(scrollWrites).toEqual([]);
    expect(readVirtualizerHoldOffset(v)).toBe(140);
    expect(getTileTop('$ev-12')! - scrollElement.scrollTop).toBe(visualBefore);

    // After wheel quiescence, _holdOffset flushes into scrollTop with visual position unchanged.
    vi.advanceTimersByTime(200);
    expect(readVirtualizerHoldOffset(v)).toBe(0);
    expect(scrollElement.scrollTop).toBe(1340);
    expect(getTileTop('$ev-12')! - scrollElement.scrollTop).toBe(visualBefore);
  });

  it('anchors a scrolled reader without jumping when roomIntro prepends as virtual item 0', async () => {
    const initialKeys = Array.from({ length: 40 }, (_, i) => `$ev-${i}`);
    const { scrollElement, render, getTileTop } = await mountRoom({
      initialKeys,
      initialScrollTop: 800,
    });
    const visualBefore = getTileTop('$ev-8')! - scrollElement.scrollTop;

    // Reaching the start of the room prepends ROOM_INTRO_KEY at index 0.
    render([ROOM_INTRO_KEY, ...initialKeys]);

    expect(scrollElement.scrollTop).toBeCloseTo(800 + INTRO_ESTIMATE_PX, 1);
    expect(getTileTop('$ev-8')! - scrollElement.scrollTop).toBeCloseTo(visualBefore, 1);
  });

  it('applies above-viewport resizes immediately during Chromium wheel without wheel-hold', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    stubUserAgent(CHROME_MAC_UA);
    const { scrollElement, fireRowBatch, getVirtualizer, getTileTop } = await mountRoom({
      initialScrollTop: 1200,
    });
    const v = getVirtualizer();
    const row8 = scrollElement.querySelector('[data-index="8"]')!;
    const row9 = scrollElement.querySelector('[data-index="9"]')!;
    v.itemSizeCache.set('$ev-8', ROW_HEIGHT);
    v.itemSizeCache.set('$ev-9', ROW_HEIGHT);
    const visualBefore = getTileTop('$ev-12')! - scrollElement.scrollTop;

    scrollElement.dispatchEvent(new WheelEvent('wheel', { deltaY: -40 }));
    fireRowBatch([
      { target: row8, height: ROW_HEIGHT + 60 },
      { target: row9, height: ROW_HEIGHT + 80 },
    ]);

    expect(readVirtualizerHoldOffset(v)).toBe(0);
    expect(scrollElement.scrollTop).toBe(1340);
    expect(getTileTop('$ev-12')! - scrollElement.scrollTop).toBe(visualBefore);
  });

  it('clamps negative _holdOffset on flush so reaching scrollTop=0 never snaps rows upward', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    stubUserAgent(SAFARI_MAC_UA);
    const initialKeys = Array.from({ length: 40 }, (_, i) => `$ev-${i}`);
    const { scrollElement, render, getVirtualizer, getTileTop } = await mountRoom({
      initialKeys,
      initialScrollTop: 1200,
      canLoadOlder: true,
    });
    const v = getVirtualizer();
    const anchorVisualBeforeResize = getTileTop('$ev-12')! - scrollElement.scrollTop;

    // Row 0 (above scrollTop=1200) shrinks by -80px during a live wheel burst.
    scrollElement.dispatchEvent(new WheelEvent('wheel', { deltaY: -40 }));
    v.resizeItem(0, 20);
    expect(readVirtualizerHoldOffset(v)).toBe(-80);
    expect(getTileTop('$ev-12')! - scrollElement.scrollTop).toBe(anchorVisualBeforeResize);

    // User keeps wheeling up to scrollTop=30 while -80 is still held (live + hold = -50 < 0).
    scrollElement.scrollTop = 30;
    scrollElement.dispatchEvent(new Event('scroll'));
    render();
    const row1VisualAt30 = getTileTop('$ev-1')! - scrollElement.scrollTop;

    // Wheel quiescence flushes only -30 to scrollTop=0, leaving -50 held with 0px visual snap.
    vi.advanceTimersByTime(200);
    expect(scrollElement.scrollTop).toBe(0);
    expect(readVirtualizerHoldOffset(v)).toBe(-50);
    expect(getTileTop('$ev-1')! - scrollElement.scrollTop).toBe(row1VisualAt30);

    // Another wheel pause at scrollTop=0 keeps -50 held rather than snapping rows by -50px.
    scrollElement.dispatchEvent(new WheelEvent('wheel', { deltaY: -40 }));
    vi.advanceTimersByTime(200);
    expect(scrollElement.scrollTop).toBe(0);
    expect(readVirtualizerHoldOffset(v)).toBe(-50);
    expect(getTileTop('$ev-1')! - scrollElement.scrollTop).toBe(row1VisualAt30);

    // When an older page prepends (+1000px), the remaining -50 hold drains cleanly to 0 with 0px snap.
    render([...Array.from({ length: 10 }, (_, i) => `$older-${i}`), ...initialKeys]);
    expect(readVirtualizerHoldOffset(v)).toBe(0);
    expect(scrollElement.scrollTop).toBe(950);
    expect(getTileTop('$ev-1')! - scrollElement.scrollTop).toBe(row1VisualAt30);
  });

  it('clears _holdOffset on explicit jump and bottom pin so wheel quiescence cannot clobber landing', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    stubUserAgent(SAFARI_MAC_UA);
    const { scrollElement, pins, render, getVirtualizer, getJumps } = await mountRoom({
      initialScrollTop: 1200,
      withRowJumps: true,
    });
    const v = getVirtualizer();

    // Hold a +350px above-viewport resize during a live wheel.
    scrollElement.dispatchEvent(new WheelEvent('wheel', { deltaY: -40 }));
    v.resizeItem(4, ROW_HEIGHT + 350);
    expect(readVirtualizerHoldOffset(v)).toBe(350);

    // Explicit jump clears _holdOffset and lands at the target index without post-quiescence drift.
    getJumps().scrollToItem(30, { align: 'start' });
    expect(readVirtualizerHoldOffset(v)).toBe(0);
    const landedAfterJump = scrollElement.scrollTop;
    vi.advanceTimersByTime(300);
    expect(scrollElement.scrollTop).toBe(landedAfterJump);

    // Same invariant for an explicit bottom pin (Jump to Latest / own send).
    scrollElement.scrollTop = 1200;
    scrollElement.dispatchEvent(new Event('scroll'));
    scrollElement.dispatchEvent(new WheelEvent('wheel', { deltaY: -40 }));
    v.resizeItem(3, ROW_HEIGHT + 250);
    expect(readVirtualizerHoldOffset(v)).toBe(250);

    pins.current = { count: pins.current.count + 1, smooth: false };
    render();
    expect(readVirtualizerHoldOffset(v)).toBe(0);
    const landedAtEnd = scrollElement.scrollTop;
    expect(landedAtEnd).toBeGreaterThan(2500);
    vi.advanceTimersByTime(300);
    expect(scrollElement.scrollTop).toBe(landedAtEnd);
  });

  it('preserves a pre-wheel clamped adjustment shortfall on desktop WebKit wheel flush', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    stubUserAgent(SAFARI_MAC_UA);
    const { scrollElement, fireRowBatch, getVirtualizer, getTileTop } = await mountRoom({
      initialScrollTop: 3400,
    });
    vi.advanceTimersByTime(200);
    const v = getVirtualizer();
    const visualBefore = getTileTop('$ev-34')! - scrollElement.scrollTop;
    const row24 = scrollElement.querySelector('[data-index="24"]')!;

    // A mounted row's new size arrives via RO while the browser still uses the old sizer.
    const oldHeight = scrollElement.scrollHeight;
    const sizer = vi.spyOn(scrollElement, 'scrollHeight', 'get').mockReturnValue(oldHeight);
    fireRowBatch([{ target: row24, height: ROW_HEIGHT + 50 }]);
    expect(scrollElement.scrollTop).toBe(3400);
    expect((v as unknown as { _clampedAdjustment: unknown })._clampedAdjustment).toEqual({
      target: 3450,
      maxAtWrite: 3400,
    });

    scrollElement.dispatchEvent(new WheelEvent('wheel', { deltaY: -40 }));
    sizer.mockRestore();
    await Promise.resolve();
    v.resizeItem(0, ROW_HEIGHT + 50);
    expect(readVirtualizerHoldOffset(v)).toBe(50);

    vi.advanceTimersByTime(200);
    expect(readVirtualizerHoldOffset(v)).toBe(0);
    expect(scrollElement.scrollTop).toBe(3500);
    expect(getTileTop('$ev-34')! - scrollElement.scrollTop).toBe(visualBefore);
  });

  it('bounds pastEndCorrection to the new maxScroll on iOS at rest when a visible penultimate room row shrinks', async () => {
    stubUserAgent(IPHONE_UA, 'iPhone', 5);
    const { scrollElement, fireRowBatch, getVirtualizer, getTileTop, render } = await mountRoom({
      initialScrollTop: 3400,
    });
    const v = getVirtualizer();
    const row38 = scrollElement.querySelector('[data-index="38"]')!;
    const row39 = scrollElement.querySelector('[data-index="39"]')!;
    expect(row38).not.toBeNull();
    expect(row39).not.toBeNull();

    // Expand row 38 to 720px and row 39 to 80px (totalHeight = 4600, maxScroll = 4000).
    fireRowBatch([
      { target: row38, height: 720 },
      { target: row39, height: 80 },
    ]);
    render();
    await Promise.resolve();

    // Position the reader 440px above maxScroll (scrollTop = 3560; row 38 is visible at y = 240px).
    scrollElement.scrollTop = 3560;
    scrollElement.dispatchEvent(new Event('scroll'));
    render();
    await Promise.resolve();
    expect(scrollElement.scrollHeight).toBe(4600);
    expect(getTileTop('$ev-38')! - scrollElement.scrollTop).toBe(240);
    expect(canWriteScroll(v)).toBe(true);
    expect(scrollElement.querySelector('[data-index="39"]')).not.toBeNull();

    // Shrinking row 38 from 720px -> 120px (-600px) must clamp only by the 160px overshoot to the
    // new maxScroll (3400), keeping row 38 visible at y = 400px instead of overshooting to 2960.
    const currentRow38 = scrollElement.querySelector('[data-index="38"]')!;
    fireRowBatch([{ target: currentRow38, height: 120 }]);
    expect(scrollElement.scrollTop).toBe(3400);

    await Promise.resolve();
    expect(scrollElement.scrollTop).toBe(3400);
    expect(getTileTop('$ev-38')! - scrollElement.scrollTop).toBe(400);

    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(scrollElement.scrollHeight).toBe(4000);
    expect(scrollElement.scrollTop).toBe(3400);
    expect(getTileTop('$ev-38')! - scrollElement.scrollTop).toBe(400);
  });

  it('places non-rewrap RO row moves without flushing pending React state and reconciles equal-prop tiles on release', async () => {
    const {
      scrollElement,
      fireRowBatch,
      getVirtualizer,
      getTileTop,
      getRenderCount,
      queuePendingState,
      getCommittedPending,
    } = await mountRoom({ initialScrollTop: 1200 });
    const v = getVirtualizer();
    const row8 = scrollElement.querySelector('[data-index="8"]')!;
    v.itemSizeCache.set('$ev-8', ROW_HEIGHT);
    v.itemSizeCache.set('$ev-9', ROW_HEIGHT);
    const topBefore = getTileTop('$ev-12')!;
    const visualBefore = topBefore - scrollElement.scrollTop;
    const rendersBefore = getRenderCount();

    // Queue an unrelated async React update right before a non-rewrap RO batch.
    queuePendingState();
    fireRowBatch([{ target: row8, height: ROW_HEIGHT + 60 }]);
    await Promise.resolve();

    // No flushSync ran inside RO or its microtask: pending state stays uncommitted while the
    // sibling tile is already placed directly in the DOM before paint.
    expect(getRenderCount()).toBe(rendersBefore);
    expect(getCommittedPending()).toBe(0);
    expect(getTileTop('$ev-12')).toBe(topBefore + 60);
    expect(getTileTop('$ev-12')! - scrollElement.scrollTop).toBe(visualBefore);

    // Offset row 9 by -60 before the release commit so React computes the exact pre-RO `top`
    // prop for $ev-12 (prop equality -> React skips DOM write; reconciliation must still reset it).
    v.itemSizeCache.set('$ev-9', ROW_HEIGHT - 60);
    markItemSizeCacheInvalidated(v);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(getCommittedPending()).toBe(1);
    expect(getTileTop('$ev-12')).toBe(topBefore);
  });

  it('grows heldEndSpacer imperatively on clamped RO growth, retries scrollTop before paint, and resets spacer on release', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { scrollElement, fireRowBatch, getVirtualizer, getTileTop, getRenderCount, getSpacer } =
      await mountRoom({ initialScrollTop: 3400, withHeldEndSpacer: true });
    const v = getVirtualizer();
    const row24 = scrollElement.querySelector('[data-index="24"]')!;
    v.itemSizeCache.set('$ev-24', ROW_HEIGHT);
    const visualBefore = getTileTop('$ev-34')! - scrollElement.scrollTop;
    const rendersBefore = getRenderCount();

    fireRowBatch([{ target: row24, height: ROW_HEIGHT + 80 }]);
    await Promise.resolve();

    // Still zero React commits inside RO/microtask, yet spacer grew, scrollTop retried to target,
    // and the visible row kept its exact on-screen position before paint.
    const spacer = getSpacer()!;
    expect(getRenderCount()).toBe(rendersBefore);
    expect(spacer.style.height).toBe('80px');
    expect(spacer.hasAttribute('data-held-end-spacer')).toBe(true);
    expect(scrollElement.scrollTop).toBe(3480);
    expect(getTileTop('$ev-34')! - scrollElement.scrollTop).toBe(visualBefore);

    // Fire the release timer before React's async commit so React commits once with
    // heldEndSpacer=0 (0 -> 0 prop equality); reconciliation must still reset spacer to 0px.
    vi.advanceTimersByTime(0);
    await vi.waitFor(() => expect(spacer.style.height).toBe('0px'));
    expect(getRenderCount()).toBe(rendersBefore + 1);
    expect(scrollElement.scrollHeight).toBe(4080);
    expect(spacer.hasAttribute('data-held-end-spacer')).toBe(false);
    expect(scrollElement.scrollTop).toBe(3480);
    expect(getTileTop('$ev-34')! - scrollElement.scrollTop).toBe(visualBefore);
  });

  it('keeps the held end spacer when an itemCount commit lands during an active row report', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const initialKeys = Array.from({ length: 40 }, (_, i) => `$ev-${i}`);
    const { scrollElement, fireRowBatch, getVirtualizer, getSpacer, getInnerHeight, render } =
      await mountRoom({ initialKeys, initialScrollTop: 3400, withHeldEndSpacer: true });
    const v = getVirtualizer();
    const row24 = scrollElement.querySelector('[data-index="24"]')!;
    const row25 = scrollElement.querySelector('[data-index="25"]')!;
    v.itemSizeCache.set('$ev-24', ROW_HEIGHT);
    v.itemSizeCache.set('$ev-25', ROW_HEIGHT);

    // First RO pass grows the spacer imperatively to 80px and sets rowReportRef.held = true.
    fireRowBatch([{ target: row24, height: ROW_HEIGHT + 80 }]);
    await Promise.resolve();
    const spacer = getSpacer()!;
    expect(spacer.style.height).toBe('80px');
    expect(scrollElement.scrollTop).toBe(3480);

    // Second RO pass marks an active unrendered row report; an itemCount commit lands before its
    // microtask drains. useHeldRowsLayout keeps the sizer held at 4000px and renders
    // heldEndSpacer = 220px (80 + 40 + 100); ledger cleanup must not zero it to 0px and clamp.
    fireRowBatch([{ target: row25, height: ROW_HEIGHT + 40 }]);
    render([...initialKeys, '$ev-40']);
    expect(getInnerHeight()).toBe('4000px');
    expect(spacer.style.height).toBe('220px');
    expect(spacer.hasAttribute('data-held-end-spacer')).toBe(true);
    expect(scrollElement.scrollTop).toBe(3520);

    // Once the release timer runs, the sizer grows to 4220px and the spacer resets to 0px.
    await Promise.resolve();
    vi.advanceTimersByTime(0);
    await vi.waitFor(() => expect(spacer.style.height).toBe('0px'));
    expect(getInnerHeight()).toBe('4220px');
    expect(spacer.hasAttribute('data-held-end-spacer')).toBe(false);
    expect(scrollElement.scrollTop).toBe(3520);
  });

  it('keeps the held end spacer when an itemCount commit lands after a single RO pass microtask before release', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const initialKeys = Array.from({ length: 40 }, (_, i) => `$ev-${i}`);
    const { scrollElement, fireRowBatch, getVirtualizer, getSpacer, getInnerHeight, render } =
      await mountRoom({ initialKeys, initialScrollTop: 3400, withHeldEndSpacer: true });
    const v = getVirtualizer();
    const row24 = scrollElement.querySelector('[data-index="24"]')!;
    v.itemSizeCache.set('$ev-24', ROW_HEIGHT);

    // Single RO pass microtask grows the spacer imperatively to 80px, sets rowReportRef.held =
    // true, and clears the raw unrenderedRowMove/unrenderedInRowReport flags before release.
    fireRowBatch([{ target: row24, height: ROW_HEIGHT + 80 }]);
    await Promise.resolve();
    const spacer = getSpacer()!;
    expect(spacer.style.height).toBe('80px');
    expect(scrollElement.scrollTop).toBe(3480);

    // Without any second RO pass, an itemCount commit lands while rowReportRef.held is still true:
    // useHeldRowsLayout freezes the sizer at 4000px and renders heldEndSpacer = 180px (80 + 100);
    // ledger cleanup must preserve that spacer instead of zeroing it to 0px and clamping.
    render([...initialKeys, '$ev-40']);
    expect(getInnerHeight()).toBe('4000px');
    expect(spacer.style.height).toBe('180px');
    expect(spacer.hasAttribute('data-held-end-spacer')).toBe(true);
    expect(scrollElement.scrollTop).toBe(3480);

    // Once the release timer runs, the sizer grows to 4180px and the spacer resets to 0px.
    vi.advanceTimersByTime(0);
    await vi.waitFor(() => expect(spacer.style.height).toBe('0px'));
    expect(getInnerHeight()).toBe('4180px');
    expect(spacer.hasAttribute('data-held-end-spacer')).toBe(false);
    expect(scrollElement.scrollTop).toBe(3480);
  });

  it('applies active width-session anchor correction before the release task when a row above grows in a same-width RO pass', async () => {
    vi.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'requestAnimationFrame', 'cancelAnimationFrame'],
    });
    const {
      scrollElement,
      widthReflowRef,
      fireRowBatch,
      fireScrollResize,
      getVirtualizer,
      getTileTop,
      getRenderCount,
      getInnerHeight,
    } = await mountRoom({ initialScrollTop: 1200, withHeldEndSpacer: true });
    const v = getVirtualizer();
    const row8 = scrollElement.querySelector('[data-index="8"]')!;
    v.itemSizeCache.set('$ev-8', ROW_HEIGHT);
    const visualBefore = getTileTop('$ev-12')! - scrollElement.scrollTop;

    // Narrow the viewport so a row-anchored width-reflow session owns the offset.
    fireScrollResize(340);
    await Promise.resolve();
    expect(widthReflowRef.current.isActive?.()).toBe(true);
    const rendersBefore = getRenderCount();
    expect(getInnerHeight()).toBe('4000px');

    // In a later observer pass at the same width, a row above the anchor grows by +60px.
    fireRowBatch([{ target: row8, height: ROW_HEIGHT + 60 }]);
    await Promise.resolve();

    // Before the release task: no React flush, sizer remains held, yet both the tile and
    // scrollTop moved together so the reader's anchor row never shifts for a frame.
    expect(getRenderCount()).toBe(rendersBefore);
    expect(getInnerHeight()).toBe('4000px');
    expect(widthReflowRef.current.isActive?.()).toBe(true);
    expect(getTileTop('$ev-12')).toBe(1260);
    expect(scrollElement.scrollTop).toBe(1260);
    expect(getTileTop('$ev-12')! - scrollElement.scrollTop).toBe(visualBefore);

    // Programmatic scrollTop write must not cause the async scroll event to reset the session.
    scrollElement.dispatchEvent(new Event('scroll'));
    expect(widthReflowRef.current.isActive?.()).toBe(true);

    // Release task commits React and grows the sizer while preserving the exact anchor position.
    vi.advanceTimersByTime(0);
    await vi.waitFor(() => expect(getInnerHeight()).toBe('4060px'));
    expect(getRenderCount()).toBe(rendersBefore + 1);
    expect(scrollElement.scrollTop).toBe(1260);
    expect(getTileTop('$ev-12')! - scrollElement.scrollTop).toBe(visualBefore);
  });

  it('grows heldEndSpacer and retries scrollTop when a same-width RO width-session correction clamps near the bottom', async () => {
    vi.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'requestAnimationFrame', 'cancelAnimationFrame'],
    });
    const {
      scrollElement,
      widthReflowRef,
      fireRowBatch,
      fireScrollResize,
      getVirtualizer,
      getTileTop,
      getRenderCount,
      getInnerHeight,
      getSpacer,
    } = await mountRoom({ initialScrollTop: 3300, withHeldEndSpacer: true, clampScrollTop: true });
    const v = getVirtualizer();
    const row24 = scrollElement.querySelector('[data-index="24"]')!;
    v.itemSizeCache.set('$ev-24', ROW_HEIGHT);
    const visualBefore = getTileTop('$ev-33')! - scrollElement.scrollTop;

    // 100px above bottom (> 96px live-end threshold) captures a row-anchored width-reflow session.
    fireScrollResize(340);
    await Promise.resolve();
    expect(widthReflowRef.current.isActive?.()).toBe(true);
    const rendersBefore = getRenderCount();

    // Growing row 24 by +160px needs scrollTop=3460, which clamps at held max=3400 (60px deficit).
    fireRowBatch([{ target: row24, height: ROW_HEIGHT + 160 }]);
    await Promise.resolve();

    const spacer = getSpacer()!;
    expect(getRenderCount()).toBe(rendersBefore);
    expect(getInnerHeight()).toBe('4000px');
    expect(spacer.style.height).toBe('60px');
    expect(spacer.hasAttribute('data-held-end-spacer')).toBe(true);
    expect(scrollElement.scrollTop).toBe(3460);
    expect(getTileTop('$ev-33')! - scrollElement.scrollTop).toBe(visualBefore);

    vi.advanceTimersByTime(0);
    await vi.waitFor(() => expect(spacer.style.height).toBe('0px'));
    expect(getInnerHeight()).toBe('4160px');
    expect(spacer.hasAttribute('data-held-end-spacer')).toBe(false);
    expect(scrollElement.scrollTop).toBe(3460);
    expect(getTileTop('$ev-33')! - scrollElement.scrollTop).toBe(visualBefore);
  });

  it('banks the width-session hold offset before the release task when scroll writes are held during inertia', async () => {
    vi.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'requestAnimationFrame', 'cancelAnimationFrame'],
    });
    const {
      scrollElement,
      widthReflowRef,
      fireRowBatch,
      fireScrollResize,
      getVirtualizer,
      getTileTop,
      getRenderCount,
      getInnerHeight,
    } = await mountRoom({ initialScrollTop: 1200, withHeldEndSpacer: true });
    const v = getVirtualizer();
    const row8 = scrollElement.querySelector('[data-index="8"]')!;
    v.itemSizeCache.set('$ev-8', ROW_HEIGHT);
    const visualBefore = getTileTop('$ev-12')! - scrollElement.scrollTop;

    fireScrollResize(340);
    await Promise.resolve();
    expect(widthReflowRef.current.isActive?.()).toBe(true);

    // Simulate inertia holding DOM scrollTop writes without resetting the width session.
    Object.defineProperty(v, '_canWriteScroll', { value: () => false, configurable: true });
    expect(canWriteScroll(v)).toBe(false);
    const rendersBefore = getRenderCount();

    fireRowBatch([{ target: row8, height: ROW_HEIGHT + 60 }]);
    await Promise.resolve();

    // No React flush, scrollTop untouched during touch/inertia, holdOffset banked, and tiles
    // shifted by -holdOffset so the anchor row stays visually stationary before paint.
    expect(getRenderCount()).toBe(rendersBefore);
    expect(getInnerHeight()).toBe('4000px');
    expect(scrollElement.scrollTop).toBe(1200);
    expect(readVirtualizerHoldOffset(v)).toBe(60);
    expect(getTileTop('$ev-12')).toBe(1200);
    expect(getTileTop('$ev-12')! - scrollElement.scrollTop).toBe(visualBefore);

    vi.advanceTimersByTime(0);
    await vi.waitFor(() => expect(getRenderCount()).toBe(rendersBefore + 1));
    expect(v.measurementsCache.at(-1)?.end).toBe(4060);
    expect(getInnerHeight()).toBe('4000px');
    expect(scrollElement.scrollTop).toBe(1200);
    expect(readVirtualizerHoldOffset(v)).toBe(60);
    expect(getTileTop('$ev-12')).toBe(1200);
    expect(getTileTop('$ev-12')! - scrollElement.scrollTop).toBe(visualBefore);
  });

  it('keeps the pinned newest row stationary before the release task when a visible non-final row grows in RO', async () => {
    vi.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'requestAnimationFrame', 'cancelAnimationFrame'],
    });
    const {
      scrollElement,
      fireRowBatch,
      getVirtualizer,
      getTileTop,
      getRenderCount,
      getInnerHeight,
      getSpacer,
    } = await mountRoom({
      initialScrollTop: 3400,
      opensAtLatest: true,
      withHeldEndSpacer: true,
      clampScrollTop: true,
    });
    const v = getVirtualizer();
    const row38 = scrollElement.querySelector('[data-index="38"]')!;
    v.itemSizeCache.set('$ev-38', ROW_HEIGHT);
    expect(getTileTop('$ev-39')! - scrollElement.scrollTop).toBe(500);
    const rendersBefore = getRenderCount();

    // Penultimate visible row grows +60px in a non-rewrap RO pass.
    fireRowBatch([{ target: row38, height: ROW_HEIGHT + 60 }]);
    await Promise.resolve();

    // Before the release task: no RO flushSync, sizer still held, spacer exposes growth, and
    // scrollTop follows the new bottom so newest row stays at viewport Y 500 (never 560).
    const spacer = getSpacer()!;
    expect(getRenderCount()).toBe(rendersBefore);
    expect(getInnerHeight()).toBe('4000px');
    expect(spacer.style.height).toBe('60px');
    expect(spacer.hasAttribute('data-held-end-spacer')).toBe(true);
    expect(getTileTop('$ev-39')).toBe(3960);
    expect(scrollElement.scrollTop).toBe(3460);
    expect(getTileTop('$ev-39')! - scrollElement.scrollTop).toBe(500);

    // Release task grows the sizer, resets the spacer, and keeps newest row at viewport Y 500.
    vi.advanceTimersByTime(0);
    await vi.waitFor(() => expect(spacer.style.height).toBe('0px'));
    expect(getRenderCount()).toBe(rendersBefore + 1);
    expect(getInnerHeight()).toBe('4060px');
    expect(spacer.hasAttribute('data-held-end-spacer')).toBe(false);
    expect(scrollElement.scrollTop).toBe(3460);
    expect(getTileTop('$ev-39')! - scrollElement.scrollTop).toBe(500);
  });

  it('does not infer live-end pin ownership from proximity after reader takeover', async () => {
    vi.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'requestAnimationFrame', 'cancelAnimationFrame'],
    });
    const takenOver = await mountRoom({
      initialScrollTop: 3400,
      opensAtLatest: true,
      withHeldEndSpacer: true,
      clampScrollTop: true,
    });
    const row38 = takenOver.scrollElement.querySelector('[data-index="38"]')!;
    takenOver.getVirtualizer().itemSizeCache.set('$ev-38', ROW_HEIGHT);
    takenOver.scrollElement.dispatchEvent(new Event('wheel'));
    const rendersBefore = takenOver.getRenderCount();

    takenOver.fireRowBatch([{ target: row38, height: ROW_HEIGHT + 60 }]);
    await Promise.resolve();

    expect(takenOver.getRenderCount()).toBe(rendersBefore);
    expect(takenOver.getSpacer()!.style.height).toBe('0px');
    expect(takenOver.scrollElement.scrollTop).toBe(3400);
    expect(takenOver.getTileTop('$ev-39')).toBe(3960);
  });

  it('does not apply direct live-end pin follow while scroll writes are held during inertia', async () => {
    vi.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'requestAnimationFrame', 'cancelAnimationFrame'],
    });
    const inertia = await mountRoom({
      initialScrollTop: 3400,
      opensAtLatest: true,
      withHeldEndSpacer: true,
      clampScrollTop: true,
    });
    const v = inertia.getVirtualizer();
    const row38 = inertia.scrollElement.querySelector('[data-index="38"]')!;
    v.itemSizeCache.set('$ev-38', ROW_HEIGHT);
    Object.defineProperty(v, '_canWriteScroll', { value: () => false, configurable: true });
    const rendersBefore = inertia.getRenderCount();

    inertia.fireRowBatch([{ target: row38, height: ROW_HEIGHT + 60 }]);
    await Promise.resolve();

    expect(inertia.getRenderCount()).toBe(rendersBefore);
    expect(inertia.getSpacer()!.style.height).toBe('0px');
    expect(inertia.scrollElement.scrollTop).toBe(3400);
    expect(inertia.getTileTop('$ev-39')).toBe(3960);
  });

  it('keeps the newest thread row visible when a cached width anchor outlives the opening pin', async () => {
    vi.useFakeTimers({ toFake: ['requestAnimationFrame', 'cancelAnimationFrame'] });
    const { scrollElement, fireScrollResize, finishThreadOpen, render, getTileTop } =
      await mountRoom({
        initialScrollTop: 2400,
        withThreadOpeningPin: true,
        threadOpenedAtLatest: false,
      });

    // The cached window captures a reflow anchor above the end. The live window pins to
    // latest before this session settles, and before a scroll event reports the new offset.
    fireScrollResize(375);
    finishThreadOpen();
    const bottom = scrollElement.scrollHeight - VIEWPORT_HEIGHT;
    expect(scrollElement.scrollTop).toBe(bottom);

    render();
    expect(scrollElement.scrollTop).toBe(bottom);
    expect(getTileTop('$ev-39')! - scrollElement.scrollTop).toBe(500);
  });

  it('keeps the newest reply stationary through held shrink and growth while the thread opening pin owns the end', async () => {
    vi.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'requestAnimationFrame', 'cancelAnimationFrame'],
    });
    const {
      scrollElement,
      fireRowBatch,
      getVirtualizer,
      getTileTop,
      getRenderCount,
      getInnerHeight,
      getSpacer,
      suppressThreadOpeningPin,
    } = await mountRoom({
      initialScrollTop: 3400,
      withHeldEndSpacer: true,
      clampScrollTop: true,
      withThreadOpeningPin: true,
    });
    const v = getVirtualizer();
    const row38 = scrollElement.querySelector('[data-index="38"]')!;
    const row37 = scrollElement.querySelector('[data-index="37"]')!;
    v.itemSizeCache.set('$ev-38', ROW_HEIGHT);
    v.itemSizeCache.set('$ev-37', ROW_HEIGHT);
    const newestY = () => getTileTop('$ev-39')! - scrollElement.scrollTop;
    expect(newestY()).toBe(500);
    const rendersBefore = getRenderCount();
    const spacer = getSpacer()!;

    // Earlier visible media shrinks; the tile moves before React can shorten the sizer.
    fireRowBatch([{ target: row38, height: ROW_HEIGHT - 60 }]);
    await Promise.resolve();
    expect(getRenderCount()).toBe(rendersBefore);
    expect(getInnerHeight()).toBe('4000px');
    expect(spacer.style.height).toBe('0px');
    expect(newestY()).toBe(500);

    // A preview grows before release, first filling some of the shrink, then needing a spacer.
    fireRowBatch([{ target: row37, height: ROW_HEIGHT + 30 }]);
    await Promise.resolve();
    expect(getInnerHeight()).toBe('4000px');
    expect(spacer.style.height).toBe('0px');
    expect(newestY()).toBe(500);

    fireRowBatch([{ target: row37, height: ROW_HEIGHT + 120 }]);
    await Promise.resolve();
    expect(getRenderCount()).toBe(rendersBefore);
    expect(getInnerHeight()).toBe('4000px');
    expect(spacer.style.height).toBe('60px');
    expect(scrollElement.scrollTop).toBe(3460);
    expect(newestY()).toBe(500);

    vi.advanceTimersByTime(0);
    await vi.waitFor(() => expect(spacer.style.height).toBe('0px'));
    expect(getInnerHeight()).toBe('4060px');
    expect(newestY()).toBe(500);

    // Suppression alone stops direct follow, even at the bottom.
    suppressThreadOpeningPin();
    fireRowBatch([{ target: row37, height: ROW_HEIGHT + 140 }]);
    await Promise.resolve();
    expect(spacer.style.height).toBe('0px');
    expect(scrollElement.scrollTop).toBe(3460);
    expect(newestY()).toBe(520);
    vi.advanceTimersByTime(0);
    await vi.waitFor(() => expect(getInnerHeight()).toBe('4080px'));

    // A later in-view resize must not follow after the reader scrolls away either.
    scrollElement.scrollTop = 3260;
    scrollElement.dispatchEvent(new Event('scroll'));
    fireRowBatch([{ target: row38, height: ROW_HEIGHT - 20 }]);
    await Promise.resolve();
    expect(spacer.style.height).toBe('0px');
    expect(scrollElement.scrollTop).toBe(3260);
    expect(getTileTop('$ev-39')).toBe(4020);
  });

  it('keeps an unarmed followGrowth live pin across direct-RO shrinks and follows subsequent growth', async () => {
    vi.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'requestAnimationFrame', 'cancelAnimationFrame'],
    });
    const {
      scrollElement,
      pins,
      fireRowBatch,
      render,
      getVirtualizer,
      getTileTop,
      getRenderCount,
      getInnerHeight,
      getSpacer,
    } = await mountRoom({
      initialScrollTop: 3400,
      opensAtLatest: true,
      withHeldEndSpacer: true,
      clampScrollTop: true,
    });
    const v = getVirtualizer();
    const row38 = scrollElement.querySelector('[data-index="38"]')!;
    v.itemSizeCache.set('$ev-38', ROW_HEIGHT);

    // A clamped gesture at the bottom disarms bottomFollow, then a live edit arms an unarmed
    // followGrowth pin at the latest edge (scrollTop = 3400, listHeightHeld = false).
    scrollElement.dispatchEvent(new Event('pointerdown'));
    requestBottomPin(pins, false, { followGrowth: true });
    render();
    expect(scrollElement.scrollTop).toBe(3400);
    expect(getTileTop('$ev-39')! - scrollElement.scrollTop).toBe(500);
    const rendersBefore = getRenderCount();

    // Direct RO shrinks row 38 by 40 px: ledger corrects scrollTop to 3360 while sizer stays held.
    fireRowBatch([{ target: row38, height: ROW_HEIGHT - 40 }]);
    await Promise.resolve();
    const spacer = getSpacer()!;
    expect(getRenderCount()).toBe(rendersBefore);
    expect(getInnerHeight()).toBe('4000px');
    expect(spacer.style.height).toBe('0px');
    expect(scrollElement.scrollTop).toBe(3360);
    expect(getTileTop('$ev-39')! - scrollElement.scrollTop).toBe(500);

    // Subsequent direct-RO growth (+100 px, 60 -> 160) must follow all the way to 3460.
    fireRowBatch([{ target: row38, height: ROW_HEIGHT + 60 }]);
    await Promise.resolve();
    expect(getRenderCount()).toBe(rendersBefore);
    expect(getInnerHeight()).toBe('4000px');
    expect(spacer.style.height).toBe('60px');
    expect(scrollElement.scrollTop).toBe(3460);
    expect(getTileTop('$ev-39')! - scrollElement.scrollTop).toBe(500);

    // Shrinking back from a grown held spacer (-40 px, 160 -> 120) must also keep the pin alive.
    fireRowBatch([{ target: row38, height: ROW_HEIGHT + 20 }]);
    await Promise.resolve();
    expect(getRenderCount()).toBe(rendersBefore);
    expect(spacer.style.height).toBe('20px');
    expect(scrollElement.scrollTop).toBe(3420);
    expect(getTileTop('$ev-39')! - scrollElement.scrollTop).toBe(500);

    // Growing again (+80 px, 120 -> 200) must follow to 3500 before and after the release task.
    fireRowBatch([{ target: row38, height: ROW_HEIGHT + 100 }]);
    await Promise.resolve();
    expect(spacer.style.height).toBe('100px');
    expect(scrollElement.scrollTop).toBe(3500);
    expect(getTileTop('$ev-39')! - scrollElement.scrollTop).toBe(500);

    vi.advanceTimersByTime(0);
    await vi.waitFor(() => expect(spacer.style.height).toBe('0px'));
    expect(getInnerHeight()).toBe('4100px');
    expect(scrollElement.scrollTop).toBe(3500);
    expect(getTileTop('$ev-39')! - scrollElement.scrollTop).toBe(500);
  });
});
