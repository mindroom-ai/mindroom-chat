import { useEffect, useRef, type MutableRefObject } from 'react';
import type { MatrixClient, Room } from 'matrix-js-sdk';
import { logTimelineDebug } from '../../diagnostics/timelineDebug';
import {
  createPreferLiveEventMapper,
  loadThreadCachedSnapshot,
} from '../../event-store/cache/eventRepository';
import { mergeThreadBackfillEvents } from '../../event-store/cache/threadCacheSnapshot';
import {
  getThreadOpenSeedSnapshot,
  saveThreadOpenSeedSnapshot,
} from '../../event-store/cache/threadOpenSeedCache';
import { MAX_THREAD_FETCH_ITERATIONS } from '../../event-store/engine/threadRelationsFetcher';
import { useSyncEngine } from '../../event-store/engine';

export const useThreadSeedPrewarmController = ({
  room,
  mx,
  sessionId,
  prefetchDepthRef,
  priorityTargets,
  debugTraceId,
}: {
  room: Room;
  mx: MatrixClient;
  sessionId: string;
  prefetchDepthRef: MutableRefObject<number>;
  priorityTargets: { threadId: string }[];
  debugTraceId: string;
}): void => {
  const syncEngine = useSyncEngine();
  const warmed = useRef(new Set<string>());
  const activeId = useRef<string>(undefined);
  const queued = useRef(new Set<string>());
  const roomGeneration = useRef(0);

  useEffect(() => {
    roomGeneration.current += 1;
    warmed.current.clear();
    activeId.current = undefined;
    queued.current.clear();
  }, [room.roomId]);

  // Seed prewarming reads committed cache only. Engine owns proactive networking.
  useEffect(() => {
    if (priorityTargets.length === 0) return;

    for (const { threadId } of priorityTargets) {
      if (!warmed.current.has(threadId) && threadId !== activeId.current)
        queued.current.add(threadId);
    }
    if (activeId.current !== undefined) return;
    const generation = roomGeneration.current;
    const operation = syncEngine.persist.forRoom(room);
    const isCurrent = () => operation.isCurrent() && generation === roomGeneration.current;

    const drain = async () => {
      try {
        // Set iteration picks up targets added by a later render while a job is awaited.
        for (const threadId of queued.current) {
          if (!isCurrent()) return;
          queued.current.delete(threadId);
          if (warmed.current.has(threadId)) continue;
          activeId.current = threadId;

          logTimelineDebug(debugTraceId, 'room-thread-seed-prewarm-start', { threadId });
          const job = syncEngine.scheduler.enqueue<void>({
            roomId: room.roomId,
            threadId,
            kind: 'thread-seed',
            priority: 3,
            execute: async (signal) => {
              try {
                const cached = await loadThreadCachedSnapshot({
                  sessionId,
                  roomId: room.roomId,
                  threadId,
                  limit: prefetchDepthRef.current,
                  maxPages: MAX_THREAD_FETCH_ITERATIONS,
                  mapEvent: createPreferLiveEventMapper(room, mx.getEventMapper()),
                });
                if (signal.aborted || !isCurrent()) return;

                const events = cached?.events ?? [];
                if (events.length > 0) {
                  const seed = mergeThreadBackfillEvents(
                    getThreadOpenSeedSnapshot(room, threadId),
                    events
                  );
                  saveThreadOpenSeedSnapshot(room, threadId, seed);
                  logTimelineDebug(debugTraceId, 'room-thread-seed-prewarm-complete', {
                    cachedCount: events.length,
                    seedCount: seed.length,
                    threadId,
                  });
                } else {
                  logTimelineDebug(debugTraceId, 'room-thread-seed-prewarm-empty', { threadId });
                }
                warmed.current.add(threadId);
              } catch (error) {
                logTimelineDebug(debugTraceId, 'room-thread-seed-prewarm-error', {
                  error: error instanceof Error ? error.message : String(error),
                  threadId,
                });
              }
            },
          });
          // A queued job can reject when the scheduler stops. Keep draining this generation.
          await job.catch(() => undefined);
        }
      } finally {
        if (generation === roomGeneration.current) activeId.current = undefined;
      }
    };

    void drain().catch(() => undefined);
  }, [debugTraceId, mx, prefetchDepthRef, priorityTargets, room, sessionId, syncEngine]);
};
