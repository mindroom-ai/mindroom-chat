import { isOtherRoomEvent } from '../cache/db/cacheStoreNormalize';
import { Direction, type MatrixClient, type MatrixEvent } from 'matrix-js-sdk';
import { persistRoomChunkWithPreferLive } from '../cache/eventRepository';
import {
  isCacheStoreWriteLeaseCurrent,
  loadRoomTailDiscontinuity,
  saveRoomChunkToCacheCommitted,
  type CacheStoreWriteLease,
} from '../cache/db';
import { readRoomOfflineProgress } from '../cache/db/cacheStoreMeta';
import {
  captureRecallObservation,
  readRecallVerification,
} from '../cache/db/cacheStoreRecallAccess';
import type { BackfillScheduler } from './backfillScheduler';

export type ReserveHistoryPage = (
  roomId: string
) => { limit: number; settle: (committedCount: number) => void } | undefined;

export type HistoryPage = { events: MatrixEvent[]; exhausted: boolean };

/** One scheduler turn, one committed page. The controller queues continuation
 * only after this promise settles, leaving foreground jobs a free slot. */
export const enqueueRoomDeepHistoryJob = ({
  mx,
  sessionId,
  scheduler,
  roomId,
  writeLease,
  canRun,
  reservePage,
  skipEvictionCheck,
  admitPage,
  markOpened = true,
  verificationGeneration,
}: {
  mx: MatrixClient;
  sessionId: string;
  scheduler: BackfillScheduler;
  roomId: string;
  writeLease: CacheStoreWriteLease;
  canRun: () => boolean;
  reservePage: ReserveHistoryPage;
  skipEvictionCheck?: boolean;
  admitPage?: () => Promise<boolean>;
  markOpened?: boolean;
  verificationGeneration?: string;
}): Promise<HistoryPage | undefined> =>
  scheduler.enqueue({
    roomId,
    kind: 'room-deep-history',
    priority: 4,
    execute: async (signal) => {
      const current = () =>
        !signal.aborted && isCacheStoreWriteLeaseCurrent(writeLease) && canRun();
      const room = mx.getRoom(roomId);
      if (!room || !current()) return undefined;
      const observed = await captureRecallObservation(sessionId, mx, room);
      if (
        !observed.current() ||
        (verificationGeneration && observed.generation !== verificationGeneration)
      )
        return;
      const verification = verificationGeneration
        ? await readRecallVerification(sessionId, roomId, verificationGeneration)
        : undefined;
      // A search-only request must never fall back to the ordinary checkpoint.
      if (verificationGeneration && !verification) return;
      const offline = verification ? undefined : await readRoomOfflineProgress(sessionId, roomId);
      const progress = verification ?? offline;
      if (!progress) return;
      if (progress.exhausted || !current()) return { events: [], exhausted: !!progress.exhausted };
      if (admitPage && (!(await admitPage()) || !current())) return undefined;
      const reservation = reservePage(roomId);
      if (!reservation) return undefined;
      let committedCount = 0;
      try {
        if (!current() || !observed.current()) return;
        // SDK room pagination can advance without retaining thread replies.
        // Only our own committed cursor proves independent offline coverage.
        const from = progress.nextToken ?? null;
        const response = await mx.createMessagesRequest(
          roomId,
          from,
          Math.min(200, reservation.limit),
          Direction.Backward
        );
        if (!current()) return;
        const next = response.end || null;
        if (next && (next === from || progress.recentTokens?.includes(next))) {
          throw new Error('History pagination did not advance');
        }
        const chunk = (response.chunk ?? []).filter((event) => !isOtherRoomEvent(event, roomId));
        const gap =
          verification ||
          (chunk.length > 0 && (await loadRoomTailDiscontinuity(sessionId, roomId)));
        if (!current() || !(await observed.settle()) || !current()) return;
        // Detect short server cursor cycles without growing the checkpoint.
        const recentTokens = next ? [...(progress.recentTokens ?? []).slice(-7), next] : [];
        const observation = observed.forEvents(
          chunk,
          verification
            ? next
              ? { nextToken: next, recentTokens }
              : { exhausted: true }
            : undefined
        );
        const recallObservation = observation
          ? {
              ...observation,
              current: () => current() && observation.current(),
            }
          : null;
        if (verification && !recallObservation) return;
        const checkpoint = offline && {
          ...(markOpened ? { opened: true } : {}),
          nextToken: next,
          exhausted: !next,
          savedEvents: (offline.savedEvents ?? 0) + chunk.length,
          recentTokens,
        };
        if (chunk.length === 0) {
          const committed = await saveRoomChunkToCacheCommitted({
            sessionId,
            roomId,
            writeLease,
            offlineProgressPatch: checkpoint,
            recallObservation,
          });
          if (!committed) throw new Error('History progress did not commit');
          return { events: [], exhausted: !next };
        }
        const saved = await persistRoomChunkWithPreferLive({
          mx,
          sessionId,
          room,
          chunk,
          writeLease,
          beforeTokenForEarliest: verification ? undefined : (response.end ?? null),
          roomTailLoaded: !gap,
          offlineProgressPatch: checkpoint,
          recallObservation,
          skipEvictionCheck,
        });
        committedCount = chunk.length;
        return current() ? { events: saved?.events ?? [], exhausted: !next } : undefined;
      } finally {
        reservation.settle(committedCount);
      }
    },
  });
