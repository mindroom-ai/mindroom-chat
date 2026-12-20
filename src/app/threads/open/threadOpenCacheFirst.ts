import { type Room } from 'matrix-js-sdk';
import { logTimelineDebug } from '../../diagnostics/timelineDebug';
import { isCacheStoreWriteLeaseCurrent } from '../../event-store/cache/eventRepository';
import type { ThreadRenderPort } from './threadSessionTypes';
import { countCacheProbe } from '../../event-store/cache/cacheProbe';
import {
  hasUsableThreadCacheSnapshot,
  isCompleteThreadCacheCoverage,
} from '../../event-store/cache/threadCacheCoverage';
import type { hydrateThreadFromCache } from './threadOpenCacheController';
import type { ReconcileResult, ScheduleReconcileArgs } from '../../event-store/engine/reconciler';

/** The caller binds the client, session and scheduler. */
export type ScheduleReconcileFn = (
  args: Pick<
    ScheduleReconcileArgs,
    'roomId' | 'room' | 'threadId' | 'cachedPage' | 'onRepaired' | 'debugTraceId'
  >
) => Promise<ReconcileResult>;

type RunThreadOpenCacheFirstOptions = {
  debugTraceId: string | undefined;
  notifyEventsChanged: () => void;
  onCacheHydrated: (complete: boolean) => void;
  hydrateThreadFromCache: (threadId: string) => ReturnType<typeof hydrateThreadFromCache>;
  isCurrentThreadOpen: () => boolean;
  scheduleReconcile: ScheduleReconcileFn;
  room: Room;
  setSupplementalThreadEvents: ThreadRenderPort['append'];
  shouldScrollToLatestOnOpen: boolean;
  threadId: string;
};

export const runThreadOpenCacheFirst = async ({
  debugTraceId,
  notifyEventsChanged,
  onCacheHydrated,
  hydrateThreadFromCache,
  isCurrentThreadOpen,
  scheduleReconcile,
  room,
  setSupplementalThreadEvents,
  shouldScrollToLatestOnOpen,
  threadId,
}: RunThreadOpenCacheFirstOptions): ReturnType<typeof hydrateThreadFromCache> => {
  let hydratedCachedPage;
  let cacheHydrationFinished = false;
  try {
    hydratedCachedPage = await hydrateThreadFromCache(threadId);
    cacheHydrationFinished = true;
    logTimelineDebug(debugTraceId, 'thread-cache-hydrate-finished', {
      cacheHit: !!hydratedCachedPage,
    });
    if (!isCurrentThreadOpen()) {
      countCacheProbe('threadOpenSkipCacheFirstPostHydrateGuard');
      return undefined;
    }
  } catch {
    if (!cacheHydrationFinished) logTimelineDebug(debugTraceId, 'thread-cache-hydrate-error');
    if (!isCurrentThreadOpen()) {
      countCacheProbe('threadOpenSkipCacheFirstHydrateGuard');
      return undefined;
    }
    hydratedCachedPage = undefined;
  }

  if (hydratedCachedPage && !isCacheStoreWriteLeaseCurrent(hydratedCachedPage.cacheLease))
    hydratedCachedPage = undefined;

  // Reconcile every current lookup, even when the cache already covers first paint.
  countCacheProbe('threadOpenScheduledCacheFirst');
  void scheduleReconcile({
    roomId: room.roomId,
    room,
    threadId,
    cachedPage: hydratedCachedPage,
    debugTraceId,
    // Reconciliation can still persist after this visit stops accepting rows.
    onRepaired: (repairedEvents, cacheLease, fetchedEvents) => {
      logTimelineDebug(debugTraceId, 'thread-reconcile-observer', {
        current: isCurrentThreadOpen(),
        mappedCount: repairedEvents.length,
      });
      if (!isCurrentThreadOpen()) return;
      if (repairedEvents.length > 0)
        setSupplementalThreadEvents(threadId, [...repairedEvents], cacheLease, [...fetchedEvents]);
      notifyEventsChanged();
    },
  })
    .then((result) => {
      const { cacheLease, fetchedEvents } = result;
      if (!result.repaired && cacheLease && fetchedEvents?.length && isCurrentThreadOpen())
        setSupplementalThreadEvents(threadId, [], cacheLease, [...fetchedEvents]);
      logTimelineDebug(debugTraceId, 'thread-reconcile-settled', {
        current: isCurrentThreadOpen(),
        fetchedCount: result.fetchedCount,
        repaired: result.repaired,
        durable: result.durable,
        aborted: result.aborted,
      });
    })
    .catch((err) => {
      logTimelineDebug(debugTraceId, 'thread-reconcile-error');
      // eslint-disable-next-line no-console
      console.warn('[thread-open-choke-point] scheduleReconcile rejected', err);
    });

  const hasCompleteCachedThreadSnapshot =
    shouldScrollToLatestOnOpen &&
    !!hydratedCachedPage &&
    isCompleteThreadCacheCoverage({
      coverage: hydratedCachedPage.cacheCoverage,
      hasLocalSnapshot: hasUsableThreadCacheSnapshot({
        eventCount: hydratedCachedPage.events.length,
        rootPresent: !!hydratedCachedPage.rootEvent,
      }),
    });

  onCacheHydrated(hasCompleteCachedThreadSnapshot);

  if (hasCompleteCachedThreadSnapshot && hydratedCachedPage) {
    logTimelineDebug(debugTraceId, 'thread-open-complete-cache-hit', {
      cachedCount: hydratedCachedPage.events.length,
      threadId,
    });
    logTimelineDebug(debugTraceId, 'thread-open-complete', {
      shouldScrollToLatestOnOpen,
      threadId,
    });
  }
  return hydratedCachedPage;
};
