/** Scheduler-owned /relations reads. Exact drains do not share the bounded prewarm job. */
import type { IEvent, MatrixClient, MatrixEvent, Room } from 'matrix-js-sdk';
import type { ThreadRelationPageResult } from './threadRelationsFetcher';
import type { BackfillJobPriority, BackfillScheduler } from './backfillScheduler';

const THREAD_BACKFILL_BATCH_SIZE = 200;

export type EnqueueThreadBackfillArgs = {
  readonly mx: MatrixClient;
  readonly scheduler: BackfillScheduler;
  readonly room: Room;
  readonly threadId: string;
  /**
   * Priority band. Callers that open a thread the user is looking at
   * pass 0; background resume-style callers pass a higher band (P4.4
   * overview-resume uses band 2).
   */
  readonly priority?: BackfillJobPriority;
  readonly drainToStart?: boolean;
  readonly mapEvent?: (raw: IEvent) => MatrixEvent;
  /** Optional cancellation for bounded background prewarm, not shared exact reads. */
  readonly shouldContinue?: () => boolean;
};

/**
 * Enqueue a thread-backfill fetch. Returns the scheduler's promise;
 * production callers await it to read `events` + `nextBatchToken`.
 * `null` is returned when the fetch aborted, failed on the first
 * page of a bounded fetch, or the bounded prewarm predicate flipped false. Same shape
 * `fetchAllThreadRelations` returns to its callers.
 */
export type ThreadBackfillResult = ThreadRelationPageResult | null;

export const enqueueThreadBackfillJob = (
  args: EnqueueThreadBackfillArgs
): Promise<ThreadBackfillResult> => {
  const {
    mx,
    scheduler,
    room,
    threadId,
    priority = 0,
    drainToStart,
    mapEvent,
    shouldContinue,
  } = args;
  return scheduler.enqueue<ThreadBackfillResult>({
    roomId: room.roomId,
    threadId,
    // Read-only history must not share mapped SDK instances with a cache-writing prewarm.
    kind: drainToStart
      ? 'thread-backfill-drain'
      : mapEvent
        ? 'thread-backfill-read'
        : 'thread-backfill',
    priority,
    execute: async (signal) => {
      if (signal.aborted) return null;
      const { fetchAllThreadRelations } = await import('./threadRelationsFetcher');
      if (signal.aborted) return null;
      return fetchAllThreadRelations(
        mx,
        room.roomId,
        threadId,
        THREAD_BACKFILL_BATCH_SIZE,
        // A caller may stop using a shared drain, but only the scheduler can cancel it.
        () => signal.aborted || (!drainToStart && !mapEvent && shouldContinue?.() === false),
        { drainToStart, mapEvent }
      );
    },
  });
};
