import { createElement, useEffect, useReducer, useRef, useState } from 'react';
import {
  createBottomFollowOwner,
  requestBottomPin,
  type BottomFollowOwner,
  type ScrollToBottomState,
} from './bottomFollowOwner';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { describe, expect, it, vi } from 'vitest';
import { useRoomFocusScrollController } from './roomFocusScrollController';
import {
  useThreadBackPaginationController,
  type ThreadBackPaginationController,
} from './threadBackPaginationController';
import type { DirectLiveEndPinFollow } from './timelineScrollLedgerController';
import { useViewScopedFlag } from './roomTimelineViewScope';
import {
  useFlickStop,
  useInitialThreadReadingPlace,
  useReaderGestureNotification,
  useLatestPinAsked,
  useThreadOpenedAtLatest,
  useThreadReturnPlace,
  useTimelineRowJumps,
  type RoomRowsPlace,
} from './roomTimelineScroll';
import { useTimelineLiveEnd } from './timelineLiveEnd';

describe('initial thread reading place', () => {
  it.each(['permalink', 'latest'])('does not revive a saved position after %s', (action) => {
    const memory = { place: { eventId: '$scrolled-reply', offset: -30 } };
    let place: ReturnType<typeof useInitialThreadReadingPlace>[0];
    let discard: (() => void) | undefined;
    function Reader({ eventId, viewKey = 'thread' }: { eventId?: string; viewKey?: string }) {
      [place, discard] = useInitialThreadReadingPlace(viewKey, eventId, memory);
      return null;
    }
    let reader: ReactTestRenderer;
    act(() => {
      reader = create(createElement(Reader, {}));
    });
    expect(place).toBe(memory.place);
    if (action === 'permalink') {
      act(() => reader.update(createElement(Reader, { eventId: '$link' })));
    } else act(() => discard?.());
    expect(place).toBeUndefined();
    act(() => reader.update(createElement(Reader, {})));
    expect(place).toBeUndefined();
    act(() => reader.update(createElement(Reader, { eventId: '$another-link', viewKey: 'other' })));
    act(() => reader.update(createElement(Reader, { viewKey: 'other' })));
    expect(place).toBeUndefined();
    act(() => reader.unmount());
  });
});

/** A scroll area at its bottom: capture-before-bubble listeners and a recorded `scrollTo`. */
const fakeScroller = () => {
  const captureHandlers = new Map<string, Set<() => void>>();
  const bubbleHandlers = new Map<string, Set<() => void>>();
  const mapFor = (options?: boolean | AddEventListenerOptions) =>
    (typeof options === 'boolean' ? options : !!options?.capture)
      ? captureHandlers
      : bubbleHandlers;
  const element = {
    scrollHeight: 3000,
    clientHeight: 600,
    scrollTop: 2400,
    scrollTo: vi.fn(),
    addEventListener: (
      type: string,
      handler: () => void,
      options?: boolean | AddEventListenerOptions
    ) => {
      const map = mapFor(options);
      const forType = map.get(type) ?? new Set<() => void>();
      forType.add(handler);
      map.set(type, forType);
    },
    removeEventListener: (
      type: string,
      handler: () => void,
      options?: boolean | EventListenerOptions
    ) => {
      mapFor(options).get(type)?.delete(handler);
    },
  };
  const fire = (type: string) => {
    captureHandlers.get(type)?.forEach((handler) => handler());
    bubbleHandlers.get(type)?.forEach((handler) => handler());
  };
  return { element, fire };
};

type ThreadProps = {
  scroller: ReturnType<typeof fakeScroller>['element'];
  pins: { current: ScrollToBottomState };
  rows: number;
  bottomFollow: BottomFollowOwner;
  /** Whether a render shows the session's open as pending. */
  openPending: boolean;
  /** Whether the request that keeps the newest row in view takes over once the reader scrolls. */
  followsLatest?: boolean;
  /** Gets the session's request for the newest row (the viewport port's `requestLatestPin`). */
  onPort?: (requestLatestPin: () => void, back: ThreadBackPaginationController) => void;
  registerLiveEndPin?: Parameters<typeof useTimelineLiveEnd>[0]['registerLiveEndPin'];
};

const ignoreRowIndex = () => undefined;

/** The pieces of an open thread that decide its bottom pins, wired as the room timeline does. */
function OpenThread({
  scroller,
  pins,
  rows,
  bottomFollow,
  openPending,
  followsLatest = false,
  onPort,
  registerLiveEndPin,
}: ThreadProps) {
  const scrollRef = useRef(scroller as unknown as HTMLDivElement);
  const backController = useThreadBackPaginationController();
  const readerScrolledRef = useViewScopedFlag('!room|$thread');
  const [, rerender] = useReducer((value: number) => value + 1, 0);
  const opened = useThreadOpenedAtLatest('!room|$thread', openPending);
  // The session starts its open after the commit that shows the thread.
  const { startOpen, pinnedAtLatest } = opened;
  useEffect(() => startOpen(), [startOpen]);
  onPort?.(() => {
    if (backController.requestOpenBottomPin(pins)) pinnedAtLatest();
  }, backController);
  const onReaderGesture = useReaderGestureNotification({
    backController,
    readerScrolledRef,
    onFirstGesture: rerender,
  });
  useRoomFocusScrollController({
    alive: () => true,
    atBottomAnchorRef: { current: null },
    focusScrollResetToken: '!room',
    roomId: '!room',
    scrollRef,
    scrollToBottomRef: pins,
    scrollToElement: () => false,
    scrollToItem: () => false,
    setAtBottom: () => undefined,
    setFocusItem: () => undefined,
    isThreadOpenBottomPinSuppressed: backController.isOpenBottomPinSuppressed,
    requestThreadOpenBottomPin: () => backController.requestOpenBottomPin(pins),
    bottomFollow,
    threadEventsLength: rows,
    threadId: '$thread',
    threadLatestOpenPending: opened.latestOpenPending,
    threadOpenedAtLatest: opened.openedAtLatest,
    threadUserScrolled: readerScrolledRef.current.value,
    timelineAtLiveEnd: true,
  });
  useTimelineLiveEnd({
    surface: followsLatest && readerScrolledRef.current.value ? 'thread' : undefined,
    itemCount: rows,
    virtualizer: { scrollToIndex: ignoreRowIndex, cancelScroll: ignoreRowIndex },
    opensAtLatest: true,
    roomId: '!room',
    scrollElement: scroller as unknown as HTMLElement,
    scrollToBottomRef: pins,
    committedView: '!room|$thread|threaded',
    focusItem: undefined,
    onReaderGesture,
    bottomFollow,
    registerLiveEndPin,
  });
  return null;
}

/** A thread opened at its newest row, the opening done, the reader still at the bottom. */
const openAtLatest = (followsLatest = false) => {
  const { element, fire } = fakeScroller();
  const pins = { current: { count: 0, smooth: false } };
  const bottomFollow = createBottomFollowOwner(() => pins.current.count);
  let back!: ThreadBackPaginationController;
  let directFollow: DirectLiveEndPinFollow | undefined;
  const registerLiveEndPin = vi.fn((follow: DirectLiveEndPinFollow) => {
    directFollow = follow;
    return () => {
      directFollow = undefined;
    };
  });
  const render = (rows: number, openPending: boolean) =>
    createElement(OpenThread, {
      scroller: element,
      pins,
      rows,
      openPending,
      followsLatest,
      bottomFollow,
      registerLiveEndPin,
      onPort: (_pin, controller) => {
        back = controller;
      },
    });
  let renderer: ReactTestRenderer | undefined;
  act(() => {
    renderer = create(render(20, true));
  });
  if (!renderer) throw new Error('Expected a renderer');
  const shown = renderer;
  // The session started its open after the first commit; the next render shows it pending.
  act(() => {
    shown.update(render(20, true));
  });
  act(() => {
    shown.update(render(20, false));
  });
  expect(element.scrollTo).toHaveBeenCalled();
  element.scrollTo.mockClear();
  const showRows = (rows: number) =>
    act(() => {
      shown.update(render(rows, false));
    });
  // What the live row handling does for a row that arrives while the reader is at the bottom.
  const followNewRow = () => {
    pins.current.count += 1;
  };
  const writeDirect = vi.fn((target: number) => target);
  const probeDirect = () =>
    directFollow?.({
      scrollElement: element as unknown as HTMLDivElement,
      virtualInner: { style: { height: '3000px' } } as HTMLDivElement,
      measurements: [{ key: '$last', index: 19, lane: 0, start: 2900, end: 3100, size: 200 }],
      spacerHeight: 0,
      setSpacerHeight: () => undefined,
      writeScrollTop: writeDirect,
    });
  return {
    element,
    fire,
    pins,
    showRows,
    followNewRow,
    bottomFollow,
    back,
    probeDirect,
    writeDirect,
    registerLiveEndPin,
  };
};

describe('useThreadOpenedAtLatest', () => {
  it('pins the newest rows again when they grow after the pin, though no render showed the open pending', () => {
    // A switch to a thread the client holds: the open starts and ends before any render shows it
    // pending, and its one pin request comes when it completes.
    const { element } = fakeScroller();
    const pins = { current: { count: 0, smooth: false } };
    let requestLatestPin: () => void = () => undefined;
    const onPort = (request: () => void) => {
      requestLatestPin = request;
    };
    const bottomFollow = createBottomFollowOwner(() => pins.current.count);
    const render = () =>
      createElement(OpenThread, {
        scroller: element,
        pins,
        rows: 20,
        openPending: false,
        onPort,
        bottomFollow,
      });
    let renderer: ReactTestRenderer | undefined;
    act(() => {
      renderer = create(render());
    });
    if (!renderer) throw new Error('Expected a renderer');
    const shown = renderer;
    const commit = () =>
      act(() => {
        shown.update(render());
      });
    requestLatestPin();
    commit();
    expect(element.scrollTo).toHaveBeenLastCalledWith({ top: 2400, behavior: 'instant' });

    // The newest rows mount and measure taller than their estimates: the commit that renders the
    // measurement brings the bottom back, without another request.
    element.scrollTo.mockClear();
    element.scrollHeight = 3400;
    commit();
    expect(element.scrollTo).toHaveBeenLastCalledWith({ top: 2800, behavior: 'instant' });
  });
});

describe('useReaderGestureNotification in an open thread', () => {
  it.each(['opening', 'live edit'] as const)(
    'does not snap back after a pre-commit gesture cancels a pending %s pin',
    (kind) => {
      const thread = openAtLatest(true);
      // Establish the thread live-end surface, then allow a new opening request on the same owner.
      act(() => thread.fire('wheel'));
      thread.back.reset();
      if (kind === 'opening') expect(thread.back.requestOpenBottomPin(thread.pins)).toBe(true);
      else requestBottomPin(thread.pins, false, { followGrowth: true });
      expect(thread.probeDirect()).toBe(true);
      expect(thread.writeDirect).toHaveBeenCalledExactlyOnceWith(2400);
      thread.writeDirect.mockClear();

      act(() => thread.fire('pointerdown'));
      thread.element.scrollTop = 1800;
      expect(thread.probeDirect()).toBe(false);
      thread.showRows(21);
      expect(thread.element.scrollTo).not.toHaveBeenCalled();
      expect(thread.writeDirect).not.toHaveBeenCalled();
      expect(thread.bottomFollow.shouldApply(thread.pins.current.count)).toBe(false);
      expect(thread.registerLiveEndPin).toHaveBeenCalledTimes(1);
    }
  );

  it('does not re-pin for a late opening request after a gesture, but accepts a fresh opening after reset', () => {
    const thread = openAtLatest(true);
    expect(thread.back.requestOpenBottomPin(thread.pins)).toBe(true);
    const canceled = thread.pins.current.count;
    act(() => thread.fire('wheel'));
    thread.element.scrollTop = 1800;

    const acceptedLateOpen = thread.back.requestOpenBottomPin(thread.pins);
    thread.showRows(21);
    expect(thread.element.scrollTo).not.toHaveBeenCalled();
    expect(acceptedLateOpen).toBe(false);
    expect(thread.pins.current.count).toBe(canceled);

    thread.back.reset();
    expect(thread.bottomFollow.shouldApply(canceled)).toBe(false);
    thread.showRows(21);
    expect(thread.element.scrollTo).not.toHaveBeenCalled();
    expect(thread.back.requestOpenBottomPin(thread.pins)).toBe(true);
    thread.showRows(22);
    expect(thread.element.scrollTo).toHaveBeenLastCalledWith({ top: 2400, behavior: 'instant' });
  });

  it('drops a follow pin a row asked for when the reader touches before it is applied', () => {
    const thread = openAtLatest();

    thread.followNewRow();
    // The reader's finger lands before the commit that shows the new row.
    act(() => thread.fire('touchstart'));
    thread.showRows(21);

    expect(thread.element.scrollTo).not.toHaveBeenCalled();
  });

  it('drops a pin queued before a later gesture of a reader who already scrolled', () => {
    const thread = openAtLatest();
    act(() => thread.fire('touchstart'));
    thread.showRows(20);

    thread.followNewRow();
    act(() => thread.fire('wheel'));
    thread.showRows(21);

    expect(thread.element.scrollTo).not.toHaveBeenCalled();
  });

  it('still follows a row that asks after the gesture', () => {
    const thread = openAtLatest();
    act(() => thread.fire('touchstart'));
    thread.showRows(20);

    thread.followNewRow();
    thread.showRows(21);

    expect(thread.element.scrollTo).toHaveBeenCalledTimes(1);
    expect(thread.element.scrollTo).toHaveBeenCalledWith({ top: 2400, behavior: 'instant' });
  });
});

type RoomProps = {
  scroller: ReturnType<typeof fakeScroller>['element'];
  pins: { current: ScrollToBottomState };
  rows: number;
  scrollToIndex: (index: number) => void;
  /** The rows run newest first (the Threads view under a newest-first sort). */
  latestAtTop?: boolean;
};

/** The pieces of the room's Full view that decide its bottom pins, wired as the room timeline does. */
function RoomRows({ scroller, pins, rows, scrollToIndex, latestAtTop = false }: RoomProps) {
  const scrollRef = useRef(scroller as unknown as HTMLDivElement);
  const latestAtTopRef = useRef(latestAtTop);
  latestAtTopRef.current = latestAtTop;
  const readerScrolledRef = useViewScopedFlag('!room|');
  const [bottomFollow] = useState(() => createBottomFollowOwner(() => pins.current.count));
  const onReaderGesture = useReaderGestureNotification({
    readerScrolledRef,
    onFirstGesture: () => undefined,
  });
  useRoomFocusScrollController({
    alive: () => true,
    atBottomAnchorRef: { current: null },
    focusScrollResetToken: '!room',
    latestAtTopRef,
    bottomFollow,
    roomId: '!room',
    scrollRef,
    scrollToBottomRef: pins,
    scrollToElement: () => false,
    scrollToItem: () => false,
    setAtBottom: () => undefined,
    setFocusItem: () => undefined,
    timelineAtLiveEnd: true,
  });
  useTimelineLiveEnd({
    bottomFollow,
    surface: 'room',
    itemCount: rows,
    virtualizer: { scrollToIndex, cancelScroll: () => undefined },
    opensAtLatest: true,
    latestAtTop,
    roomId: '!room',
    scrollElement: scroller as unknown as HTMLElement,
    scrollToBottomRef: pins,
    committedView: '!room||classic',
    focusItem: undefined,
    onReaderGesture,
  });
  return null;
}

/** A room opened at its newest row, the reader still at the bottom. */
const roomAtLatest = () => {
  const { element, fire } = fakeScroller();
  const pins = { current: { count: 0, smooth: false } };
  const scrollToIndex = vi.fn();
  let renderer: ReactTestRenderer | undefined;
  act(() => {
    renderer = create(
      createElement(RoomRows, { scroller: element, pins, rows: 20, scrollToIndex })
    );
  });
  if (!renderer) throw new Error('Expected a renderer');
  const shown = renderer;
  expect(scrollToIndex).toHaveBeenCalledWith(19, { align: 'end' });
  scrollToIndex.mockClear();
  element.scrollTo.mockClear();
  const showRows = (rows: number) =>
    act(() => {
      shown.update(createElement(RoomRows, { scroller: element, pins, rows, scrollToIndex }));
    });
  // What the live row handling does for a row that arrives while the reader is at the bottom.
  const followNewRow = () => {
    pins.current.count += 1;
    pins.current.smooth = true;
  };
  // The reader drags the scrollbar or a flick coasts on: a scroll up with no touch or wheel event.
  const scrollUp = (px: number) => {
    element.scrollTop -= px;
    act(() => fire('scroll'));
  };
  /** Whether anything moved the reader to the bottom: the room's own pin or the shared one. */
  const pinned = () => scrollToIndex.mock.calls.length + element.scrollTo.mock.calls.length;
  return { fire, showRows, followNewRow, scrollUp, pinned, scrollToIndex, element };
};

describe('useReaderGestureNotification in the room rows', () => {
  it('drops a follow pin a row asked for when the reader scrolls up before it is applied', () => {
    const room = roomAtLatest();

    room.followNewRow();
    // A scroll up that leaves more rows below, before the commit that shows the new row.
    room.scrollUp(80);
    room.showRows(21);
    room.showRows(21);

    expect(room.pinned()).toBe(0);
  });

  it('drops a follow pin when the reader touches before it is applied', () => {
    const room = roomAtLatest();

    room.followNewRow();
    act(() => room.fire('touchstart'));
    room.showRows(21);

    expect(room.pinned()).toBe(0);
  });

  it('still follows a row that asks after the gesture', () => {
    const room = roomAtLatest();
    act(() => room.fire('touchstart'));
    room.showRows(20);

    room.followNewRow();
    room.showRows(21);

    expect(room.scrollToIndex).toHaveBeenCalledWith(20, { align: 'end' });
    expect(room.element.scrollTo).toHaveBeenCalledWith({ top: 2400, behavior: 'smooth' });
  });
});

describe('useTimelineLiveEnd and the virtual list', () => {
  /**
   * The room's rows at their newest row, with a virtual list that keeps the scroll it was last
   * asked for (virtual-core's `scrollState`) until it lands there.
   */
  const pinnedList = (pendingListShrinkPx?: () => number) => {
    const { element, fire } = fakeScroller();
    const list = {
      scrollState: null as { index: number } | null,
      scrollToIndex: (index: number) => {
        list.scrollState = { index };
      },
      cancelScroll: () => {
        list.scrollState = null;
      },
    };
    const scrollToBottomRef = { current: { count: 0, smooth: false } };
    const bottomFollow = createBottomFollowOwner(() => scrollToBottomRef.current.count);
    function Pin() {
      useTimelineLiveEnd({
        surface: 'room',
        itemCount: 20,
        virtualizer: list,
        opensAtLatest: true,
        roomId: '!room',
        scrollElement: element as unknown as HTMLElement,
        scrollToBottomRef,
        bottomFollow,
        committedView: '!room||classic',
        focusItem: undefined,
        onReaderGesture: () => undefined,
        pendingListShrinkPx,
      });
      return null;
    }
    act(() => {
      create(createElement(Pin));
    });
    expect(list.scrollState).toEqual({ index: 19 });
    return { element, fire, list };
  };

  it("ends the list's scroll to the newest row at the reader's wheel, touch, pointer or key", () => {
    (['wheel', 'touchstart', 'pointerdown', 'keydown'] as const).forEach((gesture) => {
      const room = pinnedList();
      act(() => room.fire(gesture));
      expect(room.list.scrollState).toBeNull();
    });
  });

  it('ends it when the reader drags the scrollbar up', () => {
    const room = pinnedList();
    room.element.scrollTop -= 200;
    act(() => room.fire('scroll'));
    expect(room.list.scrollState).toBeNull();
  });

  it('keeps it when rows that shrank move the position up before the list renders its end', () => {
    // A narrower panel closes: the rows near the end shrink by 220 px, the timeline's correction
    // keeps the end in place, and the list still holds their room until React renders it.
    let shrinkNotRendered = 0;
    const room = pinnedList(() => shrinkNotRendered);
    shrinkNotRendered = 220;
    room.element.scrollTop -= 220;
    act(() => room.fire('scroll'));
    expect(room.list.scrollState).toEqual({ index: 19 });

    // React renders the list at its new height, which fires no scroll; the reader's own scroll
    // up from there still ends it.
    room.element.scrollHeight -= 220;
    shrinkNotRendered = 0;
    room.element.scrollTop -= 200;
    act(() => room.fire('scroll'));
    expect(room.list.scrollState).toBeNull();
  });

  it('keeps it when the scroll area grows and the browser moves the position up as much', () => {
    // A phone held sideways with its keyboard up: Safari widens the band above the keyboard by
    // 28 px while the rows measure again at the new width. The browser keeps the position inside
    // the taller area by moving it up 28 px, and by that scroll event the rows have grown 258 px.
    const room = pinnedList();
    room.element.clientHeight += 28;
    room.element.scrollTop -= 28;
    room.element.scrollHeight += 258;
    act(() => room.fire('scroll'));
    expect(room.list.scrollState).toEqual({ index: 19 });

    // A scroll up from there moves the view's lower edge: the reader's.
    room.element.scrollTop -= 200;
    act(() => room.fire('scroll'));
    expect(room.list.scrollState).toBeNull();
  });

  it('leaves a reader the correction moved alone in a commit that holds the height of rows that shrank', () => {
    // A row above the reader shrinks by 22 px: the correction moves the reader up with the end
    // the list will have, and the commit before the paint keeps the list's old height. A pin to
    // the end it has there would open a 22 px band under the newest row for that frame.
    let shrinkNotRendered = 0;
    let listHeightHeld = false;
    const pins: number[] = [];
    const { element } = fakeScroller();
    const list = {
      scrollToIndex: (index: number) => pins.push(index),
      cancelScroll: () => undefined,
    };
    const scrollToBottomRef = { current: { count: 0, smooth: false } };
    const bottomFollow = createBottomFollowOwner(() => scrollToBottomRef.current.count);
    function Pin() {
      useTimelineLiveEnd({
        surface: 'room',
        itemCount: 20,
        virtualizer: list,
        opensAtLatest: true,
        roomId: '!room',
        scrollElement: element as unknown as HTMLElement,
        scrollToBottomRef,
        bottomFollow,
        committedView: '!room||classic',
        focusItem: undefined,
        onReaderGesture: () => undefined,
        pendingListShrinkPx: () => shrinkNotRendered,
        listHeightHeld,
      });
      return null;
    }
    let root: ReactTestRenderer | undefined;
    act(() => {
      root = create(createElement(Pin));
    });
    expect(pins).toEqual([19]);
    // A reader the held end has not reached yet (the room opens, a jump) is brought there.
    shrinkNotRendered = 22;
    listHeightHeld = true;
    act(() => root?.update(createElement(Pin)));
    expect(pins).toEqual([19, 19]);
    element.scrollTop -= 22;
    act(() => root?.update(createElement(Pin)));
    expect(pins).toEqual([19, 19]);
    // The next commit renders the list at its new height and pins again.
    shrinkNotRendered = 0;
    listHeightHeld = false;
    element.scrollHeight -= 22;
    act(() => root?.update(createElement(Pin)));
    expect(pins).toEqual([19, 19, 19]);
    // Room the list reads as held in a commit that holds nothing does not stop the pin.
    shrinkNotRendered = 22;
    element.scrollTop -= 22;
    act(() => root?.update(createElement(Pin)));
    expect(pins).toEqual([19, 19, 19, 19]);
  });

  it('never counts less than no room below when the list has rendered the shrink', () => {
    // macOS Chromium: React has rendered the list 120 px shorter, but its rows still measure a
    // 120 px shrink for a scroll event; the next correction then moves the position up by 120.
    let shrinkNotRendered = 120;
    const room = pinnedList(() => shrinkNotRendered);
    act(() => room.fire('scroll'));
    shrinkNotRendered = 0;
    room.element.scrollTop -= 120;
    room.element.scrollHeight -= 120;
    act(() => room.fire('scroll'));
    expect(room.list.scrollState).toEqual({ index: 19 });
  });
});

describe('useTimelineLiveEnd in room rows that run newest first', () => {
  /** The Threads view under a newest-first sort, opened at its top. */
  const roomNewestFirst = () => {
    const { element, fire } = fakeScroller();
    element.scrollTop = 0;
    const pins = { current: { count: 0, smooth: false } };
    const scrollToIndex = vi.fn();
    let renderer: ReactTestRenderer | undefined;
    const props = {
      scroller: element,
      pins,
      scrollToIndex,
      latestAtTop: true,
    };
    act(() => {
      renderer = create(createElement(RoomRows, { ...props, rows: 20 }));
    });
    if (!renderer) throw new Error('Expected a renderer');
    const shown = renderer;
    const showRows = (rows: number) =>
      act(() => {
        shown.update(createElement(RoomRows, { ...props, rows }));
      });
    return { element, fire, pins, scrollToIndex, showRows };
  };

  it('opens at the top and keeps it while rows land there, until the reader scrolls down', () => {
    const room = roomNewestFirst();
    expect(room.element.scrollTo).toHaveBeenCalledWith({ top: 0 });
    room.element.scrollTo.mockClear();

    room.showRows(21);
    expect(room.element.scrollTo).toHaveBeenCalledWith({ top: 0 });
    expect(room.scrollToIndex).not.toHaveBeenCalled();

    // The scrollbar or a script takes the reader down, with no touch or wheel event.
    room.element.scrollTop = 120;
    act(() => room.fire('scroll'));
    room.element.scrollTo.mockClear();
    room.showRows(22);
    expect(room.element.scrollTo).not.toHaveBeenCalled();
  });

  it('follows a new row at the top, and Jump to Latest goes there', () => {
    const room = roomNewestFirst();
    act(() => room.fire('touchstart'));
    room.element.scrollTo.mockClear();

    room.pins.current = { count: room.pins.current.count + 1, smooth: true };
    room.showRows(21);

    expect(room.element.scrollTo).toHaveBeenCalledWith({ top: 0, behavior: 'smooth' });
    expect(room.scrollToIndex).not.toHaveBeenCalled();
  });
});

describe('useTimelineLiveEnd in an open thread the reader has scrolled', () => {
  /** The reader scrolled the thread and is back at its bottom. */
  const scrolledThread = () => {
    const thread = openAtLatest(true);
    act(() => thread.fire('wheel'));
    thread.showRows(20);
    return thread;
  };

  it('leaves the pins the thread opened with behind', () => {
    const thread = scrolledThread();

    thread.element.scrollHeight = 3200;
    thread.showRows(21);

    expect(thread.element.scrollTo).not.toHaveBeenCalled();
  });

  it('keeps the bottom after a send while the rows below grow, until the reader scrolls', () => {
    const thread = scrolledThread();

    // The reader sends at the bottom: the local echo arms follow and asks once.
    thread.bottomFollow.arm('own-send');
    thread.pins.current.count += 1;
    thread.pins.current.smooth = true;
    thread.showRows(21);
    expect(thread.element.scrollTo).toHaveBeenLastCalledWith({ top: 2400, behavior: 'instant' });

    // The timeline's next scroll write cut the smooth scroll short, and a reply streams in below
    // without asking again.
    thread.element.scrollTop = 2340;
    thread.element.scrollHeight = 3200;
    thread.element.scrollTo.mockClear();
    thread.showRows(22);
    expect(thread.element.scrollTo).toHaveBeenCalledWith({ top: 2600, behavior: 'instant' });

    // The reader's own gesture hands the position back.
    act(() => thread.fire('wheel'));
    thread.element.scrollTo.mockClear();
    thread.element.scrollHeight = 3400;
    thread.showRows(23);
    expect(thread.element.scrollTo).not.toHaveBeenCalled();
  });
});

describe('useFlickStop', () => {
  /** The hook on a scroll area with its own inline overflow, on a phone (iOS) or a desktop. */
  const flickStop = (userAgent: string) => {
    const frames = new Map<number, () => void>();
    let asked = 0;
    vi.stubGlobal('navigator', { userAgent, platform: '', maxTouchPoints: 0 });
    vi.stubGlobal('requestAnimationFrame', (callback: () => void) => {
      asked += 1;
      frames.set(asked, callback);
      return asked;
    });
    vi.stubGlobal('cancelAnimationFrame', (frame: number) => frames.delete(frame));
    const element = { style: { overflowY: 'auto' } };
    let stop: (() => void) | undefined;
    function Stop() {
      stop = useFlickStop(() => element as unknown as HTMLElement);
      return null;
    }
    let renderer: ReactTestRenderer | undefined;
    act(() => {
      renderer = create(createElement(Stop));
    });
    const nextFrame = () => {
      const due = [...frames.values()];
      frames.clear();
      due.forEach((frame) => frame());
    };
    return { element, frames, stop: () => stop?.(), nextFrame, unmount: () => renderer?.unmount() };
  };
  const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 26_2 like Mac OS X) AppleWebKit/605.1.15';
  const DESKTOP = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/142.0.0.0';

  it('hides the overflow of an iOS scroll area for the jump and gives it back two frames on', () => {
    try {
      const area = flickStop(IPHONE);
      area.stop();
      // The jump's write lands here, in the commit of the tap.
      expect(area.element.style.overflowY).toBe('hidden');
      // The first frame callback runs ahead of the rendering that shows the area hidden.
      area.nextFrame();
      expect(area.element.style.overflowY).toBe('hidden');
      area.nextFrame();
      expect(area.element.style.overflowY).toBe('auto');
      expect(area.frames.size).toBe(0);

      // A second tap before the first is over starts again from the area's own value.
      area.stop();
      area.nextFrame();
      area.stop();
      area.nextFrame();
      expect(area.element.style.overflowY).toBe('hidden');
      area.nextFrame();
      expect(area.element.style.overflowY).toBe('auto');

      // Leaving the view gives the overflow back at once and asks for no later frame.
      area.stop();
      act(() => area.unmount());
      expect(area.element.style.overflowY).toBe('auto');
      expect(area.frames.size).toBe(0);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('leaves the overflow of a desktop scroll area alone', () => {
    try {
      const area = flickStop(DESKTOP);
      const overflowWrites = vi.fn();
      Object.defineProperty(area.element.style, 'overflowY', {
        get: () => 'auto',
        set: overflowWrites,
      });
      area.stop();
      expect(overflowWrites).not.toHaveBeenCalled();
      expect(area.frames.size).toBe(0);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('useTimelineRowJumps', () => {
  /** A box at a vertical position, as getBoundingClientRect answers it. */
  const box = (top: number, height = 40) => ({ top, bottom: top + height, height });

  /** A scroll area 600 px tall that records the listeners a jump adds. */
  const fakeRoomScroller = () => {
    const listeners = new Map<string, Set<() => void>>();
    return {
      scrollTop: 0,
      getBoundingClientRect: () => box(0, 600),
      addEventListener: (type: string, handler: () => void) => {
        const forType = listeners.get(type) ?? new Set<() => void>();
        forType.add(handler);
        listeners.set(type, forType);
      },
      removeEventListener: (type: string, handler: () => void) => {
        listeners.get(type)?.delete(handler);
      },
      fire: (type: string) => listeners.get(type)?.forEach((handler) => handler()),
      listenerCount: () => [...listeners.values()].reduce((sum, set) => sum + set.size, 0),
    };
  };

  type Setup = {
    rowTop: Map<number, number>;
    rows: { current: { getId: () => string | undefined }[] };
  };

  /** The jumps of a room whose 44 rows are all in the window; `rowTop` says which are mounted. */
  const setup = () => {
    const steps: string[] = [];
    const frames: (() => void)[] = [];
    vi.stubGlobal('requestAnimationFrame', (callback: () => void) => frames.push(callback));
    const scroller = fakeRoomScroller();
    const state: Setup = {
      rowTop: new Map(),
      rows: {
        current: Array.from({ length: 44 }, (_, index) => ({ getId: () => `$row${index}` })),
      },
    };
    const element = (index: number) =>
      ({ getBoundingClientRect: () => box(state.rowTop.get(index) ?? 0) }) as HTMLElement;
    // The scroll it still reconciles, cleared via virtual-core's public `cancelScroll()`.
    const virtualList: {
      scrollState: unknown;
      scrollToIndex: (index: number) => void;
      cancelScroll: () => void;
    } = {
      scrollState: null,
      scrollToIndex: (index) => {
        virtualList.scrollState = { index };
        steps.push(`virtual list row ${index}`);
      },
      cancelScroll: () => {
        virtualList.scrollState = null;
      },
    };
    let jumps: ReturnType<typeof useTimelineRowJumps> | undefined;
    function Jumps() {
      jumps = useTimelineRowJumps({
        paginator: {
          scrollToItem: (index, opts) => {
            steps.push(`paginator row ${index} ${opts?.behavior ?? ''}`.trim());
            return true;
          },
          scrollToElement: (row, opts) => {
            const offset = opts?.offset === undefined ? '' : ` offset ${opts.offset}`;
            steps.push(
              `align row at ${row.getBoundingClientRect().top} ${opts?.behavior ?? ''}${offset}`
            );
            return true;
          },
          cancelScroll: () => undefined,
        },
        activeRangeRef: { current: { start: 0, end: 44 } },
        virtualizerRef: { current: virtualList },
        threadEventIndexMapRef: { current: new Map([['$reply', 3]]) },
        rows: {
          getScrollElement: () => scroller as unknown as HTMLElement,
          getRowElement: (index) => (state.rowTop.has(index) ? element(index) : undefined),
          roomRowsRef: state.rows,
        },
      });
      return null;
    }
    act(() => {
      create(createElement(Jumps));
    });
    const runFrame = () => frames.splice(0).forEach((callback) => callback());
    return { steps, state, scroller, runFrame, virtualList, jumps: () => jumps! };
  };

  it('scrolls a row near the view with the paginator, smooth when asked', () => {
    const { steps, state, jumps } = setup();
    state.rowTop.set(40, 700);
    expect(jumps().scrollToItem(40, { behavior: 'smooth' })).toBe(true);
    expect(steps).toEqual(['paginator row 40 smooth']);
    vi.unstubAllGlobals();
  });

  it('aligns a near row a smooth scroll left out of view once the scrolling stops', () => {
    const { steps, state, scroller, runFrame, jumps } = setup();
    state.rowTop.set(40, 700);
    jumps().scrollToItem(40, { behavior: 'smooth', align: 'center' });
    steps.length = 0;
    // The smooth scroll moves for two frames, then stops with the row still below the view.
    for (const top of [100, 200, 200, 200, 200]) {
      scroller.scrollTop = top;
      runFrame();
    }
    expect(steps.filter((step) => step.startsWith('align'))).toEqual(['align row at 700 instant']);
    vi.unstubAllGlobals();
  });

  it('leaves a near row a smooth scroll brought into view alone', () => {
    const { steps, state, scroller, runFrame, jumps } = setup();
    state.rowTop.set(40, 700);
    jumps().scrollToItem(40, { behavior: 'smooth', align: 'center' });
    state.rowTop.set(40, 280);
    for (let frame = 0; frame < 6; frame += 1) runFrame();
    expect(steps).toEqual(['paginator row 40 smooth']);
    expect(scroller.listenerCount()).toBe(0);
    vi.unstubAllGlobals();
  });

  it('takes a far row through the virtual list, then aligns it until it keeps its place', () => {
    const { steps, state, scroller, runFrame, virtualList, jumps } = setup();
    expect(jumps().scrollToItem(0, { behavior: 'smooth', align: 'center' })).toBe(true);
    expect(steps).toEqual(['virtual list row 0']);
    steps.length = 0;
    // The row mounts and moves twice while the rows around it measure, then holds still.
    for (const top of [180, 240, 280, 280, 280, 280]) {
      state.rowTop.set(0, top);
      runFrame();
      // Once the row is aligned, the virtual list no longer scrolls to its own place for it.
      expect(virtualList.scrollState).toBeNull();
    }
    expect(steps.filter((step) => step.startsWith('align'))).toEqual([
      'align row at 180 instant',
      'align row at 240 instant',
      'align row at 280 instant',
      'align row at 280 instant',
      'align row at 280 instant',
      'align row at 280 instant',
    ]);
    runFrame();
    expect(steps.filter((step) => step.startsWith('align'))).toHaveLength(6);
    expect(scroller.listenerCount()).toBe(0);
    vi.unstubAllGlobals();
  });

  it('aligns a far row at the offset the jump asks for', () => {
    const { steps, state, runFrame, jumps } = setup();
    jumps().scrollToItem(0, { align: 'start', offset: -72 });
    state.rowTop.set(0, 180);
    runFrame();
    expect(steps.filter((step) => step.startsWith('align'))).toEqual([
      'align row at 180 instant offset -72',
    ]);
    vi.unstubAllGlobals();
  });

  it('follows the event when rows load above it, and stops when the reader scrolls', () => {
    const { steps, state, scroller, runFrame, jumps } = setup();
    jumps().scrollToItem(2);
    steps.length = 0;
    // Two older rows arrive above: the target is row 4 now.
    state.rows.current = [
      { getId: () => '$older1' },
      { getId: () => '$older2' },
      ...state.rows.current,
    ];
    runFrame();
    expect(steps).toEqual(['virtual list row 4']);
    scroller.fire('wheel');
    steps.length = 0;
    runFrame();
    expect(steps).toEqual([]);
    expect(scroller.listenerCount()).toBe(0);
    vi.unstubAllGlobals();
  });

  it("ends the scroll the virtual list still reconciles, such as a bottom pin's, at a jump", () => {
    const { state, virtualList, jumps } = setup();
    virtualList.scrollState = { index: 43 };
    jumps().scrollToElement({ getBoundingClientRect: () => box(5) } as HTMLElement);
    expect(virtualList.scrollState).toBeNull();
    virtualList.scrollState = { index: 43 };
    state.rowTop.set(40, 700);
    jumps().scrollToItem(40, { behavior: 'smooth' });
    expect(virtualList.scrollState).toBeNull();
    vi.unstubAllGlobals();
  });

  it('cancels any active virtualizer scroll before every jump to a row', () => {
    const { steps, jumps, virtualList } = setup();
    virtualList.scrollState = { index: 40 };
    jumps().scrollToElement({ getBoundingClientRect: () => box(5) } as HTMLElement);
    expect(virtualList.scrollState).toBeNull();
    virtualList.scrollState = { index: 40 };
    jumps().scrollThreadEventIntoView('$reply');
    expect(virtualList.scrollState).toEqual({ index: 3 });
    expect(steps).toEqual(['align row at 5 ', 'virtual list row 3']);
    vi.unstubAllGlobals();
  });
});

describe('useThreadReturnPlace', () => {
  /**
   * The Threads view, newest first, scrolled down: a scroll area 600 px tall, 100 px below the
   * window's top, with a row that ended above it, one that runs under its top edge and one below.
   */
  const scrolledRoomRows = (scrollTop = 900) => {
    const row = (eventId: string, top: number) => ({
      getAttribute: () => eventId,
      getBoundingClientRect: () => ({ top, bottom: top + 80 }),
    });
    return {
      scrollTop,
      scrollHeight: 9000,
      clientHeight: 600,
      getBoundingClientRect: () => ({ top: 100 }),
      querySelectorAll: () => [row('$second', 170), row('$above', 10), row('$first', 90)],
    } as unknown as HTMLElement;
  };
  type View = { threadId?: string; eventId?: string; compact?: boolean };
  /**
   * Shows the views one after another. Each mounts the timeline anew, as the approvals provider's
   * key does when a thread opens or closes; the room view's memory outlives them.
   */
  const showViews = (scroller: HTMLElement, views: View[]) => {
    const memoryRef: { current: RoomRowsPlace | undefined } = { current: undefined };
    const places: unknown[] = [];
    function Room({ threadId, eventId, compact }: View) {
      const scrollRef = useRef<HTMLElement | null>(scroller);
      places.push(
        useThreadReturnPlace({
          memoryRef,
          roomId: '!room',
          threadId,
          eventId,
          roomRowsShown: !threadId && !compact,
          latestAtTop: true,
          scrollRef,
        })
      );
      return null;
    }
    let renderer: ReactTestRenderer | undefined;
    views.forEach((view, index) => {
      const element = createElement(Room, { key: index, ...view });
      act(() => {
        if (renderer) renderer.update(element);
        else renderer = create(element);
      });
    });
    return { places, memoryRef };
  };
  const place = { roomId: '!room', eventId: '$first', offset: -10 };

  it('brings the rows back to the row at the top of the view when the thread closes', () => {
    const { places, memoryRef } = showViews(scrolledRoomRows(), [{}, { threadId: '$t' }, {}]);
    expect(places).toEqual([undefined, undefined, place]);
    expect(memoryRef.current).toBeUndefined();
  });

  it('keeps the place while the reader moves from thread to thread', () => {
    const views = [{}, { threadId: '$t' }, { threadId: '$u' }, {}];
    expect(showViews(scrolledRoomRows(), views).places[3]).toEqual(place);
  });

  it('keeps none for a reader at the latest end, a route to an event or Compact', () => {
    expect(showViews(scrolledRoomRows(0), [{}, { threadId: '$t' }, {}]).places[2]).toBeUndefined();
    const toEvent = [{}, { threadId: '$t' }, { eventId: '$t' }];
    expect(showViews(scrolledRoomRows(), toEvent).places[2]).toBeUndefined();
    const viaCompact = [{}, { threadId: '$t' }, { compact: true }, {}];
    expect(showViews(scrolledRoomRows(), viaCompact).places.slice(2)).toEqual([
      undefined,
      undefined,
    ]);
  });
});

describe('useLatestPinAsked', () => {
  it('is true only in the render that a bottom pin asked for since the last commit', () => {
    const asked: boolean[] = [];
    const pins: { current: ScrollToBottomState } = { current: { count: 0, smooth: false } };
    function Rows({ step }: { step: number }) {
      asked.push(useLatestPinAsked(pins));
      return step;
    }
    let renderer: ReactTestRenderer | undefined;
    const show = (step: number) =>
      act(() => {
        if (renderer) renderer.update(createElement(Rows, { step }));
        else renderer = create(createElement(Rows, { step }));
      });

    show(0);
    show(1);
    // Jump to Latest: the pin comes with the render of the newest rows.
    pins.current = { count: 1, smooth: false };
    show(2);
    // The next render, a page or a measurement, asks for nothing new.
    show(3);
    expect(asked).toEqual([false, false, true, false]);
  });
});
