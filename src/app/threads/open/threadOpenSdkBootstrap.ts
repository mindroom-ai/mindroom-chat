import {
  Direction,
  type EventTimeline,
  type IEvent,
  type MatrixClient,
  type MatrixEvent,
  type Room,
} from 'matrix-js-sdk';
import to from 'await-to-js';
import { getThreadRootCandidate } from '../../event-store/threads/threadUtils';
import { flushThreadSyncGap } from './activeThreadSyncGaps';
import { compareCachedPaginationAnchors } from '../../event-store/cache/eventCacheTokenUtils';
import { getKnownThreadReplyCount } from '../../event-store/threads/threadRecord';
import { hasNoKnownReplies } from '../../event-store/threads/roomStandaloneRoots';
import { isZeroReplyStandaloneThreadRootEvent } from '../../event-store/threads/compactThreadRootData';
import { isPendingLocalEchoThreadRoot } from '../../event-store/threads/threadRouteUtils';
import {
  findEarliestLoadedThreadReplyByCacheOrder,
  reconcileThreadBackwardPagination,
} from '../../event-store/timeline/threadPaginationUtils';
import {
  getLinkedTimelines,
  getThreadTimelineEvents,
} from '../../event-store/timeline/linkedTimelines';
import { logTimelineDebug } from '../../diagnostics/timelineDebug';
import { getThreadCursorAnchor } from '../../event-store/cache/eventRepository';
import { threadSeedHasGap } from './threadOpenFirstPaint';
import { isThreadNotFoundError } from './threadBootstrap';
import {
  appendThreadBootstrapRelations,
  createInitializedThreadForRoot,
  fetchThreadBootstrapRelations,
  hasLoadedFirstThreadPage,
  readSdkBackwardToken,
} from '../../event-store/sdk/threadBootstrapSdk';

type PersistThreadEventCache = (
  expectedThreadId: string,
  events: MatrixEvent[],
  rootEvent?: MatrixEvent | null,
  beforeTokenForEarliest?: string | null,
  tailLoaded?: boolean,
  snapshotComplete?: boolean,
  expectedReplyCount?: number,
  relationSnapshotComplete?: boolean
) => void;

export type ThreadBootstrapObservation =
  | { kind: 'root-ready'; empty?: boolean }
  | { kind: 'load-error'; retryableCursor?: boolean }
  | {
      kind: 'backward-availability';
      hasMoreCachedBack: boolean;
      confirmedBackwardStart?: EventTimeline;
    };
type RunThreadOpenSdkBootstrapOptions = {
  debugTraceId: string | undefined;
  isMounted: () => boolean;
  hasCompleteCache?: () => boolean;
  missingKnownReplies?: () => boolean;
  mx: MatrixClient;
  onThreadLoadError?: (threadId: string) => void;
  persistThreadEventCache: PersistThreadEventCache;
  pinThreadToBottomOnOpen: () => void;
  room: Room;
  setSupplementalThreadEvents: (threadId: string, events: MatrixEvent[]) => void;
  onBootstrap: (observation: ThreadBootstrapObservation) => void;
  shouldScrollToLatestOnOpen: boolean;
  threadId: string;
};

const mapBootstrapRelations = (mx: MatrixClient, chunk: IEvent[]): MatrixEvent[] => {
  const mapper = mx.getEventMapper();
  return chunk
    .slice()
    .reverse()
    .map((event) => mapper(event));
};

export const runThreadOpenSdkBootstrap = async ({
  debugTraceId,
  isMounted,
  hasCompleteCache = () => false,
  missingKnownReplies = () => threadSeedHasGap(room, threadId, []),
  mx,
  onThreadLoadError,
  persistThreadEventCache,
  pinThreadToBottomOnOpen,
  room,
  setSupplementalThreadEvents,
  onBootstrap,
  shouldScrollToLatestOnOpen,
  threadId,
}: RunThreadOpenSdkBootstrapOptions): Promise<boolean> => {
  logTimelineDebug(debugTraceId, 'thread-sdk-bootstrap-start');
  if (isPendingLocalEchoThreadRoot(room, threadId)) {
    onBootstrap({ kind: 'root-ready' });
    logTimelineDebug(debugTraceId, 'thread-open-pending-local-echo-root', {
      threadId,
    });
    if (shouldScrollToLatestOnOpen) {
      pinThreadToBottomOnOpen();
    }
    return false;
  }

  let threadModel = room.getThread(threadId);
  const root = getThreadRootCandidate(room, threadId, threadModel ?? null);
  const hasSdkBackwardCursor = () => {
    const live = threadModel?.getUnfilteredTimelineSet().getLiveTimeline();
    const cursor = live && getLinkedTimelines(live)[0]?.getPaginationToken(Direction.Backward);
    return typeof cursor === 'string';
  };
  const noKnownRootReplies = () =>
    !!root &&
    hasNoKnownReplies(room, threadModel, root) &&
    !hasSdkBackwardCursor() &&
    !missingKnownReplies();
  const knownEmptyRoot = () =>
    !!root && getKnownThreadReplyCount(root) === 0 && noKnownRootReplies();
  // A saved root or initialized standalone thread can open offline without proving emptiness.
  const usableOfflineRoot = () =>
    (!!room.getKnownEvent?.(threadId) ||
      (!!threadModel && hasLoadedFirstThreadPage(threadModel))) &&
    noKnownRootReplies();
  const newRoot =
    !threadModel &&
    !missingKnownReplies() &&
    isZeroReplyStandaloneThreadRootEvent(root, undefined, room)
      ? root
      : undefined;
  if (newRoot) threadModel = createInitializedThreadForRoot(room, newRoot);
  const empty = knownEmptyRoot();
  let publishedRootReady = false;
  if (newRoot || empty || usableOfflineRoot()) {
    publishedRootReady = true;
    onBootstrap(empty ? { kind: 'root-ready', empty: true } : { kind: 'root-ready' });
    logTimelineDebug(debugTraceId, 'thread-open-zero-reply-root', {
      threadId,
    });
    if (shouldScrollToLatestOnOpen) {
      pinThreadToBottomOnOpen();
    }
  }

  if (!threadModel) {
    const [ctxErr] = await to(mx.getEventTimeline(room.getUnfilteredTimelineSet(), threadId));
    if (!isMounted()) {
      return false;
    }
    if (ctxErr) {
      logTimelineDebug(debugTraceId, 'thread-sdk-bootstrap-context-error', {
        threadId,
      });
      onBootstrap({ kind: 'load-error' });
      if (isThreadNotFoundError(ctxErr)) {
        onThreadLoadError?.(threadId);
      }
      return false;
    }
    threadModel = room.getThread(threadId);
  }

  if (!threadModel) {
    const [relErr, relData] = await to(fetchThreadBootstrapRelations(mx, room.roomId, threadId));
    if (!isMounted()) {
      return false;
    }
    if (relErr) {
      logTimelineDebug(debugTraceId, 'thread-sdk-bootstrap-relations-error', {
        threadId,
      });
      onBootstrap({ kind: 'load-error' });
      if (isThreadNotFoundError(relErr)) {
        onThreadLoadError?.(threadId);
      }
      return false;
    }

    threadModel = room.getThread(threadId);
    if (!threadModel && relData?.chunk?.length) {
      const mappedEvents = mapBootstrapRelations(mx, relData.chunk);
      setSupplementalThreadEvents(threadId, mappedEvents);
      persistThreadEventCache(
        threadId,
        mappedEvents,
        room.findEventById(threadId),
        relData.next_batch
      );
      reconcileThreadBackwardPagination(undefined, relData.next_batch, (hasMoreCachedBack) =>
        onBootstrap({ kind: 'backward-availability', hasMoreCachedBack })
      );
      logTimelineDebug(debugTraceId, 'thread-sdk-bootstrap-relations-fallback', {
        mappedCount: mappedEvents.length,
        nextBatchPresent: typeof relData.next_batch === 'string',
        threadId,
      });
    }
  }

  if (!threadModel) {
    logTimelineDebug(debugTraceId, 'thread-sdk-bootstrap-missing-thread-model', {
      threadId,
    });
    return true;
  }

  const pendingReset = flushThreadSyncGap(threadModel, isMounted);
  if (pendingReset) {
    const [resetError] = await to(pendingReset);
    if (!isMounted()) return false;
    if (resetError) {
      onBootstrap({ kind: 'load-error' });
      return false;
    }
  }
  // Listed threads skip the SDK's root and first-page requests until they are shown or opened.
  // A failed initialization leaves the thread uninitialized; the requests below still run.
  const initializing = threadModel.initialize();
  if (initializing) {
    // Initialization can yield to a newer sync gap before we capture the SDK window.
    const [resetError] = await to(
      initializing.catch(() => undefined).then(() => flushThreadSyncGap(threadModel, isMounted))
    );
    if (!isMounted()) return false;
    if (resetError) {
      onBootstrap({ kind: 'load-error' });
      return false;
    }
  }
  const loadedThreadTimelineSet = threadModel.getUnfilteredTimelineSet();
  // A live /sync slice isn't a first page. Start in the SDK's existing live segment, not
  // in a new context segment, so subsequent live arrivals still extend this window.
  const live = loadedThreadTimelineSet.getLiveTimeline();
  const first = getLinkedTimelines(live)[0];
  const firstPageLoaded = hasLoadedFirstThreadPage(threadModel);
  const firstPageRequested =
    !knownEmptyRoot() &&
    (loadedThreadTimelineSet
      .getTimelines()
      .every((timeline) => timeline.getEvents().length === 0) ||
      (shouldScrollToLatestOnOpen &&
        !first?.getPaginationToken(Direction.Backward) &&
        !live.getPaginationToken(Direction.Forward) &&
        !firstPageLoaded &&
        !hasCompleteCache() &&
        missingKnownReplies()));
  let firstPageFailed = false;
  let paginated = false;
  if (firstPageRequested) {
    const signal = mx.getBackgroundAbortSignal?.();
    const [err] = await to(
      Promise.resolve().then(() => mx.paginateEventTimeline(live, { backwards: true }))
    );
    if (!isMounted() || signal?.aborted) {
      return false;
    }
    if (err) {
      firstPageFailed = true;
      logTimelineDebug(debugTraceId, 'thread-sdk-bootstrap-get-thread-timeline-error', {
        threadId,
      });
      // A newly created standalone model has no SDK history to preserve. Its existing
      // relations fallback can still deliver the page, even if it is the last one.
      if (!usableOfflineRoot()) {
        const retryableCursor =
          live === loadedThreadTimelineSet.getLiveTimeline() &&
          firstPageLoaded &&
          typeof first?.getPaginationToken(Direction.Backward) === 'string';
        onBootstrap(
          retryableCursor ? { kind: 'load-error', retryableCursor } : { kind: 'load-error' }
        );
        return false;
      }
    } else {
      // The SDK's boolean reports whether another page exists, not whether this page loaded.
      paginated = live === loadedThreadTimelineSet.getLiveTimeline();
    }
  }

  let firstThreadTimeline = getLinkedTimelines(loadedThreadTimelineSet.getLiveTimeline())[0];

  // A root is a renderable placeholder, not evidence that reply history loaded.
  if (
    !knownEmptyRoot() &&
    (firstPageFailed ||
      getThreadTimelineEvents(threadModel).every((event) => event.getId() === threadId))
  ) {
    const [relErr, relData] = await to(fetchThreadBootstrapRelations(mx, room.roomId, threadId));
    if (!isMounted()) {
      return false;
    }
    if (relErr || (firstPageFailed && !relData?.chunk)) {
      if (usableOfflineRoot()) {
        if (!publishedRootReady) onBootstrap({ kind: 'root-ready' });
      } else onBootstrap({ kind: 'load-error' });
      return false;
    }
    if (relData?.chunk) {
      const mappedEvents = mapBootstrapRelations(mx, relData.chunk);
      appendThreadBootstrapRelations({
        thread: threadModel,
        events: mappedEvents,
        nextBatch: relData.next_batch,
      });
      firstThreadTimeline = getLinkedTimelines(loadedThreadTimelineSet.getLiveTimeline())[0];
      paginated = true;
      logTimelineDebug(debugTraceId, 'thread-sdk-bootstrap-empty-thread-relations-fill', {
        mappedCount: mappedEvents.length,
        nextBatchPresent: typeof relData.next_batch === 'string',
        threadId,
      });
    }
  }

  logTimelineDebug(debugTraceId, 'thread-sdk-bootstrap-ready', {
    contextRequested: firstPageRequested,
    rootPresent: !!threadModel.rootEvent,
    sdkEventCount: getThreadTimelineEvents(threadModel).length,
    threadId,
  });
  const sdkBackwardToken = readSdkBackwardToken(threadModel, firstThreadTimeline, paginated);
  persistThreadEventCache(
    threadId,
    getThreadTimelineEvents(threadModel),
    threadModel.rootEvent,
    sdkBackwardToken
  );
  if (firstThreadTimeline) {
    reconcileThreadBackwardPagination(firstThreadTimeline, sdkBackwardToken, (hasMoreCachedBack) =>
      onBootstrap({
        kind: 'backward-availability',
        hasMoreCachedBack,
        confirmedBackwardStart: sdkBackwardToken === null ? firstThreadTimeline : undefined,
      })
    );
  }

  // Newly created models still need the caller's history refresh to exhaust
  // fallback pagination cursors and settle the open-thread render state.
  return true;
};

export const reconcileCachedThreadBackwardToken = ({
  earliestCachedEvent,
  backwardToken,
  firstThreadTimeline,
  threadEvents,
  threadId,
}: {
  earliestCachedEvent: Parameters<typeof getThreadCursorAnchor>[0];
  backwardToken: string | null | undefined;
  firstThreadTimeline?: EventTimeline;
  threadEvents: MatrixEvent[];
  threadId: string;
}): void => {
  const cachedEarliestAnchor = getThreadCursorAnchor(earliestCachedEvent);
  const earliestThreadReply = findEarliestLoadedThreadReplyByCacheOrder(threadEvents, threadId);
  const threadTimelineAnchor = getThreadCursorAnchor(earliestThreadReply?.event);
  if (
    firstThreadTimeline &&
    backwardToken !== undefined &&
    cachedEarliestAnchor &&
    (!threadTimelineAnchor ||
      compareCachedPaginationAnchors(threadTimelineAnchor, cachedEarliestAnchor) >= 0)
  ) {
    firstThreadTimeline.setPaginationToken(backwardToken, Direction.Backward);
  }
};
