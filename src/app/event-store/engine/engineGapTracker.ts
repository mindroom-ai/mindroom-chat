/**
 * ISSUE-207 P3.2: engine gap tracker.
 *
 * A limited sync can reset an existing room's unfiltered timeline.
 * A live sync can also install the first timeline of a room not in the SDK store, limited or not.
 * Both can leave a gap against cached history.
 * On PREPARED, the tracker resumes durable tail-discontinuity markers only for joined rooms.
 *
 * The tracker only MARKS and ENQUEUES. Executing the fill is the
 * gap-fill executor's job; it supersedes stale work by the marker's
 * markedAt/generation. The `gapFillsEnqueued` probe counter is the
 * AC13 evidence handle.
 */

import type { EventTimelineSet, MatrixClient, MatrixEvent, Room } from 'matrix-js-sdk';
import { Direction } from 'matrix-js-sdk';
import { countCacheProbe } from '../cache/cacheProbe';
import {
  getTailDiscontinuityGeneration,
  loadLatestCachedRoomEvents,
  loadRoomTailDiscontinuities,
  markRoomTailDiscontinuity,
  captureCacheStoreWriteLease,
  isCacheStoreWriteLeaseCurrent,
  type CacheStoreWriteLease,
  holdUnsavedRoomCacheGap,
} from '../cache/db';
import type { TailDiscontinuityMarker } from '../cache/db/cacheStoreDiscontinuity';

export type GapFillReason = 'limited-sync' | 'startup';

export type GapFillJob = {
  roomId: string;
  reason: GapFillReason;
  markedAt: number;
  prevBatch?: string | null;
  generation?: string;
};

export type EngineGapTrackerOptions = {
  mx: MatrixClient;
  sessionId: string;
  /** Runs (or coalesces) the fill of a marked gap: the gap-fill executor's `enqueue`. */
  enqueueGapFill: (job: GapFillJob) => void;
  /** Test hook: swap the durable marker writer. */
  markDiscontinuity?: typeof markRoomTailDiscontinuity;
  /** Test hook: swap the bulk durable marker reader used by handleSyncPrepared. */
  loadRoomDiscontinuities?: typeof loadRoomTailDiscontinuities;
  /** Test hook: control the pre-reset cache boundary snapshot. */
  loadCachedTail?: typeof loadLatestCachedRoomEvents;
  /** Called when this session's cache database cannot be opened due to VersionError. */
  onVersionError?: () => void;
  /** Test hook: override the wall-clock time. */
  now?: () => number;
};

export type EngineGapTracker = {
  handleTimelineReset(
    room: Room | undefined,
    timelineSet: EventTimelineSet | undefined,
    resetAllTimelines?: boolean
  ): void;
  handleNewJoinedRoom(room: Room, events: readonly MatrixEvent[]): void;
  handleRoomStored(room: Room): void;
  handleSyncPrepared(): Promise<void>;
  stop(): void;
};

const GAP_MARK_RETRY_BASE_MS = 1_000;
const GAP_MARK_RETRY_MAX_MS = 30_000;

const isVersionError = (error: unknown): boolean =>
  typeof error === 'object' &&
  error !== null &&
  (error as { name?: unknown }).name === 'VersionError';
export const GAP_FILL_OVERLAP_TAIL_LIMIT = 200;

/**
 * Unique event ids of a cached-tail page, in page order. Both the tracker
 * (marker write) and the executor (marker-less fallback snapshot) derive the
 * pre-gap boundary through this one helper so the two can never diverge.
 */
export const collectOverlapEventIds = (events: readonly { event_id?: unknown }[]): string[] => [
  ...new Set(
    events.flatMap((event) =>
      typeof event.event_id === 'string' && event.event_id.length > 0 ? [event.event_id] : []
    )
  ),
];

type PendingGapMark = {
  writeLease: CacheStoreWriteLease;
  marker: {
    markedAt: number;
    prevBatch?: string | null;
    generation: string;
    nextToken?: string | null;
    overlapEventIds?: string[];
  };
  overlapPromise?: Promise<string[] | undefined>;
  /** If present, this new timeline still needs a continuity check against the cached tail. */
  liveEventIds?: ReadonlySet<string | undefined>;
  failureCount: number;
  reported: boolean;
  retryTimer?: ReturnType<typeof globalThis.setTimeout>;
  /** Keeps readers off the cache across this gap until its marker is durable. */
  releaseUnsavedGap: () => void;
};

export const createEngineGapTracker = (options: EngineGapTrackerOptions): EngineGapTracker => {
  const enqueueGapFill = (
    roomId: string,
    reason: GapFillReason,
    marker: Pick<TailDiscontinuityMarker, 'markedAt' | 'prevBatch' | 'generation' | 'nextToken'>
  ): void => {
    countCacheProbe('gapFillsEnqueued');
    options.enqueueGapFill({
      roomId,
      reason,
      markedAt: marker.markedAt,
      prevBatch: marker.nextToken ?? marker.prevBatch,
      generation: getTailDiscontinuityGeneration(marker),
    });
  };
  const markDiscontinuity = options.markDiscontinuity ?? markRoomTailDiscontinuity;
  const loadRoomDiscontinuities = options.loadRoomDiscontinuities ?? loadRoomTailDiscontinuities;
  const loadCachedTail = options.loadCachedTail ?? loadLatestCachedRoomEvents;
  const now = options.now ?? (() => Date.now());
  const pendingMarks = new Map<string, PendingGapMark>();
  const markQueue = new Set<string>();
  let drainingMarks = false;
  let stopped = false;

  const reportPersistenceError = (error: unknown, pending: PendingGapMark): void => {
    if (pending.reported) return;
    pending.reported = true;
    const normalizedError =
      error instanceof Error ? error : new Error('Tail-discontinuity marker persistence failed.');
    // eslint-disable-next-line no-console
    console.error('[MindRoom gap tracker] Retrying an undurable timeline gap.', normalizedError);
  };

  const dropPendingMark = (roomId: string, pending: PendingGapMark): void => {
    if (stopped || pendingMarks.get(roomId) !== pending) return;
    if (pending.retryTimer) globalThis.clearTimeout(pending.retryTimer);
    pendingMarks.delete(roomId);
    markQueue.delete(roomId);
    pending.releaseUnsavedGap();
  };

  const isPendingActive = (roomId: string, pending: PendingGapMark): boolean => {
    if (stopped) return false;
    if (!isCacheStoreWriteLeaseCurrent(pending.writeLease)) {
      // A cleared room starts with an empty cache, so it no longer has a gap to record.
      dropPendingMark(roomId, pending);
      return false;
    }
    return pendingMarks.get(roomId) === pending;
  };

  const captureOverlap = (
    roomId: string,
    pending: PendingGapMark
  ): Promise<string[] | undefined> => {
    pending.overlapPromise ??= loadCachedTail(
      options.sessionId,
      roomId,
      GAP_FILL_OVERLAP_TAIL_LIMIT
    )
      .then((cachedTail) => collectOverlapEventIds(cachedTail.events))
      // Leave failed boundary reads unset rather than committing an empty [] boundary.
      .catch(() => undefined);
    return pending.overlapPromise;
  };

  const drainMarkQueue = async (): Promise<void> => {
    if (drainingMarks) return;
    drainingMarks = true;
    try {
      while (!stopped) {
        const next = markQueue.values().next();
        if (next.done) break;
        const roomId = next.value;
        markQueue.delete(roomId);
        const pending = pendingMarks.get(roomId);
        if (!pending || pending.retryTimer || !isPendingActive(roomId, pending)) continue;

        const overlapEventIds = await captureOverlap(roomId, pending);
        if (!isPendingActive(roomId, pending)) continue;
        const liveEventIds = pending.liveEventIds;
        if (
          liveEventIds &&
          overlapEventIds &&
          (overlapEventIds.length === 0 || overlapEventIds.some((id) => liveEventIds.has(id)))
        ) {
          dropPendingMark(roomId, pending);
          // Overlap rules out a new gap, but an older one may still need filling.
          const markers = await loadRoomDiscontinuities(options.sessionId, [roomId]).catch(
            () => undefined
          );
          if (
            stopped ||
            pendingMarks.has(roomId) ||
            !isCacheStoreWriteLeaseCurrent(pending.writeLease)
          ) {
            continue;
          }
          const marker = markers?.get(roomId);
          if (marker) enqueueGapFill(roomId, 'limited-sync', marker);
          continue;
        }

        try {
          const durableMarker = await markDiscontinuity(options.sessionId, roomId, {
            ...pending.marker,
            overlapEventIds,
          });
          if (!durableMarker || !isPendingActive(roomId, pending)) continue;
          pendingMarks.delete(roomId);
          pending.releaseUnsavedGap();
          enqueueGapFill(roomId, 'limited-sync', durableMarker);
        } catch (error: unknown) {
          if (!isPendingActive(roomId, pending)) continue;
          pending.failureCount += 1;
          reportPersistenceError(error, pending);
          if (isVersionError(error)) {
            // Keep the unsaved gap hold active for reader safety; a newer DB schema
            // cannot be opened until reload, so stop retrying for this engine.
            options.onVersionError?.();
            continue;
          }
          const retryDelay = Math.min(
            GAP_MARK_RETRY_BASE_MS * 2 ** (pending.failureCount - 1),
            GAP_MARK_RETRY_MAX_MS
          );
          pending.retryTimer = globalThis.setTimeout(() => {
            pending.retryTimer = undefined;
            enqueueMarkWork(roomId);
          }, retryDelay);
        }
      }
    } finally {
      drainingMarks = false;
      if (!stopped && markQueue.size > 0) void drainMarkQueue();
    }
  };

  const enqueueMarkWork = (roomId: string): void => {
    if (stopped) return;
    markQueue.add(roomId);
    void drainMarkQueue();
  };

  const handleTimelineReset = (
    room: Room | undefined,
    timelineSet: EventTimelineSet | undefined,
    _resetAllTimelines?: boolean
  ) => {
    if (stopped) return;
    if (!room || !timelineSet) return;
    // Only the room's UNFILTERED live timelineSet reset means "limited
    // sync". Thread timelineSets can reset for other reasons (thread
    // rebuild); those are not gap events.
    if (timelineSet !== room.getUnfilteredTimelineSet()) return;

    holdGap(room);
  };

  const holdGap = (room: Room, newTimeline?: readonly MatrixEvent[]) => {
    if (stopped) return;
    const prevBatch = room.getLiveTimeline().getPaginationToken(Direction.Backward);
    const markedAt = now();
    const marker = { markedAt, prevBatch };
    const generation = getTailDiscontinuityGeneration(marker);

    const previous = pendingMarks.get(room.roomId);
    if (previous?.retryTimer) globalThis.clearTimeout(previous.retryTimer);
    const previousIsCurrent = previous && isCacheStoreWriteLeaseCurrent(previous.writeLease);
    pendingMarks.set(room.roomId, {
      releaseUnsavedGap: holdUnsavedRoomCacheGap(options.sessionId, room.roomId),
      writeLease: captureCacheStoreWriteLease(options.sessionId, room.roomId),
      marker: {
        ...marker,
        generation,
        nextToken: prevBatch,
      },
      overlapPromise: previousIsCurrent ? previous.overlapPromise : undefined,
      // A pending reset is already a confirmed gap, so do not waive it on overlap.
      liveEventIds:
        newTimeline && (!previousIsCurrent || previous.liveEventIds)
          ? new Set(newTimeline.map((event) => event.getId()))
          : undefined,
      failureCount: 0,
      reported: false,
    });
    previous?.releaseUnsavedGap();
    if (newTimeline) markQueue.delete(room.roomId);
    else enqueueMarkWork(room.roomId);
  };

  // Hold before the SDK emits any timeline events, but don't start a fill until the room is stored.
  const handleNewJoinedRoom = (room: Room, events: readonly MatrixEvent[]) => holdGap(room, events);
  const handleRoomStored = (room: Room) => {
    if (pendingMarks.has(room.roomId)) enqueueMarkWork(room.roomId);
  };

  const handleSyncPrepared = async () => {
    if (stopped) return;
    const rooms = options.mx.getRooms?.() ?? [];
    const joinedRoomIds = rooms.flatMap((room) => {
      // Membership filter: only joined rooms. Left rooms have no live
      // tail worth filling.
      const membership = room.getMyMembership?.();
      return !membership || membership === 'join' ? [room.roomId] : [];
    });
    if (joinedRoomIds.length === 0) return;

    const markers = await loadRoomDiscontinuities(options.sessionId, joinedRoomIds);
    if (stopped) return;
    for (const roomId of joinedRoomIds) {
      const marker = markers.get(roomId);
      if (marker) enqueueGapFill(roomId, 'startup', marker);
    }
  };

  const stop = () => {
    stopped = true;
    markQueue.clear();
    pendingMarks.forEach(({ retryTimer, releaseUnsavedGap }) => {
      if (retryTimer) globalThis.clearTimeout(retryTimer);
      releaseUnsavedGap();
    });
    pendingMarks.clear();
  };

  return {
    handleTimelineReset,
    handleNewJoinedRoom,
    handleRoomStored,
    handleSyncPrepared,
    stop,
  };
};
