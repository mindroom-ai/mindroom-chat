import { useCallback, useEffect, useRef } from 'react';
import { MatrixEventEvent, RelationType, type MatrixEvent, type Room } from 'matrix-js-sdk';
import { usePageResume } from '../../lib/hooks/usePageResume';
import { releaseDetachedDecryptionsOnAbort } from '../../matrix/client/detachedEventDecryption';
import {
  collectKnownRedactedEventIds,
  stripRedactedRelationsFromRawEvent,
  withoutRawReplacement,
} from '../../matrix/eventRevision';
import { getNoticeTitle, isUndecrypted } from '../../matrix/protocol/threadSummary';
import { persistRoomChunkWithPreferLive } from '../../event-store/cache/eventRepository';
import { THREAD_BATCH_SIZE } from '../../event-store/cache/preloadSettings';
import { useSyncEngine, type SyncEngine, type BackfillScheduler } from '../../event-store/engine';
import { fetchThreadRelationPage } from '../../event-store/engine/threadRelationsFetcher';
import {
  captureThreadSummaryStateValidity,
  ensureThreadSummaryStateLoaded,
  getThreadSummaryStateSnapshot,
  isThreadSummaryStateLoaded,
} from '../../event-store/threads/threadSummaryState';
import { mapCachedPagesForOverview } from './threadOverviewCachedReplay';

// Titles are normally within about 100 direct events of the end; bound titleless reads.
const MAX_TITLE_PAGES = 5;
const drains = new WeakMap<BackfillScheduler, Map<string, ReturnType<typeof createDrain>>>();

function createDrain({ mx, scheduler, sessionId }: SyncEngine, room: Room) {
  const { roomId } = room;
  const lifetime = scheduler.abortSignal();
  const skipped = new Map<string, 'miss' | 'failure'>();
  const reread = new Set<string>();
  const waiting = new Map<string, () => void>();
  let order: readonly string[] = [];
  let running = false;
  const release = (copies: MatrixEvent[]) =>
    releaseDetachedDecryptionsOnAbort(mx, copies, AbortSignal.abort());
  lifetime.addEventListener(
    'abort',
    () => {
      waiting.forEach((stop) => stop());
      drains.get(scheduler)?.delete(roomId);
    },
    { once: true }
  );

  const watchKeys = (id: string, copies: MatrixEvent[]) => {
    const stop = () => {
      copies.forEach((copy) => copy.off(MatrixEventEvent.Decrypted, ready));
      waiting.delete(id);
      release(copies);
    };
    const ready = () => {
      if (copies.every(isUndecrypted)) return;
      stop();
      reread.add(id);
      kick();
    };
    waiting.set(id, stop);
    copies.forEach((copy) => copy.on(MatrixEventEvent.Decrypted, ready));
    ready();
  };

  const read = async (threadId: string, signal: AbortSignal, valid: () => boolean) => {
    let from: string | undefined;
    for (let i = 0; i < MAX_TITLE_PAGES; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      const page = await fetchThreadRelationPage(mx, roomId, threadId, RelationType.Thread, {
        from,
        signal,
        limit: THREAD_BATCH_SIZE,
      });
      signal.throwIfAborted();
      if (!valid()) return;
      const removed = collectKnownRedactedEventIds(room, page.chunk);
      const events = page.chunk
        .filter((raw) => !removed.has(raw.event_id))
        .map((raw) => ({
          ...raw,
          ...stripRedactedRelationsFromRawEvent(raw, removed),
          room_id: raw.room_id ?? roomId,
        }));
      const samples = new Map<string, MatrixEvent>();
      let unreadable = false;
      // eslint-disable-next-line no-await-in-loop
      const map = await mapCachedPagesForOverview(
        mx,
        room,
        new Map([[threadId, { events, hasMoreBefore: !!page.next_batch }]]),
        signal,
        (_, copy) => {
          if (!isUndecrypted(copy)) return false;
          unreadable = true;
          const key: unknown = copy.getWireContent().session_id;
          if (typeof key !== 'string' || samples.has(key)) return false;
          samples.set(key, copy);
          return true;
        }
      );
      if (signal.aborted || !valid()) {
        release([...samples.values()]);
        signal.throwIfAborted();
        return;
      }
      reread.delete(threadId);
      if (samples.size) watchKeys(threadId, [...samples.values()]);
      else if (unreadable) skipped.set(threadId, 'failure');
      for (const raw of events) {
        const event = map(raw);
        if (
          !event.isRelation(RelationType.Thread) ||
          event.threadRootId !== threadId ||
          event.getRoomId() !== roomId
        )
          continue;
        event.setUnsigned(withoutRawReplacement(event.event).unsigned ?? {});
        if (!getNoticeTitle(room, threadId, event, true)) continue;
        // Only the winning notice, not evidence of either end of the history.
        // eslint-disable-next-line no-await-in-loop
        await persistRoomChunkWithPreferLive({
          mx,
          room,
          sessionId,
          chunk: [raw],
          mappedEvents: [event],
          roomTailLoaded: false,
          roomScopeEventIds: new Set(),
        });
        if (!unreadable && !getThreadSummaryStateSnapshot(sessionId, roomId).has(threadId))
          skipped.set(threadId, 'miss');
        return;
      }
      if (unreadable) return;
      if (!page.next_batch || page.next_batch === from) break;
      from = page.next_batch;
    }
    reread.delete(threadId);
    skipped.set(threadId, 'miss');
  };

  const drain = async () => {
    const loaded = () => isThreadSummaryStateLoaded(sessionId, roomId);
    if (!loaded()) await ensureThreadSummaryStateLoaded(sessionId, roomId);
    const valid = captureThreadSummaryStateValidity(sessionId, roomId);
    const needsTitle = (id: string) =>
      !waiting.has(id) &&
      !skipped.has(id) &&
      (reread.has(id) || !getThreadSummaryStateSnapshot(sessionId, roomId).get(id)?.summaryText);
    while (!lifetime.aborted && valid() && loaded()) {
      const threadId = order.find(needsTitle);
      if (!threadId) break;
      // eslint-disable-next-line no-await-in-loop
      await scheduler
        .enqueue({
          roomId,
          threadId,
          kind: 'thread-title',
          priority: 2,
          execute: (signal) =>
            valid() && needsTitle(threadId) ? read(threadId, signal, valid) : Promise.resolve(),
        })
        .catch(() => {
          skipped.set(threadId, 'failure');
        });
    }
  };
  function kick() {
    if (running || lifetime.aborted) return;
    running = true;
    void drain()
      .catch(() => {})
      .finally(() => {
        running = false;
      });
  }
  return (ids: readonly string[], retry: boolean) => {
    order = ids;
    if (retry)
      skipped.forEach((reason, id) => {
        if (reason === 'failure') skipped.delete(id);
      });
    if (ids.length) kick();
  };
}

export const useEncryptedThreadTitles = (room: Room, orderedIds: readonly string[] | undefined) => {
  const engine = useSyncEngine();
  const latest = useRef(orderedIds);
  latest.current = orderedIds;
  const enabled = orderedIds !== undefined;
  const update = useCallback(
    (retry: boolean) => {
      if (!latest.current || !room.hasEncryptionStateEvent()) return;
      const { scheduler } = engine;
      const rooms = drains.get(scheduler) ?? new Map<string, ReturnType<typeof createDrain>>();
      drains.set(scheduler, rooms);
      const send = rooms.get(room.roomId) ?? createDrain(engine, room);
      rooms.set(room.roomId, send);
      send(latest.current, retry);
    },
    [engine, room]
  );
  const enter = useCallback(() => update(true), [update]);
  useEffect(enter, [enter, enabled]);
  useEffect(() => update(false), [orderedIds, update]);
  usePageResume(enter);
};
