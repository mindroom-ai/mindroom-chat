// @vitest-environment jsdom
import React, { Activity, useRef } from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  type ScrollAnchorMemory,
  type ReportScrollViewport,
  useScrollAnchorMemory,
} from './scrollAnchorMemory';

const ROW_HEIGHT = 40;
const VIEWPORT_HEIGHT = 200;

const rowKeys = (count: number) => Array.from({ length: count }, (_, index) => `row-${index}`);

const toRect = (top: number, height: number) =>
  ({ top, bottom: top + height, height, left: 0, right: 300, width: 300, x: 0, y: top }) as DOMRect;

// jsdom has no layout, so rows stack in DOM order and the viewport clamps
// scrollTop to the content like a browser.
const createLayout = (keys: string[], viewportHeight = VIEWPORT_HEIGHT) => {
  const view = document.createElement('div');
  const content = document.createElement('div');
  view.append(content);
  document.body.append(view);
  let scrollTop = 0;
  const paddingTop = () => Number.parseFloat(view.style.paddingTop) || 0;
  const rowTop = (row: Element) =>
    paddingTop() + Array.from(content.children).indexOf(row) * ROW_HEIGHT;
  const maxScrollTop = () =>
    Math.max(0, paddingTop() + content.children.length * ROW_HEIGHT - viewportHeight);
  Object.defineProperty(view, 'scrollTop', {
    get: () => scrollTop,
    set: (value: number) => {
      scrollTop = Math.min(Math.max(0, value), maxScrollTop());
    },
  });
  view.getBoundingClientRect = () => toRect(0, viewportHeight);
  const setRows = (nextKeys: string[]) => {
    content.replaceChildren(
      ...nextKeys.map((key) => {
        const row = document.createElement('div');
        row.setAttribute('data-scroll-anchor', key);
        row.getBoundingClientRect = () => toRect(rowTop(row) - scrollTop, ROW_HEIGHT);
        return row;
      })
    );
  };
  setRows(keys);
  const offsetOf = (key: string) =>
    view.querySelector(`[data-scroll-anchor="${key}"]`)!.getBoundingClientRect().top;
  return { view, content, setRows, offsetOf };
};

type Layout = ReturnType<typeof createLayout>;

function AnchoredList({
  memory,
  memoryKey,
  layout,
  ready,
  passive,
  progress,
  onViewport,
  viewportRevision,
  getRowIndex,
}: {
  memory: ScrollAnchorMemory;
  memoryKey: string;
  layout: { scrollRef: { current: HTMLElement }; contentRef: { current: HTMLElement } };
  ready: boolean;
  passive?: boolean;
  progress?: { placed: boolean; left: boolean };
  onViewport?: ReportScrollViewport;
  viewportRevision?: number;
  getRowIndex?: (key: string) => number | undefined;
}) {
  useScrollAnchorMemory({
    memory,
    memoryKey,
    scrollRef: layout.scrollRef,
    contentRef: layout.contentRef,
    ready,
    passive,
    progress,
    onViewport,
    viewportRevision,
    getRowIndex,
  });
  return null;
}

describe('useScrollAnchorMemory', () => {
  let renderer: ReactTestRenderer | undefined;
  // Each connected observer's callback, with the elements it watches.
  const observers = new Map<() => void, Set<Element>>();

  beforeEach(() => {
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(private callback: () => void) {}

        observe(target: Element) {
          observers.set(this.callback, (observers.get(this.callback) ?? new Set()).add(target));
        }

        disconnect() {
          observers.delete(this.callback);
        }
      }
    );
  });

  afterEach(() => {
    act(() => renderer?.unmount());
    renderer = undefined;
    observers.clear();
    document.body.replaceChildren();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  const refsOf = (layout: Layout) => ({
    scrollRef: { current: layout.view },
    contentRef: { current: layout.content },
  });

  const mount = (memory: ScrollAnchorMemory, layout: Layout, ready = true, memoryKey = 'list') => {
    const refs = refsOf(layout);
    const render = (nextReady: boolean) =>
      React.createElement(AnchoredList, { memory, memoryKey, layout: refs, ready: nextReady });
    act(() => {
      renderer = create(render(ready));
    });
    return { setReady: (nextReady: boolean) => act(() => renderer?.update(render(nextReady))) };
  };

  const unmount = () => {
    act(() => renderer?.unmount());
    renderer = undefined;
  };

  /** Resizes `target`, or every observed element. */
  const resize = (target?: Element) =>
    act(() =>
      observers.forEach((targets, callback) => {
        if (!target || targets.has(target)) callback();
      })
    );

  const scrollReaderTo = (layout: Layout, scrollTop: number) => {
    layout.view.scrollTop = scrollTop;
    layout.view.dispatchEvent(new Event('scroll'));
  };

  const leaveAt = (memory: ScrollAnchorMemory, keys: string[], scrollTop: number) => {
    const layout = createLayout(keys);
    mount(memory, layout);
    layout.view.scrollTop = scrollTop;
    const offsets = new Map(keys.map((key) => [key, layout.offsetOf(key)]));
    unmount();
    return offsets;
  };

  it('reopens at the same rows after a remount', () => {
    const memory: ScrollAnchorMemory = new Map();
    leaveAt(memory, rowKeys(20), 300);

    const layout = createLayout(rowKeys(20));
    mount(memory, layout);

    expect(layout.view.scrollTop).toBe(300);
  });

  it('keeps the rows in place when the opened row moved to the top', () => {
    const memory: ScrollAnchorMemory = new Map();
    const keys = rowKeys(20);
    const before = leaveAt(memory, keys, 300);

    // row-9 was opened and now sorts first.
    const layout = createLayout(['row-9', ...keys.filter((key) => key !== 'row-9')]);
    mount(memory, layout);

    expect(layout.offsetOf('row-10')).toBe(before.get('row-10'));
    expect(layout.offsetOf('row-11')).toBe(before.get('row-11'));
    expect(layout.offsetOf('row-12')).toBe(before.get('row-12'));
  });

  it('does not follow the opened row when it was the first row in view', () => {
    const memory: ScrollAnchorMemory = new Map();
    const keys = rowKeys(20);
    const before = leaveAt(memory, keys, 280);
    expect(before.get('row-7')).toBe(0);

    const layout = createLayout(['row-7', ...keys.filter((key) => key !== 'row-7')]);
    mount(memory, layout);

    expect(layout.offsetOf('row-8')).toBe(before.get('row-8'));
    expect(layout.view.scrollTop).toBe(280);
  });

  it('takes the position most rows agree on over the nearest one', () => {
    const memory: ScrollAnchorMemory = new Map();
    const keys = rowKeys(20);
    const before = leaveAt(memory, keys, 300);

    // row-11 sat low in view; the rows above it, most of the view, moved down
    // a row when it sorted first, and only row-12 below it stayed.
    const layout = createLayout(['row-11', ...keys.filter((key) => key !== 'row-11')]);
    mount(memory, layout);

    expect(layout.offsetOf('row-8')).toBe(before.get('row-8'));
    expect(layout.offsetOf('row-9')).toBe(before.get('row-9'));
  });

  it('takes the nearer position when a moved row and an unmoved row disagree', () => {
    const memory: ScrollAnchorMemory = new Map();
    const keys = rowKeys(20);
    const first = createLayout(keys, 2 * ROW_HEIGHT);
    mount(memory, first);
    first.view.scrollTop = 280;
    unmount();

    const layout = createLayout(
      ['row-8', ...keys.filter((key) => key !== 'row-8')],
      2 * ROW_HEIGHT
    );
    mount(memory, layout);

    expect(layout.offsetOf('row-7')).toBe(0);
  });

  it.each([
    { vote: 'majority', rows: [15, 16, 9], indexes: [7, 8, 9], oldTop: 280, restoredTop: 600 },
    {
      vote: 'minimum drift',
      rows: [15, 16, 9, 10],
      indexes: [7, 8, 9, 10],
      oldTop: 600,
      restoredTop: 280,
    },
    { vote: 'saved order', rows: [15, 10], indexes: [12, 13], oldTop: 360, restoredTop: 600 },
    {
      vote: 'missing rank',
      rows: [15, 10],
      indexes: [15, undefined],
      oldTop: 360,
      restoredTop: 360,
    },
    { vote: 'invalid rank', rows: [15, 10], indexes: [15, -1], oldTop: 360, restoredTop: 360 },
  ])('uses $vote to decide a Back vote', ({ rows, indexes, oldTop, restoredTop }) => {
    const keys = rowKeys(22);
    const layout = createLayout(keys);
    const anchors = rows.map((row, i) => ({
      key: keys[row]!,
      offset: i * ROW_HEIGHT,
      index: indexes[i],
    }));
    const memory = new Map([['list', { scrollTop: oldTop, anchors }]]);
    act(() => {
      renderer = create(
        React.createElement(AnchoredList, {
          memory,
          memoryKey: 'list',
          layout: refsOf(layout),
          ready: true,
          getRowIndex: (key) => keys.indexOf(key),
        })
      );
    });
    expect(layout.view.scrollTop).toBe(restoredTop);
  });

  it('keeps following the rows it placed when the tie would now go the other way', () => {
    const memory: ScrollAnchorMemory = new Map();
    const keys = rowKeys(20);
    const first = createLayout(keys, 2 * ROW_HEIGHT);
    mount(memory, first);
    first.view.scrollTop = 280;
    unmount();

    const reordered = ['row-8', ...keys.filter((key) => key !== 'row-8')];
    const layout = createLayout(reordered, 2 * ROW_HEIGHT);
    mount(memory, layout);
    expect(layout.offsetOf('row-7')).toBe(0);

    // Rows loading above move both tied rows past the saved offset.
    layout.setRows(['new-row-1', 'new-row-2', 'new-row-3', 'new-row-4', ...reordered]);
    resize();

    expect(layout.offsetOf('row-7')).toBe(0);
  });

  it('stays at the top when the reader was at the top', () => {
    const memory: ScrollAnchorMemory = new Map();
    const keys = rowKeys(20);
    leaveAt(memory, keys, 0);

    const layout = createLayout(['row-3', ...keys.filter((key) => key !== 'row-3')]);
    mount(memory, layout);

    expect(layout.view.scrollTop).toBe(0);
  });

  it('falls back to the saved offset when none of its rows are rendered', () => {
    const memory: ScrollAnchorMemory = new Map();
    leaveAt(memory, rowKeys(20), 300);

    const layout = createLayout(rowKeys(20).map((key) => `other-${key}`));
    mount(memory, layout);

    expect(layout.view.scrollTop).toBe(300);
  });

  it('follows rows that render late until the reader scrolls', () => {
    const memory: ScrollAnchorMemory = new Map();
    const keys = rowKeys(20);
    const before = leaveAt(memory, keys, 300);

    const layout = createLayout(keys.slice(0, 6));
    mount(memory, layout);
    expect(layout.view.scrollTop).toBe(ROW_HEIGHT);

    layout.setRows(keys);
    resize(layout.content);
    expect(layout.offsetOf('row-10')).toBe(before.get('row-10'));

    layout.view.scrollTop = 120;
    layout.setRows(['new-row', ...keys]);
    resize();
    expect(layout.view.scrollTop).toBe(120);
    expect(observers.size).toBe(0);
  });

  it('follows its rows while they move together', () => {
    const memory: ScrollAnchorMemory = new Map();
    const keys = rowKeys(20);
    const before = leaveAt(memory, keys, 300);

    const layout = createLayout(keys);
    mount(memory, layout);
    layout.setRows(['new-row-1', 'new-row-2', ...keys]);
    resize(layout.content);

    expect(layout.offsetOf('row-10')).toBe(before.get('row-10'));
    expect(observers.size).toBe(1);
  });

  it('follows late rows without compensating for changed top padding', () => {
    const memory: ScrollAnchorMemory = new Map();
    const keys = rowKeys(20);
    const original = createLayout(keys);
    original.view.style.paddingTop = '60px';
    mount(memory, original);
    original.view.scrollTop = 300;
    const before = original.offsetOf('row-10');
    unmount();

    const layout = createLayout(keys);
    layout.view.style.paddingTop = '60px';
    mount(memory, layout);

    layout.view.style.paddingTop = '100px';
    resize(layout.view);
    expect(layout.offsetOf('row-10')).toBe(before + 40);

    layout.setRows(['new-row', ...keys]);
    resize(layout.content);
    expect(layout.offsetOf('row-10')).toBe(before + 40);

    layout.view.style.paddingTop = '60px';
    resize(layout.view);
    expect(layout.offsetOf('row-10')).toBe(before);
  });

  it('keeps a shorter ordinal replacement visible without accumulating padding clamps', () => {
    const key = 'row-10';
    const offset = -250;
    const memory: ScrollAnchorMemory = new Map([
      ['list', { scrollTop: 810, paddingTop: 160, anchors: [{ key: 'gone', offset, index: 10 }] }],
    ]);
    const layout = createLayout(rowKeys(20));
    layout.view.style.paddingTop = '60px';
    const progress = { placed: false, left: false, ordinalFallback: { key, offset } };
    act(() => {
      renderer = create(
        React.createElement(AnchoredList, {
          memory,
          memoryKey: 'list',
          layout: refsOf(layout),
          ready: true,
          progress,
        })
      );
    });
    const visibleEdge = 1 - ROW_HEIGHT;
    expect.soft(layout.offsetOf(key)).toBe(visibleEdge);
    const firstScrollTop = layout.view.scrollTop;

    const pad = (pixels: number) => {
      layout.view.style.paddingTop = `${pixels}px`;
      resize(layout.view);
      return layout.offsetOf(key);
    };
    expect.soft(pad(40)).toBe(visibleEdge);
    expect.soft(pad(60)).toBe(visibleEdge);
    expect.soft(layout.view.scrollTop).toBe(firstScrollTop);
    expect.soft(pad(160)).toBe(visibleEdge + 100);
    expect(layout.view.scrollTop).toBe(firstScrollTop);
  });

  it('keeps an explicit focus offset relative to the viewport as padding changes', () => {
    const memory: ScrollAnchorMemory = new Map([
      ['list', { scrollTop: 1, anchors: [{ key: 'row-10', offset: 160 }] }],
    ]);
    const layout = createLayout(rowKeys(20));
    layout.view.style.paddingTop = '40px';
    mount(memory, layout);
    expect(layout.offsetOf('row-10')).toBe(160);

    layout.view.style.paddingTop = '80px';
    resize(layout.view);
    expect(layout.offsetOf('row-10')).toBe(160);
  });

  it('stops following once rows already in the list change order', () => {
    const memory: ScrollAnchorMemory = new Map();
    const keys = rowKeys(20);
    leaveAt(memory, keys, 300);

    const layout = createLayout(keys);
    mount(memory, layout);
    // A thread below the view gets a reply and sorts first while the reader
    // looks on; a later resize must not move the rows back up.
    layout.setRows(['row-19', ...keys.filter((key) => key !== 'row-19')]);
    resize(layout.content);

    expect(layout.view.scrollTop).toBe(300);
    expect(observers.size).toBe(0);
  });

  it('stops following once the reader scrolls, even back to the same place', () => {
    const memory: ScrollAnchorMemory = new Map();
    const keys = rowKeys(20);
    leaveAt(memory, keys, 300);

    const layout = createLayout(keys);
    mount(memory, layout);
    scrollReaderTo(layout, 340);
    scrollReaderTo(layout, 300);
    layout.setRows(['new-row', ...keys]);
    resize(layout.content);

    expect(layout.view.scrollTop).toBe(300);
    expect(observers.size).toBe(0);
  });

  it('stops following once rows in view move apart', () => {
    const memory: ScrollAnchorMemory = new Map();
    const keys = rowKeys(20);
    leaveAt(memory, keys, 300);

    const layout = createLayout(keys);
    mount(memory, layout);
    // row-8 was in view and leaves in place, as a resolved card does under
    // the unresolved filter; the rows below it close the gap.
    layout.setRows(keys.filter((key) => key !== 'row-8'));
    resize();
    expect(layout.view.scrollTop).toBe(300);

    layout.setRows(['new-row', ...keys.filter((key) => key !== 'row-8')]);
    resize();
    expect(layout.view.scrollTop).toBe(300);
    expect(observers.size).toBe(0);
  });

  it('waits for its rows before restoring', () => {
    const memory: ScrollAnchorMemory = new Map();
    const keys = rowKeys(20);
    const before = leaveAt(memory, keys, 300);

    const layout = createLayout([]);
    const list = mount(memory, layout, false);
    layout.setRows(keys);
    list.setReady(true);

    expect(layout.offsetOf('row-10')).toBe(before.get('row-10'));
  });

  it('restores the rows saved on passive departure when the same list is ready again', () => {
    const memory: ScrollAnchorMemory = new Map();
    const keys = rowKeys(20);
    const layout = createLayout(keys);
    const refs = refsOf(layout);
    const progress = { placed: true, left: true };
    const list = (passive: boolean, ready = true) =>
      React.createElement(AnchoredList, {
        memory,
        memoryKey: 'list',
        layout: refs,
        ready,
        passive,
        progress,
      });
    act(() => {
      renderer = create(list(false));
    });
    layout.view.scrollTop = 280;
    const before = layout.offsetOf('row-8');
    act(() => renderer?.update(list(true)));

    layout.setRows([
      'row-7',
      'row-19',
      ...keys.filter((key) => key !== 'row-7' && key !== 'row-19'),
    ]);
    act(() => renderer?.update(list(true)));
    expect(layout.view.scrollTop).toBe(280);
    act(() => renderer?.update(list(false, false)));
    expect(layout.view.scrollTop).toBe(280);

    act(() => renderer?.update(list(false)));
    expect(layout.offsetOf('row-8')).toBe(before);
    expect(progress).toEqual({ placed: true, left: false });
  });

  it('samples the latest ranks and reports departure without restarting tracking', () => {
    vi.useFakeTimers();
    const memory: ScrollAnchorMemory = new Map();
    const layout = createLayout(rowKeys(20));
    Object.defineProperty(layout.view, 'clientHeight', { value: VIEWPORT_HEIGHT });
    const refs = refsOf(layout);
    const onViewport = vi.fn<ReportScrollViewport>();
    const list = (passive: boolean, viewportRevision = 0) =>
      React.createElement(AnchoredList, {
        memory,
        memoryKey: 'list',
        layout: refs,
        ready: true,
        passive,
        onViewport: passive ? undefined : onViewport,
        viewportRevision,
        getRowIndex: (key) => (viewportRevision === 2 ? 25 : 0) + Number(key.slice(4)),
      });
    act(() => {
      renderer = create(list(false));
    });
    const connected = [...observers.keys()];
    const remove = vi.spyOn(layout.view, 'removeEventListener');
    scrollReaderTo(layout, 200);
    vi.advanceTimersByTime(100);
    act(() => renderer?.update(list(false, 1)));
    expect([...observers.keys()]).toEqual(connected);
    expect(remove).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(1);
    remove.mockRestore();
    vi.advanceTimersByTime(100);
    layout.setRows(rowKeys(20).reverse());
    act(() => renderer?.update(list(false, 2)));
    vi.advanceTimersByTime(150);
    expect(onViewport.mock.calls.map(([s]) => s.anchors[0])).toEqual([
      { key: 'row-5', offset: 0, index: 5 },
      { key: 'row-14', offset: 0, index: 39 },
    ]);
    onViewport.mockClear();
    scrollReaderTo(layout, 280);
    act(() => renderer?.update(list(true, 2)));
    expect(onViewport).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        scrollTop: 280,
        anchors: expect.arrayContaining([{ key: 'row-12', offset: 0, index: 37 }]),
      }),
      true
    );
  });

  it('keeps the previous position when it unmounts before its rows render', () => {
    const memory: ScrollAnchorMemory = new Map();
    leaveAt(memory, rowKeys(20), 300);
    const saved = memory.get('list');

    mount(memory, createLayout([]), false);
    unmount();

    expect(memory.get('list')).toBe(saved);
  });

  it('keeps the previous position when its rows are gone by the time it unmounts', () => {
    const memory: ScrollAnchorMemory = new Map();
    leaveAt(memory, rowKeys(20), 300);
    const saved = memory.get('list');

    const layout = createLayout(rowKeys(20));
    const list = mount(memory, layout);
    layout.setRows([]);
    list.setReady(false);
    unmount();

    expect(memory.get('list')).toBe(saved);
  });

  it('keeps each key separate', () => {
    const memory: ScrollAnchorMemory = new Map();
    leaveAt(memory, rowKeys(20), 300);

    const other = createLayout(rowKeys(20));
    mount(memory, other, true, 'other-list');
    expect(other.view.scrollTop).toBe(0);
    unmount();

    const layout = createLayout(rowKeys(20));
    mount(memory, layout);
    expect(layout.view.scrollTop).toBe(300);
  });

  it('saves anchors on Activity hide cleanup and resets restore state for the subsequent reveal', () => {
    const memory: ScrollAnchorMemory = new Map();
    const keys = rowKeys(20);
    const layout = createLayout(keys);

    function ActivityList({ mode }: { mode: 'visible' | 'hidden' }) {
      const scrollRef = useRef<HTMLElement>(layout.view);
      const contentRef = useRef<HTMLElement>(layout.content);
      useScrollAnchorMemory({
        memory,
        memoryKey: 'activity-list',
        scrollRef,
        contentRef,
        ready: true,
      });
      return React.createElement('div', { 'data-mode': mode });
    }

    const ActivityBoundary = Activity as React.ComponentType<{
      mode: 'visible' | 'hidden';
      children?: React.ReactNode;
    }>;
    const renderActivity = (mode: 'visible' | 'hidden') =>
      React.createElement(ActivityBoundary, { mode }, React.createElement(ActivityList, { mode }));

    act(() => {
      renderer = create(renderActivity('visible'));
    });
    layout.view.scrollTop = 320;
    const beforeHide = layout.offsetOf('row-10');

    act(() => {
      renderer?.update(renderActivity('hidden'));
    });
    expect(memory.get('activity-list')?.scrollTop).toBe(320);

    // Simulate WebKit resetting scrollTop to 0 under display: none while a new row arrives above.
    layout.view.scrollTop = 0;
    layout.setRows(['row-new', ...keys]);

    act(() => {
      renderer?.update(renderActivity('visible'));
    });
    expect(layout.offsetOf('row-10')).toBe(beforeHide);
  });

  it('resets progress.placed across repeated Activity hide/reveal cycles so a 2nd reveal tracks rows inserted while hidden', () => {
    const memory: ScrollAnchorMemory = new Map();
    const keys = rowKeys(20);
    const layout = createLayout(keys);
    const progress = { placed: false, left: false };

    function ActivityList({ mode }: { mode: 'visible' | 'hidden' }) {
      const scrollRef = useRef<HTMLElement>(layout.view);
      const contentRef = useRef<HTMLElement>(layout.content);
      useScrollAnchorMemory({
        memory,
        memoryKey: 'activity-progress-list',
        scrollRef,
        contentRef,
        ready: true,
        progress,
      });
      return React.createElement('div', { 'data-mode': mode });
    }

    const ActivityBoundary = Activity as React.ComponentType<{
      mode: 'visible' | 'hidden';
      children?: React.ReactNode;
    }>;
    const renderActivity = (mode: 'visible' | 'hidden') =>
      React.createElement(ActivityBoundary, { mode }, React.createElement(ActivityList, { mode }));

    // Initial visible mount + scroll to 320px (row-8 sits at top offset 0).
    act(() => {
      renderer = create(renderActivity('visible'));
    });
    layout.view.scrollTop = 320;
    const anchorOffset1 = layout.offsetOf('row-8');

    // 1st hide -> reveal cycle: restores 320px and marks progress.placed = true.
    act(() => {
      renderer?.update(renderActivity('hidden'));
    });
    expect(progress.placed).toBe(false);
    layout.view.scrollTop = 0;
    act(() => {
      renderer?.update(renderActivity('visible'));
    });
    expect(progress.placed).toBe(true);
    expect(layout.view.scrollTop).toBe(320);
    expect(layout.offsetOf('row-8')).toBe(anchorOffset1);

    // 2nd hide -> insert a 40px row above while hidden -> reveal must track anchored row (+40px = 360px).
    act(() => {
      renderer?.update(renderActivity('hidden'));
    });
    expect(progress.placed).toBe(false);
    expect(progress.left).toBe(false);
    layout.setRows(['row-inserted', ...keys]);
    // Simulate useCompactBlocks synchronously restoring raw pixel scrollTop=320 before anchor memory runs.
    layout.view.scrollTop = 320;

    act(() => {
      renderer?.update(renderActivity('visible'));
    });
    expect(layout.view.scrollTop).toBe(360);
    expect(layout.offsetOf('row-8')).toBe(anchorOffset1);
  });

  it('preserves a previously saved position when unmounting from a zero-height hidden element', () => {
    const memory: ScrollAnchorMemory = new Map([
      ['hidden-list', { scrollTop: 320, anchors: [{ key: 'row-8', offset: 0 }] }],
    ]);
    const layout = createLayout(rowKeys(20));
    const scrollRef = { current: layout.view };
    const contentRef = { current: layout.content };
    act(() => {
      renderer = create(
        React.createElement(AnchoredList, {
          memory,
          memoryKey: 'hidden-list',
          layout: { scrollRef, contentRef },
          ready: true,
        })
      );
    });
    // Simulate display: none / hidden element resetting rect height and scrollTop to 0 before cleanup.
    layout.view.scrollTop = 0;
    layout.view.getBoundingClientRect = () => toRect(0, 0);
    act(() => {
      renderer?.unmount();
    });
    expect(memory.get('hidden-list')).toEqual({
      scrollTop: 320,
      anchors: [{ key: 'row-8', offset: 0 }],
    });
  });
});
