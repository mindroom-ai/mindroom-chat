import { countLoadedThreadReplies } from '../event-store/threads/threadUtils';
import {
  MutableRefObject,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  EventStatus,
  EventTimelineSet,
  MatrixEvent,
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
import {
  isCacheStoreWriteLeaseCurrent,
  subscribeCacheStoreRevocation,
  type CacheStoreWriteLease,
} from '../event-store/cache/eventRepository';
import {
  copyWithAcceptedRedaction,
  getThreadOpenSeedRedaction,
  getThreadOpenSeedSnapshot,
  redactThreadOpenSeed,
} from '../event-store/cache/threadOpenSeedCache';
import type { SyncEngine } from '../event-store/engine/types';
import { findPlacedEvent, projectedThreadEdits, type ProjectedThreadRow } from '../matrix/room';
import {
  collectExplicitRedactedEventIds,
  createIsKnownRedacted,
  stripRedactedRelationsFromRawEvent,
} from '../matrix/eventRevision';
import { getAppliedEdit } from '../matrix/protocol/untrustedContent';
import { removeAggregatedReactionByEventId } from '../event-store/engine/redactionCacheLifecycle';
import { useThreadEventRefresh } from '../event-store/threads/useThreadEventRefresh';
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
import { useLatestRef } from '../lib/hooks/useLatestRef';
import { useAgentTrustVersion } from '../matrix/hooks/useAgentTrustVersion';
import { isSilentScheduledEvent } from '../matrix/protocol/silentScheduleRun';
import { isThreadLinkMarker } from '../matrix/protocol/threadLinks';
import { projectThreadSilentRuns, useThreadSilentRuns } from './useThreadSilentRuns';

type UseThreadRenderStateOpts = {
  room: Room;
  engine?: Pick<SyncEngine, 'sessionId'>;
  roomTimelineSet: EventTimelineSet;
  threadTimelineSet?: EventTimelineSet;
  threadId: string;
  thread: Thread | null;
  threadInitialCacheHydrated: boolean;
  threadInitialSdkLoaded?: boolean;
  /** The open holds its first paint (`firstPaintHeld`): no rows yet, the loading state shows. */
  threadFirstPaintHeld?: boolean;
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

type SupplementalInputs = {
  threadId: string;
  cache: MatrixEvent[];
  live: MatrixEvent[];
  relationIds: Set<string>;
  cacheRelations: Map<string, MatrixEvent>;
};

const EMPTY_THREAD_EVENTS: MatrixEvent[] = [];
const NO_IGNORED_USERS = new Set<string>();

const emptyInputs = (threadId: string): SupplementalInputs => ({
  threadId,
  cache: EMPTY_THREAD_EVENTS,
  live: EMPTY_THREAD_EVENTS,
  relationIds: new Set(),
  cacheRelations: new Map(),
});

const belongsInSupplement = (event: MatrixEvent, threadId: string) => {
  if (event.getId() === threadId) return true;
  const relation = event.getRelation();
  return (
    (relation?.rel_type !== RelationType.Thread ||
      !relation.event_id ||
      relation.event_id === threadId) &&
    (!event.threadRootId || event.threadRootId === threadId)
  );
};

// Cache-only edits belong to the projection, not SDK Relations (which mutate their target).
const canAggregateCacheRelation = (event: MatrixEvent) =>
  event.getRelation()?.rel_type !== RelationType.Replace;

const mergeSupplement = (
  room: Room,
  threadId: string,
  current: MatrixEvent[],
  incoming: MatrixEvent[]
) =>
  incoming.length
    ? mergeThreadRenderEvents(
        current,
        incoming,
        buildResolveConfirmedEventId(room, [...current, ...incoming]),
        threadId
      )
    : current;

const snapshotRow = (event: MatrixEvent): ProjectedThreadRow => {
  const copy = event.toSnapshot();
  // The SDK snapshot retains clear content but also copies the event emitter's fields.
  copy.removeAllListeners();
  return copy;
};

// Only the projection may acquire a revision from a cache-only relation.
const projectSupplement = (
  room: Room,
  { threadId, cache, live }: SupplementalInputs,
  accepted: ReadonlyMap<string, MatrixEvent>
) => {
  const liveIdentities = new Set(live);
  const cacheOnly = cache.filter((event) => !liveIdentities.has(event));
  const editsByTarget = new Map<string, MatrixEvent[]>();
  for (const event of cacheOnly) {
    const relation = event.getRelation();
    if (relation?.rel_type !== RelationType.Replace || !relation.event_id) continue;
    const edits = editsByTarget.get(relation.event_id);
    if (edits) edits.push(event);
    else editsByTarget.set(relation.event_id, [event]);
  }
  const sdkTargets: MatrixEvent[] = [];
  if (editsByTarget.size) {
    const heldIds = new Set([...live, ...cache].map((event) => event.getId()));
    for (const id of editsByTarget.keys()) {
      if (heldIds.has(id)) continue;
      const target = findPlacedEvent(room, id);
      if (target && eventBelongsToThread(target, threadId)) sdkTargets.push(target);
    }
  }
  const winners = cacheOnly.length
    ? mergeSupplement(room, threadId, sdkTargets, [...cacheOnly, ...live])
    : live;
  const redacted = collectExplicitRedactedEventIds(cacheOnly.map((event) => event.event));
  const isKnownRedacted = createIsKnownRedacted(room, redacted);
  const events = winners.map((event) => {
    const id = event.getId();
    if (!id) return event;
    const editId = redacted.size ? getAppliedEdit(event)?.getId() : undefined;
    const edits = editsByTarget.get(id);
    if (
      edits ||
      (!event.isRedacted() && (redacted.has(id) || accepted.has(id))) ||
      (editId && redacted.has(editId)) ||
      stripRedactedRelationsFromRawEvent(event.event, redacted) !== event.event
    ) {
      const copy = snapshotRow(event);
      const usableEdits = edits?.filter(
        (edit) => !accepted.has(edit.getId() ?? '') && !isKnownRedacted(edit)
      );
      if (usableEdits?.length) {
        // The SDK shares the room's Relations with its thread timeline sets.
        copy[projectedThreadEdits] = {
          edits: usableEdits,
          timelineSet: room.getUnfilteredTimelineSet(),
        };
      }
      return copy;
    }
    return event;
  });
  const redactedRelations = hydrateCachedEvents({
    room,
    events: accepted.size ? [...events, ...accepted.values()] : events,
  });
  return { events, redactedRelations };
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
  redactions,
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
  redactions: ReadonlyMap<string, MatrixEvent>;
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
  let seedEdits:
    Map<string, NonNullable<ProjectedThreadRow[typeof projectedThreadEdits]>> | undefined;
  const initializationComplete =
    threadInitialCacheHydrated || threadInitialSdkLoaded || isLocalEchoEventId(threadId);

  const addThreadEvent = (mEvent?: MatrixEvent | null, requireThreadMatch = true) => {
    if (!mEvent || isThreadRowSideband(mEvent, room)) return;
    const eventId = mEvent.getId();
    if (!eventId) return;
    if (requireThreadMatch && eventId !== threadId && !eventBelongsToThread(mEvent, threadId))
      return;
    const redaction =
      redactions.get(eventId) ?? getThreadOpenSeedRedaction(room, threadId, eventId);
    collectedEvents.push(redaction ? copyWithAcceptedRedaction(room, mEvent, redaction) : mEvent);
  };

  if (sdkEvents.length > 0 || initializationComplete) {
    const threadModelReady = !!thread;
    addThreadEvent(thread?.rootEvent ?? room.findEventById(threadId), !threadModelReady);
    if (threadModelReady) {
      sdkEvents.forEach((mEvent) => addThreadEvent(mEvent, false));
    }
  }

  if (fallbackEvents.length > 0) {
    for (const event of fallbackEvents) {
      addThreadEvent(event, false);
      const edits = (event as ProjectedThreadRow)[projectedThreadEdits];
      const id = event.getId();
      if (id && edits) (seedEdits ??= new Map()).set(id, edits);
    }
  }

  getPendingThreadEvents(room, threadId).forEach((event) => addThreadEvent(event));

  const resolveConfirmedId = buildResolveConfirmedEventId(room, collectedEvents);
  let ownEvents = mergeThreadRenderEvents([], collectedEvents, resolveConfirmedId, threadId);
  if (seedEdits) {
    // A newer SDK revision can win the row without evicting the seed's older edit candidates.
    ownEvents = ownEvents.map((event: ProjectedThreadRow) => {
      const edits = seedEdits.get(event.getId() ?? '');
      if (!edits || event.isRedacted() || event[projectedThreadEdits] === edits) return event;
      const copy = snapshotRow(event);
      copy[projectedThreadEdits] = edits;
      return copy;
    });
  }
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
  engine,
  roomTimelineSet,
  threadTimelineSet,
  threadId,
  thread,
  threadInitialCacheHydrated,
  threadInitialSdkLoaded = false,
  threadFirstPaintHeld = false,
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
  supplementalEvents: MatrixEvent[];
  setSupplementalThreadEvents: (
    expectedThreadId: string,
    events: MatrixEvent[],
    cacheLease?: CacheStoreWriteLease,
    liveSeedEvents?: MatrixEvent[]
  ) => void;
  resetThreadRenderState: (nextThreadId: string) => void;
  /** The thread's rows as they show once nothing holds them, read now (no render needed). */
  getThreadRenderEvents: (expectedThreadId: string) => MatrixEvent[];
} => {
  const threadEventIndexMapRef = useRef<Map<string, number>>(new Map());
  const ownThreadEventIndexMapRef = useRef<Map<string, number>>(new Map());
  const openThreadIdRef = useLatestRef(threadId);
  const inputsRef = useRef<SupplementalInputs>(emptyInputs(threadId));
  const acceptedRedactions = useRef({ room, threadId, byTarget: new Map<string, MatrixEvent>() });
  if (
    acceptedRedactions.current.room !== room ||
    acceptedRedactions.current.threadId !== threadId
  ) {
    acceptedRedactions.current = { room, threadId, byTarget: new Map() };
  }
  // React and the synchronous render port consume the same published projection.
  const [supplement, setSupplement] = useState({ threadId, events: EMPTY_THREAD_EVENTS });
  const supplementRef = useRef(supplement);
  const [threadEventRefreshTick, setThreadEventRefreshTick] = useState(0);
  const refreshThreadEvents = useCallback(() => {
    setThreadEventRefreshTick((tick) => tick + 1);
  }, []);

  const publishSupplement = useCallback(
    (
      inputs: SupplementalInputs,
      liveArrivals: MatrixEvent[] = EMPTY_THREAD_EVENTS,
      cacheArrivals: MatrixEvent[] = EMPTY_THREAD_EVENTS
    ) => {
      const accepted = acceptedRedactions.current.byTarget;
      const { events, redactedRelations } = projectSupplement(room, inputs, accepted);
      const timelineSets = [threadTimelineSet, roomTimelineSet];
      const { relationIds, cacheRelations } = inputs;
      if (cacheArrivals.length) {
        const seen = new Set(
          liveArrivals.filter((event) => event.getRelation()).map((event) => event.getId())
        );
        for (const event of cacheArrivals) {
          const id = event.getId();
          if (!id || relationIds.has(id) || seen.has(id) || accepted.has(id)) continue;
          const relation = event.getRelation();
          if (!relation?.event_id || !relation.rel_type) continue;
          seen.add(id);
          if (event.isRedacted()) continue;
          // The room and thread share Relations, which keeps the first object for an ID.
          const relations = roomTimelineSet.relations.getChildEventsForEvent(
            relation.event_id,
            relation.rel_type,
            event.getType()
          );
          if (!relations?.getRelations().some((existing) => existing.getId() === id)) {
            cacheRelations.set(id, event);
          }
        }
      }
      aggregateCachedRelationEvents(
        [...liveArrivals, ...cacheArrivals].filter((event) => !accepted.has(event.getId() ?? '')),
        timelineSets,
        relationIds,
        redactedRelations
      );
      // The SDK can also aggregate an unpruned copy of a redacted reaction.
      const redactedIds = new Set(accepted.keys());
      for (const event of events) {
        const target = event.isRedaction() && event.getAssociatedId();
        if (target) redactedIds.add(target);
      }
      if (redactedIds.size) {
        const candidateParentIds = events.flatMap((event) => event.getId() || []);
        for (const redactedEventId of redactedIds)
          removeAggregatedReactionByEventId({ timelineSets, candidateParentIds, redactedEventId });
      }
      const next = { threadId: inputs.threadId, events };
      supplementRef.current = next;
      setSupplement(next);
    },
    [room, roomTimelineSet, threadTimelineSet]
  );

  const setSupplementalThreadEvents = useCallback(
    (
      expectedThreadId: string,
      events: MatrixEvent[],
      cacheLease?: CacheStoreWriteLease,
      liveSeedEvents?: MatrixEvent[]
    ) => {
      if (openThreadIdRef.current !== expectedThreadId) return;
      if (cacheLease && !isCacheStoreWriteLeaseCurrent(cacheLease)) return;
      const own = events.filter((event) => belongsInSupplement(event, expectedThreadId));
      if (events.length && !own.length) return;

      const inputs =
        inputsRef.current.threadId === expectedThreadId
          ? inputsRef.current
          : emptyInputs(expectedThreadId);
      const active = (event: MatrixEvent) => event.status !== EventStatus.CANCELLED;
      const live = (cacheLease ? (liveSeedEvents ?? []) : own).filter(
        (event) => active(event) && belongsInSupplement(event, expectedThreadId)
      );
      if (!own.length && cacheLease) {
        // A no-op reconciliation confirms ownership of held rows without repainting them.
        const snapshot = supplementRef.current;
        if (!live.length || snapshot.threadId !== expectedThreadId) return;
        const heldIds = new Set(snapshot.events.map((event) => event.getId()));
        inputs.live = mergeSupplement(
          room,
          expectedThreadId,
          inputs.live,
          live.filter((event) => !event.status && heldIds.has(event.getId()))
        );
        return;
      }
      // The same ID can have both a live and a cache-owned revision in this batch.
      const liveIdentities = new Set(live);
      const cached = cacheLease
        ? own.filter((event) => active(event) && !liveIdentities.has(event))
        : EMPTY_THREAD_EVENTS;
      const cancelled = new Set(
        own.filter((event) => !active(event)).map((event) => event.getId())
      );
      const retain = (batch: MatrixEvent[]) =>
        cancelled.size ? batch.filter((event) => !cancelled.has(event.getId())) : batch;
      inputs.live = mergeSupplement(room, expectedThreadId, retain(inputs.live), live);
      inputs.cache = mergeSupplement(room, expectedThreadId, retain(inputs.cache), cached);
      inputsRef.current = inputs;
      publishSupplement(inputs, live, cached.filter(canAggregateCacheRelation));
    },
    [openThreadIdRef, publishSupplement, room]
  );

  useLayoutEffect(() => {
    if (!engine) return undefined;
    return subscribeCacheStoreRevocation(engine.sessionId, (roomId) => {
      if (roomId !== undefined && roomId !== room.roomId) return;
      const inputs = inputsRef.current;
      if (inputs.threadId !== threadId || (!inputs.cache.length && !inputs.cacheRelations.size))
        return;
      const retainedIds = new Set(inputs.live.map((event) => event.getId()));
      for (const [id, event] of inputs.cacheRelations) {
        if (retainedIds.has(id) || findPlacedEvent(room, id)) continue;
        const relation = event.getRelation();
        if (relation?.event_id && relation.rel_type) {
          const relations = roomTimelineSet.relations.getChildEventsForEvent(
            relation.event_id,
            relation.rel_type,
            event.getType()
          );
          // A later cache copy can win the render projection without replacing this object.
          void relations?.removeEvent(event);
        }
        inputs.relationIds.delete(id);
      }
      inputs.cacheRelations.clear();
      inputs.cache = EMPTY_THREAD_EVENTS;
      publishSupplement(inputs, inputs.live);
    });
  }, [engine, publishSupplement, room, roomTimelineSet, threadId]);

  useLayoutEffect(
    () =>
      room.observeMountedRedactionTarget?.(
        (id) => {
          const mounted = acceptedRedactions.current;
          if (mounted.room !== room || mounted.threadId !== threadId) return undefined;
          const inputs = inputsRef.current;
          const matches = (event: MatrixEvent) =>
            event.getId() === id && !event.status && !!event.getSender();
          return (
            (inputs.threadId === threadId
              ? (inputs.live.find(matches) ?? inputs.cache.find(matches))
              : undefined) ??
            // Click-open captures the seed before the deferred paint publishes its rows.
            getThreadOpenSeedSnapshot(room, threadId).find(
              (event) => matches(event) && belongsInSupplement(event, threadId)
            )
          );
        },
        (redaction) => {
          const mounted = acceptedRedactions.current;
          const id = redaction.getAssociatedId();
          if (!id || mounted.room !== room || mounted.threadId !== threadId) return;
          mounted.byTarget.set(id, redaction);
          redactThreadOpenSeed(room, threadId, redaction);
          const inputs = inputsRef.current;
          if (inputs.threadId === threadId) publishSupplement(inputs);
        }
      ),
    [publishSupplement, room, threadId]
  );

  const getThreadRenderEvents = useCallback(
    (expectedThreadId: string) => {
      if (openThreadIdRef.current !== expectedThreadId) return EMPTY_THREAD_EVENTS;
      const current = supplementRef.current;
      // The SDK thread as it is now: the open's bootstrap can make it between two renders.
      return buildThreadEvents({
        room,
        threadId: expectedThreadId,
        thread: room.getThread(expectedThreadId),
        fallbackEvents:
          current.threadId === expectedThreadId ? current.events : EMPTY_THREAD_EVENTS,
        redactions: acceptedRedactions.current.byTarget,
        prefixEvents: EMPTY_THREAD_EVENTS,
        forkAt: undefined,
        threadInitialCacheHydrated: true,
        threadInitialSdkLoaded: true,
      }).ownEvents;
    },
    [openThreadIdRef, room]
  );

  const resetThreadRenderState = useCallback(
    (nextThreadId: string) => {
      const { cache, live, relationIds } = inputsRef.current;
      if (!cache.length && !live.length && !relationIds.size) return;
      threadEventIndexMapRef.current = new Map();
      ownThreadEventIndexMapRef.current = new Map();
      const inputs = emptyInputs(nextThreadId);
      inputsRef.current = inputs;
      publishSupplement(inputs);
    },
    [publishSupplement]
  );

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

  const fallbackEvents = supplement.threadId === threadId ? supplement.events : EMPTY_THREAD_EVENTS;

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
  const {
    events,
    ownEvents: ownThreadEvents,
    ownRows: ownThreadRows,
    ownIndexMap: ownThreadEventIndexMap,
    prefixLength,
    forkPointIndex: baseForkPointIndex,
    initialRenderMode: threadInitialRenderMode,
  } = useMemo(() => {
    void trustVersion;
    if (threadFirstPaintHeld) {
      return {
        events: EMPTY_THREAD_EVENTS,
        ownEvents: EMPTY_THREAD_EVENTS,
        ownRows: EMPTY_THREAD_EVENTS,
        forkPointIndex: undefined,
        prefixLength: 0,
        ownIndexMap: new Map<string, number>(),
        initialRenderMode: 'loading' as const,
      };
    }

    return buildThreadEvents({
      room,
      threadId,
      thread,
      sdkEvents,
      fallbackEvents,
      redactions: acceptedRedactions.current.byTarget,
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
    threadFirstPaintHeld,
    trustVersion,
  ]);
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
    ownThreadEventIndexMapRef.current = ownThreadEventIndexMap;
  }, [ownThreadEventIndexMap, threadEventIndexMap]);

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
    threadEvents,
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
    supplementalEvents: fallbackEvents,
    setSupplementalThreadEvents,
    resetThreadRenderState,
    getThreadRenderEvents,
  };
};
