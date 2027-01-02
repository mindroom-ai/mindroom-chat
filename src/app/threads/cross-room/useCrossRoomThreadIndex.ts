import { subscribeAgentTrust } from '../../matrix/protocol/agentTrustStore';
import {
  getRoomThreadSchedules,
  getThreadScheduledStatus,
} from '../../event-store/threads/threadScheduledStatus';
import { SCHEDULED_TASK_EVENT_TYPES } from '../../matrix/protocol/scheduledTaskContract';
import { roomThreadBackgroundJobs } from '../../matrix/protocol/threadBackgroundJobs';
import { isAgentTrustStateEvent } from '../../matrix/protocol/roomAgentTrust';
import {
  createExpiryTimer,
  MINDROOM_ACTIVE_RUNS_EVENT,
  onActiveRunsLive,
  roomActiveRuns,
} from '../../matrix/protocol/activeRunsContract';
import { MINDROOM_BACKGROUND_JOBS_EVENT } from '../../matrix/protocol/backgroundJobsContract';
import { useEffect, useLayoutEffect, useMemo, useRef } from 'react';
import { useAtomValue, useSetAtom, useStore } from 'jotai';
import { RelationType } from 'matrix-js-sdk/lib/@types/event';
import { MAIN_ROOM_TIMELINE } from 'matrix-js-sdk/lib/@types/read_receipts';
import { MatrixEventEvent, type MatrixEvent } from 'matrix-js-sdk/lib/models/event';
import { RoomEvent, RoomStateEvent, type RoomEventHandlerMap } from 'matrix-js-sdk';
import type { Room } from 'matrix-js-sdk/lib/models/room';
import { ThreadEvent, type Thread } from 'matrix-js-sdk/lib/models/thread';
import { isClientDeactivated } from '../../matrix/client/closeClient';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';
import { getMainTimelineReadTs } from '../../matrix/mainTimelineRead';
import {
  onMainReceiptTargetChanged,
  onReceiptProofHydrated,
  ownReceipts,
  provenRoomReceiptTs,
} from '../../matrix/receiptReadTs';
import { isSeenThreadRoot, onSeenThreadRootsChange } from '../../matrix/seenThreadRoots';
import { useActiveSession } from '../../matrix/session/useSessionStore';
import { allRoomsAtom } from '../../matrix/state/roomList';
import { makeRecentThreadsAtom } from '../../event-store/threads/recentThreads';
import { loadCachedThreadRootsByIds } from '../../event-store/cache/eventRepository';
import { isConfirmedMatrixEventId } from '../../event-store/threads/threadRouteUtils';
import {
  hasCompactThreadActivity,
  isNestedThreadReplyEvent,
} from '../../event-store/threads/compactThreadRootData';
import {
  ensureThreadSummaryStateLoaded,
  getThreadSummaryStateSnapshot,
  isThreadSummaryStateLoaded,
  subscribeToThreadSummaryState,
} from '../../event-store/threads/threadSummaryState';
import {
  MINDROOM_THREAD_TAGS_EVENT,
  parsePerTagStateKey,
} from '../../event-store/threads/threadTags';
import { StateEvent } from '../../matrix/types/room';
import { subscribePendingPins } from '../../event-store/threads/threadPinning';
import {
  hasPendingThreadTags,
  observePendingThreadTagEcho,
  settlePendingThreadTags,
  subscribePendingThreadTags,
} from '../tags/threadTagPending';
import { getRoomThreadTagSnapshotMap } from '../tags/threadTagSnapshots';
import { changedThreadIds } from '../overview/threadOverviewRefreshCounter';
import {
  applyCrossRoomThreadIndexBatch,
  buildCrossRoomThreadIndexEntry,
  createCrossRoomThreadEntrySnapshot,
  createCrossRoomThreadDirtyCoalescer,
  crossRoomThreadIndexAtom,
  emptyCrossRoomThreadIndexSnapshot,
  getCrossRoomThreadRootsForEvent,
  getCrossRoomThreadIndexKey,
  removeCrossRoomThreadIndexEntry,
  removeRoomCrossRoomThreadIndexEntries,
  type CrossRoomThreadIndexBatchRemoval,
  type CrossRoomThreadIndexEntry,
} from './crossRoomThreadIndex';
import { parseCrossRoomThreadIndexKey } from './crossRoomThreadIndexKey';
import { matchesEnum } from '../../lib/matchesEnum';
import { getViewedPlace } from '../../navigation/viewedPlace';
import { currentHistoryLocation } from '../../routes/historyStack';

const BOOTSTRAP_ROOM_CHUNK_SIZE = 5;
const PARALLEL_SUMMARY_ROOM_LOADS = 2;

type CrossRoomThreadIndexController = {
  syncJoinedRooms: (roomIds: string[]) => void;
};

const requestIdle = (callback: () => void): number => {
  if (typeof window !== 'undefined' && typeof window.requestIdleCallback === 'function') {
    return window.requestIdleCallback(callback, { timeout: 1500 });
  }

  return globalThis.setTimeout(callback, 0) as unknown as number;
};

const cancelIdle = (handle: number) => {
  if (typeof window !== 'undefined' && typeof window.cancelIdleCallback === 'function') {
    window.cancelIdleCallback(handle);
    return;
  }

  globalThis.clearTimeout(handle);
};

const getRoomThreads = (room: Room): Thread[] => {
  const threads = (room as unknown as { getThreads?: () => unknown }).getThreads?.();
  if (!threads) return [];
  if (Array.isArray(threads)) return threads as Thread[];
  if (threads instanceof Map) return Array.from(threads.values()) as Thread[];
  return Array.from(threads as Iterable<Thread>);
};

const getThreadRootId = (thread: Thread): string | undefined =>
  thread.rootEvent?.getId?.() ?? (thread as unknown as { id?: string }).id;

const getThreadRelationRootId = (event: MatrixEvent | undefined): string | undefined => {
  if (!event) return undefined;
  const eventId = event.getId?.();
  const threadRootId = event.threadRootId;
  if (threadRootId && threadRootId !== eventId) return threadRootId;

  const relation = event.getRelation?.();
  const relatedRootId =
    relation?.rel_type === RelationType.Thread && typeof relation.event_id === 'string'
      ? relation.event_id
      : undefined;
  return relatedRootId && relatedRootId !== eventId ? relatedRootId : undefined;
};

const getReplaceRelationTargetId = (event: MatrixEvent | undefined): string | undefined => {
  if (!event) return undefined;

  const relation = event.getRelation?.();
  if (relation?.rel_type === RelationType.Replace && typeof relation.event_id === 'string') {
    return relation.event_id;
  }

  const content = event.getContent?.();
  if (!content || typeof content !== 'object' || Array.isArray(content)) return undefined;

  const contentRelation = (content as Record<string, unknown>)['m.relates_to'];
  if (!contentRelation || typeof contentRelation !== 'object' || Array.isArray(contentRelation)) {
    return undefined;
  }

  const relationRecord = contentRelation as Record<string, unknown>;
  return relationRecord.rel_type === RelationType.Replace &&
    typeof relationRecord.event_id === 'string'
    ? relationRecord.event_id
    : undefined;
};

/**
 * The card combines unread replies and an unread main-timeline root. Own thread receipts only
 * affect their thread, own main receipts can read roots, and unthreaded receipts can read both.
 */
const getOwnReceiptTargets = (event: MatrixEvent, userId: string) => {
  const threadRootIds = new Set<string>();
  const mainEventIds: string[] = [];
  let hasUnthreadedReceipt = false;
  for (const { eventId, data } of ownReceipts(event, userId)) {
    if (data.thread_id === MAIN_ROOM_TIMELINE) mainEventIds.push(eventId);
    else if (typeof data.thread_id === 'string') threadRootIds.add(data.thread_id);
    else hasUnthreadedReceipt = true;
  }
  return { threadRootIds, mainEventIds, hasUnthreadedReceipt };
};

const isPendingThreadRootEvent = (event: MatrixEvent | undefined): boolean => {
  if (!event) return false;

  const eventId = event.getId?.();
  if (typeof eventId === 'string' && eventId.startsWith('~')) return true;
  if (event.isSending?.() === true) return true;

  const status = (event as unknown as { status?: unknown }).status;
  return status !== undefined && status !== null;
};

const isJoinedTimelineRoom = (room: Room | null | undefined): room is Room =>
  !!room && room.getMyMembership?.() === 'join' && !room.isSpaceRoom?.();

export const useCrossRoomThreadIndex = () => {
  const mx = useMatrixClient();
  const activeSession = useActiveSession();
  const userId = mx.getUserId() ?? activeSession?.userId;
  const joinedRoomIds = useAtomValue(allRoomsAtom);
  const recentThreads = useAtomValue(useMemo(() => makeRecentThreadsAtom(userId ?? ''), [userId]));
  const store = useStore();
  const setSnapshot = useSetAtom(crossRoomThreadIndexAtom);
  const recentThreadsRef = useRef(recentThreads);
  const clientRef = useRef(mx);
  const sessionIdRef = useRef(activeSession?.sessionId);
  const userIdRef = useRef(userId);
  const joinedRoomIdsRef = useRef(joinedRoomIds);
  const controllerRef = useRef<CrossRoomThreadIndexController | undefined>(undefined);

  recentThreadsRef.current = recentThreads;
  clientRef.current = mx;
  sessionIdRef.current = activeSession?.sessionId;
  userIdRef.current = userId;
  joinedRoomIdsRef.current = joinedRoomIds;

  useLayoutEffect(() => {
    setSnapshot(emptyCrossRoomThreadIndexSnapshot());
  }, [activeSession?.sessionId, mx, setSnapshot, userId]);

  useEffect(() => {
    if (!userId) return undefined;

    const lastBackgroundJobs = new WeakMap<Room, ReturnType<typeof roomThreadBackgroundJobs>>();
    const activeRunsRefreshers = new Map<string, (reconcileEntries?: boolean) => void>();
    const scheduleWatchers = new Map<
      string,
      {
        refresh: (reconcileEntries?: boolean) => void;
        start: (nextExpiryTs: number | undefined) => void;
      }
    >();
    let disposed = false;
    let idleHandle: number | undefined;
    const effectSessionId = activeSession?.sessionId;
    const effectUserId = userId;
    const isEffectCurrent = () =>
      !disposed &&
      clientRef.current === mx &&
      userIdRef.current === effectUserId &&
      sessionIdRef.current === effectSessionId &&
      (mx.getUserId() ?? effectUserId) === effectUserId;
    const roomDisposers = new Map<string, { room: Room; dispose: () => void }>();
    const cachedOwnRoots = new WeakSet<Thread>();
    const localRedactionRoots = new WeakMap<MatrixEvent, string[]>();
    const revertingEdits = new WeakSet<MatrixEvent>();

    const buildEntry = (
      roomId: string,
      threadRootId: string,
      roomSnapshots: Map<string, ReturnType<typeof createCrossRoomThreadEntrySnapshot>>
    ) => {
      const room = mx.getRoom(roomId);
      if (!isJoinedTimelineRoom(room) || roomDisposers.get(roomId)?.room !== room) return;

      const thread = room.getThread(threadRootId);
      const rootEvent = thread?.rootEvent ?? room.findEventById(threadRootId);
      if (isPendingThreadRootEvent(rootEvent)) return undefined;
      // Old data only: until mid-2026 the backend sent its "Stopping generation..."
      // notice as a thread reply to a message that was itself a thread reply.
      // tuwunel accepted these nested threads, so the server still lists their
      // roots as threads. The room view already skips them (isVisibleThreadRootEvent);
      // skip them here too so they don't linger in the sidebar. Nothing creates
      // new ones (backend #1340 removed that notice).
      if (isNestedThreadReplyEvent(rootEvent)) return undefined;
      if (rootEvent?.isRedacted() && (!thread || !hasCompactThreadActivity(thread, rootEvent))) {
        const local = rootEvent.localRedactionEvent();
        if (local && !localRedactionRoots.has(local))
          localRedactionRoots.set(local, [threadRootId]);
        return undefined;
      }

      const sessionId = sessionIdRef.current;
      const summaryMap = getThreadSummaryStateSnapshot(sessionId, roomId);
      let snapshot = roomSnapshots.get(roomId);
      if (!snapshot) {
        const { statusMap, nextExpiryTs } = getRoomThreadSchedules(room);
        scheduleWatchers.get(roomId)?.start(nextExpiryTs);
        snapshot = createCrossRoomThreadEntrySnapshot(room, statusMap);
        roomSnapshots.set(roomId, snapshot);
      }

      const entry = buildCrossRoomThreadIndexEntry({
        room,
        threadRootId,
        summaryInfo: summaryMap.get(threadRootId),
        currentUserId: effectUserId,
        ...snapshot(threadRootId),
      });
      return entry && !rootEvent && thread && cachedOwnRoots.has(thread)
        ? { ...entry, cachedOwnRoot: true }
        : entry;
    };

    const flushDirtyKeys = (keys: string[]) => {
      if (!isEffectCurrent()) return;

      setSnapshot((current) => {
        if (!isEffectCurrent()) return current;

        const upserts: CrossRoomThreadIndexEntry[] = [];
        const removals: CrossRoomThreadIndexBatchRemoval[] = [];
        // Scope reuse to this synchronous flush so later state events always win.
        const roomSnapshots = new Map<
          string,
          ReturnType<typeof createCrossRoomThreadEntrySnapshot>
        >();

        keys.forEach((key) => {
          const parsed = parseCrossRoomThreadIndexKey(key);
          if (!parsed) return;

          const entry = buildEntry(parsed.roomId, parsed.threadRootId, roomSnapshots);
          if (!entry) {
            removals.push(parsed);
            return;
          }

          upserts.push(entry);
        });

        return applyCrossRoomThreadIndexBatch(current, { upserts, removals });
      });
    };
    const coalescer = createCrossRoomThreadDirtyCoalescer(flushDirtyKeys);

    const enqueueThread = (roomId: string, threadRootId: string | undefined) => {
      if (!isEffectCurrent()) return;
      if (!threadRootId) return;
      const room = mx.getRoom(roomId);
      if (!isJoinedTimelineRoom(room) || roomDisposers.get(roomId)?.room !== room) return;

      const thread = room.getThread(threadRootId);
      if (isPendingThreadRootEvent(thread?.rootEvent ?? room.findEventById(threadRootId))) {
        return;
      }

      coalescer.enqueueDirty(getCrossRoomThreadIndexKey(roomId, threadRootId));
    };

    const enqueueRoomThreads = (room: Room) => {
      getRoomThreads(room).forEach((thread) => enqueueThread(room.roomId, getThreadRootId(thread)));
    };

    const enqueueMainReceiptRoots = (room: Room, targetTs: number, previousGuessTs = targetTs) => {
      if (!isEffectCurrent() || roomDisposers.get(room.roomId)?.room !== room) return;
      // Only the loss of a time estimate can reopen a card. Another receipt may still cover it.
      const readTs =
        previousGuessTs > targetTs ? getMainTimelineReadTs(room, effectUserId) : targetTs;
      if (targetTs === -Infinity && readTs >= previousGuessTs) return;
      store.get(crossRoomThreadIndexAtom).entries.forEach((entry) => {
        if (entry.roomId !== room.roomId || entry.rootSenderId === effectUserId) return;
        const ts = entry.rootTs;
        if (ts === undefined) return;
        if (
          (entry.isUnread ? ts <= targetTs : ts > readTs && ts <= previousGuessTs) &&
          !isSeenThreadRoot(effectUserId, room.roomId, entry.threadRootId)
        ) {
          enqueueThread(room.roomId, entry.threadRootId);
        }
      });
    };

    const enqueueTrackedEntriesContainingEventId = (room: Room, eventId: string | undefined) => {
      getCrossRoomThreadRootsForEvent(
        store.get(crossRoomThreadIndexAtom),
        room.roomId,
        eventId
      ).forEach((threadRootId) => enqueueThread(room.roomId, threadRootId));
    };

    const enqueueTrackedEntriesContainingEvent = (room: Room, event: MatrixEvent) => {
      enqueueTrackedEntriesContainingEventId(room, event.getId?.());
    };

    const trackedThreadChanges = (room: Room, event: MatrixEvent, threadRootId?: string) => {
      const snapshot = store.get(crossRoomThreadIndexAtom);
      const ids = threadRootId ? [threadRootId] : changedThreadIds(room, event);
      return ids.flatMap((id) => getCrossRoomThreadRootsForEvent(snapshot, room.roomId, id));
    };

    const sortRoomsByActivity = (rooms: Room[]) => {
      if (rooms.length < 2) return rooms;
      const recentRoomOrder = new Map<string, number>();
      recentThreadsRef.current.forEach((entry, index) => {
        if (!recentRoomOrder.has(entry.roomId)) recentRoomOrder.set(entry.roomId, index);
      });
      return rooms.sort((left, right) => {
        const leftRecent = recentRoomOrder.get(left.roomId) ?? Number.MAX_SAFE_INTEGER;
        const rightRecent = recentRoomOrder.get(right.roomId) ?? Number.MAX_SAFE_INTEGER;
        if (leftRecent !== rightRecent) return leftRecent - rightRecent;
        return (right.getLastActiveTimestamp?.() ?? 0) - (left.getLastActiveTimestamp?.() ?? 0);
      });
    };

    // Recover immutable authorship, not a root the SDK might mistake for a live one.
    const loadCachedOwnRoots = async (room: Room, sessionId: string) => {
      const { roomId } = room;
      const disposer = roomDisposers.get(roomId);
      const isRootless = (thread: Thread) => !thread.rootEvent && !room.findEventById(thread.id);
      const candidates = new Map(
        getRoomThreads(room)
          .filter((thread) => isConfirmedMatrixEventId(thread.id) && isRootless(thread))
          .map((thread) => [thread.id, thread] as const)
      );
      if (!candidates.size) return;
      const roots = await loadCachedThreadRootsByIds(sessionId, roomId, [...candidates.keys()]);
      if (
        !isEffectCurrent() ||
        roomDisposers.get(roomId) !== disposer ||
        mx.getRoom(roomId) !== room ||
        !isJoinedTimelineRoom(room)
      )
        return;
      for (const { rootEvent } of roots) {
        const id = rootEvent.event_id;
        if (!id || rootEvent.sender !== effectUserId) continue;
        const thread = candidates.get(id);
        if (!thread || room.getThread(id) !== thread || !isRootless(thread)) continue;
        cachedOwnRoots.add(thread);
        enqueueThread(roomId, id);
      }
    };

    const pendingSummaryRooms = new Map<string, Room>();
    let summaryIdleHandle: number | undefined;
    let summaryLoadsInFlight = 0;
    const scheduleSummaryHydration = () => {
      if (
        !effectSessionId ||
        !isEffectCurrent() ||
        summaryIdleHandle !== undefined ||
        pendingSummaryRooms.size === 0 ||
        summaryLoadsInFlight >= PARALLEL_SUMMARY_ROOM_LOADS
      ) {
        return;
      }

      summaryIdleHandle = requestIdle(() => {
        summaryIdleHandle = undefined;
        if (!isEffectCurrent()) return;

        const loadRoom = (roomId: string) => {
          pendingSummaryRooms.delete(roomId);
          const room = mx.getRoom(roomId);
          if (!isJoinedTimelineRoom(room)) return;

          summaryLoadsInFlight += 1;
          void Promise.allSettled([
            isThreadSummaryStateLoaded(effectSessionId, roomId)
              ? undefined
              : ensureThreadSummaryStateLoaded(effectSessionId, roomId),
            loadCachedOwnRoots(room, effectSessionId),
          ]).finally(() => {
            summaryLoadsInFlight -= 1;
            // Refill a free slot on a later turn, even if the other read is stalled.
            scheduleSummaryHydration();
          });
        };

        // Read the current room without restarting the queues or listeners on navigation.
        const location = currentHistoryLocation();
        const visibleRoomId = location && getViewedPlace(mx, location).roomId;
        if (visibleRoomId && pendingSummaryRooms.has(visibleRoomId)) loadRoom(visibleRoomId);
        for (const roomId of pendingSummaryRooms.keys()) {
          if (summaryLoadsInFlight >= PARALLEL_SUMMARY_ROOM_LOADS) break;
          loadRoom(roomId);
        }
      });
    };

    const bootstrapRooms = new Map<string, Room>();

    const drainBootstrapQueue = () => {
      if (disposed) return;

      const chunk: Room[] = [];
      for (const [roomId, room] of bootstrapRooms) {
        chunk.push(room);
        bootstrapRooms.delete(roomId);
        if (chunk.length === BOOTSTRAP_ROOM_CHUNK_SIZE) break;
      }
      chunk.forEach(enqueueRoomThreads);

      if (bootstrapRooms.size > 0) {
        idleHandle = requestIdle(drainBootstrapQueue);
        return;
      }

      idleHandle = undefined;
      if (!isEffectCurrent()) return;
      // Land throttled rebuilds first, so views that trust the flag never
      // see the index as complete while scanned threads are still pending.
      coalescer.flushNow();
      setSnapshot((current) =>
        current.bootstrapped ? current : { ...current, bootstrapped: true }
      );
      // Cached summaries and authorship enrich the index after bootstrap.
      scheduleSummaryHydration();
    };

    const scheduleRoomBootstrap = (rooms: Room[]) => {
      rooms.forEach((room) => {
        if (!bootstrapRooms.has(room.roomId)) bootstrapRooms.set(room.roomId, room);
      });
      if (bootstrapRooms.size > 0 && idleHandle === undefined) {
        idleHandle = requestIdle(drainBootstrapQueue);
      }
    };

    const addRoomListeners = (room: Room) => {
      if (roomDisposers.has(room.roomId)) return;

      const handleThread = (thread: Thread, ...args: unknown[]) => {
        const event = args.find(
          (candidate): candidate is MatrixEvent =>
            !!candidate && typeof candidate === 'object' && 'getId' in candidate
        );
        enqueueThread(room.roomId, getThreadRootId(thread) ?? getThreadRelationRootId(event));
      };
      const handleThreadDelete = (thread: Thread, ...args: unknown[]) => {
        const event = args.find(
          (candidate): candidate is MatrixEvent =>
            !!candidate && typeof candidate === 'object' && 'getId' in candidate
        );
        const threadRootId = getThreadRootId(thread) ?? getThreadRelationRootId(event);
        if (!threadRootId || !isEffectCurrent()) return;
        // Drop the rebuild queued before the delete; a later update still re-adds it.
        coalescer.discardDirty(getCrossRoomThreadIndexKey(room.roomId, threadRootId));

        setSnapshot((current) => {
          if (!isEffectCurrent()) return current;
          return removeCrossRoomThreadIndexEntry(current, room.roomId, threadRootId);
        });
      };
      const handleReceipt = (event: MatrixEvent) => {
        if (!isEffectCurrent() || isClientDeactivated(mx) || mx.getRoom(room.roomId) !== room)
          return;

        const { threadRootIds, mainEventIds, hasUnthreadedReceipt } = getOwnReceiptTargets(
          event,
          effectUserId
        );
        if (hasUnthreadedReceipt) {
          enqueueRoomThreads(room);
          return;
        }

        threadRootIds.forEach((threadRootId) => enqueueThread(room.roomId, threadRootId));
        if (!mainEventIds.length) return;
        // Send time does not prove that a receipt reads a root. Use its named event instead.
        const readTs = Math.max(
          ...mainEventIds.map((id) => provenRoomReceiptTs(room, effectUserId, id))
        );
        if (readTs > -Infinity) enqueueMainReceiptRoots(room, readTs);
      };
      const handleTimeline = (event: MatrixEvent) => {
        const threadRootId = getThreadRelationRootId(event);
        if (threadRootId) {
          enqueueThread(room.roomId, threadRootId);
          return;
        }

        const relation = event.getRelation?.();
        const editedThreadRootId =
          relation?.rel_type === RelationType.Replace && typeof relation.event_id === 'string'
            ? relation.event_id
            : undefined;
        if (editedThreadRootId) {
          if (
            store
              .get(crossRoomThreadIndexAtom)
              .entries.has(getCrossRoomThreadIndexKey(room.roomId, editedThreadRootId))
          ) {
            enqueueThread(room.roomId, editedThreadRootId);
            return;
          }

          enqueueTrackedEntriesContainingEventId(room, editedThreadRootId);
        }
      };

      const handleTimelineEvent: RoomEventHandlerMap[RoomEvent.Timeline] = (
        event,
        _room,
        older,
        removed,
        data
      ) => {
        if (mx.getRoom(room.roomId) !== room) return;
        if (!older && !removed && data?.liveEvent) observePendingThreadTagEcho(room, event, true);
        handleTimeline(event);
      };

      let prevActiveThreads: ReadonlySet<string> = new Set();
      let prevExpiryTs: number | undefined;
      const syncActiveRuns = (reconcileEntries = true) => {
        const lapsed = prevExpiryTs !== undefined && prevExpiryTs <= Date.now();
        const next = roomActiveRuns(room);
        const nextExpiryTs = next.threads.size > 0 ? next.nextExpiryTs : undefined;
        prevExpiryTs = nextExpiryTs;
        activeRunsTimer.arm(nextExpiryTs);
        if (!reconcileEntries) {
          prevActiveThreads = next.threads;
          return;
        }
        if (next.threads === prevActiveThreads && !lapsed) return;
        // Look up only the union of previous and next active thread IDs for this room.
        const entries = store.get(crossRoomThreadIndexAtom).entries;
        const reconcile = (id: string) => {
          const entry = entries.get(getCrossRoomThreadIndexKey(room.roomId, id));
          if (entry && entry.threadRecord.status.isStreaming !== next.threads.has(id)) {
            enqueueThread(room.roomId, id);
          }
        };
        prevActiveThreads.forEach(reconcile);
        next.threads.forEach((id) => {
          if (!prevActiveThreads.has(id)) reconcile(id);
        });
        prevActiveThreads = next.threads;
      };
      const activeRunsTimer = createExpiryTimer(() => {
        if (roomDisposers.has(room.roomId)) syncActiveRuns();
      });
      syncActiveRuns(false);
      let watchingSchedules = false;
      const refreshSchedules = (reconcileEntries = true) => {
        if (!roomDisposers.has(room.roomId)) return;
        const { statusMap, nextExpiryTs } = getRoomThreadSchedules(room);
        watchingSchedules = true;
        schedulesTimer.arm(nextExpiryTs);
        if (!reconcileEntries) return;
        store.get(crossRoomThreadIndexAtom).entries.forEach((entry) => {
          if (entry.roomId !== room.roomId) return;
          const next = getThreadScheduledStatus(statusMap, entry.threadRootId);
          const previous = entry.threadRecord.status;
          if (
            next.scheduledTaskCount !== previous.scheduledTaskCount ||
            next.nextScheduledTs !== previous.nextScheduledTs ||
            next.cronDescription !== previous.cronDescription
          )
            enqueueThread(room.roomId, entry.threadRootId);
        });
      };
      const schedulesTimer = createExpiryTimer(refreshSchedules);
      scheduleWatchers.set(room.roomId, {
        refresh: refreshSchedules,
        start: (nextExpiryTs) => {
          // A rebuild of a different root mustn't cancel an expiry callback already due.
          if (watchingSchedules) return;
          watchingSchedules = true;
          schedulesTimer.arm(nextExpiryTs);
        },
      });
      const handleActiveRunsRoomChange = () => syncActiveRuns();
      const trackRedactionTarget = (event: MatrixEvent | undefined, redaction?: MatrixEvent) => {
        const targetId = getReplaceRelationTargetId(event);
        const target = targetId ? room.findEventById(targetId) : undefined;
        if (target) revertingEdits.add(target);
        // Remember the roots before a Thread.Delete or rebuild drops them from the index.
        if (event && redaction?.status) {
          const roots = trackedThreadChanges(room, target ?? event);
          if (roots.length) localRedactionRoots.set(redaction, roots);
        }
        return target;
      };
      const handleRedaction: RoomEventHandlerMap[RoomEvent.Redaction] = (
        event,
        _,
        threadRootId
      ) => {
        syncActiveRuns();
        trackedThreadChanges(room, event, threadRootId).forEach((id) =>
          enqueueThread(room.roomId, id)
        );
      };
      const handleRedactionCancelled = (event: MatrixEvent) => {
        const targetId = event.getAssociatedId();
        const edited = targetId ? trackRedactionTarget(room.findEventById(targetId)) : undefined;
        const roots = localRedactionRoots.get(event) ?? trackedThreadChanges(room, edited ?? event);
        localRedactionRoots.delete(event);
        roots.forEach((id) => enqueueThread(room.roomId, id));
      };
      activeRunsRefreshers.set(room.roomId, syncActiveRuns);
      room.on(RoomEvent.CurrentStateUpdated, handleActiveRunsRoomChange);
      room.on(MatrixEventEvent.BeforeRedaction, trackRedactionTarget);
      room.on(RoomEvent.Redaction, handleRedaction);
      room.on(RoomEvent.RedactionCancelled, handleRedactionCancelled);
      room.on(RoomEvent.Receipt, handleReceipt);
      room.on(RoomEvent.Timeline, handleTimelineEvent);
      room.on(RoomEvent.LocalEchoUpdated, handleTimeline);
      room.on(ThreadEvent.New, handleThread);
      room.on(ThreadEvent.Update, handleThread);
      room.on(ThreadEvent.NewReply, handleThread);
      room.on(ThreadEvent.Delete, handleThreadDelete);

      const sessionId = sessionIdRef.current;
      let lastSummaryMap = getThreadSummaryStateSnapshot(sessionId, room.roomId);
      const handleSummaryStateChange = () => {
        const previousSummaryMap = lastSummaryMap;
        const nextSummaryMap = getThreadSummaryStateSnapshot(sessionId, room.roomId);
        lastSummaryMap = nextSummaryMap;
        if (nextSummaryMap === previousSummaryMap) return;

        nextSummaryMap.forEach((info, threadRootId) => {
          const previousInfo = previousSummaryMap.get(threadRootId);
          if (
            previousInfo &&
            previousInfo.summaryText === info?.summaryText &&
            previousInfo.generatedTs === info?.generatedTs &&
            previousInfo.messageCount === info?.messageCount
          ) {
            return;
          }

          enqueueThread(room.roomId, threadRootId);
        });
        previousSummaryMap.forEach((_info, threadRootId) => {
          if (!nextSummaryMap.has(threadRootId)) enqueueThread(room.roomId, threadRootId);
        });
      };
      const unsubscribeSummaryState = sessionId
        ? subscribeToThreadSummaryState(sessionId, room.roomId, handleSummaryStateChange)
        : undefined;

      roomDisposers.set(room.roomId, {
        room,
        dispose: () => {
          activeRunsTimer.clear();
          schedulesTimer.clear();
          scheduleWatchers.delete(room.roomId);
          activeRunsRefreshers.delete(room.roomId);
          room.removeListener(RoomEvent.CurrentStateUpdated, handleActiveRunsRoomChange);
          room.removeListener(MatrixEventEvent.BeforeRedaction, trackRedactionTarget);
          room.removeListener(RoomEvent.Redaction, handleRedaction);
          room.removeListener(RoomEvent.RedactionCancelled, handleRedactionCancelled);
          room.removeListener(RoomEvent.Receipt, handleReceipt);
          room.removeListener(RoomEvent.Timeline, handleTimelineEvent);
          room.removeListener(RoomEvent.LocalEchoUpdated, handleTimeline);
          room.removeListener(ThreadEvent.New, handleThread);
          room.removeListener(ThreadEvent.Update, handleThread);
          room.removeListener(ThreadEvent.NewReply, handleThread);
          room.removeListener(ThreadEvent.Delete, handleThreadDelete);
          unsubscribeSummaryState?.();
        },
      });
    };

    const removeRoomFromIndex = (roomId: string) => {
      setSnapshot((current) => removeRoomCrossRoomThreadIndexEntries(current, roomId));
    };

    const removeRoomListeners = (roomId: string) => {
      pendingSummaryRooms.delete(roomId);
      const listener = roomDisposers.get(roomId);
      if (!listener) return;
      roomDisposers.delete(roomId);
      listener.dispose();
    };

    const syncJoinedRooms = (roomIds: string[]) => {
      if (!isEffectCurrent()) return;

      const nextRooms = new Map(
        roomIds
          .map((roomId) => mx.getRoom(roomId))
          .filter(isJoinedTimelineRoom)
          .map((room) => [room.roomId, room])
      );

      roomDisposers.forEach(({ room }, roomId) => {
        if (nextRooms.get(roomId) === room) return;
        removeRoomListeners(roomId);
        bootstrapRooms.delete(roomId);
        removeRoomFromIndex(roomId);
      });

      const addedRooms = [...nextRooms.values()].filter((room) => !roomDisposers.has(room.roomId));
      addedRooms.forEach(addRoomListeners);
      sortRoomsByActivity(addedRooms);
      if (effectSessionId && addedRooms.length > 0) {
        const rooms =
          pendingSummaryRooms.size > 0
            ? sortRoomsByActivity([...pendingSummaryRooms.values(), ...addedRooms])
            : addedRooms;
        pendingSummaryRooms.clear();
        rooms.forEach((room) => pendingSummaryRooms.set(room.roomId, room));
      }
      const shouldScanAddedRoomsImmediately = store.get(crossRoomThreadIndexAtom).bootstrapped;
      if (shouldScanAddedRoomsImmediately) {
        addedRooms.forEach(enqueueRoomThreads);
        scheduleSummaryHydration();
      } else {
        scheduleRoomBootstrap(addedRooms);
      }
      if (nextRooms.size === 0 && bootstrapRooms.size === 0 && idleHandle === undefined) {
        setSnapshot((current) =>
          current.bootstrapped ? current : { ...current, bootstrapped: true }
        );
      }
    };

    controllerRef.current = { syncJoinedRooms };
    syncJoinedRooms(joinedRoomIdsRef.current);

    const handleMembership = (room: Room) => {
      if (room.getMyMembership?.() === 'join') {
        if (mx.getRoom(room.roomId) !== room) return;
        syncJoinedRooms(joinedRoomIdsRef.current);
        enqueueRoomThreads(room);
        return;
      }

      if (roomDisposers.get(room.roomId)?.room !== room) return;
      removeRoomListeners(room.roomId);
      removeRoomFromIndex(room.roomId);
    };

    const handlePinChange = (room: Room) => {
      if (mx.getRoom(room.roomId) !== room || !roomDisposers.has(room.roomId)) return;
      enqueueRoomThreads(room);
      store.get(crossRoomThreadIndexAtom).entries.forEach((entry) => {
        if (entry.roomId === room.roomId) enqueueThread(room.roomId, entry.threadRootId);
      });
    };
    const unsubscribePendingPins = subscribePendingPins(handlePinChange);
    const unsubscribePendingTags = subscribePendingThreadTags((room, threadRootId) => {
      if (mx.getRoom(room.roomId) === room) enqueueThread(room.roomId, threadRootId);
    });
    const unsubscribeReceiptProof = onReceiptProofHydrated(mx, (roomId) => {
      if (!roomDisposers.has(roomId)) return;
      const room = mx.getRoom(roomId);
      if (room) enqueueRoomThreads(room);
    });
    const unsubscribeMainReceiptTarget = onMainReceiptTargetChanged(mx, enqueueMainReceiptRoots);
    // The card is unread if either the root or its replies are unread. A locally seen root
    // can change after the reply receipt, with no SDK event to refresh the live entry.
    const unsubscribeSeenRoots = onSeenThreadRootsChange((roomId, rootId, reason) => {
      // The receipt already refreshed the roots covered by a local prune.
      if (reason === 'forget') return;
      const room = roomDisposers.get(roomId)?.room;
      if (!room) return;
      if (rootId) enqueueThread(roomId, rootId);
      else enqueueRoomThreads(room);
    });

    const refreshBackgroundJobs = (room: Room, reconcileEntries = true) => {
      const states = roomThreadBackgroundJobs(room);
      if (lastBackgroundJobs.get(room) === states) return;
      lastBackgroundJobs.set(room, states);
      if (!reconcileEntries) return;
      // Lazy member state can arrive unchanged with every sync. Only rebuild roots whose
      // workflow flags actually changed, including jobs that disappeared from state.
      store.get(crossRoomThreadIndexAtom).entries.forEach((entry) => {
        if (entry.roomId !== room.roomId) return;
        const next = states.get(entry.threadRootId);
        const previous = entry.threadRecord.status;
        if (
          !!next?.hasBackgroundJob !== !!previous.hasBackgroundJob ||
          !!next?.hasBackgroundApproval !== !!previous.hasBackgroundApproval
        ) {
          enqueueThread(room.roomId, entry.threadRootId);
        }
      });
    };

    const refreshRoomRuns = (room: Room, reconcileEntries = true) => {
      refreshBackgroundJobs(room, reconcileEntries);
      activeRunsRefreshers.get(room.roomId)?.(reconcileEntries);
    };

    const handleMembers = (_event: MatrixEvent, roomState: { roomId?: string }) => {
      const room = roomState.roomId ? mx.getRoom(roomState.roomId) : undefined;
      if (room && roomDisposers.has(room.roomId)) refreshRoomRuns(room);
    };

    const handleStateEvent = (event: MatrixEvent, roomState: { roomId?: string }) => {
      const type = event.getType();
      const pinsChanged = matchesEnum(type, StateEvent.RoomPinnedEvents);
      const jobsChanged = type === MINDROOM_BACKGROUND_JOBS_EVENT;
      const activeRunsChanged = type === MINDROOM_ACTIVE_RUNS_EVENT;
      const trustChanged = isAgentTrustStateEvent(type);
      const schedulesChanged = SCHEDULED_TASK_EVENT_TYPES.includes(type);
      if (
        type !== MINDROOM_THREAD_TAGS_EVENT &&
        !pinsChanged &&
        !jobsChanged &&
        !activeRunsChanged &&
        !trustChanged &&
        !schedulesChanged
      )
        return;
      const roomId =
        roomState?.roomId ?? (event as unknown as { getRoomId?: () => string }).getRoomId?.();
      if (!roomId) return;

      const room = mx.getRoom(roomId);
      if (!room || roomDisposers.get(roomId)?.room !== room) return;

      if (schedulesChanged) {
        scheduleWatchers.get(roomId)?.refresh();
      } else if (jobsChanged) {
        refreshBackgroundJobs(room);
      } else if (activeRunsChanged) {
        activeRunsRefreshers.get(room.roomId)?.();
      } else if (trustChanged) {
        refreshRoomRuns(room);
      } else if (pinsChanged) {
        handlePinChange(room);
      } else {
        const stateKey = event.getStateKey();
        if (typeof stateKey !== 'string') return;
        const parsed = parsePerTagStateKey(stateKey);
        const threadRootId = parsed?.threadRootId ?? stateKey;
        if (hasPendingThreadTags(room, threadRootId, parsed?.tagName)) {
          observePendingThreadTagEcho(room, event);
          const liveContent = getRoomThreadTagSnapshotMap(room).get(threadRootId)?.content;
          settlePendingThreadTags(room, threadRootId, liveContent ?? { tags: {} }, parsed?.tagName);
        }
        enqueueThread(room.roomId, threadRootId);
      }
    };

    const handleDecrypted = (event: MatrixEvent) => {
      const roomId = (event as unknown as { getRoomId?: () => string }).getRoomId?.();
      const room = roomId ? mx.getRoom(roomId) : undefined;
      if (!room) return;
      if (!roomDisposers.has(room.roomId)) return;

      enqueueThread(room.roomId, getThreadRelationRootId(event));
      const editedThreadRootId = getReplaceRelationTargetId(event);
      if (
        editedThreadRootId &&
        store
          .get(crossRoomThreadIndexAtom)
          .entries.has(getCrossRoomThreadIndexKey(room.roomId, editedThreadRootId))
      ) {
        enqueueThread(room.roomId, editedThreadRootId);
      } else if (editedThreadRootId) {
        enqueueTrackedEntriesContainingEventId(room, editedThreadRootId);
      }
      enqueueTrackedEntriesContainingEvent(room, event);
    };

    const handleReplaced = (event: MatrixEvent) => {
      // An edit's relation is pruned on redaction, and the SDK may choose its fallback later.
      // Keep the marker through a clear followed by a fallback, but leave new edits to Timeline.
      if (event.replacingEvent() && !revertingEdits.delete(event)) return;
      const room = mx.getRoom(event.getRoomId());
      if (room) trackedThreadChanges(room, event).forEach((id) => enqueueThread(room.roomId, id));
    };

    const refreshTrustWatchers = (roomId: string) => {
      const room = mx.getRoom(roomId);
      if (!room || !roomDisposers.has(roomId)) return;
      // The trust callback queues all affected entries below, including non-workflow changes.
      refreshRoomRuns(room, false);
      scheduleWatchers.get(roomId)?.refresh(false);
    };
    const unsubscribeTrust = subscribeAgentTrust((roomId) => {
      if (!isEffectCurrent()) return;
      // Trust can expose a deadline without a new run or schedule state event.
      if (roomId === undefined) roomDisposers.forEach((_, id) => refreshTrustWatchers(id));
      else refreshTrustWatchers(roomId);
      store.get(crossRoomThreadIndexAtom).entries.forEach((entry) => {
        if (roomId === undefined || entry.roomId === roomId) {
          enqueueThread(entry.roomId, entry.threadRootId);
        }
      });
    }, mx);
    const stopWaitingForActiveRuns = onActiveRunsLive(mx, () => {
      if (isEffectCurrent()) activeRunsRefreshers.forEach((refresh) => refresh());
    });
    mx.on(RoomEvent.MyMembership, handleMembership);
    mx.on(RoomStateEvent.Events, handleStateEvent);
    // Members fires after the SDK updates getMember(); Events fires before it.
    mx.on(RoomStateEvent.Members, handleMembers);
    mx.on(MatrixEventEvent.Decrypted, handleDecrypted);
    mx.on(MatrixEventEvent.Replaced, handleReplaced);

    return () => {
      disposed = true;
      if (idleHandle !== undefined) cancelIdle(idleHandle);
      if (summaryIdleHandle !== undefined) cancelIdle(summaryIdleHandle);
      coalescer.clear();
      unsubscribePendingPins();
      unsubscribePendingTags();
      unsubscribeReceiptProof();
      unsubscribeMainReceiptTarget();
      unsubscribeSeenRoots();
      unsubscribeTrust();
      stopWaitingForActiveRuns();
      if (controllerRef.current?.syncJoinedRooms === syncJoinedRooms) {
        controllerRef.current = undefined;
      }
      Array.from(roomDisposers.keys()).forEach(removeRoomListeners);
      mx.removeListener(RoomEvent.MyMembership, handleMembership);
      mx.removeListener(RoomStateEvent.Events, handleStateEvent);
      mx.removeListener(RoomStateEvent.Members, handleMembers);
      mx.removeListener(MatrixEventEvent.Decrypted, handleDecrypted);
      mx.removeListener(MatrixEventEvent.Replaced, handleReplaced);
    };
  }, [activeSession?.sessionId, mx, setSnapshot, store, userId]);

  useEffect(() => {
    controllerRef.current?.syncJoinedRooms(joinedRoomIds);
  }, [joinedRoomIds]);

  return store.get(crossRoomThreadIndexAtom);
};
