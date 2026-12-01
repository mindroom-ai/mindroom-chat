import {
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
import {
  getAuthoritativeCachedThreadReplyCount,
  isCompleteCachedThreadSnapshot,
} from '../../event-store/cache/threadCacheSnapshot';
import {
  enqueueThreadBackfillJob,
  MAX_THREAD_FETCH_ITERATIONS,
  type BackfillScheduler,
} from '../../event-store/engine';
import { buildThreadReplyCountMap } from '../../event-store/threads/threadUtils';
import { mergeThreadRenderEvents } from '../../event-store/threads/threadRenderUtils';
import { getThreadTimelineEvents } from '../../event-store/timeline/linkedTimelines';
import { getPendingEdits, reactionOrEditEvent } from '../../matrix/room';
import { isJoinedRoom } from '../../navigation/routeVisibility';
import { withBundledEditRoom } from '../../matrix/client/bundledEditRoom';
import { isUnreadableYet } from '../../matrix/decryptionWaits';
import { cloneRawEvent, getSameSenderBundledEdit } from '../../matrix/editEvent';
import { compareEventRevisions, describeMatrixEventRevision } from '../../matrix/eventRevision';
import { getAppliedEdit } from '../../matrix/protocol/untrustedContent';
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

/** A drain owns membership; rendered rows can only upgrade the IDs it actually returned. */
export const mergeThreadHistoryEvents = (
  { events, serverHead }: ThreadHistory,
  rows: MatrixEvent[],
  sdkLive: MatrixEvent[]
): MatrixEvent[] => {
  if (!serverHead) return mergeHistoryCopies(events, [...rows, ...sdkLive]);
  const ids = new Set(events.map((event) => event.getId()));
  return mergeHistoryCopies(events, [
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
  const thread = room.getThread(threadId);
  const liveRoot = thread?.rootEvent ?? room.findEventById(threadId);
  // The SDK mapper reuses known events even with preventReEmit; history must own its copies.
  const mapEvent = (raw: Partial<IEvent>) => {
    const copy = new MatrixEvent(
      cloneRawEvent(withBundledEditRoom({ ...raw, room_id: raw.room_id ?? room.roomId }))
    );
    const redaction = copy.getUnsigned().redacted_because;
    if (redaction) copy.makeRedacted(new MatrixEvent(redaction), room);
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
  const cached = snapshot?.events ?? [];
  const cachedRoot = cached.find((event) => event.getId() === threadId);
  let root = liveRoot ? copyThreadHistoryEvent(liveRoot) : cachedRoot;
  const expected = getAuthoritativeCachedThreadReplyCount({
    rootEvent: liveRoot,
    cachedRootEvent: cachedRoot,
    expectedReplyCount: snapshot?.expectedReplyCount,
  });
  const disputed =
    typeof expected === 'number' &&
    (buildThreadReplyCountMap(cached).get(threadId) ?? 0) > expected;

  const sdkEvents = thread ? getThreadTimelineEvents(thread) : [];
  const live = mergeThreadRenderEvents(sdkEvents, disputed ? [] : liveEvents);
  const cachedIds = new Set(cached.map((event) => event.getId()));
  const complete =
    !!snapshot &&
    !disputed &&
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
            mapEvent,
            shouldContinue: drainToStart ? isCurrent : undefined,
          })
        )
      : [];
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
          knownSdkIds: new Set(sdkEvents.map((event) => event.getId())),
        }
      : undefined;
  const sourceEvents = serverHead || disputed ? fetched : [...cached, ...fetched];
  // The replies endpoint does not return the root. Keep any cached evidence of its redaction.
  if (cachedRoot?.isRedacted()) root = cachedRoot;
  const rootRedactions = cached.filter(
    (event) => event.isRedaction() && event.getAssociatedId() === threadId
  );
  const edits = sourceEvents.filter(
    (event) => event.getRelation()?.rel_type === RelationType.Replace
  );
  const events = mergeThreadHistoryEvents(
    { events: [...(root ? [root] : []), ...sourceEvents, ...rootRedactions], complete, serverHead },
    live.map(copyThreadHistoryEvent),
    (room.getThread(threadId)?.events ?? []).map(copyThreadHistoryEvent)
  );
  const hydrate = () => hydrateCachedEvents({ room, events });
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
