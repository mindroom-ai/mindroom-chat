// @vitest-environment jsdom
import { useLayoutEffect, useReducer } from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import type { VirtualItem } from '@tanstack/react-virtual';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createBottomFollowOwner, requestBottomPin } from './bottomFollowOwner';
import { LiveReplyStore } from '../messages/live/liveReplyStore';
import { isDisclosureRevealActive } from '../ui/disclosureReveal';
import { READER_INTENT_EVENTS } from './scrollQuiescence';
import type { TimelineScrollLedgerController } from './timelineScrollLedgerController';
import { contentResizeEntries, ingestLiveFrame } from './test-utils/liveEndFixture';
import {
  computeHeldEndSpacer,
  isAtHeldListEnd,
  useHeldRowsLayout,
  useThreadOpeningPin,
  useTimelineLiveEnd,
  type HeldRowsLayout,
  type HeldRowsLayoutLedger,
} from './timelineLiveEnd';

vi.mock('../ui/disclosureReveal', () => ({
  isDisclosureRevealActive: vi.fn(() => false),
}));

const ROOM = '!room:example';

const makeBox = (top: number, bottom: number) =>
  ({ getBoundingClientRect: () => ({ top, bottom }) }) as unknown as HTMLElement;

const stubPadding = (paddingTop: string, paddingBottom: string) =>
  vi.spyOn(globalThis, 'getComputedStyle').mockReturnValue({
    paddingTop,
    paddingBottom,
  } as unknown as CSSStyleDeclaration);

const makeVirtualItem = (index: number, end: number): VirtualItem => ({
  index,
  key: index,
  start: index * 100,
  size: end - index * 100,
  end,
  lane: 0,
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.mocked(isDisclosureRevealActive).mockReturnValue(false);
});

describe('computeHeldEndSpacer', () => {
  it('returns 0 when growth is non-positive or inputs are non-finite', () => {
    expect(computeHeldEndSpacer(undefined, 500, null, null, true)).toBe(0);
    expect(computeHeldEndSpacer(Number.NaN, 500, null, null, true)).toBe(0);
    expect(computeHeldEndSpacer(500, 500, null, null, true)).toBe(0);
    expect(computeHeldEndSpacer(420, 500, null, null, true)).toBe(0);
  });

  it('subtracts bottom slack for startAligned layouts and caps at 0', () => {
    stubPadding('0px', '60px');
    // content bottom 800, inner bottom 540, paddingBottom 60 => 200 px slack.
    const content = makeBox(0, 800);
    const inner = makeBox(40, 540);
    expect(computeHeldEndSpacer(650, 500, inner, content, true)).toBe(0);
    expect(computeHeldEndSpacer(700, 500, inner, content, true)).toBe(0);
    expect(computeHeldEndSpacer(760, 500, inner, content, true)).toBe(60);
  });

  it('subtracts top slack for end-aligned layouts and caps at 0', () => {
    stubPadding('60px', '60px');
    // inner top 220, content top 0, paddingTop 60 => 160 px slack.
    const content = makeBox(0, 800);
    const inner = makeBox(220, 720);
    expect(computeHeldEndSpacer(640, 500, inner, content, false)).toBe(0);
    expect(computeHeldEndSpacer(700, 500, inner, content, false)).toBe(40);
  });

  it('returns raw growth when DOM geometry is unavailable', () => {
    expect(computeHeldEndSpacer(580, 500, null, null, true)).toBe(80);
  });
});

describe('useTimelineLiveEnd unified ResizeObserver and listeners', () => {
  const stubResizeObserver = () => {
    const state = {
      count: 0,
      observed: [] as Element[],
      resize: undefined as ((entries: ResizeObserverEntry[]) => void) | undefined,
    };
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(callback: (entries: ResizeObserverEntry[]) => void) {
          state.count += 1;
          state.resize = callback;
        }

        observe = (target: Element) => {
          state.observed.push(target);
        };

        disconnect = vi.fn();
      }
    );
    return state;
  };

  const createTrackedScroller = (onFollow?: () => void) => {
    const listeners = new Map<string, Set<() => void>>();
    const addCounts = new Map<string, number>();
    let top = 600;
    const events: string[] = [];
    const scroller = {
      scrollHeight: 1000,
      clientHeight: 400,
      get scrollTop() {
        return top;
      },
      set scrollTop(value: number) {
        events.push(`clamp:${value}`);
        top = value;
      },
      setScrollTopSilent(value: number) {
        top = value;
      },
      addEventListener: vi.fn((type: string, listener: () => void) => {
        addCounts.set(type, (addCounts.get(type) ?? 0) + 1);
        const set = listeners.get(type) ?? new Set<() => void>();
        set.add(listener);
        listeners.set(type, set);
      }),
      removeEventListener: vi.fn((type: string, listener: () => void) => {
        listeners.get(type)?.delete(listener);
      }),
      scrollTo: vi.fn(({ top: nextTop }: { top: number }) => {
        events.push(`follow:${nextTop}`);
        top = nextTop;
        onFollow?.();
      }),
      dispatch: (type: string) => listeners.get(type)?.forEach((listener) => listener()),
    };
    return { scroller, events, addCounts };
  };

  it.each([30, 1])(
    'disarms after scrolling away in %dpx steps and rejects the canceled generation',
    (step) => {
      const request = { current: { count: 0, smooth: false } };
      const owner = createBottomFollowOwner(() => request.current.count);
      const { scroller } = createTrackedScroller();
      const scrollElement = scroller as unknown as HTMLElement;
      function Harness() {
        useTimelineLiveEnd({
          surface: 'thread',
          itemCount: 5,
          bottomFollow: owner,
          scrollElement,
          scrollToBottomRef: request,
        });
        return null;
      }
      let renderer: ReactTestRenderer | undefined;
      act(() => {
        renderer = create(<Harness />);
      });
      owner.arm();
      request.current.count = 1;
      for (let distance = step; distance < 33; distance += step) {
        scroller.setScrollTopSilent(600 - distance);
        act(() => scroller.dispatch('scroll'));
      }
      expect(owner.isArmed()).toBe(false);
      expect(owner.shouldApply(1)).toBe(false);
      act(() => renderer?.update(<Harness />));
      expect(scroller.scrollTo).not.toHaveBeenCalled();
      owner.arm();
      request.current.count = 2;
      act(() => renderer?.update(<Harness />));
      expect(scroller.scrollTo).toHaveBeenCalledWith({ behavior: 'instant', top: 600 });
      act(() => renderer?.unmount());
    }
  );

  it('does not treat a one-shot footer correction as a live-end pin', () => {
    const { scroller } = createTrackedScroller();
    const scrollToBottomRef = {
      current: { count: 0, smooth: false, footerPinDeferred: false },
    };
    function Harness() {
      useTimelineLiveEnd({
        surface: 'thread',
        itemCount: 2,
        scrollElement: scroller as unknown as HTMLDivElement,
        scrollToBottomRef,
      });
      return null;
    }
    let renderer!: ReactTestRenderer;
    act(() => {
      renderer = create(<Harness />);
    });
    scroller.scrollHeight += 40;
    scrollToBottomRef.current = {
      count: 1,
      smooth: false,
      footerPinDeferred: false,
    };
    act(() => renderer.update(<Harness />));
    expect(scroller.scrollTo).not.toHaveBeenCalled();
    act(() => renderer.unmount());
  });

  it('runs streaming-growth follow before end clamp inside one shared ResizeObserver', () => {
    const ro = stubResizeObserver();

    let pending = 0;
    const { scroller, events } = createTrackedScroller(() => {
      pending = 62;
    });
    const content = {} as HTMLElement;
    const probe = {} as HTMLElement;
    const liveReplies = new LiveReplyStore();
    const atLiveEndRef = { current: true };

    function Harness() {
      useTimelineLiveEnd({
        scrollElement: scroller as unknown as HTMLElement,
        contentRef: { current: content },
        footerProbeRef: { current: probe },
        atLiveEndRef,
        liveReplies,
        roomId: ROOM,
        pendingListShrinkPx: () => pending,
      });
      return null;
    }

    let renderer: ReactTestRenderer | undefined;
    act(() => {
      renderer = create(<Harness />);
    });
    expect(ro.count).toBe(1);
    expect(ro.observed).toEqual([content, probe]);

    act(() => ro.resize?.(contentResizeEntries(content, 1000)));

    ingestLiveFrame(liveReplies, ROOM, 0);
    scroller.scrollHeight = 1150;
    act(() => ro.resize?.(contentResizeEntries(content, 1150)));

    // Follow ran first (to 750), then clamp ran in the same RO pass (to 688).
    expect(events).toEqual(['follow:750', 'clamp:688']);
    expect(scroller.scrollTop).toBe(688);

    act(() => renderer?.unmount());
    liveReplies.clear();
  });

  it.each([false, true])(
    'follows growth after footer resize only if the reader scrolls to the end (%s)',
    (scrollToEnd) => {
      const ro = stubResizeObserver();
      const { scroller } = createTrackedScroller();
      scroller.setScrollTopSilent(500);
      const content = {} as HTMLElement;
      const probe = {} as HTMLElement;
      const liveReplies = new LiveReplyStore();

      function Harness() {
        useTimelineLiveEnd({
          scrollElement: scroller as unknown as HTMLElement,
          contentRef: { current: content },
          footerProbeRef: { current: probe },
          atLiveEndRef: { current: true },
          liveReplies,
          roomId: ROOM,
          matchesReply: (replyId) => replyId === '$reply',
        });
        return null;
      }

      let renderer: ReactTestRenderer | undefined;
      act(() => {
        renderer = create(<Harness />);
      });
      act(() => ro.resize?.(contentResizeEntries(content, 1000)));

      // Footer padding increases scrollHeight without changing the content box.
      scroller.scrollHeight = 1080;
      act(() => ro.resize?.([{ target: probe } as never]));
      expect(scroller.scrollTo).not.toHaveBeenCalled();
      expect(scroller.scrollTop).toBe(500);

      if (scrollToEnd) {
        scroller.setScrollTopSilent(680);
        act(() => scroller.dispatch('scroll'));
      }

      ingestLiveFrame(liveReplies, ROOM, 0);
      scroller.scrollHeight = 1230;
      act(() => ro.resize?.(contentResizeEntries(content, 1150)));

      if (scrollToEnd) {
        expect(scroller.scrollTo).toHaveBeenCalledExactlyOnceWith({
          top: 830,
          behavior: 'instant',
        });
      } else {
        expect(scroller.scrollTo).not.toHaveBeenCalled();
      }
      expect(scroller.scrollTop).toBe(scrollToEnd ? 830 : 500);

      act(() => renderer?.unmount());
      liveReplies.clear();
    }
  );

  it('skips follow during an active disclosure reveal while still running end clamp', () => {
    const ro = stubResizeObserver();

    const { scroller } = createTrackedScroller();
    const content = {} as HTMLElement;
    const probe = {} as HTMLElement;
    const liveReplies = new LiveReplyStore();
    const atLiveEndRef = { current: true };
    let pending = 0;

    function Harness() {
      useTimelineLiveEnd({
        scrollElement: scroller as unknown as HTMLElement,
        contentRef: { current: content },
        footerProbeRef: { current: probe },
        atLiveEndRef,
        liveReplies,
        roomId: ROOM,
        pendingListShrinkPx: () => pending,
      });
      return null;
    }

    let renderer: ReactTestRenderer | undefined;
    act(() => {
      renderer = create(<Harness />);
    });
    act(() => ro.resize?.(contentResizeEntries(content, 1000)));

    ingestLiveFrame(liveReplies, ROOM, 0);
    vi.mocked(isDisclosureRevealActive).mockReturnValue(true);
    pending = 62;
    scroller.scrollHeight = 1200;
    scroller.setScrollTopSilent(800);
    act(() => ro.resize?.(contentResizeEntries(content, 1200)));

    expect(scroller.scrollTo).not.toHaveBeenCalled();
    expect(scroller.scrollTop).toBe(738);

    // Reveal finishes: framesAtGesture refreshed during reveal, so non-framed growth stays put.
    vi.mocked(isDisclosureRevealActive).mockReturnValue(false);
    pending = 0;
    scroller.scrollHeight = 1300;
    act(() => ro.resize?.(contentResizeEntries(content, 1300)));
    expect(scroller.scrollTo).not.toHaveBeenCalled();

    act(() => renderer?.unmount());
    liveReplies.clear();
  });

  it('shares one READER_INTENT_EVENTS registration and attaches when contentRef is null', () => {
    const ro = stubResizeObserver();

    const { scroller, addCounts } = createTrackedScroller();
    const content = {} as HTMLElement;
    const liveReplies = new LiveReplyStore();
    const atLiveEndRef = { current: true };
    const onReaderGesture = vi.fn();
    const cancelScroll = vi.fn();

    function WithContent() {
      useTimelineLiveEnd({
        surface: 'room',
        itemCount: 5,
        virtualizer: { scrollToIndex: vi.fn(), cancelScroll },
        opensAtLatest: true,
        scrollElement: scroller as unknown as HTMLElement,
        scrollToBottomRef: { current: { count: 0, smooth: false } },
        committedView: '!room||classic',
        onReaderGesture,
        contentRef: { current: content },
        atLiveEndRef,
        liveReplies,
        roomId: ROOM,
      });
      return null;
    }

    let renderer: ReactTestRenderer | undefined;
    act(() => {
      renderer = create(<WithContent />);
    });
    for (const name of READER_INTENT_EVENTS) {
      expect(addCounts.get(name)).toBe(1);
    }

    act(() => ro.resize?.(contentResizeEntries(content, 1000)));
    ingestLiveFrame(liveReplies, ROOM, 0);
    act(() => scroller.dispatch('pointerdown'));
    expect(cancelScroll).toHaveBeenCalledTimes(1);
    expect(onReaderGesture).toHaveBeenCalledTimes(1);

    // framesAtGesture advanced on pointerdown, so growth with no newer frame does not follow.
    scroller.scrollHeight = 1150;
    act(() => ro.resize?.(contentResizeEntries(content, 1150)));
    expect(scroller.scrollTo).not.toHaveBeenCalled();
    act(() => renderer?.unmount());

    // Without contentRef.current, reader-intent listeners still attach and no RO is created.
    ro.count = 0;
    const nullContent = createTrackedScroller();
    const onNullContentGesture = vi.fn();
    function WithoutContent() {
      useTimelineLiveEnd({
        surface: 'room',
        itemCount: 5,
        virtualizer: { scrollToIndex: vi.fn(), cancelScroll: vi.fn() },
        opensAtLatest: true,
        scrollElement: nullContent.scroller as unknown as HTMLElement,
        scrollToBottomRef: { current: { count: 0, smooth: false } },
        committedView: '!room||classic',
        onReaderGesture: onNullContentGesture,
        contentRef: { current: null },
      });
      return null;
    }

    act(() => {
      renderer = create(<WithoutContent />);
    });
    expect(ro.count).toBe(0);
    for (const name of READER_INTENT_EVENTS) {
      expect(nullContent.addCounts.get(name)).toBe(1);
    }
    act(() => nullContent.scroller.dispatch('wheel'));
    expect(onNullContentGesture).toHaveBeenCalledTimes(1);
    act(() => renderer?.unmount());
    liveReplies.clear();
  });

  it('avoids matchesReply scans on gesture resets and ignores unrelated retained replies during growth checks', () => {
    const ro = stubResizeObserver();
    const { scroller } = createTrackedScroller(() => scroller.dispatch('scroll'));
    const content = {} as HTMLElement;
    const liveReplies = new LiveReplyStore();
    const atLiveEndRef = { current: true };
    const bottomFollow = createBottomFollowOwner();

    // Retained finished unrelated reply whose watermark survives drop() until expiry.
    ingestLiveFrame(liveReplies, ROOM, 0, '$unrelated-finished');
    liveReplies.drop(ROOM, '$unrelated-finished');

    const matchesReply = vi.fn((id: string) => id === '$thread-reply');

    function Harness() {
      useTimelineLiveEnd({
        surface: 'thread',
        itemCount: 5,
        virtualizer: { scrollToIndex: vi.fn(), cancelScroll: vi.fn() },
        opensAtLatest: true,
        scrollElement: scroller as unknown as HTMLElement,
        scrollToBottomRef: { current: { count: 0, smooth: false } },
        committedView: '!room|$thread|threaded',
        contentRef: { current: content },
        atLiveEndRef,
        bottomFollow,
        liveReplies,
        matchesReply,
        roomId: ROOM,
      });
      return null;
    }

    let renderer: ReactTestRenderer | undefined;
    act(() => {
      renderer = create(<Harness />);
    });
    act(() => ro.resize?.(contentResizeEntries(content, 1000)));
    expect(matchesReply).not.toHaveBeenCalled();

    // Reader gestures and scroll-away watermark resets must not scan retained replies.
    act(() => scroller.dispatch('wheel'));
    act(() => scroller.dispatch('pointerdown'));
    act(() => scroller.dispatch('touchstart'));
    act(() => scroller.dispatch('touchmove'));
    expect(matchesReply).not.toHaveBeenCalled();

    // Growth with no newer live frame short-circuits in O(1) without calling matchesReply.
    scroller.scrollHeight = 1080;
    act(() => ro.resize?.(contentResizeEntries(content, 1080)));
    expect(matchesReply).not.toHaveBeenCalled();
    expect(scroller.scrollTo).not.toHaveBeenCalled();

    // Re-settle at bottom edge before streaming frames arrive.
    scroller.scrollTop = scroller.scrollHeight - scroller.clientHeight;
    act(() => scroller.dispatch('scroll'));
    expect(matchesReply).not.toHaveBeenCalled();

    // A new unrelated frame only evaluates the newer unrelated reply, never the older retained one.
    ingestLiveFrame(liveReplies, ROOM, 0, '$unrelated-live');
    scroller.scrollHeight = 1160;
    act(() => ro.resize?.(contentResizeEntries(content, 1160)));
    expect(matchesReply.mock.calls).toEqual([['$unrelated-live']]);
    expect(scroller.scrollTo).not.toHaveBeenCalled();

    // Re-settle at bottom edge, then a matching reply frame arrives and growth follows to the end.
    matchesReply.mockClear();
    scroller.scrollTop = scroller.scrollHeight - scroller.clientHeight;
    act(() => scroller.dispatch('scroll'));
    ingestLiveFrame(liveReplies, ROOM, 0, '$thread-reply');
    scroller.scrollHeight = 1280;
    act(() => ro.resize?.(contentResizeEntries(content, 1280)));
    expect(matchesReply).not.toHaveBeenCalledWith('$unrelated-finished');
    expect(matchesReply).toHaveBeenCalledWith('$thread-reply');
    expect(scroller.scrollTo).toHaveBeenCalledWith({ top: 880, behavior: 'instant' });

    act(() => renderer?.unmount());
    liveReplies.clear();
  });

  it('follows post-measurement growth of a live edit after manual scroll to the exact bottom edge without live frames', () => {
    const ro = stubResizeObserver();
    const { scroller } = createTrackedScroller(() => scroller.dispatch('scroll'));
    const content = {} as HTMLElement;
    const contentRef = { current: content };
    const liveReplies = new LiveReplyStore();
    const atLiveEndRef = { current: true };
    const scrollToBottomRef = { current: { count: 0, smooth: false } };
    const bottomFollow = createBottomFollowOwner(() => scrollToBottomRef.current.count);
    const virtualizer = {
      scrollToIndex: vi.fn(() => {
        scroller.scrollTo({ top: Math.max(0, scroller.scrollHeight - scroller.clientHeight) });
      }),
      cancelScroll: vi.fn(),
    };
    let itemCount = 10;

    function ClassicRoom() {
      useTimelineLiveEnd({
        surface: 'room',
        itemCount,
        virtualizer,
        opensAtLatest: true,
        scrollElement: scroller as unknown as HTMLElement,
        scrollToBottomRef,
        committedView: '!room||classic',
        contentRef,
        atLiveEndRef,
        bottomFollow,
        liveReplies,
        roomId: ROOM,
      });
      return null;
    }

    let renderer: ReactTestRenderer | undefined;
    act(() => {
      renderer = create(<ClassicRoom />);
    });
    act(() => ro.resize?.(contentResizeEntries(content, 1000)));

    // 1. Reader wheels up, then wheels back to the exact bottom edge (unarmed follow).
    act(() => {
      scroller.dispatch('wheel');
      scroller.setScrollTopSilent(400);
      scroller.dispatch('scroll');
      scroller.setScrollTopSilent(600);
      scroller.dispatch('scroll');
    });
    expect(bottomFollow.isArmed()).toBe(false);
    expect(bottomFollow.isFollowing(scroller)).toBe(true);

    // 2. Short top-level message arrives and settles at the bottom.
    itemCount = 11;
    scroller.scrollHeight = 1060;
    requestBottomPin(scrollToBottomRef, true, { followGrowth: true });
    act(() => renderer?.update(<ClassicRoom />));
    act(() => ro.resize?.(contentResizeEntries(content, 1060)));
    expect(scroller.scrollTop).toBe(660);
    expect(bottomFollow.isArmed()).toBe(false);

    // 3. Multi-paragraph m.replace edit arrives (no ephemeral live frames):
    // Commit 1 renders the new text before TanStack's row ResizeObserver measures the taller row.
    scroller.scrollTo.mockClear();
    virtualizer.scrollToIndex.mockClear();
    requestBottomPin(scrollToBottomRef, false, { followGrowth: true });
    act(() => renderer?.update(<ClassicRoom />));
    expect(scroller.scrollTop).toBe(660);

    // Commit 2: TanStack measures the taller edited row (+240 px) and re-renders.
    virtualizer.scrollToIndex.mockClear();
    scroller.scrollTo.mockClear();
    scroller.scrollHeight = 1300;
    act(() => renderer?.update(<ClassicRoom />));
    expect(virtualizer.scrollToIndex).toHaveBeenCalledExactlyOnceWith(10, { align: 'end' });
    expect(scroller.scrollTop).toBe(900);

    // 3b. A one-shot footer correction during the edit must not clear the active edit pin.
    requestBottomPin(scrollToBottomRef, false, { footerPinDeferred: false });
    act(() => renderer?.update(<ClassicRoom />));

    // 4. Subsequent RO-only growth (e.g. async media/layout inside the edited message, no commit,
    // no live frames) also stays at the bottom edge while the edit pin is still active.
    scroller.scrollTo.mockClear();
    scroller.scrollHeight = 1420;
    act(() => ro.resize?.(contentResizeEntries(content, 1420)));
    expect(scroller.scrollTo).toHaveBeenCalledWith({ top: 1020, behavior: 'instant' });
    expect(scroller.scrollTop).toBe(1020);

    // 5. Negative case: scrolling away by 10 px cancels the pin; later edit measurement/RO growth
    // must not pull the reader back down.
    scroller.scrollTo.mockClear();
    virtualizer.scrollToIndex.mockClear();
    act(() => {
      scroller.setScrollTopSilent(1010);
      scroller.dispatch('scroll');
    });
    expect(bottomFollow.isFollowing(scroller)).toBe(false);
    scroller.scrollHeight = 1600;
    act(() => renderer?.update(<ClassicRoom />));
    act(() => ro.resize?.(contentResizeEntries(content, 1600)));
    expect(virtualizer.scrollToIndex).not.toHaveBeenCalled();
    expect(scroller.scrollTo).not.toHaveBeenCalled();
    expect(scroller.scrollTop).toBe(1010);

    act(() => renderer?.unmount());
    liveReplies.clear();
  });

  it('does not pull a reader down if they scroll 10 px away between Commit 1 and row measurement of an edit', () => {
    const ro = stubResizeObserver();
    const { scroller } = createTrackedScroller(() => scroller.dispatch('scroll'));
    const content = {} as HTMLElement;
    const contentRef = { current: content };
    const liveReplies = new LiveReplyStore();
    const atLiveEndRef = { current: true };
    const scrollToBottomRef = { current: { count: 0, smooth: false } };
    const bottomFollow = createBottomFollowOwner(() => scrollToBottomRef.current.count);
    const virtualizer = {
      scrollToIndex: vi.fn(() => {
        scroller.scrollTo({ top: Math.max(0, scroller.scrollHeight - scroller.clientHeight) });
      }),
      cancelScroll: vi.fn(),
    };

    function ClassicRoom() {
      useTimelineLiveEnd({
        surface: 'room',
        itemCount: 10,
        virtualizer,
        opensAtLatest: true,
        scrollElement: scroller as unknown as HTMLElement,
        scrollToBottomRef,
        committedView: '!room||classic',
        contentRef,
        atLiveEndRef,
        bottomFollow,
        liveReplies,
        roomId: ROOM,
      });
      return null;
    }

    let renderer: ReactTestRenderer | undefined;
    act(() => {
      renderer = create(<ClassicRoom />);
    });
    act(() => ro.resize?.(contentResizeEntries(content, 1000)));
    act(() => scroller.dispatch('wheel'));

    // Edit Commit 1 arrives while at the exact bottom edge.
    requestBottomPin(scrollToBottomRef, false, { followGrowth: true });
    act(() => renderer?.update(<ClassicRoom />));
    scroller.scrollTo.mockClear();
    virtualizer.scrollToIndex.mockClear();

    // Reader scrolls 10 px up before the edited row measures taller.
    act(() => {
      scroller.setScrollTopSilent(590);
      scroller.dispatch('scroll');
    });

    scroller.scrollHeight = 1300;
    act(() => renderer?.update(<ClassicRoom />));
    act(() => ro.resize?.(contentResizeEntries(content, 1300)));
    expect(virtualizer.scrollToIndex).not.toHaveBeenCalled();
    expect(scroller.scrollTo).not.toHaveBeenCalled();
    expect(scroller.scrollTop).toBe(590);

    act(() => renderer?.unmount());
    liveReplies.clear();
  });

  it('drops an unarmed followGrowth pin when scrollTop moves away without a scroll event', () => {
    const ro = stubResizeObserver();
    const { scroller } = createTrackedScroller(() => scroller.dispatch('scroll'));
    const content = {} as HTMLElement;
    const contentRef = { current: content };
    const liveReplies = new LiveReplyStore();
    const atLiveEndRef = { current: true };
    const scrollToBottomRef = { current: { count: 0, smooth: false } };
    const bottomFollow = createBottomFollowOwner(() => scrollToBottomRef.current.count);
    const virtualizer = {
      scrollToIndex: vi.fn(() => {
        scroller.scrollTo({ top: Math.max(0, scroller.scrollHeight - scroller.clientHeight) });
      }),
      cancelScroll: vi.fn(),
    };

    function ClassicRoom() {
      useTimelineLiveEnd({
        surface: 'room',
        itemCount: 6,
        virtualizer,
        opensAtLatest: true,
        scrollElement: scroller as unknown as HTMLElement,
        scrollToBottomRef,
        committedView: '!room||classic',
        contentRef,
        atLiveEndRef,
        bottomFollow,
        liveReplies,
        roomId: ROOM,
      });
      return null;
    }

    let renderer: ReactTestRenderer | undefined;
    act(() => {
      renderer = create(<ClassicRoom />);
    });
    act(() => ro.resize?.(contentResizeEntries(content, 1000)));
    act(() => scroller.dispatch('pointerdown'));
    expect(bottomFollow.isArmed()).toBe(false);

    // Live edit arrives while at the bottom edge (scrollTop 600 -> grows to 619).
    scroller.scrollHeight = 1019;
    requestBottomPin(scrollToBottomRef, false, { followGrowth: true });
    act(() => renderer?.update(<ClassicRoom />));
    expect(scroller.scrollTop).toBe(619);

    // Native scrollIntoView({ block: "end" }) moves scrollTop to 0 before any scroll event fires.
    virtualizer.scrollToIndex.mockClear();
    scroller.scrollTo.mockClear();
    scroller.setScrollTopSilent(0);

    // Subsequent React commit and RO delivery must drop the unarmed pin instead of snapping back.
    act(() => renderer?.update(<ClassicRoom />));
    act(() => ro.resize?.(contentResizeEntries(content, 1030)));
    expect(virtualizer.scrollToIndex).not.toHaveBeenCalled();
    expect(scroller.scrollTo).not.toHaveBeenCalled();
    expect(scroller.scrollTop).toBe(0);

    act(() => renderer?.unmount());
    liveReplies.clear();
  });

  it('releases an active pin on document capture before a scrollElement capture pointerdown commits', () => {
    const scroller = document.createElement('div');
    const button = document.createElement('button');
    scroller.appendChild(button);
    document.body.appendChild(scroller);
    let scrollTop = 0;
    Object.defineProperty(scroller, 'scrollHeight', { configurable: true, get: () => 903 });
    Object.defineProperty(scroller, 'clientHeight', { configurable: true, get: () => 884 });
    Object.defineProperty(scroller, 'scrollTop', {
      configurable: true,
      get: () => scrollTop,
      set: (value: number) => {
        scrollTop = value;
      },
    });
    const scrollToBottomRef = { current: { count: 0, smooth: false } };
    const bottomFollow = createBottomFollowOwner(() => scrollToBottomRef.current.count);
    const virtualizer = {
      scrollToIndex: vi.fn(() => {
        scrollTop = 19;
      }),
      cancelScroll: vi.fn(),
    };
    let renderer: ReactTestRenderer | undefined;
    let tick = 0;

    function RoomWithCaptureSelection({ renderTick }: { renderTick: number }) {
      void renderTick;
      // Mirrors useTimelineSelectionRange registering capture pointerdown on scrollElement
      // inside useLayoutEffect before useTimelineLiveEnd mounts its useEffect, and committing
      // synchronously during the capture phase before bubble listeners run.
      useLayoutEffect(() => {
        const onCapture = () => {
          tick += 1;
          act(() => renderer?.update(<RoomWithCaptureSelection renderTick={tick} />));
        };
        scroller.addEventListener('pointerdown', onCapture, { capture: true });
        return () => scroller.removeEventListener('pointerdown', onCapture, true);
      }, []);
      useTimelineLiveEnd({
        surface: 'room',
        itemCount: 6,
        virtualizer,
        opensAtLatest: true,
        scrollElement: scroller,
        scrollToBottomRef,
        committedView: '!room||classic',
        bottomFollow,
        roomId: ROOM,
      });
      return null;
    }

    act(() => {
      renderer = create(<RoomWithCaptureSelection renderTick={tick} />);
    });
    requestBottomPin(scrollToBottomRef, false, { followGrowth: true });
    tick += 1;
    act(() => renderer?.update(<RoomWithCaptureSelection renderTick={tick} />));
    virtualizer.scrollToIndex.mockClear();
    scrollTop = 0;

    // Pressing a button inside the timeline fires document capture release before scrollElement
    // capture commits, so the commit must NOT snap scrollTop back to 19 mid-click.
    button.dispatchEvent(new Event('pointerdown', { bubbles: true }));
    expect(virtualizer.scrollToIndex).not.toHaveBeenCalled();
    expect(scrollTop).toBe(0);

    act(() => renderer?.unmount());
    scroller.remove();
  });

  it('deduplicates document capture and scrollElement capture release across a microtask checkpoint', async () => {
    const docListeners = new Map<string, Set<EventListener>>();
    const elListeners = new Map<string, Set<EventListener>>();
    const addTo = (map: Map<string, Set<EventListener>>, name: string, fn: EventListener) => {
      const set = map.get(name) ?? new Set<EventListener>();
      set.add(fn);
      map.set(name, set);
    };
    const removeFrom = (map: Map<string, Set<EventListener>>, name: string, fn: EventListener) => {
      map.get(name)?.delete(fn);
    };
    const fakeDoc = {
      addEventListener: (name: string, fn: EventListener) => addTo(docListeners, name, fn),
      removeEventListener: (name: string, fn: EventListener) => removeFrom(docListeners, name, fn),
    };
    const target = { nodeType: 1 } as unknown as Node;
    const scroller = {
      scrollHeight: 1000,
      clientHeight: 500,
      scrollTop: 500,
      ownerDocument: fakeDoc,
      contains: (node: Node | null) => node === target,
      addEventListener: (name: string, fn: EventListener) => addTo(elListeners, name, fn),
      removeEventListener: (name: string, fn: EventListener) => removeFrom(elListeners, name, fn),
    } as unknown as HTMLElement;
    const onReaderGesture = vi.fn();

    function Harness() {
      useTimelineLiveEnd({
        surface: 'room',
        itemCount: 10,
        opensAtLatest: true,
        scrollElement: scroller,
        scrollToBottomRef: { current: { count: 0, smooth: false } },
        committedView: '!room||classic',
        onReaderGesture,
        roomId: ROOM,
      });
      return null;
    }

    let renderer: ReactTestRenderer | undefined;
    act(() => {
      renderer = create(<Harness />);
    });

    // Trusted Chromium events drain microtasks between document capture and element capture.
    const event = { target } as unknown as Event;
    act(() => {
      docListeners.get('pointerdown')?.forEach((fn) => fn(event));
    });
    await Promise.resolve();
    act(() => {
      elListeners.get('pointerdown')?.forEach((fn) => fn(event));
    });

    expect(onReaderGesture).toHaveBeenCalledTimes(1);

    act(() => renderer?.unmount());
  });

  it('keeps an unarmed followGrowth pin when a shrink scroll event and RO growth run before listHeightHeld commits', () => {
    const ro = stubResizeObserver();
    const { scroller } = createTrackedScroller(() => scroller.dispatch('scroll'));
    const content = {} as HTMLElement;
    const contentRef = { current: content };
    const liveReplies = new LiveReplyStore();
    const atLiveEndRef = { current: true };
    const scrollToBottomRef = { current: { count: 0, smooth: false } };
    const bottomFollow = createBottomFollowOwner(() => scrollToBottomRef.current.count);
    let pendingShrink = 0;
    const virtualizer = {
      scrollToIndex: vi.fn(() => {
        scroller.scrollTo({ top: Math.max(0, scroller.scrollHeight - scroller.clientHeight) });
      }),
      cancelScroll: vi.fn(),
    };

    function ClassicRoom() {
      useTimelineLiveEnd({
        surface: 'room',
        itemCount: 10,
        virtualizer,
        listHeightHeld: false,
        pendingListShrinkPx: () => pendingShrink,
        opensAtLatest: true,
        scrollElement: scroller as unknown as HTMLElement,
        scrollToBottomRef,
        committedView: '!room||classic',
        contentRef,
        atLiveEndRef,
        bottomFollow,
        liveReplies,
        roomId: ROOM,
      });
      return null;
    }

    let renderer: ReactTestRenderer | undefined;
    act(() => {
      renderer = create(<ClassicRoom />);
    });
    act(() => ro.resize?.(contentResizeEntries(content, 1000)));
    act(() => scroller.dispatch('pointerdown'));
    expect(bottomFollow.isArmed()).toBe(false);

    // Arm an unarmed followGrowth pin at the latest edge (scrollTop = 600, listHeightHeld = false).
    requestBottomPin(scrollToBottomRef, false, { followGrowth: true });
    act(() => renderer?.update(<ClassicRoom />));
    expect(scroller.scrollTop).toBe(600);
    virtualizer.scrollToIndex.mockClear();
    scroller.scrollTo.mockClear();

    // Direct shrink moves scrollTop up 40 px while the DOM sizer is still 1000 px and React has
    // not committed listHeightHeld=true. Its scroll event must not drop the unarmed pin.
    pendingShrink = 40;
    scroller.setScrollTopSilent(560);
    act(() => scroller.dispatch('scroll'));

    // Subsequent growth (+100 px -> scrollHeight 1060, pendingShrink 0) must follow to 660.
    pendingShrink = 0;
    scroller.scrollHeight = 1060;
    act(() => ro.resize?.(contentResizeEntries(content, 1060)));
    expect(scroller.scrollTo).toHaveBeenCalledWith({ top: 660, behavior: 'instant' });
    expect(scroller.scrollTop).toBe(660);

    act(() => renderer?.unmount());
    liveReplies.clear();
  });

  it('clamps held list end at scrollTop 0 when pending shrink exceeds scrollable range', () => {
    const { scroller } = createTrackedScroller();
    scroller.scrollHeight = 592;
    scroller.clientHeight = 578;
    scroller.setScrollTopSilent(0);
    expect(isAtHeldListEnd(scroller as unknown as HTMLElement, true, () => 144)).toBe(true);
    scroller.setScrollTopSilent(14);
    expect(isAtHeldListEnd(scroller as unknown as HTMLElement, true, () => 144)).toBe(false);
    expect(isAtHeldListEnd(scroller as unknown as HTMLElement, false, () => 144)).toBe(false);
  });

  it.each(['scroll-before-commit', 'commit-before-scroll'] as const)(
    'keeps an unarmed live pin across a held shrink clamping scrollTop to 0 (%s)',
    (order) => {
      const ro = stubResizeObserver();
      const { scroller } = createTrackedScroller(() => scroller.dispatch('scroll'));
      scroller.scrollHeight = 592;
      scroller.clientHeight = 578;
      scroller.setScrollTopSilent(14);
      const content = {} as HTMLElement;
      const contentRef = { current: content };
      const liveReplies = new LiveReplyStore();
      const atLiveEndRef = { current: true };
      const scrollToBottomRef = { current: { count: 0, smooth: false } };
      const bottomFollow = createBottomFollowOwner(() => scrollToBottomRef.current.count);
      let pendingShrink = 0;
      let listHeightHeld = false;
      const virtualizer = {
        scrollToIndex: vi.fn(() => {
          const end = Math.max(0, scroller.scrollHeight - scroller.clientHeight - pendingShrink);
          scroller.scrollTo({ top: end });
        }),
        cancelScroll: vi.fn(),
      };

      function Room({ itemCount }: { itemCount: number }) {
        useTimelineLiveEnd({
          surface: 'room',
          itemCount,
          virtualizer,
          listHeightHeld,
          pendingListShrinkPx: () => pendingShrink,
          opensAtLatest: true,
          scrollElement: scroller as unknown as HTMLElement,
          scrollToBottomRef,
          committedView: '!room||threaded',
          contentRef,
          atLiveEndRef,
          bottomFollow,
          liveReplies,
          roomId: ROOM,
        });
        return null;
      }

      let renderer: ReactTestRenderer | undefined;
      act(() => {
        renderer = create(<Room itemCount={6} />);
      });
      act(() => ro.resize?.(contentResizeEntries(content, 592)));
      // Initial open settles and disarms explicit bottomFollow while reader stays at bottom (14 px).
      act(() => scroller.dispatch('pointerdown'));
      expect(bottomFollow.isArmed()).toBe(false);

      // Gappy sync reset requests a live bottom pin while an intermediate commit hides RoomIntro
      // (-144 px) under a held sizer (592 px), clamping scrollTop from 14 to 0 before relink arrives.
      requestBottomPin(scrollToBottomRef, false, { followGrowth: true });
      pendingShrink = 144;
      listHeightHeld = true;
      if (order === 'scroll-before-commit') {
        scroller.setScrollTopSilent(0);
        act(() => scroller.dispatch('scroll'));
        act(() => renderer?.update(<Room itemCount={6} />));
      } else {
        act(() => renderer?.update(<Room itemCount={6} />));
      }
      expect(scroller.scrollTop).toBe(0);
      virtualizer.scrollToIndex.mockClear();
      scroller.scrollTo.mockClear();

      // Relink commits the gap messages (1770 px): pin must still be alive and scroll to newest row.
      pendingShrink = 0;
      listHeightHeld = false;
      scroller.scrollHeight = 1770;
      act(() => renderer?.update(<Room itemCount={40} />));
      expect(virtualizer.scrollToIndex).toHaveBeenCalledWith(39, { align: 'end' });
      expect(scroller.scrollTop).toBe(1192);

      // Post-paint row measurement growth continues to follow to the live end.
      scroller.scrollHeight = 1850;
      act(() => ro.resize?.(contentResizeEntries(content, 1850)));
      expect(scroller.scrollTo).toHaveBeenCalledWith({ top: 1272, behavior: 'instant' });
      expect(scroller.scrollTop).toBe(1272);

      act(() => renderer?.unmount());
      liveReplies.clear();
    }
  );

  it('does not call pendingListShrinkPx while scrolling in history without an active or pending pin', () => {
    const ro = stubResizeObserver();
    const { scroller } = createTrackedScroller();
    const content = {} as HTMLElement;
    const contentRef = { current: content };
    const liveReplies = new LiveReplyStore();
    const atLiveEndRef = { current: true };
    const scrollToBottomRef = { current: { count: 0, smooth: false } };
    const bottomFollow = createBottomFollowOwner(() => scrollToBottomRef.current.count);
    const pendingListShrinkPx = vi.fn(() => 40);

    function Room() {
      useTimelineLiveEnd({
        surface: 'room',
        itemCount: 40,
        pendingListShrinkPx,
        opensAtLatest: true,
        scrollElement: scroller as unknown as HTMLElement,
        scrollToBottomRef,
        committedView: '!room||classic',
        contentRef,
        atLiveEndRef,
        bottomFollow,
        liveReplies,
        roomId: ROOM,
      });
      return null;
    }

    let renderer: ReactTestRenderer | undefined;
    act(() => {
      renderer = create(<Room />);
    });
    act(() => ro.resize?.(contentResizeEntries(content, 1000)));
    // Reader scrolls away into history, disarming follow and clearing any pin.
    act(() => scroller.dispatch('wheel'));
    scroller.setScrollTopSilent(450);
    act(() => scroller.dispatch('scroll'));
    pendingListShrinkPx.mockClear();

    // Repeated scrolls through history must never invoke pendingListShrinkPx on the hot path.
    for (const top of [400, 320, 260, 300, 220]) {
      scroller.setScrollTopSilent(top);
      act(() => scroller.dispatch('scroll'));
    }
    expect(pendingListShrinkPx).not.toHaveBeenCalled();

    act(() => renderer?.unmount());
    liveReplies.clear();
  });

  it('records pin position when the footer probe clamps past-end scrollTop before the next growth commit', () => {
    const ro = stubResizeObserver();
    const { scroller } = createTrackedScroller();
    scroller.scrollHeight = 799;
    scroller.clientHeight = 784;
    scroller.setScrollTopSilent(15);
    const content = {} as HTMLElement;
    const probe = {} as HTMLElement;
    const contentRef = { current: content };
    const footerProbeRef = { current: probe };
    const liveReplies = new LiveReplyStore();
    const atLiveEndRef = { current: true };
    const scrollToBottomRef = { current: { count: 0, smooth: false } };
    const bottomFollow = createBottomFollowOwner(() => scrollToBottomRef.current.count);
    let pendingShrink = 0;
    const virtualizer = {
      scrollToIndex: vi.fn(() => {
        const end = Math.max(0, scroller.scrollHeight - scroller.clientHeight - pendingShrink);
        scroller.scrollTo({ top: end });
      }),
      cancelScroll: vi.fn(),
    };

    function Room({ itemCount }: { itemCount: number }) {
      useTimelineLiveEnd({
        surface: 'room',
        itemCount,
        virtualizer,
        pendingListShrinkPx: () => pendingShrink,
        opensAtLatest: true,
        scrollElement: scroller as unknown as HTMLElement,
        scrollToBottomRef,
        committedView: '!room||threaded',
        contentRef,
        footerProbeRef,
        atLiveEndRef,
        bottomFollow,
        liveReplies,
        roomId: ROOM,
      });
      return null;
    }

    let renderer: ReactTestRenderer | undefined;
    act(() => {
      renderer = create(<Room itemCount={11} />);
    });
    act(() => ro.resize?.(contentResizeEntries(content, 799)));
    act(() => scroller.dispatch('pointerdown'));
    expect(bottomFollow.isArmed()).toBe(false);

    // Arm an unarmed live pin at scrollTop = 15 (scrollHeight 799, clientHeight 784).
    requestBottomPin(scrollToBottomRef, false, { followGrowth: true });
    act(() => renderer?.update(<Room itemCount={11} />));
    expect(scroller.scrollTop).toBe(15);
    virtualizer.scrollToIndex.mockClear();

    // Pending shrink (-144 px) runs through the probe ResizeObserver clamp before any scroll event
    // fires: scrollTop clamps from 15 to 0 while pinRef must record the new 0 px position.
    pendingShrink = 144;
    act(() => ro.resize?.(contentResizeEntries(probe, 64)));
    expect(scroller.scrollTop).toBe(0);

    // Next commit renders the new rows (scrollHeight 1844, pendingShrink 0): pin must stay alive.
    pendingShrink = 0;
    scroller.scrollHeight = 1844;
    act(() => renderer?.update(<Room itemCount={50} />));
    expect(virtualizer.scrollToIndex).toHaveBeenCalledWith(49, { align: 'end' });
    expect(scroller.scrollTop).toBe(1060);

    act(() => renderer?.unmount());
    liveReplies.clear();
  });

  it('preserves an unarmed live pin across upward measurement correction and targets held end in direct RO placement', () => {
    const { scroller } = createTrackedScroller();
    scroller.scrollHeight = 2814;
    scroller.clientHeight = 784;
    scroller.setScrollTopSilent(2030);
    const content = makeBox(0, 2814);
    const contentRef = { current: content };
    const scrollToBottomRef = { current: { count: 0, smooth: false } };
    const bottomFollow = createBottomFollowOwner(() => scrollToBottomRef.current.count);
    let correction = 0;
    let directFollow:
      Parameters<TimelineScrollLedgerController['registerLiveEndPin']>[0] | undefined;
    const registerLiveEndPin: TimelineScrollLedgerController['registerLiveEndPin'] = (follow) => {
      directFollow = follow;
      return () => {
        if (directFollow === follow) directFollow = undefined;
      };
    };
    const virtualizer = {
      scrollToIndex: vi.fn(() => {
        scroller.scrollTo({ top: Math.max(0, scroller.scrollHeight - scroller.clientHeight) });
      }),
      cancelScroll: vi.fn(),
    };

    function Room() {
      useTimelineLiveEnd({
        surface: 'room',
        itemCount: 50,
        virtualizer,
        opensAtLatest: true,
        scrollElement: scroller as unknown as HTMLElement,
        scrollToBottomRef,
        committedView: '!room||threaded',
        contentRef,
        registerLiveEndPin,
        readMeasurementCorrectionPx: () => correction,
        startAligned: true,
        bottomFollow,
        roomId: ROOM,
      });
      return null;
    }

    let renderer: ReactTestRenderer | undefined;
    act(() => {
      renderer = create(<Room />);
    });
    act(() => scroller.dispatch('pointerdown'));
    expect(bottomFollow.isArmed()).toBe(false);

    requestBottomPin(scrollToBottomRef, false, { followGrowth: true });
    act(() => renderer?.update(<Room />));
    expect(scroller.scrollTop).toBe(2030);

    // An upward past-end measurement correction moves scrollTop from 2030 to 479 while the held
    // list still includes 880 px of unrendered shrink below the newest mounted tile.
    correction = -1551;
    scroller.setScrollTopSilent(479);
    const newestTile = {
      dataset: { index: '49' },
      offsetHeight: 34,
      getBoundingClientRect: () => ({ top: 1900, bottom: 1934, height: 34 }),
    } as unknown as HTMLElement;
    const virtualInner = {
      style: { height: '2814px' },
      getBoundingClientRect: () => ({ top: 0, bottom: 2814 }),
      querySelectorAll: () => [newestTile],
    } as unknown as HTMLDivElement;
    const measurements: VirtualItem[] = Array.from({ length: 50 }, (_, index) => {
      const start = index < 49 ? index * 39 : 1900;
      const size = index < 48 ? 39 : index === 48 ? 28 : 34;
      return { index, key: index, start, size, end: start + size, lane: 0 };
    });
    const writeScrollTop = vi.fn((target: number) => {
      scroller.setScrollTopSilent(target);
      return target;
    });

    expect(
      directFollow?.({
        scrollElement: scroller as unknown as HTMLDivElement,
        virtualInner,
        measurements,
        spacerHeight: 0,
        setSpacerHeight: vi.fn(),
        writeScrollTop,
      })
    ).toBe(true);
    expect(writeScrollTop).toHaveBeenCalledWith(1150);
    expect(scroller.scrollTop).toBe(1150);

    // Without a matching measurement correction, moving up from 1150 still releases the pin.
    writeScrollTop.mockClear();
    scroller.setScrollTopSilent(500);
    expect(
      directFollow?.({
        scrollElement: scroller as unknown as HTMLDivElement,
        virtualInner,
        measurements,
        spacerHeight: 0,
        setSpacerHeight: vi.fn(),
        writeScrollTop,
      })
    ).toBe(false);
    expect(writeScrollTop).not.toHaveBeenCalled();

    act(() => renderer?.unmount());
  });
});

describe('useHeldRowsLayout', () => {
  it('updates and clears spacer across consecutive deferred commits without getTotalSize', () => {
    stubPadding('0px', '40px');
    const content = makeBox(0, 540);
    const inner = {
      style: { height: '500px' },
      getBoundingClientRect: () => ({ top: 0, bottom: 500 }),
      querySelectorAll: () => [],
    } as unknown as HTMLDivElement;

    let rowMove = false;
    let inRowReport = false;
    let windowMoved = false;
    let totalSize = 500;
    let windowItems: VirtualItem[] = [
      makeVirtualItem(0, 100),
      makeVirtualItem(1, 200),
      makeVirtualItem(2, 500),
    ];
    let measurementsCache: VirtualItem[] = [...windowItems];
    const getTotalSize = vi.fn(() => totalSize);
    const ledger: HeldRowsLayoutLedger = {
      unrenderedRowMove: () => rowMove,
      unrenderedRewrap: () => false,
      unrenderedInRowReport: () => inRowReport,
      rowReportWindowMoved: () => windowMoved,
      virtualInnerRef: { current: inner },
      virtualizer: {
        getTotalSize,
        getVirtualItems: () => windowItems,
        get measurementsCache() {
          return measurementsCache;
        },
      },
    };

    const snapshots: Array<{
      listHeight: number;
      listHeightHeld: boolean;
      heldEndSpacer: number;
      keys: VirtualItem['key'][];
      totalSizeCalls: number;
    }> = [];
    const onCommitRef: { current?: (index: number) => void } = {};

    function Harness() {
      const [, forceRender] = useReducer((value: number) => value + 1, 0);
      const layout: HeldRowsLayout = useHeldRowsLayout({
        ledger,
        itemCount: 3,
        contentRef: { current: content },
        latestAtTop: false,
        startAligned: true,
        forceRender,
      });
      useLayoutEffect(() => {
        const index = snapshots.length;
        snapshots.push({
          listHeight: layout.listHeight,
          listHeightHeld: layout.listHeightHeld,
          heldEndSpacer: layout.heldEndSpacer,
          keys: layout.virtualItems.map((item) => item.key),
          totalSizeCalls: getTotalSize.mock.calls.length,
        });
        onCommitRef.current?.(index);
      });
      return null;
    }

    let renderer: ReactTestRenderer | undefined;
    act(() => {
      renderer = create(<Harness />);
    });
    expect(snapshots).toEqual([
      {
        listHeight: 500,
        listHeightHeld: false,
        heldEndSpacer: 0,
        keys: [0, 1, 2],
        totalSizeCalls: 1,
      },
    ]);

    snapshots.length = 0;
    getTotalSize.mockClear();
    rowMove = true;
    inRowReport = true;
    measurementsCache = [makeVirtualItem(0, 100), makeVirtualItem(1, 200), makeVirtualItem(2, 580)];
    // Window gained an overscan item (key 3) during the RO pass; it stays deferred until unheld.
    windowItems = [...measurementsCache, makeVirtualItem(3, 680)];
    onCommitRef.current = (commitIndex) => {
      if (commitIndex === 0) {
        // Second consecutive ResizeObserver pass arrives before the first deferred render settles.
        measurementsCache = [
          makeVirtualItem(0, 100),
          makeVirtualItem(1, 200),
          makeVirtualItem(2, 620),
        ];
        windowItems = [...measurementsCache, makeVirtualItem(3, 720)];
      } else if (commitIndex === 1) {
        // Scroll into the new window while the same row-report hold still owns the sizer.
        windowMoved = true;
      } else if (commitIndex === 2) {
        rowMove = false;
        inRowReport = false;
        totalSize = 620;
      }
    };

    act(() => {
      renderer?.update(<Harness />);
    });

    expect(snapshots).toEqual([
      {
        listHeight: 500,
        listHeightHeld: true,
        heldEndSpacer: 80,
        keys: [0, 1, 2],
        totalSizeCalls: 0,
      },
      {
        listHeight: 500,
        listHeightHeld: true,
        heldEndSpacer: 120,
        keys: [0, 1, 2],
        totalSizeCalls: 0,
      },
      {
        listHeight: 500,
        listHeightHeld: true,
        heldEndSpacer: 120,
        keys: [0, 1, 2, 3],
        totalSizeCalls: 0,
      },
      {
        listHeight: 620,
        listHeightHeld: false,
        heldEndSpacer: 0,
        keys: [0, 1, 2, 3],
        totalSizeCalls: 1,
      },
    ]);

    act(() => renderer?.unmount());
  });

  it('keeps the sizer held with heldEndSpacer when itemCount grows during an oldest-first row report', () => {
    stubPadding('0px', '40px');
    const content = makeBox(0, 540);
    const inner = {
      style: { height: '500px' },
      getBoundingClientRect: () => ({ top: 0, bottom: 500 }),
      querySelectorAll: () => [],
    } as unknown as HTMLDivElement;

    let rowMove = false;
    let inRowReport = false;
    let totalSize = 500;
    let windowItems: VirtualItem[] = [
      makeVirtualItem(0, 100),
      makeVirtualItem(1, 200),
      makeVirtualItem(2, 500),
    ];
    let measurementsCache: VirtualItem[] = [...windowItems];
    const getTotalSize = vi.fn(() => totalSize);
    const ledger: HeldRowsLayoutLedger = {
      unrenderedRowMove: () => rowMove,
      unrenderedRewrap: () => false,
      unrenderedInRowReport: () => inRowReport,
      virtualInnerRef: { current: inner },
      virtualizer: {
        getTotalSize,
        getVirtualItems: () => windowItems,
        get measurementsCache() {
          return measurementsCache;
        },
      },
    };

    const snapshots: Array<{
      listHeight: number;
      listHeightHeld: boolean;
      heldEndSpacer: number;
      keys: VirtualItem['key'][];
      totalSizeCalls: number;
    }> = [];
    const onCommitRef: { current?: (index: number) => void } = {};

    function Harness({ count }: { count: number }) {
      const [, forceRender] = useReducer((value: number) => value + 1, 0);
      const layout: HeldRowsLayout = useHeldRowsLayout({
        ledger,
        itemCount: count,
        contentRef: { current: content },
        latestAtTop: false,
        startAligned: true,
        forceRender,
      });
      useLayoutEffect(() => {
        const index = snapshots.length;
        snapshots.push({
          listHeight: layout.listHeight,
          listHeightHeld: layout.listHeightHeld,
          heldEndSpacer: layout.heldEndSpacer,
          keys: layout.virtualItems.map((item) => item.key),
          totalSizeCalls: getTotalSize.mock.calls.length,
        });
        onCommitRef.current?.(index);
      });
      return null;
    }

    let renderer: ReactTestRenderer | undefined;
    act(() => {
      renderer = create(<Harness count={3} />);
    });

    snapshots.length = 0;
    getTotalSize.mockClear();
    rowMove = true;
    inRowReport = true;
    totalSize = 900;
    measurementsCache = [
      makeVirtualItem(0, 100),
      makeVirtualItem(1, 200),
      makeVirtualItem(2, 500),
      makeVirtualItem(3, 900),
    ];
    windowItems = [...measurementsCache];
    onCommitRef.current = (commitIndex) => {
      if (commitIndex === 0) {
        rowMove = false;
        inRowReport = false;
      }
    };

    act(() => {
      renderer?.update(<Harness count={4} />);
    });

    expect(snapshots).toEqual([
      {
        listHeight: 500,
        listHeightHeld: true,
        heldEndSpacer: 400,
        keys: [0, 1, 2, 3],
        totalSizeCalls: 0,
      },
      {
        listHeight: 900,
        listHeightHeld: false,
        heldEndSpacer: 0,
        keys: [0, 1, 2, 3],
        totalSizeCalls: 1,
      },
    ]);

    act(() => renderer?.unmount());
  });
});

describe('useThreadOpeningPin', () => {
  it('skips scrolling into a held shrink tail and stays pinned once the hold clears', () => {
    let topPos = 500;
    const scrollTo = vi.fn(({ top }: { top: number }) => {
      topPos = top;
    });
    const scroller = {
      scrollHeight: 1000,
      clientHeight: 500,
      get scrollTop() {
        return topPos;
      },
      set scrollTop(value: number) {
        topPos = value;
      },
      scrollTo,
    };
    const scrollRef = { current: scroller as unknown as HTMLDivElement };
    const setAtBottom = () => undefined;
    const isThreadOpenBottomPinSuppressed = () => false;
    const requestThreadOpenBottomPin = vi.fn(() => true);
    let correction = 0;
    let listHeightHeld = false;
    let pendingShrink = 0;
    const readMeasurementCorrectionPx = () => correction;
    const pendingListShrinkPx = () => pendingShrink;

    function Harness({ latestOpenPending = false }: { latestOpenPending?: boolean }) {
      useThreadOpeningPin({
        scrollRef,
        setAtBottom,
        threadId: '$thread-1',
        threadEventsLength: 10,
        threadInitialRenderMode: 'live',
        threadLatestOpenPending: latestOpenPending,
        threadOpenedAtLatest: true,
        threadUserScrolled: false,
        isThreadOpenBottomPinSuppressed,
        requestThreadOpenBottomPin,
        readMeasurementCorrectionPx,
        listHeightHeld,
        pendingListShrinkPx,
      });
      return null;
    }

    let renderer: ReactTestRenderer | undefined;
    act(() => {
      renderer = create(<Harness />);
    });
    expect(scroller.scrollTop).toBe(500);
    expect(scrollTo).toHaveBeenCalledTimes(1);
    scrollTo.mockClear();
    requestThreadOpenBottomPin.mockClear();

    // Newest row shrinks 35 px before paint: scrollTop clamps to 465 while listHeight stays held.
    correction = -35;
    scroller.scrollTop = 465;
    listHeightHeld = true;
    pendingShrink = 35;
    act(() => {
      renderer?.update(<Harness />);
    });
    expect(scrollTo).not.toHaveBeenCalled();
    expect(requestThreadOpenBottomPin).not.toHaveBeenCalled();
    expect(scroller.scrollTop).toBe(465);

    // Follow-up commit releases the hold at the new shorter height (965 px): stays at 465.
    listHeightHeld = false;
    pendingShrink = 0;
    scroller.scrollHeight = 965;
    act(() => {
      renderer?.update(<Harness />);
    });
    expect(scrollTo).not.toHaveBeenCalled();
    expect(requestThreadOpenBottomPin).not.toHaveBeenCalled();
    expect(scroller.scrollTop).toBe(465);

    // Subsequent growth below the view still re-pins because opening ownership was preserved.
    scroller.scrollHeight = 1020;
    act(() => {
      renderer?.update(<Harness />);
    });
    expect(scrollTo).toHaveBeenCalledWith({ top: 520, behavior: 'instant' });
    expect(scroller.scrollTop).toBe(520);

    // Even if an opening-pin dependency updates during a held commit, do not scroll into the tail.
    scrollTo.mockClear();
    requestThreadOpenBottomPin.mockClear();
    correction = -70;
    scroller.scrollTop = 485;
    listHeightHeld = true;
    pendingShrink = 35;
    act(() => {
      renderer?.update(<Harness latestOpenPending />);
    });
    expect(scrollTo).not.toHaveBeenCalled();
    expect(requestThreadOpenBottomPin).not.toHaveBeenCalled();
    expect(scroller.scrollTop).toBe(485);

    act(() => renderer?.unmount());
  });
});
