// @vitest-environment jsdom
import { useCallback, useRef } from 'react';
import { act, cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mergeSelectionIntoRange } from './timelineSelection';
import { useTimelineScrollLedgerController } from './timelineScrollLedgerController';
import { useThreadAutoPaginateBack } from './roomTimelinePaginationWindow';

const visible = { startIndex: 4, endIndex: 5 };
const base = [3, 4, 5, 6];

describe('mergeSelectionIntoRange', () => {
  it.each([
    { base, pinned: undefined, drag: false, min: 0, expected: base },
    { base, pinned: { start: 0, end: 1 }, drag: false, min: 0, expected: [0, ...base] },
    { base, pinned: { start: 0, end: 2 }, drag: true, min: 1, expected: [1, 2, ...base] },
    {
      base: [0, ...base],
      pinned: { start: 1, end: 2 },
      drag: true,
      min: 1,
      expected: [0, 1, 2, ...base],
    },
    { base, pinned: { start: 8, end: 9 }, drag: true, min: 0, expected: [...base, 7, 8] },
    { base, pinned: { start: 90, end: 92 }, drag: false, min: 0, expected: [...base, 90, 91] },
    {
      base: [6, 5, 4, 3, 3],
      pinned: { start: 5, end: 8 },
      drag: false,
      min: 0,
      expected: [...base, 7],
    },
  ])(
    'merges $pinned with drag=$drag, min=$min and base=$base',
    ({ base: indexes, pinned, drag, min, expected }) => {
      expect(mergeSelectionIntoRange(indexes, visible, pinned, drag, min)).toEqual(expected);
    }
  );
});

const rowKeys = (prefix: string, count: number) =>
  Array.from({ length: count }, (_, index) => `${prefix}-${index}`);
const pointerdown = (node: Node, shiftKey = false) => {
  const event = new MouseEvent('pointerdown', { bubbles: true, shiftKey, button: 0 });
  Object.defineProperty(event, 'pointerType', { value: 'mouse' });
  node.dispatchEvent(event);
};
const notifySelection = () => {
  document.dispatchEvent(new Event('selectionchange'));
};
const selection = () => document.getSelection()!;

afterEach(() => {
  cleanup();
  selection().removeAllRanges();
  document.body.replaceChildren();
});

const mount = (thread = false) => {
  const scroll = document.createElement('div');
  Object.defineProperties(scroll, {
    offsetWidth: { value: 600 },
    offsetHeight: { value: 400 },
    clientHeight: { value: 400 },
    scrollHeight: { get: () => keys.length * 100 },
  });
  document.body.append(scroll);
  const paginateBack = vi.fn(async () => undefined);
  const getScrollElement = () => scroll;
  const original = rowKeys('row', 160);
  let keys = thread ? ['load', ...original] : original;
  let ledger: ReturnType<typeof useTimelineScrollLedgerController> | undefined;
  const getLedger = () => ledger!;
  scroll.scrollTo = (options?: ScrollToOptions | number) => {
    if (typeof options === 'object') scroll.scrollTop = options.top ?? scroll.scrollTop;
  };
  function Timeline({ rows }: { rows: string[] }) {
    const getItemKey = useCallback((index: number) => rows[index]!, [rows]);
    const controller = useTimelineScrollLedgerController({
      estimateSize: () => 100,
      getItemKey,
      getScrollElement,
      itemCount: rows.length,
      roomId: 'room',
      threadId: thread ? 'thread' : undefined,
      pinThreadLeadingItem: thread,
      anchorSkipLeading: thread ? 1 : 0,
    });
    ledger = controller;
    useThreadAutoPaginateBack({
      scrollElement: scroll,
      virtualizerRef: useRef(controller.virtualizer),
      threadId: thread ? 'thread' : undefined,
      paginatingBack: false,
      showLoadOlder: true,
      hasUserScrollIntent: true,
      leadingOffset: thread ? 1 : 0,
      paginateBack,
    });
    return (
      <>
        <div data-banner="">banner</div>
        <div ref={controller.virtualInnerRef} data-list="">
          {controller.virtualizer.getVirtualItems().map(({ index, key }) => (
            <div data-index={index} data-key={key} key={key}>
              <span>{key}</span>
            </div>
          ))}
        </div>
        <div data-slate-editor="">composer</div>
      </>
    );
  }
  const { rerender } = render(<Timeline rows={keys} />, { container: scroll });
  return {
    scrollTo: (index: number) => {
      scroll.scrollTop = index * 100;
      scroll.dispatchEvent(new Event('scroll'));
    },
    tile: (key: string) => scroll.querySelector(`[data-key="${key}"]`),
    text: (key: string) => scroll.querySelector(`[data-key="${key}"] span`)!.firstChild!,
    list: () => scroll.querySelector('[data-list]')!,
    banner: () => scroll.querySelector('[data-banner]')!,
    composer: () => scroll.querySelector('[data-slate-editor]')!,
    prepend: () => {
      const added = rowKeys('prepended', 50);
      keys = thread ? ['load', ...added, ...original] : [...added, ...original];
      rerender(<Timeline rows={keys} />);
    },
    getLedger,
    paginateBack,
  };
};

it('keeps native DOM endpoints by key across a 50-row prepend and ignores them for thread back-pagination', () => {
  const { text, tile, scrollTo, prepend, getLedger, paginateBack } = mount(true);
  const anchor = text('row-1');
  const focus = text('row-3');
  act(() => {
    selection().setBaseAndExtent(anchor, 0, focus, 5);
    notifySelection();
  });
  const selected = selection().toString();
  paginateBack.mockClear();
  act(() => scrollTo(140));
  act(() => scrollTo(141)); // The pinned row is now the first mounted event at both offsets.
  expect(paginateBack).not.toHaveBeenCalled();
  expect(tile('row-2')).not.toBeNull();
  expect(tile('row-70')).toBeNull();
  expect(selection().toString()).toBe(selected);
  prepend();
  expect(tile('row-1')?.getAttribute('data-index')).toBe('52');
  expect(selection().anchorNode).toBe(anchor);
  expect(selection().focusNode).toBe(focus);
  expect(getLedger().getPinnedSelectionRange()).toEqual({ start: 52, end: 55 });
  act(() => scrollTo(2));
  act(() => scrollTo(3));
  expect(paginateBack).toHaveBeenCalled();
});

it.each([false, true])(
  'preserves a caret through a fast scroll and Shift-click (browser collapses: %s)',
  (collapses) => {
    const { text, tile, scrollTo, getLedger } = mount();
    const anchor = text('row-2');
    act(() => {
      selection().collapse(anchor, 1);
      scrollTo(90); // No selectionchange yet.
    });
    expect(selection().anchorNode).toBe(anchor);
    expect(tile('row-45')).toBeNull();
    const focus = text('row-90');
    act(() => pointerdown(focus, true));
    expect(tile('row-45')).not.toBeNull(); // Bridged before the browser handles Shift+click.
    act(() => {
      if (collapses) selection().collapse(focus, 4);
      else selection().extend(focus, 4);
      window.dispatchEvent(new Event('pointerup'));
      scrollTo(140);
    });
    expect(selection().focusNode).toBe(focus);
    expect(getLedger().getPinnedSelectionRange()).toEqual({ start: 2, end: 91 });
    expect(tile('row-45')).not.toBeNull();
    expect(tile('row-110')).toBeNull();
  }
);

it.each([false, true])(
  'does not bridge to a distant selection on an ordinary press (collapsed: %s)',
  (collapsed) => {
    const { text, tile, scrollTo } = mount();
    const previous = text('row-2');
    act(() => {
      selection().setBaseAndExtent(previous, 0, previous, collapsed ? 0 : 5);
      notifySelection();
      scrollTo(140);
    });
    expect(tile('row-70')).toBeNull();

    // At pointerdown the browser hasn't changed its selection. A control could preserve it
    // for the entire press; neither case should mount a bridge between the two rows.
    const pressed = text('row-140');
    act(() => pointerdown(pressed));
    expect(tile('row-70')).toBeNull();
    expect(selection().anchorNode).toBe(previous);
    act(() => {
      window.dispatchEvent(new Event('pointerup'));
    });
    expect(selection().anchorNode).toBe(previous);

    // Once the browser establishes the new anchor, a fast scroll can bridge the new drag
    // without waiting for selectionchange.
    act(() => {
      pointerdown(pressed);
      selection().collapse(pressed, 0);
      scrollTo(90);
    });
    expect(tile('row-115')).not.toBeNull();
    expect(tile('row-2')).toBeNull();
  }
);

it.each([true, false])('keeps rows selected on release outside the list (above: %s)', (above) => {
  const { text, tile, banner, composer, scrollTo, getLedger } = mount(above);
  act(() => scrollTo(above ? 140 : 0));
  const startKey = above ? 'row-140' : 'row-2';
  const anchor = text(startKey);
  const focus = (above ? banner() : composer()).firstChild!;
  act(() => {
    pointerdown(anchor);
    selection().setBaseAndExtent(anchor, 2, focus, 3);
    scrollTo(above ? 0 : 156);
  });
  const selected = selection().toString();
  expect(selected).toContain('row-70');
  act(() => {
    window.dispatchEvent(new Event('pointerup'));
  });
  expect(getLedger().getPinnedSelectionRange()).toEqual(
    above ? { start: 1, end: 142 } : { start: 2, end: 160 }
  );
  expect(selection().anchorNode).toBe(anchor);
  expect(selection().focusNode).toBe(focus);
  expect(selection().toString()).toBe(selected);

  act(() => {
    selection().collapse(focus, 0);
    notifySelection();
  });
  expect(tile(startKey)).toBeNull();
});

it.each(['banner', 'composer'] as const)(
  'releasing on the %s does not select distant unmounted rows',
  (overlay) => {
    const { text, tile, banner, composer, scrollTo } = mount(true);
    const above = overlay === 'banner';
    act(() => scrollTo(above ? 140 : 0));
    const distant = above ? ['row-0', 'row-50'] : ['row-50', 'row-159'];
    for (const key of distant) expect(tile(key)).toBeNull();

    const anchor = text(above ? 'row-140' : 'row-2');
    const focus = (above ? banner() : composer()).firstChild!;
    act(() => pointerdown(anchor));
    selection().setBaseAndExtent(anchor, 2, focus, 3);
    const selected = selection().toString();
    expect(selected).toContain(above ? 'row-139' : 'row-3');
    act(() => notifySelection());
    act(() => {
      window.dispatchEvent(new Event('pointerup'));
    });

    for (const key of distant) {
      expect(tile(key)).toBeNull();
      expect(selection().toString()).not.toContain(key);
    }
    expect(selection().toString()).toBe(selected);
  }
);

it.each([false, true])(
  'keeps the native text and direction when scrolling above list-level endpoints (backwards: %s)',
  (backwards) => {
    const { list, tile, scrollTo, getLedger } = mount();
    act(() => scrollTo(140));
    expect(tile('row-0')).toBeNull();
    const boundary = list();
    const first = boundary.children.item(1)!;
    const last = boundary.children.item(2)!;
    const { range, options } = getLedger().virtualizer;
    const { count, lanes, overscan, rangeExtractor } = options;
    let selected = '';
    act(() => {
      selection().setBaseAndExtent(boundary, backwards ? 3 : 1, boundary, backwards ? 1 : 3);
      selected = selection().toString();
      rangeExtractor({ ...range!, count, lanes, overscan });
      expect(selection().anchorNode).toBe(boundary);
      expect(selection().focusNode).toBe(boundary);
      scrollTo(0); // Fast scroll before selectionchange, inserting a disjoint window before the range.
    });
    expect(getLedger().virtualizer.options.rangeExtractor).toBe(rangeExtractor);
    expect(selected).toBe(first.textContent + last.textContent);
    expect(tile('row-0')).not.toBeNull();
    expect(selection().toString()).toBe(selected);
    expect((backwards ? last : first).contains(selection().anchorNode)).toBe(true);
    expect((backwards ? first : last).contains(selection().focusNode)).toBe(true);
  }
);

it('resolves boundary endpoints and only invalidates the cached range when the pinned keys change', () => {
  const { list, tile, text, scrollTo, composer, getLedger } = mount();
  const boundary = list();
  act(() => {
    selection().setBaseAndExtent(boundary, 1, boundary, 3); // rows 1 and 2
    notifySelection();
  });
  const extract = getLedger().virtualizer.options.rangeExtractor;
  act(() => {
    selection().setBaseAndExtent(text('row-1'), 1, text('row-2'), 3);
    notifySelection();
  });
  expect(getLedger().virtualizer.options.rangeExtractor).toBe(extract);
  act(() => scrollTo(90));
  expect(tile('row-1')).not.toBeNull();
  expect(tile('row-2')).not.toBeNull();
  expect(tile('row-3')).toBeNull();
  act(() => pointerdown(composer()));
  expect(tile('row-1')).not.toBeNull();
  act(() => {
    selection().collapse(composer().firstChild, 0);
    notifySelection();
  });
  expect(tile('row-1')).toBeNull();
  expect(tile('row-2')).toBeNull();
});
