import { useCallback, useEffect, useRef, useState } from 'react';
import { EventType, MatrixEvent, type IEvent, type MatrixClient, type Room } from 'matrix-js-sdk';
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
import { getSameSenderBundledEdit, getSerializedReplacementEvent } from '../../matrix/editEvent';
import { isKnownRedactedEventId } from '../../matrix/eventRevision';
import { threadEditRevision } from '../../event-store/threads/threadRevision';

const OVERVIEW_CACHE_PUBLICATION_INTERVAL_MS = 250;
const OVERVIEW_CACHE_EVENT_LIMIT = 32;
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
  cachedPage.snapshotComplete !== undefined ||
  cachedPage.relationSnapshotComplete !== undefined ||
  cachedPage.tailLoaded !== undefined;

export const resolveCachedOverviewUpdate = ({
  rootId,
  room,
  mapper,
  cachedPage,
}: ResolveCachedOverviewUpdateOptions): CachedOverviewUpdate | null => {
  if (!hasCachedOverviewCoverage(cachedPage)) return null;
  const read = readOnlyEventMapper(room, mapper);
  const events = cachedPage.events.map((raw) => read(raw as IEvent));
  const rootEvent = cachedPage.rootEvent ? read(cachedPage.rootEvent as IEvent) : undefined;
  const all = rootEvent ? [rootEvent, ...events] : events;
  const removals: string[] = [];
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
  return overviewUpdate(
    { room, rootId, events, rootEvent },
    all,
    buildCachedOverviewCoverage(cachedPage),
    removals,
    bundledEdits
  );
};

/**
 * The event mapper for one pass over cached pages. An encrypted room's cache holds ciphertext, and
 * a mapped copy decrypts only after its card's preview was read from it, which no later pass
 * reads again: after a reload, the cards of the threads the device had not loaded since showed the
 * person's question (P3-webkit-cards-F010). So in an encrypted room each cached event is mapped
 * once and decrypted, including a final edit stored only in its bundle, before reading a preview.
 */
export const mapCachedPagesForOverview = async (
  mx: Pick<MatrixClient, 'getEventMapper' | 'decryptEventIfNeeded'>,
  room: Room,
  pages: CachedThreadEventPage[]
): Promise<(rawEvent: IEvent) => MatrixEvent> => {
  const sdkMapper = mx.getEventMapper();
  const encrypted = room.hasEncryptionStateEvent();
  // The SDK mapper can recurse into a bundle the room already holds and start decrypting it.
  // Map encrypted bundles ourselves so neither the target nor its edit updates the live SDK.
  const copy = (raw: IEvent) =>
    room.findEventById(raw.event_id) ||
    (encrypted && getSameSenderBundledEdit(raw)?.type === EventType.RoomMessageEncrypted)
      ? new MatrixEvent({ ...raw })
      : sdkMapper(raw);
  if (!encrypted) return copy;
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
  await Promise.allSettled(
    copies.map(async (event) => {
      const decrypt = mx.decryptEventIfNeeded(event);
      const id = event.getId();
      if (
        !id ||
        event.isRedacted() ||
        getSameSenderBundledEdit(event.event)?.type !== EventType.RoomMessageEncrypted
      )
        return decrypt;
      const edit = getSerializedReplacementEvent(event);
      const relation = edit?.getRelation();
      if (
        !edit ||
        edit.getRoomId() !== room.roomId ||
        relation?.rel_type !== 'm.replace' ||
        relation.event_id !== id ||
        edit.isRedacted() ||
        isKnownRedactedEventId(room, edit.getId()!)
      )
        return decrypt;
      await Promise.all([decrypt, mx.decryptEventIfNeeded(edit)]);
      if (threadEditRevision(room, id, event.getSender(), edit, event.getType()))
        event.makeReplaced(edit);
    })
  );
  return mapper;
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
  const [cacheRevision, setCacheRevision] = useState(0);

  useEffect(() => {
    changedThreadsRef.current = new Map();
    let revision = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const unsubscribe = subscribeThreadCacheChanges(sessionId, room.roomId, (rootId) => {
      changedThreadsRef.current.set(rootId, ++revision);
      if (pausedRef.current) return;
      // Several replies can stream at once. Refresh their previews together after the writes.
      timer ??= setTimeout(() => {
        timer = undefined;
        if (!pausedRef.current) setCacheRevision((value) => value + 1);
      }, OVERVIEW_CACHE_PUBLICATION_INTERVAL_MS);
    });
    return () => {
      unsubscribe();
      clearTimeout(timer);
    };
  }, [sessionId, room.roomId]);

  useEffect(() => {
    if (
      paused ||
      threadId ||
      overviewThreadRootIds.length === 0 ||
      overviewThreadMetadataCacheLimit <= 0
    )
      return;

    const changedThreads = new Map(changedThreadsRef.current);

    const threadRootIdsToLoad = overviewThreadRootIds.filter((rootId) => {
      if (changedThreads.has(rootId) || inheritedRootIdsRef.current.has(rootId)) return true;
      const row = rows.get(rootId);
      if (!row?.coverage) return true;
      if (!showCompactRoomView || row.root || row.removed?.includes(rootId)) return false;
      const preview = threadRecordMap.get(rootId)?.presentation.rootPreviewText;
      const attempts = compactRootPreviewAttemptCountsRef.current.get(rootId) ?? 0;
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

    const pendingReads = pendingThreadReadsRef.current;
    const readKey = (rootId: string) =>
      `${sessionId}|${room.roomId}|${lease.generation}|${lease.roomGeneration}|${rootId}|${changedThreads.get(rootId) ?? 0}`;
    const loadCachedThreadOverviewRecords = async () => {
      const startedAt = performance.now();
      const nextUpdates: CachedOverviewUpdate[] = [];
      const attemptedRootIds: string[] = [];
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
            const batch = loadLatestCachedThreadEventsBatch(
              sessionId,
              room.roomId,
              missingIds,
              OVERVIEW_CACHE_EVENT_LIMIT
            ).finally(() => {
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
        const pages = cachedPages;
        const mapper = await mapCachedPagesForOverview(
          mx,
          room,
          pages.flatMap((page) => page ?? [])
        );
        if (isObsolete()) return;
        attemptedRootIds.push(...batchIds);
        batchIds.forEach((rootId, index) => {
          const cachedPage = pages[index];
          if (!cachedPage) return;
          try {
            const update = resolveCachedOverviewUpdate({ rootId, room, mapper, cachedPage });
            if (update) nextUpdates.push(update);
          } catch {
            // A single unreadable cached page must not block the others.
          }
        });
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
      if (isObsolete()) return;

      attemptedRootIds.forEach((rootId) => {
        inheritedRootIdsRef.current.delete(rootId);
        // A write during this read still needs another pass, even when this pass changes no text.
        if (changedThreadsRef.current.get(rootId) === changedThreads.get(rootId))
          changedThreadsRef.current.delete(rootId);
      });

      if (showCompactRoomView) {
        attemptedRootIds.forEach((rootId) => {
          if (rows.get(rootId)?.root) return;
          const currentCount = compactRootPreviewAttemptCountsRef.current.get(rootId) ?? 0;
          compactRootPreviewAttemptCountsRef.current.set(rootId, currentCount + 1);
        });
      }

      if (nextUpdates.length === 0) return;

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
