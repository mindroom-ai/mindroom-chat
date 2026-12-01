/**
 * ISSUE-207 P5.1 Commit 2: thread-backfill scheduler job producer.
 *
 * Routes full `/relations` drains through the P4.1 BackfillScheduler
 * under the `'thread-backfill'` kind. Background producers are bounded
 * since the 2026-07-06 open-path consolidation: the prewarm band
 * (`threadContentPrefetch.ts`) and the P4.4 overview-resume controller
 * share this dedup domain, so concurrent requests for the same thread
 * coalesce into one round-trip and both get the scheduler's
 * concurrency cap + cooperative abort for free. (The open-time
 * relations-backfill leg that used to be the third producer was
 * deleted — a thread open converges via the choke-point reconcile and
 * the SDK bootstrap + refreshLatestThreadSlice drain instead.)
 *
 * This producer is purely the network side of the fetch so the arch
 * guard for `/relations` can tighten (defined + imported only within
 * engine/**). A reconcile job on the same thread coexists (different
 * kind, different dedup domain, in-place divergence checks) — both
 * may run against the same thread but not the same (kind, thread)
 * key.
 */

import type { IEvent, MatrixClient, MatrixEvent, Room } from 'matrix-js-sdk';
import { fetchAllThreadRelations, type ThreadRelationPageResult } from './threadRelationsFetcher';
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
  /**
   * Optional predicate the executor polls between iterations —
   * complements the scheduler's AbortSignal. A component unmount can
   * short-circuit before the scheduler's abort propagates.
   */
  readonly shouldContinue?: () => boolean;
};

/**
 * Enqueue a thread-backfill fetch. Returns the scheduler's promise;
 * production callers await it to read `events` + `nextBatchToken`.
 * `null` is returned when the fetch aborted, failed on the first
 * page, or the shouldContinue predicate flipped false — same shape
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
      return fetchAllThreadRelations(
        mx,
        room.roomId,
        threadId,
        THREAD_BACKFILL_BATCH_SIZE,
        () => signal.aborted || shouldContinue?.() === false,
        { drainToStart, mapEvent }
      );
    },
  });
};
