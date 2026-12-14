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
  const inFlight = useRef(new Map<string, Promise<void>>());
  const queued = useRef(new Set<string>());
  const running = useRef(false);
  const roomGeneration = useRef(0);

  useEffect(() => {
    roomGeneration.current += 1;
    warmed.current.clear();
    inFlight.current.clear();
    queued.current.clear();
    running.current = false;
  }, [room.roomId]);

  // Seed prewarming reads committed cache only. Engine owns proactive networking.
  useEffect(() => {
    if (priorityTargets.length === 0) return;

    for (const { threadId } of priorityTargets) {
      if (!warmed.current.has(threadId) && !inFlight.current.has(threadId))
        queued.current.add(threadId);
    }
    if (running.current) return;
    running.current = true;
    const generation = roomGeneration.current;
    const operation = syncEngine.persist.forRoom(room);
    const isCurrent = () => operation.isCurrent() && generation === roomGeneration.current;

    const drain = async () => {
      try {
        for (const threadId of queued.current) {
          if (!isCurrent()) return;
          queued.current.delete(threadId);
          if (warmed.current.has(threadId) || inFlight.current.has(threadId)) continue;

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
          inFlight.current.set(threadId, job);
          // A queued job can reject when the scheduler stops. Neither outcome may clear
          // a replacement job in a different room generation.
          await job.catch(() => undefined);
          if (generation === roomGeneration.current && inFlight.current.get(threadId) === job)
            inFlight.current.delete(threadId);
        }
      } finally {
        if (generation === roomGeneration.current) running.current = false;
      }
    };

    void drain().catch(() => undefined);
  }, [debugTraceId, mx, prefetchDepthRef, priorityTargets, room, sessionId, syncEngine]);
};
