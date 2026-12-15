import {
  ConnectionError,
  Direction,
  type EventTimeline,
  type IEvent,
  type MatrixClient,
  type MatrixEvent,
  type Room,
} from 'matrix-js-sdk';
import to from 'await-to-js';
import { isThreadHistoryUnavailable } from '../../event-store/engine/threadRelationsFetcher';
import { confirmOpenThreadLinkRoot } from '../../event-store/thread-links/threadLinkHistory';
import {
  getKnownThreadReplyCount,
  getThreadRootCandidate,
} from '../../event-store/threads/threadUtils';
import { flushThreadSyncGap } from './activeThreadSyncGaps';
import { compareCachedPaginationAnchors } from '../../event-store/cache/eventCacheTokenUtils';
import { hasNoKnownReplies } from '../../event-store/threads/roomStandaloneRoots';
import { isZeroReplyStandaloneThreadRootEvent } from '../../event-store/threads/compactThreadRootData';
import { isPendingLocalEchoThreadRoot } from '../../event-store/threads/threadRouteUtils';
import {
  getFirstLinkedTimeline,
  getLinkedTimelines,
  getThreadTimelineEvents,
} from '../../event-store/timeline/linkedTimelines';
import { logTimelineDebug } from '../../diagnostics/timelineDebug';
import { getThreadCursorAnchor } from '../../event-store/cache/eventRepository';
import { getEarliestLoadedReplyAnchor } from './threadOpenBackwardCursor';
import { threadSeedHasGap } from './threadOpenFirstPaint';
import { isThreadNotFoundError } from './threadBootstrap';
import {
  appendThreadBootstrapRelations,
  confirmBackwardStart,
  createInitializedThreadForRoot,
  fetchThreadBootstrapRelations,
  hasLoadedFirstThreadPage,
  readSdkBackwardToken,
} from '../../event-store/sdk/threadBootstrapSdk';

import type { PersistThreadEventCache } from '../../event-store/engine/enginePersistFacade';
import type { HydratedThreadCachePage } from '../../event-store/threads/types';

type ThreadBootstrapObservation =
  | { kind: 'root-ready'; empty?: boolean }
  | { kind: 'load-error'; retryableCursor?: boolean; offline?: boolean }
  | { kind: 'backward-boundary'; confirmedBackwardStart: EventTimeline | null }
  | { kind: 'no-model-cursor' };
type RunThreadOpenSdkBootstrapOptions = {
  debugTraceId: string | undefined;
  isMounted: () => boolean;
  hasCompleteCache?: () => boolean;
  missingKnownReplies?: () => boolean;
  mx: MatrixClient;
  onHistoryUnavailable?: (reportMissing: boolean) => Promise<void>;
  persistThreadEventCache: PersistThreadEventCache;
  pinThreadToBottomOnOpen: () => void;
  room: Room;
  setSupplementalThreadEvents: (threadId: string, events: MatrixEvent[]) => void;
  visitSignal?: AbortSignal;
  onBootstrap: (observation: ThreadBootstrapObservation) => void;
  shouldScrollToLatestOnOpen: boolean;
  threadId: string;
};

const mapBootstrapRelations = (mx: MatrixClient, chunk: IEvent[]): MatrixEvent[] =>
  chunk.slice().reverse().map(mx.getEventMapper());

export const runThreadOpenSdkBootstrap = async ({
  debugTraceId,
  isMounted,
  hasCompleteCache = () => false,
  missingKnownReplies = () => threadSeedHasGap(room, threadId, []),
  mx,
  onHistoryUnavailable,
  persistThreadEventCache,
  pinThreadToBottomOnOpen,
  room,
  setSupplementalThreadEvents,
  visitSignal = mx.getBackgroundAbortSignal?.(),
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
    if (shouldScrollToLatestOnOpen) pinThreadToBottomOnOpen();
    return false;
  }

  let threadModel = room.getThread(threadId);
  const root = getThreadRootCandidate(room, threadId, threadModel ?? null);
  const hasSdkBackwardCursor = () => {
    const live = threadModel?.getUnfilteredTimelineSet().getLiveTimeline();
    const cursor =
      live &&
      getFirstLinkedTimeline(live, Direction.Backward).getPaginationToken(Direction.Backward);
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
  const publishedRootReady = !!newRoot || empty || usableOfflineRoot();
  if (publishedRootReady) {
    onBootstrap(empty ? { kind: 'root-ready', empty: true } : { kind: 'root-ready' });
    logTimelineDebug(debugTraceId, 'thread-open-zero-reply-root', {
      threadId,
    });
    if (shouldScrollToLatestOnOpen) pinThreadToBottomOnOpen();
  }

  const failMissingModel = async (error: unknown, phase: 'context' | 'relations') => {
    logTimelineDebug(debugTraceId, `thread-sdk-bootstrap-${phase}-error`, { threadId });
    onBootstrap({ kind: 'load-error', offline: error instanceof ConnectionError });
    if (isThreadHistoryUnavailable(error)) {
      await onHistoryUnavailable?.(isThreadNotFoundError(error));
    }
    return false;
  };
  if (!threadModel) {
    const [ctxErr] = await to(mx.getEventTimeline(room.getUnfilteredTimelineSet(), threadId));
    if (!isMounted()) {
      return false;
    }
    if (ctxErr) return failMissingModel(ctxErr, 'context');
    threadModel = room.getThread(threadId);
  }

  if (!threadModel) {
    const [relErr, relData] = await to(fetchThreadBootstrapRelations(mx, room.roomId, threadId));
    if (!isMounted()) {
      return false;
    }
    if (relErr) return failMissingModel(relErr, 'relations');

    threadModel = room.getThread(threadId);
    if (!threadModel) {
      const backwardToken = relData?.next_batch ?? null;
      const mappedEvents = relData?.chunk?.length ? mapBootstrapRelations(mx, relData.chunk) : [];
      if (mappedEvents.length) {
        setSupplementalThreadEvents(threadId, mappedEvents);
        persistThreadEventCache(
          threadId,
          mappedEvents,
          room.findEventById(threadId),
          backwardToken
        );
      }
      if (backwardToken === null) {
        onBootstrap({ kind: 'backward-boundary', confirmedBackwardStart: null });
      } else if (backwardToken && mappedEvents.length) {
        onBootstrap({ kind: 'no-model-cursor' });
      }
      if (mappedEvents.length) {
        logTimelineDebug(debugTraceId, 'thread-sdk-bootstrap-relations-fallback', {
          mappedCount: mappedEvents.length,
          nextBatchPresent: typeof relData?.next_batch === 'string',
          threadId,
        });
      }
    }
  }

  if (!threadModel) {
    logTimelineDebug(debugTraceId, 'thread-sdk-bootstrap-missing-thread-model', {
      threadId,
    });
    return true;
  }

  const canContinueAfterReset = (error: unknown): boolean => {
    if (!isMounted()) return false;
    if (!error) return true;
    onBootstrap({ kind: 'load-error' });
    return false;
  };
  const pendingReset = flushThreadSyncGap(threadModel, isMounted);
  if (pendingReset) {
    const [resetError] = await to(pendingReset);
    if (!canContinueAfterReset(resetError)) return false;
  }
  // Listed threads skip the SDK's root and first-page requests until they are shown or opened.
  // A failed initialization leaves the thread uninitialized; the requests below still run.
  const initializing = threadModel.initialize();
  if (initializing) {
    // Initialization can yield to a newer sync gap before we capture the SDK window.
    const [resetError] = await to(
      initializing.catch(() => undefined).then(() => flushThreadSyncGap(threadModel, isMounted))
    );
    if (!canContinueAfterReset(resetError)) return false;
  }
  if (visitSignal) confirmOpenThreadLinkRoot(mx, room, threadModel.rootEvent, visitSignal);
  const loadedThreadTimelineSet = threadModel.getUnfilteredTimelineSet();
  // A live /sync slice isn't a first page. Start in the SDK's existing live segment, not
  // in a new context segment, so subsequent live arrivals still extend this window.
  const live = loadedThreadTimelineSet.getLiveTimeline();
  const linked = getLinkedTimelines(live);
  const first = linked[0];
  const firstPageLoaded = hasLoadedFirstThreadPage(threadModel);
  const firstPageRequested =
    !knownEmptyRoot() &&
    (linked.every((timeline) => timeline.getEvents().length === 0) ||
      (shouldScrollToLatestOnOpen &&
        !first?.getPaginationToken(Direction.Backward) &&
        !live.getPaginationToken(Direction.Forward) &&
        !firstPageLoaded &&
        !hasCompleteCache() &&
        missingKnownReplies()));
  let firstPageError: Error | undefined;
  let paginatedWindow: EventTimeline | undefined;
  if (firstPageRequested) {
    const signal = mx.getBackgroundAbortSignal?.();
    const [err] = await to(
      Promise.resolve().then(() => mx.paginateEventTimeline(live, { backwards: true }))
    );
    if (!isMounted() || signal?.aborted) {
      return false;
    }
    if (err) {
      firstPageError = err;
      logTimelineDebug(debugTraceId, 'thread-sdk-bootstrap-get-thread-timeline-error', {
        threadId,
      });
      const currentWindow = live === loadedThreadTimelineSet.getLiveTimeline();
      const retryableCursor =
        currentWindow &&
        firstPageLoaded &&
        typeof first?.getPaginationToken(Direction.Backward) === 'string';
      const hasReplies = getThreadTimelineEvents(threadModel).some(
        (event) => event.getId() !== threadId
      );
      // Do not restart a retryable, replaced or populated window with an unanchored page.
      if (retryableCursor || !currentWindow || (hasReplies && !usableOfflineRoot())) {
        onBootstrap(
          retryableCursor ? { kind: 'load-error', retryableCursor } : { kind: 'load-error' }
        );
        if (isThreadHistoryUnavailable(err)) await onHistoryUnavailable?.(false);
        return false;
      }
    } else {
      // The SDK's boolean reports whether another page exists, not whether this page loaded.
      paginatedWindow = live;
    }
  }

  // A root is a renderable placeholder, not evidence that reply history loaded.
  if (
    !knownEmptyRoot() &&
    (firstPageError ||
      getThreadTimelineEvents(threadModel).every((event) => event.getId() === threadId))
  ) {
    const [relErr, relData] = await to(fetchThreadBootstrapRelations(mx, room.roomId, threadId));
    if (!isMounted()) {
      return false;
    }
    if (relErr || (firstPageError && !relData?.chunk)) {
      if (usableOfflineRoot()) {
        if (!publishedRootReady) onBootstrap({ kind: 'root-ready' });
      } else onBootstrap({ kind: 'load-error' });
      if (isThreadHistoryUnavailable(relErr ?? firstPageError)) await onHistoryUnavailable?.(false);
      return false;
    }
    if (relData?.chunk) {
      const mappedEvents = mapBootstrapRelations(mx, relData.chunk);
      appendThreadBootstrapRelations({
        thread: threadModel,
        events: mappedEvents,
        nextBatch: relData.next_batch,
      });
      paginatedWindow = loadedThreadTimelineSet.getLiveTimeline();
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
  const currentLive = loadedThreadTimelineSet.getLiveTimeline();
  const firstThreadTimeline = getFirstLinkedTimeline(currentLive, Direction.Backward);
  const sdkBackwardToken = readSdkBackwardToken(
    threadModel,
    firstThreadTimeline,
    paginatedWindow === currentLive
  );
  persistThreadEventCache(
    threadId,
    getThreadTimelineEvents(threadModel),
    threadModel.rootEvent,
    sdkBackwardToken
  );
  const confirmedBackwardStart =
    sdkBackwardToken === null ? confirmBackwardStart(firstThreadTimeline) : undefined;
  if (confirmedBackwardStart) onBootstrap({ kind: 'backward-boundary', confirmedBackwardStart });

  // Newly created models still need the caller's history refresh to exhaust
  // fallback pagination cursors and settle the open-thread render state.
  return true;
};

export const reconcileCachedThreadBackwardToken = (
  firstThreadTimeline: EventTimeline,
  page: HydratedThreadCachePage,
  threadEvents: MatrixEvent[],
  threadId: string
): void => {
  const { backwardToken } = page.cacheCoverage;
  const cachedEarliestAnchor = getThreadCursorAnchor(page.events[0]);
  const threadTimelineAnchor = getEarliestLoadedReplyAnchor(threadEvents, threadId);
  if (
    backwardToken !== undefined &&
    firstThreadTimeline.getBackwardPaginationTokenForCache() !== undefined &&
    cachedEarliestAnchor &&
    (!threadTimelineAnchor ||
      compareCachedPaginationAnchors(threadTimelineAnchor, cachedEarliestAnchor) >= 0)
  ) {
    firstThreadTimeline.setPaginationToken(backwardToken, Direction.Backward);
  }
};
