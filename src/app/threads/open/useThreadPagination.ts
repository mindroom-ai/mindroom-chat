import { useEffect, useState } from 'react';
import { Direction, type MatrixClient, type MatrixEvent, type Room } from 'matrix-js-sdk';
import type { Thread } from 'matrix-js-sdk/lib/models/thread';
import { getRelationsThreadFilter } from 'matrix-js-sdk/lib/thread-utils';
import { noUnsafeEventProps } from 'matrix-js-sdk/lib/utils';
import to from 'await-to-js';
import {
  confirmBackwardStart,
  hasLoadedFirstThreadPage,
  readSdkBackwardToken,
} from '../../event-store/sdk/threadBootstrapSdk';
import { fetchThreadRelationPage } from '../../event-store/engine/threadRelationsFetcher';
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
  captureCacheStoreWriteLease,
  isCacheStoreWriteLeaseCurrent,
} from '../../event-store/cache/eventRepository';
import { countCacheProbe } from '../../event-store/cache/cacheProbe';
import { compareCachedPaginationAnchors } from '../../event-store/cache/eventCacheTokenUtils';
import type { PersistThreadEventCache } from '../../event-store/engine/enginePersistFacade';
import { useLatestRef } from '../../lib/hooks/useLatestRef';
import { getEarliestLoadedReplyAnchor } from './threadOpenBackwardCursor';
import type {
  ThreadOpenLease,
  ThreadPagination,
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

export const useThreadPagination = (
  session: ThreadSessionCommands,
  route: ThreadRoute,
  runtime: ThreadPaginationRuntime
): ThreadPagination => {
  const runtimeRef = useLatestRef(runtime);
  const [, publish] = useState(0);
  const [owner] = useState(() => {
    let identity = route;
    let alive = true;
    type Request = { lease: ThreadOpenLease };
    let active: Request | undefined;
    const wake = () => {
      if (alive) publish((revision) => revision + 1);
    };
    const isCurrent = (request: Request) =>
      alive && active === request && session.isCurrent(request.lease);
    const paginateBack = async (singlePage = false): Promise<boolean> => {
      const lease = session.captureLease();
      if (!lease || active) return false;
      const current = runtimeRef.current;
      const { mx, room, sessionId, thread, threadEvents, viewport, beginThreadCacheWrite } =
        current;
      const persistThreadEventCache = beginThreadCacheWrite();
      const cacheLease = captureCacheStoreWriteLease(sessionId, room.roomId);
      const request = { lease };
      active = request;
      const stillCurrent = () => {
        if (isCurrent(request)) return true;
        countCacheProbe('threadPaginateBackStaleThreadBails');
        return false;
      };
      try {
        viewport.onAccepted();
        wake();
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
              !isCacheStoreWriteLeaseCurrent(cacheLease) ||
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
          if (!isCacheStoreWriteLeaseCurrent(cacheLease)) return false;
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
          if (!stillCurrent() || !isCacheStoreWriteLeaseCurrent(cacheLease)) return false;
          if (cached?.status === 'cache-hit') {
            await viewport.waitForQuiescence();
            if (!stillCurrent() || !isCacheStoreWriteLeaseCurrent(cacheLease)) return false;
            const cachedTimeline = timelineSet
              ? getFirstLinkedTimeline(timelineSet.getLiveTimeline(), Direction.Backward)
              : undefined;
            const beforeToken = cached.cachedPage.beforeToken;
            const backwardBoundaryConfirmed =
              !current.loadError &&
              cachedTimeline?.getBackwardPaginationTokenForCache() === null &&
              !!thread &&
              hasLoadedFirstThreadPage(thread) &&
              beforeToken === null;
            const committed = session.commitPage(lease, {
              kind: 'back-cache',
              cacheLease,
              events: cached.events,
              ...(beforeToken !== undefined ? { beforeToken } : {}),
              unbackedBackwardGap:
                typeof beforeToken === 'string' &&
                cachedTimeline?.getPaginationToken(Direction.Backward) == null,
              hasOlderCachedPages: cached.cachedPage.hasMoreBefore,
              confirmedBackwardStart: backwardBoundaryConfirmed ? cachedTimeline : undefined,
            });
            if (committed) countCacheProbe('threadPaginateBackCacheCommits');
            return committed;
          }

          // A verified SDK cursor always wins, including on retry after a network error.
          const continuation =
            !current.loadError && !canLoadNetwork
              ? session.readCacheContinuation(lease)
              : undefined;
          if (continuation) {
            const signal = mx.getBackgroundAbortSignal?.();
            const canApply = () =>
              !signal?.aborted &&
              stillCurrent() &&
              isCacheStoreWriteLeaseCurrent(cacheLease) &&
              session.readCacheContinuation(lease) === continuation;
            const [error, page] = await to(
              fetchThreadRelationPage(mx, room.roomId, lease.threadId, null, {
                from: continuation.token,
                signal,
                limit: THREAD_BATCH_SIZE,
              })
            );
            if (!canApply()) return false;
            if (error || !page) {
              countCacheProbe('threadPaginateBackNetworkErrors');
              return false;
            }
            await viewport.waitForQuiescence();
            if (!canApply()) return false;
            const events = page.chunk
              .filter(noUnsafeEventProps)
              .filter(getRelationsThreadFilter(lease.threadId))
              .reverse()
              .map(mx.getEventMapper());
            const repeats = page.next_batch === continuation.token;
            const nextToken = repeats ? null : page.next_batch || null;
            const committed = session.commitPage(lease, {
              kind: 'back-cache-continuation',
              continuation,
              events,
              nextToken,
            });
            if (committed) {
              if (events.length)
                persistThreadEventCache(
                  lease.threadId,
                  events,
                  thread?.rootEvent,
                  repeats ? undefined : nextToken
                );
              countCacheProbe('threadPaginateBackNetworkCommits');
            }
            return committed;
          }

          if (!cached) return false;
          countCacheProbe('threadPaginateBackCacheMisses');
          if (!thread) countCacheProbe('threadPaginateBackNoThread');
          else if (!serverCursor && first?.getBackwardPaginationTokenForCache() === null) {
            countCacheProbe('threadPaginateBackNoToken');
            session.markBackwardExhausted(lease);
          }
          return false;
        }
        if (!stillCurrent()) return false;
        await viewport.waitForQuiescence();
        if (!stillCurrent()) return false;
        const live = timelineSet.getLiveTimeline();
        if (live !== paginatedWindow) return false;
        const backwardStart = getFirstLinkedTimeline(live, Direction.Backward);
        const token = readSdkBackwardToken(thread, backwardStart, true);
        const committed = session.commitPage(lease, {
          kind: 'back-network',
          confirmedBackwardStart: token === null ? confirmBackwardStart(backwardStart) : undefined,
        });
        if (committed) countCacheProbe('threadPaginateBackNetworkCommits');
        return committed;
      } finally {
        if (active === request) {
          active = undefined;
          wake();
        }
      }
    };
    const pagination: ThreadPagination = {
      paginateBack: async () => {
        await paginateBack();
      },
      paginateBackForFind: () => paginateBack(true),
      isPending: () => !!active,
    };
    return {
      pagination,
      observeRoute: (next: ThreadRoute) => {
        if (identity.roomId !== next.roomId || identity.threadId !== next.threadId)
          active = undefined;
        identity = next;
      },
      mount: () => {
        alive = true;
      },
      cleanup: () => {
        alive = false;
        active = undefined;
      },
    };
  });
  owner.observeRoute(route);
  useEffect(() => {
    owner.mount();
    return owner.cleanup;
  }, [owner]);
  return owner.pagination;
};
