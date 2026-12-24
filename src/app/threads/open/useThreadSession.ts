import { flushThreadSyncGap } from './activeThreadSyncGaps';
import { startTransition, useLayoutEffect, useMemo, useReducer, useRef, useState } from 'react';
import {
  Direction,
  type EventTimeline,
  type IRoomTimelineData,
  type MatrixEvent,
  MatrixEventEvent,
  type Room,
  RoomEvent,
  type Thread,
} from 'matrix-js-sdk';
import { ThreadEvent } from 'matrix-js-sdk/lib/models/thread';
import { afterNextPaint } from '../../lib/nextPaint';
import {
  captureCacheStoreWriteLease,
  isCacheStoreWriteLeaseCurrent,
  subscribeCacheStoreRevocation,
  type CacheStoreWriteLease,
} from '../../event-store/cache/eventRepository';
import { countCacheProbe } from '../../event-store/cache/cacheProbe';
import { createTimelineDebugTrace, logTimelineDebug } from '../../diagnostics/timelineDebug';
import { isLocalEchoEventId } from '../../event-store/threads/threadRouteUtils';
import { hydrateThreadFromCache, refreshLatestThreadSlice } from './threadOpenCacheController';
import {
  getFirstLinkedTimeline,
  getThreadTimelineEvents,
} from '../../event-store/timeline/linkedTimelines';
import { hasLoadedFirstThreadPage } from '../../event-store/sdk/threadBootstrapSdk';
import type { ThreadCacheCoverage } from '../../event-store/threads/types';
import {
  hasThreadCacheBackwardGap,
  isCompleteThreadCacheCoverage,
} from '../../event-store/cache/threadCacheCoverage';
import { mergeThreadBackfillEvents } from '../../event-store/cache/threadCacheSnapshot';
import { buildThreadReplyCountMap } from '../../event-store/threads/threadUtils';
import {
  pendingThreadReplyCount,
  readConfirmedSdkThreadReplyCount,
} from '../../matrix/client/threadReplyCounts';
import { isSilentScheduledEvent } from '../../matrix/protocol/silentScheduleRun';
import { createThreadOpenSeedSession } from './threadOpenSeedController';
import { runThreadOpenCacheFirst } from './threadOpenCacheFirst';
import {
  cachePageReachesSdkBackwardEdge,
  runThreadOpenSdkBootstrap,
} from './threadOpenSdkBootstrap';
import { createThreadOpenTargetSession } from './threadOpenTargetEvent';
import {
  createThreadContentWarmup,
  createThreadFirstPaintGate,
  getTailLongTextSources,
  hasColdLongTextSource,
  threadSeedHasGap,
  warmThreadContentCache,
} from './threadOpenFirstPaint';
import type {
  PendingThreadTarget,
  ThreadCacheContinuation,
  ThreadOpenRuntime,
  ThreadRoute,
  ThreadSession,
  ThreadTargetCommands,
  ThreadSessionCommands,
} from './threadSessionTypes';

const initialState = {
  generation: 0,
  initialCacheHydrated: false,
  sdkReady: false,
  firstPaintHeld: false,
  editResetEpoch: 0,
  openInFlight: false,
  unbackedBackwardGap: false,
  hasOlderCachedPages: false,
  tailLoaded: false,
  timelineRevision: 0,
  targetRevision: 0,
};

type ThreadSessionState = typeof initialState & {
  cacheCoverage?: ThreadCacheCoverage;
  cacheBackwardGap?: boolean;
  cacheBackwardStart?: EventTimeline;
  detachedTarget?: { route: ThreadRoute; event: MatrixEvent };
  /** Complete cache is independent of first-page initialization, but not a room sync gap or newer SDK state. */
  completeCacheProof?: {
    roomWindow: EventTimeline;
    replyCount: number;
    sdkEdge?: { start: EventTimeline; token: string };
  };
  /** The oldest segment that proved exhaustion, or null for an empty root without a model. */
  confirmedBackwardStart?: EventTimeline | null;
  failedBackward?: {
    start: EventTimeline | null;
    firstPageLoaded: boolean;
    retryableCursor?: boolean;
  };
};

const resetOpenState = (
  { editResetEpoch, timelineRevision, targetRevision }: ThreadSessionState,
  generation: number
) => ({ ...initialState, generation, editResetEpoch, timelineRevision, targetRevision });

const scopeOpenState = (state: ThreadSessionState, generation: number): ThreadSessionState =>
  state.generation === generation ? state : resetOpenState(state, generation);

// Reconnect restores readiness without replaying an opening pin.
const recoverFailedBackwardState = (
  current: ThreadSessionState,
  hasForwardGap: boolean
): ThreadSessionState => ({
  ...current,
  sdkReady: true,
  failedBackward: undefined,
  tailLoaded: !hasForwardGap || current.tailLoaded,
  timelineRevision: current.timelineRevision + 1,
});

const readBackwardStart = (thread: Thread | null | undefined) =>
  thread
    ? getFirstLinkedTimeline(
        thread.getUnfilteredTimelineSet().getLiveTimeline(),
        Direction.Backward
      )
    : null;

const readCacheContinuation = (
  continuation: ThreadCacheContinuation | undefined,
  thread: Thread | null | undefined
) =>
  continuation &&
  thread &&
  hasLoadedFirstThreadPage(thread) &&
  thread.getUnfilteredTimelineSet().getLiveTimeline() === continuation.live &&
  readBackwardStart(thread) === continuation.start &&
  continuation.start.getBackwardPaginationTokenForCache() === null &&
  isCacheStoreWriteLeaseCurrent(continuation.cacheLease)
    ? continuation
    : undefined;

const confirmedBackwardPatch = (
  reported: EventTimeline | undefined,
  currentStart: EventTimeline | null
) => (reported === currentStart ? { confirmedBackwardStart: currentStart } : {});

const bindListeners = <E extends string>(
  target:
    | {
        on(event: E, listener: (...args: never[]) => void): unknown;
        removeListener(event: E, listener: (...args: never[]) => void): unknown;
      }
    | null
    | undefined,
  entries: ReadonlyArray<readonly [E, (...args: never[]) => void]>
) => {
  if (typeof target?.on !== 'function' || typeof target.removeListener !== 'function') return;
  entries.forEach(([event, listener]) => target.on(event, listener));
  return () => entries.forEach(([event, listener]) => target.removeListener(event, listener));
};

/** Scroll renders only compare scalars and the SDK's event array identity. */
const useConfirmedSdkThreadReplyCount = (
  room: Room | undefined,
  thread: Thread | null | undefined,
  threadId: string,
  timelineRevision: number,
  enabled: boolean
) => {
  const [sdkVersion, invalidate] = useReducer((version: number) => version + 1, 0);
  const rawLength = enabled ? thread?.length : undefined;
  const pendingCounter = enabled ? pendingThreadReplyCount(thread) : 0;
  const events = enabled ? thread?.events : undefined;
  const eventsLength = events?.length;
  const snapshot = useMemo(() => {
    void rawLength;
    void pendingCounter;
    void events;
    void eventsLength;
    void timelineRevision;
    void sdkVersion;
    return enabled ? readConfirmedSdkThreadReplyCount(thread) : undefined;
  }, [
    enabled,
    thread,
    rawLength,
    pendingCounter,
    events,
    eventsLength,
    timelineRevision,
    sdkVersion,
  ]);

  useLayoutEffect(() => {
    if (!enabled) return undefined;
    const stopThread = bindListeners<ThreadEvent.Update | ThreadEvent.NewReply>(thread, [
      [ThreadEvent.Update, invalidate],
      [ThreadEvent.NewReply, invalidate],
    ]);
    const onLocalEcho = (event?: MatrixEvent) => {
      if (!event || event.threadRootId === threadId) invalidate();
    };
    const onRedaction = (_event?: MatrixEvent, _room?: Room, redactionThreadId?: string) => {
      if (!redactionThreadId || redactionThreadId === threadId) invalidate();
    };
    const onTimeline = (
      event?: MatrixEvent,
      _room?: Room,
      _toStart?: boolean,
      _removed?: boolean,
      data?: IRoomTimelineData
    ) => {
      if (
        !event ||
        event.threadRootId === threadId ||
        data?.timeline?.getTimelineSet().thread?.id === threadId
      )
        invalidate();
    };
    const stopRoom = bindListeners<RoomEvent>(room, [
      [RoomEvent.LocalEchoUpdated, onLocalEcho],
      [RoomEvent.Redaction, onRedaction],
      [RoomEvent.Timeline, onTimeline],
      [RoomEvent.RedactionCancelled, invalidate],
      [RoomEvent.TimelineReset, invalidate],
    ]);
    return () => {
      stopThread?.();
      stopRoom?.();
    };
  }, [enabled, room, thread, threadId]);

  const pendingEvents = snapshot?.pendingEvents;
  // Status events wake the hook; also handle an in-place status update without an emission.
  if (pendingEvents?.some((event) => event.status == null)) invalidate();
  useLayoutEffect(() => {
    if (!pendingEvents?.length) return undefined;
    const stops = pendingEvents.map((event) =>
      bindListeners<MatrixEventEvent>(event, [[MatrixEventEvent.Status, invalidate]])
    );
    return () => stops.forEach((stop) => stop?.());
  }, [pendingEvents]);
  return snapshot?.count;
};

export const useThreadSession = (route: ThreadRoute): ThreadSession => {
  const [published, setPublished] = useState<ThreadSessionState>(initialState);
  const routeRef = useRef(route);
  const lifetime = useRef({ generation: 0, alive: true });
  const runtimeRef = useRef<ThreadOpenRuntime>(undefined);
  const cacheContinuation = useRef<ThreadCacheContinuation>(undefined);
  const threadChanged =
    routeRef.current.roomId !== route.roomId || routeRef.current.threadId !== route.threadId;
  if (threadChanged) {
    lifetime.current.generation += 1;
    runtimeRef.current = undefined;
    cacheContinuation.current = undefined;
  }
  // Each permalink visit has its own identity without invalidating same-thread history leases.
  if (threadChanged || routeRef.current.eventId !== route.eventId) {
    routeRef.current = { ...route };
  }
  useLayoutEffect(() => {
    const currentLifetime = lifetime.current;
    currentLifetime.alive = true;
    return () => {
      currentLifetime.alive = false;
      currentLifetime.generation += 1;
      runtimeRef.current = undefined;
    };
  }, []);

  const [operations] = useState(() => {
    const publish = (update: (current: ThreadSessionState) => ThreadSessionState) => {
      const { generation } = lifetime.current;
      setPublished((current) => update(scopeOpenState(current, generation)));
    };
    let pending:
      | {
          route: ThreadRoute;
          target: PendingThreadTarget;
          onScroll?: (success: boolean) => void;
        }
      | undefined;
    let nextRequestId = 0;
    let editResetEpoch = 0;
    const readPending = () => (pending?.route === routeRef.current ? pending : undefined);
    const targets: ThreadTargetCommands = {
      getPending: () => readPending()?.target,
      queue: ({ onScroll, ...input }) => {
        const previous = readPending();
        if (previous?.target.restoreOffset !== undefined) previous.onScroll?.(false);
        pending = {
          route: routeRef.current,
          target: { ...input, requestId: ++nextRequestId, attempts: 0 },
          onScroll,
        };
        publish((current) => ({ ...current, targetRevision: current.targetRevision + 1 }));
      },
      complete: (requestId, success) => {
        const request = readPending();
        if (request?.target.requestId !== requestId) return;
        pending = undefined;
        request.onScroll?.(success);
      },
      discard: (requestId) => {
        if (readPending()?.target.requestId === requestId) pending = undefined;
      },
      advanceAttempt: (requestId) => {
        const request = readPending();
        if (request?.target.requestId !== requestId) return;
        const { target } = request;
        pending = { ...request, target: { ...target, attempts: target.attempts + 1 } };
      },
      wakeRetry: (requestId) => {
        if (readPending()?.target.requestId !== requestId) return;
        publish((current) => ({ ...current, targetRevision: current.targetRevision + 1 }));
      },
    };
    const notifyEventsChanged = () => {
      publish((current) => ({ ...current, timelineRevision: current.timelineRevision + 1 }));
    };
    const refreshLatest: ThreadSessionCommands['refreshLatest'] = async (threadId, runtime) => {
      const shouldAbortRefresh = () => {
        const current = routeRef.current;
        return (
          !lifetime.current.alive ||
          current.roomId !== runtime.room.roomId ||
          current.threadId !== threadId
        );
      };
      const result = await refreshLatestThreadSlice(
        {
          ...runtime,
          persistThreadEventCache: runtime.beginCacheWrite(),
          shouldAbortRefresh,
        },
        threadId
      );
      if (!result || shouldAbortRefresh()) return false;
      if (result.events.length > 0) runtime.render.append(threadId, result.events);
      const backwardStart = readBackwardStart(runtime.room.getThread(threadId));
      publish((current) => ({
        ...current,
        timelineRevision: current.timelineRevision + 1,
        ...confirmedBackwardPatch(result.confirmedBackwardStart, backwardStart),
        unbackedBackwardGap: !result.confirmedBackwardStart && current.unbackedBackwardGap,
        tailLoaded: true,
      }));
      return true;
    };
    const rememberCacheContinuation = (
      thread: Thread | null | undefined,
      token: string,
      cacheLease: CacheStoreWriteLease
    ) => {
      const live = thread?.getUnfilteredTimelineSet().getLiveTimeline();
      if (!thread || !live || !hasLoadedFirstThreadPage(thread)) return false;
      const start = getFirstLinkedTimeline(live, Direction.Backward);
      if (start.getBackwardPaginationTokenForCache() !== null) return false;
      cacheContinuation.current = { token, cacheLease, live, start };
      return true;
    };
    const commands: ThreadSessionCommands = {
      captureLease: () => {
        const current = routeRef.current;
        if (!lifetime.current.alive || !runtimeRef.current) return undefined;
        return {
          roomId: current.roomId,
          threadId: current.threadId,
          generation: lifetime.current.generation,
        };
      },
      isCurrent: (lease) =>
        lifetime.current.alive &&
        !!runtimeRef.current &&
        lease.roomId === routeRef.current.roomId &&
        lease.threadId === routeRef.current.threadId &&
        lease.generation === lifetime.current.generation,
      notifyEventsChanged,
      readEditResetEpoch: () => editResetEpoch,
      refreshLatest,
      readCacheContinuation: (lease) =>
        commands.isCurrent(lease)
          ? readCacheContinuation(
              cacheContinuation.current,
              runtimeRef.current!.room.getThread(lease.threadId)
            )
          : undefined,
      commitPage: (lease, page) => {
        if (!commands.isCurrent(lease)) return false;
        const runtime = runtimeRef.current!;
        const thread = runtime.room.getThread(lease.threadId);
        if (page.kind === 'back-cache-continuation') {
          if (commands.readCacheContinuation(lease) !== page.continuation) return false;
          cacheContinuation.current = page.nextToken
            ? { ...page.continuation, token: page.nextToken }
            : undefined;
          if (page.events.length) runtime.render.append(lease.threadId, page.events);
          publish((current) => ({
            ...current,
            cacheBackwardGap: false,
            hasOlderCachedPages: false,
            ...(page.nextToken === null ? { cacheBackwardStart: page.continuation.start } : {}),
            timelineRevision: current.timelineRevision + 1,
          }));
          return true;
        }
        let unbackedCacheGap = false;
        if (page.kind === 'back-cache') {
          if (!isCacheStoreWriteLeaseCurrent(page.cacheLease)) return false;
          const backed =
            !!page.beforeToken &&
            rememberCacheContinuation(thread, page.beforeToken, page.cacheLease);
          if (page.beforeToken === null) cacheContinuation.current = undefined;
          unbackedCacheGap = page.unbackedBackwardGap && !backed;
          runtime.render.append(lease.threadId, page.events, page.cacheLease);
        } else {
          cacheContinuation.current = undefined;
        }
        const live = thread?.getUnfilteredTimelineSet().getLiveTimeline();
        const backwardStart = live ? getFirstLinkedTimeline(live, Direction.Backward) : null;
        const hasForwardGap =
          page.kind === 'back-network' && !!live?.getPaginationToken(Direction.Forward);
        publish((current) => {
          const next =
            page.kind === 'back-network' && current.failedBackward
              ? recoverFailedBackwardState(current, hasForwardGap)
              : { ...current, timelineRevision: current.timelineRevision + 1 };
          return {
            ...next,
            ...(page.kind === 'back-cache'
              ? {
                  cacheBackwardGap: unbackedCacheGap,
                  cacheBackwardStart: page.confirmedBackwardStart,
                  hasOlderCachedPages: page.hasOlderCachedPages,
                }
              : {
                  unbackedBackwardGap: false,
                  cacheBackwardStart: undefined,
                  ...confirmedBackwardPatch(page.confirmedBackwardStart, backwardStart),
                }),
          };
        });
        return true;
      },
      markBackwardExhausted: (lease) => {
        if (!commands.isCurrent(lease)) return;
        const thread = runtimeRef.current?.room.getThread(lease.threadId);
        if (!thread || !hasLoadedFirstThreadPage(thread)) return;
        const backwardStart = readBackwardStart(thread);
        if (backwardStart?.getBackwardPaginationTokenForCache() !== null) return;
        cacheContinuation.current = undefined;
        publish((current) => ({
          ...current,
          unbackedBackwardGap: false,
          hasOlderCachedPages: false,
          cacheBackwardGap: false,
          confirmedBackwardStart: backwardStart,
        }));
      },
      confirmBackwardRecovery: (thread) => {
        const { threadId } = routeRef.current;
        if (runtimeRef.current?.room.getThread(threadId) !== thread) return;
        const live = thread.getUnfilteredTimelineSet().getLiveTimeline();
        const start = getFirstLinkedTimeline(live, Direction.Backward);
        if (typeof start.getPaginationToken(Direction.Backward) !== 'string') return;
        const hasForwardGap = !!live.getPaginationToken(Direction.Forward);
        // The active sync-gap owner calls this only after cursor conversion succeeds.
        publish((current) => {
          const failed = current.failedBackward;
          return !failed || failed.start === start
            ? current
            : recoverFailedBackwardState(current, hasForwardGap);
        });
      },
      observeLiveTail: (threadId) => {
        if (routeRef.current.threadId !== threadId) return;
        publish((current) => ({ ...current, tailLoaded: true }));
      },
      startOpen: (ports, deferWork) => {
        const openRoute = routeRef.current;
        const { threadId, eventId } = openRoute;
        const { generation } = lifetime.current;
        const debugTraceId =
          ports.debugTraceId ?? createTimelineDebugTrace('thread-open', openRoute.roomId, threadId);
        const runtime = { ...ports, debugTraceId };
        const reopeningThread = runtimeRef.current !== undefined;
        runtimeRef.current = runtime;
        cacheContinuation.current = undefined;
        const { room, mx, render } = runtime;
        const initialPlace = eventId ? undefined : runtime.readInitialPlace?.();
        const initialRequest = nextRequestId;
        const shouldScrollToLatestOnOpen = !eventId && !initialPlace;
        logTimelineDebug(
          debugTraceId,
          'thread-open-start',
          { shouldScrollToLatestOnOpen },
          { threadKey: threadId }
        );
        const reset = (firstPaintHeld = false, openInFlight = false) => {
          const epoch = ++editResetEpoch;
          pending = undefined;
          publish((current) => ({
            ...resetOpenState(current, current.generation),
            openInFlight,
            editResetEpoch: epoch,
            firstPaintHeld,
          }));
          render.reset(threadId);
        };
        if (isLocalEchoEventId(threadId)) {
          reset();
          const localRoot = room.findEventById(threadId);
          if (localRoot) render.append(threadId, [localRoot]);
          logTimelineDebug(debugTraceId, 'thread-open-complete', { skipNetworkBootstrap: true });
          logTimelineDebug(debugTraceId, 'thread-open-settled', { current: true });
          return () => logTimelineDebug(debugTraceId, 'thread-open-close');
        }
        countCacheProbe('threadOpens');
        let mounted = true;
        const isCurrentThreadOpen = () =>
          mounted &&
          lifetime.current.alive &&
          lifetime.current.generation === generation &&
          openRoute.roomId === room.roomId;
        const readRows = () => render.getEvents(threadId);
        const readTimelineSet = () =>
          room.getThread(threadId)?.getUnfilteredTimelineSet() ?? room.getUnfilteredTimelineSet();
        const warmup = createThreadContentWarmup(
          (signal) =>
            isCurrentThreadOpen()
              ? warmThreadContentCache(mx, readRows(), readTimelineSet(), signal)
              : undefined,
          () => logTimelineDebug(debugTraceId, 'thread-content-warmup-error')
        );
        const scheduleWarmContent = () => {
          if (firstPaint.isOpen() && isCurrentThreadOpen()) warmup.schedule();
        };
        const appendOpenRows: typeof render.append = (...args) => {
          render.append(...args);
          if (args[1].length) scheduleWarmContent();
        };
        const threadOpenSeedSession = createThreadOpenSeedSession({
          cacheLease: captureCacheStoreWriteLease(runtime.sessionId, room.roomId),
          debugTraceId,
          room,
          roomTimelineSet: room.getUnfilteredTimelineSet(),
          setSupplementalThreadEvents: appendOpenRows,
          shouldScrollToLatestOnOpen,
          threadId,
        });
        const readTail = () => {
          const rows = readRows();
          // Unapplied seed events have not passed the renderer's visibility check yet.
          const pending = threadOpenSeedSession
            .getPendingInitialEvents()
            .filter((event) => !isSilentScheduledEvent(event, room));
          // The SDK shares relation aggregations between the room and thread timeline sets.
          return getTailLongTextSources(
            pending.length > 0 ? mergeThreadBackfillEvents(rows, pending) : rows,
            readTimelineSet()
          );
        };
        const hasReplyGap = shouldScrollToLatestOnOpen && threadOpenSeedSession.hasGap();
        const hasColdInitialTail =
          shouldScrollToLatestOnOpen && !hasReplyGap && hasColdLongTextSource(readTail(), mx);
        // Hold partial first paint until known replies arrive and the shown tail's long texts load.
        const firstPaint = createThreadFirstPaintGate({
          held: hasReplyGap || hasColdInitialTail,
          mx,
          readTail,
          onRelease: () => {
            if (!isCurrentThreadOpen()) return;
            publish((current) => ({ ...current, firstPaintHeld: false }));
            scheduleWarmContent();
          },
        });
        const resetForOpen = () => reset(firstPaint.held, true);
        // A held paint is urgent: partial rows must not flash. So is a reopen, whose rows are on
        // screen: the virtualizer takes its options during render, so row sizes that arrive during
        // a sliced render of the shorter list go to the wrong rows. A fresh open changes no rows
        // and can render without blocking the slide.
        if (firstPaint.held || reopeningThread) resetForOpen();
        else startTransition(resetForOpen);
        const persistThreadEventCache = runtime.beginCacheWrite();
        const readOpenBackwardStart = () => readBackwardStart(room.getThread(threadId));
        // The first SDK page can rebuild a thread segment without changing the room's sync window.
        const cacheRoomWindow = room.getLiveTimeline();
        let settledCachePage: Awaited<ReturnType<typeof hydrateThreadFromCache>>;
        let liveProgressed = false;
        let networkLoadError = false;
        let cacheComplete = false;
        let cacheReplyCount = 0;
        const cacheCoversThreadLength = () => {
          const confirmedReplyCount = readConfirmedSdkThreadReplyCount(
            room.getThread(threadId)
          )?.count;
          return confirmedReplyCount === undefined || cacheReplyCount >= confirmedReplyCount;
        };
        let hydratedPage: Awaited<ReturnType<typeof hydrateThreadFromCache>>;
        const cacheIsCurrent = () =>
          !!hydratedPage && isCacheStoreWriteLeaseCurrent(hydratedPage.cacheLease);
        const cacheCompleteForWindow = () =>
          cacheComplete &&
          cacheIsCurrent() &&
          cacheRoomWindow === room.getLiveTimeline() &&
          cacheCoversThreadLength();
        let sdkBackwardStart: EventTimeline | null | undefined;
        const missingKnownReplies = () =>
          threadSeedHasGap(
            room,
            threadId,
            readRows(),
            cacheIsCurrent() ? hydratedPage?.cacheCoverage : undefined
          );
        let cacheChangedRows = false;
        const rememberInitialCacheContinuation = () => {
          const page = hydratedPage;
          const token = page?.cacheCoverage.backwardToken;
          if (
            !page ||
            !token ||
            !cacheIsCurrent() ||
            cacheContinuation.current ||
            cacheRoomWindow !== room.getLiveTimeline()
          )
            return;
          const thread = room.getThread(threadId);
          const start = readBackwardStart(thread);
          if (
            start &&
            thread &&
            start.getBackwardPaginationTokenForCache() === null &&
            cachePageReachesSdkBackwardEdge(start, page, getThreadTimelineEvents(thread), threadId)
          )
            rememberCacheContinuation(thread, token, page.cacheLease);
        };
        const startCache = () =>
          runThreadOpenCacheFirst({
            debugTraceId,
            room,
            threadId,
            shouldScrollToLatestOnOpen,
            isCurrentThreadOpen,
            scheduleReconcile: runtime.reconcile,
            setSupplementalThreadEvents: appendOpenRows,
            notifyEventsChanged,
            hydrateThreadFromCache: async (expectedThreadId) => {
              const page = await hydrateThreadFromCache(
                {
                  ...runtime,
                  isCurrentThread: isCurrentThreadOpen,
                },
                expectedThreadId
              );
              if (
                !page ||
                !isCurrentThreadOpen() ||
                !isCacheStoreWriteLeaseCurrent(page.cacheLease)
              )
                return undefined;
              hydratedPage = page;
              if (page.hydratedEvents?.length) {
                appendOpenRows(expectedThreadId, page.hydratedEvents, page.cacheLease);
                cacheChangedRows = true;
              }
              return page;
            },
            onCacheHydrated: (complete) => {
              cacheReplyCount = hydratedPage?.hydratedEvents
                ? (buildThreadReplyCountMap(hydratedPage.hydratedEvents).get(threadId) ?? 0)
                : 0;
              cacheComplete = complete;
              // The cache may settle after the SDK has already published its terminal edge.
              if (liveProgressed) rememberInitialCacheContinuation();
              const coverage = hydratedPage?.cacheCoverage;
              const hasOlderCachedPages = hydratedPage ? hydratedPage.hasMoreBefore : false;
              const cacheBackwardGap =
                !cacheContinuation.current && !!coverage && hasThreadCacheBackwardGap(coverage);
              const confirmed =
                (complete ||
                  (!!coverage &&
                    isCompleteThreadCacheCoverage({
                      coverage,
                      hasLocalSnapshot: coverage.eventCount > 0,
                    }))) &&
                cacheCoversThreadLength();
              // Capture ownership before React batches this with the SDK's update.
              const completeForWindow = cacheCompleteForWindow();
              const cacheHasTail = completeForWindow && !liveProgressed;
              const reviseTimeline = complete || cacheChangedRows;
              const cacheCanRecoverFailure =
                completeForWindow &&
                (!liveProgressed ||
                  typeof readOpenBackwardStart()?.getPaginationToken(Direction.Backward) !==
                    'string');
              publish((current) => ({
                ...current,
                timelineRevision: current.timelineRevision + Number(reviseTimeline),
                initialCacheHydrated: true,
                cacheCoverage: coverage,
                failedBackward: cacheCanRecoverFailure ? undefined : current.failedBackward,
                hasOlderCachedPages,
                tailLoaded: current.tailLoaded || cacheHasTail,
                completeCacheProof: confirmed
                  ? { roomWindow: cacheRoomWindow, replyCount: cacheReplyCount }
                  : undefined,
                cacheBackwardGap,
              }));
            },
          }).then((page) => {
            settledCachePage = page;
            if (cacheCompleteForWindow()) firstPaint.ready();
          });

        const isCurrentTarget = () => isCurrentThreadOpen() && routeRef.current === openRoute;
        const targetSession = createThreadOpenTargetSession({
          eventId,
          isForkDraft: runtime.isForkDraft,
          isCurrentThreadOpen: isCurrentTarget,
          mx,
          room,
          threadId,
          notifyEventsChanged,
          targets,
          onThreadLoadError: runtime.onThreadLoadError,
          showDetachedTarget: (event) =>
            publish((current) => ({ ...current, detachedTarget: { route: openRoute, event } })),
        });
        const restorePlace = async (cacheWork: Promise<unknown>) => {
          if (!initialPlace || !isCurrentTarget() || runtime.readInitialPlace?.() !== initialPlace)
            return;
          const { eventId, offset, finish } = initialPlace;
          const loaded = () => readRows().some((row) => row.getId() === eventId);
          if (nextRequestId === initialRequest && !loaded()) {
            if (!liveProgressed) await cacheWork;
            else {
              const timelines = room.getThread(threadId)?.getUnfilteredTimelineSet();
              if (timelines && eventId !== threadId)
                await mx.getEventTimeline(timelines, eventId).catch(() => undefined);
            }
          }
          if (!isCurrentTarget() || runtime.readInitialPlace?.() !== initialPlace) return;
          if (nextRequestId !== initialRequest || (!liveProgressed && !loaded())) return finish();
          notifyEventsChanged();
          targets.queue({
            threadId,
            eventId,
            highlight: false,
            restoreOffset: offset,
            onScroll: finish,
          });
        };

        // Storage can stall independently of the homeserver. Start server loading now;
        // only a cache result already available at the join may guide pagination.
        const load = async (cacheWork: Promise<unknown>) => {
          try {
            const shouldContinue = await runThreadOpenSdkBootstrap({
              debugTraceId,
              room,
              mx,
              threadId,
              shouldScrollToLatestOnOpen,
              isMounted: isCurrentThreadOpen,
              hasCompleteCache: cacheCompleteForWindow,
              missingKnownReplies,
              onHistoryUnavailable: async (reportMissing) => {
                if (!isCurrentTarget()) return;
                initialPlace?.finish();
                if (runtime.onThreadHistoryUnavailable) runtime.onThreadHistoryUnavailable();
                else await targetSession.onHistoryUnavailable(reportMissing);
              },
              persistThreadEventCache,
              setSupplementalThreadEvents: appendOpenRows,
              onBootstrap: (observation) => {
                if (!isCurrentThreadOpen()) return;
                if (observation.kind === 'load-error') {
                  networkLoadError = true;
                  const thread = room.getThread(threadId);
                  const failedBackward = cacheCompleteForWindow()
                    ? undefined
                    : {
                        start: readOpenBackwardStart(),
                        firstPageLoaded: !!thread && hasLoadedFirstThreadPage(thread),
                        retryableCursor: observation.retryableCursor,
                      };
                  if (failedBackward && isCurrentTarget()) {
                    logTimelineDebug(debugTraceId, 'thread-open-error');
                  }
                  publish((current) => ({ ...current, failedBackward }));
                } else if (observation.kind === 'root-ready') {
                  const start = observation.empty ? readOpenBackwardStart() : undefined;
                  sdkBackwardStart = start;
                  publish((current) => ({
                    ...current,
                    sdkReady: true,
                    tailLoaded: true,
                    confirmedBackwardStart:
                      start !== undefined ? start : current.confirmedBackwardStart,
                    timelineRevision: current.timelineRevision + 1,
                  }));
                } else if (observation.kind === 'backward-boundary') {
                  sdkBackwardStart = observation.confirmedBackwardStart;
                  publish((current) => ({
                    ...current,
                    unbackedBackwardGap: false,
                    confirmedBackwardStart: observation.confirmedBackwardStart,
                  }));
                } else {
                  publish((current) => ({ ...current, unbackedBackwardGap: true }));
                }
              },
            });
            if (
              networkLoadError ||
              sdkBackwardStart === readOpenBackwardStart() ||
              cacheCompleteForWindow() ||
              !missingKnownReplies()
            )
              firstPaint.ready();
            scheduleWarmContent();
            if (!isCurrentThreadOpen()) return;
            if (!shouldContinue) return;
            liveProgressed = true;
            rememberInitialCacheContinuation();
            // The cache can publish rows before it settles. Only the settled page can guide pagination.
            const cachedPage =
              settledCachePage &&
              (!cacheIsCurrent() || (cacheComplete && !cacheCompleteForWindow()))
                ? undefined
                : settledCachePage;
            const thread = room.getThread(threadId);
            const liveTimeline = thread?.getUnfilteredTimelineSet().getLiveTimeline();
            const firstTimeline = liveTimeline
              ? getFirstLinkedTimeline(liveTimeline, Direction.Backward)
              : undefined;
            const cacheOnly = cachedPage !== undefined && cacheComplete;
            // Cache can prove a visit's boundary without moving the SDK's transport edge.
            const cachePageCoversSdkEdge =
              !!firstTimeline &&
              !!cachedPage &&
              !!thread &&
              cachePageReachesSdkBackwardEdge(
                firstTimeline,
                cachedPage,
                getThreadTimelineEvents(thread),
                threadId
              );
            const sdkToken = firstTimeline?.getPaginationToken(Direction.Backward);
            const sdkEdge =
              cacheOnly &&
              firstTimeline &&
              typeof sdkToken === 'string' &&
              (cachePageCoversSdkEdge ||
                (cachedPage.cacheCoverage.relationSnapshotComplete &&
                  firstTimeline.getBackwardPaginationTokenForCache() !== undefined))
                ? { start: firstTimeline, token: sdkToken }
                : undefined;
            const hasForwardGap =
              !cacheOnly && !!liveTimeline?.getPaginationToken(Direction.Forward);
            const tailReady = !cacheOnly && !hasForwardGap;
            // Older history can still be loading when the SDK's live tail is ready to read.
            publish((current) => ({
              ...current,
              sdkReady: true,
              tailLoaded: tailReady || current.tailLoaded,
              completeCacheProof:
                sdkEdge && current.completeCacheProof
                  ? { ...current.completeCacheProof, sdkEdge }
                  : current.completeCacheProof,
              timelineRevision: current.timelineRevision + 1,
            }));
            if (cacheOnly) return;
            if (shouldScrollToLatestOnOpen) {
              // A settled cache already covers at least this much history. Keep the SDK cursor
              // for Load Older instead of forcing it to replay overlap during the open.
              if (!cachePageCoversSdkEdge || hasForwardGap) {
                await refreshLatest(threadId, {
                  ...runtime,
                  render: { ...render, append: appendOpenRows },
                  beginCacheWrite: () => persistThreadEventCache,
                });
              }
              if (!isCurrentThreadOpen()) return;
            } else {
              logTimelineDebug(debugTraceId, 'thread-open-forward-gap-check', {
                hasForwardGap,
                threadId,
              });
            }
            logTimelineDebug(debugTraceId, 'thread-open-complete', {
              shouldScrollToLatestOnOpen,
              threadId,
            });
            if (eventId) await targetSession.load();
          } finally {
            logTimelineDebug(debugTraceId, 'thread-open-settled', {
              current: isCurrentThreadOpen(),
            });
            if (isCurrentThreadOpen()) {
              publish((current) => ({ ...current, openInFlight: false }));
              if (initialPlace) firstPaint.ready();
              await restorePlace(cacheWork);
            }
          }
        };
        const startWork = () => {
          if (!isCurrentThreadOpen()) return;
          if (shouldScrollToLatestOnOpen) {
            // Keep the captured cold tail behind its own hold. Otherwise take a longer seed
            // if the room published it before this frame's deferred open work started.
            threadOpenSeedSession.applyUntargetedThreadSeed({ reread: !hasColdInitialTail });
            if (hasColdInitialTail) firstPaint.ready();
          } else {
            threadOpenSeedSession.applyInitialRoomThreadSeed();
          }
          const cacheWork = startCache().catch(() =>
            logTimelineDebug(debugTraceId, 'thread-cache-hydrate-error')
          );
          void load(cacheWork).catch(() => logTimelineDebug(debugTraceId, 'thread-open-error'));
        };
        // React can start the open effect inside the native click, and Chromium
        // keeps its event priority through microtasks. Start work after the slide's first frame.
        const unsubscribeCache = subscribeCacheStoreRevocation(runtime.sessionId, (roomId) => {
          if (!isCurrentThreadOpen() || (roomId !== undefined && roomId !== room.roomId)) return;
          cacheContinuation.current = undefined;
          publish((current) => ({
            ...current,
            cacheCoverage: undefined,
            completeCacheProof: undefined,
            cacheBackwardGap: undefined,
            cacheBackwardStart: undefined,
            hasOlderCachedPages: false,
            timelineRevision: current.timelineRevision + 1,
          }));
        });
        const cancelWork = deferWork ? afterNextPaint(startWork) : undefined;
        if (!cancelWork) startWork();
        return () => {
          logTimelineDebug(debugTraceId, 'thread-open-close');
          mounted = false;
          unsubscribeCache();
          cancelWork?.();
          warmup.cancel();
          firstPaint.cancel();
          targetSession.cleanup();
        };
      },
    };
    return { commands, targets, publish };
  });
  const { commands, targets, publish } = operations;
  // A room/thread swap invalidates the published history before the new open effect runs.
  const { generation } = lifetime.current;
  const state = scopeOpenState(published, generation);
  const {
    initialCacheHydrated,
    sdkReady,
    firstPaintHeld,
    editResetEpoch,
    detachedTarget,
    openInFlight,
    confirmedBackwardStart,
    completeCacheProof,
    failedBackward,
    unbackedBackwardGap,
    cacheBackwardGap,
    cacheBackwardStart,
    hasOlderCachedPages,
    tailLoaded,
    timelineRevision,
    targetRevision,
  } = state;
  const thread = runtimeRef.current?.room.getThread(route.threadId);
  const backwardStart = readBackwardStart(thread);
  const loadError = !!failedBackward;
  useLayoutEffect(() => {
    if (!thread || !failedBackward || failedBackward.firstPageLoaded) return undefined;
    let active = true;
    const isCurrent = () => active && lifetime.current.generation === generation;
    const acceptFirstPage = () => {
      if (!isCurrent() || !hasLoadedFirstThreadPage(thread)) return;
      const accept = () => {
        if (!isCurrent() || !hasLoadedFirstThreadPage(thread)) return;
        const live = thread.getUnfilteredTimelineSet().getLiveTimeline();
        const hasForwardGap = !!live.getPaginationToken(Direction.Forward);
        const start = getFirstLinkedTimeline(live, Direction.Backward);
        const terminal = start.getBackwardPaginationTokenForCache() === null;
        publish((current) => {
          if (current.failedBackward !== failedBackward) return current;
          return {
            ...recoverFailedBackwardState(current, hasForwardGap),
            confirmedBackwardStart: terminal ? start : undefined,
            unbackedBackwardGap: false,
          };
        });
      };
      // Initialization proves a first page, but cannot bless an unconverted sync cursor.
      const pending = flushThreadSyncGap(thread, isCurrent);
      if (pending) void pending.then(accept, () => undefined);
      else accept();
    };
    thread.on(ThreadEvent.Update, acceptFirstPage);
    acceptFirstPage();
    return () => {
      active = false;
      thread.removeListener(ThreadEvent.Update, acceptFirstPage);
    };
  }, [failedBackward, generation, publish, thread]);
  const sdkBackwardToken = backwardStart?.getPaginationToken(Direction.Backward);
  const hasSdkBackwardCursor = typeof sdkBackwardToken === 'string';
  const canBindBoundary =
    !backwardStart || backwardStart.getBackwardPaginationTokenForCache() === null;
  // Bind a confirmed no-model open only if its first SDK window has an anchored boundary.
  useLayoutEffect(() => {
    if (lifetime.current.generation !== generation) return;
    if (confirmedBackwardStart !== null || !backwardStart) return;
    publish((current) =>
      current.confirmedBackwardStart === null
        ? {
            ...current,
            confirmedBackwardStart: canBindBoundary ? backwardStart : undefined,
          }
        : current
    );
  }, [backwardStart, canBindBoundary, confirmedBackwardStart, generation, publish]);
  const retryableLoadError =
    !!failedBackward?.retryableCursor &&
    failedBackward.start === backwardStart &&
    hasSdkBackwardCursor;
  const room = runtimeRef.current?.room;
  const hasMatchingCompleteCache =
    !!completeCacheProof && completeCacheProof.roomWindow === room?.getLiveTimeline();
  const confirmedByBoundary =
    canBindBoundary &&
    (confirmedBackwardStart === null ||
      confirmedBackwardStart === backwardStart ||
      cacheBackwardStart === backwardStart);
  const cacheCanProveBoundary =
    hasMatchingCompleteCache &&
    (!hasSdkBackwardCursor ||
      (completeCacheProof.sdkEdge?.start === backwardStart &&
        completeCacheProof.sdkEdge.token === sdkBackwardToken));
  const confirmedSdkReplyCount = useConfirmedSdkThreadReplyCount(
    room,
    thread,
    route.threadId,
    timelineRevision,
    !confirmedByBoundary && (cacheCanProveBoundary || (!hasSdkBackwardCursor && !loadError))
  );
  const hasCacheContinuation =
    !loadError && !!readCacheContinuation(cacheContinuation.current, thread);
  const backwardBoundaryConfirmed =
    !hasCacheContinuation &&
    (confirmedByBoundary ||
      (cacheCanProveBoundary &&
        (confirmedSdkReplyCount === undefined ||
          completeCacheProof.replyCount >= confirmedSdkReplyCount)));
  const hasMoreCachedBack =
    !backwardBoundaryConfirmed &&
    (((sdkReady || !hasMatchingCompleteCache) && hasSdkBackwardCursor) ||
      hasOlderCachedPages ||
      hasCacheContinuation ||
      cacheBackwardGap === true ||
      unbackedBackwardGap);
  return {
    snapshot: {
      route,
      timelineRevision,
      targetRevision,
      open: {
        initialCacheHydrated,
        sdkReady,
        settled: initialCacheHydrated && !openInFlight && (sdkReady || loadError),
        firstPaintHeld,
        editResetEpoch,
        loadError,
        detachedTarget:
          detachedTarget?.route === routeRef.current ? detachedTarget.event : undefined,
      },
      history: {
        hasOlderCachedPages,
        tailLoaded,
        ...('cacheCoverage' in state ? { cacheCoverage: state.cacheCoverage } : {}),
        hasMoreCachedBack,
        backwardBoundaryConfirmed,
        loadError,
        retryableLoadError,
        ...(confirmedSdkReplyCount !== undefined ? { confirmedSdkReplyCount } : {}),
        initialBackwardLoading:
          openInFlight &&
          !backwardBoundaryConfirmed &&
          !loadError &&
          !(thread && hasLoadedFirstThreadPage(thread)),
      },
    },
    commands,
    targets,
  };
};
