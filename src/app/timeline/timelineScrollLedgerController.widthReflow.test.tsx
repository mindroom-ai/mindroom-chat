// @vitest-environment jsdom
import { useMemo } from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import {
  readVirtualizerHoldOffset,
  type WidthReflowControl,
  useTimelineScrollLedgerController,
} from './timelineScrollLedgerController';
import { useFooterBottomPin } from './useFooterBottomPin';
import { isPendingClickAnchorValid } from './widthReflowAnchor';

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

const mount = ({
  latestAtTop = false,
  threadId,
  pinFooter = false,
  initialTop = 0,
  itemCount = 40,
}: {
  latestAtTop?: boolean;
  threadId?: string;
  pinFooter?: boolean;
  initialTop?: number;
  itemCount?: number;
} = {}) => {
  vi.useFakeTimers();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', false);
  const scroll = document.createElement('div');
  const layout = { listTop: 25, width: 900, height: 600, extraHeight: 0 };
  scroll.scrollTop = initialTop;
  scroll.style.scrollPaddingTop = '20px';
  Object.defineProperties(scroll, {
    clientWidth: { get: () => layout.width },
    offsetWidth: { get: () => layout.width },
    clientHeight: { get: () => layout.height },
    offsetHeight: { get: () => layout.height },
    scrollHeight: {
      get: () =>
        layout.extraHeight +
        (Number.parseFloat((scroll.firstElementChild as HTMLElement | null)?.style.height ?? '') ||
          0),
    },
  });
  scroll.getBoundingClientRect = vi.fn(() => new DOMRect(0, 0, layout.width, layout.height));
  const observers: ResizeObserverCallback[] = [];
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(private readonly report: ResizeObserverCallback) {}
      observe(element: Element) {
        if (element === scroll) observers.push(this.report);
      }
      unobserve() {}
      disconnect() {}
    }
  );
  const reportWidth = (index: number) =>
    observers[index]!(
      [
        {
          target: scroll,
          borderBoxSize: [{ inlineSize: layout.width, blockSize: layout.height }],
        } as unknown as ResizeObserverEntry,
      ],
      {} as ResizeObserver
    );
  document.body.appendChild(scroll);
  const root = createRoot(scroll);
  let ledger: ReturnType<typeof useTimelineScrollLedgerController>;
  const getScrollElement = () => scroll;
  const widthReflowRef = { current: {} as WidthReflowControl };
  const probeRef = { current: document.createElement('div') };
  const followLatestRows = vi.fn();
  const footer = pinFooter
    ? {
        isActive: () => !!widthReflowRef.current.session,
        hasClickAnchor: () =>
          isPendingClickAnchorValid(widthReflowRef.current.pendingClick, scroll) ||
          (widthReflowRef.current.session?.kind === 'row' &&
            !!widthReflowRef.current.session.element),
        onWidthChange: () => widthReflowRef.current.onWidthChange?.(),
        setReadWasNearBottom: (reader: WidthReflowControl['readWasNearBottom']) => {
          widthReflowRef.current.readWasNearBottom = reader;
        },
      }
    : undefined;
  const innerRect = vi.fn(() => new DOMRect(0, layout.listTop - scroll.scrollTop));
  const setInner = (node: HTMLDivElement | null) => {
    ledger.virtualInnerRef.current = node;
    if (node) node.getBoundingClientRect = innerRect;
  };
  function Timeline() {
    useFooterBottomPin(pinFooter ? scroll : null, probeRef, followLatestRows, footer);
    const narrow = scroll.clientWidth < 800;
    const sizing = useMemo(
      () => ({
        getItemKey: (index: number) => `ferry-log-${index}`,
        estimateSize: () => (narrow ? 180 : 100),
      }),
      [narrow]
    );
    ledger = useTimelineScrollLedgerController({
      ...sizing,
      getScrollElement,
      itemCount,
      roomId: 'ferry-log',
      threadId,
      latestAtTop,
      widthReflowRef,
    });
    const { virtualizer: v } = ledger;
    return (
      <div ref={setInner} style={{ height: v.getTotalSize() }}>
        {v.getVirtualItems().map((row) => (
          <div key={row.key} data-index={row.index} data-start={row.start}>
            {row.index === 39 && <button type="button">Copy ferry timetable</button>}
          </div>
        ))}
      </div>
    );
  }
  const commit = () => flushSync(() => root.render(<Timeline />));
  commit();
  if (initialTop !== 0) {
    scroll.scrollTop = initialTop;
    flushSync(() => scroll.dispatchEvent(new Event('scroll')));
  }
  return {
    get ledger() {
      return ledger;
    },
    get session() {
      return widthReflowRef.current.session;
    },
    get pendingClick() {
      return widthReflowRef.current.pendingClick;
    },
    commit,
    followLatestRows,
    innerRect,
    layout,
    reportWidth: () => reportWidth(pinFooter ? 1 : 0),
    reportFooter: () => reportWidth(0),
    scroll,
    unmount: () => flushSync(() => root.unmount()),
  };
};

it.each([
  { latestAtTop: false, resizeFirst: 'render', held: false },
  { latestAtTop: true, resizeFirst: 'observer', held: false },
  { latestAtTop: false, resizeFirst: 'render', held: true },
] as const)(
  'keeps the reading row through a $resizeFirst width change (latestAtTop=$latestAtTop, held=$held)',
  async ({ latestAtTop, resizeFirst, held }) => {
    const { ledger, layout, scroll, commit, reportWidth, unmount } = mount({ latestAtTop });
    const listTop = layout.listTop;
    const anchorIndex = 20;
    const assertReadingPlace = () => {
      const row = scroll.querySelector<HTMLElement>(`[data-index="${anchorIndex}"]`);
      expect(row).not.toBeNull();
      expect(listTop + Number(row?.dataset.start) - scroll.scrollTop).toBe(20);
    };
    try {
      // The oldest row was measured once, but has no mounted element now.
      flushSync(() => ledger.virtualizer.resizeItem(0, 50));
      scroll.scrollTop = anchorIndex * 100 - 50 + listTop - 20;
      flushSync(() => scroll.dispatchEvent(new Event('scroll')));
      assertReadingPlace();

      const beforeResize = scroll.scrollTop;
      if (held)
        Object.defineProperty(ledger.virtualizer, '_canWriteScroll', { value: () => false });
      layout.width = 650;
      if (resizeFirst === 'render') {
        commit();
        assertReadingPlace();
      } else {
        reportWidth();
        expect(ledger.virtualizer.itemSizeCache.has('ferry-log-0')).toBe(true);
      }
      await vi.advanceTimersByTimeAsync(40);
      assertReadingPlace();
      expect(ledger.virtualizer.itemSizeCache.has('ferry-log-0')).toBe(false);
      if (held) expect(scroll.scrollTop).toBe(beforeResize);
      expect(scroll.scrollTop + readVirtualizerHoldOffset(ledger.virtualizer)).toBe(
        anchorIndex * 180 + listTop - 20
      );
      expect(ledger.virtualizer.scrollOffset).toBe(anchorIndex * 180 + listTop - 20);
    } finally {
      unmount();
    }
  }
);

it.each(['two frames', 'content growth'] as const)(
  'still follows the live end after an unrelated click invalidated by %s',
  async (invalidatedBy) => {
    const timeline = mount({ pinFooter: true, initialTop: 3400 });
    try {
      const button = timeline.scroll.querySelector('button')!;
      button.getBoundingClientRect = () => new DOMRect(0, 450, 80, 25);
      button.click();
      expect(isPendingClickAnchorValid(timeline.pendingClick, timeline.scroll)).toBe(true);
      if (invalidatedBy === 'two frames') await vi.advanceTimersByTimeAsync(40);
      else timeline.layout.extraHeight = 40;

      timeline.layout.width = 650;
      // The footer can report first. It must follow as well as capturing the live end.
      timeline.reportFooter();
      expect(timeline.session?.kind).toBe('live-end');
      expect(timeline.followLatestRows).toHaveBeenCalledOnce();
    } finally {
      timeline.unmount();
    }
  }
);

it.each([6, 40])(
  'keeps the first row in view when the thread banner wraps taller at the start (%d rows)',
  (itemCount) => {
    const timeline = mount({ threadId: 'ferry-log', itemCount });
    try {
      timeline.layout.listTop = 80;
      timeline.layout.extraHeight = 80;
      timeline.ledger.holdThreadBannerResize(55, 0);
      timeline.commit();
      timeline.layout.width = 650;
      timeline.commit();
      expect(timeline.session?.kind).toBe('start');
      timeline.layout.listTop = 112;
      timeline.ledger.holdThreadBannerResize(32, 0);
      flushSync(() => timeline.ledger.virtualizer.resizeItem(0, 220));
      expect(timeline.scroll.scrollTop).toBe(0);
      expect(timeline.ledger.virtualizer.scrollOffset).toBe(0);
    } finally {
      timeline.unmount();
    }
  }
);

it.each([false, true])(
  'does not promote history during width and height growth (footer=%s)',
  async (pinFooter) => {
    const timeline = mount({ pinFooter, initialTop: 3200 });
    try {
      expect(timeline.scroll.scrollHeight).toBe(4000);
      timeline.layout.width = 1000;
      timeline.layout.height = 750;
      if (pinFooter) timeline.reportFooter();
      else timeline.reportWidth();
      timeline.commit();
      expect(timeline.session?.kind).toBe('row');
      await vi.advanceTimersByTimeAsync(40);
      expect(timeline.scroll.scrollTop).toBe(3200);
      expect(timeline.followLatestRows).not.toHaveBeenCalled();
    } finally {
      timeline.unmount();
    }
  }
);

it('does not re-read row or scroll rects while committing an ordinary scroll', () => {
  const timeline = mount();
  try {
    vi.mocked(timeline.scroll.getBoundingClientRect).mockClear();
    timeline.innerRect.mockClear();
    timeline.scroll.scrollTop = 175;
    flushSync(() => timeline.scroll.dispatchEvent(new Event('scroll')));
    timeline.commit();
    expect(timeline.scroll.getBoundingClientRect).not.toHaveBeenCalled();
    expect(timeline.innerRect).not.toHaveBeenCalled();
  } finally {
    timeline.unmount();
  }
});

it('refreshes the list origin when content above it changes before the next reflow', () => {
  const timeline = mount({ initialTop: 2005 });
  try {
    // Dismissing a loading placeholder changes only the geometry outside the rows.
    timeline.layout.listTop = 5;
    timeline.layout.extraHeight = -20;
    timeline.commit();
    timeline.scroll.scrollTop = 1985;
    flushSync(() => timeline.scroll.dispatchEvent(new Event('scroll')));
    timeline.layout.width = 650;
    timeline.commit();
    expect(timeline.session).toMatchObject({ kind: 'row', key: 'ferry-log-20', anchorY: 20 });
    expect(timeline.scroll.scrollTop).toBe(3585);
  } finally {
    timeline.unmount();
  }
});
