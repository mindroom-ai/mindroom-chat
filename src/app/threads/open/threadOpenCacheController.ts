import {
  Direction,
  type EventTimeline,
  type MatrixClient,
  type MatrixEvent,
  type Room,
} from 'matrix-js-sdk';
import to from 'await-to-js';
import { THREAD_BATCH_SIZE } from '../../event-store/cache/preloadSettings';
import { logTimelineDebug } from '../../diagnostics/timelineDebug';
import {
  getFirstLinkedTimeline,
  getThreadTimelineEvents,
} from '../../event-store/timeline/linkedTimelines';
import { reconcileThreadBackwardPagination } from '../../event-store/timeline/threadPaginationUtils';
import {
  createPreferLiveEventMapper,
  loadThreadCachedSnapshot,
} from '../../event-store/cache/eventRepository';
import { MAX_THREAD_FETCH_ITERATIONS } from '../../event-store/engine/threadRelationsFetcher';
import {
  getAuthoritativeCachedThreadReplyCount,
  isCompleteCachedThreadSnapshot,
  isCompleteFetchedThreadSnapshot,
  resolveExpectedThreadReplyCount,
} from '../../event-store/cache/threadCacheSnapshot';
import { buildThreadCacheCoverage } from '../../event-store/cache/threadCacheCoverage';
import { readSdkBackwardToken } from '../../event-store/sdk/threadBootstrapSdk';
import { saveThreadOpenSeedSnapshot } from '../../event-store/cache/threadOpenSeedCache';
import { getThreadRootCandidate } from '../../event-store/threads/threadUtils';
import type { HydratedThreadCachePage } from '../../event-store/threads/types';

import type { PersistThreadEventCache } from '../../event-store/engine/enginePersistFacade';

type ThreadCacheRuntime = {
  mx: MatrixClient;
  room: Room;
  sessionId: string;
  debugTraceId?: string;
  isCurrentThread: () => boolean;
};
export const hydrateThreadFromCache = async (
  { mx, room, sessionId, debugTraceId, isCurrentThread }: ThreadCacheRuntime,
  expectedThreadId: string
): Promise<HydratedThreadCachePage | undefined> => {
  logTimelineDebug(debugTraceId, 'thread-cache-hydrate-start', {
    limit: THREAD_BATCH_SIZE,
    threadId: expectedThreadId,
  });
  const mapper = mx.getEventMapper();
  const cachedSnapshot = await loadThreadCachedSnapshot({
    sessionId,
    roomId: room.roomId,
    threadId: expectedThreadId,
    // Use the interactive batch bound for first paint; deep-history depth is background-only.
    limit: THREAD_BATCH_SIZE,
    maxPages: MAX_THREAD_FETCH_ITERATIONS,
    mapEvent: createPreferLiveEventMapper(room, mapper),
    shouldContinue: isCurrentThread,
    onPage: (page, pageIndex, snapshot) => {
      logTimelineDebug(debugTraceId, 'thread-cache-hydrate-page', {
        beforeToken: page.beforeToken ?? null,
        cachedCount: page.events.length,
        expectedReplyCount: snapshot.expectedReplyCount ?? null,
        hasMoreBefore: page.hasMoreBefore,
        pageIndex,
        relationSnapshotComplete: snapshot.relationSnapshotComplete === true,
        rootPresent: !!page.rootEvent,
        snapshotComplete: snapshot.snapshotComplete === true,
        tailLoaded: snapshot.tailLoaded === true,
        threadId: expectedThreadId,
      });
    },
  });
  if (!cachedSnapshot) return undefined;
  const cachedPage = cachedSnapshot.cachedPage;
  const cachedSnapshotComplete = cachedPage.snapshotComplete === true;
  const cachedRelationSnapshotComplete = cachedPage.relationSnapshotComplete === true;
  const tailLoaded = cachedPage.tailLoaded === true;

  if (!isCurrentThread()) return undefined;

  const cachedEvents = cachedSnapshot.events;
  const liveRootMatrixEvent = getThreadRootCandidate(room, expectedThreadId) ?? undefined;
  const cachedRootMatrixEvent =
    cachedEvents.find((mEvent) => mEvent.getId() === expectedThreadId) ?? undefined;
  const authoritativeExpectedReplyCount = resolveExpectedThreadReplyCount(
    getAuthoritativeCachedThreadReplyCount({
      rootEvent: liveRootMatrixEvent,
      cachedRootEvent: cachedRootMatrixEvent,
      expectedReplyCount: cachedPage.expectedReplyCount,
    }),
    room.getThread(expectedThreadId)?.length
  );
  const snapshotComplete = isCompleteCachedThreadSnapshot({
    room,
    threadId: expectedThreadId,
    cachedEvents,
    beforeToken: cachedPage.beforeToken,
    hasMoreBefore: cachedPage.hasMoreBefore,
    expectedReplyCount: authoritativeExpectedReplyCount,
    snapshotComplete: cachedSnapshotComplete,
    tailLoaded,
  });
  // An incomplete snapshot can still carry a stale root-start token from an old open.
  const beforeToken = cachedPage.beforeToken ?? (snapshotComplete ? null : undefined);
  const cacheCoverage = buildThreadCacheCoverage({
    eventCount: cachedEvents.length + (cachedRootMatrixEvent ? 1 : 0),
    backwardToken: beforeToken,
    hasMoreBackward: cachedPage.hasMoreBefore || (snapshotComplete ? false : undefined),
    expectedReplyCount: authoritativeExpectedReplyCount,
    relationSnapshotComplete: cachedRelationSnapshotComplete,
    snapshotComplete,
    tailLoaded,
  });
  if (cachedEvents.length > 0) saveThreadOpenSeedSnapshot(room, expectedThreadId, cachedEvents);
  logTimelineDebug(debugTraceId, 'thread-cache-hydrate-applied', {
    appliedCount: cachedEvents.length,
    expectedReplyCount: authoritativeExpectedReplyCount ?? null,
    hasMoreBefore: cachedPage.hasMoreBefore,
    relationSnapshotComplete: cachedRelationSnapshotComplete,
    snapshotComplete,
    tailLoaded,
    threadId: expectedThreadId,
  });
  // Reconcile edits and redactions on the same event instances the reader sees, not fresh remaps.
  return {
    cacheCoverage,
    events: cachedPage.events,
    hasMoreBefore: cachedPage.hasMoreBefore,
    rootEvent: cachedPage.rootEvent,
    hydratedEvents: cachedEvents.length > 0 ? cachedEvents : undefined,
    hydratedRootEvent: cachedRootMatrixEvent,
  };
};
type ThreadLatestSlice = {
  events: MatrixEvent[];
  hasMoreCachedBack?: boolean;
  confirmedBackwardStart?: EventTimeline;
};
export const refreshLatestThreadSlice = async (
  {
    mx,
    room,
    debugTraceId,
    persistThreadEventCache,
    shouldAbortRefresh,
  }: {
    mx: MatrixClient;
    room: Room;
    debugTraceId?: string;
    persistThreadEventCache: PersistThreadEventCache;
    shouldAbortRefresh: () => boolean;
  },
  expectedThreadId: string,
  opts?: { allowWhenThreadClosed?: boolean }
): Promise<ThreadLatestSlice | undefined> => {
  logTimelineDebug(debugTraceId, 'thread-refresh-latest-start');
  const allowWhenThreadClosed = opts?.allowWhenThreadClosed === true;
  let currentThread = room.getThread(expectedThreadId);
  if (!currentThread && allowWhenThreadClosed) {
    const [threadErr] = await to(
      mx.getThreadTimeline(room.getUnfilteredTimelineSet(), expectedThreadId)
    );
    if (threadErr) return undefined;
    currentThread = room.getThread(expectedThreadId);
  }
  if (!currentThread) return undefined;
  const threadTimelineSet = currentThread.getUnfilteredTimelineSet();
  let paginatedWindow: EventTimeline | undefined;
  let pageFailed = false;
  for (let iteration = 0; iteration < MAX_THREAD_FETCH_ITERATIONS; iteration += 1) {
    if (shouldAbortRefresh()) return undefined;

    const live = threadTimelineSet.getLiveTimeline();
    const firstTimeline = getFirstLinkedTimeline(live, Direction.Backward);
    if (!firstTimeline.getPaginationToken(Direction.Backward)) break;

    const signal = mx.getBackgroundAbortSignal?.();
    const [err, didPaginate] = await to(
      mx.paginateEventTimeline(firstTimeline, {
        backwards: true,
        limit: THREAD_BATCH_SIZE,
      })
    );
    if (signal?.aborted) return undefined;
    if (err) {
      paginatedWindow = undefined;
      pageFailed = true;
      break;
    }
    paginatedWindow = live;
    if (didPaginate === false) break;
  }

  if (shouldAbortRefresh()) return undefined;

  const allEvents = getThreadTimelineEvents(currentThread);
  const rootEvent = currentThread.rootEvent ?? room.findEventById(expectedThreadId);
  const live = threadTimelineSet.getLiveTimeline();
  const firstThreadTimeline = getFirstLinkedTimeline(live, Direction.Backward);
  const sdkBackwardToken = readSdkBackwardToken(
    currentThread,
    firstThreadTimeline,
    paginatedWindow === live
  );
  // A failed page can clear the token even on an initialized window.
  const backwardToken = pageFailed && sdkBackwardToken === null ? undefined : sdkBackwardToken;
  const snapshotComplete =
    backwardToken !== undefined &&
    isCompleteFetchedThreadSnapshot(
      room,
      expectedThreadId,
      rootEvent,
      rootEvent ? [rootEvent, ...allEvents] : allEvents,
      backwardToken
    );

  if (allEvents.length > 0) {
    saveThreadOpenSeedSnapshot(room, expectedThreadId, allEvents);
    persistThreadEventCache(
      expectedThreadId,
      allEvents,
      rootEvent,
      backwardToken,
      true,
      snapshotComplete
    );
  }

  let hasMoreCachedBack: boolean | undefined;
  reconcileThreadBackwardPagination(firstThreadTimeline, backwardToken, (value) => {
    hasMoreCachedBack = value;
  });

  logTimelineDebug(debugTraceId, 'thread-refresh-latest-complete', {
    snapshotComplete,
    persistedCount: allEvents.length,
    tailLoaded: true,
    threadId: expectedThreadId,
    backwardTokenPresent: typeof backwardToken === 'string',
  });
  return {
    events: allEvents,
    hasMoreCachedBack,
    confirmedBackwardStart: backwardToken === null ? firstThreadTimeline : undefined,
  };
};
