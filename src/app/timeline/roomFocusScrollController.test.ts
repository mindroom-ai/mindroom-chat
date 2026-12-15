import React, { createRef, useLayoutEffect, useRef, useState } from 'react';
import { createBottomFollowOwner, requestBottomPin } from './bottomFollowOwner';
import { useViewScopedFlag } from './roomTimelineViewScope';
import { useReaderGestureNotification } from './roomTimelineScroll';
import { useTimelineLiveEnd } from './timelineLiveEnd';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { describe, expect, it, vi } from 'vitest';
import {
  useRoomFocusScrollController,
  type RoomFocusScrollControllerOptions,
} from './roomFocusScrollController';

type Listener = () => void;

const makeScrollElement = (): HTMLDivElement & {
  dispatchScroll: () => void;
  dispatch: (type: string) => void;
  listeners: Map<string, Set<Listener>>;
  scrollTo: ReturnType<typeof vi.fn>;
} => {
  const listeners = new Map<string, Set<Listener>>();
  const scrollEl = {
    addEventListener: (type: string, listener: Listener) => {
      const nextListeners = listeners.get(type) ?? new Set<Listener>();
      nextListeners.add(listener);
      listeners.set(type, nextListeners);
    },
    removeEventListener: (type: string, listener: Listener) => {
      listeners.get(type)?.delete(listener);
    },
    dispatchScroll: () => {
      listeners.get('scroll')?.forEach((listener) => listener());
    },
    dispatch: (type: string) => {
      listeners.get(type)?.forEach((listener) => listener());
    },
    getBoundingClientRect: () => ({ top: 0, bottom: 400 }),
    querySelectorAll: () => [],
    scrollHeight: 1000,
    clientHeight: 400,
    scrollTop: 0,
    offsetHeight: 400,
    scrollTo: vi.fn(),
  } as unknown as HTMLDivElement & {
    dispatchScroll: () => void;
    dispatch: (type: string) => void;
    listeners: Map<string, Set<Listener>>;
    scrollTo: ReturnType<typeof vi.fn>;
  };
  scrollEl.listeners = listeners;
  return scrollEl;
};

type HarnessProps = Partial<RoomFocusScrollControllerOptions> & {
  onOwner: (owner: ReturnType<typeof createBottomFollowOwner>) => void;
  rows?: number;
  scrollEl: HTMLDivElement;
};

function Harness({ onOwner, scrollEl, rows = 0, ...overrides }: HarnessProps) {
  const scrollRef = useRef<HTMLDivElement | null>(scrollEl);
  const defaultScrollToBottomRef = useRef({ count: 0, smooth: false });
  const scrollToBottomRef = overrides.scrollToBottomRef ?? defaultScrollToBottomRef;
  scrollRef.current = scrollEl;
  const [localOwner] = useState(() =>
    createBottomFollowOwner(() => scrollToBottomRef.current.count)
  );
  const bottomFollow = overrides.bottomFollow ?? localOwner;
  const visit = '!room:test|$thread';
  useLayoutEffect(() => {
    bottomFollow.commitThreadVisit(visit, true);
  }, [bottomFollow]);
  onOwner(bottomFollow);
  const readerScrolledRef = useViewScopedFlag(visit);
  const onReaderGesture = useReaderGestureNotification({
    readerScrolledRef,
    onFirstGesture: () => undefined,
  });

  useRoomFocusScrollController({
    alive: () => true,
    atBottomAnchorRef: createRef(),
    focusScrollResetToken: 'test',
    threadTargets: { getPending: () => undefined } as never,
    pendingThreadOpenTick: 0,
    retryPagination: vi.fn(),
    roomId: '!room:test',
    scrollRef,
    scrollToBottomRef,
    scrollToElement: vi.fn(),
    scrollToItem: vi.fn(),
    setAtBottom: vi.fn(),
    setFocusItem: vi.fn(),
    suppressFocusPaginationRef: { current: false },
    bottomFollow,
    threadEventIndexMapRef: { current: new Map() },
    threadFilteredEvents: [],
    threadFilteredEventsRef: { current: [] },
    threadId: '$thread',
    threadTimelineTick: 0,
    timelineAtLiveEnd: true,
    ...overrides,
  } as RoomFocusScrollControllerOptions);
  useTimelineLiveEnd({
    surface: 'thread',
    itemCount: rows,
    threadOpening: {
      visit,
      hasRows: rows > 0,
      setAtBottom: () => undefined,
      scrollThreadToEnd: () =>
        scrollEl.scrollTo({
          top: scrollEl.scrollHeight - scrollEl.clientHeight,
          behavior: 'instant',
        }),
    },
    scrollElement: scrollEl,
    scrollToBottomRef,
    bottomFollow,
    onReaderGesture,
  });

  return null;
}

describe('useRoomFocusScrollController', () => {
  it('cancels a pending thread-open bottom pin when the user scrolls before events render', () => {
    const scrollEl = makeScrollElement();
    const scrollToBottomRef = { current: { count: 0, smooth: false } };
    let renderer: ReactTestRenderer;
    let owner: ReturnType<typeof createBottomFollowOwner> | undefined;

    act(() => {
      renderer = create(
        React.createElement(Harness, {
          scrollEl,
          scrollToBottomRef,
          onOwner: (ref) => {
            owner = ref;
          },
        })
      );
    });

    scrollEl.scrollTo.mockClear();
    act(() => {
      scrollEl.dispatch('wheel');
      scrollEl.dispatchScroll();
    });

    expect(owner?.isOpeningThread('!room:test|$thread')).toBe(false);

    act(() => {
      renderer.update(
        React.createElement(Harness, {
          scrollEl,
          scrollToBottomRef,
          rows: 20,
          onOwner: (ref) => {
            owner = ref;
          },
        })
      );
    });

    expect(scrollEl.scrollTo).not.toHaveBeenCalled();
  });

  it('never issues an opening command and does not resume opening after a wheel gesture', () => {
    const scrollEl = makeScrollElement();
    const scrollToBottomRef = { current: { count: 0, smooth: false } };
    let renderer: ReactTestRenderer;
    let owner: ReturnType<typeof createBottomFollowOwner> | undefined;

    act(() => {
      renderer = create(
        React.createElement(Harness, {
          scrollEl,
          scrollToBottomRef,
          rows: 20,
          onOwner: (ref) => {
            owner = ref;
          },
        })
      );
    });

    act(() => {
      renderer.update(
        React.createElement(Harness, {
          scrollEl,
          scrollToBottomRef,
          rows: 21,
          onOwner: (ref) => {
            owner = ref;
          },
        })
      );
    });

    act(() => {
      renderer.update(
        React.createElement(Harness, {
          scrollEl,
          scrollToBottomRef,
          rows: 22,
          onOwner: (ref) => {
            owner = ref;
          },
        })
      );
    });

    scrollEl.scrollTo.mockClear();
    act(() => {
      scrollEl.dispatch('wheel');
      renderer.update(
        React.createElement(Harness, {
          scrollEl,
          scrollToBottomRef,
          rows: 23,
          onOwner: (ref) => {
            owner = ref;
          },
        })
      );
    });

    expect(scrollToBottomRef.current.count).toBe(0);
    expect(scrollEl.scrollTo).not.toHaveBeenCalled();

    act(() => {
      scrollEl.dispatchScroll();
    });

    expect(owner?.isOpeningThread('!room:test|$thread')).toBe(false);
  });

  it.each([
    ['user-requested jump-to-latest', false],
    ['live-send', true],
  ])('preserves an explicit %s bottom pin requested after an opening gesture', (_label, smooth) => {
    const scrollEl = makeScrollElement();
    const scrollToBottomRef = { current: { count: 0, smooth: false } };
    const bottomFollow = createBottomFollowOwner(() => scrollToBottomRef.current.count);
    let renderer: ReactTestRenderer;

    act(() => {
      renderer = create(
        React.createElement(Harness, {
          scrollEl,
          scrollToBottomRef,
          bottomFollow,
          rows: 20,
          onOwner: () => undefined,
        })
      );
    });

    scrollEl.scrollTo.mockClear();
    act(() => scrollEl.dispatch('wheel'));
    bottomFollow.arm(smooth ? 'own-send' : undefined);
    requestBottomPin(scrollToBottomRef, smooth);

    act(() => {
      renderer.update(
        React.createElement(Harness, {
          scrollEl,
          scrollToBottomRef,
          bottomFollow,
          rows: 21,
          onOwner: () => undefined,
        })
      );
    });

    act(() => {
      scrollEl.dispatchScroll();
    });

    expect(scrollToBottomRef.current.count).toBe(1);
    expect(scrollEl.scrollTo).toHaveBeenCalledWith({
      top: 600,
      behavior: smooth ? 'smooth' : 'instant',
    });
  });

  it('does not cancel the open bottom pin on programmatic scrolls without user intent', () => {
    // Virtualized timelines adjust the scroll offset programmatically when
    // rows above the viewport re-measure; those scroll events must not be
    // mistaken for the user scrolling away during a pending open.
    const scrollEl = makeScrollElement();
    let owner: ReturnType<typeof createBottomFollowOwner> | undefined;

    act(() => {
      create(
        React.createElement(Harness, {
          scrollEl,
          onOwner: (ref) => {
            owner = ref;
          },
        })
      );
    });

    act(() => {
      scrollEl.dispatchScroll();
      scrollEl.dispatchScroll();
    });

    expect(owner?.isOpeningThread('!room:test|$thread')).toBe(true);
  });

  it('falls back to virtualizer index scrolling when a pending thread-open target row is unmounted', () => {
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
      callback(0);
      return 1;
    });

    try {
      const scrollEl = makeScrollElement();
      const pendingThreadOpenRef = {
        current: {
          threadId: '$thread',
          eventId: '$target',
          highlight: false,
          attempts: 2,
        },
      };
      const scrollThreadEventIntoView = vi.fn(() => true);
      const setPendingThreadOpenTick = vi.fn();
      const advanceAttempt = vi.fn();

      act(() => {
        create(
          React.createElement(Harness, {
            scrollEl,
            onOwner: () => undefined,
            threadTargets: {
              getPending: () => ({ ...pendingThreadOpenRef.current, requestId: 1 }),
              advanceAttempt,
              wakeRetry: setPendingThreadOpenTick,
            } as never,
            scrollThreadEventIntoView,
            threadEventIndexMapRef: { current: new Map([['$target', 42]]) },
          })
        );
      });

      expect(scrollThreadEventIntoView).toHaveBeenCalledWith('$target');
      expect(advanceAttempt).toHaveBeenCalledWith(1);

      expect(setPendingThreadOpenTick).toHaveBeenCalledWith(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('gives up a pending thread open after three attempts without invoking the fallback', () => {
    const scrollEl = makeScrollElement();
    const onScroll = vi.fn();
    const pendingThreadOpenRef = {
      current: {
        threadId: '$thread',
        eventId: '$target',
        highlight: false,
        attempts: 3,
        onScroll,
      } as
        | {
            threadId: string;
            eventId: string;
            highlight: boolean;
            attempts: number;
            onScroll?: (success: boolean) => void;
          }
        | undefined,
    };
    const scrollThreadEventIntoView = vi.fn(() => true);

    act(() => {
      create(
        React.createElement(Harness, {
          scrollEl,
          onOwner: () => undefined,
          threadTargets: {
            getPending: () => ({ ...pendingThreadOpenRef.current, requestId: 1 }),
            complete: onScroll,
          } as never,
          scrollThreadEventIntoView,
        })
      );
    });

    expect(scrollThreadEventIntoView).not.toHaveBeenCalled();
    expect(onScroll).toHaveBeenCalledWith(1, false);
  });
});
