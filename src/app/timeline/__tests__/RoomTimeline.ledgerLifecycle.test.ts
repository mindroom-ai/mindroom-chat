import React from 'react';
import { act } from 'react-test-renderer';
import { describe, expect, it, vi } from 'vitest';
import { importBeforeTests } from '../../../test/utils/importBeforeTests';
import * as deepTrace from '../../diagnostics/deepTrace';
import * as timelineDebug from '../../diagnostics/timelineDebug';
import { deferred } from '../../threads/open/test-utils/deferred';
import { requestBottomPin } from '../bottomFollowOwner';
import type { ThreadReadingMemory } from '../roomTimelineScroll';
import { THREAD_REVEAL_AFTER_MS } from '../useThreadOpeningReveal';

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
  emitClientSync,
  flushAsyncWork,
  makeEvent,
  makeRoom,
  makeTimeline,
  matrixClientMock,
  roomTimelineVirtualizerState,
  scrollType,
  threadRenderStateMock,
} from '../test-utils/RoomTimeline.test.shared';

type MockEvent = ReturnType<typeof makeEvent>;

const buildThread = (rootId: string, replyPrefix: string) => {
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
  return { initialEvents, model };
};

const setThreadEvents = (events: MockEvent[]) => {
  threadRenderStateMock.threadEvents = events;
  threadRenderStateMock.threadEventIndexMapRef.current = new Map(
    events.map((event, index) => [event.getId(), index])
  );
};

importBeforeTests(() => import('../RoomTimeline'));

describe('RoomTimeline thread opening pin lifecycle', () => {
  // Thread open-at-latest pins route through virtualizer.scrollToEnd().

  const makePinHarness = (
    RoomTimeline: typeof import('../RoomTimeline').RoomTimeline,
    room: ReturnType<typeof makeRoom>,
    threadReadingMemory?: ThreadReadingMemory
  ) => {
    const ControlledRoomTimeline = createControlledRoomTimelineHarness(RoomTimeline as never);
    const renderThread = (threadId: string, eventId?: string) =>
      React.createElement(ControlledRoomTimeline, {
        room,
        threadId,
        ...(eventId && { eventId }),
        extraProps: { threadReadingMemory },
      });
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
      getBoundingClientRect: vi.fn(() => ({ top: 0, bottom: 600, height: 600 })),
      querySelector: vi.fn<(selector: string) => object | undefined>(() => undefined),
      querySelectorAll: vi.fn<(selector: string) => object[]>(() => []),
      scrollHeight: 4000,
      clientHeight: 600,
      offsetHeight: 600,
      scrollTop: 0,
      scrollTo: vi.fn(),
    };
    const innerElement = {
      style: {} as Record<string, string>,
      getBoundingClientRect: () => ({ top: 0 }),
    };
    const createNodeMock = (element: React.ReactElement) =>
      element.type === scrollType
        ? scrollElement
        : (element.props as Record<string, unknown>)?.['data-thread-count'] !== undefined
          ? innerElement
          : null;
    const showPreview = (id: string) => {
      const row = {
        getAttribute: () => id,
        getBoundingClientRect: () => ({ top: 10, bottom: 100 }),
      };
      scrollElement.querySelectorAll.mockImplementation((selector) =>
        selector === '[data-long-text-preview]' ? [{ closest: () => row }] : []
      );
    };
    return { scrollElement, createNodeMock, renderThread, showPreview };
  };

  it.each([false, true])('keeps the first wheel movement (awaiting sync: %s)', async (pending) => {
    const { RoomTimeline } = await import('../RoomTimeline');
    const { loadLatestCachedThreadEvents } = await import('../../event-store/cache/db');
    const threadId = '$opening-input-ownership';
    const thread = buildThread(threadId, '$opening-input-');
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

    const { promise: refresh, resolve: releaseOpen } = deferred<void>();
    refreshGates.set(threadId, refresh);
    const { scrollElement, createNodeMock, renderThread } = makePinHarness(RoomTimeline, room);
    const scrollToBottomMock = roomTimelineVirtualizerState.scrollToEndMock;
    const recording = vi.spyOn(deepTrace, 'isDeepTraceRecording').mockReturnValue(true);
    const log = vi.spyOn(timelineDebug, 'logTimelineDebug');
    if (pending) matrixClientMock.getSyncState.mockReturnValue('RECONNECTING');
    let renderer: ReturnType<typeof create> | undefined;

    try {
      await act(async () => {
        renderer = create(renderThread(threadId), { createNodeMock });
        await flushAsyncWork(5);
      });

      // The verified live receipt is enough to place the warm preview before refresh completes.
      if (pending) expect(scrollToBottomMock).not.toHaveBeenCalled();
      else expect(scrollToBottomMock).toHaveBeenCalled();
      scrollToBottomMock.mockClear();
      scrollElement.scrollTop = pending ? 0 : 3400;
      scrollElement.dispatch(Object.assign(new Event('wheel'), { deltaY: pending ? 80 : -80 }));
      const readerTop = pending ? 80 : 3320;
      scrollElement.scrollTop = readerTop;
      if (pending)
        expect(log).toHaveBeenCalledWith(
          expect.any(String),
          'thread-viewport-loss',
          expect.objectContaining({ scrollTop: 0, scrollRelease: false }),
          { deepTraceOnly: true }
        );

      await act(async () => {
        if (pending) {
          matrixClientMock.getSyncState.mockReturnValue('SYNCING');
          emitClientSync();
        }
        releaseOpen();
        await flushAsyncWork(10);
      });

      expect(scrollElement.scrollTop).toBe(readerTop);
      expect(scrollToBottomMock.mock.calls).toEqual([]);
      if (pending)
        expect(log).toHaveBeenCalledWith(
          expect.any(String),
          'thread-viewport-reveal',
          expect.objectContaining({ scrollTop: readerTop, openingActive: false, timedOut: false }),
          { deepTraceOnly: true }
        );

      // A late hydration-shaped band must remain reader-owned after the
      // session open has completed and after later animation frames.
      await act(async () => {
        setThreadEvents([
          ...thread.initialEvents,
          makeEvent('$opening-input-late-band', { threadRootId: threadId, ts: 999 }),
        ]);
        renderer!.update(renderThread(threadId));
        await flushAsyncWork(5);
      });
      expect(scrollElement.scrollTop).toBe(readerTop);
      expect(scrollToBottomMock.mock.calls).toEqual([]);
    } finally {
      releaseOpen();
      refreshGates.delete(threadId);
      act(() => {
        renderer?.unmount();
      });
      recording.mockRestore();
      log.mockRestore();
    }
  });

  it('carries explicit Latest only to the intended permalink replacement', async () => {
    const { RoomTimeline } = await import('../RoomTimeline');
    const { TimelineViewport } = await import('../TimelineViewport');
    const threadId = '$permalink';
    const { initialEvents, model } = buildThread(threadId, '$link-');
    const room = makeRoom({ liveEvents: [model.rootEvent] });
    room.getThread = () => model;
    setThreadEvents(initialEvents);
    matrixClientMock.getSyncState.mockReturnValue('RECONNECTING');
    const { createNodeMock, renderThread } = makePinHarness(RoomTimeline, room);
    let renderer: ReturnType<typeof create> | undefined;
    const viewport = () => renderer!.root.findByType(TimelineViewport).props;
    const show = (target?: string) =>
      act(async () => {
        const view = renderThread(threadId, target);
        if (renderer) renderer.update(view);
        else renderer = create(view, { createNodeMock });
        await flushAsyncWork(5);
      });
    try {
      await show('$link-150');
      await act(() => viewport().onJumpToLatest());
      await show();
      expect(viewport().scroll.bottomFollow.canFollowEdge()).toBe(true);
      await show('$link-150');
      await show();
      expect(viewport().scroll.bottomFollow.canFollowEdge()).toBe(false);
    } finally {
      act(() => renderer?.unmount());
    }
  });

  it('pages on an upward wheel after moving a short caught-up thread to another pane', async () => {
    const { RoomTimeline } = await import('../RoomTimeline');
    const probe = vi.spyOn(await import('../../event-store/cache/cacheProbe'), 'countCacheProbe');
    const threadId = '$short-handoff';
    const { initialEvents, model } = buildThread(threadId, '$short-');
    Object.assign(model, { initialEventsFetched: true, initialize: () => undefined });
    const room = makeRoom({ liveEvents: [model.rootEvent] });
    room.getThread = () => model;
    setThreadEvents([model.rootEvent, initialEvents.at(-1)!]);
    const { createNodeMock, renderThread, scrollElement } = makePinHarness(RoomTimeline, room, {
      place: { latest: true, readProtection: 'end' },
    });
    scrollElement.scrollHeight = scrollElement.clientHeight;
    scrollElement.querySelector.mockReturnValue({});
    let renderer: ReturnType<typeof create> | undefined;
    try {
      await act(async () => {
        renderer = create(renderThread(threadId), { createNodeMock });
        await flushAsyncWork(15);
      });
      roomTimelineVirtualizerState.lastInstance!.range = { startIndex: 0, endIndex: 1 };
      await act(async () => {
        scrollElement.dispatch(Object.assign(new Event('wheel'), { deltaY: -80 }));
        await flushAsyncWork();
      });
      expect(probe).toHaveBeenCalledWith('threadAutoPaginateBackFired');
    } finally {
      delete roomTimelineVirtualizerState.lastInstance?.range;
      probe.mockRestore();
      act(() => renderer?.unmount());
    }
  });

  it.each([false, true])('protects partial history during catch-up (jump: %s)', async (jump) => {
    const { RoomTimeline } = await import('../RoomTimeline');
    const view = await import('../TimelineViewport');
    const nav = vi.spyOn(view, 'useTimelineNavReceipts');
    const { JumpToLatestAction } = await import('../RoomTimelineOverlays');
    const threadId = '$opening-partial-tail';
    const { initialEvents, model } = buildThread(threadId, '$partial-');
    const available = initialEvents.slice(0, 2);
    const timeline = makeTimeline(available);
    const { promise: page, resolve: releasePage } = deferred<void>();
    Object.assign(model, {
      events: available,
      length: initialEvents.length - 1,
      getReadReceiptForUserId: () => ({
        eventId: available[1]!.getId(),
        data: { thread_id: threadId },
      }),
      getUnfilteredTimelineSet: () => ({ getLiveTimeline: () => timeline }),
      initialize: () => page,
    });
    const room = makeRoom({ liveEvents: available.slice(0, 1) });
    room.getThread = (id: string) => (id === threadId ? model : null);
    setThreadEvents(available);
    const { createNodeMock, renderThread, showPreview } = makePinHarness(RoomTimeline, room);
    const scrollToEnd = roomTimelineVirtualizerState.scrollToEndMock;
    let renderer: ReturnType<typeof create> | undefined;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      await act(async () => {
        renderer = create(renderThread(threadId), { createNodeMock });
        await flushAsyncWork();
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(THREAD_REVEAL_AFTER_MS);
      });
      expect(renderer!.root.findByType(JumpToLatestAction).props).toMatchObject({
        showLatest: true,
        incompleteUnread: 'top',
      });
      if (jump)
        await act(() => renderer!.root.findByType(view.TimelineViewport).props.onJumpToLatest());
      scrollToEnd.mockClear();
      await act(async () => {
        available.push(...initialEvents.slice(2));
        Object.assign(model, { initialEventsFetched: true });
        setThreadEvents(initialEvents);
        releasePage();
        await page;
        renderer!.update(renderThread(threadId));
        await flushAsyncWork(15);
      });
      if (!jump) {
        expect(renderer!.root.findByType(JumpToLatestAction).props).toMatchObject({
          showLatest: true,
          incompleteUnread: undefined,
        });
        expect(scrollToEnd).not.toHaveBeenCalled();
        return;
      }
      const canRead = nav.mock.lastCall![4].canReadThreadEnd!;
      for (const index of [1, 2]) {
        showPreview(initialEvents[index]!.getId());
        expect(canRead()).toBe(index === 1); // Only the historical preview is already read.
      }
    } finally {
      nav.mockRestore();
      releasePage();
      act(() => renderer?.unmount());
      vi.useRealTimers();
    }
  });

  it('checks previews against late finishes and receipts after Jump to Latest', async () => {
    const { RoomTimeline } = await import('../RoomTimeline');
    const view = await import('../TimelineViewport');
    const { MatrixEvent } = await import('matrix-js-sdk');
    const nav = vi.spyOn(view, 'useTimelineNavReceipts');
    const text = await import('../../matrix/protocol/longText');
    const hydration = vi.spyOn(text, 'subscribeLongTextHydration');
    const stream = await import('../../event-store/threads/streamFinish');
    const finish = vi.spyOn(stream, 'getFinishingEdit');
    const threadId = '$late-finish';
    const { initialEvents, model } = buildThread(threadId, '$preview-');
    const events = initialEvents.slice(0, 3);
    const older = events[1]!.getId();
    const newer = events[2]!.getId();
    let receipt = older;
    const timeline = makeTimeline(events);
    Object.assign(model, {
      events,
      initialize: () => undefined,
      initialEventsFetched: true,
      getReadReceiptForUserId: () => ({ eventId: receipt, data: { thread_id: threadId } }),
      getUnfilteredTimelineSet: () => ({ getLiveTimeline: () => timeline }),
    });
    const room = makeRoom({ liveEvents: [model.rootEvent] });
    room.getThread = () => model;
    setThreadEvents(events);
    const { createNodeMock, renderThread, showPreview, scrollElement } = makePinHarness(
      RoomTimeline,
      room
    );
    let renderer: ReturnType<typeof create> | undefined;
    const viewport = () => renderer!.root.findByType(view.TimelineViewport).props;
    try {
      await act(async () => {
        renderer = create(renderThread(threadId), { createNodeMock });
        await flushAsyncWork(15);
      });
      expect(viewport().tiles.readUptoAbsoluteIndex).toBe(1);
      const edit = new MatrixEvent({ event_id: '$finish', origin_server_ts: 999 });
      finish.mockImplementation((event) => (event.getId() === older ? edit : undefined));
      showPreview(older);
      await act(() => viewport().onJumpToLatest());
      receipt = newer;
      const { bottomFollow, scrollToBottomRef } = viewport().scroll;
      const canRead = nav.mock.lastCall![4].canReadThreadEnd!;
      scrollElement.scrollTop = 3400;
      expect(canRead()).toBe(false);
      expect(bottomFollow.isArmed()).toBe(false);
      expect(bottomFollow.isFollowing(scrollElement)).toBe(false);
      showPreview(newer);
      expect(canRead()).toBe(true);
      expect(bottomFollow.isFollowing(scrollElement)).toBe(true);
      // Growth requested at a readable edge must recheck the DOM when the rows commit.
      requestBottomPin(scrollToBottomRef, true, { followGrowth: true });
      showPreview(older);
      scrollElement.scrollHeight += 800;
      const toEnd = roomTimelineVirtualizerState.scrollToEndMock.mockClear();
      scrollElement.scrollTo.mockClear();
      setThreadEvents([...events, initialEvents[3]!]);
      act(() => renderer!.update(renderThread(threadId)));
      expect(toEnd).not.toHaveBeenCalled();
      expect(scrollElement.scrollTo).not.toHaveBeenCalled();
      const blocked = nav.mock.lastCall![4].canReadThreadEnd!;
      expect(blocked()).toBe(false);
      scrollElement.querySelectorAll.mockReturnValue([]);
      act(() => hydration.mock.lastCall![1]());
      expect(nav.mock.lastCall![4].canReadThreadEnd).not.toBe(blocked);
      expect(nav.mock.lastCall![4].canReadThreadEnd!()).toBe(true);
      expect(bottomFollow.isFollowing(scrollElement)).toBe(false);
    } finally {
      hydration.mockRestore();
      finish.mockRestore();
      nav.mockRestore();
      act(() => renderer?.unmount());
    }
  });

  it.each([
    'own',
    'peer',
    'lag',
    'offline unread',
    'changed unread',
    'gap unread',
    'confirmed unread',
  ] as const)(
    'keeps cached placement separate from follow until server catch-up (%s)',
    async (arrival) => {
      const { RoomTimeline } = await import('../RoomTimeline');
      const { TimelineViewport } = await import('../TimelineViewport');
      const { loadLatestCachedThreadEvents } = await import('../../event-store/cache/db');
      const threadId = '$opening-saved-tail';
      const { initialEvents, model } = buildThread(threadId, '$saved-');
      const available = initialEvents.slice(0, 3);
      const root = available[0]!;
      const startsUnread = arrival.endsWith('unread');
      let lastRead = available[startsUnread ? 1 : 2]!.getId();
      let synthetic = lastRead;
      const timeline = makeTimeline(available);
      Object.assign(model, {
        events: available,
        initialize: () => undefined,
        initialEventsFetched: true,
        getReadReceiptForUserId: (_user: string, real: boolean) => ({
          eventId: real ? lastRead : synthetic,
          data: { thread_id: threadId },
        }),
        getUnfilteredTimelineSet: () => ({ getLiveTimeline: () => timeline }),
      });
      const room = makeRoom({ liveEvents: [root] });
      room.getThread = (id: string) => (id === threadId ? model : null);
      vi.mocked(loadLatestCachedThreadEvents).mockResolvedValueOnce({
        beforeToken: null,
        events: available.slice(1).map(({ event }) => event),
        hasMoreBefore: false,
        rootEvent: root.event,
        relationSnapshotComplete: true,
        snapshotComplete: true,
        tailLoaded: true,
      });
      matrixClientMock.getSyncState.mockReturnValue('RECONNECTING');
      setThreadEvents(available);
      const reading: ThreadReadingMemory | undefined = startsUnread ? {} : undefined;
      const { createNodeMock, renderThread, scrollElement } = makePinHarness(
        RoomTimeline,
        room,
        reading
      );
      const visibleRowId = available[2]!.getId();
      if (reading)
        scrollElement.querySelectorAll.mockImplementation((selector) =>
          selector === '[data-message-id]'
            ? [
                {
                  dataset: { messageId: visibleRowId },
                  getBoundingClientRect: () => ({ top: 24, bottom: 80 }),
                },
              ]
            : []
        );
      const scrollToEnd = roomTimelineVirtualizerState.scrollToEndMock;
      if (!reading) scrollElement.scrollTop = 3400;
      scrollElement.querySelector.mockImplementation((selector) =>
        selector === '[data-index="2"]' ? {} : undefined
      );
      let renderer: ReturnType<typeof create> | undefined;
      const viewport = () => renderer!.root.findByType(TimelineViewport).props;
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        await act(async () => {
          renderer = create(renderThread(threadId), { createNodeMock });
          await flushAsyncWork(15);
        });
        if (reading) {
          expect(viewport().hideRows).toBe(true);
          reading.capture?.(); // Same capture used by Keep on the side.
          expect(reading.place).toBeUndefined();
        }
        await act(async () => {
          await vi.advanceTimersByTimeAsync(THREAD_REVEAL_AFTER_MS);
        });
        expect(viewport()).toMatchObject({ hideRows: false, atBottom: false });
        if (reading) {
          reading.capture?.();
          expect(reading.place).toMatchObject({
            eventId: visibleRowId,
            offset: 24,
            readProtection: { arrived: false },
          });
          expect(viewport().tiles.readUptoAbsoluteIndex).toBe(1);
          const owner = viewport().scroll.bottomFollow;

          await act(async () => {
            scrollElement.dispatch(Object.assign(new Event('wheel'), { deltaY: 3400 }));
            scrollElement.scrollTop = 3400;
            scrollElement.dispatch(new Event('scroll'));
            await flushAsyncWork();
          });
          reading.capture?.();
          expect(reading.place?.readProtection).toMatchObject({ arrived: true });
          expect(viewport().atBottom).toBe(false);
          scrollToEnd.mockClear();
          await act(async () => {
            if (arrival === 'confirmed unread') {
              lastRead = visibleRowId;
              synthetic = lastRead;
            }
            if (arrival === 'gap unread') synthetic = '$unknown';
            if (arrival === 'changed unread') {
              available.push(initialEvents[3]!);
              setThreadEvents([...available]);
            }
            matrixClientMock.getSyncState.mockReturnValue('SYNCING');
            emitClientSync();
            renderer!.update(renderThread(threadId));
            await flushAsyncWork(15);
          });
          expect(scrollToEnd).not.toHaveBeenCalled();
          expect(scrollElement.scrollTop).toBe(3400);
          if (arrival === 'confirmed unread') {
            expect(viewport().tiles.readUptoAbsoluteIndex).toBeUndefined();
            expect(owner.isFollowing(scrollElement)).toBe(true);
            return;
          }
          reading.capture?.();
          expect(reading.place?.readProtection).toBe(
            arrival === 'gap unread' ? 'gap' : arrival === 'changed unread' ? 'unreached' : 'end'
          );
          if (arrival === 'gap unread') expect(viewport().incompleteUnread).toBe('top');
          expect(owner.isFollowing(scrollElement)).toBe(arrival === 'offline unread');
          return;
        }

        scrollToEnd.mockClear();
        await act(async () => {
          if (arrival !== 'own') available.push(initialEvents[3]!);
          const own = makeEvent('$saved-own', {
            threadRootId: threadId,
            ts: 999,
            content: {
              body: 'Own reply',
              'm.relates_to': { rel_type: 'm.thread', event_id: threadId },
            },
          });
          available.push(own);
          synthetic = own.getId();
          setThreadEvents([...available]);
          // The render projection can lag the receipt window on the sync commit.
          if (arrival === 'lag')
            threadRenderStateMock.threadEventIndexMapRef.current.delete(initialEvents[3]!.getId());
          scrollElement.scrollHeight += 1000;
          matrixClientMock.getSyncState.mockReturnValue('SYNCING');
          emitClientSync();
          renderer!.update(renderThread(threadId));
          await flushAsyncWork(15);
        });
        if (arrival !== 'own') {
          expect(viewport()).toMatchObject({ hideRows: false, atBottom: false });
          expect(scrollToEnd).not.toHaveBeenCalled();
        } else {
          expect(viewport().atBottom).toBe(true);
          expect(scrollToEnd).toHaveBeenCalled();
        }
      } finally {
        act(() => renderer?.unmount());
        vi.useRealTimers();
      }
    }
  );

  it.each(['warm', 'cold'] as const)(
    'opens %s A at Latest, targets a reply in B, and grants a fresh visit on returning to A',
    async (temperature) => {
      const { RoomTimeline } = await import('../RoomTimeline');
      const threadA = '$latch-key-a';
      const threadB = '$latch-key-b';
      const a = buildThread(threadA, '$ka-');
      // Give A a connected SDK tail so it chooses Latest, not the gap fallback.
      Object.assign(a.model, { initialize: () => undefined, initialEventsFetched: true });
      const b = buildThread(threadB, '$kb-');
      const room = makeRoom({ liveEvents: [] });
      room.getThread = (eventId: string) =>
        eventId === threadA ? a.model : eventId === threadB ? b.model : null;
      setThreadEvents(temperature === 'cold' ? [] : a.initialEvents);
      const { scrollElement, createNodeMock, renderThread } = makePinHarness(RoomTimeline, room);
      const scrollToBottomMock = roomTimelineVirtualizerState.scrollToEndMock;
      const recording = vi.spyOn(deepTrace, 'isDeepTraceRecording').mockReturnValue(true);
      const log = vi.spyOn(timelineDebug, 'logTimelineDebug');
      const viewportPhases = () =>
        log.mock.calls
          .map(([, phase]) => phase)
          .filter((phase) => phase.startsWith('thread-viewport-'));
      let renderer: ReturnType<typeof create> | undefined;
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const expireRevealBudget = () =>
        act(async () => {
          await vi.advanceTimersByTimeAsync(THREAD_REVEAL_AFTER_MS);
        });
      try {
        scrollToBottomMock.mockClear();
        await act(async () => {
          renderer = create(renderThread(threadA), { createNodeMock });
          await flushAsyncWork(10);
        });
        if (temperature === 'cold') {
          const { JumpToLatestAction } = await import('../RoomTimelineOverlays');
          expect(renderer!.root.findAllByType(JumpToLatestAction)).toHaveLength(0);
        }
        await expireRevealBudget();
        if (temperature === 'cold') {
          expect(scrollToBottomMock).not.toHaveBeenCalled();
          await act(async () => {
            setThreadEvents(a.initialEvents);
            renderer!.update(renderThread(threadA));
            await flushAsyncWork(5);
          });
          // The first usable rows start the reveal budget for a cold opening.
          await expireRevealBudget();
        }
        expect(scrollToBottomMock).toHaveBeenCalled();
        const firstVisitPhases = viewportPhases();
        expect(
          firstVisitPhases.filter((phase) => phase === 'thread-viewport-placement')
        ).toHaveLength(1);

        scrollToBottomMock.mockClear();
        await act(async () => {
          setThreadEvents(b.initialEvents);
          renderer!.update(renderThread(threadB, '$kb-150'));
          await flushAsyncWork(10);
        });
        // Growth in the target view still does not place the latest end.
        await act(async () => {
          setThreadEvents([
            ...b.initialEvents,
            makeEvent('$kb-band', { threadRootId: threadB, ts: 999 }),
          ]);
          renderer!.update(renderThread(threadB, '$kb-150'));
          await flushAsyncWork(5);
        });
        expect(scrollToBottomMock.mock.calls).toEqual([]);
        expect(viewportPhases()).toEqual(firstVisitPhases);

        scrollElement.scrollTop = 1200;
        await act(async () => {
          setThreadEvents(a.initialEvents);
          renderer!.update(renderThread(threadA));
          await flushAsyncWork(5);
        });
        await expireRevealBudget();
        expect(scrollToBottomMock).toHaveBeenCalled();
        expect(
          viewportPhases().filter((phase) => phase === 'thread-viewport-placement')
        ).toHaveLength(2);
      } finally {
        act(() => {
          renderer?.unmount();
        });
        vi.useRealTimers();
        recording.mockRestore();
        log.mockRestore();
      }
    }
  );

  it('does not place the latest end in B when an old cache read for A completes', async () => {
    const { RoomTimeline } = await import('../RoomTimeline');
    const threadA = '$latch-pend-a';
    const threadB = '$latch-pend-b';
    const a = buildThread(threadA, '$pa-');
    const b = buildThread(threadB, '$pb-');
    const room = makeRoom({ liveEvents: [] });
    room.getThread = (eventId: string) =>
      eventId === threadA ? a.model : eventId === threadB ? b.model : null;
    setThreadEvents(a.initialEvents);
    const { createNodeMock, renderThread } = makePinHarness(RoomTimeline, room);
    const scrollToBottomMock = roomTimelineVirtualizerState.scrollToEndMock;
    let renderer: ReturnType<typeof create> | undefined;
    // Hold A’s cache read until B is committed.
    const { promise: open, resolve: releaseThreadAOpen } = deferred<void>();
    threadOpenGates.set(threadA, open);
    try {
      await act(async () => {
        renderer = create(renderThread(threadA), { createNodeMock });
        await flushAsyncWork(5);
      });

      // Switch to B (focused-event open) while A's read is parked.
      await act(async () => {
        setThreadEvents(b.initialEvents);
        renderer!.update(renderThread(threadB, '$pb-150'));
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
        renderer!.update(renderThread(threadB, '$pb-150'));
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
