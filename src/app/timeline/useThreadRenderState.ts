import { countLoadedThreadReplies } from '../event-store/threads/threadUtils';
import {
  MutableRefObject,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
} from 'react';
import {
  ClientEvent,
  EventStatus,
  EventTimelineSet,
  MatrixEvent,
  MatrixEventEvent,
  RelationType,
  Room,
  RoomEvent,
  type RoomEventHandlerMap,
  Thread,
} from 'matrix-js-sdk';
import {
  aggregateCachedRelationEvents,
  hydrateCachedEvents,
} from '../event-store/cache/eventCacheEditUtils';
import { removeAggregatedReactionByEventId } from '../event-store/engine/redactionCacheLifecycle';
import { useThreadEventRefresh } from '../event-store/threads/useThreadEventRefresh';
import type { AppendThreadEvents } from '../event-store/threads/types';
import {
  buildResolveConfirmedEventId,
  getThreadInitialRenderMode,
  mergeThreadRenderEvents,
  ThreadInitialRenderMode,
} from '../event-store/threads/threadRenderUtils';
import {
  eventBelongsToThread,
  isVisibleThreadReplyEvent,
} from '../event-store/threads/threadUtils';
import { logTimelineDebug } from '../diagnostics/timelineDebug';
import { isLocalEchoEventId } from '../event-store/threads/threadRouteUtils';
import { getPendingThreadEvents } from '../event-store/cache/pendingThreadEvents';
import { getThreadTimelineEvents } from '../event-store/timeline/linkedTimelines';
import { isRowlessTimelineEvent } from '../event-store/timeline/timelineRowTypes';
import { useLatestRef } from '../lib/hooks/useLatestRef';
import { afterNextPaint } from '../lib/nextPaint';
import { useAgentTrustVersion } from '../matrix/hooks/useAgentTrustVersion';
import { isSilentScheduledEvent } from '../matrix/protocol/silentScheduleRun';
import { isThreadLinkMarker } from '../matrix/protocol/threadLinks';
import { isThreadSummaryEvent } from '../matrix/protocol/threadSummary';
import { getUnreadThreadReply } from '../event-store/threads/roomThreadList';
import { pauseBackgroundDecryption, prioritizeDecryption } from '../matrix/client/decryptionQueue';
import { isFirstDecryptionPending } from '../matrix/decryptionWaits';
import { SCREEN_REPLIES, THREAD_FIRST_PAINT_CAP_MS } from '../threads/open/threadOpenFirstPaint';
import { useViewScopedState } from './roomTimelineViewScope';
import { projectThreadSilentRuns, useThreadSilentRuns } from './useThreadSilentRuns';

type UseThreadRenderStateOpts = {
  room: Room;
  roomTimelineSet: EventTimelineSet;
  threadTimelineSet?: EventTimelineSet;
  threadId: string;
  thread: Thread | null;
  threadInitialCacheHydrated: boolean;
  threadInitialSdkLoaded?: boolean;
  /** The open holds its first paint (`firstPaintHeld`): no rows yet, the loading state shows. */
  threadFirstPaintHeld?: boolean;
  decryptOpenKey?: string;
  timelineRevision?: number;
  detachedTarget?: MatrixEvent;
  debugTraceId?: string;
  /** A fork's parent messages up to its fork point (`useThreadForkPrefix`), shown before its own. */
  prefixEvents?: MatrixEvent[];
  /** A fork draft's fork point: the rows end there when it is one of the thread's own events. */
  forkAt?: string;
  ignoredUsersSet?: ReadonlySet<string>;
  showHiddenEvents?: boolean;
  keepIds?: ReadonlySet<string>;
};

type ThreadRelationState = {
  threadId?: string;
  relationEventIds: Set<string>;
};

type ThreadFallbackState = {
  threadId?: string;
  events: MatrixEvent[];
};

const EMPTY_THREAD_EVENTS: MatrixEvent[] = [];
const HELD_PROJECTION: ReturnType<typeof buildThreadEvents> = {
  events: EMPTY_THREAD_EVENTS,
  ownEvents: EMPTY_THREAD_EVENTS,
  ownRows: EMPTY_THREAD_EVENTS,
  prefixLength: 0,
  forkPointIndex: undefined,
  ownIndexMap: new Map(),
  initialRenderMode: 'loading',
};
const NO_IGNORED_USERS = new Set<string>();

/** The hold counts timer ticks, so time in which the page is too busy to decrypt is not lost. */
const HOLD_TICKS = 12;

/**
 * Whether the newest rows of an open still wait for their first decryption, which goes first.
 * Meanwhile `openHeld` can hold the first paint for reasons of its own. Rows that painted stay.
 */
const useTailHold = (
  key: string,
  room: Room,
  thread: Thread | null,
  events: MatrixEvent[],
  openHeld: boolean
) => {
  const [gate] = useViewScopedState(key, () => ({ ticks: HOLD_TICKS, painted: false }));
  const [, refresh] = useReducer((n: number) => n + 1, 0);
  const holds =
    !!key &&
    gate.ticks > 0 &&
    (openHeld || !gate.painted) &&
    !!room.hasEncryptionStateEvent?.() &&
    !!room.client.getCrypto?.();
  const tail = holds
    ? events.filter((event) => !isRowlessTimelineEvent(event)).slice(-SCREEN_REPLIES)
    : EMPTY_THREAD_EVENTS;
  const pending = tail
    .flatMap((row) => [row, row.replacingEvent()])
    .filter((event): event is MatrixEvent => !!event && isFirstDecryptionPending(event));
  const viewer = pending.length ? room.client.getUserId?.() : undefined;
  const unread = thread && viewer ? getUnreadThreadReply(thread, viewer) : undefined;
  // A title notice after the unread reply does not make that reply an older one.
  const newest = tail.findLast((row) => !isThreadSummaryEvent(row));
  const held = pending.length > 0 && !(unread && newest && unread.getTs() < newest.getTs());
  useLayoutEffect(() => {
    // The open can take back the rows of this commit before they paint.
    gate.painted = !held && !openHeld && events.length > 0;
    if (!held) return undefined;
    const check = () => {
      if (!pending.some(isFirstDecryptionPending)) refresh();
    };
    pending.forEach((event) => {
      prioritizeDecryption(event);
      event.on(MatrixEventEvent.Decrypted, check);
      if (event.shouldAttemptDecryption())
        void room.client.decryptEventIfNeeded(event).catch(() => undefined);
    });
    check();
    return () => {
      pending.forEach((event) => event.removeListener(MatrixEventEvent.Decrypted, check));
    };
  });
  const waiting = holds && (held || openHeld);
  // Older messages decrypt once these rows have painted.
  useLayoutEffect(() => {
    if (!waiting) return undefined;
    const resume = pauseBackgroundDecryption();
    return () => void afterNextPaint(resume);
  }, [waiting]);
  useEffect(() => {
    if (!held) return undefined;
    const timer = setInterval(() => {
      gate.ticks -= 1;
      if (gate.ticks <= 0) refresh();
    }, THREAD_FIRST_PAINT_CAP_MS / HOLD_TICKS);
    return () => clearInterval(timer);
  }, [held, gate]);
  return held;
};

// SDK timelines can seed quiet references that look like missing-key messages.
// Keep them out of ordinary rows; the separate audit projection still adds silent runs.
const isThreadRowSideband = (event: MatrixEvent, room: Room | undefined) =>
  isThreadLinkMarker(event) || isSilentScheduledEvent(event, room);

const indexEvents = (events: MatrixEvent[], indexes = new Map<string, number>()) => {
  events.forEach((event, index) => {
    const id = event.getId();
    if (id) indexes.set(id, index);
  });
  return indexes;
};

/**
 * The thread's rows: the root, the SDK thread's events, the supplemental ones and the local echoes,
 * in thread order. A fork's prefix goes before them once the thread has rows of its own; `ownEvents`
 * leaves it out. In a fork draft the rows end at the fork point (`forkPointIndex`), while
 * `ownEvents` keeps the whole thread.
 */
const buildThreadEvents = ({
  room,
  threadId,
  thread,
  sdkEvents = thread ? getThreadTimelineEvents(thread) : EMPTY_THREAD_EVENTS,
  fallbackEvents,
  detachedTarget,
  prefixEvents,
  forkAt,
  threadInitialCacheHydrated,
  threadInitialSdkLoaded = false,
}: {
  room: Room;
  threadId: string;
  thread: Thread | null;
  sdkEvents?: MatrixEvent[];
  fallbackEvents: MatrixEvent[];
  detachedTarget?: MatrixEvent;
  prefixEvents: MatrixEvent[];
  forkAt: string | undefined;
  threadInitialCacheHydrated: boolean;
  threadInitialSdkLoaded: boolean;
}): {
  events: MatrixEvent[];
  ownEvents: MatrixEvent[];
  ownRows: MatrixEvent[];
  forkPointIndex: number | undefined;
  prefixLength: number;
  ownIndexMap: Map<string, number>;
  initialRenderMode: ThreadInitialRenderMode;
} => {
  const collectedEvents: MatrixEvent[] = [];
  const initializationComplete =
    threadInitialCacheHydrated || threadInitialSdkLoaded || isLocalEchoEventId(threadId);

  const addThreadEvent = (mEvent?: MatrixEvent | null, requireThreadMatch = true) => {
    if (!mEvent || isThreadRowSideband(mEvent, room)) return;
    const eventId = mEvent.getId();
    if (!eventId) return;
    if (requireThreadMatch && eventId !== threadId && !eventBelongsToThread(mEvent, threadId))
      return;
    collectedEvents.push(mEvent);
  };

  if (sdkEvents.length > 0 || initializationComplete) {
    const threadModelReady = !!thread;
    addThreadEvent(thread?.rootEvent ?? room.findEventById(threadId), !threadModelReady);
    if (threadModelReady) {
      sdkEvents.forEach((mEvent) => addThreadEvent(mEvent, false));
    }
  }

  if (fallbackEvents.length > 0) {
    fallbackEvents.forEach((mEvent) => addThreadEvent(mEvent, false));
  }

  getPendingThreadEvents(room, threadId).forEach((event) => addThreadEvent(event));

  const resolveConfirmedId = buildResolveConfirmedEventId(room, collectedEvents);
  const ownEvents = mergeThreadRenderEvents([], collectedEvents, resolveConfirmedId, threadId);
  // A verified off-timeline permalink has no bearing on history coverage or read state.
  const ownRows =
    detachedTarget && !ownEvents.some((event) => event.getId() === detachedTarget.getId())
      ? mergeThreadRenderEvents(ownEvents, [detachedTarget], resolveConfirmedId, threadId)
      : ownEvents;
  // Keep parent prefix segments in their resolved order before the thread's own events so clock
  // skew across homeservers never interleaves child messages ahead of parent prefix rows.
  const ownIds = new Set(ownRows.map((mEvent) => mEvent.getId()).filter(Boolean));
  const prefixIds = new Set<string>();
  const prefix: MatrixEvent[] = [];
  if (ownRows.length > 0) {
    for (const mEvent of prefixEvents) {
      const roomId = mEvent.getRoomId();
      const owner =
        roomId && roomId !== room.roomId ? (room.client?.getRoom?.(roomId) ?? undefined) : room;
      if (isThreadRowSideband(mEvent, owner)) continue;
      const eventId = mEvent.getId();
      if (!eventId || ownIds.has(eventId) || prefixIds.has(eventId)) continue;
      prefixIds.add(eventId);
      prefix.push(mEvent);
    }
  }
  // A fork draft shows the thread up to its fork point, one of its own events, and nothing after.
  const ownCut =
    forkAt === undefined ? -1 : ownEvents.findIndex((mEvent) => mEvent.getId() === forkAt);
  const forkPointIndex = ownCut === -1 ? undefined : prefix.length + ownCut;
  const visibleOwnEvents = ownCut === -1 ? ownRows : ownRows.slice(0, ownCut + 1);
  const events = prefix.length === 0 ? visibleOwnEvents : [...prefix, ...visibleOwnEvents];

  return {
    events,
    ownEvents,
    ownRows,
    forkPointIndex,
    prefixLength: prefix.length,
    ownIndexMap: indexEvents(ownCut === -1 ? ownEvents : visibleOwnEvents),
    initialRenderMode: getThreadInitialRenderMode({
      initializationComplete,
      availableEventCount: ownRows.length,
    }),
  };
};

export const useThreadRenderState = ({
  room,
  roomTimelineSet,
  threadTimelineSet,
  threadId,
  thread,
  threadInitialCacheHydrated,
  threadInitialSdkLoaded = false,
  threadFirstPaintHeld = false,
  decryptOpenKey = '',
  timelineRevision = 0,
  detachedTarget,
  debugTraceId,
  prefixEvents = EMPTY_THREAD_EVENTS,
  forkAt,
  ignoredUsersSet = NO_IGNORED_USERS,
  showHiddenEvents = false,
  keepIds,
}: UseThreadRenderStateOpts): {
  threadEventIndexMapRef: MutableRefObject<Map<string, number>>;
  /** Visible own history, indexed without the fork prefix or display-only rows. */
  ownThreadEventIndexMapRef: MutableRefObject<Map<string, number>>;
  threadEventIndexMap: Map<string, number>;
  silentRuns?: ReturnType<typeof projectThreadSilentRuns>['view'];
  /** The rows: a fork's prefix, then the thread's own events. */
  threadEvents: MatrixEvent[];
  /** The thread's own events, without a fork's prefix: what it reads, counts and loads. */
  ownThreadEvents: MatrixEvent[];
  loadedReplyCount: number;
  /** Own rows for UI plans, including the permalink when not yet in history. */
  ownThreadRows: MatrixEvent[];
  /** In a fork draft, the row of its fork point, the last of `threadEvents`. */
  forkPointIndex: number | undefined;
  threadInitialRenderMode: ThreadInitialRenderMode;
  setSupplementalThreadEvents: AppendThreadEvents;
  resetThreadRenderState: (nextThreadId: string) => void;
  /** The thread's rows as they show once nothing holds them, read now (no render needed). */
  getThreadRenderEvents: (expectedThreadId: string) => MatrixEvent[];
} => {
  const threadEventIndexMapRef = useRef<Map<string, number>>(new Map());
  const ownThreadEventIndexMapRef = useRef<Map<string, number>>(new Map());
  const openThreadIdRef = useLatestRef(threadId);
  const threadSupplementalRelationIdsRef = useRef<ThreadRelationState>({
    threadId: undefined,
    relationEventIds: new Set(),
  });
  const fallbackThreadEventsRef = useRef<ThreadFallbackState>({
    threadId: undefined,
    events: [],
  });
  const [fallbackThreadEventsState, setFallbackThreadEventsState] = useState<ThreadFallbackState>({
    threadId: undefined,
    events: [],
  });
  const [threadEventRefreshTick, setThreadEventRefreshTick] = useState(0);
  const refreshThreadEvents = useCallback(() => {
    setThreadEventRefreshTick((tick) => tick + 1);
  }, []);

  const setSupplementalThreadEvents = useCallback<AppendThreadEvents>(
    (expectedThreadId, events, adopt) => {
      const ownEvents = events.filter((mEvent) => {
        if (mEvent.getId() === expectedThreadId) return true;
        const relation = mEvent.getRelation();
        const relationRootId =
          relation?.rel_type === RelationType.Thread ? relation.event_id : undefined;
        const threadRootId = mEvent.threadRootId;
        return (
          (!relationRootId || relationRootId === expectedThreadId) &&
          (!threadRootId || threadRootId === expectedThreadId)
        );
      });
      if (events.length && !ownEvents.length) return;

      const fallbackState = fallbackThreadEventsRef.current;
      const currentEvents = fallbackState.threadId === expectedThreadId ? fallbackState.events : [];
      const cancelledEvents = ownEvents.filter((mEvent) => mEvent.status === EventStatus.CANCELLED);
      const cancelledEventIds = new Set(
        cancelledEvents
          .map((mEvent) => mEvent.getId())
          .filter((eventId): eventId is string => !!eventId)
      );
      const retainedCurrentEvents = currentEvents.filter(
        (candidate) =>
          !cancelledEvents.includes(candidate) &&
          (!candidate.getId() || !cancelledEventIds.has(candidate.getId()!))
      );
      const activeEvents = ownEvents.filter((mEvent) => mEvent.status !== EventStatus.CANCELLED);
      const resolveConfirmedId = buildResolveConfirmedEventId(room, [
        ...retainedCurrentEvents,
        ...activeEvents,
      ]);
      const mergedEvents = mergeThreadRenderEvents(
        retainedCurrentEvents,
        activeEvents,
        resolveConfirmedId,
        expectedThreadId
      );

      if (adopt) mergedEvents.forEach(adopt);

      const redactedRelationTargets = hydrateCachedEvents({
        room,
        events: mergedEvents,
      });

      const relationState = threadSupplementalRelationIdsRef.current;
      if (relationState.threadId !== expectedThreadId) {
        relationState.threadId = expectedThreadId;
        relationState.relationEventIds = new Set();
      }
      aggregateCachedRelationEvents(
        activeEvents,
        [threadTimelineSet, roomTimelineSet],
        relationState.relationEventIds,
        redactedRelationTargets
      );

      // ISSUE-207 P1.2 (finding F6): homeservers can serve stale un-pruned
      // copies of redacted reactions for a while after the redaction
      // (observed on Tuwunel /relations and /messages), and the SDK's own
      // timeline ingestion aggregates them outside our pipelines. Scrub
      // aggregations by event id for every target our merged set knows is
      // redacted — instance-agnostic, so both SDK copies and cache clones go.
      const redactionTargetIds = Array.from(
        new Set([
          ...mergedEvents
            .filter((mEvent) => mEvent.isRedaction())
            .map((mEvent) => mEvent.getAssociatedId())
            .filter((eventId): eventId is string => !!eventId),
        ])
      );
      if (redactionTargetIds.length > 0) {
        const candidateParentIds = mergedEvents
          .map((mEvent) => mEvent.getId())
          .filter((eventId): eventId is string => !!eventId);
        redactionTargetIds.forEach((redactedEventId) => {
          removeAggregatedReactionByEventId({
            timelineSets: [threadTimelineSet, roomTimelineSet],
            candidateParentIds,
            redactedEventId,
          });
        });
      }

      const nextFallbackState = {
        threadId: expectedThreadId,
        events: mergedEvents,
      };
      fallbackThreadEventsRef.current = nextFallbackState;
      setFallbackThreadEventsState(nextFallbackState);
    },
    [room, roomTimelineSet, threadTimelineSet]
  );

  const getThreadRenderEvents = useCallback(
    (expectedThreadId: string) => {
      const fallback = fallbackThreadEventsRef.current;
      if (openThreadIdRef.current !== expectedThreadId) return EMPTY_THREAD_EVENTS;
      // The SDK thread as it is now: the open's bootstrap can make it between two renders.
      return buildThreadEvents({
        room,
        threadId: expectedThreadId,
        thread: room.getThread(expectedThreadId),
        fallbackEvents: fallback.threadId === expectedThreadId ? fallback.events : [],
        prefixEvents: EMPTY_THREAD_EVENTS,
        forkAt: undefined,
        threadInitialCacheHydrated: true,
        threadInitialSdkLoaded: true,
      }).ownEvents;
    },
    [openThreadIdRef, room]
  );

  const resetThreadRenderState = useCallback((nextThreadId: string) => {
    if (
      !fallbackThreadEventsRef.current.events.length &&
      !threadSupplementalRelationIdsRef.current.relationEventIds.size
    )
      return;
    threadEventIndexMapRef.current = new Map();
    ownThreadEventIndexMapRef.current = new Map();
    threadSupplementalRelationIdsRef.current = {
      threadId: nextThreadId,
      relationEventIds: new Set(),
    };
    const nextFallbackState = {
      threadId: nextThreadId,
      events: [],
    };
    fallbackThreadEventsRef.current = nextFallbackState;
    setFallbackThreadEventsState(nextFallbackState);
  }, []);

  useEffect(() => {
    const handleLocalEcho: RoomEventHandlerMap[RoomEvent.LocalEchoUpdated] = (
      mEvent,
      eventRoom
    ) => {
      if (eventRoom.roomId !== room.roomId) return;
      if (mEvent.getRelation()?.rel_type !== RelationType.Thread) return;
      if (!eventBelongsToThread(mEvent, threadId)) return;

      // The SDK waits for its background thread-metadata request before it
      // emits Thread.NewReply. Render the room's direct local echo immediately
      // so a slow root request cannot hide a newly sent first reply. The
      // supplemental sink also removes this event if cancellation arrives.
      setSupplementalThreadEvents(threadId, [mEvent]);
    };

    room.on(RoomEvent.LocalEchoUpdated, handleLocalEcho);
    return () => {
      room.removeListener(RoomEvent.LocalEchoUpdated, handleLocalEcho);
    };
  }, [room, setSupplementalThreadEvents, threadId]);

  useEffect(() => {
    // The SDK cannot authorize redactions for replies only the cache holds.
    const handleRedaction = (mEvent: MatrixEvent) => {
      if (!mEvent.isRedaction() || mEvent.getRoomId() !== room.roomId) return;
      const targetId = mEvent.getAssociatedId();
      const sender = mEvent.getSender();
      const fallback = fallbackThreadEventsRef.current;
      if (!targetId || !sender || fallback.threadId !== threadId || room.findEventById(targetId))
        return;
      const row = fallback.events.find((row) => row.getId() === targetId);
      if (row && room.currentState.maySendRedactionForEvent(row, sender)) {
        // The cache write announces this deletion; the rendered copy must not lower the count again.
        room.reEmitter.stopReEmitting(row, [MatrixEventEvent.BeforeRedaction]);
        setSupplementalThreadEvents(threadId, [mEvent]);
      }
    };
    const mx = room.client;
    mx.on(ClientEvent.Event, handleRedaction);
    return () => {
      mx.removeListener(ClientEvent.Event, handleRedaction);
    };
  }, [room, setSupplementalThreadEvents, threadId]);

  const fallbackEvents =
    fallbackThreadEventsState.threadId === threadId
      ? fallbackThreadEventsState.events
      : EMPTY_THREAD_EVENTS;

  const sdkEvents = useMemo(() => {
    void threadEventRefreshTick;
    void timelineRevision;
    return thread ? getThreadTimelineEvents(thread) : EMPTY_THREAD_EVENTS;
  }, [thread, threadEventRefreshTick, timelineRevision]);
  const loadedReplyCount = useMemo(
    () => countLoadedThreadReplies(threadId, fallbackEvents, sdkEvents),
    [fallbackEvents, sdkEvents, threadId]
  );
  const sdkEventsRef = useLatestRef(sdkEvents);
  useEffect(() => {
    if (!thread) return undefined;
    // Thread.Update waits for metadata requests; timeline insertion/reset does not.
    thread.on(RoomEvent.Timeline, refreshThreadEvents);
    thread.on(RoomEvent.TimelineReset, refreshThreadEvents);
    const rendered = sdkEventsRef.current;
    const latest = getThreadTimelineEvents(thread);
    if (
      latest.length !== rendered.length ||
      latest.some((event, index) => event !== rendered[index])
    ) {
      refreshThreadEvents();
    }
    return () => {
      thread.removeListener(RoomEvent.Timeline, refreshThreadEvents);
      thread.removeListener(RoomEvent.TimelineReset, refreshThreadEvents);
    };
  }, [thread, refreshThreadEvents, sdkEventsRef]);

  const trustVersion = useAgentTrustVersion(); // A silent wake can belong to a fork's parent room.
  // Live redaction mutates the SDK event in place, so check visibility before memoizing the rows.
  const targetRow =
    !forkAt && detachedTarget && isVisibleThreadReplyEvent(detachedTarget, room)
      ? detachedTarget
      : undefined;
  const projection = useMemo(() => {
    void trustVersion;
    return buildThreadEvents({
      room,
      threadId,
      thread,
      sdkEvents,
      fallbackEvents,
      detachedTarget: targetRow,
      prefixEvents,
      forkAt,
      threadInitialCacheHydrated,
      threadInitialSdkLoaded,
    });
  }, [
    fallbackEvents,
    forkAt,
    prefixEvents,
    room,
    thread,
    sdkEvents,
    targetRow,
    threadId,
    threadInitialCacheHydrated,
    threadInitialSdkLoaded,
    trustVersion,
  ]);
  const tailHeld = useTailHold(
    decryptOpenKey,
    room,
    thread,
    projection.events,
    threadFirstPaintHeld
  );
  const held = threadFirstPaintHeld || tailHeld;
  const {
    events,
    ownEvents: ownThreadEvents,
    ownRows: ownThreadRows,
    ownIndexMap: ownThreadEventIndexMap,
    prefixLength,
    forkPointIndex: baseForkPointIndex,
    initialRenderMode: threadInitialRenderMode,
  } = held ? HELD_PROJECTION : projection;
  const runs = useThreadSilentRuns(room, threadId);
  const forkEnd = baseForkPointIndex === undefined ? undefined : events[baseForkPointIndex];
  const audits = useMemo(
    () =>
      events.length > 0 && runs.length > 0
        ? projectThreadSilentRuns(
            events,
            runs,
            threadId,
            forkEnd,
            ignoredUsersSet,
            room,
            showHiddenEvents,
            prefixLength,
            keepIds
          )
        : undefined,
    [
      events,
      forkEnd,
      ignoredUsersSet,
      keepIds,
      prefixLength,
      room,
      runs,
      showHiddenEvents,
      threadId,
    ]
  );
  const threadEvents = audits?.rows ?? events;
  const threadEventIndexMap = useMemo(
    () =>
      audits || prefixLength > 0 || ownThreadRows !== ownThreadEvents
        ? indexEvents(threadEvents, new Map(audits?.foldedRows))
        : ownThreadEventIndexMap,
    [audits, ownThreadEventIndexMap, ownThreadEvents, ownThreadRows, prefixLength, threadEvents]
  );
  const forkPointIndex = forkEnd ? threadEventIndexMap.get(forkEnd.getId() ?? '') : undefined;
  useLayoutEffect(() => {
    threadEventIndexMapRef.current = threadEventIndexMap;
    // Held rows take redactions too.
    ownThreadEventIndexMapRef.current = projection.ownIndexMap;
  }, [projection, threadEventIndexMap]);

  const handleThreadNewReply = useCallback(
    (mEvent: MatrixEvent, inTimelineReplay?: boolean) => {
      // History replay already reached the render port in one synchronous Timeline batch.
      if (inTimelineReplay) return;
      setSupplementalThreadEvents(threadId, [mEvent]);
    },
    [setSupplementalThreadEvents, threadId]
  );

  useThreadEventRefresh(
    thread ?? undefined,
    held ? projection.events.slice(-SCREEN_REPLIES) : threadEvents,
    refreshThreadEvents,
    handleThreadNewReply,
    false // The SDK timeline subscription already checks for arrivals before mount.
  );

  useEffect(() => {
    if (!threadId) return;
    logTimelineDebug(debugTraceId, 'render-state', {
      fallbackCount: fallbackEvents.length,
      indexCount: threadEventIndexMapRef.current.size,
      initialCacheHydrated: threadInitialCacheHydrated,
      initialRenderMode: threadInitialRenderMode,
      mergedCount: threadEvents.length,
      sdkThreadCount: thread ? getThreadTimelineEvents(thread).length : 0,
    });
  }, [
    debugTraceId,
    fallbackEvents.length,
    thread,
    threadEvents.length,
    threadId,
    threadInitialCacheHydrated,
    threadInitialRenderMode,
  ]);

  return {
    threadEventIndexMapRef,
    ownThreadEventIndexMapRef,
    threadEventIndexMap,
    threadEvents,
    ownThreadEvents,
    loadedReplyCount,
    ownThreadRows,
    silentRuns: audits?.view,
    forkPointIndex,
    threadInitialRenderMode,
    setSupplementalThreadEvents,
    resetThreadRenderState,
    getThreadRenderEvents,
  };
};
