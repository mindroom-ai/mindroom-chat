// @vitest-environment jsdom
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, expect, it, vi } from 'vitest';
import { useFooterBottomPin } from './useFooterBottomPin';
import type { WidthReflowControl } from './useWidthReflowAnchor';

afterEach(() => {
  vi.unstubAllGlobals();
});

/**
 * The pin on a scroll area 600 px tall over 3000 px of rows, with the reader at the bottom.
 * `resize` is one report of its ResizeObserver; `wheelTo` is the reader's own scroll.
 */
const mount = (reflow?: WidthReflowControl, sticky = false) => {
  const widthReflow = reflow ? { current: reflow } : undefined;
  const reports = new Map<object, () => void>();
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(private readonly report: () => void) {}

      observe(target: Element) {
        reports.set(target, this.report);
      }

      disconnect() {
        for (const [target, report] of reports) if (report === this.report) reports.delete(target);
      }
    }
  );
  const layout = { width: 700.109375, inset: 80, topInset: 133 };
  const scrollListeners = new Set<() => void>();
  const scroll = {
    scrollHeight: 3000,
    clientHeight: 600,
    scrollTop: 2400,
    // A width that crosses no whole pixel keeps this.
    clientWidth: 700,
    getBoundingClientRect: () => ({ width: layout.width }),
    addEventListener: (_type: string, listener: () => void) => scrollListeners.add(listener),
    removeEventListener: (_type: string, listener: () => void) => scrollListeners.delete(listener),
  };
  const probeRef = {
    current: {
      get offsetHeight() {
        return layout.inset;
      },
    } as HTMLElement,
  };
  const topSpacer = {
    get offsetHeight() {
      return layout.topInset;
    },
  } as HTMLElement;
  const followLatestRows = vi.fn();
  function Pin({ sticky = false }: { sticky?: boolean }) {
    useFooterBottomPin(
      scroll as unknown as HTMLElement,
      probeRef,
      followLatestRows,
      widthReflow,
      undefined,
      false,
      sticky ? topSpacer : null
    );
    return null;
  }
  let renderer!: ReactTestRenderer;
  act(() => {
    renderer = create(<Pin sticky={sticky} />);
  });
  return {
    showSticky: (sticky: boolean) => act(() => renderer.update(<Pin sticky={sticky} />)),
    topIsObserved: () => reports.has(topSpacer),
    growTop: (delta: number) => {
      layout.topInset += delta;
      scroll.scrollHeight += delta;
      reports.get(topSpacer)?.();
    },
    followLatestRows,
    layout,
    scroll,
    resize: () => reports.get(scroll)?.(),
    wheelTo: (scrollTop: number) => {
      scroll.scrollTop = scrollTop;
      scrollListeners.forEach((listener) => listener());
    },
  };
};

it('follows the newest row when a width change of a fraction of a pixel wraps the rows anew', () => {
  const { followLatestRows, layout, resize, wheelTo } = mount();
  // The reader wheels up into the history and back down to the bottom: no Jump to Latest, so
  // nothing but this pin asks the timeline to follow its newest row.
  wheelTo(1800);
  wheelTo(2400);
  // 0.2 px narrower, at the same rounded width: a word no longer fits its line.
  layout.width = 699.90625;
  resize();
  expect(followLatestRows).toHaveBeenCalledExactlyOnceWith(false);
});

it.each(['footer', 'top spacer'])('defers %s growth without losing bottom intent', (inset) => {
  let held = true;
  const reflow: WidthReflowControl = { ownsHeldOffset: () => held };
  const { followLatestRows, growTop, layout, resize, scroll, wheelTo } = mount(reflow, true);

  if (inset === 'top spacer') growTop(180);
  else {
    layout.inset += 180;
    scroll.scrollHeight += 180;
    resize();
  }

  expect(scroll.scrollTop).toBe(2400);
  expect(reflow.readWasNearBottom?.()).toBe(true);
  expect(followLatestRows).toHaveBeenCalledExactlyOnceWith(true);

  // The observer samples settled geometry, not the temporarily covered viewport during the hold.
  held = false;
  scroll.scrollTop = 2580;
  resize();
  expect(reflow.readWasNearBottom?.()).toBe(true);
  wheelTo(2520);
  expect(reflow.readWasNearBottom?.()).toBe(false);
});

it('covers a growing footer immediately when unheld and captures the corrected geometry', () => {
  const reflow: WidthReflowControl = { ownsHeldOffset: () => false };
  const { followLatestRows, layout, resize, scroll } = mount(reflow);
  layout.inset += 70;
  scroll.scrollHeight += 70;
  resize();
  expect(scroll.scrollTop).toBe(2470);
  expect(reflow.readWasNearBottom?.()).toBe(true);
  expect(followLatestRows).not.toHaveBeenCalled();
});

it.each([30, 60, 85, 140])('does not cover the footer or pin a reader with a %dpx gap', (gap) => {
  const { followLatestRows, layout, resize, scroll, wheelTo } = mount();
  wheelTo(2400 - gap);
  layout.inset += 28;
  scroll.scrollHeight += 28;
  resize();
  layout.width = 650;
  resize();
  expect(scroll.scrollTop).toBe(2400 - gap);
  expect(followLatestRows).not.toHaveBeenCalled();
});

it('leaves a reader up in the history alone at a new width', () => {
  const { followLatestRows, layout, resize, wheelTo } = mount();
  wheelTo(1800);
  layout.width = 640;
  resize();
  expect(followLatestRows).not.toHaveBeenCalled();
});

it('does not promote a history reader when widening shrinks the tail in successive reports', () => {
  let active = false;
  const { followLatestRows, layout, resize, scroll, wheelTo } = mount({ isActive: () => active });
  wheelTo(2250);
  active = true;
  layout.width = 720;
  scroll.scrollHeight = 2900;
  resize();
  wheelTo(2260);
  layout.width = 760;
  resize();
  expect(followLatestRows).not.toHaveBeenCalled();
});

it('does not cover either inset during a link-owned rewrap at the live end', () => {
  let active = true;
  const reflow: WidthReflowControl = {
    isActive: () => active,
    onViewportResize: () => (active ? false : undefined),
  };
  const { followLatestRows, growTop, layout, resize, scroll } = mount(reflow, true);
  layout.width = 640;
  scroll.clientHeight = 550;
  resize();
  growTop(3);
  expect(followLatestRows).not.toHaveBeenCalled();
  expect(scroll.scrollTop).toBe(2400);
  active = false;
  reflow.onSettled?.(true);
  scroll.clientHeight = 500;
  resize();
  expect(scroll.scrollTop).toBe(2400);
});

it.each([0, 3])(
  'preserves bottom ownership with a %dpx gap through late top inset growth',
  (gap) => {
    const {
      followLatestRows,
      growTop,
      layout,
      resize,
      scroll,
      showSticky,
      topIsObserved,
      wheelTo,
    } = mount();
    showSticky(true);
    wheelTo(2400 - gap);
    growTop(3); // The viewport, footer, and banner did not resize.
    expect(scroll.scrollTop).toBe(gap === 0 ? 2403 : 2397);

    layout.width = 640;
    resize();
    expect(followLatestRows).toHaveBeenCalledTimes(gap === 0 ? 1 : 0);
    showSticky(false);
    expect(topIsObserved()).toBe(false);
  }
);
