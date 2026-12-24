import { useCallback, useEffect } from 'react';
import { MatrixEvent, MatrixEventEvent, RelationType, type IEvent, type Room } from 'matrix-js-sdk';
import { usePageResume } from '../../lib/hooks/usePageResume';
import { releaseDetachedDecryptionsOnAbort } from '../../matrix/client/detachedEventDecryption';
import {
  cloneRawEvent,
  getSerializedReplacementEvent,
  isSameSenderEditEvent,
} from '../../matrix/editEvent';
import {
  collectKnownRedactedEventIds,
  createIsKnownRedacted,
  withoutRawReplacement,
} from '../../matrix/eventRevision';
import { getNoticeTitle, isUndecrypted } from '../../matrix/protocol/threadSummary';
import { decryptWithoutCacheWriteThrough } from '../../event-store/cache/eventRepository';
import { THREAD_BATCH_SIZE } from '../../event-store/cache/preloadSettings';
import { useSyncEngine, type BackfillScheduler } from '../../event-store/engine';
import {
  fetchThreadRelationPage,
  MAX_THREAD_FETCH_ITERATIONS,
} from '../../event-store/engine/threadRelationsFetcher';
import {
  captureThreadSummaryStateValidity,
  ensureThreadSummaryStateLoaded,
  getThreadSummaryStateSnapshot,
  isThreadSummaryStateLoaded,
  storeThreadSummaryInState,
} from '../../event-store/threads/threadSummaryState';

const detachedNotices = (room: Room, threadId: string, chunk: IEvent[]) => {
  const redacted = createIsKnownRedacted(room, collectKnownRedactedEventIds(room, chunk));
  return chunk.flatMap((raw) => {
    const notice = new MatrixEvent(cloneRawEvent({ ...raw, room_id: raw.room_id ?? room.roomId }));
    const relation = notice.getRelation();
    if (relation?.rel_type !== RelationType.Thread || relation.event_id !== threadId) return [];
    if (notice.getRoomId() !== room.roomId || redacted(notice)) return [];
    const edit = getSerializedReplacementEvent(notice);
    // The raw bundle alone must not supply the title's edit ID or timestamp.
    notice.setUnsigned(withoutRawReplacement(notice.event).unsigned ?? {});
    const events = [notice];
    const replacement = edit?.getRelation();
    if (
      isSameSenderEditEvent(notice, edit) &&
      edit.getRoomId() === room.roomId &&
      !redacted(edit) &&
      replacement?.rel_type === RelationType.Replace &&
      replacement.event_id === notice.getId()
    ) {
      notice.makeReplaced(edit);
      events.push(edit);
    }
    return [{ notice, events }];
  });
};

const missesBySession = new WeakMap<BackfillScheduler, Set<string>>();

// Rust crypto retries the detached copies in place when a missing key arrives.
const onReadable = (events: MatrixEvent[], read: () => void) => {
  const onDecrypted = () => {
    if (events.some(isUndecrypted)) return;
    events.forEach((event) => event.off(MatrixEventEvent.Decrypted, onDecrypted));
    read();
  };
  events.forEach((event) => event.on(MatrixEventEvent.Decrypted, onDecrypted));
};

export const useEncryptedThreadTitles = (room: Room, orderedIds: readonly string[] | undefined) => {
  const { mx, scheduler, sessionId } = useSyncEngine();
  const request = useCallback(async () => {
    if (!orderedIds?.length || !room.hasEncryptionStateEvent()) return;
    const { roomId } = room;
    const lifetime = scheduler.abortSignal();
    const valid = captureThreadSummaryStateValidity(sessionId, roomId);
    if (!isThreadSummaryStateLoaded(sessionId, roomId))
      await ensureThreadSummaryStateLoaded(sessionId, roomId);
    if (lifetime.aborted || !valid() || !isThreadSummaryStateLoaded(sessionId, roomId)) return;

    const misses = missesBySession.get(scheduler) ?? new Set<string>();
    missesBySession.set(scheduler, misses);
    const hasTitle = (id: string) =>
      !!getThreadSummaryStateSnapshot(sessionId, roomId).get(id)?.summaryText;
    for (const threadId of orderedIds) {
      const key = `${roomId}\0${threadId}`;
      if (misses.has(key) || hasTitle(threadId)) continue;
      const execute = async (job: AbortSignal) => {
        const current = () => !job.aborted && !lifetime.aborted && valid();
        if (!current() || hasTitle(threadId)) return;
        const publish = (notice: MatrixEvent) => {
          if (!current()) return false;
          const info = getNoticeTitle(room, threadId, notice, true);
          if (!info) return false;
          misses.delete(key);
          storeThreadSummaryInState(sessionId, roomId, threadId, info);
          return true;
        };
        let from: string | undefined;
        const visited = new Set<string>();
        for (let i = 0; i < MAX_THREAD_FETCH_ITERATIONS; i += 1) {
          // eslint-disable-next-line no-await-in-loop
          const page = await fetchThreadRelationPage(mx, roomId, threadId, RelationType.Thread, {
            from,
            signal: job,
            limit: THREAD_BATCH_SIZE,
          });
          if (!current()) return;
          const rows = detachedNotices(room, threadId, page.chunk);
          const events = rows.flatMap((row) => row.events);
          // eslint-disable-next-line no-await-in-loop
          await Promise.all(events.map((event) => decryptWithoutCacheWriteThrough(mx, event)));
          const pending = events.filter(isUndecrypted);
          if (pending.length)
            releaseDetachedDecryptionsOnAbort(mx, pending, job.aborted ? job : lifetime);
          if (!current()) return;
          for (const row of rows) {
            const unreadable = row.events.filter(isUndecrypted);
            if (unreadable.length) onReadable(unreadable, () => publish(row.notice));
            else if (publish(row.notice)) return;
          }
          from = page.next_batch ?? undefined;
          if (!from || visited.has(from) || hasTitle(threadId)) break;
          visited.add(from);
        }
        if (!hasTitle(threadId)) misses.add(key);
      };
      // Shared work outlives the list. Failures remain eligible on the next entry or resume.
      void scheduler
        .enqueue({ roomId, threadId, kind: 'thread-title', priority: 2, execute })
        .catch(() => {});
    }
  }, [mx, orderedIds, room, scheduler, sessionId]);

  const start = useCallback(() => void request(), [request]);
  useEffect(start, [start]);
  usePageResume(start);
};
