// @vitest-environment jsdom
import { useLayoutEffect, useRef, useState } from 'react';
import { useDndContext } from '@dnd-kit/core';
import { hasSortableData } from '@dnd-kit/sortable';
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  COMPACT_COLLAPSED_RAIL_WIDTH_PX,
  COMPACT_COLUMNS_MIN_WIDTH_PX,
  COMPACT_COLUMN_GAP_PX,
  mergeVisibleSectionOrder,
} from './compactColumnsLayout';
import type { ScrollAnchorMemory } from '../../ui/scrollAnchorMemory';
import type { CompactThreadSection, CompactThreadSectionId } from './compactThreadSections';
import { useCompactCardSwipeList } from './CompactCardSwipe';
import { SwipeList } from './CompactCardSwipe.css';
import { CompactThreadColumns, type CompactThreadColumnsProps } from './CompactThreadColumns';
import { useWorkflowBucketMotion } from './WorkflowBucketChrome';
import { seedCompactColumnsPosition, useCompactColumnsBoard } from './useCompactColumnsBoard';
import { COLUMN_FLIP_DURATION_MS, CardTile, columnFlip } from './CompactThreadColumns.css';
import { stubColumnLayout } from './compactBlocks.test.shared';

let language = 'en';
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    i18n: { language, dir: () => (language === 'ar' ? 'rtl' : 'ltr') },
    t: (key: string, params?: Record<string, unknown>) =>
      params?.count !== undefined ? `${key}:${String(params.count)}` : key,
  }),
}));

vi.mock('../ThreadStreamingDot', () => ({
  ThreadStreamingDot: () => <span data-streaming-dot="true" />,
}));

vi.mock('./CompactCardSwipe', () => ({
  useCompactCardSwipeList: vi.fn(),
}));

const SECTIONS: CompactThreadSection[] = [
  { id: 'needsYou', rootIds: ['$alpha', '$beta'] },
  { id: 'working', rootIds: ['$gamma'] },
  { id: 'done', rootIds: ['$delta'] },
];

const stubMatchMedia = (reducedMotion: boolean) => {
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: query.includes('prefers-reduced-motion') ? reducedMotion : false,
    media: query,
    onchange: null,
    addListener: () => undefined,
    removeListener: () => undefined,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    dispatchEvent: () => false,
  }));
};

const makeRect = (left: number, width: number, height = 400): DOMRect => ({
  x: left,
  y: 0,
  left,
  top: 0,
  width,
  height,
  right: left + width,
  bottom: height,
  toJSON: () => ({}),
});

/** Computes dynamic column rects from current DOM order and collapsed state (LTR or RTL). */
const bindDynamicColumnRects = (container: HTMLElement, width = 1000) => {
  const board = container.querySelector<HTMLElement>('[data-compact-columns-board]')!;
  vi.spyOn(board, 'getBoundingClientRect').mockImplementation(() => makeRect(0, width));
  const computeRect = (col: HTMLElement): DOMRect => {
    const columns = Array.from(board.querySelectorAll<HTMLElement>('[data-compact-column]'));
    const rtl =
      (getComputedStyle(board).direction || board.closest('[dir]')?.getAttribute('dir')) === 'rtl';
    let cursor = rtl ? width : 0;
    for (const item of columns) {
      const width =
        item.getAttribute('data-collapsed') === 'true' ? COMPACT_COLLAPSED_RAIL_WIDTH_PX : 320;
      const left = rtl ? cursor - width : cursor;
      if (item === col) return makeRect(left - board.scrollLeft, width);
      cursor = rtl ? left - COMPACT_COLUMN_GAP_PX : left + width + COMPACT_COLUMN_GAP_PX;
    }
    return makeRect(0, 0);
  };
  return vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
    this: HTMLElement
  ) {
    if (this === board) return makeRect(0, width);
    const col = this.closest<HTMLElement>('[data-compact-column]');
    if (col && board.contains(col)) return computeRect(col);
    return makeRect(0, 0);
  });
};

const columnOrder = (container: HTMLElement): string[] =>
  Array.from(container.querySelectorAll<HTMLElement>('[data-compact-column]')).map(
    (el) => el.dataset.compactColumn ?? ''
  );

const tick = () => vi.advanceTimersByTimeAsync(0);

const createTouch = (target: EventTarget, clientX: number, clientY: number) =>
  ({ identifier: 1, target, clientX, clientY, pageX: clientX, pageY: clientY }) as Touch;

const touchEvent = (type: string, target: EventTarget, clientX: number, clientY: number) => {
  const touch = createTouch(target, clientX, clientY);
  const touches = type === 'touchend' || type === 'touchcancel' ? [] : [touch];
  return new TouchEvent(type, {
    bubbles: true,
    cancelable: true,
    touches,
    changedTouches: [touch],
    targetTouches: touches,
  });
};

let restoreLayout: () => void;
beforeEach(() => {
  restoreLayout = stubColumnLayout();
  stubMatchMedia(false);
  vi.mocked(useCompactCardSwipeList).mockClear();
});

afterEach(() => {
  cleanup();
  restoreLayout();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('compactColumnsLayout helpers', () => {
  it('derives the structural width threshold and merges hidden empty buckets when reordering', () => {
    expect(COMPACT_COLUMNS_MIN_WIDTH_PX).toBe(824);
    expect(
      mergeVisibleSectionOrder(
        ['needsYou', 'working', 'later', 'quiet', 'done'],
        ['done', 'needsYou', 'working']
      )
    ).toEqual(['done', 'needsYou', 'later', 'quiet', 'working']);
  });
});

describe('CompactThreadColumns', () => {
  it('keeps empty Needs you in the board, supports both drag surfaces, and restores its hint on expand', async () => {
    const onReorder = vi.fn();
    const onToggleFold = vi.fn();
    const board = (props: Partial<CompactThreadColumnsProps> = {}) => (
      <CompactThreadColumns
        sections={[{ id: 'needsYou', rootIds: [] }, SECTIONS[1]!]}
        folded={[]}
        emptyNeedsYouLabel="Nothing needs you"
        onToggleFold={onToggleFold}
        onReorder={onReorder}
        renderCard={() => null}
        {...props}
      />
    );
    const { container, rerender } = render(board());
    bindDynamicColumnRects(container);
    const trigger = (kind: 'header' | 'rail') =>
      container.querySelector<HTMLElement>(`[data-compact-column-${kind}="needsYou"]`)!;
    const message = () => container.querySelector('[data-compact-column-empty="needsYou"]');
    const openCount = () =>
      container.querySelector('[data-compact-columns-board]')?.getAttribute('data-open-count');
    expect(openCount()).toBe('2');
    expect(message()?.textContent).toBe('Nothing needs you');
    rerender(board({ emptyNeedsYouLabel: 'No matching threads' }));
    expect(message()?.textContent).toBe('No matching threads');
    rerender(board({ getCount: () => 1 }));
    expect(message()).toBeNull();
    rerender(board({ emptyNeedsYouLabel: undefined }));
    expect(message()).toBeNull();

    const dragAndToggle = async (kind: 'header' | 'rail') => {
      const handle = trigger(kind);
      expect(handle.querySelector('[data-workflow-count]')?.textContent).toBe('0');
      await act(async () => {
        fireEvent.mouseDown(handle, { button: 0, clientX: 20, clientY: 20 });
        fireEvent.mouseMove(document, { clientX: 40, clientY: 20 });
        await tick();
      });
      await act(async () => {
        fireEvent.mouseMove(document, { clientX: 650, clientY: 20 });
        await tick();
      });
      fireEvent.mouseUp(document);
      expect(onReorder).toHaveBeenLastCalledWith(['working', 'needsYou']);
      act(() => void vi.runOnlyPendingTimers());
      fireEvent.click(handle);
      expect(onToggleFold).toHaveBeenLastCalledWith('needsYou');
      rerender(board({ folded: kind === 'header' ? ['needsYou'] : [] }));
      expect(openCount()).toBe(kind === 'header' ? '1' : '2');
      expect(message()?.textContent).toBe(kind === 'header' ? undefined : 'Nothing needs you');
    };
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      await dragAndToggle('header');
      await dragAndToggle('rail');
      expect(onReorder).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('sizes the drag grip in rem for Page Zoom', () => {
    const { container } = render(
      <CompactThreadColumns
        sections={SECTIONS}
        folded={['done']}
        onToggleFold={vi.fn()}
        onReorder={vi.fn()}
        renderCard={() => null}
      />
    );
    const grip = container.querySelector<SVGSVGElement>(
      '[data-compact-column-rail="done"] [data-compact-column-drag-grip] svg'
    );
    expect(grip?.style.width).toBe('0.5rem');
    expect(grip?.style.height).toBe('0.75rem');
  });

  it('places each time band immediately before its card in Needs you only', () => {
    const sections: CompactThreadSection[] = [
      { id: 'needsYou', rootIds: ['$pin', '$new', '$old'] },
      { id: 'working', rootIds: ['$job'] },
    ];
    const { container } = render(
      <CompactThreadColumns
        sections={sections}
        folded={[]}
        bandBeforeId={
          new Map([
            ['$new', 'today'],
            ['$old', 'older'],
            ['$job', 'older'],
          ])
        }
        onToggleFold={vi.fn()}
        onReorder={vi.fn()}
        renderCard={(id) => <div data-test-card={id}>{id}</div>}
      />
    );
    expect(
      Array.from(
        container.querySelectorAll<HTMLElement>('[data-time-band], [data-test-card]'),
        (node) => node.dataset.timeBand ?? node.dataset.testCard
      )
    ).toEqual(['$pin', 'today', '$new', 'older', '$old', '$job']);
    expect(
      container
        .querySelector('[data-time-band="older"]')
        ?.nextElementSibling?.getAttribute('data-test-card')
    ).toBe('$old');
  });

  it.each([
    {
      change: 'a card gains a heading',
      position: 'mid-column',
      before: 'first',
      after: 'survivor',
    },
    {
      change: 'a card loses a heading',
      position: 'mid-column',
      before: 'survivor',
      after: 'first',
    },
    {
      change: 'a card gains a heading',
      position: 'near the bottom',
      before: 'first',
      after: 'survivor',
    },
    { change: 'two cards lose headings', position: 'mid-column', before: 'both', after: 'none' },
  ] as const)(
    'fits tiles when $change while scrolling $position, before ResizeObserver',
    ({ position, before, after }) => {
      restoreLayout();
      restoreLayout = stubColumnLayout(200);
      vi.stubGlobal(
        'ResizeObserver',
        class {
          observe() {}
          unobserve() {}
          disconnect() {}
        }
      );
      stubMatchMedia(true);
      const headingHeight = 37;
      // Neither the first mount with a heading nor the survivor fits the estimate.
      const heights = new Map([
        ['$pin', 74],
        ['$first', 100],
        ['$survivor', 123],
        ['$following', 95],
        ['$tail', 225],
      ]);
      const bounds = HTMLElement.prototype.getBoundingClientRect;
      vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
        this: HTMLElement
      ) {
        const body = this.closest<HTMLElement>('[data-compact-column-body]');
        if (!body || !this.classList.contains(CardTile)) return bounds.call(this);
        const key = this.querySelector<HTMLElement>('[data-thread-root-id]')!.dataset.threadRootId!;
        const height =
          heights.get(key)! + (this.querySelector('[data-time-band]') ? headingHeight : 0);
        return new DOMRect(0, Number.parseFloat(this.style.top) - body.scrollTop, 320, height);
      });
      const rootIds = [...heights.keys()];
      const bands = {
        first: new Map([['$first', 'thisWeek']] as const),
        survivor: new Map([['$survivor', 'thisWeek']] as const),
        both: new Map([
          ['$first', 'today'],
          ['$survivor', 'thisWeek'],
        ] as const),
        none: undefined,
      };
      const board = (layout: keyof typeof bands) => (
        <CompactThreadColumns
          sections={[
            {
              id: 'needsYou',
              rootIds: layout === 'survivor' ? rootIds.filter((key) => key !== '$first') : rootIds,
            },
          ]}
          folded={[]}
          bandBeforeId={bands[layout]}
          onToggleFold={vi.fn()}
          onReorder={vi.fn()}
          renderCard={(id) => (
            <button type="button" data-thread-root-id={id}>
              {id}
            </button>
          )}
        />
      );
      const { container, rerender } = render(board(before));
      const body = container.querySelector<HTMLElement>('[data-compact-column-body]')!;
      const maxScrollTop = () => body.scrollHeight - body.clientHeight;
      const clamp = (top: number) => Math.max(0, Math.min(top, maxScrollTop()));
      let offset = body.scrollTop;
      // Native layout can clamp the offset as soon as the extent shrinks, before scrollTo.
      Object.defineProperty(body, 'scrollTop', {
        get() {
          offset = clamp(offset);
          return offset;
        },
        set(top: number) {
          offset = clamp(top);
        },
      });
      const card = (key: string) =>
        body.querySelector<HTMLElement>(`[data-thread-root-id="${key}"]`)!;
      const rect = (key: string) => card(key).closest(`.${CardTile}`)!.getBoundingClientRect();
      const gap = () => rect('$following').top - rect('$survivor').bottom;
      expect(gap()).toBe(4);
      const extent = body.scrollHeight;
      const survivor = card('$survivor');
      act(() => survivor.focus());
      const followingTop = rect('$following').top;
      const scrollTop = position === 'near the bottom' ? maxScrollTop() - 45 : followingTop + 5;
      body.scrollTop = scrollTop;
      fireEvent.scroll(body);
      const errors = vi.spyOn(console, 'error');
      rerender(board(after));

      if (after === 'first') expect(rect('$survivor').top - rect('$first').bottom).toBe(4);
      expect(gap()).toBe(4);
      const delta =
        after === 'none'
          ? -2 * headingHeight
          : (after === 'survivor' ? -1 : 1) * (heights.get('$first')! + 4);
      expect(body.scrollHeight).toBe(extent + delta);
      expect(rect('$following').top).toBe(followingTop - scrollTop);
      expect(body.scrollTop).toBe(scrollTop + delta);
      expect(survivor.isConnected).toBe(true);
      expect(document.activeElement).toBe(survivor);
      expect(errors).not.toHaveBeenCalledWith(expect.stringContaining('flushSync was called'));
    }
  );

  it('shares the same upright animated count and glyph between header and collapsed rail', () => {
    function Board({ count, closed }: { count: number; closed: boolean }) {
      const bucketMotion = useWorkflowBucketMotion({
        scopeKey: 'room|columns|filter',
        counts: new Map([['needsYou', count]]),
        countsSettled: true,
      });
      return (
        <CompactThreadColumns
          sections={SECTIONS}
          folded={closed ? ['needsYou'] : []}
          getCount={() => count}
          bucketMotion={bucketMotion}
          onToggleFold={() => {}}
          onReorder={() => {}}
          renderCard={() => null}
        />
      );
    }
    stubMatchMedia(false);
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
    const { container, rerender } = render(<Board count={1} closed={false} />);
    rerender(<Board count={2} closed={false} />);
    const header = container.querySelector('[data-compact-column-header="needsYou"]')!;
    const glyph = header.querySelector('[data-workflow-bucket-icon] svg')!;
    const roll = header.querySelector('[data-roll="up"]')!;
    expect(header.querySelector('[data-workflow-ping]')).not.toBeNull();
    rerender(<Board count={2} closed />);
    const rail = container.querySelector('[data-compact-column-rail="needsYou"]')!;
    expect(rail.querySelector('[data-workflow-bucket-icon] svg')).toBe(glyph);
    expect(rail.querySelector('[data-roll="up"]')).toBe(roll);
    const label = [...rail.querySelectorAll('span')].find(
      (node) => node.textContent === 'thread.workflow.needsYou'
    );
    expect(label?.contains(roll)).toBe(false);
    expect(label?.contains(glyph)).toBe(false);
  });

  it('renders open columns and 90° collapsed rails with streaming/unread signals, zero cards in collapsed columns, and open-count tracking', () => {
    const onToggleFold = vi.fn();
    const { container, rerender } = render(
      <CompactThreadColumns
        sections={SECTIONS}
        folded={['done']}
        getSignal={(section) =>
          section.id === 'working'
            ? { streaming: true }
            : section.id === 'needsYou'
              ? { unread: true }
              : undefined
        }
        onToggleFold={onToggleFold}
        onReorder={vi.fn()}
        renderCard={(id) => (
          <div key={id} data-test-card={id}>
            {id}
          </div>
        )}
      />
    );

    const board = container.querySelector('[data-compact-columns-board="true"]');
    expect(board?.getAttribute('data-open-count')).toBe('2');
    expect(columnOrder(container)).toEqual(['needsYou', 'working', 'done']);
    expect(
      container
        .querySelector('[data-compact-column-header="needsYou"]')
        ?.getAttribute('aria-expanded')
    ).toBe('true');
    expect(
      container.querySelector('[data-compact-column-rail="done"]')?.getAttribute('aria-expanded')
    ).toBe('false');
    expect(container.querySelector('[data-test-card="$alpha"]')).toBeTruthy();
    expect(container.querySelector('[data-test-card="$delta"]')).toBeNull();
    expect(
      container.querySelector('[data-compact-column="working"] [data-streaming-dot="true"]')
    ).toBeTruthy();
    expect(
      container.querySelector('[data-compact-column="needsYou"] [data-column-unread-dot="true"]')
    ).toBeTruthy();

    rerender(
      <CompactThreadColumns
        sections={SECTIONS}
        folded={['working', 'done']}
        getSignal={(section) => (section.id === 'working' ? { streaming: true } : undefined)}
        onToggleFold={onToggleFold}
        onReorder={vi.fn()}
        renderCard={(id) => (
          <div key={id} data-test-card={id}>
            {id}
          </div>
        )}
      />
    );
    expect(board?.getAttribute('data-open-count')).toBe('1');
    expect(
      container.querySelector('[data-compact-column-rail="working"] [data-streaming-dot="true"]')
    ).toBeTruthy();

    fireEvent.click(container.querySelector('[data-compact-column-rail="done"]')!);
    expect(onToggleFold).toHaveBeenCalledWith('done');
  });

  it('switches open column bodies between touch swipes and scrolling as layout changes', async () => {
    let resizeBoard: (() => void) | undefined;
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(private readonly callback: () => void) {}
        observe(target: Element) {
          if (target.hasAttribute('data-compact-columns-board')) resizeBoard = this.callback;
        }
        unobserve() {}
        disconnect() {}
      }
    );
    const html = document.documentElement;
    const prevFontSize = html.style.fontSize;
    let clientWidth = 390;
    const boardRef = (board: HTMLDivElement | null) => {
      if (!board) return;
      Object.defineProperties(board, {
        clientWidth: { get: () => clientWidth },
        scrollWidth: {
          get: () =>
            Math.max(
              clientWidth,
              board.querySelectorAll('[data-compact-column-body]').length *
                (html.style.fontSize === '45%' ? 120 : 140)
            ),
        },
      });
    };
    const view = (folded: CompactThreadSectionId[] = [], sections = SECTIONS) => (
      <CompactThreadColumns
        boardRef={boardRef}
        sections={sections}
        folded={folded}
        onToggleFold={vi.fn()}
        onReorder={vi.fn()}
        renderCard={() => null}
      />
    );
    const { container, rerender, unmount } = render(view());
    const expectTouch = (touch: boolean, count: number) => {
      const bodies = container.querySelectorAll('[data-compact-column-body]');
      expect(bodies).toHaveLength(count);
      for (const body of bodies) {
        expect(body.classList.contains(SwipeList)).toBe(touch);
        expect(body.hasAttribute('data-allow-body-swipe')).toBe(touch);
        const call = vi
          .mocked(useCompactCardSwipeList)
          .mock.calls.findLast(([ref]) => ref.current === body);
        expect(call?.[1]).toEqual({ touch });
      }
    };
    try {
      expectTouch(false, 3);
      clientWidth = 420;
      act(() => resizeBoard?.());
      expectTouch(true, 3);
      clientWidth = 390;
      fireEvent(window, new Event('resize'));
      expectTouch(false, 3);

      html.style.fontSize = '45%';
      await waitFor(() => expectTouch(true, 3));
      html.style.fontSize = '50%';
      await waitFor(() => expectTouch(false, 3));

      rerender(view(['done']));
      expectTouch(true, 2);
      rerender(view());
      expectTouch(false, 3);
      rerender(view([], SECTIONS.slice(0, 2)));
      expectTouch(true, 2);
    } finally {
      unmount();
      html.style.fontSize = prevFontSize;
    }
  });

  const mediumHeight = 720;
  const mediumScreenRows = Math.ceil(mediumHeight / (86 + 4));
  // One screen each way, plus a viewport that can intersect one extra partial row.
  const mediumMaxTiles = 3 * mediumScreenRows + 1;
  it.each([
    [9, -480, 'measured', 376, 39],
    [9, 480, 'measured', 376, 39],
    [16, -720, 'measured', mediumHeight, mediumMaxTiles],
    [16, 720, 'measured', mediumHeight, mediumMaxTiles],
    [16, -720, 'estimated', mediumHeight, mediumMaxTiles],
    [16, 720, 'estimated', mediumHeight, mediumMaxTiles],
    [16, -800, 'estimated', 800, 31],
    [16, 800, 'estimated', 800, 31],
    [24, -600, 'measured', 540, 15],
    [24, 600, 'measured', 540, 15],
  ])('%spx rem covers a %spx flick before scroll (%s)', (rem, delta, sizing, height, maxTiles) => {
    const zoomedOut = rem === 9;
    restoreLayout();
    restoreLayout = stubColumnLayout(height);
    const html = document.documentElement;
    const fontSize = html.style.fontSize;
    html.style.fontSize = `${rem}px`;
    const scale = rem / 16;
    const gap = 4 * scale;
    const tileHeight = (index: number) => {
      if (!zoomedOut) return 86 * scale;
      return index === 84 || index === 105 ? 0 : 36 + (index % 3) * 8;
    };
    const bounds = HTMLElement.prototype.getBoundingClientRect;
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
      this: HTMLElement
    ) {
      const body = this.closest<HTMLElement>('[data-compact-column-body]');
      if (!body || !this.classList.contains(CardTile)) return bounds.call(this);
      const top = Number.parseFloat(this.style.top) - body.scrollTop;
      return new DOMRect(0, top, 320, tileHeight(Number(this.dataset.index)));
    });
    const ids = Array.from({ length: 400 }, (_, i) => `$item-${i}`);
    let offset = 8 * scale;
    const measurements = ids.map((key, index) => {
      const size = tileHeight(index);
      const start = offset;
      offset += size + gap;
      return { index, key, start, end: start + size, size, lane: 0 };
    });
    // With uniform cards, align the edge in the flick direction with a card edge.
    const { start, end } = measurements[100]!;
    const alignedTop = delta < 0 ? start : end - height;
    const initialTop = zoomedOut ? 4_200 : alignedTop;
    const cached = sizing === 'measured' ? measurements : undefined;
    try {
      const { container } = render(
        <CompactThreadColumns
          sections={[{ id: 'done', rootIds: ids }]}
          folded={[]}
          positions={new Map([['done', { top: initialTop, rem, measurements: cached }]])}
          onToggleFold={vi.fn()}
          onReorder={vi.fn()}
          renderCard={(id) => (tileHeight(ids.indexOf(id)) ? <div>{id}</div> : null)}
        />
      );
      const body = container.querySelector<HTMLElement>('[data-compact-column-body]')!;
      body.scrollTop = initialTop;
      fireEvent.scroll(body);
      const tiles = [...body.querySelectorAll<HTMLElement>(`.${CardTile}`)];
      expect(tiles.length).toBeLessThanOrEqual(maxTiles);

      // Move the native viewport without delivering a scroll event or running an animation frame.
      body.scrollTop += delta;
      let edge = 0;
      for (const tile of tiles) {
        const { top, bottom } = tile.getBoundingClientRect();
        if (bottom <= 0 || top >= body.clientHeight || bottom === top) continue;
        expect(top - edge).toBeLessThanOrEqual(2 * gap); // Up to two gaps around a zero-height tile.
        edge = bottom;
      }
      expect(edge).toBeGreaterThanOrEqual(body.clientHeight - 2 * gap);
    } finally {
      cleanup();
      html.style.fontSize = fontSize;
    }
  });

  it('reports visible anchors and restores the window by scope, including an old checkpoint', async () => {
    const manyIds = Array.from({ length: 1200 }, (_, index) => `$item-${index}`);
    const sections: CompactThreadSection[] = [{ id: 'needsYou', rootIds: manyIds }];
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      }
    );
    const bounds = HTMLElement.prototype.getBoundingClientRect;
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
      this: HTMLElement
    ) {
      const body = this.closest<HTMLElement>('[data-compact-column-body]');
      const tile = this.closest<HTMLElement>(`.${CardTile}`);
      if (body && tile)
        return new DOMRect(0, Number.parseFloat(tile.style.top) - body.scrollTop, 320, 86);
      if (body || this.hasAttribute('data-compact-columns-board'))
        return new DOMRect(0, 0, 320, 500);
      return bounds.call(this);
    });
    const onViewport = vi.fn();
    const scrollMemory: ScrollAnchorMemory = new Map();
    const folded: CompactThreadSectionId[] = [];
    function Board({ scopeKey = 'room' }: { scopeKey?: string }) {
      const viewRef = useRef<HTMLDivElement>(null);
      const board = useCompactColumnsBoard({
        viewRef,
        scopeKey,
        scrollMemory,
        sections,
        folded,
        onViewport,
      });
      return (
        <div ref={viewRef} data-compact-room-view="true">
          <CompactThreadColumns
            dir="rtl"
            scopeKey={scopeKey}
            boardRef={board.boardRef}
            sections={sections}
            folded={folded}
            positions={board.positions}
            placers={board.placers}
            onWindowLayout={board.onWindowLayout}
            onToggleFold={vi.fn()}
            onReorder={vi.fn()}
            renderCard={(id) => (
              <button type="button" data-thread-root-id={id} data-scroll-anchor={id}>
                {id}
              </button>
            )}
          />
        </div>
      );
    }
    expect(
      seedCompactColumnsPosition(scrollMemory, 'room', {
        left: -48,
        panels: [{ id: 'needsYou', top: 90_000, limit: 40 }],
      })
    ).toBe(true);
    const { container, rerender, unmount } = render(<Board />);
    const body = () => container.querySelector<HTMLElement>('[data-compact-column-body]')!;
    const board = () => container.querySelector<HTMLElement>('[data-compact-columns-board]')!;
    const cards = () => body().querySelectorAll<HTMLElement>('[data-thread-root-id]');
    expect(body().scrollHeight).toBeGreaterThan(100_000);
    expect(body().scrollTop).toBe(90_000);
    expect(board().scrollLeft).toBe(-48);
    const mounted = [...cards()].map((card) => card.dataset.threadRootId);
    expect(mounted).toContain('$item-1001');
    expect(mounted.length).toBeLessThan(24);
    await waitFor(() =>
      expect(onViewport).toHaveBeenCalledWith(
        expect.objectContaining({
          columns: {
            left: -48,
            panels: [{ id: 'needsYou', top: 90_000, row: { index: 999, offset: -82 } }],
          },
          anchors: expect.arrayContaining([{ key: '$item-1001', offset: 98 }]),
        }),
        false
      )
    );

    board().scrollLeft = -72;
    fireEvent.scroll(board());
    rerender(<Board scopeKey="other" />);
    expect(body().scrollTop).toBe(0);
    expect(board().scrollLeft).toBe(0);
    expect(cards()[0]?.dataset.threadRootId).toBe('$item-0');
    const first = cards()[0]!;
    act(() => first.focus());
    fireEvent.keyDown(first, { key: 'End' });
    fireEvent.scroll(body());
    expect(document.activeElement?.getAttribute('data-thread-root-id')).toBe('$item-1199');
    expect(cards().length).toBeLessThan(24);

    rerender(<Board />);
    expect(body().scrollTop).toBe(90_000);
    expect(board().scrollLeft).toBe(-72);
    expect([...cards()].map((card) => card.dataset.threadRootId)).toEqual(mounted);
    unmount();
  });

  it('reorders via @dnd-kit mouse drag and grip-only touch drag, merges fullOrder, and ignores sub-threshold clicks', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const onToggleFold = vi.fn();
      const onReorder = vi.fn();
      const { container } = render(
        <CompactThreadColumns
          sections={SECTIONS}
          folded={['done']}
          fullOrder={['needsYou', 'working', 'later', 'quiet', 'done']}
          onToggleFold={onToggleFold}
          onReorder={onReorder}
          renderCard={(id) => <div key={id} data-test-card={id} />}
        />
      );
      bindDynamicColumnRects(container);

      // Sub-threshold mouse press toggles fold on click without reordering.
      const needsHeader = container.querySelector<HTMLButtonElement>(
        '[data-compact-column-header="needsYou"]'
      )!;
      await act(async () => {
        needsHeader.dispatchEvent(
          new MouseEvent('mousedown', { button: 0, clientX: 100, clientY: 20, bubbles: true })
        );
        document.dispatchEvent(
          new MouseEvent('mousemove', { clientX: 103, clientY: 20, bubbles: true })
        );
        document.dispatchEvent(
          new MouseEvent('mouseup', { clientX: 103, clientY: 20, bubbles: true })
        );
        await tick();
      });
      fireEvent.click(needsHeader);
      expect(onToggleFold).toHaveBeenCalledWith('needsYou');
      expect(onReorder).not.toHaveBeenCalled();

      // Touch drag outside the drag grip does NOT activate @dnd-kit (keeps native board panning).
      const doneRail = container.querySelector<HTMLButtonElement>(
        '[data-compact-column-rail="done"]'
      )!;
      await act(async () => {
        doneRail.dispatchEvent(touchEvent('touchstart', doneRail, 680, 30));
        doneRail.dispatchEvent(touchEvent('touchmove', doneRail, 100, 30));
        await tick();
      });
      expect(
        container.querySelector('[data-compact-column="done"]')?.getAttribute('data-dragging')
      ).toBeNull();
      await act(async () => {
        doneRail.dispatchEvent(touchEvent('touchend', doneRail, 100, 30));
        await tick();
      });
      expect(onReorder).not.toHaveBeenCalled();

      // Touch drag starting on the drag grip DOES activate @dnd-kit and commits merged order.
      const doneGrip = doneRail.querySelector<HTMLElement>('[data-compact-column-drag-grip]')!;
      await act(async () => {
        doneGrip.dispatchEvent(touchEvent('touchstart', doneGrip, 680, 30));
        await tick();
      });
      await act(async () => {
        doneGrip.dispatchEvent(touchEvent('touchmove', doneGrip, 660, 30));
        await tick();
      });
      await act(async () => {
        doneGrip.dispatchEvent(touchEvent('touchmove', doneGrip, 100, 30));
        await tick();
      });
      expect(
        container.querySelector('[data-compact-column="done"]')?.getAttribute('data-dragging')
      ).toBe('true');
      await act(async () => {
        doneGrip.dispatchEvent(touchEvent('touchend', doneGrip, 100, 30));
        await tick();
      });
      expect(onReorder).toHaveBeenLastCalledWith(['done', 'needsYou', 'later', 'quiet', 'working']);

      // Flush touch cleanup first: @dnd-kit sensors share one stopPropagation click listener.
      act(() => void vi.runOnlyPendingTimers());

      // Mouse drag from anywhere on the rail reorders cleanly and suppresses trailing click.
      onReorder.mockClear();
      await act(async () => {
        doneRail.dispatchEvent(
          new MouseEvent('mousedown', { button: 0, clientX: 680, clientY: 30, bubbles: true })
        );
        await tick();
      });
      await act(async () => {
        document.dispatchEvent(
          new MouseEvent('mousemove', { clientX: 660, clientY: 30, bubbles: true })
        );
        await tick();
      });
      await act(async () => {
        document.dispatchEvent(
          new MouseEvent('mousemove', { clientX: 100, clientY: 30, bubbles: true })
        );
        await tick();
      });
      await act(async () => {
        document.dispatchEvent(
          new MouseEvent('mouseup', { clientX: 100, clientY: 30, bubbles: true })
        );
        // Dispatch the trailing click before the post-drag guard's timer can fire.
        fireEvent.click(doneRail);
      });
      expect(onToggleFold).toHaveBeenCalledTimes(1);
      expect(onReorder).toHaveBeenCalledWith(['done', 'needsYou', 'later', 'quiet', 'working']);
    } finally {
      vi.runOnlyPendingTimers();
      vi.useRealTimers();
    }
  });

  it('drags an open RTL column across a rail and pans within negative scroll bounds', async () => {
    const onReorder = vi.fn();
    const logical = ['needsYou', 'working', 'done'];
    const physical = [...logical].reverse();
    let containers: ReturnType<typeof useDndContext>['droppableContainers'] | undefined;
    function SortableProbe() {
      const { droppableContainers } = useDndContext();
      useLayoutEffect(() => {
        containers = droppableContainers;
      }, [droppableContainers]);
      return null;
    }
    const sortableIds = () => {
      const rail = containers?.get('done');
      return hasSortableData(rail) ? rail.data.current.sortable.items : undefined;
    };
    const html = document.documentElement;
    const previousDir = html.getAttribute('dir');
    vi.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'requestAnimationFrame', 'cancelAnimationFrame'],
    });
    try {
      html.removeAttribute('dir');
      const boardView = (dir?: 'ltr' | 'rtl') => (
        <div dir={dir}>
          <CompactThreadColumns
            sections={SECTIONS}
            folded={['done']}
            fullOrder={['needsYou', 'working', 'later', 'quiet', 'done']}
            style={{ overflowX: 'auto' }}
            onToggleFold={vi.fn()}
            onReorder={onReorder}
            renderCard={(id) => (id === '$alpha' ? <SortableProbe key={id} /> : null)}
          />
        </div>
      );
      const { container, rerender } = render(boardView());
      expect(sortableIds()).toEqual(logical);
      language = 'ar';
      rerender(boardView());
      expect(sortableIds()).toEqual(physical);
      html.dir = 'rtl';
      language = 'en';
      rerender(boardView());
      expect(sortableIds()).toEqual(physical);
      language = 'ar';
      rerender(boardView('ltr'));
      expect(sortableIds()).toEqual(logical);
      expect(columnOrder(container)).toEqual(logical);

      // A wrapper direction change is picked up at drag start, without a React render.
      container.firstElementChild!.setAttribute('dir', 'rtl');

      const board = container.querySelector<HTMLElement>('[data-compact-columns-board]')!;
      bindDynamicColumnRects(container, 680);
      Object.defineProperties(board, { clientWidth: { value: 680 }, scrollWidth: { value: 700 } });
      const working = container.querySelector<HTMLElement>('[data-compact-column="working"]')!;
      const rail = container.querySelector<HTMLElement>('[data-compact-column="done"]')!;
      const grip = working.querySelector<HTMLElement>('[data-compact-column-drag-grip]')!;
      const { left, width } = working.getBoundingClientRect();
      const startX = left + width / 2;
      const edgeX = 2;
      const touch = async (type: string, x: number) => {
        await act(async () => {
          grip.dispatchEvent(touchEvent(type, grip, x, 30));
          await tick();
        });
      };
      const advancePan = () =>
        act(() => {
          vi.advanceTimersToNextFrame();
        });
      try {
        await touch('touchstart', startX);
        await touch('touchmove', startX - 20);
        expect(sortableIds()).toEqual(physical);
        await touch('touchmove', edgeX);
        advancePan();
        expect(board.scrollLeft).toBeLessThan(0);
        advancePan();
        expect(board.scrollLeft).toBe(-20);
        fireEvent.scroll(board);
        expect(rail.style.transform.split(',')[0]).toBe(
          `translate3d(${width + COMPACT_COLUMN_GAP_PX}px`
        );
      } finally {
        await touch('touchend', edgeX);
      }
      expect(onReorder).toHaveBeenCalledWith(['needsYou', 'done', 'later', 'quiet', 'working']);
      await touch('touchmove', 675);
      advancePan();
      expect(board.scrollLeft).toBe(-20);
    } finally {
      cleanup();
      language = 'en';
      if (previousDir === null) html.removeAttribute('dir');
      else html.dir = previousDir;
      vi.runOnlyPendingTimers();
      vi.useRealTimers();
    }
  });

  it('flips only on folds with motion enabled and keeps focus on the trigger', () => {
    function StatefulBoard() {
      const [folded, setFolded] = useState<CompactThreadSectionId[]>(['done']);
      return (
        <CompactThreadColumns
          sections={SECTIONS}
          folded={folded}
          onToggleFold={(id) =>
            setFolded((prev) =>
              prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id]
            )
          }
          onReorder={vi.fn()}
          renderCard={(id) => <button type="button" key={id} data-test-card={id} />}
        />
      );
    }

    vi.useFakeTimers();
    try {
      const { container, unmount } = render(<StatefulBoard />);
      bindDynamicColumnRects(container);
      const moving = '[data-column-flip="true"]';
      expect(container.querySelector(moving)).toBeNull();
      const neighbor = container.querySelector<HTMLElement>('[data-compact-column="working"]')!;
      neighbor.style.transform = 'scale(1)';
      neighbor.style.transition = 'opacity 100ms';
      const flipOffset = () => neighbor.style.getPropertyValue('--mr-column-flip-x');
      const trigger = (kind: 'header' | 'rail') =>
        container.querySelector<HTMLButtonElement>(`[data-compact-column-${kind}="needsYou"]`)!;
      // detail: 0 represents the native button click from keyboard activation in jsdom.
      for (const detail of [0, 1]) {
        const header = trigger('header');
        header.focus();
        fireEvent.click(header, { detail });
        const rail = trigger('rail');
        expect(rail).toBe(header);
        expect(document.activeElement).toBe(rail);
        expect(neighbor.matches(moving)).toBe(true);
        expect(flipOffset()).toBe(`${320 - COMPACT_COLLAPSED_RAIL_WIDTH_PX}px`);
        fireEvent(
          neighbor,
          Object.assign(new Event('animationend'), { animationName: columnFlip })
        );
        expect(neighbor.matches(moving)).toBe(false);
        expect(flipOffset()).toBe('');

        fireEvent.click(rail, { detail });
        expect(trigger('header')).toBe(header);
        expect(document.activeElement).toBe(header);
      }

      // Safari clicks need not move focus off the card before the column folds.
      container.querySelector<HTMLButtonElement>('[data-test-card="$alpha"]')!.focus();
      fireEvent.click(trigger('header'), { detail: 1 });
      expect(document.activeElement).toBe(trigger('rail'));
      expect(neighbor.matches(moving)).toBe(true);
      vi.advanceTimersByTime(COLUMN_FLIP_DURATION_MS + 120);
      expect(container.querySelector(moving)).toBeNull();
      expect(flipOffset()).toBe('');
      expect(neighbor.style.transform).toBe('scale(1)');
      expect(neighbor.style.transition).toBe('opacity 100ms');
      unmount();

      stubMatchMedia(true);
      const reduced = render(<StatefulBoard />);
      bindDynamicColumnRects(reduced.container);
      fireEvent.click(reduced.container.querySelector('[data-compact-column-header="needsYou"]')!);
      expect(reduced.container.querySelector(moving)).toBeNull();
    } finally {
      cleanup();
      vi.useRealTimers();
    }
  });

  it('reorders via Alt+ArrowLeft/Right (swapped in RTL), keeps focus, and blocks window keydown propagation even at boundaries', () => {
    const windowKeydown = vi.fn();
    window.addEventListener('keydown', windowKeydown);

    function KeyboardBoard({ dir }: { dir: 'ltr' | 'rtl' }) {
      const [order, setOrder] = useState<CompactThreadSectionId[]>(['needsYou', 'working', 'done']);
      const ordered = order.map((id) => SECTIONS.find((section) => section.id === id)!);
      return (
        <div dir={dir}>
          <CompactThreadColumns
            sections={ordered}
            folded={['done']}
            onToggleFold={vi.fn()}
            onReorder={setOrder}
            renderCard={(id) => <div key={id} data-test-card={id} />}
          />
        </div>
      );
    }

    try {
      const ltr = render(<KeyboardBoard dir="ltr" />);
      const workingBtn = ltr.container.querySelector<HTMLButtonElement>(
        '[data-compact-column-header="working"]'
      )!;
      const scrollIntoView = vi.fn();
      workingBtn.scrollIntoView = scrollIntoView;
      workingBtn.focus();
      fireEvent.keyDown(workingBtn, { key: 'ArrowLeft', altKey: true });
      expect(columnOrder(ltr.container)).toEqual(['working', 'needsYou', 'done']);
      expect(document.activeElement).toBe(workingBtn);
      expect(scrollIntoView).toHaveBeenCalledWith({ block: 'nearest', inline: 'nearest' });

      // Boundary press (already first column, Alt+ArrowLeft) must ALSO stop propagation to window.
      fireEvent.keyDown(workingBtn, { key: 'ArrowLeft', altKey: true });
      expect(columnOrder(ltr.container)).toEqual(['working', 'needsYou', 'done']);
      expect(windowKeydown).not.toHaveBeenCalled();

      // Boundary press on collapsed last rail (Alt+ArrowRight) must ALSO stop propagation to window.
      const doneRail = ltr.container.querySelector<HTMLButtonElement>(
        '[data-compact-column-rail="done"]'
      )!;
      doneRail.scrollIntoView = scrollIntoView;
      doneRail.focus();
      fireEvent.keyDown(doneRail, { key: 'ArrowRight', altKey: true });
      expect(scrollIntoView).toHaveBeenCalledTimes(1);
      expect(windowKeydown).not.toHaveBeenCalled();
      ltr.unmount();

      // In RTL, Alt+ArrowLeft moves forward (visually left = later index in flex row).
      const rtl = render(<KeyboardBoard dir="rtl" />);
      const rtlWorkingBtn = rtl.container.querySelector<HTMLButtonElement>(
        '[data-compact-column-header="working"]'
      )!;
      rtlWorkingBtn.focus();
      fireEvent.keyDown(rtlWorkingBtn, { key: 'ArrowLeft', altKey: true });
      expect(columnOrder(rtl.container)).toEqual(['needsYou', 'done', 'working']);
      expect(document.activeElement).toBe(
        rtl.container.querySelector('[data-compact-column-header="working"]')
      );
      expect(windowKeydown).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener('keydown', windowKeydown);
    }
  });
});
