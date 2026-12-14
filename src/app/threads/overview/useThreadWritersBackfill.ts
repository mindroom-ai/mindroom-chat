/**
 * Completes who wrote in each of the room's threads (`threadWriters`): first from the event
 * cache, then, once the People filter is in use, from the server's `/relations` for the threads
 * still missing replies. A thread known only from the server's thread list carries its root and
 * newest reply, so without this the People filter misses everyone who wrote only in the middle.
 */
import { useEffect, useRef } from 'react';
import { MatrixEvent, type IEvent, type MatrixClient, type Room } from 'matrix-js-sdk';
import { afterNextPaint } from '../../lib/nextPaint';
import { abortableDelay } from '../../lib/waitForScheduledWork';
import { useAgentTrustVersion } from '../../matrix/hooks/useAgentTrustVersion';
import { getAgentTrustVersion } from '../../matrix/protocol/agentTrustStore';
import { waitForInteractionIdle } from '../../navigation/interactionIdle';
import {
  loadLatestCachedThreadEventsBatch,
  type CachedThreadEventPage,
} from '../../event-store/cache/eventRepository';
import { readOnlyEventMapper } from '../../event-store/sdk/readOnlyEventMapper';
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
import { fetchAndPersistThreadContent } from '../open/threadContentPrefetch';
import type { FetchedRelationOverviewUpdateOptions } from './threadOverviewCacheHydration';

/** Threads per cache read, as the overview's own cache reads take them. */
const CACHE_BATCH_SIZE = 16;
/** The newest cached events read per thread: whole threads up to this size. */
const CACHE_EVENT_LIMIT = 200;
const CACHE_WORK_BUDGET_MS = 12;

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
  /** Whether to ask the server for missing writers when a filter needs them. */
  fetchMissing: boolean;
  /** Takes every fetched page; the caller notes its writers. */
  onApplyThreadRelations: (options: FetchedRelationOverviewUpdateOptions) => void;
  beginThreadCacheWrite: () => PersistThreadEventCache;
};

// The one-shot writers scan keeps the SDK notifications consumed by the existing title watcher.
export const mapCachedPagesForWriters = async (
  mx: Pick<MatrixClient, 'getEventMapper' | 'decryptEventIfNeeded'>,
  room: Room,
  pages: CachedThreadEventPage[]
): Promise<(rawEvent: IEvent) => MatrixEvent> => {
  const sdkMapper = mx.getEventMapper();
  // A display read must not merge a cached unsigned bundle into a held SDK event.
  const copy = (raw: IEvent) =>
    room.findEventById(raw.event_id) ? new MatrixEvent(raw) : sdkMapper(raw);
  if (!room.hasEncryptionStateEvent()) return copy;
  const mapped = new Map<string, MatrixEvent>();
  const mapper = (rawEvent: IEvent): MatrixEvent => {
    const known = rawEvent.event_id ? mapped.get(rawEvent.event_id) : undefined;
    if (known) return known;
    const event = copy(rawEvent);
    if (rawEvent.event_id) mapped.set(rawEvent.event_id, event);
    return event;
  };
  const readCopy = readOnlyEventMapper(room, mapper);
  const copies = pages.flatMap(({ rootEvent, events }) =>
    (rootEvent ? [rootEvent, ...events] : events).map((raw) => readCopy(raw as IEvent))
  );
  await Promise.allSettled(copies.map((event) => mx.decryptEventIfNeeded(event)));
  return mapper;
};

type BackfillState = {
  room: Room;
  sessionId: string;
  trustVersion: number;
  /** Settled cache checks on this mount; the value says whether all writers were found. */
  cacheRead: Map<string, boolean>;
  signal?: AbortSignal;
  fetching: boolean;
  scheduleCacheRead?: () => void;
  fetched: Set<string>;
};

export const useThreadWritersBackfill = (options: UseThreadWritersBackfillOptions): void => {
  const { room, sessionId, records, fetchMissing } = options;
  const trustVersion = useAgentTrustVersion(room.roomId, room.client);
  const engine = useSyncEngine();
  const latestRef = useRef({ ...options, engine });
  latestRef.current = { ...options, engine };
  const stateRef = useRef<BackfillState>(undefined);
  if (
    stateRef.current?.room !== room ||
    stateRef.current.sessionId !== sessionId ||
    stateRef.current.trustVersion !== trustVersion
  ) {
    stateRef.current = {
      room,
      sessionId,
      trustVersion,
      cacheRead: new Map(),
      fetching: false,
      fetched: new Set(),
    };
  }
  const state = stateRef.current;
  const { cacheRead } = state;

  /** Asks the server for each thread not asked yet, in the thread inventory band. */
  const fetchThreads = useRef((ids: string[]) => {
    const current = stateRef.current;
    if (!current?.signal || current.signal.aborted || !current.fetching) return;
    const { signal } = current;
    const { mx, engine: syncEngine } = latestRef.current;
    const proceed = () =>
      !signal.aborted &&
      current.fetching &&
      current.trustVersion === getAgentTrustVersion(current.room.roomId);
    ids.forEach((rootId) => {
      if (current.fetched.has(rootId)) return;
      current.fetched.add(rootId);
      const onAbort = () => current.fetched.delete(rootId);
      signal.addEventListener('abort', onAbort, { once: true });
      void fetchAndPersistThreadContent({
        mx,
        scheduler: syncEngine.scheduler,
        room: current.room,
        threadId: rootId,
        priority: 3,
        // A new trust version must not join this request as it is being cancelled.
        signal,
        shouldContinue: proceed,
        shouldApply: proceed,
        beginThreadCacheWrite: () => latestRef.current.beginThreadCacheWrite(),
        onApplyThreadRelations: (page) => latestRef.current.onApplyThreadRelations(page),
      }).then(
        (result) => {
          signal.removeEventListener('abort', onAbort);
          // Retry interrupted fetches without forgetting requests from a newer effect.
          if (!result && current.signal === signal && !proceed()) current.fetched.delete(rootId);
        },
        () => {
          signal.removeEventListener('abort', onAbort);
          if (current.signal === signal && !proceed()) current.fetched.delete(rootId);
        }
      );
    });
  }).current;

  // Each effect lifetime owns its pending reads, even when StrictMode replays the same mount.
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    state.signal = signal;
    let cancelWork: (() => void) | undefined;
    const readCache = async (available: ReadonlyMap<string, ThreadRecord>) => {
      const ids = getThreadsMissingWriters(room, available, getThreadWriters(room)).filter(
        (rootId) => !cacheRead.has(rootId)
      );
      for (let offset = 0; offset < ids.length && !signal.aborted; offset += CACHE_BATCH_SIZE) {
        // eslint-disable-next-line no-await-in-loop
        await waitForInteractionIdle(signal);
        if (signal.aborted) return;
        const batch = ids.slice(offset, offset + CACHE_BATCH_SIZE);
        // eslint-disable-next-line no-await-in-loop
        const pages = await loadLatestCachedThreadEventsBatch(
          sessionId,
          room.roomId,
          batch,
          CACHE_EVENT_LIMIT
        ).catch(() => undefined);
        if (signal.aborted) return;
        const encrypted = room.hasEncryptionStateEvent();
        const encryptedPages =
          encrypted && pages ? [...pages.values()].filter((page) => page.events.length > 0) : [];
        const mapEvent = encryptedPages.length
          ? await mapCachedPagesForWriters(latestRef.current.mx, room, encryptedPages).catch(
              () => undefined
            )
          : undefined;
        if (signal.aborted) return;
        // An unavailable cache must not block the server fallback.
        const incompleteIds: string[] = [];
        let deadline = performance.now() + CACHE_WORK_BUDGET_MS;
        for (const [index, rootId] of batch.entries()) {
          if (index > 0 && performance.now() >= deadline) {
            await abortableDelay(0, signal);
            if (signal.aborted) return;
            await waitForInteractionIdle(signal);
            if (signal.aborted) return;
            deadline = performance.now() + CACHE_WORK_BUDGET_MS;
          }
          const page = pages?.get(rootId);
          let complete = false;
          if (page?.events.length && (!encrypted || mapEvent)) {
            const { replyCount, writerIds } = readRawThreadReplies(
              page.events,
              rootId,
              mapEvent
                ? (raw) =>
                    (raw.event_id ? room.findEventById(raw.event_id) : undefined) ??
                    mapEvent(raw as IEvent)
                : undefined,
              room
            );
            const expected = (latestRef.current.records.get(rootId) ?? available.get(rootId))
              ?.status.replyCount;
            complete =
              page.relationSnapshotComplete === true || replyCount >= (expected ?? Infinity);
            recordThreadWriters(room, rootId, writerIds, complete);
          }
          cacheRead.set(rootId, complete);
          if (!complete) incompleteIds.push(rootId);
        }
        fetchThreads(incompleteIds);
        if (offset + CACHE_BATCH_SIZE < ids.length) {
          await abortableDelay(0, signal);
        }
      }
    };
    const startCacheRead = async () => {
      await waitForInteractionIdle(signal);
      if (signal.aborted) return;
      const available = latestRef.current.records;
      try {
        await readCache(available);
      } finally {
        cancelWork = undefined;
        if (latestRef.current.records !== available) scheduleCacheRead();
      }
    };
    const scheduleCacheRead = () => {
      if (signal.aborted || cancelWork) return;
      cancelWork = afterNextPaint(() => void startCacheRead());
    };
    state.scheduleCacheRead = scheduleCacheRead;
    return () => {
      controller.abort();
      state.scheduleCacheRead = undefined;
      cancelWork?.();
    };
  }, [cacheRead, fetchThreads, room, sessionId, state]);

  useEffect(() => {
    state.scheduleCacheRead?.();
  }, [records, state]);

  // Then the server, while a filter needs writers the cache could not complete.
  useEffect(() => {
    state.fetching = fetchMissing;
    if (!fetchMissing) return;
    fetchThreads(
      getThreadsMissingWriters(room, records, getThreadWriters(room)).filter(
        (rootId) => cacheRead.get(rootId) === false
      )
    );
  }, [cacheRead, fetchMissing, fetchThreads, records, room, state]);
};
