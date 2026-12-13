import { flushThreadSyncGap } from './activeThreadSyncGaps';
import { startTransition, useLayoutEffect, useReducer, useRef, useState } from 'react';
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
import { countCacheProbe } from '../../event-store/cache/cacheProbe';
import { logTimelineDebug } from '../../diagnostics/timelineDebug';
import { isLocalEchoEventId } from '../../event-store/threads/threadRouteUtils';
import { hydrateThreadFromCache, refreshLatestThreadSlice } from './threadOpenCacheController';
import {
  getFirstLinkedTimeline,
  getThreadTimelineEvents,
} from '../../event-store/timeline/linkedTimelines';
import { hasLoadedFirstThreadPage } from '../../event-store/sdk/threadBootstrapSdk';
import type { HydratedThreadCachePage, ThreadCacheCoverage } from '../../event-store/threads/types';
import {
  hasThreadCacheBackwardGap,
  isCompleteThreadCacheCoverage,
} from '../../event-store/cache/threadCacheCoverage';
import { buildThreadReplyCountMap } from '../../event-store/threads/threadUtils';
import {
  pendingThreadReplyCount,
  readConfirmedSdkThreadReplyCount,
} from '../../matrix/client/threadReplyCounts';
import { createThreadOpenSeedSession } from './threadOpenSeedController';
import { runThreadOpenCacheFirst } from './threadOpenCacheFirst';
import {
  reconcileCachedThreadBackwardToken,
  runThreadOpenSdkBootstrap,
} from './threadOpenSdkBootstrap';
import { runThreadOpenTargetEvent } from './threadOpenTargetEvent';
import {
  createThreadContentWarmup,
  createThreadFirstPaintGate,
  getTailLongTextSources,
  threadSeedHasGap,
  warmThreadContentCache,
} from './threadOpenFirstPaint';
import type {
  PendingThreadTarget,
  ThreadOpenRuntime,
  ThreadRoute,
  ThreadSession,
  ThreadTargetCommands,
  ThreadSessionCommands,
} from './threadSessionTypes';

const initialState = {
  open: {
    initialCacheHydrated: false,
    sdkReady: false,
    latestPending: false,
    firstPaintHeld: false,
    editResetEpoch: 0,
  },
  openInFlight: false,
  history: {
    hasMoreCachedBack: false,
    hasOlderCachedPages: false,
    tailLoaded: false,
  },
  timelineRevision: 0,
  targetRevision: 0,
};

type ThreadSessionState = typeof initialState & {
  history: {
    cacheCoverage?: ThreadCacheCoverage;
    /** Complete cache is independent of first-page initialization, but not a room sync gap or newer SDK state. */
    completeCacheProof?: { roomWindow: EventTimeline; replyCount: number };
    /** The oldest segment that proved exhaustion, or null for an empty root without a model. */
    confirmedBackwardStart?: EventTimeline | null;
    failedBackward?: {
      start: EventTimeline | null;
      firstPageLoaded: boolean;
      retryableCursor?: boolean;
    };
  };
};

// Reconnect restores readiness without replaying an opening pin.
const recoverFailedBackwardState = (
  current: ThreadSessionState,
  hasForwardGap: boolean
): ThreadSessionState => ({
  ...current,
  open: {
    ...current.open,
    sdkReady: true,
    latestPending: hasForwardGap ? current.open.latestPending : false,
  },
  history: {
    ...current.history,
    failedBackward: undefined,
    tailLoaded: hasForwardGap ? current.history.tailLoaded : true,
  },
  timelineRevision: current.timelineRevision + 1,
});

const readBackwardStart = (thread: Thread | null | undefined) =>
  thread
    ? getFirstLinkedTimeline(
        thread.getUnfilteredTimelineSet().getLiveTimeline(),
        Direction.Backward
      )
    : null;

const resolveConfirmedBackwardStart = (
  reported: EventTimeline | undefined,
  currentStart: EventTimeline | null,
  previous: EventTimeline | null | undefined
) => (reported === currentStart ? currentStart : previous);

/** State initializes before indexes and viewport consumers; opening installs separately. */
type EventEmitterLike = {
  on?: (...args: never[]) => unknown;
  removeListener?: (...args: never[]) => unknown;
};

const isEmitter = (target: EventEmitterLike | null | undefined): boolean =>
  typeof target?.on === 'function' && typeof target.removeListener === 'function';

type ConfirmedSdkReplyCountCache = {
  thread: Thread;
  timelineRevision: number;
  sdkVersion: number;
  eventsRef: readonly MatrixEvent[] | undefined;
  eventsLength: number;
  rawLength: number;
  pendingCounter: number;
  pendingEvents: MatrixEvent[];
  count: number;
};

/**
 * Memoizes the confirmed SDK reply count across scroll-only re-renders while invalidating
 * on thread/room SDK mutations and pending-to-confirmed local echo status changes.
 */
const useConfirmedSdkThreadReplyCount = ({
  room,
  thread,
  threadId,
  timelineRevision,
  enabled,
}: {
  room: Room | undefined;
  thread: Thread | null | undefined;
  threadId: string | undefined;
  timelineRevision: number;
  enabled: boolean;
}): number | undefined => {
  const sdkVersionRef = useRef(0);
  const cacheRef = useRef<ConfirmedSdkReplyCountCache | undefined>(undefined);
  const enabledRef = useRef(enabled);
  enabledRef.current = enabled;
  const timelineRevisionRef = useRef(timelineRevision);
  timelineRevisionRef.current = timelineRevision;
  const [, bumpRevision] = useReducer((revision: number) => revision + 1, 0);

  const read = (target: Thread | null | undefined): number | undefined => {
    if (!target || typeof target.length !== 'number') return undefined;
    const events = Array.isArray(target.events) ? target.events : undefined;
    const eventsLength = events?.length ?? 0;
    const rawLength = target.length;
    const pendingCounter = pendingThreadReplyCount(target);
    const currentTimelineRevision = timelineRevisionRef.current;
    const cached = cacheRef.current;
    if (
      cached &&
      cached.thread === target &&
      cached.timelineRevision === currentTimelineRevision &&
      cached.sdkVersion === sdkVersionRef.current &&
      cached.eventsRef === events &&
      cached.eventsLength === eventsLength &&
      cached.rawLength === rawLength &&
      cached.pendingCounter === pendingCounter &&
      cached.pendingEvents.every((event) => event.status != null)
    ) {
      return cached.count;
    }
    const snapshot = readConfirmedSdkThreadReplyCount(target);
    if (!snapshot) return undefined;
    cacheRef.current = {
      thread: target,
      timelineRevision: currentTimelineRevision,
      sdkVersion: sdkVersionRef.current,
      eventsRef: events,
      eventsLength,
      rawLength,
      pendingCounter,
      pendingEvents: snapshot.pendingEvents,
      count: snapshot.count,
    };
    return snapshot.count;
  };

  const count = enabled ? read(thread) : undefined;
  const pendingEvents =
    enabled && thread && cacheRef.current?.thread === thread ? cacheRef.current.pendingEvents : [];
  const pendingEventsKey =
    pendingEvents.length === 0
      ? ''
      : pendingEvents.map((event, index) => event.getId() ?? `pending:${index}`).join('|');

  useLayoutEffect(() => {
    if (!threadId) return undefined;
    const invalidate = () => {
      sdkVersionRef.current += 1;
      cacheRef.current = undefined;
      if (enabledRef.current) bumpRevision();
    };
    const onLocalEchoUpdated = (event?: MatrixEvent) => {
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
      ) {
        invalidate();
      }
    };
    const hasThreadEmitter = isEmitter(thread);
    const hasRoomEmitter = isEmitter(room);
    if (hasThreadEmitter && thread) {
      thread.on(ThreadEvent.Update, invalidate);
      thread.on(ThreadEvent.NewReply, invalidate);
    }
    if (hasRoomEmitter && room) {
      room.on(RoomEvent.LocalEchoUpdated, onLocalEchoUpdated);
      room.on(RoomEvent.Redaction, onRedaction);
      room.on(RoomEvent.RedactionCancelled, invalidate);
      room.on(RoomEvent.TimelineReset, invalidate);
      room.on(RoomEvent.Timeline, onTimeline);
    }
    return () => {
      if (hasThreadEmitter && thread) {
        thread.removeListener(ThreadEvent.Update, invalidate);
        thread.removeListener(ThreadEvent.NewReply, invalidate);
      }
      if (hasRoomEmitter && room) {
        room.removeListener(RoomEvent.LocalEchoUpdated, onLocalEchoUpdated);
        room.removeListener(RoomEvent.Redaction, onRedaction);
        room.removeListener(RoomEvent.RedactionCancelled, invalidate);
        room.removeListener(RoomEvent.TimelineReset, invalidate);
        room.removeListener(RoomEvent.Timeline, onTimeline);
      }
    };
  }, [room, thread, threadId]);

  useLayoutEffect(() => {
    if (!pendingEventsKey) return undefined;
    const subscribed = (cacheRef.current?.pendingEvents ?? []).filter((event) =>
      isEmitter(event as unknown as EventEmitterLike)
    );
    if (subscribed.length === 0) return undefined;
    const onStatus = () => {
      sdkVersionRef.current += 1;
      cacheRef.current = undefined;
      if (enabledRef.current) bumpRevision();
    };
    for (const event of subscribed) {
      event.on(MatrixEventEvent.Status, onStatus);
    }
    return () => {
      for (const event of subscribed) {
        event.removeListener(MatrixEventEvent.Status, onStatus);
      }
    };
  }, [pendingEventsKey, thread]);

  return count;
};

export const useThreadSession = (route: ThreadRoute): ThreadSession => {
  const [state, publish] = useState<ThreadSessionState>(initialState);
  const routeRef = useRef(route);
  const lifetime = useRef({ generation: 0, alive: true });
  const runtimeRef = useRef<ThreadOpenRuntime>(undefined);
  if (routeRef.current.roomId !== route.roomId || routeRef.current.threadId !== route.threadId) {
    lifetime.current.generation += 1;
    runtimeRef.current = undefined;
  }
  routeRef.current = route;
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
    let pending: PendingThreadTarget | undefined;
    let pendingCallback: ((success: boolean) => void) | undefined;
    let nextRequestId = 0;
    let editResetEpoch = 0;
    let didStartOpen = false;
    const clearPendingTarget = () => {
      pending = undefined;
      pendingCallback = undefined;
    };
    const targets: ThreadTargetCommands = {
      getPending: () => pending,
      queue: ({ onScroll, ...input }) => {
        pending = { ...input, requestId: ++nextRequestId, attempts: 0 };
        pendingCallback = onScroll;
        publish((current) => ({ ...current, targetRevision: current.targetRevision + 1 }));
      },
      complete: (requestId, success) => {
        if (pending?.requestId !== requestId) return;
        const callback = pendingCallback;
        clearPendingTarget();
        callback?.(success);
      },
      discard: (requestId) => {
        if (pending?.requestId !== requestId) return;
        clearPendingTarget();
      },
      advanceAttempt: (requestId) => {
        if (pending?.requestId !== requestId) return;
        pending = { ...pending, attempts: pending.attempts + 1 };
      },
      wakeRetry: (requestId) => {
        if (pending?.requestId !== requestId) return;
        publish((current) => ({ ...current, targetRevision: current.targetRevision + 1 }));
      },
    };
    const reset = (latestPending = false, firstPaintHeld = false) => {
      editResetEpoch += 1;
      clearPendingTarget();
      publish({
        ...initialState,
        openInFlight: !!runtimeRef.current,
        open: { ...initialState.open, editResetEpoch, latestPending, firstPaintHeld },
      });
    };
    const notifyEventsChanged = () => {
      publish((current) => ({ ...current, timelineRevision: current.timelineRevision + 1 }));
    };
    const refreshLatest: ThreadSessionCommands['refreshLatest'] = async (
      threadId,
      runtime,
      options
    ) => {
      const shouldAbortRefresh = () => {
        const current = routeRef.current;
        if (!lifetime.current.alive || current.roomId !== runtime.room.roomId) return true;
        return options?.allowWhenThreadClosed
          ? !!current.threadId && current.threadId !== threadId
          : current.threadId !== threadId;
      };
      const result = await refreshLatestThreadSlice(
        {
          ...runtime,
          persistThreadEventCache: runtime.beginCacheWrite(),
          shouldAbortRefresh,
        },
        threadId,
        options
      );
      if (!result || shouldAbortRefresh()) return false;
      if (result.events.length > 0) runtime.render.append(threadId, result.events);
      const backwardStart = readBackwardStart(runtime.room.getThread(threadId));
      publish((current) => ({
        ...current,
        timelineRevision: current.timelineRevision + 1,
        history: {
          ...current.history,
          confirmedBackwardStart: resolveConfirmedBackwardStart(
            result.confirmedBackwardStart,
            backwardStart,
            current.history.confirmedBackwardStart
          ),
          hasMoreCachedBack: result.hasMoreCachedBack ?? current.history.hasMoreCachedBack,
          tailLoaded: true,
        },
      }));
      return true;
    };
    const commands: ThreadSessionCommands = {
      captureLease: () => {
        const current = routeRef.current;
        if (!lifetime.current.alive || !runtimeRef.current || !current.threadId) return undefined;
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
      beginManualHistoryRead: () => {
        publish((current) =>
          current.open.latestPending
            ? { ...current, open: { ...current.open, latestPending: false } }
            : current
        );
      },
      commitPage: (lease, page) => {
        if (!commands.isCurrent(lease)) return false;
        const runtime = runtimeRef.current!;
        if (page.kind === 'back-cache') runtime.render.append(lease.threadId, page.events);
        const thread = runtime.room.getThread(lease.threadId);
        const live = thread?.getUnfilteredTimelineSet().getLiveTimeline();
        const backwardStart = live ? getFirstLinkedTimeline(live, Direction.Backward) : null;
        const hasForwardGap =
          page.kind === 'back-network' && !!live?.getPaginationToken(Direction.Forward);
        publish((current) => {
          const next =
            page.kind === 'back-network' && current.history.failedBackward
              ? recoverFailedBackwardState(current, hasForwardGap)
              : { ...current, timelineRevision: current.timelineRevision + 1 };
          return {
            ...next,
            history:
              page.kind === 'front-network'
                ? { ...next.history, tailLoaded: page.tailLoaded }
                : {
                    ...next.history,
                    hasMoreCachedBack: page.hasMoreCachedBack,
                    hasOlderCachedPages:
                      page.kind === 'back-cache'
                        ? page.hasOlderCachedPages
                        : next.history.hasOlderCachedPages,
                    confirmedBackwardStart: resolveConfirmedBackwardStart(
                      page.confirmedBackwardStart,
                      backwardStart,
                      next.history.confirmedBackwardStart
                    ),
                  },
          };
        });
        return true;
      },
      markBackwardExhausted: (lease) => {
        if (!commands.isCurrent(lease)) return;
        const thread = runtimeRef.current?.room.getThread(lease.threadId);
        if (!thread || !hasLoadedFirstThreadPage(thread)) return;
        const backwardStart = readBackwardStart(thread);
        if (backwardStart?.getPaginationToken(Direction.Backward)) return;
        publish((current) => ({
          ...current,
          history: {
            ...current.history,
            hasMoreCachedBack: false,
            hasOlderCachedPages: false,
            confirmedBackwardStart: backwardStart,
          },
        }));
      },
      confirmBackwardRecovery: (thread) => {
        const { threadId } = routeRef.current;
        if (!threadId || runtimeRef.current?.room.getThread(threadId) !== thread) return;
        const live = thread.getUnfilteredTimelineSet().getLiveTimeline();
        const start = getFirstLinkedTimeline(live, Direction.Backward);
        if (typeof start.getPaginationToken(Direction.Backward) !== 'string') return;
        const hasForwardGap = !!live.getPaginationToken(Direction.Forward);
        // The active sync-gap owner calls this only after cursor conversion succeeds.
        publish((current) => {
          const failed = current.history.failedBackward;
          return !failed || failed.start === start
            ? current
            : recoverFailedBackwardState(current, hasForwardGap);
        });
      },
      observeLiveTail: (threadId) => {
        if (routeRef.current.threadId !== threadId) return;
        publish((current) => ({ ...current, history: { ...current.history, tailLoaded: true } }));
      },
      leaveThread: (runtime) => {
        runtimeRef.current = undefined;
        if (!didStartOpen) return;
        didStartOpen = false;
        reset();
        runtime.viewport.resetAfterLeave();
        runtime.render.reset(undefined);
      },
      startOpen: (runtime, deferWork) => {
        const { threadId, eventId } = routeRef.current;
        if (!threadId) return () => undefined;
        runtimeRef.current = runtime;
        didStartOpen = true;
        const { room, mx, render, viewport, debugTraceId } = runtime;
        const shouldScrollToLatestOnOpen = !eventId;
        logTimelineDebug(debugTraceId, 'thread-open-start', { shouldScrollToLatestOnOpen });
        if (isLocalEchoEventId(threadId)) {
          const localRoot = room.findEventById(threadId);
          if (localRoot) render.append(threadId, [localRoot]);
          logTimelineDebug(debugTraceId, 'thread-open-complete', { skipNetworkBootstrap: true });
          logTimelineDebug(debugTraceId, 'thread-open-settled', { current: true });
          return () => logTimelineDebug(debugTraceId, 'thread-open-close');
        }
        countCacheProbe('threadOpens');
        viewport.resetForOpen();
        let mounted = true;
        const isCurrentThreadOpen = () =>
          mounted &&
          lifetime.current.alive &&
          routeRef.current.roomId === room.roomId &&
          routeRef.current.threadId === threadId;
        const pinThreadToBottomOnOpen = () => {
          if (isCurrentThreadOpen()) viewport.requestLatestPin();
        };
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
        const appendOpenRows: typeof render.append = (id, events) => {
          render.append(id, events);
          scheduleWarmContent();
        };
        const threadOpenSeedSession = createThreadOpenSeedSession({
          debugTraceId,
          seed: runtime.seed,
          room,
          roomTimelineSet: room.getUnfilteredTimelineSet(),
          setSupplementalThreadEvents: appendOpenRows,
          shouldScrollToLatestOnOpen,
          threadId,
        });
        // Hold partial first paint until known replies arrive and the shown tail's long texts load.
        const firstPaint = createThreadFirstPaintGate({
          held: shouldScrollToLatestOnOpen && threadOpenSeedSession.hasGap(),
          mx,
          readTail: () => getTailLongTextSources(readRows(), readTimelineSet()),
          onRelease: () => {
            if (!isCurrentThreadOpen()) return;
            publish((current) => ({
              ...current,
              open: { ...current.open, firstPaintHeld: false },
            }));
            scheduleWarmContent();
          },
        });
        const resetForOpen = () => {
          reset(shouldScrollToLatestOnOpen, firstPaint.held);
          render.reset(threadId);
        };
        // The paint hold is urgent: partial cached/SDK rows must not flash. Other opening
        // state is not part of the click and can render without blocking the slide.
        if (firstPaint.held) resetForOpen();
        else startTransition(resetForOpen);
        const persistThreadEventCache = runtime.beginCacheWrite();
        const readOpenBackwardStart = () => readBackwardStart(room.getThread(threadId));
        // The first SDK page can rebuild a thread segment without changing the room's sync window.
        const cacheRoomWindow = room.getLiveTimeline();
        let cacheResult: Awaited<ReturnType<typeof runThreadOpenCacheFirst>> | undefined;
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
        const cacheCompleteForWindow = () =>
          cacheComplete && cacheRoomWindow === room.getLiveTimeline() && cacheCoversThreadLength();
        let hydratedPage: HydratedThreadCachePage | undefined;
        let sdkBackwardStart: EventTimeline | null | undefined;
        const missingKnownReplies = () =>
          threadSeedHasGap(room, threadId, readRows(), hydratedPage?.cacheCoverage);
        let cacheChangedRows = false;
        const startCache = () =>
          runThreadOpenCacheFirst({
            debugTraceId,
            room,
            threadId,
            shouldScrollToLatestOnOpen,
            threadOpenSeedSession,
            isCurrentThreadOpen,
            pinThreadToBottomOnOpen: () => {
              if (!liveProgressed) pinThreadToBottomOnOpen();
            },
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
              if (!page || !isCurrentThreadOpen()) return undefined;
              hydratedPage = page;
              if (page.hydratedEvents?.length) {
                appendOpenRows(expectedThreadId, page.hydratedEvents);
                cacheChangedRows = true;
              }
              return page;
            },
            onCacheHydrated: (complete) => {
              cacheReplyCount = hydratedPage?.hydratedEvents
                ? (buildThreadReplyCountMap(hydratedPage.hydratedEvents).get(threadId) ?? 0)
                : 0;
              cacheComplete = complete;
              const coverage = hydratedPage?.cacheCoverage;
              const hasOlderCachedPages = hydratedPage ? hydratedPage.hasMoreBefore : false;
              const hasMoreCachedBack = !!coverage && hasThreadCacheBackwardGap(coverage);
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
              publish((current) => {
                const openBackwardStart = readOpenBackwardStart();
                const hasOpenBackwardCursor =
                  typeof openBackwardStart?.getPaginationToken(Direction.Backward) === 'string';
                const boundaryAlreadyConfirmed =
                  !hasOpenBackwardCursor &&
                  (current.history.confirmedBackwardStart === null ||
                    current.history.confirmedBackwardStart === openBackwardStart);
                const clearsCachedBack =
                  completeForWindow && !(liveProgressed && hasOpenBackwardCursor);
                return {
                  ...current,
                  timelineRevision: current.timelineRevision + Number(reviseTimeline),
                  open: {
                    ...current.open,
                    initialCacheHydrated: true,
                    latestPending: cacheHasTail ? false : current.open.latestPending,
                  },
                  history: {
                    ...current.history,
                    cacheCoverage: coverage,
                    failedBackward: clearsCachedBack ? undefined : current.history.failedBackward,
                    hasOlderCachedPages,
                    tailLoaded: current.history.tailLoaded || cacheHasTail,
                    completeCacheProof: confirmed
                      ? { roomWindow: cacheRoomWindow, replyCount: cacheReplyCount }
                      : undefined,
                    hasMoreCachedBack:
                      !clearsCachedBack &&
                      !boundaryAlreadyConfirmed &&
                      (current.history.hasMoreCachedBack || hasMoreCachedBack),
                  },
                };
              });
            },
          }).then((result) => {
            cacheResult = result;
            if (cacheCompleteForWindow()) firstPaint.ready();
          });

        // Storage can stall independently of the homeserver. Start server loading now;
        // only a cache result already available at the join may guide pagination.
        const load = async () => {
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
              pinThreadToBottomOnOpen,
              onThreadLoadError: runtime.onThreadLoadError,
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
                  publish((current) => ({
                    ...current,
                    history: { ...current.history, failedBackward },
                  }));
                } else if (observation.kind === 'root-ready') {
                  const start = observation.empty ? readOpenBackwardStart() : undefined;
                  sdkBackwardStart = start;
                  publish((current) => ({
                    ...current,
                    open: { ...current.open, sdkReady: true },
                    history: {
                      ...current.history,
                      tailLoaded: true,
                      confirmedBackwardStart:
                        start !== undefined ? start : current.history.confirmedBackwardStart,
                    },
                    timelineRevision: current.timelineRevision + 1,
                  }));
                } else {
                  const start = observation.confirmedBackwardStart;
                  if (start !== undefined) sdkBackwardStart = start;
                  const complete = cacheCompleteForWindow();
                  publish((current) => ({
                    ...current,
                    history: {
                      ...current.history,
                      hasMoreCachedBack: !complete && observation.hasMoreCachedBack,
                      confirmedBackwardStart:
                        start !== undefined ? start : current.history.confirmedBackwardStart,
                    },
                  }));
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
            const cachedPage =
              cacheResult?.shouldContinue === false && !cacheCompleteForWindow()
                ? undefined
                : cacheResult?.hydratedCachedPage;
            const thread = room.getThread(threadId);
            const liveTimeline = thread?.getUnfilteredTimelineSet().getLiveTimeline();
            const firstTimeline = liveTimeline
              ? getFirstLinkedTimeline(liveTimeline, Direction.Backward)
              : undefined;
            const threadEvents = thread ? getThreadTimelineEvents(thread) : [];
            const cacheOnly = cacheResult?.shouldContinue === false && cachedPage !== undefined;
            if (cacheOnly && cachedPage.cacheCoverage.relationSnapshotComplete) {
              firstTimeline?.setPaginationToken(null, Direction.Backward);
            } else {
              // A complete cache page reaching past the SDK's loaded replies proves the start.
              reconcileCachedThreadBackwardToken({
                earliestCachedEvent: cachedPage?.events[0],
                backwardToken: cachedPage?.cacheCoverage.backwardToken,
                firstThreadTimeline: firstTimeline,
                threadEvents,
                threadId,
              });
            }
            if (cacheOnly) {
              const keptSdkCursor =
                typeof firstTimeline?.getPaginationToken(Direction.Backward) === 'string';
              publish((current) => ({
                ...current,
                open: { ...current.open, sdkReady: true },
                history: keptSdkCursor
                  ? { ...current.history, hasMoreCachedBack: true }
                  : current.history,
                timelineRevision: current.timelineRevision + 1,
              }));
              return;
            }
            const hasForwardGap = !!liveTimeline?.getPaginationToken(Direction.Forward);
            // Older history can still be loading when the SDK's live tail is ready to read.
            publish((current) => ({
              ...current,
              open: {
                ...current.open,
                sdkReady: true,
                latestPending:
                  shouldScrollToLatestOnOpen && !hasForwardGap ? false : current.open.latestPending,
              },
              history: hasForwardGap ? current.history : { ...current.history, tailLoaded: true },
              timelineRevision: current.timelineRevision + 1,
            }));
            if (shouldScrollToLatestOnOpen) {
              if (!hasForwardGap) pinThreadToBottomOnOpen();
              await refreshLatest(threadId, {
                ...runtime,
                render: { ...render, append: appendOpenRows },
                beginCacheWrite: () => persistThreadEventCache,
              });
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
            if (shouldScrollToLatestOnOpen && hasForwardGap) pinThreadToBottomOnOpen();
            if (eventId && eventId !== threadId) {
              await runThreadOpenTargetEvent({
                eventId,
                notifyEventsChanged,
                isCurrentThreadOpen,
                mx,
                room,
                targets,
                shouldScrollToLatestOnOpen,
                threadId,
              });
            }
          } finally {
            logTimelineDebug(debugTraceId, 'thread-open-settled', {
              current: isCurrentThreadOpen(),
            });
            if (isCurrentThreadOpen()) {
              publish((current) => ({ ...current, openInFlight: false }));
              commands.beginManualHistoryRead();
            }
          }
        };
        const startWork = () => {
          if (!isCurrentThreadOpen()) return;
          threadOpenSeedSession.startUntargetedSeedPrewarmWait(isCurrentThreadOpen);
          if (!shouldScrollToLatestOnOpen) threadOpenSeedSession.applyInitialRoomThreadSeed();
          void startCache().catch(() =>
            logTimelineDebug(debugTraceId, 'thread-cache-hydrate-error')
          );
          void load().catch(() => logTimelineDebug(debugTraceId, 'thread-open-error'));
        };
        // React can start the open effect inside the native click, and Chromium
        // keeps its event priority through microtasks. Start work after the slide's first frame.
        const cancelWork = deferWork ? afterNextPaint(startWork) : undefined;
        if (!cancelWork) startWork();
        return () => {
          logTimelineDebug(debugTraceId, 'thread-open-close');
          mounted = false;
          cancelWork?.();
          warmup.cancel();
          firstPaint.cancel();
          threadOpenSeedSession.cleanup();
        };
      },
    };
    return { commands, targets };
  });
  const {
    openInFlight,
    history: { confirmedBackwardStart, completeCacheProof, failedBackward, ...history },
    ...rest
  } = state;
  const thread = route.threadId ? runtimeRef.current?.room.getThread(route.threadId) : undefined;
  const backwardStart = readBackwardStart(thread);
  const loadError = !!failedBackward;
  useLayoutEffect(() => {
    if (!thread || !failedBackward || failedBackward.firstPageLoaded) return undefined;
    let active = true;
    const acceptFirstPage = () => {
      if (!hasLoadedFirstThreadPage(thread)) return;
      const accept = () => {
        if (!active || !hasLoadedFirstThreadPage(thread)) return;
        const live = thread.getUnfilteredTimelineSet().getLiveTimeline();
        const hasForwardGap = !!live.getPaginationToken(Direction.Forward);
        const start = getFirstLinkedTimeline(live, Direction.Backward);
        const hasCursor = typeof start.getPaginationToken(Direction.Backward) === 'string';
        publish((current) => {
          if (current.history.failedBackward !== failedBackward) return current;
          const recovered = recoverFailedBackwardState(current, hasForwardGap);
          return {
            ...recovered,
            history: {
              ...recovered.history,
              confirmedBackwardStart: hasCursor ? undefined : start,
              hasMoreCachedBack: hasCursor,
            },
          };
        });
      };
      // Initialization proves a first page, but cannot bless an unconverted sync cursor.
      const pending = flushThreadSyncGap(thread, () => active);
      if (pending) void pending.then(accept, () => undefined);
      else accept();
    };
    thread.on(ThreadEvent.Update, acceptFirstPage);
    acceptFirstPage();
    return () => {
      active = false;
      thread.removeListener(ThreadEvent.Update, acceptFirstPage);
    };
  }, [failedBackward, thread]);
  const hasSdkBackwardCursor =
    typeof backwardStart?.getPaginationToken(Direction.Backward) === 'string';
  // Bind a confirmed no-model open to its first observed SDK window (or reopen if it has a cursor).
  useLayoutEffect(() => {
    if (confirmedBackwardStart !== null || !backwardStart) return;
    publish((current) =>
      current.history.confirmedBackwardStart === null
        ? {
            ...current,
            history: {
              ...current.history,
              confirmedBackwardStart: hasSdkBackwardCursor ? undefined : backwardStart,
            },
          }
        : current
    );
  }, [backwardStart, confirmedBackwardStart, hasSdkBackwardCursor]);
  const retryableLoadError =
    !!failedBackward?.retryableCursor &&
    failedBackward.start === backwardStart &&
    hasSdkBackwardCursor;
  const room = runtimeRef.current?.room;
  const hasMatchingCompleteCache =
    !!completeCacheProof && completeCacheProof.roomWindow === room?.getLiveTimeline();
  const confirmedByBoundary =
    !hasSdkBackwardCursor &&
    (confirmedBackwardStart === null || confirmedBackwardStart === backwardStart);
  const needsConfirmedSdkReplyCount =
    !hasSdkBackwardCursor && !confirmedByBoundary && (hasMatchingCompleteCache || !loadError);
  const confirmedSdkReplyCount = useConfirmedSdkThreadReplyCount({
    room,
    thread,
    threadId: route.threadId,
    timelineRevision: rest.timelineRevision,
    enabled: needsConfirmedSdkReplyCount,
  });
  const completeCacheValid =
    !hasSdkBackwardCursor &&
    hasMatchingCompleteCache &&
    (confirmedSdkReplyCount === undefined ||
      completeCacheProof.replyCount >= confirmedSdkReplyCount);
  const backwardBoundaryConfirmed = confirmedByBoundary || completeCacheValid;
  return {
    snapshot: {
      ...rest,
      open: { ...rest.open, loadError },
      route,
      history: {
        ...history,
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
    ...operations,
  };
};
