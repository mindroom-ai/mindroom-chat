import {
  EventTimelineSet,
  EventType,
  MatrixError,
  RelationType,
  type IEvent,
  type MatrixClient,
  MatrixEvent,
  type Room,
} from 'matrix-js-sdk';
import to from 'await-to-js';
import { hydrateCachedEvents } from '../../event-store/cache/eventCacheEditUtils';
import {
  loadCachedRoomEvent,
  decryptWithoutCacheWriteThrough,
  loadThreadCachedSnapshot,
} from '../../event-store/cache/eventRepository';
import { THREAD_BATCH_SIZE } from '../../event-store/cache/preloadSettings';
import { isCompleteCachedThreadSnapshot } from '../../event-store/cache/threadCacheSnapshot';
import {
  enqueueThreadBackfillJob,
  MAX_THREAD_FETCH_ITERATIONS,
  type BackfillScheduler,
} from '../../event-store/engine';
import { mergeThreadRenderEvents } from '../../event-store/threads/threadRenderUtils';
import { isThreadHistoryEvent } from '../../event-store/threads/threadFork';
import { getThreadTimelineEvents } from '../../event-store/timeline/linkedTimelines';
import { reactionOrEditEvent } from '../../matrix/room';
import { isJoinedRoom } from '../../navigation/routeVisibility';
import { withBundledEditRoom } from '../../matrix/client/bundledEditRoom';
import { isUnreadableYet } from '../../matrix/decryptionWaits';
import { cloneRawEvent, getSameSenderBundledEdit } from '../../matrix/editEvent';
import { compareEventRevisions, describeMatrixEventRevision } from '../../matrix/eventRevision';
import { getAppliedEdit } from '../../matrix/protocol/untrustedContent';
import { ErrorCode } from '../../matrix/cs-errorcode';
import { getKnownSyncedEditIds } from '../../matrix/client/syncedEdits';
import { arrivedAfterThreadHead, type ThreadServerHead } from './editRelationsView';

export type ThreadHistory = {
  events: MatrixEvent[];
  edits?: MatrixEvent[];
  complete: boolean;
  unavailable?: boolean;
  serverHead?: ThreadServerHead;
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

const readability = (event: MatrixEvent) => {
  const applied = getAppliedEdit(event);
  const editUnreadable = applied
    ? isUnreadableYet(applied)
    : getSameSenderBundledEdit(event.event)?.type === 'm.room.encrypted';
  return Number(!isUnreadableYet(event)) * 2 + Number(!editUnreadable);
};

/** Preserve the render merge's membership and edit ordering, breaking revision ties by readability. */
const mergeHistoryCopies = (existing: MatrixEvent[], incoming: MatrixEvent[]) => {
  const merged = mergeThreadRenderEvents(existing, incoming);
  const byId = new Map(merged.map((event, index) => [event.getId(), index]));
  for (const copy of [...existing, ...incoming]) {
    const id = copy.getId();
    const index = id ? byId.get(id) : undefined;
    if (index === undefined) continue;
    const winner = merged[index]!;
    if (
      copy !== winner &&
      !copy.isRedacted() &&
      !winner.isRedacted() &&
      readability(copy) > readability(winner) &&
      compareEventRevisions(
        describeMatrixEventRevision(copy),
        describeMatrixEventRevision(winner)
      ) === 0
    )
      merged[index] = copy;
  }
  return merged;
};

const replacement = (event: MatrixEvent) => describeMatrixEventRevision(event).replacement;

/** A drain owns membership. Rendered rows may fill in readable copies or newer arrivals. */
export const mergeThreadHistoryEvents = (
  { events, edits, serverHead }: Pick<ThreadHistory, 'events' | 'edits' | 'serverHead'>,
  rows: MatrixEvent[],
  sdkLive: MatrixEvent[]
): MatrixEvent[] => {
  if (!serverHead) return mergeHistoryCopies(events, [...rows, ...sdkLive]);
  const ids = new Set(events.map((event) => event.getId()));
  const editIds = new Set([
    ...events.map((event) => replacement(event)?.eventId),
    ...(edits ?? []).map((edit) => edit.getId()),
  ]);
  const arrived = (id: string | undefined, ts: number) =>
    arrivedAfterThreadHead(serverHead, id, ts);
  const canUpgrade = (event: MatrixEvent) => {
    if (!serverHead.editsAuthoritative) return true;
    const edit = replacement(event);
    return !edit || editIds.has(edit.eventId) || arrived(edit.eventId, edit.ts);
  };
  return mergeHistoryCopies(events, [
    ...rows.filter((event) => ids.has(event.getId()) && canUpgrade(event)),
    ...sdkLive.filter((event) =>
      ids.has(event.getId())
        ? canUpgrade(event)
        : event.status || arrived(event.getId(), event.getTs())
    ),
  ]);
};

const copyEvent = (source: MatrixEvent): MatrixEvent => {
  const copy = new MatrixEvent(cloneRawEvent(withBundledEditRoom(source.event)));
  const clear = source.getClearContent();
  if (clear && !source.isDecryptionFailure()) {
    // The SDK snapshot shares decrypted content and emitters. Copy only the clear payload instead.
    copy['setClearData']({ clearEvent: cloneRawEvent({ type: source.getType(), content: clear }) });
  }
  copy.status = source.status;
  return copy;
};

/** Keep the wire event, plaintext and applied edit, but no SDK listeners or thread attachment. */
export const copyThreadHistoryEvent = (source: MatrixEvent): MatrixEvent => {
  const copy = copyEvent(source);
  const applied = getAppliedEdit(source);
  if (applied) copy.makeReplaced(copyEvent(applied));
  return copy;
};

/** Read history beside the SDK timeline, never by extending its scroll window. No scheduler means cache only. */
export const loadThreadHistory = async (
  { mx, room, sessionId, scheduler, isCurrent, drainToStart, revalidate }: ThreadHistorySources,
  threadId: string,
  { liveEvents = [], forkPointId }: { liveEvents?: MatrixEvent[]; forkPointId?: string } = {}
): Promise<ThreadHistory> => {
  // SDK redaction can move a thread-attributed event onto a room's main timeline.
  const detachedRoom = Object.create(room) as Room;
  const detachedTimeline = new EventTimelineSet(undefined).getLiveTimeline();
  detachedRoom.getLiveTimeline = () => detachedTimeline;
  detachedRoom.findEventById = (id) => room.findEventById(id);
  // The SDK mapper reuses known events even with preventReEmit; history must own its copies.
  const mapEvent = (raw: Partial<IEvent>) => {
    const copy = new MatrixEvent(
      cloneRawEvent(withBundledEditRoom({ ...raw, room_id: raw.room_id ?? room.roomId }))
    );
    const live = raw.event_id ? room.findEventById(raw.event_id) : undefined;
    const redaction =
      copy.getUnsigned().redacted_because ??
      (live?.isRedacted()
        ? (live.getUnsigned().redacted_because ?? {
            type: EventType.RoomRedaction,
            redacts: raw.event_id,
          })
        : undefined);
    if (redaction) copy.makeRedacted(new MatrixEvent(cloneRawEvent(redaction)), detachedRoom);
    return copy;
  };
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
  const thread = room.getThread(threadId);
  const liveRoot = thread?.rootEvent ?? room.findEventById(threadId);
  const cached = snapshot?.events ?? [];
  const cachedRoot = cached.find((event) => event.getId() === threadId);
  let root = liveRoot ? copyThreadHistoryEvent(liveRoot) : cachedRoot;
  const sdkEvents = thread ? getThreadTimelineEvents(thread) : [];
  const live = mergeThreadRenderEvents(sdkEvents, liveEvents);
  const cachedIds = new Set(cached.map((event) => event.getId()));
  const complete =
    !!snapshot &&
    !!root &&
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
      rootEvent: liveRoot,
      cachedRootEvent: cachedRoot,
      cachedEvents: cached.filter((event) => isThreadHistoryEvent(event, threadId)),
      snapshotComplete: snapshot.snapshotComplete === true,
      tailLoaded: snapshot.tailLoaded === true,
    });
  const sdkRelations =
    thread?.timelineSet?.relations ?? room.getUnfilteredTimelineSet?.()?.relations;
  const knownSdkIds = new Set([
    ...(!complete && scheduler ? getKnownSyncedEditIds() : []),
    ...live.flatMap((event) => {
      const id = event.getId() ?? '';
      return [
        id,
        replacement(event)?.eventId,
        ...(sdkRelations?.getAllChildEventsForEvent?.(id) ?? []).map((child) => child.getId()),
      ];
    }),
  ]);
  const [relationsError, page] =
    !complete && scheduler && isCurrent()
      ? await to(
          enqueueThreadBackfillJob({
            mx,
            scheduler,
            room,
            threadId,
            drainToStart,
            mapEvent,
          })
        )
      : [];
  if (!isCurrent()) return { events: [], complete: false };
  const currentThread = room.getThread(threadId);
  const currentRoot = currentThread?.rootEvent ?? room.findEventById(threadId);
  if (currentRoot && currentRoot !== liveRoot) root = copyThreadHistoryEvent(currentRoot);
  let unavailable = isUnavailable(relationsError);
  if (!root && scheduler && isCurrent() && !unavailable) {
    const raw =
      sessionId && !revalidate
        ? await loadCachedRoomEvent(sessionId, room.roomId, threadId).catch(() => undefined)
        : undefined;
    const [error, fetchedRoot] = raw
      ? [undefined, raw]
      : await to(mx.fetchRoomEvent(room.roomId, threadId));
    unavailable = isUnavailable(error);
    if (fetchedRoot) root = mapEvent(fetchedRoot);
  }
  if (!isCurrent()) return { events: [], complete: false };
  const fetched = page?.events ?? [];
  const serverHead =
    page && !page.nextBatchToken
      ? {
          ts: fetched.reduce((head, event) => Math.max(head, event.getTs()), root?.getTs() ?? 0),
          knownSdkIds,
          editsAuthoritative: page.includesNestedRelations,
        }
      : undefined;
  const sourceEvents = serverHead ? fetched : [...cached, ...fetched];
  // The replies endpoint does not return the root. Keep any cached evidence of its redaction.
  if (cachedRoot?.isRedacted()) root = cachedRoot;
  const rootRedactions = cached.filter(
    (event) => event.isRedaction() && event.getAssociatedId() === threadId
  );
  const edits = sourceEvents.filter(
    (event) => event.getRelation()?.rel_type === RelationType.Replace
  );
  const events = mergeThreadHistoryEvents(
    {
      events: root ? [root, ...sourceEvents, ...rootRedactions] : sourceEvents,
      edits,
      serverHead,
    },
    live.map(copyThreadHistoryEvent),
    (room.getThread(threadId)?.events ?? []).map(copyThreadHistoryEvent)
  );
  hydrateCachedEvents({ room: detachedRoom, events });
  if (scheduler) {
    // Only decrypt the copies this read owns, not live pending edits from SDK relations.
    const detached = [
      ...events,
      ...edits,
      ...events.flatMap((event) => getAppliedEdit(event) ?? []),
    ];
    await Promise.all(
      [...new Set(detached)]
        .filter((event) => event.isEncrypted())
        .map((event) => decryptWithoutCacheWriteThrough(mx, event))
    );
    hydrateCachedEvents({ room: detachedRoom, events });
  }
  if (!isCurrent()) return { events: [], complete: false };
  const threadEvents = events.filter((event) => isThreadHistoryEvent(event, threadId));
  const threadEventIds = new Set(threadEvents.map((event) => event.getId()));
  // An exhausted server cursor outranks the root's possibly pre-redaction count.
  return {
    events: threadEvents,
    edits: edits.filter((edit) => threadEventIds.has(edit.getRelation()?.event_id)),
    complete: complete || !!(serverHead && root),
    serverHead,
    unavailable,
  };
};

export const loadForkHopHistory = (
  sources: ThreadHistorySources,
  roomId: string,
  threadId: string,
  forkPointId: string
): Promise<ThreadHistory> => {
  const { mx, room, isCurrent } = sources;
  const parent = resolveHopRoom(mx, room, roomId);
  if (!parent) return Promise.resolve({ events: [], complete: false, unavailable: true });
  return loadThreadHistory(
    {
      ...sources,
      room: parent,
      isCurrent: () => isCurrent() && resolveHopRoom(mx, room, roomId) === parent,
    },
    threadId,
    { forkPointId }
  );
};
