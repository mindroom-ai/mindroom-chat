import { useEffect, useState } from 'react';
import { Direction, type MatrixClient, type MatrixEvent, type Room } from 'matrix-js-sdk';
import type { Thread } from 'matrix-js-sdk/lib/models/thread';
import to from 'await-to-js';
import {
  hasLoadedFirstThreadPage,
  readSdkBackwardToken,
} from '../../event-store/sdk/threadBootstrapSdk';
import { THREAD_BATCH_SIZE } from '../../event-store/cache/preloadSettings';
import {
  getFirstLinkedTimeline,
  getLinkedTimelines,
  getThreadTimelineEvents,
} from '../../event-store/timeline/linkedTimelines';
import { findEarliestLoadedThreadReplyByCacheOrder } from '../../event-store/timeline/threadPaginationUtils';
import {
  createPreferLiveEventMapper,
  loadThreadCachedPaginationSnapshot,
} from '../../event-store/cache/eventRepository';
import { countCacheProbe } from '../../event-store/cache/cacheProbe';
import { compareCachedPaginationAnchors } from '../../event-store/cache/eventCacheTokenUtils';
import type { PersistThreadEventCache } from '../../event-store/engine/enginePersistFacade';
import { getEarliestLoadedReplyAnchor } from './threadOpenBackwardCursor';
import type {
  ThreadPagination,
  ThreadPaginationRequest,
  ThreadPrependViewportPort,
  ThreadRoute,
  ThreadSessionCommands,
} from './threadSessionTypes';

type ThreadPaginationRuntime = {
  mx: MatrixClient;
  room: Room;
  sessionId: string;
  beginThreadCacheWrite: () => PersistThreadEventCache;
  thread: Thread | null | undefined;
  threadEvents: MatrixEvent[];
  loadError?: boolean;
  retryableLoadError?: boolean;
  viewport: ThreadPrependViewportPort;
};

/** Pending state initializes before virtualizer reads; runtime binds after viewport setup. */
export const useThreadPagination = (session: ThreadSessionCommands, route: ThreadRoute) => {
  const [, publish] = useState(0);
  const [owner] = useState(() => {
    let runtime: ThreadPaginationRuntime | undefined;
    let identity = route;
    let alive = true;
    let nextRequestId = 0;
    const active: Partial<
      Record<
        ThreadPaginationRequest['direction'],
        { request: ThreadPaginationRequest; viewport?: ThreadPrependViewportPort }
      >
    > = {};
    const wake = () => {
      if (alive) publish((revision) => revision + 1);
    };
    const isCurrent = (request: ThreadPaginationRequest) =>
      alive && active[request.direction]?.request === request && session.isCurrent(request.lease);
    const reset = (notify = true) => {
      for (const slot of Object.values(active)) slot?.viewport?.finish(slot.request);
      delete active.backward;
      delete active.forward;
      if (notify) wake();
    };
    const finish = (request: ThreadPaginationRequest) => {
      const slot = active[request.direction];
      if (slot?.request !== request) return;
      delete active[request.direction];
      wake();
      slot.viewport?.finish(request);
    };
    const paginateBack = async (singlePage = false): Promise<boolean> => {
      const lease = session.captureLease();
      if (!runtime || !lease || active.backward) return false;
      const current = runtime;
      const { mx, room, sessionId, thread, threadEvents, viewport, beginThreadCacheWrite } =
        current;
      const persistThreadEventCache = beginThreadCacheWrite();
      const request: ThreadPaginationRequest = {
        lease,
        direction: 'backward',
        requestId: ++nextRequestId,
      };
      if (!viewport.begin(request)) return false;
      active.backward = { request, viewport };
      wake();
      session.beginManualHistoryRead();
      const stillCurrent = () => {
        if (isCurrent(request)) return true;
        countCacheProbe('threadPaginateBackStaleThreadBails');
        return false;
      };
      try {
        const timelineSet = thread?.getUnfilteredTimelineSet();
        const first = timelineSet
          ? getFirstLinkedTimeline(timelineSet.getLiveTimeline(), Direction.Backward)
          : undefined;
        let paginatedWindow: typeof first;
        const serverCursor = first?.getPaginationToken(Direction.Backward);
        // After a failed open only a verified cursor can bypass cached pages.
        let networkError: Error | null = null;
        const canLoadNetwork =
          (!current.loadError || !!current.retryableLoadError) &&
          thread &&
          timelineSet &&
          first &&
          (serverCursor || !hasLoadedFirstThreadPage(thread));
        if (canLoadNetwork) {
          const renderedAnchor = getEarliestLoadedReplyAnchor(threadEvents, lease.threadId);
          const visitedCursors = new Set<string>();
          let cursor = serverCursor;
          let pageStart = first;
          do {
            if (cursor) visitedCursors.add(cursor);
            const live = timelineSet.getLiveTimeline();
            const requested = pageStart;
            const signal = mx.getBackgroundAbortSignal?.();
            // eslint-disable-next-line no-await-in-loop
            const [error] = await to(
              Promise.resolve().then(() =>
                mx.paginateEventTimeline(requested, { backwards: true, limit: THREAD_BATCH_SIZE })
              )
            );
            if (signal?.aborted) return false;
            networkError = error;
            if (networkError) break;
            const currentLive = timelineSet.getLiveTimeline();
            const linked = getLinkedTimelines(currentLive);
            // A resolved `false` can be a terminal page, or a reset that dropped the request.
            if (currentLive !== live || !linked.includes(requested)) return false;
            paginatedWindow = live;
            pageStart = linked[0]!;
            // Accepted SDK work remains durable even if navigation changed ownership.
            persistThreadEventCache(
              lease.threadId,
              getThreadTimelineEvents(thread),
              thread.rootEvent,
              readSdkBackwardToken(thread, pageStart, true)
            );
            if (!stillCurrent()) return false;
            const serverAnchor = getEarliestLoadedReplyAnchor(
              getThreadTimelineEvents(thread),
              lease.threadId
            );
            if (
              singlePage ||
              !renderedAnchor ||
              (serverAnchor && compareCachedPaginationAnchors(serverAnchor, renderedAnchor) < 0)
            )
              break;
            // Room/cache seeds may extend beyond the SDK window. Cross their
            // overlap in this request so one click reaches unseen older history.
            cursor = pageStart.getPaginationToken(Direction.Backward);
          } while (cursor && !visitedCursors.has(cursor));
        }
        if (networkError) countCacheProbe('threadPaginateBackNetworkErrors');
        if (!canLoadNetwork || networkError) {
          if (!stillCurrent()) return false;
          const cached = await loadThreadCachedPaginationSnapshot({
            sessionId,
            roomId: room.roomId,
            threadId: lease.threadId,
            earliestLoadedReply: findEarliestLoadedThreadReplyByCacheOrder(
              threadEvents,
              lease.threadId
            ),
            heldEventIds: new Set(threadEvents.flatMap((mEvent) => mEvent.getId() ?? [])),
            limit: THREAD_BATCH_SIZE,
            mapEvent: createPreferLiveEventMapper(room, mx.getEventMapper()),
          }).catch(() => undefined);
          if (!stillCurrent() || !cached) return false;
          if (cached.status === 'cache-hit') {
            const cachedTimeline = timelineSet
              ? getFirstLinkedTimeline(timelineSet.getLiveTimeline(), Direction.Backward)
              : undefined;
            const beforeToken = cached.cachedPage.beforeToken;
            const liveSdkCursor = cachedTimeline?.getPaginationToken(Direction.Backward);
            const canUpdateSdkCursor = !current.loadError && typeof liveSdkCursor !== 'string';
            const backwardBoundaryConfirmed =
              canUpdateSdkCursor &&
              !!thread &&
              hasLoadedFirstThreadPage(thread) &&
              beforeToken === null;
            if (
              cachedTimeline &&
              canUpdateSdkCursor &&
              (typeof beforeToken === 'string' || backwardBoundaryConfirmed)
            ) {
              cachedTimeline.setPaginationToken(beforeToken ?? null, Direction.Backward);
            }
            await viewport.waitForQuiescence(request);
            if (!stillCurrent()) return false;
            const committed = session.commitPage(lease, {
              kind: 'back-cache',
              events: cached.events,
              unbackedBackwardGap:
                typeof beforeToken === 'string' &&
                liveSdkCursor == null &&
                (!cachedTimeline || !canUpdateSdkCursor),
              hasOlderCachedPages: cached.cachedPage.hasMoreBefore,
              confirmedBackwardStart: backwardBoundaryConfirmed ? cachedTimeline : undefined,
            });
            if (committed) countCacheProbe('threadPaginateBackCacheCommits');
            return committed;
          }

          countCacheProbe('threadPaginateBackCacheMisses');
          if (!thread) countCacheProbe('threadPaginateBackNoThread');
          else if (!serverCursor) {
            countCacheProbe('threadPaginateBackNoToken');
            session.markBackwardExhausted(lease);
          }
          return false;
        }
        if (!stillCurrent()) return false;
        await viewport.waitForQuiescence(request);
        if (!stillCurrent()) return false;
        const live = timelineSet.getLiveTimeline();
        if (live !== paginatedWindow) return false;
        const backwardStart = getFirstLinkedTimeline(live, Direction.Backward);
        const token = readSdkBackwardToken(thread, backwardStart, true);
        if (token === null && backwardStart.getPaginationToken(Direction.Backward) !== null) {
          backwardStart.setPaginationToken(null, Direction.Backward);
        }
        const committed = session.commitPage(lease, {
          kind: 'back-network',
          confirmedBackwardStart: token === null ? backwardStart : undefined,
        });
        if (committed) countCacheProbe('threadPaginateBackNetworkCommits');
        return committed;
      } finally {
        finish(request);
      }
    };
    const paginateFront = async () => {
      const lease = session.captureLease();
      if (!runtime?.thread || !lease || active.forward) return;
      const { mx, thread, beginThreadCacheWrite } = runtime;
      const persistThreadEventCache = beginThreadCacheWrite();
      const linked = getLinkedTimelines(thread.getUnfilteredTimelineSet().getLiveTimeline());
      const last = linked[linked.length - 1];
      if (!last?.getPaginationToken(Direction.Forward)) return;
      const request: ThreadPaginationRequest = {
        lease,
        direction: 'forward',
        requestId: ++nextRequestId,
      };
      active.forward = { request };
      wake();
      try {
        const [error] = await to(
          mx.paginateEventTimeline(last, { backwards: false, limit: THREAD_BATCH_SIZE })
        );
        if (error) return;
        const tailLoaded = !last.getPaginationToken(Direction.Forward);
        persistThreadEventCache(
          lease.threadId,
          getThreadTimelineEvents(thread),
          thread.rootEvent,
          undefined,
          tailLoaded
        );
        if (!isCurrent(request)) return;
        session.commitPage(lease, { kind: 'front-network', tailLoaded });
      } finally {
        finish(request);
      }
    };
    return {
      observeRoute: (next: ThreadRoute) => {
        if (identity.roomId !== next.roomId || identity.threadId !== next.threadId) {
          reset(false);
          runtime = undefined;
        }
        identity = next;
      },
      mount: () => {
        alive = true;
      },
      cleanup: () => {
        alive = false;
        reset(false);
      },
      bindRuntime: (next: ThreadPaginationRuntime) => {
        runtime = next;
      },
      paginateBack: async () => {
        await paginateBack();
      },
      paginateBackForFind: () => paginateBack(true),
      paginateFront,
      isPending: (direction: ThreadPaginationRequest['direction']) => !!active[direction],
      reset: () => reset(),
    };
  });
  owner.observeRoute(route);
  useEffect(() => {
    owner.mount();
    return owner.cleanup;
  }, [owner]);
  const pagination: ThreadPagination = {
    snapshot: {
      backward: owner.isPending('backward') ? 'pending' : 'idle',
      forward: owner.isPending('forward') ? 'pending' : 'idle',
    },
    paginateBack: owner.paginateBack,
    paginateBackForFind: owner.paginateBackForFind,
    paginateFront: owner.paginateFront,
    isPending: owner.isPending,
    reset: owner.reset,
  };
  return { pagination, bindRuntime: owner.bindRuntime };
};
