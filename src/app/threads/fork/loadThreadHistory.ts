import {
  MatrixError,
  type IEvent,
  type MatrixClient,
  type MatrixEvent,
  type Room,
} from 'matrix-js-sdk';
import to from 'await-to-js';
import { hydrateCachedEvents } from '../../event-store/cache/eventCacheEditUtils';
import {
  createPreferLiveEventMapper,
  deleteThreadEventsFromCache,
  loadThreadCachedSnapshot,
} from '../../event-store/cache/eventRepository';
import { THREAD_BATCH_SIZE } from '../../event-store/cache/preloadSettings';
import { isCompleteCachedThreadSnapshot } from '../../event-store/cache/threadCacheSnapshot';
import { fetchRoomEventFor } from '../../event-store/cache/useRoomEvent';
import {
  enqueueThreadBackfillJob,
  MAX_THREAD_FETCH_ITERATIONS,
  type BackfillScheduler,
  type EnginePersistFacade,
} from '../../event-store/engine';
import { readOnlyEventMapper } from '../../event-store/sdk/readOnlyEventMapper';
import { mergeThreadRenderEvents } from '../../event-store/threads/threadRenderUtils';
import { getThreadTimelineEvents } from '../../event-store/timeline/linkedTimelines';
import { getPendingEdits, reactionOrEditEvent } from '../../matrix/room';
import { isJoinedRoom } from '../../navigation/routeVisibility';
import {
  eventBelongsToThread,
  getThreadReplyEventsForRoot,
} from '../../event-store/threads/threadUtils';
import { ErrorCode } from '../../matrix/cs-errorcode';

export type ThreadHistory = {
  events: MatrixEvent[];
  complete: boolean;
  unavailable?: boolean;
  serverHead?: { ts: number; knownSdkIds: ReadonlySet<string | undefined> };
};
export type ThreadHistorySources = {
  mx: MatrixClient;
  room: Room;
  sessionId: string | undefined;
  isCurrent: () => boolean;
  scheduler?: BackfillScheduler;
  drainToStart?: boolean;
  persist?: EnginePersistFacade;
};

export const resolveHopRoom = (mx: MatrixClient, room: Room, roomId: string) => {
  if (roomId === room.roomId) return room;
  const candidate = mx.getRoom(roomId);
  return isJoinedRoom(candidate) ? (candidate ?? undefined) : undefined;
};

const isUnavailable = (error: unknown): boolean =>
  error instanceof MatrixError &&
  (error.httpStatus === 403 ||
    error.httpStatus === 404 ||
    error.errcode === ErrorCode.M_FORBIDDEN ||
    error.errcode === ErrorCode.M_NOT_FOUND);

/** A drain owns membership; rendered rows can only upgrade the IDs it actually returned. */
export const mergeThreadHistoryEvents = (
  { events, serverHead }: ThreadHistory,
  rows: MatrixEvent[],
  sdkLive: MatrixEvent[]
): MatrixEvent[] => {
  if (!serverHead) return mergeThreadRenderEvents(events, [...rows, ...sdkLive]);
  const ids = new Set(events.map((event) => event.getId()));
  return mergeThreadRenderEvents(events, [
    ...rows.filter((event) => ids.has(event.getId())),
    // Supplemental rows may be cached. Only the SDK live segment can add a newer arrival.
    ...sdkLive.filter(
      (event) =>
        ids.has(event.getId()) ||
        event.status ||
        (event.getTs() > serverHead.ts && !serverHead.knownSdkIds.has(event.getId()))
    ),
  ]);
};

/** Read history beside the SDK timeline, never by extending its scroll window. No scheduler means cache only. */
export const loadThreadHistory = async (
  { mx, room, sessionId, scheduler, isCurrent, drainToStart, persist }: ThreadHistorySources,
  threadId: string,
  { liveEvents = [], forkPointId }: { liveEvents?: MatrixEvent[]; forkPointId?: string } = {}
): Promise<ThreadHistory> => {
  const thread = room.getThread(threadId);
  let root = thread?.rootEvent ?? room.findEventById(threadId);
  const readEvent = readOnlyEventMapper(
    room,
    createPreferLiveEventMapper(room, mx.getEventMapper({ decrypt: false }))
  );
  const mapEvent = (raw: Partial<IEvent>) => readEvent(raw as IEvent);
  const snapshot = sessionId
    ? await loadThreadCachedSnapshot({
        sessionId,
        roomId: room.roomId,
        threadId,
        limit: THREAD_BATCH_SIZE,
        maxPages: MAX_THREAD_FETCH_ITERATIONS,
        mapEvent,
        shouldContinue: isCurrent,
      }).catch(() => undefined)
    : undefined;
  const cachedRoot = snapshot?.events.find((event) => event.getId() === threadId);
  const sdkEvents = thread ? getThreadTimelineEvents(thread) : [];
  const live = mergeThreadRenderEvents(sdkEvents, liveEvents);
  const cachedIds = new Set(snapshot?.events.map((event) => event.getId()));
  let complete =
    !!snapshot &&
    !!(root ?? cachedRoot) &&
    (!forkPointId || cachedIds.has(forkPointId)) &&
    live.every(
      (event) =>
        event.status ||
        event.getId() === threadId ||
        event.isRedaction() ||
        reactionOrEditEvent(event) ||
        cachedIds.has(event.getId())
    ) &&
    isCompleteCachedThreadSnapshot({
      ...snapshot,
      room,
      threadId,
      rootEvent: root,
      cachedRootEvent: cachedRoot,
      cachedEvents: snapshot.events,
      beforeToken: snapshot.beforeToken,
      snapshotComplete: snapshot.snapshotComplete === true,
      tailLoaded: snapshot.tailLoaded === true,
    });
  const [relationsError, page] =
    !complete && scheduler && isCurrent()
      ? await to(
          enqueueThreadBackfillJob({
            mx,
            scheduler,
            room,
            threadId,
            drainToStart,
            shouldContinue: drainToStart ? isCurrent : undefined,
          })
        )
      : [];
  root ??= cachedRoot;
  let unavailable = isUnavailable(relationsError);
  if (!root && scheduler && isCurrent() && !unavailable) {
    const [error, fetchedRoot] = await to(
      fetchRoomEventFor(mx, sessionId, room.roomId, threadId, threadId)
    );
    unavailable = isUnavailable(error);
    root = fetchedRoot;
  }
  if (!isCurrent()) return { events: [], complete: false };
  const fetched = page?.events.map((event) => mapEvent(event.event)) ?? [];
  const serverHead =
    page && !page.nextBatchToken
      ? {
          ts: fetched.reduce((head, event) => Math.max(head, event.getTs()), root?.getTs() ?? 0),
          knownSdkIds: new Set(sdkEvents.map((event) => event.getId())),
        }
      : undefined;
  const events = mergeThreadHistoryEvents(
    {
      events: [
        ...(root ? [root] : []),
        ...(serverHead ? fetched : [...(snapshot?.events ?? []), ...fetched]),
      ],
      complete,
      serverHead,
    },
    live,
    room.getThread(threadId)?.events ?? []
  );
  hydrateCachedEvents({ room, events });
  if (scheduler) {
    const decrypt = (event: MatrixEvent) => mx.decryptEventIfNeeded(event).catch(() => undefined);
    const timelineSet = thread?.timelineSet ?? room.getUnfilteredTimelineSet?.();
    await Promise.all(events.filter((event) => event.isEncrypted()).map(decrypt));
    await Promise.all(
      events
        .flatMap((event) => getPendingEdits(event.getId() ?? '', event, timelineSet))
        .map(decrypt)
    );
    hydrateCachedEvents({ room, events });
  }
  if (!isCurrent()) return { events: [], complete: false };
  if (serverHead && root) {
    // An exhausted server cursor outranks the root's possibly pre-redaction count.
    complete = true;
    if (persist) {
      const write = persist.forRoom(room);
      const ids = new Set(events.map((event) => event.getId()));
      // The usual cache write merges rows. Remove the cached replies this drain proved absent
      // before marking the child's own thread complete (the fork prefix is never written here).
      const removed = (snapshot?.events ?? []).flatMap((event) => {
        const id = event.getId();
        return id && id !== threadId && !ids.has(id) && eventBelongsToThread(event, threadId)
          ? [id]
          : [];
      });
      const deleted =
        !sessionId ||
        !removed.length ||
        (write.isCurrent() &&
          (await deleteThreadEventsFromCache(sessionId, room.roomId, threadId, removed)
            .then(() => true)
            .catch(() => undefined)));
      if (deleted && isCurrent()) {
        const count = getThreadReplyEventsForRoot(events, threadId).filter(
          (event) => !event.status
        ).length;
        write.persistThreadEventCache(threadId, events, root, null, true, true, count, true);
      }
    }
  }
  return { events, complete, serverHead, unavailable };
};
