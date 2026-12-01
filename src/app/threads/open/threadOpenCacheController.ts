import { Direction, type MatrixClient, type MatrixEvent, type Room } from 'matrix-js-sdk';
import to from 'await-to-js';
import { THREAD_BATCH_SIZE } from '../../event-store/cache/preloadSettings';
import { logTimelineDebug } from '../../diagnostics/timelineDebug';
import {
  getLinkedTimelines,
  getThreadTimelineEvents,
} from '../../event-store/timeline/linkedTimelines';
import {
  createPreferLiveEventMapper,
  loadThreadCachedSnapshot,
} from '../../event-store/cache/eventRepository';
import { MAX_THREAD_FETCH_ITERATIONS } from '../../event-store/engine';
import { isThreadHistoryEvent } from '../../event-store/threads/threadFork';
import {
  getAuthoritativeCachedThreadReplyCount,
  isCompleteCachedThreadSnapshot,
  isCompleteFetchedThreadSnapshot,
} from '../../event-store/cache/threadCacheSnapshot';
import { buildThreadCacheCoverage } from '../../event-store/cache/threadCacheCoverage';
import { saveThreadOpenSeedSnapshot } from '../../event-store/cache/threadOpenSeedCache';
import type { HydratedThreadCachePage } from '../../event-store/threads/types';

import type { PersistThreadEventCache } from '../../event-store/engine/enginePersistFacade';

export type ThreadCacheRuntime = {
  mx: MatrixClient;
  room: Room;
  sessionId: string;
  debugTraceId?: string;
  isCurrentThread: (threadId: string) => boolean;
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
    // ISSUE-207 PR #72 review (greptile P2): paint-time cache reads
    // use the interactive batch bound. `prefetchDepth` (default
    // 10_000) governs only the BACKGROUND deep-history job — using
    // it here paged thousands of IDB records into memory before
    // first paint on deep threads.
    limit: THREAD_BATCH_SIZE,
    maxPages: MAX_THREAD_FETCH_ITERATIONS,
    mapEvent: createPreferLiveEventMapper(room, mapper),
    shouldContinue: () => isCurrentThread(expectedThreadId),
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

  if (!isCurrentThread(expectedThreadId)) return undefined;

  const cachedEvents = cachedSnapshot.events;
  const liveRootMatrixEvent =
    room.getThread(expectedThreadId)?.rootEvent ??
    room.findEventById(expectedThreadId) ??
    undefined;
  const cachedRootMatrixEvent =
    cachedEvents.find((mEvent) => mEvent.getId() === expectedThreadId) ?? undefined;
  const authoritativeExpectedReplyCount = getAuthoritativeCachedThreadReplyCount({
    rootEvent: liveRootMatrixEvent,
    cachedRootEvent: cachedRootMatrixEvent,
    expectedReplyCount: cachedPage.expectedReplyCount,
  });
  const snapshotComplete = isCompleteCachedThreadSnapshot({
    room,
    threadId: expectedThreadId,
    rootEvent: liveRootMatrixEvent,
    cachedRootEvent: cachedRootMatrixEvent,
    cachedEvents: cachedEvents.filter((event) => isThreadHistoryEvent(event, expectedThreadId)),
    beforeToken: cachedPage.beforeToken,
    hasMoreBefore: cachedPage.hasMoreBefore,
    expectedReplyCount: authoritativeExpectedReplyCount,
    snapshotComplete: cachedSnapshotComplete,
    tailLoaded,
  });
  const cacheCoverage = buildThreadCacheCoverage({
    eventCount: cachedEvents.length + (cachedRootMatrixEvent ? 1 : 0),
    backwardToken: cachedPage.beforeToken,
    hasMoreBackward: cachedPage.hasMoreBefore || typeof cachedPage.beforeToken === 'string',
    expectedReplyCount: authoritativeExpectedReplyCount,
    relationSnapshotComplete: cachedRelationSnapshotComplete,
    snapshotComplete,
    tailLoaded,
  });
  if (cachedEvents.length) saveThreadOpenSeedSnapshot(room, expectedThreadId, cachedEvents);
  logTimelineDebug(
    debugTraceId,
    cachedEvents.length ? 'thread-cache-hydrate-applied' : 'thread-cache-hydrate-empty',
    {
      appliedCount: cachedEvents.length,
      tailLoaded,
      threadId: expectedThreadId,
    }
  );
  // Pass the same rendered instances to the reconciler so repairs update the viewport.
  return {
    ...cachedPage,
    cacheCoverage,
    expectedReplyCount: authoritativeExpectedReplyCount,
    ...(cachedEvents.length && { hydratedEvents: cachedEvents }),
    hydratedRootEvent: cachedRootMatrixEvent,
    relationSnapshotComplete: cachedRelationSnapshotComplete,
    snapshotComplete,
    tailLoaded,
  };
};
export type ThreadLatestSlice = {
  events: MatrixEvent[];
  hasMoreCachedBack?: boolean;
  snapshotComplete: boolean;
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
  opts?: { allowWhenThreadClosed?: boolean; expectedReplyCount?: number }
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
  const visitedTokens = new Set<string>();
  for (let iteration = 0; iteration < MAX_THREAD_FETCH_ITERATIONS; iteration += 1) {
    if (shouldAbortRefresh()) return undefined;

    const linkedTimelines = getLinkedTimelines(threadTimelineSet.getLiveTimeline());
    const firstTimeline = linkedTimelines[0];
    const token = firstTimeline?.getPaginationToken(Direction.Backward);
    if (!firstTimeline || !token || visitedTokens.has(token)) break;
    visitedTokens.add(token);

    const [err, didPaginate] = await to(
      mx.paginateEventTimeline(firstTimeline, { backwards: true, limit: THREAD_BATCH_SIZE })
    );
    if (err || didPaginate === false) break;
  }

  if (shouldAbortRefresh()) return undefined;

  const allEvents = getThreadTimelineEvents(currentThread);
  const rootEvent = currentThread.rootEvent ?? room.findEventById(expectedThreadId);
  const firstThreadTimeline = getLinkedTimelines(threadTimelineSet.getLiveTimeline())[0];
  const backwardToken = firstThreadTimeline?.getPaginationToken(Direction.Backward) ?? null;
  const expectedReplyCount = getAuthoritativeCachedThreadReplyCount({
    rootEvent,
    expectedReplyCount: opts?.expectedReplyCount,
  });
  const snapshotComplete =
    (expectedReplyCount !== undefined ||
      allEvents.some((event) => event.getId() === expectedThreadId)) &&
    isCompleteFetchedThreadSnapshot(
      room,
      expectedThreadId,
      rootEvent,
      allEvents.filter((event) => isThreadHistoryEvent(event, expectedThreadId)),
      backwardToken,
      expectedReplyCount
    );

  if (allEvents.length > 0) {
    saveThreadOpenSeedSnapshot(room, expectedThreadId, allEvents);
    persistThreadEventCache(
      expectedThreadId,
      allEvents,
      rootEvent,
      backwardToken,
      true,
      snapshotComplete,
      expectedReplyCount
    );
  }

  logTimelineDebug(debugTraceId, 'thread-refresh-latest-complete', {
    snapshotComplete,
    persistedCount: allEvents.length,
    tailLoaded: true,
    threadId: expectedThreadId,
    backwardTokenPresent: typeof backwardToken === 'string',
  });
  return {
    events: allEvents,
    hasMoreCachedBack: firstThreadTimeline && !!backwardToken,
    snapshotComplete,
  };
};
