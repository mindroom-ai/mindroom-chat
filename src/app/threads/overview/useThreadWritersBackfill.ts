/**
 * Completes who wrote in each of the room's threads (`threadWriters`): first from the event
 * cache, then, once the People filter is in use, from the server's `/relations` for the threads
 * still missing replies. A thread known only from the server's thread list carries its root and
 * newest reply, so without this the People filter misses everyone who wrote only in the middle.
 */
import { useEffect, useRef } from 'react';
import type { MatrixClient, Room } from 'matrix-js-sdk';
import { afterNextPaint } from '../../lib/nextPaint';
import {
  getCachedThreadWriteVersion,
  loadLatestCachedThreadEventsBatch,
} from '../../event-store/cache/eventRepository';
import { useSyncEngine } from '../../event-store/engine';
import type { PersistThreadEventCache } from '../../event-store/engine/enginePersistFacade';
import { getPreferredVisibleThreadReplyEvents } from '../../event-store/threads/threadUtils';
import {
  getThreadWriters,
  readRawThreadReplies,
  recordThreadWriters,
  type ThreadWriters,
} from '../../event-store/threads/threadWriters';
import type { ThreadRecord } from '../../event-store/threads/types';
import type { ThreadSummaryWriter } from '../../event-store/threads/threadSummaryState';
import { fetchAndPersistThreadContent } from '../open/threadContentPrefetch';
import type { FetchedRelationOverviewUpdateOptions } from './threadOverviewCacheHydration';

/** Threads per cache read, as the overview's own cache reads take them. */
const CACHE_BATCH_SIZE = 16;
/** The newest cached events read per thread: whole threads up to this size. */
const CACHE_EVENT_LIMIT = 200;

/**
 * The threads whose writers are not all known: replies the client has not read. A thread whose
 * replies the client holds, or whose replies were all read before, is complete.
 */
export const getThreadsMissingWriters = (
  room: Pick<Room, 'getThread'>,
  records: ReadonlyMap<string, ThreadRecord>,
  writers: ReadonlyMap<string, ThreadWriters>
): string[] => {
  const missing: string[] = [];
  records.forEach((record, rootId) => {
    const { replyCount } = record.status;
    if (replyCount <= 0 || writers.get(rootId)?.complete) return;
    if (getPreferredVisibleThreadReplyEvents(room.getThread(rootId)).length >= replyCount) return;
    missing.push(rootId);
  });
  return missing;
};

export type UseThreadWritersBackfillOptions = {
  room: Room;
  mx: MatrixClient;
  sessionId: string;
  /** The room's thread records before filtering. */
  records: ReadonlyMap<string, ThreadRecord>;
  /** Whether to ask the server for the threads the cache cannot complete (People in use). */
  fetchMissing: boolean;
  /** Takes every fetched page; the caller notes its writers. */
  onApplyThreadRelations: (options: FetchedRelationOverviewUpdateOptions) => void;
  onStoreThreadSummary: ThreadSummaryWriter;
  beginThreadCacheWrite: () => PersistThreadEventCache;
};

type CacheBackfill = {
  cacheRead: Map<string, number>;
  cacheDone: Set<string>;
  cacheComplete: Set<string>;
};
const cacheBackfills = new WeakMap<Room, Map<string, CacheBackfill>>();

const getCacheBackfill = (room: Room, sessionId: string): CacheBackfill => {
  let sessions = cacheBackfills.get(room);
  if (!sessions) cacheBackfills.set(room, (sessions = new Map()));
  let cache = sessions.get(sessionId);
  if (!cache) {
    cache = { cacheRead: new Map(), cacheDone: new Set(), cacheComplete: new Set() };
    sessions.set(sessionId, cache);
  }
  return cache;
};

type BackfillState = {
  room: Room;
  sessionId: string;
  cache: CacheBackfill;
  alive: boolean;
  fetching: boolean;
  scheduleCacheRead?: () => void;
  fetched: Set<string>;
};

export const useThreadWritersBackfill = (options: UseThreadWritersBackfillOptions): void => {
  const { room, sessionId, records, fetchMissing } = options;
  const engine = useSyncEngine();
  const latestRef = useRef({ ...options, engine });
  latestRef.current = { ...options, engine };
  const stateRef = useRef<BackfillState>(undefined);
  if (stateRef.current?.room !== room || stateRef.current.sessionId !== sessionId) {
    stateRef.current = {
      room,
      sessionId,
      cache: getCacheBackfill(room, sessionId),
      alive: true,
      fetching: false,
      fetched: new Set(),
    };
  }
  const state = stateRef.current;
  const { cacheRead, cacheDone, cacheComplete } = state.cache;

  /** Asks the server for each thread not asked yet, in the thread inventory band. */
  const fetchThreads = useRef((ids: string[]) => {
    const current = stateRef.current;
    if (!current?.alive || !current.fetching) return;
    const { mx, engine: syncEngine } = latestRef.current;
    const proceed = () => current.alive && current.fetching;
    ids.forEach((rootId) => {
      if (current.fetched.has(rootId)) return;
      current.fetched.add(rootId);
      void fetchAndPersistThreadContent({
        mx,
        scheduler: syncEngine.scheduler,
        room: current.room,
        threadId: rootId,
        priority: 3,
        shouldContinue: proceed,
        beginThreadCacheWrite: () => latestRef.current.beginThreadCacheWrite(),
        onApplyThreadRelations: (page) => latestRef.current.onApplyThreadRelations(page),
        onStoreThreadSummary: (...args) => latestRef.current.onStoreThreadSummary(...args),
      }).then(
        (result) => {
          // A fetch stopped by leaving the room or People is asked again next time.
          if (!result && !proceed()) current.fetched.delete(rootId);
        },
        () => undefined
      );
    });
  }).current;

  // Each effect lifetime owns its pending reads, even when StrictMode replays the same mount.
  useEffect(() => {
    state.alive = true;
    let cancelled = false;
    let cancelWork: (() => void) | undefined;
    const pending = new Map<string, number>();
    const versionOf = (rootId: string) =>
      getCachedThreadWriteVersion(sessionId, room.roomId, rootId);
    const readCache = async (available: ReadonlyMap<string, ThreadRecord>) => {
      const ids = getThreadsMissingWriters(room, available, getThreadWriters(room)).filter(
        (rootId) => cacheRead.get(rootId) !== versionOf(rootId)
      );
      for (let offset = 0; offset < ids.length && !cancelled; offset += CACHE_BATCH_SIZE) {
        const batch = ids.slice(offset, offset + CACHE_BATCH_SIZE).filter((rootId) => {
          // Capture before issuing the read: a write can commit before the result is applied.
          const version = versionOf(rootId);
          if (cacheRead.get(rootId) === version) return false;
          cacheRead.set(rootId, version);
          pending.set(rootId, version);
          return true;
        });
        if (!batch.length) continue;
        // eslint-disable-next-line no-await-in-loop
        const pages = await loadLatestCachedThreadEventsBatch(
          sessionId,
          room.roomId,
          batch,
          CACHE_EVENT_LIMIT
        ).catch(() => undefined);
        if (cancelled) return;
        pages?.forEach((page, rootId) => {
          if (page.events.length === 0) return;
          const { replyCount, writerIds } = readRawThreadReplies(page.events, rootId);
          const complete =
            page.relationSnapshotComplete === true ||
            replyCount >= (latestRef.current.records.get(rootId)?.status.replyCount ?? 0);
          recordThreadWriters(room, rootId, writerIds, complete);
          if (complete) cacheComplete.add(rootId);
        });
        batch.forEach((rootId) => {
          pending.delete(rootId);
          cacheDone.add(rootId);
        });
        fetchThreads(batch.filter((rootId) => !cacheComplete.has(rootId)));
        if (offset + CACHE_BATCH_SIZE < ids.length) {
          // eslint-disable-next-line no-await-in-loop
          await new Promise<void>((resolve) => {
            setTimeout(resolve, 0);
          });
        }
      }
    };
    const scheduleCacheRead = () => {
      if (cancelled || cancelWork) return;
      cancelWork = afterNextPaint(() => {
        if (cancelled) return;
        const available = latestRef.current.records;
        void readCache(available).finally(() => {
          cancelWork = undefined;
          if (latestRef.current.records !== available) scheduleCacheRead();
        });
      });
    };
    state.scheduleCacheRead = scheduleCacheRead;
    return () => {
      cancelled = true;
      state.alive = false;
      state.scheduleCacheRead = undefined;
      cancelWork?.();
      // A new mount can pick up work that did not finish on this one.
      pending.forEach((version, id) => {
        if (cacheRead.get(id) === version) cacheRead.delete(id);
      });
    };
  }, [cacheComplete, cacheDone, cacheRead, fetchThreads, room, sessionId, state]);

  useEffect(() => {
    state.scheduleCacheRead?.();
  }, [records, state]);

  // Then the server, while People is in use, for the threads the cache could not complete.
  useEffect(() => {
    state.fetching = fetchMissing;
    if (!fetchMissing) return;
    fetchThreads(
      getThreadsMissingWriters(room, records, getThreadWriters(room)).filter(
        (rootId) => cacheDone.has(rootId) && !cacheComplete.has(rootId)
      )
    );
  }, [cacheComplete, cacheDone, fetchMissing, fetchThreads, records, room, state]);
};
