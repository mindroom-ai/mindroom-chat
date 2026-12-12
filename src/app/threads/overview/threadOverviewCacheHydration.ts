import { isSubmissionCountEvidence } from '../../event-store/threads/submissionCounts';
import { loadCachedOpeningSubmissions } from '../../event-store/cache/threadSubmissionCache';
import {
  distinctSubmissionEvents,
  getRootSubmissionChildren,
  isRoomSubmissionUpload,
} from '../../event-store/threads/submissionGroups';
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  MatrixEvent,
  MatrixEventEvent,
  type IEvent,
  type MatrixClient,
  type Room,
} from 'matrix-js-sdk';
import { getAgentTrustVersion } from '../../matrix/protocol/agentTrustStore';
import { waitForInteractionIdle } from '../../navigation/interactionIdle';
import {
  getThreadSummaryInfosFromEventSources,
  type ThreadSummaryInfo,
} from '../../matrix/protocol/threadSummary';
import {
  runThreadSummaryBatch,
  type ThreadSummaryWriter,
} from '../../event-store/threads/threadSummaryState';
import type { ThreadCacheCoverage, ThreadRecord } from '../../event-store/threads/types';
import {
  getCompactCachedThreadActivityTs,
  getCompactCachedThreadRootPreviewInfo,
  getCompactThreadActivityTs,
  getCompactThreadRootPreviewInfo,
} from '../../event-store/threads/compactThreadRootData';
import {
  type CachedThreadEventPage,
  createPreferLiveEventMapper,
  loadLatestCachedThreadEventsBatch,
} from '../../event-store/cache/eventRepository';
import { hasLikelyIncompleteStreamingBody } from '../../event-store/threads/threadEditBackfill';
import { resolveThreadPresentationSnapshot } from '../../event-store/threads/threadPresentation';
import { buildThreadCacheCoverage } from '../../event-store/cache/threadCacheCoverage';
import type {
  ThreadOverviewCachedMetadataController,
  ThreadOverviewCachedMetadataUpdate,
} from './threadOverviewCacheMetadata';
import { readOnlyEventMapper } from '../../event-store/sdk/readOnlyEventMapper';
import { subscribeThreadCacheChanges } from '../../event-store/cache/threadCacheChanges';
import { hydrateCachedEvents } from '../../event-store/cache/eventCacheEditUtils';

type ThreadLikeRoot = {
  id: string;
  rootEvent?: MatrixEvent;
};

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
  roomThreadListThreads: ThreadLikeRoot[];
  sessionId: string;
  mx: MatrixClient;
  showCompactRoomView: boolean;
  compactThreadRootBodyMap: Map<string, string>;
  compactThreadRecordMap: ReadonlyMap<string, ThreadRecord>;
  threadRecordMap: ReadonlyMap<string, ThreadRecord>;
  cachedMetadata: ThreadOverviewCachedMetadataController;
  onStoreThreadSummary: ThreadSummaryWriter;
};

type CachedOverviewUpdate = ThreadOverviewCachedMetadataUpdate & {
  nextSummaryInfo?: ThreadSummaryInfo;
  summaryCandidates?: Array<ThreadSummaryInfo | undefined>;
};

export type FetchedRelationOverviewUpdateOptions = {
  rootId: string;
  room: Room;
  events: MatrixEvent[];
  currentRecord?: ThreadRecord;
  rootEvent?: MatrixEvent | null;
  beforeToken?: string | null;
  expectedReplyCount?: number;
  relationSnapshotComplete?: boolean;
  snapshotComplete?: boolean;
  tailLoaded?: boolean;
  openingSubmissionEvents?: readonly MatrixEvent[];
};

type ResolveCachedOverviewUpdateOptions = {
  rootId: string;
  room: Room;
  mapper: (rawEvent: IEvent) => MatrixEvent;
  cachedPage: CachedThreadEventPage;
  openingSubmissionEvents?: readonly MatrixEvent[];
  hadSubmissionEvidence?: boolean;
  currentRecord?: ThreadRecord;
  currentRootEvent?: MatrixEvent;
  showCompactRoomView: boolean;
  compactCachedThreadRootBodyMap: ReadonlyMap<string, string>;
  compactThreadRootBodyMap: ReadonlyMap<string, string>;
};

const timestampRange = (times: (number | undefined)[]) => {
  const timestamps = times.filter(
    (ts): ts is number => typeof ts === 'number' && Number.isFinite(ts)
  );
  return {
    oldestTs: timestamps.length ? Math.min(...timestamps) : undefined,
    newestTs: timestamps.length ? Math.max(...timestamps) : undefined,
  };
};

export const buildCachedOverviewCoverage = (
  cachedPage: CachedThreadEventPage
): ThreadCacheCoverage => {
  const { oldestTs, newestTs } = timestampRange(
    cachedPage.events.map((event) => event.origin_server_ts)
  );

  return buildThreadCacheCoverage({
    eventCount: cachedPage.events.length,
    oldestTs,
    newestTs,
    backwardToken: cachedPage.beforeToken,
    hasMoreBackward: cachedPage.hasMoreBefore || typeof cachedPage.beforeToken === 'string',
    expectedReplyCount: cachedPage.expectedReplyCount,
    relationSnapshotComplete: cachedPage.relationSnapshotComplete,
    snapshotComplete: cachedPage.snapshotComplete,
    tailLoaded: cachedPage.tailLoaded,
  });
};

const getSubmissionCountEvidence = (events: MatrixEvent[], opening: readonly MatrixEvent[] = []) =>
  distinctSubmissionEvents([...events, ...opening]).filter(isSubmissionCountEvidence);

/** Compare reply to reply; a newer title may move activity without moving the card's reply. */
const observedReplyMetadata = (
  observed: ReturnType<typeof resolveThreadPresentationSnapshot>,
  currentRecord: ThreadRecord | undefined,
  activityTs: number | undefined
) => {
  const current = currentRecord?.presentation;
  const liveActivityTs = currentRecord?.status.lastActivityTs ?? 0;
  const replyTs = current?.latestReplyTs;
  const useReply =
    !current?.latestReplyPreviewText ||
    (replyTs !== undefined
      ? observed.latestReplyTs !== undefined && observed.latestReplyTs >= replyTs
      : activityTs !== undefined && activityTs >= liveActivityTs);
  const currentCount = current?.messageCount ?? currentRecord?.status.replyCount ?? 0;
  const next = {
    nextActivityTs:
      activityTs !== undefined && activityTs > liveActivityTs ? activityTs : undefined,
    nextReplyPreviewText: useReply ? observed.latestReplyPreviewText || undefined : undefined,
    nextLastSenderId: useReply ? observed.lastSenderId || undefined : undefined,
    nextMessageCount:
      observed.messageCount > 0 && observed.messageCount > currentCount
        ? observed.messageCount
        : undefined,
    nextSummaryInfo: observed.summaryInfo?.summaryText ? observed.summaryInfo : undefined,
  };
  // Keep equal reply metadata too: a different copy of the root may not carry the bundle.
  return {
    next: { ...next, nextReplyTs: useReply ? observed.latestReplyTs : undefined },
    hasMetadata: Object.values(next).some((value) => value !== undefined),
  };
};

export const resolveFetchedRelationOverviewUpdate = ({
  rootId,
  room,
  events,
  currentRecord,
  rootEvent,
  beforeToken,
  expectedReplyCount,
  relationSnapshotComplete,
  snapshotComplete,
  tailLoaded,
  openingSubmissionEvents = [],
}: FetchedRelationOverviewUpdateOptions): CachedOverviewUpdate | null => {
  const { oldestTs, newestTs } = timestampRange(events.map((event) => event.getTs()));
  const fetchedActivityTs = getCompactThreadActivityTs(rootId, events, room);
  const evidence = getSubmissionCountEvidence(events, openingSubmissionEvents);
  const nextSubmissionEvents = evidence.length ? evidence : undefined;
  const cachedPresentation = resolveThreadPresentationSnapshot({
    room,
    threadRootId: rootId,
    thread: { room, events, timeline: events },
    rootEvent: rootEvent ?? undefined,
  });
  const { next, hasMetadata } = observedReplyMetadata(
    cachedPresentation,
    currentRecord,
    fetchedActivityTs
  );
  const nextCacheCoverage = buildThreadCacheCoverage({
    eventCount: events.length,
    oldestTs,
    newestTs,
    backwardToken: beforeToken,
    hasMoreBackward: typeof beforeToken === 'string',
    expectedReplyCount,
    relationSnapshotComplete,
    snapshotComplete,
    tailLoaded,
  });

  if (!hasMetadata && nextSubmissionEvents === undefined) {
    return {
      rootId,
      nextCacheCoverage,
    };
  }

  return {
    rootId,
    ...next,
    nextSubmissionEvents,
    summaryCandidates: getThreadSummaryInfosFromEventSources(events),
    nextCacheCoverage,
  };
};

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
  mapper: sdkMapper,
  cachedPage,
  openingSubmissionEvents,
  hadSubmissionEvidence,
  currentRecord,
  currentRootEvent,
  showCompactRoomView,
  compactCachedThreadRootBodyMap,
  compactThreadRootBodyMap,
}: ResolveCachedOverviewUpdateOptions): CachedOverviewUpdate | null => {
  // The cached events are only read here; attached to their threads they would stay for good.
  // An event the room holds keeps its newer revision and thread summary: the SDK mapper alone
  // overwrote them with the cached copy's.
  const mapper = readOnlyEventMapper(
    room,
    createPreferLiveEventMapper(room, (rawEvent) => sdkMapper(rawEvent as IEvent))
  );
  // The root's cached preview is weighed against its live one below, so it reads the cached copy
  // as it is, without touching the room's own.
  const cachedCopyMapper = readOnlyEventMapper(room, (rawEvent) =>
    room.findEventById(rawEvent.event_id) ? new MatrixEvent(rawEvent) : sdkMapper(rawEvent)
  );
  // Capture the SDK revision before the cache mapper gets a chance to reuse
  // and update the same MatrixEvent instance.
  const livePreview = compactThreadRootBodyMap.get(rootId);
  const livePreviewSourceTs = getCompactThreadRootPreviewInfo(currentRootEvent, {
    eventId: rootId,
    room,
  })?.sourceTs;
  const cachedActivityTs = getCompactCachedThreadActivityTs({
    room,
    threadId: rootId,
    cachedPage,
    mapper,
  });
  const cachedEvents = cachedPage.events.map((rawEvent) => mapper(rawEvent as IEvent));
  hydrateCachedEvents({ room, events: cachedEvents });
  // An empty successful cache sample invalidates a prior observation. A failed opening
  // read for an upload cannot establish absence, and a fetched tail is not such a sample.
  const evidence =
    openingSubmissionEvents !== undefined ||
    !currentRootEvent ||
    !isRoomSubmissionUpload(currentRootEvent)
      ? getSubmissionCountEvidence(cachedEvents, openingSubmissionEvents)
      : undefined;
  const nextSubmissionEvents = evidence?.length || hadSubmissionEvidence ? evidence : undefined;
  const cachedPresentation = resolveThreadPresentationSnapshot({
    room,
    threadRootId: rootId,
    thread: { room, events: cachedEvents, timeline: cachedEvents },
    rootEvent: cachedEvents.find((event) => event.getId() === rootId) ?? currentRootEvent,
  });
  const { next, hasMetadata } = observedReplyMetadata(
    cachedPresentation,
    currentRecord,
    cachedActivityTs
  );
  const nextCacheCoverage = hasCachedOverviewCoverage(cachedPage)
    ? buildCachedOverviewCoverage(cachedPage)
    : undefined;

  let nextPreview: string | undefined;
  let nextPreviewSourceTs: number | undefined;
  if (showCompactRoomView && !compactCachedThreadRootBodyMap.has(rootId)) {
    const cachedPreviewInfo = getCompactCachedThreadRootPreviewInfo({
      threadId: rootId,
      cachedPage,
      mapper: cachedCopyMapper,
      room,
    });
    const shouldUseCachedPreview =
      !!cachedPreviewInfo &&
      (!livePreview ||
        (hasLikelyIncompleteStreamingBody(livePreview) &&
          !hasLikelyIncompleteStreamingBody(cachedPreviewInfo.previewText)) ||
        (!hasLikelyIncompleteStreamingBody(cachedPreviewInfo.previewText) &&
          livePreviewSourceTs !== undefined &&
          cachedPreviewInfo.sourceTs > livePreviewSourceTs));
    if (cachedPreviewInfo && shouldUseCachedPreview) {
      nextPreview = cachedPreviewInfo.previewText;
      nextPreviewSourceTs = cachedPreviewInfo.sourceTs;
    }
  }

  if (
    !hasMetadata &&
    nextPreview === undefined &&
    nextSubmissionEvents === undefined &&
    nextCacheCoverage === undefined
  ) {
    return null;
  }

  return {
    rootId,
    nextPreview,
    nextPreviewSourceTs,
    ...next,
    nextSubmissionEvents,
    summaryCandidates: getThreadSummaryInfosFromEventSources(cachedEvents),
    nextCacheCoverage,
  };
};

/**
 * The event mapper for one pass over cached pages. An encrypted room's cache holds ciphertext, and
 * a mapped copy decrypts only after its card's preview was read from it, which no later pass
 * reads again: after a reload, the cards of the threads the device had not loaded since showed the
 * person's question (P3-webkit-cards-F010). So in an encrypted room each cached event is mapped
 * once and decrypted before the pass reads any preview.
 */
export const mapCachedPagesForOverview = async (
  mx: Pick<MatrixClient, 'getEventMapper' | 'decryptEventIfNeeded'>,
  room: Room,
  pages: CachedThreadEventPage[]
): Promise<(rawEvent: IEvent) => MatrixEvent> => {
  const sdkMapper = mx.getEventMapper();
  if (!room.hasEncryptionStateEvent()) return sdkMapper;
  const mapped = new Map<string, MatrixEvent>();
  const mapper = (rawEvent: Partial<IEvent>): MatrixEvent => {
    const known = rawEvent.event_id ? mapped.get(rawEvent.event_id) : undefined;
    if (known) return known;
    const event = sdkMapper(rawEvent);
    if (rawEvent.event_id) mapped.set(rawEvent.event_id, event);
    return event;
  };
  // The same wrappers the pass reads through, so the copies stay off the room's threads.
  const readCopy = readOnlyEventMapper(room, createPreferLiveEventMapper(room, mapper));
  const copies = pages.flatMap((page) =>
    page.events.map((rawEvent) => readCopy(rawEvent as IEvent))
  );
  await Promise.allSettled(copies.map((event) => mx.decryptEventIfNeeded(event)));
  return mapper;
};

export const useThreadOverviewCacheHydration = ({
  paused = false,
  threadId,
  overviewThreadRootIds,
  overviewThreadMetadataCacheLimit,
  room,
  roomThreadListThreads,
  sessionId,
  mx,
  showCompactRoomView,
  compactThreadRootBodyMap,
  compactThreadRecordMap,
  threadRecordMap,
  cachedMetadata,
  onStoreThreadSummary,
}: UseThreadOverviewCacheHydrationOptions): void => {
  const {
    compactRootBodyMap: compactCachedThreadRootBodyMap,
    lastActivityTsMap: cachedThreadLastActivityTsMap,
    coverageMap: cachedThreadCoverageMap,
    compactRootPreviewAttemptCountsRef,
    inheritedRootIdsRef,
    trustVersion,
    applyUpdates,
  } = cachedMetadata;
  const preferImmediatePublicationRef = useRef(false);
  const pendingThreadReadsRef = useRef(
    new Map<string, Promise<{ tail?: CachedThreadEventPage; opening?: MatrixEvent[] }>>()
  );
  const scopeRef = useRef({ paused, overviewThreadRootIds });
  scopeRef.current = { paused, overviewThreadRootIds };
  const changedThreadsRef = useRef(new Map<string, number>());
  const [cacheRevision, setCacheRevision] = useState(0);

  useEffect(() => {
    changedThreadsRef.current = new Map();
    let revision = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const refresh = (rootId: string) => {
      changedThreadsRef.current.set(rootId, ++revision);
      if (scopeRef.current.paused) return;
      // Several replies can stream at once. Refresh their previews together after the writes.
      timer ??= setTimeout(() => {
        timer = undefined;
        if (!scopeRef.current.paused) setCacheRevision((value) => value + 1);
      }, OVERVIEW_CACHE_PUBLICATION_INTERVAL_MS);
    };
    const onDecrypted = (event: MatrixEvent) => {
      const id = event.getId();
      if (
        id &&
        event.getRoomId() === room.roomId &&
        scopeRef.current.overviewThreadRootIds.includes(id) &&
        isRoomSubmissionUpload(event)
      )
        refresh(id);
    };
    const unsubscribe = subscribeThreadCacheChanges(sessionId, room.roomId, refresh);
    mx.on(MatrixEventEvent.Decrypted, onDecrypted);
    return () => {
      unsubscribe();
      mx.removeListener(MatrixEventEvent.Decrypted, onDecrypted);
      clearTimeout(timer);
    };
  }, [mx, sessionId, room.roomId]);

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
      const needsCacheCoverage = !cachedThreadCoverageMap.has(rootId);
      const needsActivityTs = !cachedThreadLastActivityTsMap.has(rootId) && needsCacheCoverage;

      if (!showCompactRoomView) {
        return needsActivityTs || needsCacheCoverage;
      }

      const currentPreview = compactThreadRootBodyMap.get(rootId);
      const attemptCount = compactRootPreviewAttemptCountsRef.current.get(rootId) ?? 0;
      const maxAttempts =
        !currentPreview || hasLikelyIncompleteStreamingBody(currentPreview) ? 3 : 1;
      const needsPreview =
        !compactCachedThreadRootBodyMap.has(rootId) && attemptCount < maxAttempts;

      return needsActivityTs || needsPreview || needsCacheCoverage;
    });
    if (threadRootIdsToLoad.length === 0) return;

    const controller = new AbortController();
    const { signal } = controller;
    // Pending raw reads can be shared, but derived values and retry bookkeeping cannot.
    const isObsolete = () => signal.aborted || getAgentTrustVersion(room.roomId) !== trustVersion;
    let hasBufferedUpdates = false;
    let publicationTimer: ReturnType<typeof setTimeout> | undefined;
    let finishPublicationWait: (() => void) | undefined;

    const pendingReads = pendingThreadReadsRef.current;
    const readKey = (rootId: string) =>
      `${sessionId}|${room.roomId}|${OVERVIEW_CACHE_EVENT_LIMIT}|${rootId}|${changedThreads.get(rootId) ?? 0}`;
    const loadCachedThreadOverviewRecords = async () => {
      const startedAt = performance.now();
      const nextUpdates: CachedOverviewUpdate[] = [];
      const attemptedRootIds: string[] = [];
      const threadListRootEvents = new Map<string, MatrixEvent | undefined>();
      for (const { id, rootEvent } of roomThreadListThreads) {
        if (!threadListRootEvents.has(id)) threadListRootEvents.set(id, rootEvent);
      }
      const rootFor = (id: string) =>
        room.getThread(id)?.rootEvent ??
        room.getUnfilteredTimelineSet?.().findEventById(id) ??
        room.findEventById(id) ??
        threadListRootEvents.get(id);
      const readBatch = (ids: string[]) =>
        Promise.all(ids.map((id) => pendingReads.get(readKey(id))!));
      const batchLimit = Math.min(overviewThreadMetadataCacheLimit, OVERVIEW_CACHE_READ_CHUNK_SIZE);
      for (let offset = 0; offset < threadRootIdsToLoad.length; offset += batchLimit) {
        const batchIds = threadRootIdsToLoad.slice(offset, offset + batchLimit);
        let cachedPages: Awaited<ReturnType<typeof readBatch>> | undefined;
        try {
          await waitForInteractionIdle(signal);
          if (isObsolete()) return;
          // Share raw reads per root, even when a restart shifts the batch boundaries.
          const missingIds = batchIds.filter((rootId) => !pendingReads.has(readKey(rootId)));
          if (missingIds.length > 0) {
            const batch = Promise.all([
              loadLatestCachedThreadEventsBatch(
                sessionId,
                room.roomId,
                missingIds,
                OVERVIEW_CACHE_EVENT_LIMIT
              ),
              loadCachedOpeningSubmissions(
                sessionId,
                room,
                missingIds.flatMap((id) => rootFor(id) ?? [])
              ).catch(() => undefined),
            ]).finally(() => {
              for (const rootId of missingIds) pendingReads.delete(readKey(rootId));
            });
            for (const rootId of missingIds) {
              pendingReads.set(
                readKey(rootId),
                batch.then(([tails, opening]) => ({
                  tail: tails.get(rootId),
                  opening: opening?.get(rootId),
                }))
              );
            }
          }
          const read = readBatch(batchIds);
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
          pages.flatMap(({ tail }) => tail ?? [])
        );
        if (isObsolete()) return;
        attemptedRootIds.push(...batchIds);
        batchIds.forEach((rootId, index) => {
          const { tail: cachedPage, opening } = pages[index] ?? {};
          if (!cachedPage) return;
          try {
            const currentRecord = (
              showCompactRoomView ? compactThreadRecordMap : threadRecordMap
            ).get(rootId);
            const update = resolveCachedOverviewUpdate({
              rootId,
              room,
              mapper,
              cachedPage,
              currentRecord,
              currentRootEvent: rootFor(rootId),
              openingSubmissionEvents: opening,
              hadSubmissionEvidence: cachedMetadata.submissionEventsMap?.has(rootId),
              showCompactRoomView,
              compactCachedThreadRootBodyMap,
              compactThreadRootBodyMap,
            });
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
            cachedThreadCoverageMap.size === 0 ||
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
          if (compactCachedThreadRootBodyMap.has(rootId)) return;
          const currentCount = compactRootPreviewAttemptCountsRef.current.get(rootId) ?? 0;
          compactRootPreviewAttemptCountsRef.current.set(rootId, currentCount + 1);
        });
      }

      if (nextUpdates.length === 0) return;

      hasBufferedUpdates = false;
      preferImmediatePublicationRef.current = false;
      applyUpdates(nextUpdates, { includeCompactRootBody: showCompactRoomView });

      runThreadSummaryBatch(sessionId, room.roomId, () => {
        nextUpdates.forEach(({ rootId, nextSummaryInfo, summaryCandidates }) => {
          if (!nextSummaryInfo?.summaryText) return;
          onStoreThreadSummary(rootId, ...(summaryCandidates ?? [nextSummaryInfo]));
        });
      });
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
    cachedThreadLastActivityTsMap,
    cachedThreadCoverageMap,
    compactRootPreviewAttemptCountsRef,
    compactCachedThreadRootBodyMap,
    cachedMetadata.submissionEventsMap,
    compactThreadRecordMap,
    compactThreadRootBodyMap,
    mx,
    onStoreThreadSummary,
    overviewThreadMetadataCacheLimit,
    overviewThreadRootIds,
    inheritedRootIdsRef,
    room,
    room.roomId,
    roomThreadListThreads,
    sessionId,
    applyUpdates,
    showCompactRoomView,
    threadId,
    threadRecordMap,
    trustVersion,
  ]);
};

export type UseThreadOverviewRelationUpdatesOptions = {
  threadId?: string;
  showCompactRoomView: boolean;
  compactThreadRecordMap: ReadonlyMap<string, ThreadRecord>;
  normalThreadRecordMap: ReadonlyMap<string, ThreadRecord>;
  cachedMetadata: ThreadOverviewCachedMetadataController;
  room: Room;
  roomThreadListThreads: ThreadLikeRoot[];
  onStoreThreadSummary: ThreadSummaryWriter;
};

export const useThreadOverviewRelationUpdates = ({
  threadId,
  showCompactRoomView,
  compactThreadRecordMap,
  normalThreadRecordMap,
  cachedMetadata,
  room,
  roomThreadListThreads,
  onStoreThreadSummary,
}: UseThreadOverviewRelationUpdatesOptions): ((
  options: FetchedRelationOverviewUpdateOptions
) => void) =>
  useCallback(
    (options: FetchedRelationOverviewUpdateOptions) => {
      if (threadId) return;

      const rootId = options.rootId;
      const currentRecord = (
        showCompactRoomView ? compactThreadRecordMap : normalThreadRecordMap
      ).get(rootId);
      const rootEvent =
        options.rootEvent ??
        room.getThread(rootId)?.rootEvent ??
        room.getUnfilteredTimelineSet?.().findEventById(rootId) ??
        room.findEventById(rootId) ??
        roomThreadListThreads.find((thread) => thread.id === rootId)?.rootEvent ??
        undefined;
      const update = resolveFetchedRelationOverviewUpdate({
        ...options,
        currentRecord,
        rootEvent,
        room,
        openingSubmissionEvents: getRootSubmissionChildren(
          rootEvent,
          cachedMetadata.submissionEventsMap?.get(rootId) ?? []
        ),
      });
      if (!update) return;

      cachedMetadata.applyUpdate(update, { includeCompactRootBody: false });

      if (update.nextSummaryInfo?.summaryText) {
        onStoreThreadSummary(rootId, ...(update.summaryCandidates ?? [update.nextSummaryInfo]));
      }
    },
    [
      compactThreadRecordMap,
      cachedMetadata,
      normalThreadRecordMap,
      onStoreThreadSummary,
      room,
      roomThreadListThreads,
      showCompactRoomView,
      threadId,
    ]
  );
