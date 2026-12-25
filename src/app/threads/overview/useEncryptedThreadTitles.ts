import { useCallback, useEffect } from 'react';
import { MatrixEventEvent, RelationType, type MatrixEvent, type Room } from 'matrix-js-sdk';
import { useLatestRef } from '../../lib/hooks/useLatestRef';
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
import { useSyncEngine, type SyncEngine } from '../../event-store/engine';
import { fetchThreadRelationPage } from '../../event-store/engine/threadRelationsFetcher';
import {
  captureThreadSummaryStateValidity,
  ensureThreadSummaryStateLoaded,
  getThreadSummaryStateSnapshot,
  isThreadSummaryStateLoaded,
  storeThreadSummaryInState,
} from '../../event-store/threads/threadSummaryState';
import { mapCachedPagesForOverview } from './threadOverviewCachedReplay';

// Titles are normally within about 100 direct events of the end; bound titleless reads.
const MAX_TITLE_PAGES = 5;
type RoomDrains = Map<string, ReturnType<typeof createDrain>>;
const drains = new WeakMap<AbortSignal, RoomDrains>();

function createDrain({ mx, scheduler, sessionId }: SyncEngine, room: Room) {
  const { roomId } = room;
  const lifetime = scheduler.abortSignal();
  const misses = new Set<string>();
  const failed = new Set<string>();
  const reread = new Set<string>();
  const waiting = new Map<string, () => void>();
  let order: readonly string[] = [];
  let running = false;
  let saves = Promise.resolve();
  const release = (copies: MatrixEvent[]) =>
    releaseDetachedDecryptionsOnAbort(mx, copies, AbortSignal.abort());
  lifetime.addEventListener('abort', () => waiting.forEach((stop) => stop()));

  const watchKeys = (id: string, pending: MatrixEvent[], scanned?: Set<string>) => {
    // Match edits to their row before sampling one missing event per session.
    const samples = new Map<string, MatrixEvent>();
    for (const copy of pending) {
      const relation = copy.getRelation();
      const row = relation?.rel_type === RelationType.Replace ? relation.event_id : copy.getId();
      const key: unknown = copy.getWireContent().session_id;
      if (typeof key === 'string' && !samples.has(key) && (!scanned || (row && scanned.has(row)))) {
        samples.set(key, copy);
      } else release([copy]);
    }
    if (!samples.size) {
      if (!scanned) failed.add(id);
      return;
    }
    const copies = [...samples.values()];
    const stop = () => {
      copies.forEach((copy) => copy.off(MatrixEventEvent.Decrypted, ready));
      waiting.delete(id);
      release(copies);
    };
    const ready = () => {
      if (copies.every(isUndecrypted)) return;
      stop();
      reread.add(id);
      void kick();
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
      const pending: MatrixEvent[] = [];
      // eslint-disable-next-line no-await-in-loop
      const map = await mapCachedPagesForOverview(
        mx,
        room,
        new Map([[threadId, { events, hasMoreBefore: !!page.next_batch }]]),
        signal,
        (_, copy) => {
          if (!isUndecrypted(copy)) return false;
          pending.push(copy);
          return true;
        }
      );
      if (signal.aborted || !valid()) {
        release(pending);
        signal.throwIfAborted();
        return;
      }
      reread.delete(threadId);
      const scanned = pending.length ? new Set<string>() : undefined;
      for (const raw of events) {
        scanned?.add(raw.event_id);
        const event = map(raw);
        if (event.getRoomId() !== roomId || event.threadRootId !== threadId) continue;
        if (!event.isRelation(RelationType.Thread)) continue;
        event.setUnsigned(withoutRawReplacement(event.event).unsigned ?? {});
        const title = getNoticeTitle(room, threadId, event, true);
        if (!title) continue;
        if (scanned) watchKeys(threadId, pending, scanned);
        storeThreadSummaryInState(sessionId, roomId, threadId, title);
        // Serialize only the writes. Redaction or a newer title can retire a queued notice.
        saves = saves
          .then(async () => {
            if (lifetime.aborted || !valid() || summary(threadId) !== title) return;
            await persistRoomChunkWithPreferLive({
              mx,
              room,
              sessionId,
              chunk: [raw],
              roomTailLoaded: false,
              roomScopeEventIds: new Set(),
            });
          })
          .catch(() => {});
        return;
      }
      if (pending.length) return watchKeys(threadId, pending);
      if (!page.next_batch || page.next_batch === from) break;
      from = page.next_batch;
    }
    misses.add(threadId);
  };

  const summary = (id: string) => getThreadSummaryStateSnapshot(sessionId, roomId).get(id);
  const needsTitle = (id: string) =>
    !waiting.has(id) &&
    !misses.has(id) &&
    !failed.has(id) &&
    (reread.has(id) || !summary(id)?.summaryText);
  async function kick() {
    if (running || lifetime.aborted) return;
    running = true;
    try {
      const loaded = () => isThreadSummaryStateLoaded(sessionId, roomId);
      if (!loaded()) await ensureThreadSummaryStateLoaded(sessionId, roomId);
      const valid = captureThreadSummaryStateValidity(sessionId, roomId);
      while (!lifetime.aborted && valid() && loaded()) {
        const threadId = order.find(needsTitle);
        if (!threadId) return;
        // eslint-disable-next-line no-await-in-loop
        await scheduler
          .enqueue({
            roomId,
            threadId,
            kind: 'thread-title',
            priority: 2,
            execute: async (signal) => {
              if (valid() && needsTitle(threadId)) await read(threadId, signal, valid);
            },
          })
          .catch(() => failed.add(threadId));
      }
    } finally {
      running = false;
    }
  }
  return (ids: readonly string[], retry: boolean) => {
    order = ids;
    if (retry) failed.clear();
    if (ids.length) void kick();
  };
}

export const useEncryptedThreadTitles = (room: Room, orderedIds: readonly string[] | undefined) => {
  const engine = useSyncEngine();
  const enabled = orderedIds !== undefined;
  const update = useLatestRef((retry: boolean) => {
    if (!orderedIds || !room.hasEncryptionStateEvent()) return;
    const lifetime = engine.scheduler.abortSignal();
    const rooms: RoomDrains = drains.get(lifetime) ?? new Map();
    drains.set(lifetime, rooms);
    const send = rooms.get(room.roomId) ?? createDrain(engine, room);
    rooms.set(room.roomId, send);
    send(orderedIds, retry);
  });
  const enter = useCallback(() => update.current(true), [update]);
  useEffect(enter, [enter, enabled, engine, room]);
  useEffect(() => update.current(false), [orderedIds, update]);
  usePageResume(enter);
};
