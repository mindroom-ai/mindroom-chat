import { Direction, type MatrixClient, type MatrixEvent } from 'matrix-js-sdk';
import { persistRoomChunkWithPreferLive } from '../cache/eventRepository';
import {
  isCacheStoreWriteLeaseCurrent,
  loadRoomTailDiscontinuity,
  saveRoomChunkToCacheCommitted,
  type CacheStoreWriteLease,
} from '../cache/db';
import { readRoomOfflineProgress, updateRoomOfflineProgress } from '../cache/db/cacheStoreMeta';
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
  verifyHistory = false,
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
  verifyHistory?: boolean;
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
      const verification = verifyHistory
        ? await readRecallVerification(sessionId, roomId, observed.generation)
        : undefined;
      const progress = verification ?? (await readRoomOfflineProgress(sessionId, roomId));
      if (!observed.current()) return undefined;
      if (progress.exhausted || !current()) return { events: [], exhausted: !!progress.exhausted };
      if (admitPage && (!(await admitPage()) || !current())) return undefined;
      const reservation = reservePage(roomId);
      if (!reservation) return undefined;
      let committedCount = 0;
      try {
        // SDK room pagination can advance without retaining thread replies.
        // Only our own committed cursor proves independent offline coverage.
        const from = progress.nextToken ?? null;
        const response = await mx.createMessagesRequest(
          roomId,
          from,
          Math.min(200, reservation.limit),
          Direction.Backward
        );
        if (!current() || !observed.current()) return undefined;
        const next = response.end || null;
        if (next && (next === from || progress.recentTokens?.includes(next))) {
          throw new Error('History pagination did not advance');
        }
        const chunk = response.chunk ?? [];
        const checkpoint = {
          ...(markOpened ? { opened: true } : {}),
          nextToken: next,
          exhausted: !next,
          savedEvents: (progress.savedEvents ?? 0) + chunk.length,
          // Detect short server cursor cycles without growing every checkpoint.
          recentTokens: next ? [...(progress.recentTokens ?? []).slice(-7), next] : [],
        };
        const recallObservation = observed.forEvents(chunk, verification ? checkpoint : undefined);
        const offlineProgressPatch = !verification
          ? checkpoint
          : next
            ? undefined
            : (offline: typeof progress) =>
                offline.exhausted
                  ? {}
                  : {
                      ...checkpoint,
                      savedEvents: Math.max(checkpoint.savedEvents, offline.savedEvents ?? 0),
                    };
        if (chunk.length === 0) {
          const committed = verification
            ? await saveRoomChunkToCacheCommitted({
                sessionId,
                roomId,
                writeLease,
                recallObservation,
                offlineProgressPatch,
              })
            : await updateRoomOfflineProgress(sessionId, roomId, checkpoint, writeLease);
          if (!committed) throw new Error('History progress did not commit');
          return { events: [], exhausted: !next };
        }
        const gap = await loadRoomTailDiscontinuity(sessionId, roomId);
        if (!current() || !observed.current()) return undefined;
        const saved = await persistRoomChunkWithPreferLive({
          mx,
          sessionId,
          room,
          chunk,
          writeLease,
          beforeTokenForEarliest: response.end ?? null,
          roomTailLoaded: !gap,
          offlineProgressPatch,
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
