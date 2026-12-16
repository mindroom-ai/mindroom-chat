// @vitest-environment jsdom
import { useCallback, useRef } from 'react';
import { act, cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi, type TestContext } from 'vitest';
import {
  HEADER_OUT_OF_PADDING,
  THREAD_HEADER_BOTTOM_GAP_ATTRIBUTE,
  TIMELINE_SELECTION_DRAG_ATTRIBUTE,
} from '../ui/styles/threadHeaderInset';
import { mergeSelectionIntoRange } from './timelineSelection';
import { useTimelineScrollLedgerController } from './timelineScrollLedgerController';
import { readVirtualizerHoldOffset } from './virtualizerPort';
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
  const event = new PointerEvent('pointerdown', {
    bubbles: true,
    shiftKey,
    button: 0,
    pointerType: 'mouse',
    pointerId: 1,
  });
  node.dispatchEvent(event);
};
const pointermove = (clientX: number, clientY: number) => {
  window.dispatchEvent(
    new PointerEvent('pointermove', { pointerType: 'mouse', buttons: 1, clientX, clientY })
  );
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

const mount = (thread = false, leading = thread ? ['load'] : [], canLoadOlder = false) => {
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
  const leadingOffset = leading.length;
  let keys = [...leading, ...original];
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
      pinThreadLeadingItem: thread && leadingOffset > 0,
      anchorSkipLeading: leadingOffset,
      minSelectableIndex: leadingOffset,
      canLoadOlder,
    });
    ledger = controller;
    useThreadAutoPaginateBack({
      scrollElement: scroll,
      virtualizerRef: useRef(controller.virtualizer),
      threadId: thread ? 'thread' : undefined,
      paginatingBack: false,
      showLoadOlder: true,
      hasUserScrollIntent: true,
      readerTookOver: () => true,
      allowShortWheel: false,
      leadingOffset,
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
    scroll,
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
      keys = [...leading, ...added, ...original];
      rerender(<Timeline rows={keys} />);
    },
    getLedger,
    paginateBack,
  };
};

it.each([false, true])(
  'retains only the editor row across scroll and prepend (thread: %s)',
  (thread) => {
    const { getLedger, prepend, scrollTo, tile } = mount(thread);
    const editorRow = tile('row-2');
    expect(editorRow).not.toBeNull();
    let release!: () => void;
    act(() => {
      release = getLedger().retainRow('row-2');
    });
    act(() => scrollTo(120));
    expect(tile('row-1')).toBeNull();
    expect(tile('row-2')).toBe(editorRow);
    prepend();
    expect(tile('row-2')).toBe(editorRow);
    const index = thread ? 53 : 52;
    expect(getLedger().getPinnedSelectionRange()).toEqual({ start: index, end: index + 1 });
    act(release);
    expect(tile('row-2')).toBeNull();
    expect(getLedger().getPinnedSelectionRange()).toBeUndefined();
  }
);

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
    scrollTo(above ? 32 : 126);
  });
  const bounds = getLedger().getPinnedSelectionRange();
  expect(bounds).toEqual(above ? { start: 24, end: 142 } : { start: 2, end: 140 });
  const crossed = selection().toString();
  expect(crossed).toContain('row-70');
  act(() => {
    window.dispatchEvent(new Event('pointerup'));
  });
  expect(selection().anchorNode).toBe(anchor);
  expect(selection().focusNode).toBe(tile(above ? 'row-23' : 'row-139'));
  const selected = selection().toString();
  expect(selected).toBe(above ? crossed.replace(/^nerload/, '') : crossed.replace(/com$/, ''));

  act(() => scrollTo(above ? 0 : 156));
  expect(tile(above ? 'row-0' : 'row-159')).not.toBeNull(); // Now visible, but not selected.
  expect(tile(above ? 'row-18' : 'row-142')).toBeNull(); // No bridge to the new window.
  expect(getLedger().getPinnedSelectionRange()).toEqual(bounds);
  expect(selection().toString()).toBe(selected);

  act(() => {
    selection().collapse(focus, 0);
    notifySelection();
  });
  expect(tile(startKey)).toBeNull();
});

it.each([false, true])(
  'keeps the sticky banner in the selection only at the true top (canLoadOlder: %s)',
  (canLoadOlder) => {
    const { text, tile, banner, scrollTo, prepend, getLedger } = mount(
      true,
      canLoadOlder ? ['load'] : [],
      canLoadOlder
    );
    const anchor = text('row-2');
    const focus = banner().firstChild!;
    act(() => {
      pointerdown(anchor);
      selection().setBaseAndExtent(anchor, 2, focus, 0);
      window.dispatchEvent(new Event('pointerup'));
    });
    const selected = `${canLoadOlder ? '' : 'banner'}row-0row-1ro`;
    const start = canLoadOlder ? 1 : 0;
    const expectedFocus = canLoadOlder ? tile('row-0') : focus;
    expect(selection().focusNode).toBe(expectedFocus);
    expect(selection().toString()).toBe(selected);
    expect(getLedger().getPinnedSelectionRange()).toEqual({ start, end: start + 3 });

    act(() => scrollTo(140));
    expect(tile('row-70')).toBeNull();
    expect(selection().anchorNode).toBe(anchor);
    expect(selection().focusNode).toBe(expectedFocus);
    expect(selection().toString()).toBe(selected);

    if (canLoadOlder) {
      prepend();
      act(() => scrollTo(0));
      expect(tile('prepended-0')).not.toBeNull();
      expect(tile('prepended-25')).toBeNull();
      expect(selection().toString()).toBe(selected);
    }
  }
);

it('keeps the room intro selected on release, then preserves the messages when it unmounts', () => {
  const { text, tile, scrollTo, getLedger } = mount(false, ['room intro']);
  act(() => scrollTo(100));
  const anchor = text('row-100');
  act(() => {
    pointerdown(anchor);
    selection().collapse(anchor, 2);
    scrollTo(0);
  });
  expect(tile('room intro')?.getAttribute('data-index')).toBe('0');
  const focus = text('room intro');
  act(() => {
    selection().extend(focus, 0);
    window.dispatchEvent(new Event('pointerup'));
  });
  expect(selection().anchorNode).toBe(anchor);
  expect(selection().focusNode).toBe(focus);
  const bounds = { start: 1, end: 102 };
  const selected = `${rowKeys('row', 100).join('')}ro`;
  expect(selection().toString()).toBe(`room intro${selected}`);
  expect(getLedger().getPinnedSelectionRange()).toEqual(bounds);

  act(() => scrollTo(150));
  expect(tile('room intro')).toBeNull();
  expect(tile('row-125')).toBeNull(); // No bridge to the new window.
  expect(selection().anchorNode).toBe(anchor);
  expect(selection().focusNode).toBe(tile('row-0'));
  expect(getLedger().getPinnedSelectionRange()).toEqual(bounds);
  expect(selection().toString()).toBe(selected);
});

it('leaves an intro-only selection alone when it ends at the first message boundary', () => {
  const { text, tile, getLedger } = mount(false, ['room intro']);
  const first = tile('row-0')!;
  act(() => {
    pointerdown(first);
    selection().setBaseAndExtent(first, 0, text('room intro'), 5);
    window.dispatchEvent(new Event('pointerup'));
  });
  expect(selection().toString()).toBe('intro');
  expect(getLedger().getPinnedSelectionRange()).toBeUndefined();
});

it('stops bridging after a mouse move shows the primary button was released', () => {
  const { scroll, text, tile, scrollTo, getLedger } = mount(true, []);
  const anchor = text('row-2');
  act(() => {
    pointerdown(anchor);
    selection().setBaseAndExtent(anchor, 0, text('row-3'), 5);
    scrollTo(60);
  });
  expect(tile('row-30')).not.toBeNull();
  expect(scroll.hasAttribute(TIMELINE_SELECTION_DRAG_ATTRIBUTE)).toBe(true);
  act(() => {
    const move = new MouseEvent('pointermove', { buttons: 0 });
    Object.defineProperty(move, 'pointerType', { value: 'mouse' });
    window.dispatchEvent(move);
    scrollTo(140);
  });
  expect(tile('row-30')).toBeNull();
  expect(scroll.hasAttribute(TIMELINE_SELECTION_DRAG_ATTRIBUTE)).toBe(false);
  expect(getLedger().getPinnedSelectionRange()).toEqual({ start: 2, end: 4 });
});

it.each(['pointercancel', 'dragstart', 'blur', 'unmount'])(
  'ends the native padding override on %s',
  (end) => {
    const { scroll, text } = mount(true);
    act(() => pointerdown(text('row-2')));
    expect(scroll.hasAttribute(TIMELINE_SELECTION_DRAG_ATTRIBUTE)).toBe(true);
    if (end === 'unmount') cleanup();
    else
      act(() => {
        window.dispatchEvent(new Event(end));
      });
    expect(scroll.hasAttribute(TIMELINE_SELECTION_DRAG_ATTRIBUTE)).toBe(false);
  }
);

it.each(['banner', 'composer'] as const)(
  'releasing on the %s does not select distant unmounted rows',
  (overlay) => {
    const { text, tile, banner, composer, scrollTo, getLedger } = mount(true);
    const above = overlay === 'banner';
    act(() => scrollTo(above ? 140 : 32));
    const edge = above ? 'row-0' : 'row-159';
    const gap = above ? 'row-50' : 'row-90';
    expect(tile(edge)).toBeNull();
    expect(tile(gap)).toBeNull();

    const anchor = text(above ? 'row-140' : 'row-32');
    const focus = (above ? banner() : composer()).firstChild!;
    act(() => pointerdown(anchor));
    selection().setBaseAndExtent(anchor, 2, focus, 3);
    act(() => notifySelection());
    const bounds = getLedger().getPinnedSelectionRange();
    act(() => {
      window.dispatchEvent(new Event('pointerup'));
    });
    expect(getLedger().getPinnedSelectionRange()).toEqual(bounds);
    const selected = selection().toString();
    expect(selected).toContain(above ? 'row-139' : 'row-33');
    expect(tile(edge)).toBeNull();

    act(() => scrollTo(above ? 0 : 157));
    expect(tile(edge)).not.toBeNull();
    expect(tile(gap)).toBeNull();
    expect(getLedger().getPinnedSelectionRange()).toEqual(bounds);
    expect(selection().toString()).toBe(selected);
    expect(selected).not.toContain(edge);
  }
);

it.each([true, false])(
  'clamps a passive range with its anchor outside the list (above: %s)',
  (above) => {
    const { text, tile, banner, composer, scrollTo, getLedger } = mount();
    const anchor = (above ? banner() : composer()).firstChild!;
    act(() => {
      selection().setBaseAndExtent(anchor, 1, anchor, 3);
      scrollTo(80);
    });
    expect(selection().anchorNode).toBe(anchor);
    expect(selection().focusNode).toBe(anchor);
    expect(selection().anchorOffset).toBe(1);
    expect(selection().focusOffset).toBe(3);

    const focus = text('row-80');
    selection().setBaseAndExtent(anchor, 3, focus, 2);
    const crossed = selection().toString();
    const bounds = getLedger().getPinnedSelectionRange();
    expect(selection().anchorNode).toBe(anchor);
    act(() => scrollTo(above ? 0 : 156)); // No pointerup or selectionchange before scroll.
    expect(selection().anchorNode).toBe(tile(above ? 'row-70' : 'row-93'));
    expect(selection().focusNode).toBe(focus);
    expect(getLedger().getPinnedSelectionRange()).toEqual(bounds);
    expect(selection().toString()).toBe(above ? crossed.slice(3) : crossed.slice(0, -3));
  }
);

it.for(['expanded banner', 'collapsed banner', 'composer'] as const)(
  'only assists a held selection over the %s',
  (edge, { onTestFinished }) => {
    vi.useFakeTimers({ toFake: ['requestAnimationFrame', 'cancelAnimationFrame'] });
    onTestFinished(() => {
      vi.useRealTimers();
      Reflect.deleteProperty(document, 'elementFromPoint');
    });
    const top = edge !== 'composer';
    const { scroll, list, text, scrollTo, banner, composer } = mount(top);
    scroll.style.scrollPaddingTop = '100px';
    scroll.setAttribute(THREAD_HEADER_BOTTOM_GAP_ATTRIBUTE, '32');
    scroll.style.scrollPaddingBottom = '80px';
    scroll.getBoundingClientRect = () => new DOMRect(0, 0, 600, 400);
    list().getBoundingClientRect = () => new DOMRect(0, -500, 600, 16000);
    const [boundary, direction] = top ? [68, -1] : [352, 1];
    const overlay = top ? banner() : composer();
    Object.assign(document, {
      elementFromPoint: (x: number, y: number) =>
        x >= 90 && (y - boundary) * direction > 0 ? overlay : text('row-5').parentElement,
    });
    act(() => {
      scrollTo(5);
      pointerdown(text('row-5'));
      // Simulate the computed padding during a drag; the assist still uses the overlay geometry.
      if (edge === 'collapsed banner') {
        const parent = scroll.parentElement!;
        parent.style.setProperty('--room-thread-header-height', '100px');
        onTestFinished(() => {
          parent.style.removeProperty('--room-thread-header-height');
        });
        scroll.style.scrollPaddingTop = '0px';
        scroll.style.setProperty(HEADER_OUT_OF_PADDING, '1');
      } else if (top) scroll.style.scrollPaddingTop = '68px';
      else {
        scroll.style.setProperty('--room-footer-height', '80px');
        scroll.style.scrollPaddingBottom = '48px';
      }
      selection().setBaseAndExtent(text('row-5'), 0, text('row-5'), 3);
    });
    const moveTo = (x: number, y: number) => {
      act(() => {
        pointermove(x, y);
        vi.advanceTimersToNextFrame();
      });
    };
    moveTo(90, boundary - direction); // A sideways drag on the 1 px visible sliver.
    expect(scroll.scrollTop).toBe(500);
    moveTo(30, top ? boundary + 4 * direction : 324); // Still over text alongside the overlay.
    expect(scroll.scrollTop).toBe(500);
    const penetration = top ? 4 : 1; // Enter the composer by just one pixel.
    const firstStep = penetration * direction * 0.75;
    moveTo(90, boundary + penetration * direction);
    expect(scroll.scrollTop).toBe(500 + firstStep);
    moveTo(90, boundary - direction);
    act(() => {
      vi.advanceTimersToNextFrame();
    });
    expect(scroll.scrollTop).toBe(500 + firstStep);
  }
);

const checkHeldEdgeDragPrepend = (
  timing: 'immediate' | 'paused',
  { onTestFinished }: TestContext
) => {
  vi.useFakeTimers({
    toFake: ['requestAnimationFrame', 'cancelAnimationFrame', 'setTimeout', 'clearTimeout'],
  });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const { scroll, list, text, scrollTo, prepend, paginateBack, getLedger } = mount(true);
  const { virtualizer } = getLedger();
  scroll.style.scrollPaddingTop = '100px';
  scroll.getBoundingClientRect = () => new DOMRect(0, 0, 600, 400);
  list().getBoundingClientRect = () => new DOMRect(0, -scroll.scrollTop, 600, scroll.scrollHeight);
  const hit = (_x: number, y: number) => {
    if (y < 100) return scroll.querySelector('[data-banner]');
    const index = Math.floor((scroll.scrollTop + y) / 100);
    return list().querySelector(`[data-index="${index}"] span`);
  };
  Object.assign(document, {
    elementFromPoint: hit,
    caretRangeFromPoint: (x: number, y: number) => {
      const node = hit(x, y)?.firstChild;
      if (!node) return null;
      const range = document.createRange();
      range.setStart(node, 0);
      return range;
    },
  });
  onTestFinished(() => {
    Reflect.deleteProperty(document, 'elementFromPoint');
    Reflect.deleteProperty(document, 'caretRangeFromPoint');
  });

  const frame = () =>
    act(() => {
      const before = scroll.scrollTop;
      vi.advanceTimersToNextFrame();
      if (scroll.scrollTop !== before) scroll.dispatchEvent(new Event('scroll'));
    });
  const anchor = text('row-2');
  act(() => {
    scrollTo(3);
    paginateBack.mockClear();
    pointerdown(anchor);
    selection().setBaseAndExtent(anchor, 2, text('row-1'), 1);
    pointermove(30, 76);
    scrollTo(1.12);
    expect(virtualizer.scrollDirection).toBe('backward');
    expect(virtualizer.itemSizeCache.has('row-0')).toBe(false);
    virtualizer.resizeItem(1, 0); // A cold row above the fold shrinks during the upward drag.
    expect(virtualizer.itemSizeCache.get('row-0')).toBe(0);
    expect(readVirtualizerHoldOffset(virtualizer)).toBe(0);
    expect(scroll.scrollTop).toBeCloseTo(12);
  });
  frame();
  expect(scroll.scrollTop).toBe(0);
  expect(paginateBack).toHaveBeenCalled();
  frame(); // Finish extending into the current first row, then wait for the next page.
  expect(selection().focusNode).toBe(text('row-0'));
  if (timing === 'paused') {
    // The raw-offset sampler can still be waiting for scroll quiet, unrelated to selection.
    act(() => {
      vi.advanceTimersByTime(150);
    });
    expect(vi.getTimerCount()).toBe(0);
    frame();
    expect(vi.getTimerCount()).toBe(0);
  } else {
    expect(virtualizer.isScrolling).toBe(true);
  }

  prepend();
  expect(readVirtualizerHoldOffset(virtualizer)).toBe(0);
  const restored = scroll.scrollTop;
  expect(restored).toBeGreaterThan(0);
  // The next frame can also settle the timeline's prepend measurements.
  frame();
  expect(scroll.scrollTop).toBeLessThan(restored);
  frame();
  expect(selection().anchorNode).toBe(anchor);
  expect(selection().focusNode).toBe(text('prepended-49'));
  expect(selection().toString()).toContain('row-0');
  expect(selection().toString()).toContain('prepended-49');
};

it.for(['immediate', 'paused'] as const)(
  'extends a held edge drag after a cold measurement and %s prepend, without pointermove',
  checkHeldEdgeDragPrepend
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
