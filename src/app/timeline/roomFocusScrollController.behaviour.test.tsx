// @vitest-environment jsdom
import { act as actInDom, StrictMode, useLayoutEffect, useState, type JSX } from 'react';
import { createRoot } from 'react-dom/client';
import { Virtualizer } from '@tanstack/react-virtual';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { MatrixEvent } from 'matrix-js-sdk';
import { createRoomAutomaticFill } from './roomAutomaticFill';
import {
  settleShortUnreadOpening,
  useRoomFocusScrollController,
  type RoomFocusScrollControllerOptions,
  type RoomTimelineFocusItem,
} from './roomFocusScrollController';
import { LiveReplyStore } from '../messages/live/liveReplyStore';
import {
  useReaderGestureNotification,
  useThreadReadingPlace,
  useThreadReturnPlace,
  type RoomRowsPlace,
  useTimelineRowJumps,
  type ThreadReadingMemory,
} from './roomTimelineScroll';
import { useViewScopedFlag } from './roomTimelineViewScope';
import {
  contentResizeEntries,
  ingestLiveFrame,
  stubResizeObserver,
  stubScrollGeometry,
} from './test-utils/liveEndFixture';
import { useVirtualPaginator } from './useVirtualPaginator';
import type { PendingThreadTarget, ThreadTargetCommands } from '../threads/open/threadSessionTypes';
import { createBottomFollowOwner, requestBottomPin } from './bottomFollowOwner';
import { useTimelineLiveEnd } from './timelineLiveEnd';
import { applyVirtualizerScrollAdjustment, readVirtualizerHoldOffset } from './virtualizerPort';

type Options = RoomFocusScrollControllerOptions;

const ROOM = '!room:example.org';

/** Room rows as the hook reads them: only their event IDs matter. */
const makeRows = (count: number, prefix = '$row'): MatrixEvent[] =>
  Array.from({ length: count }, (_, index) => {
    const eventId = `${prefix}-${index}`;
    return { getId: () => eventId } as unknown as MatrixEvent;
  });

const makeRow = (eventId: string): HTMLDivElement => {
  const row = document.createElement('div');
  row.setAttribute('data-message-id', eventId);
  return row;
};

/** A scroll area in the document with a row for each event ID. */
const makeScrollArea = (...eventIds: string[]): HTMLDivElement => {
  const area = document.createElement('div');
  eventIds.forEach((eventId) => area.appendChild(makeRow(eventId)));
  document.body.appendChild(area);
  return area;
};

const firstRow = (area: HTMLElement): HTMLElement => {
  const row = area.querySelector<HTMLElement>('[data-message-id]');
  if (!row) throw new Error('Expected a row in the scroll area');
  return row;
};

const makeTargets = (pending?: PendingThreadTarget) =>
  ({
    getPending: vi.fn(() => pending),
    queue: vi.fn(),
    complete: vi.fn(),
    discard: vi.fn(),
    advanceAttempt: vi.fn(),
    wakeRetry: vi.fn(),
  }) satisfies ThreadTargetCommands;

/** The hook's options with recording callbacks; each test overrides what it is about. */
const setup = (scrollArea: HTMLDivElement | null, overrides: Partial<Options> = {}) => {
  const mocks = {
    retryPagination: vi.fn<Options['retryPagination']>(),
    scrollToElement: vi.fn<Options['scrollToElement']>(() => true),
    scrollToItem: vi.fn<Options['scrollToItem']>(() => true),
    setAtBottom: vi.fn<Options['setAtBottom']>(),
    setFocusItem: vi.fn<Options['setFocusItem']>(),
  };
  const rows = overrides.threadFilteredEvents ?? [];
  const options: Options = {
    alive: () => true,
    atBottomAnchorRef: { current: null },
    focusScrollResetToken: ROOM,
    threadTargets: makeTargets(),
    pendingThreadOpenTick: 0,
    roomId: ROOM,
    scrollRef: { current: scrollArea },
    scrollToBottomRef: { current: { count: 0, smooth: false } },
    suppressFocusPaginationRef: { current: false },
    threadEventIndexMapRef: { current: new Map<string, number>() },
    threadFilteredEvents: rows,
    threadFilteredEventsRef: { current: rows },
    threadTimelineTick: 0,
    timelineAtLiveEnd: true,
    ...mocks,
    ...overrides,
  };
  return { options, mocks };
};

function Harness({ options }: { options: Options }) {
  useRoomFocusScrollController(options);
  return null;
}

type FocusState = { shown?: RoomTimelineFocusItem; set?: Options['setFocusItem'] };

/** Keeps the focus item in state, as the room timeline does, and reports it to `state`. */
function FocusHarness({
  options,
  initialFocus,
  state,
}: {
  options: Options;
  initialFocus: RoomTimelineFocusItem;
  state: FocusState;
}) {
  const [focusItem, setFocusItem] = useState<RoomTimelineFocusItem | undefined>(initialFocus);
  state.shown = focusItem;
  state.set = setFocusItem;
  useRoomFocusScrollController({ ...options, focusItem, setFocusItem });
  return null;
}

const rendered: ReactTestRenderer[] = [];

const render = (element: JSX.Element): ReactTestRenderer => {
  let renderer: ReactTestRenderer | undefined;
  act(() => {
    renderer = create(element);
  });
  if (!renderer) throw new Error('Expected a renderer');
  rendered.push(renderer);
  return renderer;
};

/** Lets the mutation observers deliver the changes made so far. */
const flushMutations = async () => {
  await Promise.resolve();
  await Promise.resolve();
};

const stubAnimationFrames = () => {
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
    callback(0);
    return 1;
  });
  vi.stubGlobal('cancelAnimationFrame', () => undefined);
};

const fakeTimeouts = () => vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

const jumpTo = (eventId: string, index: number): RoomTimelineFocusItem => ({
  eventId,
  index,
  scrollTo: true,
  highlight: true,
});

afterEach(() => {
  // Unmounting stops what a test left running, such as a focus item's lifetime.
  rendered.splice(0).forEach((renderer) => {
    act(() => renderer.unmount());
  });
  vi.useRealTimers();
  vi.unstubAllGlobals();
  document.body.innerHTML = '';
});

describe('thread focus divider', () => {
  const scenarios = [
    ['stationary', true],
    ['near the end', true],
    ['oversized message', true],
    ['bottom clipped', false],
    ['native scroll moved', false],
    ['reader scrolled', false],
    ['scroll held', false],
    ['superseded', false],
  ] as const;
  it.each(scenarios)(
    'only corrects the in-tile offset of the same visible highlight (%s)',
    (state, preserves) => {
      const target = '$search-hit';
      const area = makeScrollArea(target);
      const row = firstRow(area);
      const tile = document.createElement('div');
      tile.dataset.index = '4';
      tile.append(row);
      area.append(tile);
      const oversized = state === 'oversized message';
      const readableTop = 56;
      area.style.scrollPaddingTop = `${readableTop}px`;
      const scrollTop = 340;
      const nearEnd = state === 'near the end';
      const sizes = { clientHeight: 700, scrollHeight: nearEnd ? 1050 : 1700 };
      const messageHeight = oversized ? 740 : 64;
      let messageInset = 10;
      let tileTop = oversized ? scrollTop + readableTop - messageInset - 0.5 : 570;
      if (state === 'bottom clipped')
        tileTop = scrollTop + sizes.clientHeight - messageInset - messageHeight / 2;
      const tileHeight = () => messageInset + messageHeight + 26;
      const oldTileHeight = tileHeight();
      vi.spyOn(tile, 'offsetHeight', 'get').mockImplementation(tileHeight);
      stubScrollGeometry(area, sizes, scrollTop);
      vi.spyOn(area, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 800, 700));
      vi.spyOn(tile, 'getBoundingClientRect').mockImplementation(
        () => new DOMRect(0, tileTop - area.scrollTop, 800, tileHeight())
      );
      vi.spyOn(row, 'getBoundingClientRect').mockImplementation(
        () => new DOMRect(0, tileTop - area.scrollTop + messageInset, 800, messageHeight)
      );
      const scrollBy = vi.fn((options?: ScrollToOptions | number, y = 0) => {
        const delta = typeof options === 'number' ? y : (options?.top ?? 0);
        area.scrollTop = Math.min(area.scrollTop + delta, area.scrollHeight - area.clientHeight);
      });
      area.scrollBy = scrollBy;

      const focus = { ...jumpTo(target, 4), scrollTo: false };
      const { options } = setup(area, { threadId: '$thread', focusItem: focus });
      let generation = 0;
      let held = false;
      const measureTile = vi.fn((node: HTMLElement) => node.offsetHeight);
      function SizedHarness({ unreadId }: { unreadId?: string }) {
        const [height, setHeight] = useState(sizes.scrollHeight);
        // Scroll range changes only when the virtual list's new height commits.
        useLayoutEffect(() => {
          sizes.scrollHeight = height;
        }, [height]);
        useRoomFocusScrollController({
          ...options,
          threadFocusDivider: {
            unreadId,
            canPreserve: () => generation === 0 && !held,
            commitTileSize: (node) => setHeight(height + measureTile(node) - oldTileHeight),
          },
        });
        return null;
      }
      const renderer = render(<SizedHarness />);
      if (state === 'reader scrolled') {
        generation += 1;
        area.scrollTop += 60;
      }
      if (state === 'native scroll moved') area.scrollTop += 12;
      held = state === 'scroll held';
      if (state === 'superseded') options.focusItem = { ...focus };
      const before = row.getBoundingClientRect().top;
      if (oversized) expect(before).toBe(readableTop - 0.5);
      // The virtualizer will correct the growth above the tile separately.
      const growthAbove = nearEnd ? 0 : 19;
      tileTop += growthAbove;
      messageInset += 37;
      act(() => renderer.update(<SizedHarness unreadId={target} />));
      area.scrollTop += growthAbove;
      expect(row.getBoundingClientRect().top).toBe(before + (preserves ? 0 : 37));
      expect(measureTile).toHaveBeenCalledTimes(nearEnd ? 1 : 0);

      held = false;
      messageInset += 7;
      act(() => renderer.update(<SizedHarness unreadId={target} />));
      expect(scrollBy).toHaveBeenCalledTimes(preserves ? 1 : 0);
    }
  );

  it.each([
    ['earlier', 3],
    ['later', 5],
  ] as const)('only compensates a moved divider if its old row was later (%s)', (place, index) => {
    const target = '$search-hit';
    const priorUnread = '$prior-unread';
    const earlier = place === 'earlier';
    const area = makeScrollArea();
    const makeTile = (id: string, tileIndex: number) => {
      const tile = document.createElement('div');
      tile.dataset.index = String(tileIndex);
      const row = makeRow(id);
      tile.append(row);
      return { tile, row };
    };
    const prior = makeTile(priorUnread, index);
    const hit = makeTile(target, 4);
    area.append(...(earlier ? [prior.tile, hit.tile] : [hit.tile, prior.tile]));
    stubScrollGeometry(area, { clientHeight: 700, scrollHeight: 1700 }, 340);
    vi.spyOn(area, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 800, 700));
    const dividerHeight = 34;
    let targetTileTop = 570;
    let moved = false;
    const rect = (top: number, height: number) => new DOMRect(0, top - area.scrollTop, 800, height);
    vi.spyOn(prior.row, 'getBoundingClientRect').mockImplementation(() =>
      rect((earlier ? 450 : 690) + (moved ? 0 : dividerHeight), 64)
    );
    vi.spyOn(hit.tile, 'getBoundingClientRect').mockImplementation(() =>
      rect(targetTileTop, 64 + (moved ? dividerHeight : 0))
    );
    vi.spyOn(hit.row, 'getBoundingClientRect').mockImplementation(() =>
      rect(targetTileTop + (moved ? dividerHeight : 0), 64)
    );
    const scrollBy = vi.fn((options?: ScrollToOptions | number, y = 0) => {
      area.scrollTop += typeof options === 'number' ? y : (options?.top ?? 0);
    });
    area.scrollBy = scrollBy;
    const threadFocusDivider = {
      unreadId: priorUnread,
      canPreserve: () => true,
      commitTileSize: vi.fn(),
    };
    const { options } = setup(area, {
      focusItem: { ...jumpTo(target, 4), scrollTo: false },
      threadId: '$thread',
      threadEventIndexMapRef: {
        current: new Map([
          [priorUnread, index],
          [target, 4],
        ]),
      },
      threadFocusDivider,
    });
    const renderer = render(<Harness options={options} />);
    const before = hit.row.getBoundingClientRect().top;
    moved = true;
    act(() =>
      renderer.update(
        <Harness
          options={{ ...options, threadFocusDivider: { ...threadFocusDivider, unreadId: target } }}
        />
      )
    );
    // The earlier tile's shrink may not reach the virtualizer until after the correction.
    if (earlier) targetTileTop -= dividerHeight;
    expect(hit.row.getBoundingClientRect().top).toBe(before);
    expect(scrollBy).toHaveBeenCalledTimes(earlier ? 0 : 1);
  });
});

describe('unread marker opening', () => {
  const marker = { inLiveTimeline: true, readUptoEventId: '$row-6', scrollTo: true };
  const atTop = { behavior: 'instant', align: 'start', stopInView: true };

  it('puts the row after the marker at the top once when the room opens', () => {
    const { options, mocks } = setup(makeScrollArea(), {
      unreadInfo: marker,
      unreadScrollAnchorIndex: 7,
    });
    const renderer = render(<Harness options={options} />);

    expect(mocks.scrollToItem).toHaveBeenCalledTimes(1);
    expect(mocks.scrollToItem).toHaveBeenCalledWith(7, atTop);

    act(() => renderer.update(<Harness options={{ ...options }} />));
    expect(mocks.scrollToItem).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['in a thread', { threadId: '$thread' }],
    ['without a request to scroll there', { unreadInfo: { ...marker, scrollTo: false } }],
    [
      'for a marker outside the live timeline',
      { unreadInfo: { ...marker, inLiveTimeline: false } },
    ],
  ])('leaves the position alone %s', (_case, override: Partial<Options>) => {
    const { options, mocks } = setup(makeScrollArea(), {
      unreadInfo: marker,
      unreadScrollAnchorIndex: 7,
      ...override,
    });
    render(<Harness options={options} />);

    expect(mocks.scrollToItem).not.toHaveBeenCalled();
  });

  it('aims again while older rows load, until the reader scrolls', () => {
    const area = makeScrollArea();
    const { options, mocks } = setup(area, { unreadInfo: marker, unreadScrollAnchorIndex: 7 });
    const renderer = render(<Harness options={options} />);

    // Older rows page in above the marker before the reader touched anything.
    act(() => renderer.update(<Harness options={{ ...options, unreadScrollAnchorIndex: 27 }} />));
    expect(mocks.scrollToItem).toHaveBeenCalledTimes(2);
    expect(mocks.scrollToItem).toHaveBeenLastCalledWith(27, atTop);

    // The reader scrolls; more older rows arrive and must not pull them back to the marker.
    act(() => {
      area.dispatchEvent(new Event('wheel'));
    });
    act(() => renderer.update(<Harness options={{ ...options, unreadScrollAnchorIndex: 47 }} />));
    expect(mocks.scrollToItem).toHaveBeenCalledTimes(2);
  });

  it('stops aiming after a short tail settles, but opens at the next room’s marker', () => {
    const { options, mocks } = setup(makeScrollArea(), {
      unreadInfo: marker,
      unreadScrollAnchorIndex: 7,
    });
    let endMarkerOpening!: () => void;
    const Opening = ({ input }: { input: Options }) => {
      ({ endMarkerOpening } = useRoomFocusScrollController(input));
      return null;
    };
    const renderer = render(<Opening input={options} />);
    expect(mocks.scrollToItem).toHaveBeenCalledWith(7, atTop);
    endMarkerOpening();
    act(() => renderer.update(<Opening input={{ ...options, unreadScrollAnchorIndex: 27 }} />));
    expect(mocks.scrollToItem).toHaveBeenCalledTimes(1);

    const other = { ...options, roomId: '!other:example.org', unreadScrollAnchorIndex: 4 };
    act(() => renderer.update(<Opening input={other} />));
    expect(mocks.scrollToItem).toHaveBeenCalledTimes(2);
    expect(mocks.scrollToItem).toHaveBeenLastCalledWith(4, atTop);
  });

  it('ends unread-marker opening and cancels active row jumps on non-footer bottom pins only', () => {
    const area = makeScrollArea();
    area.scrollTo = vi.fn();
    const cancelRowJump = vi.fn();
    const { options, mocks } = setup(area, {
      unreadInfo: marker,
      unreadScrollAnchorIndex: 7,
      cancelRowJump,
    });
    const renderer = render(<Harness options={options} />);
    expect(mocks.scrollToItem).toHaveBeenCalledTimes(1);
    expect(mocks.scrollToItem).toHaveBeenLastCalledWith(7, atTop);

    // Footer geometry corrections keep unread-marker opening intact.
    options.scrollToBottomRef.current = { count: 1, smooth: false, footerPinDeferred: false };
    act(() => renderer.update(<Harness options={{ ...options, unreadScrollAnchorIndex: 12 }} />));
    expect(cancelRowJump).not.toHaveBeenCalled();
    expect(mocks.scrollToItem).toHaveBeenCalledTimes(2);
    expect(mocks.scrollToItem).toHaveBeenLastCalledWith(12, atTop);

    // A live or explicit bottom pin hands ownership to the live end and cancels any row jump.
    options.scrollToBottomRef.current = { count: 2, smooth: false, followGrowth: true };
    act(() => renderer.update(<Harness options={{ ...options, unreadScrollAnchorIndex: 12 }} />));
    expect(cancelRowJump).toHaveBeenCalledTimes(1);

    // Later anchor changes must not pull the reader back to the stale unread marker.
    act(() => renderer.update(<Harness options={{ ...options, unreadScrollAnchorIndex: 27 }} />));
    expect(mocks.scrollToItem).toHaveBeenCalledTimes(2);
  });

  it('keeps a fitting tail at the bottom through reveal when its anchor starts unmounted', () => {
    vi.useFakeTimers({ toFake: ['requestAnimationFrame', 'cancelAnimationFrame'] });
    const area = makeScrollArea();
    const anchor = makeRow('$row-7');
    const divider = document.createElement('div');
    area.append(divider);
    area.style.scrollPaddingTop = '50px';
    Object.defineProperties(area, {
      scrollHeight: { value: 800 },
      clientHeight: { value: 500 },
      scrollTo: {
        value: ({ top }: ScrollToOptions) => {
          area.scrollTop = top ?? 0;
        },
      },
      scrollBy: {
        value: ({ top }: ScrollToOptions) => {
          area.scrollTop += top ?? 0;
        },
      },
    });
    area.getBoundingClientRect = () => new DOMRect(0, 0, 100, 500);
    anchor.getBoundingClientRect = () => new DOMRect(0, 275 - area.scrollTop, 100, 76);
    divider.getBoundingClientRect = () => new DOMRect(0, 351 - area.scrollTop, 100, 32);

    const rows = makeRows(9);
    const range = { start: 0, end: rows.length };
    const { options } = setup(area, { unreadInfo: marker, unreadScrollAnchorIndex: 7 });
    const getScrollElement = () => area;
    const getRowElement = (index: number) =>
      index === 7 && anchor.isConnected ? anchor : undefined;
    const scrollToIndex = vi.fn(() => {
      area.scrollTop = 225;
    });
    let settle!: () => boolean;
    function Opening() {
      const paginator = useVirtualPaginator({
        getScrollElement,
        getItemElement: getRowElement,
        range,
        count: rows.length,
        limit: rows.length,
        onRangeChange: () => undefined,
      });
      const jumps = useTimelineRowJumps({
        paginator,
        activeRangeRef: { current: range },
        virtualizerRef: { current: { scrollToIndex, cancelScroll: () => undefined } },
        rows: { getScrollElement, getRowElement, roomRowsRef: { current: rows } },
      });
      const { endMarkerOpening } = useRoomFocusScrollController({
        ...options,
        scrollToItem: jumps.scrollToItem,
        scrollToElement: jumps.scrollToElement,
      });
      settle = () =>
        settleShortUnreadOpening(area, divider, () => {
          endMarkerOpening();
          jumps.cancelRowJump();
        });
      return null;
    }
    render(<Opening />);
    expect(scrollToIndex).toHaveBeenCalledWith(7, { align: 'start', behavior: 'auto' });
    area.prepend(anchor);

    const gap = () => area.scrollHeight - area.clientHeight - area.scrollTop;
    const reveal = vi.fn();
    const checks: (() => void)[] = [];
    const fill = createRoomAutomaticFill({
      readGeometry: () => `${area.scrollHeight}|${area.clientHeight}|${area.scrollTop}`,
      schedule: (check) => checks.push(check),
      onInitialGeometryReady: reveal,
      settleInitialGeometry: settle,
    });
    const tick = () => {
      vi.advanceTimersToNextFrame();
      checks.shift()?.();
    };
    fill.start();
    tick();
    expect(gap()).toBe(75);
    tick();
    expect(gap()).toBe(0);
    expect(reveal).not.toHaveBeenCalled();
    tick();
    expect(gap()).toBe(0);
    tick();
    expect(gap()).toBe(0);
    expect(reveal).toHaveBeenCalledTimes(1);
  });

  it('stops at a gesture on a scroll area that mounts after the room view', () => {
    const { options, mocks } = setup(null, { unreadInfo: marker, unreadScrollAnchorIndex: 7 });
    const renderer = render(<Harness options={options} />);

    // The Compact view has no scroll area; the Full view mounts one and renders again.
    const area = makeScrollArea();
    options.scrollRef.current = area;
    act(() => renderer.update(<Harness options={{ ...options }} />));
    act(() => {
      area.dispatchEvent(new Event('wheel'));
    });
    act(() => renderer.update(<Harness options={{ ...options, unreadScrollAnchorIndex: 27 }} />));
    expect(mocks.scrollToItem).toHaveBeenCalledTimes(1);
  });

  it('stops aiming once the view changes', () => {
    const { options, mocks } = setup(makeScrollArea(), {
      unreadInfo: marker,
      unreadScrollAnchorIndex: 7,
    });
    const renderer = render(<Harness options={options} />);

    // A thread opens and closes again; the marker state of the room is still the same object.
    act(() => renderer.update(<Harness options={{ ...options, threadId: '$thread' }} />));
    act(() => renderer.update(<Harness options={{ ...options, unreadScrollAnchorIndex: 9 }} />));
    expect(mocks.scrollToItem).toHaveBeenCalledTimes(1);
  });
});

describe('settling a short unread opening', () => {
  it.each([
    { scenario: 'divider fits by one pixel of tolerance', gap: 43, dividerTop: 102, fits: true },
    {
      scenario: 'divider would move above the reading band',
      gap: 43,
      dividerTop: 101,
      fits: false,
    },
    { scenario: 'already at the bottom', gap: 1, dividerTop: 200, fits: false },
    { scenario: 'detached divider', gap: 43, dividerTop: 200, fits: false, attachment: 'none' },
    {
      scenario: 'divider in a different scroller',
      gap: 43,
      dividerTop: 200,
      fits: false,
      attachment: 'body',
    },
  ])('$scenario', ({ gap, dividerTop, fits, attachment }) => {
    const area = makeScrollArea();
    const divider = document.createElement('div');
    if (attachment === 'body') document.body.append(divider);
    else if (attachment !== 'none') area.append(divider);
    area.style.scrollPaddingTop = '50px';
    const scrollTo = vi.fn();
    Object.defineProperties(area, {
      scrollHeight: { value: 800 },
      clientHeight: { value: 500 },
      scrollTop: { value: 300 - gap },
      scrollTo: { value: scrollTo },
    });
    area.getBoundingClientRect = () => new DOMRect(0, 10, 100, 500);
    divider.getBoundingClientRect = () => new DOMRect(0, dividerTop, 100, 32);
    const beforeScroll = vi.fn();
    expect(settleShortUnreadOpening(area, divider, beforeScroll)).toBe(fits);
    if (fits) {
      expect(beforeScroll).toHaveBeenCalledBefore(scrollTo);
      expect(scrollTo).toHaveBeenCalledExactlyOnceWith({ top: 300, behavior: 'instant' });
    } else {
      expect(beforeScroll).not.toHaveBeenCalled();
      expect(scrollTo).not.toHaveBeenCalled();
    }
  });
});

describe('reader gestures', () => {
  it('cancels once per accepted gesture and records the first gesture once per view', () => {
    globalThis.IS_REACT_ACT_ENVIRONMENT = true;
    const area = makeScrollArea();
    const { options } = setup(area, { threadId: '$thread' });
    const cancelScroll = vi.fn();
    const virtualizer = { scrollToIndex: vi.fn(), cancelScroll };
    const onFirstGesture = vi.fn();
    let readGeneration = () => 0;
    const bottomFollow = createBottomFollowOwner(() => options.scrollToBottomRef.current.count);
    function GestureHarness({ current }: { current: Options }) {
      const readerScrolledRef = useViewScopedFlag(`${ROOM}|${current.threadId ?? ''}`);
      readGeneration = () => readerScrolledRef.current.generation ?? 0;
      const onReaderGesture = useReaderGestureNotification({ readerScrolledRef, onFirstGesture });
      useRoomFocusScrollController({ ...current, bottomFollow });
      useTimelineLiveEnd({
        scrollElement: area,
        virtualizer,
        bottomFollow,
        scrollToBottomRef: current.scrollToBottomRef,
        onReaderGesture,
      });
      return null;
    }
    // A react-dom root: StrictMode mounts the effects, unmounts them and mounts them again.
    const root = createRoot(document.createElement('div'));
    const show = (current: Options) =>
      actInDom(() =>
        root.render(
          <StrictMode>
            <GestureHarness current={current} />
          </StrictMode>
        )
      );
    const gesture = (type: string) =>
      actInDom(() => {
        area.dispatchEvent(new Event(type, { bubbles: true }));
      });

    try {
      show(options);
      requestBottomPin(options.scrollToBottomRef);
      const stalePin = options.scrollToBottomRef.current.count;
      gesture('touchmove');
      expect(bottomFollow.shouldApply(stalePin)).toBe(false);

      expect(readGeneration()).toBe(1);
      gesture('wheel');
      gesture('scroll');
      expect(readGeneration()).toBe(2);
      expect(onFirstGesture).toHaveBeenCalledTimes(1);

      show({ ...options, threadId: undefined });
      expect(readGeneration()).toBe(0);
      gesture('wheel');
      expect(onFirstGesture).toHaveBeenCalledTimes(2);

      show(options);
      const priorCancellations = cancelScroll.mock.calls.length;
      gesture('pointerdown');
      expect(onFirstGesture).toHaveBeenCalledTimes(3);
      expect(cancelScroll).toHaveBeenCalledTimes(priorCancellations + 1);
    } finally {
      actInDom(() => root.unmount());
    }
    expect(cancelScroll).toHaveBeenCalledTimes(4);
    cancelScroll.mockClear();
    gesture('keydown');
    expect(cancelScroll).not.toHaveBeenCalled();
  });

  it('keeps streaming follow after a no-op wheel or touchmove at the thread bottom when mounted with useTimelineLiveEnd', () => {
    globalThis.IS_REACT_ACT_ENVIRONMENT = true;
    const ro = stubResizeObserver();

    const area = makeScrollArea('$reply');
    const content = document.createElement('div');
    area.appendChild(content);
    const sizes = { scrollHeight: 1000, clientHeight: 400 };
    stubScrollGeometry(area, sizes, 600);
    area.scrollTo = vi.fn((arg?: ScrollToOptions | number, y?: number) => {
      area.scrollTop = typeof arg === 'number' ? (y ?? 0) : (arg?.top ?? 0);
      area.dispatchEvent(new Event('scroll'));
    });

    const liveReplies = new LiveReplyStore();
    const scrollRef = { current: area };
    const contentRef = { current: content };
    const atLiveEndRef = { current: true };
    const pins = { current: { count: 0, smooth: false } };
    const bottomFollow = createBottomFollowOwner(() => pins.current.count);
    const virtualizer = { scrollToIndex: vi.fn(), cancelScroll: vi.fn() };
    const { options: baseFocusOptions } = setup(area, {
      threadId: '$thread',
      bottomFollow,
      scrollToBottomRef: pins,
    });
    baseFocusOptions.scrollRef = scrollRef;
    function ThreadBothHooks() {
      const readerScrolledRef = useViewScopedFlag(`${ROOM}|$thread`);
      const [, setTick] = useState(0);
      const onReaderGesture = useReaderGestureNotification({
        readerScrolledRef,
        onFirstGesture: () => setTick((n) => n + 1),
      });
      useRoomFocusScrollController(baseFocusOptions);
      useTimelineLiveEnd({
        surface: 'thread',
        itemCount: 1,
        virtualizer,
        opensAtLatest: true,
        roomId: ROOM,
        scrollElement: area,
        contentRef,
        atLiveEndRef,
        scrollToBottomRef: pins,
        committedView: `${ROOM}|$thread|threaded`,
        bottomFollow,
        onReaderGesture,
        liveReplies,
        matchesReply: (id) => id === '$reply',
      });
      return null;
    }

    const root = createRoot(document.createElement('div'));
    try {
      actInDom(() => root.render(<ThreadBothHooks />));
      actInDom(() => ro.resize(contentResizeEntries(content, sizes.scrollHeight)));
      bottomFollow.arm();
      requestBottomPin(pins);

      // No-op downward wheel clamped at the bottom (emits no scroll event).
      const row = firstRow(area);
      actInDom(() => {
        row.dispatchEvent(new WheelEvent('wheel', { bubbles: true, deltaY: 120 }));
      });
      expect(bottomFollow.isArmed()).toBe(false);
      expect(virtualizer.cancelScroll).toHaveBeenCalledTimes(1);

      // Next streaming frame grows content by 120 px: must follow with 0 px gap.
      ingestLiveFrame(liveReplies, ROOM, 0, '$reply');
      sizes.scrollHeight = 1120;
      actInDom(() => ro.resize(contentResizeEntries(content, sizes.scrollHeight)));
      expect(area.scrollTop).toBe(720);

      // No-op touchmove clamped at the bottom: cancels pins via the single owner and keeps following.
      actInDom(() => {
        row.dispatchEvent(new Event('touchmove', { bubbles: true }));
      });
      expect(virtualizer.cancelScroll).toHaveBeenCalledTimes(2);
      ingestLiveFrame(liveReplies, ROOM, 1, '$reply');
      sizes.scrollHeight = 1200;
      actInDom(() => ro.resize(contentResizeEntries(content, sizes.scrollHeight)));
      expect(area.scrollTop).toBe(800);

      // Scrolling up away from the bottom still hands ownership to the reader.
      actInDom(() => {
        row.dispatchEvent(new WheelEvent('wheel', { bubbles: true, deltaY: -120 }));
        area.scrollTop = 500;
        area.dispatchEvent(new Event('scroll'));
      });
      ingestLiveFrame(liveReplies, ROOM, 2, '$reply');
      sizes.scrollHeight = 1300;
      actInDom(() => ro.resize(contentResizeEntries(content, sizes.scrollHeight)));
      expect(area.scrollTop).toBe(500);
    } finally {
      actInDom(() => root.unmount());
      liveReplies.clear();
    }
  });
});

describe('room focus jump', () => {
  it('pauses pagination, jumps to the index, then the row, and resumes after the settle', () => {
    fakeTimeouts();
    const sizes = stubResizeObserver();
    stubAnimationFrames();
    const area = makeScrollArea('$row-10');
    const row = firstRow(area);
    const { options, mocks } = setup(area, {
      threadFilteredEvents: makeRows(20),
      focusItem: jumpTo('$row-10', 10),
    });
    render(<Harness options={options} />);

    const centred = { behavior: 'instant', align: 'center', offset: undefined };
    expect(options.suppressFocusPaginationRef.current).toBe(true);
    expect(mocks.scrollToItem).toHaveBeenCalledWith(10, { ...centred, stopInView: false });
    expect(mocks.scrollToElement).toHaveBeenCalledWith(row, centred);
    expect(mocks.scrollToItem).toHaveBeenCalledBefore(mocks.scrollToElement);

    // A row near the target measures: it is aimed at again, and the settle waits for rest.
    act(() => sizes.resizeAll());
    expect(mocks.scrollToElement).toHaveBeenCalledTimes(2);
    act(() => {
      vi.advanceTimersByTime(199);
    });
    expect(mocks.retryPagination).not.toHaveBeenCalled();
    expect(options.suppressFocusPaginationRef.current).toBe(true);

    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(mocks.retryPagination).toHaveBeenCalledWith({ preserveAnchorIndex: 10 });
    expect(options.suppressFocusPaginationRef.current).toBe(false);
  });

  it('finds a row that mounts later at the DOM change and settles it', async () => {
    const area = makeScrollArea();
    const { options, mocks } = setup(area, {
      threadFilteredEvents: makeRows(20),
      focusItem: jumpTo('$row-3', 3),
    });
    render(<Harness options={options} />);

    const nearStart = { behavior: 'instant', align: 'start', offset: 32 };
    expect(mocks.scrollToItem).toHaveBeenCalledWith(3, { ...nearStart, stopInView: false });
    expect(mocks.scrollToElement).not.toHaveBeenCalled();
    expect(options.suppressFocusPaginationRef.current).toBe(true);

    const row = makeRow('$row-3');
    await act(async () => {
      area.appendChild(makeRow('$row-2'));
      area.appendChild(row);
      await flushMutations();
    });
    expect(mocks.scrollToElement).toHaveBeenCalledTimes(1);
    expect(mocks.scrollToElement).toHaveBeenCalledWith(row, nearStart);
    // jsdom has no ResizeObserver, so the settle ends at once.
    expect(mocks.retryPagination).toHaveBeenCalledWith({ preserveAnchorIndex: 3 });
    expect(options.suppressFocusPaginationRef.current).toBe(false);
  });

  it('gives up on a row that does not show up within 2000 ms without resuming pagination', async () => {
    fakeTimeouts();
    const area = makeScrollArea();
    const { options, mocks } = setup(area, {
      threadFilteredEvents: makeRows(20),
      focusItem: jumpTo('$row-3', 3),
    });
    render(<Harness options={options} />);

    act(() => {
      vi.advanceTimersByTime(1999);
    });
    expect(options.suppressFocusPaginationRef.current).toBe(true);
    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(options.suppressFocusPaginationRef.current).toBe(false);
    expect(mocks.retryPagination).not.toHaveBeenCalled();

    await act(async () => {
      area.appendChild(makeRow('$row-3'));
      await flushMutations();
    });
    expect(mocks.scrollToElement).not.toHaveBeenCalled();
  });

  it('jumps to nothing in a thread or for a focus that does not ask for it', () => {
    const area = makeScrollArea('$row-3');
    const { options, mocks } = setup(area, {
      threadFilteredEvents: makeRows(20),
      focusItem: { ...jumpTo('$row-3', 3), scrollTo: false },
    });
    options.suppressFocusPaginationRef.current = true;
    const renderer = render(<Harness options={options} />);
    expect(options.suppressFocusPaginationRef.current).toBe(false);

    act(() =>
      renderer.update(
        <Harness options={{ ...options, threadId: '$thread', focusItem: jumpTo('$row-3', 3) }} />
      )
    );
    expect(mocks.scrollToItem).not.toHaveBeenCalled();
    expect(mocks.scrollToElement).not.toHaveBeenCalled();
  });

  it('moves the focus index with its event and aims at the new position while scrollTo holds', () => {
    const rows = makeRows(20);
    const area = makeScrollArea('$row-10');
    const { options, mocks } = setup(area, { threadFilteredEvents: rows });
    const state: FocusState = {};
    const harness = (current: Options) => (
      <FocusHarness options={current} initialFocus={jumpTo('$row-10', 10)} state={state} />
    );
    const renderer = render(harness(options));
    const centred = { behavior: 'instant', align: 'center', offset: undefined, stopInView: false };
    expect(mocks.scrollToItem).toHaveBeenLastCalledWith(10, centred);

    // Five older rows page in above the focused event.
    const moved = [...makeRows(5, '$older'), ...rows];
    options.threadFilteredEventsRef.current = moved;
    act(() => renderer.update(harness({ ...options, threadFilteredEvents: moved })));

    expect(state.shown).toEqual(jumpTo('$row-10', 15));
    expect(mocks.scrollToItem).toHaveBeenLastCalledWith(15, centred);
  });

  it('aims at the closed fold that holds the event, not at the loaded row the focus counted', () => {
    // The room loaded around `$held`, loaded row 16: the focus counts in loaded rows. In the
    // room's rows a closed fold before it is one row, and another, row 10, holds it.
    const rows = makeRows(20);
    const area = makeScrollArea();
    const { options, mocks } = setup(area, {
      threadFilteredEvents: rows,
      foldedRows: new Map([['$held', 10]]),
    });
    const state: FocusState = {};
    render(<FocusHarness options={options} initialFocus={jumpTo('$held', 16)} state={state} />);
    const centred = { behavior: 'instant', align: 'center', offset: undefined, stopInView: false };
    expect(mocks.scrollToItem).toHaveBeenLastCalledWith(10, centred);
    expect(state.shown).toEqual(jumpTo('$held', 10));
  });
});

describe('focus lifetime', () => {
  const highlighted: RoomTimelineFocusItem = {
    eventId: '$row-2',
    index: 2,
    scrollTo: false,
    highlight: true,
  };

  it('ends the highlight and the jump request 2200 ms later', () => {
    fakeTimeouts();
    const { options } = setup(null, { threadFilteredEvents: makeRows(5) });
    const state: FocusState = {};
    render(<FocusHarness options={options} initialFocus={highlighted} state={state} />);

    act(() => {
      vi.advanceTimersByTime(2199);
    });
    expect(state.shown).toBe(highlighted);
    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(state.shown).toEqual({ ...highlighted, highlight: false, scrollTo: false });
  });

  it('leaves a newer focus item alone', () => {
    fakeTimeouts();
    const { options } = setup(null, { threadFilteredEvents: makeRows(5) });
    const state: FocusState = {};
    render(<FocusHarness options={options} initialFocus={highlighted} state={state} />);

    const newer: RoomTimelineFocusItem = { ...highlighted, eventId: '$row-4', index: 4 };
    act(() => {
      vi.advanceTimersByTime(1000);
      state.set?.(newer);
    });
    act(() => {
      vi.advanceTimersByTime(1200);
    });
    expect(state.shown).toBe(newer);
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(state.shown).toEqual({ ...newer, highlight: false });
  });

  it('only replaces the focus item it was started for', () => {
    fakeTimeouts();
    const { options, mocks } = setup(null, { focusItem: highlighted });
    render(<Harness options={options} />);
    act(() => {
      vi.advanceTimersByTime(2200);
    });

    const update = mocks.setFocusItem.mock.calls[0]?.[0];
    if (typeof update !== 'function') throw new Error('Expected a functional update');
    const newer: RoomTimelineFocusItem = { ...highlighted, eventId: '$row-4', index: 4 };
    expect(update(newer)).toBe(newer);
    expect(update(highlighted)).toEqual({ ...highlighted, highlight: false, scrollTo: false });
  });
});

it('treats the bottom of a history window as a reading place, not the live end', () => {
  const area = makeScrollArea('$reply');
  const row = firstRow(area);
  vi.spyOn(area, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 320, 200));
  vi.spyOn(row, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, -100, 320, 300));
  const memory: ThreadReadingMemory = {};
  const atLiveEnd = { current: false };
  function ReadingPlace() {
    useThreadReadingPlace(memory, area, false, atLiveEnd);
    return null;
  }
  render(<ReadingPlace />);
  memory.capture?.();
  expect(memory.place).toEqual({ eventId: '$reply', offset: -100 });
  atLiveEnd.current = true;
  memory.capture?.();
  expect(memory.place).toBeUndefined();
});

it.each(['room', 'thread'] as const)(
  'saves the reply rather than the detached audit at the top of a mixed fold: %s',
  (surface) => {
    const area = makeScrollArea();
    area.style.scrollPaddingTop = '20px';
    stubScrollGeometry(area, { scrollHeight: 1200, clientHeight: 200 }, 400);
    vi.spyOn(area, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 320, 200));
    const tile = document.createElement('div');
    tile.setAttribute('data-quiet-fold-id', '$audit');
    tile.setAttribute('data-quiet-reading-id', '$quiet');
    if (surface === 'room') tile.setAttribute('data-room-row-index', '0');
    area.append(tile);
    vi.spyOn(tile, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, -160, 320, 640));
    const roomMemory = { current: undefined as RoomRowsPlace | undefined };
    const threadMemory: ThreadReadingMemory = {};
    const scrollRef = { current: area };
    const atLiveEnd = { current: false };
    function ReadingPlace({ opening }: { opening?: boolean }) {
      const place = useThreadReturnPlace({
        memoryRef: roomMemory,
        roomId: ROOM,
        eventId: undefined,
        roomRowsShown: surface === 'room',
        latestAtTop: false,
        scrollRef,
      });
      useThreadReadingPlace(
        surface === 'thread' ? threadMemory : undefined,
        area,
        false,
        atLiveEnd
      );
      if (opening)
        expect(place).toMatchObject({ eventId: '$quiet', offset: -160, preserveFold: true });
      return null;
    }
    const reading = render(<ReadingPlace />);
    act(() => reading.unmount());
    const place = surface === 'room' ? roomMemory.current : threadMemory.place;
    expect(place).toMatchObject({
      eventId: '$quiet',
      offset: surface === 'room' ? -160 : -180,
      preserveFold: true,
    });
    if (!place) throw new Error('Expected a saved reading place');
    if (surface === 'room') render(<ReadingPlace opening />);
    const threadTargets = makeTargets(
      surface === 'thread'
        ? {
            ...place,
            requestId: 6,
            threadId: '$thread',
            highlight: false,
            attempts: 0,
            restoreOffset: place.offset,
          }
        : undefined
    );
    const foldedRows = new Map([['$quiet', 0]]);
    const { options, mocks } = setup(area, {
      threadId: surface === 'thread' ? '$thread' : undefined,
      threadTargets,
      foldedRows,
      threadEventIndexMapRef: { current: foldedRows },
      threadFilteredEvents: [{ getId: () => '$audit' } as MatrixEvent],
      ...(surface === 'room' && {
        focusItem: { ...place, index: 0, scrollTo: true, highlight: false },
      }),
    });
    render(<Harness options={options} />);
    expect(mocks.scrollToElement).toHaveBeenCalledWith(tile, {
      align: 'start',
      behavior: 'instant',
      offset: -180,
    });
    expect(mocks.setFocusItem).not.toHaveBeenCalled();
    expect(area.querySelector('[data-message-id]')).toBeNull();
  }
);

it.each(['room', 'thread'] as const)(
  'returns to the same reply after an edit replaces NO_REPLY with a finding: %s',
  (surface) => {
    const area = makeScrollArea('$reply');
    const row = firstRow(area);
    vi.spyOn(row, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 320, 50));
    const place = { eventId: '$reply', offset: -180, preserveFold: true };
    const threadTargets = makeTargets({
      ...place,
      requestId: 6,
      threadId: '$thread',
      highlight: false,
      attempts: 0,
      restoreOffset: place.offset,
    });
    const { options, mocks } = setup(area, {
      threadId: surface === 'thread' ? '$thread' : undefined,
      threadTargets,
      threadEventIndexMapRef: { current: new Map([['$reply', 0]]) },
      threadFilteredEvents: [{ getId: () => '$reply' } as MatrixEvent],
      ...(surface === 'room' && {
        focusItem: { ...place, index: 0, scrollTo: true, highlight: false },
      }),
    });
    render(<Harness options={options} />);
    expect(mocks.scrollToElement).toHaveBeenCalledWith(row, {
      align: 'start',
      behavior: 'instant',
      offset: 0,
    });
    expect(mocks.setFocusItem).not.toHaveBeenCalled();
    if (surface === 'thread') expect(threadTargets.complete).toHaveBeenCalledWith(6, true);
  }
);

describe('jump target in an open thread', () => {
  const target: PendingThreadTarget = {
    requestId: 5,
    threadId: '$thread',
    eventId: '$reply-3',
    highlight: true,
    attempts: 0,
  };

  it('cancels the opening pin, then centres the mounted row and completes the target', () => {
    const area = makeScrollArea('$reply-3');
    const threadTargets = makeTargets(target);
    const cancelThreadBottomSettle = vi.fn();
    const { options, mocks } = setup(area, {
      threadId: '$thread',
      threadTargets,
      cancelThreadBottomSettle,
      threadEventIndexMapRef: { current: new Map([['$reply-3', 3]]) },
    });
    render(<Harness options={options} />);

    expect(mocks.setFocusItem).toHaveBeenCalledWith({
      eventId: '$reply-3',
      index: 3,
      scrollTo: false,
      highlight: true,
    });
    const centredUnlessShown = { align: 'center', behavior: 'instant', stopInView: true };
    expect(mocks.scrollToElement).toHaveBeenCalledWith(firstRow(area), centredUnlessShown);
    expect(threadTargets.complete).toHaveBeenCalledWith(5, true);
    expect(cancelThreadBottomSettle).toHaveBeenCalledBefore(mocks.scrollToElement);
    expect(mocks.scrollToElement).toHaveBeenCalledBefore(threadTargets.complete);
    expect(threadTargets.advanceAttempt).not.toHaveBeenCalled();
  });

  it('scrolls to the quiet tile without focusing the underlying message', () => {
    const area = makeScrollArea();
    const tile = document.createElement('div');
    tile.setAttribute('data-quiet-fold-id', target.eventId);
    area.append(tile);
    const threadTargets = makeTargets({
      ...target,
      highlight: false,
      align: 'start',
      preserveFold: true,
    });
    const { options, mocks } = setup(area, {
      threadId: '$thread',
      threadTargets,
      threadEventIndexMapRef: { current: new Map([['$reply-3', 3]]) },
    });
    render(<Harness options={options} />);

    expect(mocks.setFocusItem).not.toHaveBeenCalled();
    expect(mocks.scrollToElement).toHaveBeenCalledWith(tile, {
      align: 'start',
      behavior: 'instant',
      stopInView: false,
    });
    expect(threadTargets.complete).toHaveBeenCalledWith(5, true);
  });

  it.each([true, false])('only hides rows during the virtual restore jump (lands: %s)', (lands) => {
    vi.stubGlobal('requestAnimationFrame', vi.fn());
    const area = makeScrollArea();
    const pending = { ...target, highlight: false, restoreOffset: -250 };
    const threadTargets = makeTargets();
    const coarseJump = vi.fn(() => true);
    const { options, mocks } = setup(area, {
      threadId: target.threadId,
      threadTargets,
      scrollThreadEventIntoView: coarseJump,
      threadEventIndexMapRef: { current: new Map([[target.eventId, 3]]) },
    });
    function Restore({ tick }: { tick: number }) {
      const { placingThreadRestore } = useRoomFocusScrollController({
        ...options,
        pendingThreadOpenTick: tick,
      });
      return <div hidden={placingThreadRestore} />;
    }
    const view = render(<Restore tick={0} />);
    const hidden = () => view.root.findByType('div').props.hidden;
    expect(hidden()).toBe(false);
    threadTargets.getPending.mockReturnValue(pending);
    act(() => view.update(<Restore tick={1} />));
    expect(coarseJump).toHaveBeenCalledWith(target.eventId, 'start');
    expect(hidden()).toBe(true);
    threadTargets.getPending.mockReturnValue({ ...pending, attempts: 3 });
    if (lands) {
      area.append(firstRow(makeScrollArea(target.eventId)));
      vi.spyOn(firstRow(area), 'getBoundingClientRect').mockReturnValue(
        new DOMRect(0, 0, 500, 400)
      );
      mocks.scrollToElement.mockImplementation(() => {
        expect(hidden()).toBe(true);
        return true;
      });
    }
    act(() => view.update(<Restore tick={2} />));
    expect(threadTargets.complete).toHaveBeenCalledWith(target.requestId, lands);
    if (lands)
      expect(mocks.scrollToElement).toHaveBeenCalledWith(firstRow(area), {
        align: 'start',
        behavior: 'instant',
        offset: -250,
      });
    expect(hidden()).toBe(false);
  });

  it.each([
    [400, -250],
    [160, 0],
  ])('restores the partly visible reply after reflow to %i px at offset %i', (height, offset) => {
    const area = makeScrollArea(target.eventId);
    const row = firstRow(area);
    vi.spyOn(row, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 500, height));
    const threadTargets = makeTargets({ ...target, highlight: false, restoreOffset: -250 });
    const { options, mocks } = setup(area, { threadId: target.threadId, threadTargets });
    render(<Harness options={options} />);
    expect(mocks.scrollToElement).toHaveBeenCalledWith(row, {
      align: 'start',
      behavior: 'instant',
      offset,
    });
    expect(threadTargets.complete).toHaveBeenCalledWith(5, true);
  });

  it('leaves the reader in place when they move before a saved reply can be restored', () => {
    const area = makeScrollArea(target.eventId);
    const threadTargets = makeTargets({ ...target, highlight: false, restoreOffset: -250 });
    const { options, mocks } = setup(area, {
      threadId: target.threadId,
      threadTargets,
      threadUserScrolled: true,
    });
    render(<Harness options={options} />);
    expect(mocks.scrollToElement).not.toHaveBeenCalled();
    expect(threadTargets.complete).toHaveBeenCalledWith(5, false);
  });

  it('discards a target meant for another thread', () => {
    const area = makeScrollArea('$reply-3');
    const threadTargets = makeTargets({ ...target, threadId: '$other-thread' });
    const { options, mocks } = setup(area, { threadId: '$thread', threadTargets });
    render(<Harness options={options} />);

    expect(threadTargets.discard).toHaveBeenCalledWith(5);
    expect(threadTargets.complete).not.toHaveBeenCalled();
    expect(mocks.scrollToElement).not.toHaveBeenCalled();
  });
});

describe('the message being edited', () => {
  it('brings its mounted row into view with a smooth, centred scroll', () => {
    const area = makeScrollArea('$row-4');
    const { options, mocks } = setup(area, { editId: '$row-4' });
    render(<Harness options={options} />);

    expect(mocks.scrollToElement).toHaveBeenCalledWith(firstRow(area), {
      behavior: 'smooth',
      align: 'center',
      stopInView: true,
    });
  });

  it('does nothing while its row is not mounted', () => {
    const { options, mocks } = setup(makeScrollArea('$row-4'), { editId: '$row-9' });
    render(<Harness options={options} />);

    expect(mocks.scrollToElement).not.toHaveBeenCalled();
  });
});

describe('room switch', () => {
  it('never lands a focus of the previous room in the next one', async () => {
    const area = makeScrollArea();
    const roomFocus = jumpTo('$a-5', 5);
    const { options, mocks } = setup(area, {
      threadFilteredEvents: makeRows(20, '$a'),
      focusItem: roomFocus,
    });
    const renderer = render(<Harness options={options} />);
    expect(mocks.scrollToItem).toHaveBeenCalledTimes(1);

    // The reader opens another room before the row showed up; the focus state is unchanged.
    const nextRoom = { ...options, roomId: '!b:example.org', focusScrollResetToken: '!b' };
    act(() => renderer.update(<Harness options={nextRoom} />));
    expect(options.suppressFocusPaginationRef.current).toBe(false);

    await act(async () => {
      area.appendChild(makeRow('$a-5'));
      await flushMutations();
    });
    expect(mocks.scrollToItem).toHaveBeenCalledTimes(1);
    expect(mocks.scrollToElement).not.toHaveBeenCalled();
    expect(mocks.retryPagination).not.toHaveBeenCalled();

    // A focus the next room asks for still jumps.
    act(() => renderer.update(<Harness options={{ ...nextRoom, focusItem: jumpTo('$a-5', 5) }} />));
    expect(mocks.scrollToItem).toHaveBeenCalledTimes(2);
  });
});

describe('unmount', () => {
  it('ends the settle without a pagination retry or a focus update', () => {
    fakeTimeouts();
    const sizes = stubResizeObserver();
    stubAnimationFrames();
    const area = makeScrollArea('$row-10');
    const { options, mocks } = setup(area, {
      threadFilteredEvents: makeRows(20),
      focusItem: jumpTo('$row-10', 10),
    });
    const renderer = render(<Harness options={options} />);
    expect(mocks.scrollToElement).toHaveBeenCalledTimes(1);

    act(() => renderer.unmount());
    act(() => {
      sizes.resizeAll();
      vi.advanceTimersByTime(5000);
    });
    expect(mocks.retryPagination).not.toHaveBeenCalled();
    expect(mocks.setFocusItem).not.toHaveBeenCalled();
    expect(options.suppressFocusPaginationRef.current).toBe(false);
  });

  it('ends the wait for the row without a pagination retry or a focus update', async () => {
    fakeTimeouts();
    const area = makeScrollArea();
    const { options, mocks } = setup(area, {
      threadFilteredEvents: makeRows(20),
      focusItem: jumpTo('$row-10', 10),
    });
    const renderer = render(<Harness options={options} />);

    act(() => renderer.unmount());
    await act(async () => {
      area.appendChild(makeRow('$row-10'));
      await flushMutations();
    });
    act(() => {
      vi.advanceTimersByTime(5000);
    });
    expect(mocks.scrollToElement).not.toHaveBeenCalled();
    expect(mocks.retryPagination).not.toHaveBeenCalled();
    expect(mocks.setFocusItem).not.toHaveBeenCalled();
  });
});

describe('bottom-pin requests', () => {
  const openThread = () => {
    const area = makeScrollArea();
    const scrollTo = vi.fn();
    area.scrollTo = scrollTo;
    const pins = { current: { count: 0, smooth: false } };
    const { options } = setup(area, {
      threadId: '$thread',
      scrollToBottomRef: pins,
    });
    const renderer = render(<Harness options={options} />);
    return { area, options, pins, renderer, scrollTo };
  };

  const openThreadPlacement = () => {
    const area = makeScrollArea();
    const scrollTo = vi.fn((arg?: ScrollToOptions | number, y?: number) => {
      const top = typeof arg === 'number' ? y : arg?.top;
      Object.defineProperty(area, 'scrollTop', { configurable: true, value: top ?? 0 });
    });
    area.scrollTo = scrollTo;
    const options = { scrollElement: area, bottomFollow: createBottomFollowOwner() };
    options.bottomFollow.commitThreadVisit('$thread', true);
    const renderer = render(<OpeningHarness options={options} />);
    return { area, options, renderer, scrollTo };
  };
  function OpeningHarness({
    options,
  }: {
    options: Pick<
      Parameters<typeof useTimelineLiveEnd>[0],
      'scrollElement' | 'bottomFollow' | 'readMeasurementCorrectionPx'
    >;
  }) {
    useTimelineLiveEnd({
      ...options,
      surface: 'thread',
      itemCount: 20,
      threadOpening: {
        visit: '$thread',
        hasRows: true,
        setAtBottom: () => undefined,
        scrollThreadToEnd: () => {
          const area = options.scrollElement;
          area?.scrollTo({ top: area.scrollHeight - area.clientHeight, behavior: 'instant' });
        },
      },
    });
    return null;
  }

  it('pins a thread opened at its newest row again when its rows grow below the view', () => {
    const { area, options, renderer, scrollTo } = openThreadPlacement();
    const settled = options;
    act(() => renderer.update(<OpeningHarness options={settled} />));
    scrollTo.mockClear();

    // The rows measured taller than estimated, and the commit that renders the measurement
    // changes nothing else: the bottom is 440 px below the view.
    Object.defineProperty(area, 'scrollHeight', { configurable: true, value: 1300 });
    Object.defineProperty(area, 'clientHeight', { configurable: true, value: 860 });
    act(() => renderer.update(<OpeningHarness options={{ ...settled }} />));
    expect(scrollTo).toHaveBeenLastCalledWith({ top: 440, behavior: 'instant' });

    // At the bottom nothing moves; after the reader's own scroll the pin is over.
    Object.defineProperty(area, 'scrollTop', { configurable: true, value: 440 });
    scrollTo.mockClear();
    act(() => renderer.update(<OpeningHarness options={{ ...settled }} />));
    expect(scrollTo).not.toHaveBeenCalled();
    // A script or assistive technology moved the view up, without a gesture: it stays there.
    Object.defineProperty(area, 'scrollTop', { configurable: true, value: 200 });
    act(() => renderer.update(<OpeningHarness options={{ ...settled }} />));
    expect(scrollTo).not.toHaveBeenCalled();
    Object.defineProperty(area, 'scrollTop', { configurable: true, value: 100 });
    act(() => renderer.update(<OpeningHarness options={{ ...settled }} />));
    expect(scrollTo).not.toHaveBeenCalled();

    // Once scrolled, subsequent renders do not force layout reads for placement.
    const readHeight = vi.fn(() => 1300);
    const readClient = vi.fn(() => 860);
    const readTop = vi.fn(() => 100);
    Object.defineProperties(area, {
      scrollHeight: { configurable: true, get: readHeight },
      clientHeight: { configurable: true, get: readClient },
      scrollTop: { configurable: true, get: readTop },
    });
    act(() => renderer.update(<OpeningHarness options={{ ...settled }} />));
    expect(readHeight).not.toHaveBeenCalled();
    expect(readClient).not.toHaveBeenCalled();
    expect(readTop).not.toHaveBeenCalled();
  });

  it.each([
    { extraScroll: 0, shouldPin: true },
    { extraScroll: -20, shouldPin: false },
  ])(
    'keeps opening ownership after measurement corrections, extra scroll $extraScroll',
    ({ extraScroll, shouldPin }) => {
      const { area, options, renderer, scrollTo } = openThreadPlacement();
      let correction = 0;
      const settled = {
        ...options,
        readMeasurementCorrectionPx: () => correction,
      };
      Object.defineProperties(area, {
        scrollHeight: { configurable: true, value: 1300 },
        clientHeight: { configurable: true, value: 860 },
        scrollTop: { configurable: true, value: 440 },
      });
      act(() => renderer.update(<OpeningHarness options={settled} />));
      scrollTo.mockClear();

      // The same measurement pass grows some rows and shrinks six others by 10 px each.
      // The list corrects the scroll upward by 60 px before rendering its larger height.
      correction = -60;
      Object.defineProperties(area, {
        scrollHeight: { configurable: true, value: 1402 },
        scrollTop: { configurable: true, value: 380 + extraScroll },
      });
      act(() => renderer.update(<OpeningHarness options={settled} />));
      if (shouldPin) {
        expect(scrollTo).toHaveBeenLastCalledWith({ top: 542, behavior: 'instant' });
      } else {
        expect(scrollTo).not.toHaveBeenCalled();
      }
    }
  );

  it.each([
    'follow',
    'room opening',
    'reader cancels',
    'first commit is release',
    'hold re-engages',
    'new count',
    'held list end',
  ] as const)(
    'applies a held footer pin after the real core release write (%s)',
    async (result) => {
      const roomOpening = result === 'room opening';
      const area = makeScrollArea();
      let height = 1000;
      Object.defineProperties(area, {
        scrollHeight: { get: () => height },
        clientHeight: { value: 400 },
      });
      const scrollTo = vi.fn((options?: ScrollToOptions | number, y?: number) => {
        const top = typeof options === 'number' ? y : options?.top;
        area.scrollTop = top ?? area.scrollTop;
      });
      area.scrollTo = scrollTo;
      const coreWrite = vi.fn((top: number) => {
        area.scrollTop = top;
      });
      let reportOffset!: (offset: number, isScrolling: boolean) => void;
      const viewport = new Virtualizer<HTMLDivElement, HTMLElement>({
        count: 10,
        estimateSize: () => 100,
        getScrollElement: () => area,
        initialOffset: 600,
        observeElementRect: () => undefined,
        observeElementOffset: (_instance, cb) => {
          reportOffset = cb;
          return undefined;
        },
        scrollToFn: coreWrite,
      });
      const stop = viewport._didMount();
      viewport._willUpdate();
      coreWrite.mockClear();
      const scrollToIndex = vi.spyOn(viewport, 'scrollToIndex');
      // Bank and release through the patched core's real overscroll hold path.
      const bankHold = (delta: number) => {
        reportOffset(-1, false);
        expect(applyVirtualizerScrollAdjustment(viewport, delta)).toBe(true);
        expect(readVirtualizerHoldOffset(viewport)).toBe(delta);
      };
      const releaseHold = () => reportOffset(area.scrollTop, false);
      bankHold(30);
      const ownsHeldOffset = () => readVirtualizerHoldOffset(viewport) !== 0;
      const widthReflowRef = { current: { ownsHeldOffset } };
      const { options } = setup(area, { ownsHeldOffset });
      const bottomFollow = createBottomFollowOwner(() => options.scrollToBottomRef.current.count);
      options.bottomFollow = bottomFollow;
      function FooterHarness() {
        useRoomFocusScrollController(options);
        useTimelineLiveEnd({
          surface: roomOpening ? 'room' : 'thread',
          opensAtLatest: roomOpening,
          itemCount: 10,
          scrollElement: area,
          virtualizer: viewport,
          bottomFollow,
          widthReflowRef,
          scrollToBottomRef: options.scrollToBottomRef,
        });
        return null;
      }
      const renderer = render(<FooterHarness />);
      try {
        height += 70;
        requestBottomPin(options.scrollToBottomRef, false, {
          footerPinDeferred: result === 'first commit is release',
        });
        if (result !== 'first commit is release') act(() => renderer.update(<FooterHarness />));
        expect(scrollToIndex).not.toHaveBeenCalled();
        expect(scrollTo).not.toHaveBeenCalled();
        expect(area.scrollTop).toBe(600);

        const notify = vi.fn((_instance: typeof viewport, sync: boolean) => {
          expect(sync).toBe(true);
          expect(ownsHeldOffset()).toBe(false);
          expect(coreWrite).not.toHaveBeenCalled();
          act(() => renderer.update(<FooterHarness />));
        });
        viewport.setOptions({ ...viewport.options, onChange: notify });
        releaseHold();
        expect(notify).toHaveBeenCalledOnce();
        if (roomOpening) {
          expect(scrollToIndex).toHaveBeenCalledExactlyOnceWith(9, { align: 'end' });
          // The opening index command runs in the release commit, before the banked offset write.
          expect(coreWrite.mock.calls.map(([top]) => top)).toEqual([670, 630]);
        } else {
          expect(coreWrite).toHaveBeenCalledOnce();
        }
        expect(area.scrollTop).toBe(630);
        expect(scrollTo).not.toHaveBeenCalled();

        if (result === 'reader cancels') {
          act(() => {
            area.dispatchEvent(new WheelEvent('wheel'));
          });
          area.scrollTop = 570;
        } else if (result === 'new count') {
          // Change only the generation to exercise its guard independently of object identity.
          options.scrollToBottomRef.current.count++;
        } else if (result === 'hold re-engages') {
          bankHold(10);
        } else if (result === 'held list end') {
          options.listHeightHeld = true;
          options.pendingListShrinkPx = () => 40;
          act(() => renderer.update(<FooterHarness />));
        }
        await Promise.resolve();
        if (result === 'hold re-engages') {
          expect(area.scrollTop).toBe(630);
          expect(scrollTo).not.toHaveBeenCalled();
          coreWrite.mockClear();
          releaseHold();
          expect(area.scrollTop).toBe(640);
          await Promise.resolve();
        }
        const followed = [
          'follow',
          'room opening',
          'hold re-engages',
          'first commit is release',
        ].includes(result);
        expect(area.scrollTop).toBe(followed ? 670 : result === 'reader cancels' ? 570 : 630);
        if (result !== 'new count') act(() => renderer.update(<FooterHarness />));
        expect(scrollTo).toHaveBeenCalledTimes(followed ? 1 : 0);
      } finally {
        stop();
      }
    }
  );

  it('takes an unheld footer request synchronously and only once', () => {
    const area = makeScrollArea();
    area.scrollTo = vi.fn();
    Object.defineProperties(area, { scrollHeight: { value: 1040 }, clientHeight: { value: 400 } });
    const { options } = setup(area, { ownsHeldOffset: () => false });
    const renderer = render(<Harness options={options} />);
    requestBottomPin(options.scrollToBottomRef, false, { footerPinDeferred: false });
    act(() => renderer.update(<Harness options={options} />));
    expect(area.scrollTo).toHaveBeenCalledExactlyOnceWith({ top: 640, behavior: 'instant' });
    act(() => renderer.update(<Harness options={options} />));
    expect(area.scrollTo).toHaveBeenCalledOnce();
  });

  it('applies a later request once, smoothly when it asks so', () => {
    const { options, pins, renderer, scrollTo } = openThread();
    const settled = options;
    act(() => renderer.update(<Harness options={settled} />));
    scrollTo.mockClear();

    pins.current = { count: pins.current.count + 1, smooth: true };
    act(() => renderer.update(<Harness options={{ ...settled }} />));
    act(() => renderer.update(<Harness options={{ ...settled }} />));
    expect(scrollTo).toHaveBeenCalledTimes(1);
    expect(scrollTo).toHaveBeenCalledWith({ top: 0, behavior: 'smooth' });
  });

  /** A scroll area whose geometry the test sets, with frames it runs one at a time. */
  const geometry = (area: HTMLElement, sizes: { scrollHeight: number; clientHeight: number }) => {
    stubScrollGeometry(area, sizes);
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) =>
      frames.push(callback)
    );
    const nextFrame = () => frames.splice(0).forEach((callback) => callback(0));
    return { nextFrame };
  };

  const smoothPin = () => {
    const opened = openThread();
    const { area } = opened;
    const sizes = { scrollHeight: 2000, clientHeight: 500 };
    const { nextFrame } = geometry(area, sizes);
    area.scrollTop = 1400;
    const bottomFollow = createBottomFollowOwner(() => opened.pins.current.count);
    const settled = { ...opened.options, bottomFollow };
    act(() => opened.renderer.update(<Harness options={settled} />));
    opened.scrollTo.mockClear();
    opened.pins.current = { count: opened.pins.current.count + 1, smooth: true };
    act(() => opened.renderer.update(<Harness options={{ ...settled }} />));
    return { ...opened, nextFrame, settled, sizes, bottomFollow };
  };

  it('finishes a smooth pin at once when it stops short of the end', () => {
    const { area, nextFrame, scrollTo, sizes } = smoothPin();
    expect(scrollTo).toHaveBeenCalledWith({ top: 1500, behavior: 'smooth' });
    // The composer's typing line moves the position by a write, which stops the animation, and
    // the reader's own message grows the end past where it aimed.
    area.scrollTop = 1424;
    sizes.scrollHeight = 2068;
    // It starts a frame after the request, and stopped when a frame finds it where it was.
    nextFrame();
    nextFrame();
    expect(scrollTo).toHaveBeenCalledTimes(1);
    nextFrame();
    expect(scrollTo).toHaveBeenLastCalledWith({ top: 1568, behavior: 'instant' });
  });

  it('leaves a smooth pin that reaches the end, or that a gesture or a newer request ended', () => {
    const reached = smoothPin();
    reached.area.scrollTop = 1500;
    [1, 2, 3, 4].forEach(reached.nextFrame);
    expect(reached.scrollTo).toHaveBeenCalledTimes(1);
    act(() => reached.renderer.unmount());

    const gesture = smoothPin();
    gesture.area.scrollTop = 1424;
    gesture.bottomFollow.disarm();
    [1, 2, 3, 4].forEach(gesture.nextFrame);
    expect(gesture.scrollTo).toHaveBeenCalledTimes(1);
    act(() => gesture.renderer.unmount());

    const jumped = smoothPin();
    jumped.area.scrollTop = 1424;
    jumped.nextFrame();
    jumped.nextFrame();
    // A jump to an older message moves the position up while the pin waits.
    jumped.area.scrollTop = 300;
    [1, 2, 3].forEach(jumped.nextFrame);
    expect(jumped.scrollTo).toHaveBeenCalledTimes(1);
  });

  it('skips a request the shared bottom-follow owner canceled', () => {
    const { options, pins, renderer, scrollTo } = openThread();
    const settled = options;
    act(() => renderer.update(<Harness options={settled} />));
    scrollTo.mockClear();

    pins.current = { count: pins.current.count + 1, smooth: false };
    const bottomFollow = createBottomFollowOwner(() => pins.current.count);
    bottomFollow.disarm();
    act(() => renderer.update(<Harness options={{ ...settled, bottomFollow }} />));
    expect(scrollTo).not.toHaveBeenCalled();
  });
});
