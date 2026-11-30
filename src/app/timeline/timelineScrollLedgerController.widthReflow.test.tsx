// @vitest-environment jsdom
import { useMemo } from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import {
  readVirtualizerHoldOffset,
  useTimelineScrollLedgerController,
} from './timelineScrollLedgerController';

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

it.each([
  { latestAtTop: false, resizeFirst: 'render', held: false },
  { latestAtTop: true, resizeFirst: 'observer', held: false },
  { latestAtTop: false, resizeFirst: 'render', held: true },
] as const)(
  'keeps the reading row through a $resizeFirst width change (latestAtTop=$latestAtTop, held=$held)',
  async ({ latestAtTop, resizeFirst, held }) => {
    vi.useFakeTimers();
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', false);
    const scroll = document.createElement('div');
    const listTop = 25;
    const anchorIndex = 20;
    let width = 900;
    scroll.style.scrollPaddingTop = '20px';
    Object.defineProperties(scroll, {
      clientWidth: { get: () => width },
      offsetWidth: { get: () => width },
      clientHeight: { value: 600 },
      offsetHeight: { value: 600 },
      scrollHeight: {
        get: () =>
          listTop + Number.parseFloat(scroll.firstElementChild?.getAttribute('data-height') ?? '0'),
      },
    });
    scroll.getBoundingClientRect = () => ({ top: 0, width, height: 600 }) as DOMRect;
    let reportWidth = () => {};
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(private readonly report: ResizeObserverCallback) {}

        observe(element: Element) {
          if (element === scroll)
            reportWidth = () =>
              this.report(
                [
                  {
                    target: scroll,
                    borderBoxSize: [{ inlineSize: width, blockSize: 600 }],
                  } as unknown as ResizeObserverEntry,
                ],
                this
              );
        }

        unobserve() {}

        disconnect() {}
      }
    );
    document.body.appendChild(scroll);
    const root = createRoot(scroll);
    let ledger: ReturnType<typeof useTimelineScrollLedgerController>;
    const getScrollElement = () => scroll;
    function Timeline() {
      const wide = scroll.clientWidth > 800;
      const sizing = useMemo(
        () => ({
          getItemKey: (index: number) => `ferry-log-${index}`,
          estimateSize: () => (wide ? 100 : 180),
        }),
        [wide]
      );
      ledger = useTimelineScrollLedgerController({
        ...sizing,
        getScrollElement,
        itemCount: 40,
        roomId: 'ferry-log',
        latestAtTop,
      });
      const { virtualizer: v } = ledger;
      return (
        <div ref={ledger.virtualInnerRef} data-height={v.getTotalSize()}>
          {v.getVirtualItems().map((row) => (
            <div key={row.key} data-index={row.index} data-start={row.start} />
          ))}
        </div>
      );
    }
    const assertReadingPlace = () => {
      const row = scroll.querySelector<HTMLElement>(`[data-index="${anchorIndex}"]`);
      expect(row).not.toBeNull();
      expect(listTop + Number(row?.dataset.start) - scroll.scrollTop).toBe(20);
    };
    try {
      flushSync(() => root.render(<Timeline />));
      ledger!.virtualInnerRef.current!.getBoundingClientRect = () =>
        ({ top: listTop - scroll.scrollTop }) as DOMRect;
      // The oldest row was measured once, but has no mounted element now.
      flushSync(() => ledger!.virtualizer.resizeItem(0, 50));
      scroll.scrollTop = anchorIndex * 100 - 50 + listTop - 20;
      flushSync(() => scroll.dispatchEvent(new Event('scroll')));
      assertReadingPlace();

      const beforeResize = scroll.scrollTop;
      if (held)
        Object.defineProperty(ledger!.virtualizer, '_canWriteScroll', { value: () => false });
      width = 650;
      if (resizeFirst === 'render') {
        flushSync(() => root.render(<Timeline />));
        assertReadingPlace();
      } else {
        reportWidth();
        expect(ledger!.virtualizer.itemSizeCache.has('ferry-log-0')).toBe(true);
      }
      await vi.advanceTimersByTimeAsync(40);
      assertReadingPlace();
      expect(ledger!.virtualizer.itemSizeCache.has('ferry-log-0')).toBe(false);
      if (held) expect(scroll.scrollTop).toBe(beforeResize);
      expect(scroll.scrollTop + readVirtualizerHoldOffset(ledger!.virtualizer)).toBe(
        anchorIndex * 180 + listTop - 20
      );
      expect(ledger!.virtualizer.scrollOffset).toBe(anchorIndex * 180 + listTop - 20);
    } finally {
      flushSync(() => root.unmount());
    }
  }
);
