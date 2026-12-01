import {
  MatrixError,
  RelationType,
  type IEvent,
  type MatrixClient,
  type MatrixEvent,
  type Room,
} from 'matrix-js-sdk';
import to from 'await-to-js';
import { hydrateCachedEvents } from '../../event-store/cache/eventCacheEditUtils';
import {
  createPreferLiveEventMapper,
  decryptWithoutCacheWriteThrough,
  loadThreadCachedSnapshot,
} from '../../event-store/cache/eventRepository';
import { THREAD_BATCH_SIZE } from '../../event-store/cache/preloadSettings';
import { isCompleteCachedThreadSnapshot } from '../../event-store/cache/threadCacheSnapshot';
import { fetchRoomEventFor } from '../../event-store/cache/useRoomEvent';
import {
  enqueueThreadBackfillJob,
  MAX_THREAD_FETCH_ITERATIONS,
  type BackfillScheduler,
} from '../../event-store/engine';
import { readOnlyEventMapper } from '../../event-store/sdk/readOnlyEventMapper';
import { mergeThreadRenderEvents } from '../../event-store/threads/threadRenderUtils';
import { getThreadTimelineEvents } from '../../event-store/timeline/linkedTimelines';
import { getPendingEdits, reactionOrEditEvent } from '../../matrix/room';
import { isJoinedRoom } from '../../navigation/routeVisibility';
import { ErrorCode } from '../../matrix/cs-errorcode';
import { createEditRelationsView } from './editRelationsView';

export type ThreadHistory = {
  events: MatrixEvent[];
  edits?: MatrixEvent[];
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
  revalidate?: boolean;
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
  { mx, room, sessionId, scheduler, isCurrent, drainToStart, revalidate }: ThreadHistorySources,
  threadId: string,
  { liveEvents = [], forkPointId }: { liveEvents?: MatrixEvent[]; forkPointId?: string } = {}
): Promise<ThreadHistory> => {
  const thread = room.getThread(threadId);
  const liveRoot = thread?.rootEvent ?? room.findEventById(threadId);
  let root = liveRoot;
  const readEvent = readOnlyEventMapper(
    room,
    createPreferLiveEventMapper(room, mx.getEventMapper({ decrypt: false, preventReEmit: true }))
  );
  const mapEvent = (raw: Partial<IEvent>) =>
    raw.event_id === threadId && liveRoot ? liveRoot : readEvent(raw as IEvent);
  const snapshot =
    sessionId && !revalidate
      ? await loadThreadCachedSnapshot({
          sessionId,
          roomId: room.roomId,
          threadId,
          limit: THREAD_BATCH_SIZE,
          maxPages: MAX_THREAD_FETCH_ITERATIONS,
          mapEvent,
          // This read must not trigger the repository's optional legacy-edit cleanup.
          deleteEvents: () => Promise.resolve(),
          shouldContinue: isCurrent,
        }).catch(() => undefined)
      : undefined;
  const cachedRoot = snapshot?.events.find((event) => event.getId() === threadId);
  const sdkEvents = thread ? getThreadTimelineEvents(thread) : [];
  const live = mergeThreadRenderEvents(sdkEvents, liveEvents);
  const cachedIds = new Set(snapshot?.events.map((event) => event.getId()));
  const complete =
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
            mapEvent: drainToStart ? mapEvent : undefined,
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
  const fetched = page?.events ?? [];
  const serverHead =
    page && !page.nextBatchToken
      ? {
          ts: fetched.reduce((head, event) => Math.max(head, event.getTs()), root?.getTs() ?? 0),
          knownSdkIds: new Set(sdkEvents.map((event) => event.getId())),
        }
      : undefined;
  const sourceEvents = serverHead ? fetched : [...(snapshot?.events ?? []), ...fetched];
  const edits = sourceEvents.filter(
    (event) => event.getRelation()?.rel_type === RelationType.Replace
  );
  const events = mergeThreadHistoryEvents(
    { events: [...(root ? [root] : []), ...sourceEvents], complete, serverHead },
    live,
    room.getThread(threadId)?.events ?? []
  );
  // Hydrate rendering copies without applying a cached root revision to the SDK's root.
  const hydrate = () =>
    hydrateCachedEvents({ room, events: events.filter((event) => event !== liveRoot) });
  hydrate();
  if (scheduler) {
    const decrypt = (event: MatrixEvent) => decryptWithoutCacheWriteThrough(mx, event);
    const timelineSet = createEditRelationsView(edits)(
      thread?.timelineSet ?? room.getUnfilteredTimelineSet?.()
    );
    const encrypted = new Set([...events, ...edits].filter((event) => event.isEncrypted()));
    await Promise.all([...encrypted].map(decrypt));
    const pending = new Set(
      events.flatMap((event) => getPendingEdits(event.getId() ?? '', event, timelineSet))
    );
    await Promise.all([...pending].filter((event) => !encrypted.has(event)).map(decrypt));
    hydrate();
  }
  if (!isCurrent()) return { events: [], complete: false };
  // An exhausted server cursor outranks the root's possibly pre-redaction count.
  return {
    events: events.filter((event) => event.getRelation()?.rel_type !== RelationType.Replace),
    edits,
    complete: complete || !!(serverHead && root),
    serverHead,
    unavailable,
  };
};
