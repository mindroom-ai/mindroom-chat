// @vitest-environment jsdom
import {
  Virtualizer,
  elementScroll,
  observeElementOffset,
  observeElementRect,
} from '@tanstack/react-virtual';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { readVirtualizerHoldOffset } from './timelineScrollLedgerController';
import {
  appendMeasuredRow,
  scrollGeometry,
  scrollInternals,
  stubUserAgent,
  visualTopOf,
} from './test-utils/virtualizerScrollFixture';

const ROW_HEIGHT = 100;
const VIEWPORT_HEIGHT = 600;
const STUB_KEYS = ['$root', '$latest'];
const OLDER_ROWS = Array.from({ length: 29 }, (_, i) => `$older-${i}`);
const TALL_KEYS = [...STUB_KEYS, ...OLDER_ROWS.slice(0, 18)];
const SAFARI_MAC_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15';

describe('end-anchored virtualizer clamp lifecycle', () => {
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

  const mountCore = (keys = TALL_KEYS, anchorSkipLeading = 0) => {
    let listHeight = 0;
    const footer = { height: 0 };
    const geometry = scrollGeometry(() => listHeight + footer.height, VIEWPORT_HEIGHT);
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
    v.setOptions(options(TALL_KEYS.slice(0, 5)));
    commitLayout();
    footer.height = 0;
    element.dispatchEvent(new Event('scroll'));
    expect(internals._trailing).toBe(100);
  });

  it('retries a clamped measurement after the live viewport shrinks ahead of ResizeObserver', () => {
    const { element, viewport, v, internals, commitLayout, writes } = mountCore(
      TALL_KEYS.slice(0, 5)
    );
    v.options.scrollEndThreshold = 0;
    viewport.height = 500;
    expect(v.scrollRect?.height).toBe(VIEWPORT_HEIGHT);

    v.measureElement(appendMeasuredRow(element, 0, ROW_HEIGHT + 90));
    expect(writes()).toEqual([90]);
    expect(element.scrollTop).toBe(0);
    expect(internals._clampedAdjustment).toEqual({ target: 90, maxAtWrite: 0 });

    commitLayout();
    v._willUpdate();
    expect(writes()).toEqual([90, 90]);
    expect(element.scrollTop).toBe(90);
    expect(internals._clampedAdjustment).toBeNull();
  });

  it('still skips the stable root at the top of a tall list', () => {
    const { element, v, options, commitLayout, writes } = mountCore(TALL_KEYS, 1);
    v.setOptions(options(['$root', '$older', ...TALL_KEYS.slice(1)]));
    commitLayout();
    v._willUpdate();
    expect(writes()).toEqual([100]);
    expect(visualTopOf(v, element, 2)).toBe(ROW_HEIGHT);
  });

  it('does not retain an unreachable short-to-tall prepend anchor even without anchorSkipLeading', () => {
    const { element, v, internals, prepend, commitLayout, writes } = mountCore(STUB_KEYS);
    prepend(OLDER_ROWS);
    commitLayout();
    v._willUpdate();
    expect(writes()).toEqual([2500]);
    expect(element.scrollTop).toBe(2500);
    expect(v.scrollOffset).toBe(2500);
    expect(internals._clampedAdjustment).toBeNull();
    prepend(['$another-older']);
    commitLayout();
    v._willUpdate();
    expect(writes()).toEqual([2500, 2600]);
  });

  it('uses the reachable mount-ref target as its base after a short-to-tall prepend', () => {
    const { element, v, internals, prepend, commitLayout, writes } = mountCore(STUB_KEYS);
    prepend(OLDER_ROWS);
    commitLayout();
    v.measureElement(appendMeasuredRow(element, 0, ROW_HEIGHT + 50));
    expect(writes()).toEqual([2550]);
    expect(v.scrollOffset).toBe(2550);
    expect(internals._clampedAdjustment).toEqual({ target: 2550, maxAtWrite: 2500 });
    v._willUpdate();
    commitLayout();
    v._willUpdate();
    expect(writes()).toEqual([2550, 2550, 2550]);
    expect(element.scrollTop).toBe(2550);
    expect(v.scrollOffset).toBe(2550);
    expect(internals._clampedAdjustment).toBeNull();

    v.measureElement(appendMeasuredRow(element, 26, ROW_HEIGHT + 60)); // Starts at 2650.
    commitLayout();
    v._willUpdate();
    expect(writes()).toEqual([2550, 2550, 2550]);
    expect(element.scrollTop).toBe(2550);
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
      if (mode !== 'writable') {
        // Model new mount-ref debt with a matching layout change, even during smooth scroll.
        v.shouldAdjustScrollPositionOnItemSizeChange = () => false;
        v.resizeItem(0, ROW_HEIGHT + 30);
        internals.applyScrollAdjustment(30);
      }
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

  it.each([
    { live: 1400, target: 1660 },
    { live: 1380, target: 1610 },
  ])('recognizes a retired clamp landing before a mount ref (live: $live)', ({ live, target }) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { element, v, internals, prepend, commitLayout, writes } = mountCore();
    element.scrollTop = 1380;
    element.dispatchEvent(new Event('scroll'));
    vi.advanceTimersByTime(150);
    v.resizeItem(0, ROW_HEIGHT + 50);
    expect(element.scrollTop).toBe(1400);
    expect(internals._clampedAdjustment).toEqual({ target: 1430, maxAtWrite: 1400 });
    prepend(['$older-a', '$older-b']);
    expect(v.scrollOffset).toBe(1630);
    expect(internals._clampedAdjustment).toBeNull();
    commitLayout();

    element.scrollTop = live;
    v.measureElement(appendMeasuredRow(element, 0, ROW_HEIGHT + 30));
    commitLayout();
    v._willUpdate();
    expect(writes()).toEqual([1430, target, target]);
    expect(element.scrollTop).toBe(target);
    expect(v.scrollOffset).toBe(target);
  });

  it.each([
    { departure: 0, correctedTop: 790 },
    { departure: 1.5, correctedTop: 778.5 },
  ])(
    'uses the actual landing across two mount refs (live departure: $departure px)',
    ({ departure, correctedTop }) => {
      const { element, v, internals, prepend, commitLayout, writes } = mountCore(
        TALL_KEYS.slice(0, 12)
      );
      element.scrollTop = 550; // 50px from the bottom, without a scroll event.
      v.scrollOffset = element.scrollTop;
      prepend(['$older-a', '$older-b']);
      commitLayout();

      v.measureElement(appendMeasuredRow(element, 0, ROW_HEIGHT + 60));
      expect(writes()).toEqual([810]);
      expect(element.scrollTop).toBe(800);
      expect(internals._clampedAdjustment).toEqual({ target: 810, maxAtWrite: 800 });
      element.scrollTop -= departure;
      v.measureElement(appendMeasuredRow(element, 1, ROW_HEIGHT - 20));
      expect(writes()).toEqual([810, correctedTop]);

      commitLayout();
      v._willUpdate();
      expect(writes()).toEqual([810, correctedTop, correctedTop]);
      expect(element.scrollTop).toBe(correctedTop);
      expect(v.scrollOffset).toBe(correctedTop);
      expect(element.scrollHeight - element.clientHeight).toBe(840);
      expect(internals._clampedAdjustment).toBeNull();
    }
  );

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

  it('classifies the fold and virtual end at the departed clamp offset', () => {
    const { element, v, internals, incurClamp, writes } = mountCore();
    incurClamp();
    v.options.scrollEndThreshold = 1; // The cached target is at the virtual end.
    element.scrollTop = 1340;
    v.resizeItem(13, ROW_HEIGHT + 80); // Starts at 1350 in the corrected layout.
    expect(writes()).toEqual([]);
    expect(element.scrollTop).toBe(1340);
    expect(internals._clampedAdjustment).toBeNull();
  });

  it('retains an unseen live base after a retry retires the clamp before the first scroll event', () => {
    const { element, v, internals, incurClamp, writes } = mountCore();
    incurClamp();
    element.scrollTop = 1340;
    const pendingWrite = internals.pendingWrite;
    internals._retryClampedAdjustment();
    expect(internals._clampedAdjustment).toBeNull();
    expect(internals.pendingWrite).toBe(pendingWrite);
    expect(v.scrollOffset).toBe(1450);
    expect(v.scrollDirection).toBeNull();
    expect(writes()).toEqual([]);

    v.resizeItem(1, ROW_HEIGHT + 20);
    expect(writes()).toEqual([1360]);
    expect(element.scrollTop).toBe(1360);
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
});
