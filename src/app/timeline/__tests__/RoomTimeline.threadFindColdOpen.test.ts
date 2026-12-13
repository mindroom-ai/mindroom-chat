import React from 'react';
import { Direction } from 'matrix-js-sdk';
import { act } from 'react-test-renderer';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useFindTarget } from '../../shortcuts/findTarget';
import type { useTimelineFind } from '../find/useTimelineFind';
import { importBeforeTests } from '../../../test/utils/importBeforeTests';
import {
  create,
  createControlledRoomTimelineHarness,
  flushAsyncWork,
  makeEvent,
  makeRoom,
  makeTimeline,
  matrixClientMock,
  threadRenderStateMock,
} from '../test-utils/RoomTimeline.test.shared';

vi.mock('../../shortcuts/findTarget', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../shortcuts/findTarget')>()),
  useFindTarget: vi.fn(),
}));

importBeforeTests(() => import('../RoomTimeline'));

const deferred = <T = void>() => {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
};

let renderer: ReturnType<typeof create> | undefined;

afterEach(async () => {
  vi.useRealTimers();
  if (renderer) {
    await act(async () => {
      renderer?.unmount();
      await flushAsyncWork(2);
    });
  }
  renderer = undefined;
  delete (threadRenderStateMock as { loadedReplyCount?: number }).loadedReplyCount;
  vi.mocked(useFindTarget).mockClear();
});

describe('ThreadTimeline Find during cold open', () => {
  it('waits for initialBackwardLoading instead of stopping auto-pagination when the first SDK page replaces the live timeline', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const previousHTMLElement = globalThis.HTMLElement;
    const previousAdd = document.addEventListener;
    const previousRemove = document.removeEventListener;
    Object.assign(globalThis, { HTMLElement: class {} });
    Object.assign(document, { addEventListener: vi.fn(), removeEventListener: vi.fn() });

    try {
      const { reconcileThreadBackwardPagination } =
        await import('../../event-store/timeline/threadPaginationUtils');
      const paginationUtils = await vi.importActual<
        typeof import('../../event-store/timeline/threadPaginationUtils')
      >('../../event-store/timeline/threadPaginationUtils');
      vi.mocked(reconcileThreadBackwardPagination).mockImplementation(
        paginationUtils.reconcileThreadBackwardPagination
      );

      const { RoomTimeline } = await import('../RoomTimeline');
      const { TimelineViewport } = await import('../TimelineViewport');

      const threadId = '$root';
      const root = makeEvent(threadId, {
        ts: 1,
        isThreadRoot: true,
        content: { msgtype: 'm.text', body: 'thread root' },
      });
      Object.assign(root, {
        getServerAggregatedRelation: (type: string) =>
          type === 'm.thread' ? { count: 3 } : undefined,
      });
      const olderNeedle = makeEvent('$reply-1', {
        ts: 2,
        threadRootId: threadId,
        relation: { rel_type: 'm.thread', event_id: threadId },
        content: { msgtype: 'm.text', body: 'hidden needle in older page' },
      });
      const middleReply = makeEvent('$reply-2', {
        ts: 3,
        threadRootId: threadId,
        relation: { rel_type: 'm.thread', event_id: threadId },
        content: { msgtype: 'm.text', body: 'middle reply' },
      });
      const latestReply = makeEvent('$reply-3', {
        ts: 4,
        threadRootId: threadId,
        relation: { rel_type: 'm.thread', event_id: threadId },
        content: { msgtype: 'm.text', body: 'latest reply' },
      });

      const syncRenderEvents = (events: ReturnType<typeof makeEvent>[]) => {
        threadRenderStateMock.threadEvents = events;
        threadRenderStateMock.ownThreadEvents = events;
        threadRenderStateMock.threadEventIndexMapRef.current = new Map(
          events.map((event, index) => [event.getId(), index])
        );
        (threadRenderStateMock as { loadedReplyCount?: number }).loadedReplyCount = Math.max(
          0,
          events.length - 1
        );
      };

      const initialLiveTimeline = makeTimeline([latestReply], { backwardToken: null });
      const replacementLiveTimeline = makeTimeline([middleReply, latestReply], {
        backwardToken: 'tok-page-2',
      });
      let activeLiveTimeline = initialLiveTimeline;

      const threadTimelineSet = {
        getLiveTimeline: () => activeLiveTimeline,
        getTimelines: () => [activeLiveTimeline],
        getTimelineForEvent: (id: string) =>
          activeLiveTimeline.getEvents().some((event) => event.getId() === id)
            ? activeLiveTimeline
            : undefined,
      };
      Object.assign(initialLiveTimeline, { getTimelineSet: () => threadTimelineSet });
      Object.assign(replacementLiveTimeline, { getTimelineSet: () => threadTimelineSet });

      const initDeferred = deferred<void>();
      const thread = {
        id: threadId,
        rootEvent: root,
        events: [latestReply],
        initialEventsFetched: false,
        initialize: vi.fn(() => initDeferred.promise),
        replayEvents: null as ReturnType<typeof makeEvent>[] | null,
        get timeline() {
          return activeLiveTimeline.getEvents();
        },
        length: 3,
        setEventMetadata: vi.fn(),
        flushPendingTimelineReset: vi.fn(),
        getUnfilteredTimelineSet: () => threadTimelineSet,
        lastReply: () => latestReply,
        on: vi.fn(),
        removeListener: vi.fn(),
      };

      syncRenderEvents([root, latestReply]);
      const room = makeRoom({ liveEvents: [root], threads: [thread] });

      matrixClientMock.paginateEventTimeline.mockImplementation(async (timeline) => {
        if (timeline === initialLiveTimeline) {
          // Simulates joining the SDK's in-flight first-page initialization which replaces liveTimeline.
          await initDeferred.promise;
          return true;
        }
        if (timeline === replacementLiveTimeline) {
          replacementLiveTimeline.getEvents().unshift(olderNeedle);
          thread.events = [olderNeedle, middleReply, latestReply];
          replacementLiveTimeline.setPaginationToken(null, Direction.Backward);
          syncRenderEvents([root, olderNeedle, middleReply, latestReply]);
          return false;
        }
        return false;
      });

      const ControlledRoomTimeline = createControlledRoomTimelineHarness(RoomTimeline as never);
      await act(async () => {
        renderer = create(
          React.createElement(ControlledRoomTimeline, {
            room,
            threadId,
            extraProps: { findEnabled: true },
          })
        );
        await flushAsyncWork(10);
      });

      const getFind = () =>
        renderer!.root.findByType(TimelineViewport).props.find as ReturnType<
          typeof useTimelineFind
        >;

      // Open Find and enter a query while initialBackwardLoading is still true.
      const target = vi.mocked(useFindTarget).mock.lastCall?.[0];
      act(() => {
        expect(target?.handlers.open()).toBe(true);
      });
      act(() => {
        getFind().bar.onQueryChange('needle');
      });

      // Advance past useFindOlderHistory's 80ms debounce while the first SDK page is still in flight.
      await act(async () => {
        vi.advanceTimersByTime(150);
        getFind().bar.onLoadOlder?.();
        await flushAsyncWork(5);
      });

      expect(getFind().bar.searchingOlder).toBe(true);
      expect(getFind().bar.loadingOlder).toBe(true);
      expect(matrixClientMock.paginateEventTimeline).not.toHaveBeenCalled();

      // First SDK page finishes: SDK replaces the live EventTimeline and exposes a backward cursor.
      await act(async () => {
        activeLiveTimeline = replacementLiveTimeline;
        thread.initialEventsFetched = true;
        thread.events = [middleReply, latestReply];
        syncRenderEvents([root, middleReply, latestReply]);
        initDeferred.resolve();
        await flushAsyncWork(15);
      });

      // Auto-pagination must continue into page 2 and locate the older match.
      await act(async () => {
        vi.advanceTimersByTime(150);
        await flushAsyncWork(15);
      });

      expect(matrixClientMock.paginateEventTimeline).toHaveBeenCalledTimes(1);
      expect(matrixClientMock.paginateEventTimeline).toHaveBeenCalledWith(
        replacementLiveTimeline,
        expect.objectContaining({ backwards: true })
      );
      expect(getFind().bar.matchCount).toBe(1);
      expect(getFind().revealRequest?.eventId).toBe('$reply-1');
      expect(getFind().bar.searchingOlder).toBe(false);
      expect(getFind().bar.loadingOlder).toBe(false);
    } finally {
      if (renderer) {
        await act(async () => {
          renderer?.unmount();
          await flushAsyncWork(2);
        });
        renderer = undefined;
      }
      Object.assign(globalThis, { HTMLElement: previousHTMLElement });
      Object.assign(document, {
        addEventListener: previousAdd,
        removeEventListener: previousRemove,
      });
    }
  });
});
