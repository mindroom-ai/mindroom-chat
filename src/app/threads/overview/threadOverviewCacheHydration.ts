import { useCallback, useEffect, useRef, useState } from 'react';
import { MatrixEvent, type IEvent, type MatrixClient, type Room } from 'matrix-js-sdk';
import { waitForInteractionIdle } from '../../navigation/interactionIdle';
import {
  getThreadSummaryInfosFromEventSources,
  type ThreadSummaryInfo,
} from '../../matrix/protocol/threadSummary';
import {
  forgetRedactedThreadSummaries,
  runThreadSummaryBatch,
  type ThreadSummaryWriter,
} from '../../event-store/threads/threadSummaryState';
import type { ThreadCacheCoverage, ThreadRecord } from '../../event-store/threads/types';
import { getCompactThreadActivityTs } from '../../event-store/threads/compactThreadRootData';
import {
  type CachedThreadEventPage,
  loadLatestCachedThreadEventsBatch,
} from '../../event-store/cache/eventRepository';
import { hasLikelyIncompleteStreamingBody } from '../../event-store/threads/threadEditBackfill';
import { retainedThreadSummaries } from '../../event-store/threads/threadSummarySelection';
import { resolveThreadPresentationSources } from '../../event-store/threads/threadPresentation';
import { buildThreadCacheCoverage } from '../../event-store/cache/threadCacheCoverage';
import type {
  ThreadOverviewCachedMetadataController,
  ThreadOverviewCachedMetadataUpdate,
} from './threadOverviewCacheMetadata';
import { readOnlyEventMapper } from '../../event-store/sdk/readOnlyEventMapper';
import { subscribeThreadCacheChanges } from '../../event-store/cache/threadCacheChanges';
import { hydrateCachedEvents } from '../../event-store/cache/eventCacheEditUtils';
import { collectRawRedactionTargets } from '../../matrix/eventRevision';
import { threadEditRevision } from '../../event-store/threads/threadRevision';
import {
  mapCachedPagesForOverview,
  OVERVIEW_CACHE_EVENT_LIMIT,
  watchCachedOverviewKeys,
} from './threadOverviewCachedReplay';

const OVERVIEW_CACHE_PUBLICATION_INTERVAL_MS = 250;
// Derive one IndexedDB cursor chunk at a time, yielding naturally on the next read.
const OVERVIEW_CACHE_READ_CHUNK_SIZE = 4;

type UseThreadOverviewCacheHydrationOptions = {
  paused?: boolean;
  threadId?: string;
  overviewThreadRootIds: string[];
  overviewThreadMetadataCacheLimit: number;
  room: Room;
  sessionId: string;
  mx: MatrixClient;
  showCompactRoomView: boolean;
  threadRecordMap: ReadonlyMap<string, ThreadRecord>;
  cachedMetadata: ThreadOverviewCachedMetadataController;
  onStoreThreadSummary: ThreadSummaryWriter;
};

type CachedOverviewUpdate = ThreadOverviewCachedMetadataUpdate & {
  summaryCandidates?: Array<ThreadSummaryInfo | undefined>;
};

export type FetchedRelationOverviewUpdateOptions = {
  rootId: string;
  room: Room;
  events: MatrixEvent[];
  rootEvent?: MatrixEvent | null;
  beforeToken?: string | null;
  expectedReplyCount?: number;
  relationSnapshotComplete?: boolean;
  snapshotComplete?: boolean;
  tailLoaded?: boolean;
};

type ResolveCachedOverviewUpdateOptions = {
  rootId: string;
  room: Room;
  mapper: (rawEvent: IEvent) => MatrixEvent;
  cachedPage: CachedThreadEventPage;
  heldRootEditId?: string | null;
};

const coverage = (
  timestamps: number[],
  page: Omit<FetchedRelationOverviewUpdateOptions, 'rootId' | 'room' | 'events' | 'rootEvent'>,
  hasMoreBefore = false
) => {
  const times = timestamps.filter(Number.isFinite);
  return buildThreadCacheCoverage({
    eventCount: timestamps.length,
    oldestTs: times.length ? Math.min(...times) : undefined,
    newestTs: times.length ? Math.max(...times) : undefined,
    backwardToken: page.beforeToken,
    hasMoreBackward: hasMoreBefore || typeof page.beforeToken === 'string',
    expectedReplyCount: page.expectedReplyCount,
    relationSnapshotComplete: page.relationSnapshotComplete,
    snapshotComplete: page.snapshotComplete,
    tailLoaded: page.tailLoaded,
  });
};

export const buildCachedOverviewCoverage = (page: CachedThreadEventPage) =>
  coverage(
    page.events.map((event) => event.origin_server_ts ?? NaN),
    page,
    page.hasMoreBefore
  );

/** The page is an observation even when the card happens to show a newer live copy. */
const overviewUpdate = (
  { room, rootId, events, rootEvent }: FetchedRelationOverviewUpdateOptions,
  activityEvents: MatrixEvent[],
  coverage: ThreadCacheCoverage,
  removals: string[] = [],
  bundledEdits: MatrixEvent[] = []
): CachedOverviewUpdate => {
  const rootCopy = rootEvent ?? events.find((event) => event.getId() === rootId);
  // Fetched relations can arrive as separate events. Read them without installing an edit
  // on the supplied SDK object. Cached relations also need the ordinary redaction pass.
  const edits = new Map<string, Set<MatrixEvent>>();
  for (const event of bundledEdits.length ? [...events, ...bundledEdits] : events) {
    if (!(event instanceof MatrixEvent)) continue;
    const relation = event.getRelation();
    if (relation?.rel_type !== 'm.replace' || !relation.event_id) continue;
    const group = edits.get(relation.event_id);
    if (group) group.add(event);
    else edits.set(relation.event_id, new Set([event]));
  }
  // Hydration applies accepted redactions on detached events, not on the SDK timeline.
  const confirmed = (event: MatrixEvent) => event.isRedacted() && !event.localRedactionEvent?.();
  const tombstones = events.filter(confirmed);
  if (rootEvent && confirmed(rootEvent)) tombstones.push(rootEvent);
  for (const event of tombstones) removals.push(event.getId()!);
  const removed = removals.length ? removals : undefined;
  const { root, reply, messageCount, summaryInfo } = resolveThreadPresentationSources({
    room,
    threadRootId: rootId,
    thread: { room, events },
    rootEvent: rootCopy,
    page: { edits, removed },
  });
  return {
    rootId,
    removed,
    root,
    reply,
    messageCount,
    activity: getCompactThreadActivityTs(rootId, activityEvents, room),
    coverage,
    summaryCandidates: summaryInfo
      ? retainedThreadSummaries(removed, ...getThreadSummaryInfosFromEventSources(events))
      : undefined,
  };
};

const publishSummaries = (
  sessionId: string,
  roomId: string,
  write: ThreadSummaryWriter,
  rows: ThreadOverviewCachedMetadataController['rows'],
  updates: CachedOverviewUpdate[]
) =>
  runThreadSummaryBatch(sessionId, roomId, () => {
    // Clear the incumbent before it can outrank the surviving candidates in the same batch.
    const removed = new Set(updates.flatMap((update) => update.removed ?? []));
    if (removed.size) forgetRedactedThreadSummaries(sessionId, roomId, removed);
    for (const { rootId, summaryCandidates } of updates) {
      if (!summaryCandidates?.length) continue;
      const candidates = retainedThreadSummaries(rows.get(rootId)?.removed, ...summaryCandidates);
      if (candidates.length) write(rootId, ...candidates);
    }
  });

export const resolveFetchedRelationOverviewUpdate = (
  options: FetchedRelationOverviewUpdateOptions
) =>
  overviewUpdate(
    options,
    options.events,
    coverage(
      options.events.map((event) => event.getTs()),
      options
    )
  );

const hasCachedOverviewCoverage = (cachedPage: CachedThreadEventPage): boolean =>
  cachedPage.events.length > 0 ||
  !!cachedPage.rootEvent ||
  cachedPage.beforeToken !== undefined ||
  cachedPage.expectedReplyCount !== undefined ||
  cachedPage.hasMoreBefore ||
  cachedPage.snapshotComplete === true ||
  cachedPage.relationSnapshotComplete === true ||
  cachedPage.tailLoaded === true;

export const resolveCachedOverviewUpdate = ({
  rootId,
  room,
  mapper,
  cachedPage,
  heldRootEditId,
}: ResolveCachedOverviewUpdateOptions): CachedOverviewUpdate | null => {
  const removals: string[] = [];
  // A matching tail redaction must go through the SDK authority check below.
  if (heldRootEditId !== undefined && cachedPage.removed?.size) {
    const tailTargets = collectRawRedactionTargets(cachedPage.events);
    for (const id of [rootId, heldRootEditId]) {
      if (id && cachedPage.removed.has(id) && !tailTargets.has(id)) removals.push(id);
    }
  }
  if (!hasCachedOverviewCoverage(cachedPage))
    return removals.length ? { rootId, removed: removals } : null;
  const read = readOnlyEventMapper(room, mapper);
  const events = cachedPage.events.map((raw) => read(raw as IEvent));
  const rootEvent = cachedPage.rootEvent ? read(cachedPage.rootEvent as IEvent) : undefined;
  const all = rootEvent ? [rootEvent, ...events] : events;
  const accepted = all.filter((event) => {
    if (!event.isRedaction()) return true;
    // A rejected redaction loses its target in the room, even if an older page names it.
    const known = room.findEventById(event.getId()!) ?? event;
    const id = known.event.redacts ?? known.event.content?.redacts;
    if (known.status != null || typeof id !== 'string' || !cachedPage.removed?.has(id))
      return false;
    removals.push(id);
    return true;
  });
  // A standalone revision can replace the hydrated bundle on the detached owner. Keep
  // the decrypted bundle as evidence too, so the normal preview comparison sees both.
  const bundledEdits = all.flatMap((event) => {
    const edit = event.replacingEvent?.();
    return edit?.isEncrypted() ? [edit] : [];
  });
  hydrateCachedEvents({ room, events: accepted });
  // A standalone edit in the cache tail may target a reply held outside that tail.
  // Use the held reply only as evidence; never install the cached edit on it.
  const projected = [...events];
  const pageIds = new Set(all.map((event) => event.getId()));
  for (const edit of events) {
    if (!(edit instanceof MatrixEvent) || !edit.isEncrypted() || edit.isDecryptionFailure())
      continue;
    const relation = edit.getRelation();
    const id = relation?.event_id;
    if (relation?.rel_type !== 'm.replace' || !id || pageIds.has(id)) continue;
    const target = room.findEventById(id);
    if (
      target?.threadRootId !== rootId ||
      target.status != null ||
      !threadEditRevision(room, id, target.getSender(), edit, target.getType())
    )
      continue;
    projected.push(target);
    pageIds.add(id);
  }
  return overviewUpdate(
    { room, rootId, events: projected, rootEvent },
    all,
    buildCachedOverviewCoverage(cachedPage),
    removals,
    bundledEdits
  );
};

export const useThreadOverviewCacheHydration = ({
  paused = false,
  threadId,
  overviewThreadRootIds,
  overviewThreadMetadataCacheLimit,
  room,
  sessionId,
  mx,
  showCompactRoomView,
  threadRecordMap,
  cachedMetadata,
  onStoreThreadSummary,
}: UseThreadOverviewCacheHydrationOptions): void => {
  const {
    rows,
    compactRootPreviewAttemptCountsRef,
    inheritedRootIdsRef,
    lease,
    isCurrent,
    applyUpdates,
  } = cachedMetadata;
  const preferImmediatePublicationRef = useRef(false);
  const pendingThreadReadsRef = useRef(
    new Map<string, Promise<CachedThreadEventPage | undefined>>()
  );
  const pausedRef = useRef(paused);
  pausedRef.current = paused;
  const changedThreadsRef = useRef(new Map<string, number>());
  const waitingForKeysRef = useRef<ReturnType<typeof watchCachedOverviewKeys>>(undefined);
  const [cacheRevision, setCacheRevision] = useState(0);

  useEffect(() => {
    changedThreadsRef.current = new Map();
    // A reconnect may have missed writes while its subscription was disconnected.
    pendingThreadReadsRef.current = new Map();
    let revision = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const markChanged = (rootId: string) => {
      changedThreadsRef.current.set(rootId, ++revision);
      if (pausedRef.current) return;
      // Coalesce writes and key arrivals into one cache refresh.
      timer ??= setTimeout(() => {
        timer = undefined;
        if (!pausedRef.current) setCacheRevision((value) => value + 1);
      }, OVERVIEW_CACHE_PUBLICATION_INTERVAL_MS);
    };
    const unsubscribe = subscribeThreadCacheChanges(sessionId, room.roomId, markChanged);
    const waitingForKeys = watchCachedOverviewKeys(
      mx,
      room.roomId,
      overviewThreadMetadataCacheLimit,
      markChanged
    );
    waitingForKeysRef.current = waitingForKeys;
    return () => {
      unsubscribe();
      waitingForKeys.stop();
      waitingForKeysRef.current = undefined;
      clearTimeout(timer);
    };
  }, [mx, overviewThreadMetadataCacheLimit, room, sessionId]);

  useEffect(() => {
    if (
      paused ||
      threadId ||
      overviewThreadRootIds.length === 0 ||
      overviewThreadMetadataCacheLimit <= 0
    )
      return;

    const changedThreads = new Map(changedThreadsRef.current);
    const attemptCounts = compactRootPreviewAttemptCountsRef.current;

    const threadRootIdsToLoad = overviewThreadRootIds.filter((rootId) => {
      if (changedThreads.has(rootId) || inheritedRootIdsRef.current.has(rootId)) return true;
      const row = rows.get(rootId);
      if (!row?.coverage && !attemptCounts.has(rootId)) return true;
      if (!showCompactRoomView || row?.root || row?.removed?.includes(rootId)) return false;
      const preview = threadRecordMap.get(rootId)?.presentation.rootPreviewText;
      const attempts = attemptCounts.get(rootId) ?? 0;
      return attempts < (!preview || hasLikelyIncompleteStreamingBody(preview) ? 3 : 1);
    });
    if (threadRootIdsToLoad.length === 0) return;

    const controller = new AbortController();
    const { signal } = controller;
    // Pending raw reads can be shared, but derived values and retry bookkeeping cannot.
    const isObsolete = () => signal.aborted || !isCurrent();
    let hasBufferedUpdates = false;
    let publicationTimer: ReturnType<typeof setTimeout> | undefined;
    let finishPublicationWait: (() => void) | undefined;

    const completeRead = (rootId: string, miss = false) => {
      inheritedRootIdsRef.current.delete(rootId);
      // A write during this read still needs another pass, even when this pass changes no text.
      if (changedThreadsRef.current.get(rootId) === changedThreads.get(rootId))
        changedThreadsRef.current.delete(rootId);
      if (rows.get(rootId)?.root) return;
      if (showCompactRoomView) attemptCounts.set(rootId, (attemptCounts.get(rootId) ?? 0) + 1);
      else if (miss && !attemptCounts.has(rootId)) attemptCounts.set(rootId, 0);
    };
    const pendingReads = pendingThreadReadsRef.current;
    const heldRootEditId = (rootId: string) => {
      const root = rows.get(rootId)?.root;
      return root ? (root.edit?.eventId ?? null) : undefined;
    };
    const readKey = (rootId: string) =>
      `${sessionId}|${room.roomId}|${lease.generation}|${lease.roomGeneration}|${rootId}|${changedThreads.get(rootId) ?? 0}|${heldRootEditId(rootId)}`;
    const loadCachedThreadOverviewRecords = async () => {
      const startedAt = performance.now();
      const nextUpdates: CachedOverviewUpdate[] = [];
      const batchLimit = Math.min(overviewThreadMetadataCacheLimit, OVERVIEW_CACHE_READ_CHUNK_SIZE);
      for (let offset = 0; offset < threadRootIdsToLoad.length; offset += batchLimit) {
        const batchIds = threadRootIdsToLoad.slice(offset, offset + batchLimit);
        let cachedPages: (CachedThreadEventPage | undefined)[] | undefined;
        try {
          await waitForInteractionIdle(signal);
          if (isObsolete()) return;
          // Share raw reads per root, even when a restart shifts the batch boundaries.
          const missingIds = batchIds.filter((rootId) => !pendingReads.has(readKey(rootId)));
          if (missingIds.length > 0) {
            const heldRootEdits = new Map<string, string | null>();
            for (const rootId of missingIds) {
              const id = heldRootEditId(rootId);
              if (id !== undefined) heldRootEdits.set(rootId, id);
            }
            const args = [sessionId, room.roomId, missingIds, OVERVIEW_CACHE_EVENT_LIMIT] as const;
            const request = heldRootEdits.size
              ? loadLatestCachedThreadEventsBatch(...args, heldRootEdits)
              : loadLatestCachedThreadEventsBatch(...args);
            const batch = request.finally(() => {
              for (const rootId of missingIds) pendingReads.delete(readKey(rootId));
            });
            for (const rootId of missingIds) {
              pendingReads.set(
                readKey(rootId),
                batch.then((pages) => pages.get(rootId))
              );
            }
          }
          const read = Promise.all(batchIds.map((rootId) => pendingReads.get(readKey(rootId))!));
          cachedPages = await (nextUpdates.length === 0
            ? read
            : Promise.race([
                read,
                new Promise<undefined>((resolve) => {
                  finishPublicationWait = () => resolve(undefined);
                  publicationTimer = setTimeout(
                    finishPublicationWait,
                    Math.max(
                      0,
                      OVERVIEW_CACHE_PUBLICATION_INTERVAL_MS - (performance.now() - startedAt)
                    )
                  );
                }),
              ]));
        } catch {
          break;
        } finally {
          clearTimeout(publicationTimer);
          publicationTimer = undefined;
          finishPublicationWait = undefined;
        }
        if (isObsolete()) return;
        if (!cachedPages) break;
        const pages = new Map(
          cachedPages.flatMap((page, index) => (page ? [[batchIds[index]!, page] as const] : []))
        );
        const mapper = await mapCachedPagesForOverview(
          mx,
          room,
          pages,
          signal,
          waitingForKeysRef.current?.retain
        );
        if (isObsolete()) return;
        for (const [rootId, cachedPage] of pages) {
          try {
            const update = resolveCachedOverviewUpdate({
              rootId,
              room,
              mapper,
              cachedPage,
              heldRootEditId: heldRootEditId(rootId),
            });
            if (update) nextUpdates.push(update);
            // There is nothing to publish for a miss. Keep the attempt if a later batch restarts.
            else if (!isObsolete()) completeRead(rootId, true);
          } catch {
            // A single unreadable cached page must not block the others.
          }
        }
        hasBufferedUpdates = nextUpdates.length > 0;
        // Publish the first useful batch promptly, then amortize full-room
        // derivation while keeping progress visible during slower cache reads.
        if (
          nextUpdates.length > 0 &&
          (preferImmediatePublicationRef.current ||
            rows.size === 0 ||
            performance.now() - startedAt >= OVERVIEW_CACHE_PUBLICATION_INTERVAL_MS)
        )
          break;
      }
      if (isObsolete() || nextUpdates.length === 0) return;

      for (const { rootId } of nextUpdates) completeRead(rootId);
      hasBufferedUpdates = false;
      preferImmediatePublicationRef.current = false;
      applyUpdates(nextUpdates);

      publishSummaries(sessionId, room.roomId, onStoreThreadSummary, rows, nextUpdates);
    };

    void loadCachedThreadOverviewRecords();

    return () => {
      controller.abort();
      // Live updates can invalidate derived values while the next read waits.
      // Re-derive them next time, but publish promptly so streaming cannot starve progress.
      if (hasBufferedUpdates) preferImmediatePublicationRef.current = true;
      finishPublicationWait?.();
      clearTimeout(publicationTimer);
    };
  }, [
    paused,
    cacheRevision,
    rows,
    compactRootPreviewAttemptCountsRef,
    mx,
    onStoreThreadSummary,
    overviewThreadMetadataCacheLimit,
    overviewThreadRootIds,
    inheritedRootIdsRef,
    room,
    room.roomId,
    sessionId,
    applyUpdates,
    showCompactRoomView,
    threadId,
    threadRecordMap,
    lease,
    isCurrent,
  ]);
};

export const useThreadOverviewRelationUpdates = ({
  sessionId,
  threadId,
  cachedMetadata: { applyUpdates, rows, isCurrent },
  onStoreThreadSummary,
}: Pick<
  UseThreadOverviewCacheHydrationOptions,
  'sessionId' | 'threadId' | 'cachedMetadata' | 'onStoreThreadSummary'
>) =>
  useCallback(
    (options: FetchedRelationOverviewUpdateOptions) => {
      if (threadId || !isCurrent()) return;

      const update = resolveFetchedRelationOverviewUpdate(options);
      applyUpdates([update]);
      publishSummaries(sessionId, options.room.roomId, onStoreThreadSummary, rows, [update]);
    },
    [applyUpdates, isCurrent, onStoreThreadSummary, rows, sessionId, threadId]
  );
