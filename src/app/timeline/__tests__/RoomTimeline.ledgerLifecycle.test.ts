import React from 'react';
import { act } from 'react-test-renderer';
import { describe, expect, it, vi } from 'vitest';
import { importBeforeTests } from '../../../test/utils/importBeforeTests';

// Per-thread gate on the open chain's first await: lets a test hold a
// thread's open chain in flight while the
// component switches to another thread.
const threadOpenGates = new Map<string, Promise<void>>();
vi.mock('../../threads/open/threadOpenCacheFirst', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../threads/open/threadOpenCacheFirst')>();
  return {
    ...actual,
    runThreadOpenCacheFirst: async (opts: Parameters<typeof actual.runThreadOpenCacheFirst>[0]) => {
      const gate = threadOpenGates.get(opts.threadId);
      if (gate) await gate;
      const result = await actual.runThreadOpenCacheFirst(opts);
      return result;
    },
  };
});

const refreshGates = new Map<string, Promise<void>>();
vi.mock('../../threads/open/threadOpenCacheController', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../threads/open/threadOpenCacheController')>();
  return {
    ...actual,
    refreshLatestThreadSlice: async (
      ...args: Parameters<typeof actual.refreshLatestThreadSlice>
    ) => {
      await refreshGates.get(args[1]);
      return actual.refreshLatestThreadSlice(...args);
    },
  };
});

import {
  create,
  createControlledRoomTimelineHarness,
  flushAsyncWork,
  makeEvent,
  makeRoom,
  makeTimeline,
  roomTimelineVirtualizerState,
  scrollType,
  threadRenderStateMock,
} from '../test-utils/RoomTimeline.test.shared';

type MockEvent = ReturnType<typeof makeEvent>;

const buildThread = (rootId: string, replyPrefix: string, replyCount: number) => {
  const rootEvent = makeEvent(rootId, { isThreadRoot: true, ts: 0 });
  const makeReply = (index: number) =>
    makeEvent(`${replyPrefix}${index}`, {
      sender: '@reader-two:example.org',
      threadRootId: rootId,
      ts: index + 1,
      content: {
        body: `Reply ${index}`,
        msgtype: 'm.text',
        'm.relates_to': { rel_type: 'm.thread', event_id: rootId },
      },
    });
  const initialEvents = [
    rootEvent,
    ...Array.from({ length: 200 }, (_v, index) => makeReply(index + 100)),
  ];
  const prependedEvents = [
    rootEvent,
    ...Array.from({ length: replyCount }, (_v, index) => makeReply(index)),
    ...initialEvents.slice(1),
  ];
  const timeline = makeTimeline(initialEvents, { backwardToken: `tok-back-${rootId}` });
  const timelineSet = {
    getLiveTimeline: () => timeline,
    getTimelineForEvent: () => undefined,
  };
  const model = {
    id: rootId,
    roomId: rootEvent.getRoomId(),
    rootEvent,
    events: initialEvents,
    getReadReceiptForUserId: () => ({
      eventId: initialEvents.at(-1)!.getId(),
      data: { thread_id: rootId },
    }),
    getUnfilteredTimelineSet: () => timelineSet,
  };
  return { rootEvent, initialEvents, prependedEvents, model };
};

const setThreadEvents = (events: MockEvent[]) => {
  threadRenderStateMock.threadEvents = events;
  threadRenderStateMock.threadEventIndexMapRef.current = new Map(
    events.map((event, index) => [event.getId(), index])
  );
};

import { THREAD_REVEAL_AFTER_MS } from '../useThreadOpeningReveal';

importBeforeTests(() => import('../RoomTimeline'));

describe('RoomTimeline thread opening pin lifecycle', () => {
  // Thread open-at-latest pins route through virtualizer.scrollToEnd().

  const makePinHarnessElements = (initialScrollTop = 0) => {
    let scrollTop = initialScrollTop;
    const listeners = new Map<string, Set<EventListener>>();
    const scrollElement = {
      addEventListener: vi.fn((type: string, listener: EventListener) => {
        const eventListeners = listeners.get(type) ?? new Set<EventListener>();
        eventListeners.add(listener);
        listeners.set(type, eventListeners);
      }),
      removeEventListener: vi.fn((type: string, listener: EventListener) => {
        listeners.get(type)?.delete(listener);
      }),
      dispatch: (event: Event) => {
        listeners.get(event.type)?.forEach((listener) => listener(event));
      },
      setNativeScrollTop: (nextScrollTop: number) => {
        scrollTop = nextScrollTop;
      },
      getBoundingClientRect: vi.fn(() => ({ top: 0, bottom: 600 })),
      querySelector: vi.fn(() => undefined),
      querySelectorAll: vi.fn(() => []),
      scrollHeight: 4000,
      clientHeight: 600,
      offsetHeight: 600,
      get scrollTop() {
        return scrollTop;
      },
      set scrollTop(nextScrollTop: number) {
        scrollTop = nextScrollTop;
      },
      scrollTo: vi.fn(),
    };
    const innerElement = {
      style: {} as Record<string, string>,
      getBoundingClientRect: () => ({ top: 0 }),
    };
    return { scrollElement, innerElement };
  };

  it('keeps the first wheel movement when opening history completes', async () => {
    const { RoomTimeline } = await import('../RoomTimeline');
    const { loadLatestCachedThreadEvents } = await import('../../event-store/cache/db');
    const threadId = '$opening-input-ownership';
    const thread = buildThread(threadId, '$opening-input-', 0);
    const room = makeRoom({ liveEvents: [] });
    room.getThread = (eventId: string) => (eventId === threadId ? thread.model : null);
    setThreadEvents(thread.initialEvents);
    vi.mocked(loadLatestCachedThreadEvents).mockResolvedValueOnce({
      beforeToken: null,
      events: [],
      hasMoreBefore: false,
      rootEvent: {
        content: { body: 'root', msgtype: 'm.text' },
        event_id: threadId,
        origin_server_ts: 1,
      },
      relationSnapshotComplete: true,
      snapshotComplete: true,
      tailLoaded: true,
    });

    let releaseOpen!: () => void;
    refreshGates.set(
      threadId,
      new Promise<void>((resolve) => {
        releaseOpen = resolve;
      })
    );
    const { scrollElement, innerElement } = makePinHarnessElements();
    const scrollToBottomMock = roomTimelineVirtualizerState.scrollToEndMock;
    const ControlledRoomTimeline = createControlledRoomTimelineHarness(RoomTimeline as never);
    let renderer: ReturnType<typeof create> | undefined;

    try {
      await act(async () => {
        renderer = create(React.createElement(ControlledRoomTimeline, { room, threadId }), {
          createNodeMock: (element) =>
            element.type === scrollType
              ? scrollElement
              : (element.props as Record<string, unknown>)?.['data-thread-count'] !== undefined
                ? innerElement
                : null,
        });
        await flushAsyncWork(5);
      });

      // The verified live receipt is enough to place the warm preview before refresh completes.
      expect(scrollToBottomMock).toHaveBeenCalled();
      scrollToBottomMock.mockClear();
      scrollElement.setNativeScrollTop(3400);
      scrollElement.dispatch(Object.assign(new Event('wheel'), { deltaY: -80 }));
      scrollElement.setNativeScrollTop(3320);

      await act(async () => {
        releaseOpen();
        await flushAsyncWork(10);
      });

      expect(scrollElement.scrollTop).toBe(3320);
      expect(scrollToBottomMock.mock.calls).toEqual([]);

      // A late hydration-shaped band must remain reader-owned after the
      // session open has completed and after later animation frames.
      await act(async () => {
        setThreadEvents([
          ...thread.initialEvents,
          makeEvent('$opening-input-late-band', { threadRootId: threadId, ts: 999 }),
        ]);
        renderer!.update(React.createElement(ControlledRoomTimeline, { room, threadId }));
        await flushAsyncWork(5);
      });
      expect(scrollElement.scrollTop).toBe(3320);
      expect(scrollToBottomMock.mock.calls).toEqual([]);
    } finally {
      releaseOpen();
      refreshGates.delete(threadId);
      act(() => {
        renderer?.unmount();
      });
    }
  });

  it.each(['warm', 'cold'] as const)(
    'opens %s A at Latest, targets a reply in B, and grants a fresh visit on returning to A',
    async (temperature) => {
      const { RoomTimeline } = await import('../RoomTimeline');
      const threadA = '$latch-key-a';
      const threadB = '$latch-key-b';
      const a = buildThread(threadA, '$ka-', 0);
      const b = buildThread(threadB, '$kb-', 0);
      const room = makeRoom({ liveEvents: [] });
      room.getThread = (eventId: string) =>
        eventId === threadA ? a.model : eventId === threadB ? b.model : null;
      setThreadEvents(temperature === 'cold' ? [] : a.initialEvents);
      const { scrollElement, innerElement } = makePinHarnessElements();
      const scrollToBottomMock = roomTimelineVirtualizerState.scrollToEndMock;
      const ControlledRoomTimeline = createControlledRoomTimelineHarness(RoomTimeline as never);
      let renderer: ReturnType<typeof create> | undefined;
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        scrollToBottomMock.mockClear();
        await act(async () => {
          renderer = create(
            React.createElement(ControlledRoomTimeline, { room, threadId: threadA }),
            {
              createNodeMock: (element) =>
                element.type === scrollType
                  ? scrollElement
                  : (element.props as Record<string, unknown>)?.['data-thread-count'] !== undefined
                    ? innerElement
                    : null,
            }
          );
          await flushAsyncWork(10);
        });
        await act(async () => {
          await vi.advanceTimersByTimeAsync(THREAD_REVEAL_AFTER_MS);
        });
        if (temperature === 'cold') {
          expect(scrollToBottomMock).not.toHaveBeenCalled();
          await act(async () => {
            setThreadEvents(a.initialEvents);
            renderer!.update(
              React.createElement(ControlledRoomTimeline, { room, threadId: threadA })
            );
            await flushAsyncWork(5);
          });
        }
        expect(scrollToBottomMock).toHaveBeenCalled();

        scrollToBottomMock.mockClear();
        await act(async () => {
          setThreadEvents(b.initialEvents);
          renderer!.update(
            React.createElement(ControlledRoomTimeline, {
              room,
              threadId: threadB,
              eventId: '$kb-150',
            })
          );
          await flushAsyncWork(10);
        });
        // Growth in the target view still does not place the latest end.
        await act(async () => {
          setThreadEvents([
            ...b.initialEvents,
            makeEvent('$kb-band', { threadRootId: threadB, ts: 999 }),
          ]);
          renderer!.update(
            React.createElement(ControlledRoomTimeline, {
              room,
              threadId: threadB,
              eventId: '$kb-150',
            })
          );
          await flushAsyncWork(5);
        });
        expect(scrollToBottomMock.mock.calls).toEqual([]);

        scrollElement.setNativeScrollTop(1200);
        await act(async () => {
          setThreadEvents(a.initialEvents);
          renderer!.update(
            React.createElement(ControlledRoomTimeline, { room, threadId: threadA })
          );
          await flushAsyncWork(5);
        });
        await act(async () => {
          await vi.advanceTimersByTimeAsync(THREAD_REVEAL_AFTER_MS);
        });
        expect(scrollToBottomMock).toHaveBeenCalled();
      } finally {
        act(() => {
          renderer?.unmount();
        });
        vi.useRealTimers();
      }
    }
  );

  it('does not place the latest end in B when an old cache read for A completes', async () => {
    const { RoomTimeline } = await import('../RoomTimeline');
    const threadA = '$latch-pend-a';
    const threadB = '$latch-pend-b';
    const a = buildThread(threadA, '$pa-', 0);
    const b = buildThread(threadB, '$pb-', 0);
    const room = makeRoom({ liveEvents: [] });
    room.getThread = (eventId: string) =>
      eventId === threadA ? a.model : eventId === threadB ? b.model : null;
    setThreadEvents(a.initialEvents);
    const { scrollElement, innerElement } = makePinHarnessElements();
    const scrollToBottomMock = roomTimelineVirtualizerState.scrollToEndMock;
    const ControlledRoomTimeline = createControlledRoomTimelineHarness(RoomTimeline as never);
    let renderer: ReturnType<typeof create> | undefined;
    // Hold A’s cache read until B is committed.
    let releaseThreadAOpen!: () => void;
    threadOpenGates.set(
      threadA,
      new Promise<void>((resolve) => {
        releaseThreadAOpen = resolve;
      })
    );
    try {
      await act(async () => {
        renderer = create(
          React.createElement(ControlledRoomTimeline, { room, threadId: threadA }),
          {
            createNodeMock: (element) =>
              element.type === scrollType
                ? scrollElement
                : (element.props as Record<string, unknown>)?.['data-thread-count'] !== undefined
                  ? innerElement
                  : null,
          }
        );
        await flushAsyncWork(5);
      });

      // Switch to B (focused-event open) while A's read is parked.
      await act(async () => {
        setThreadEvents(b.initialEvents);
        renderer!.update(
          React.createElement(ControlledRoomTimeline, {
            room,
            threadId: threadB,
            eventId: '$pb-150',
          })
        );
        await flushAsyncWork(10);
      });
      // Release A's read; neither that data nor later growth in B authorizes latest.
      scrollToBottomMock.mockClear();
      await act(async () => {
        releaseThreadAOpen();
        await flushAsyncWork(10);
      });
      expect(scrollToBottomMock.mock.calls).toEqual([]);

      await act(async () => {
        setThreadEvents([
          ...b.initialEvents,
          makeEvent('$pb-band', { threadRootId: threadB, ts: 999 }),
        ]);
        renderer!.update(
          React.createElement(ControlledRoomTimeline, {
            room,
            threadId: threadB,
            eventId: '$pb-150',
          })
        );
        await flushAsyncWork(5);
      });
      expect(scrollToBottomMock.mock.calls).toEqual([]);
    } finally {
      threadOpenGates.clear();
      act(() => {
        renderer?.unmount();
      });
    }
  });
});
