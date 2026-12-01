import {
  EventTimelineSet,
  MatrixEvent,
  RelationType,
  type IEvent,
  type MatrixClient,
  type Room,
} from 'matrix-js-sdk';
import to from 'await-to-js';
import { withBundledEditRoom } from '../../matrix/client/bundledEditRoom';
import { releaseDetachedDecryptionsOnAbort } from '../../matrix/client/detachedEventDecryption';
import { getSyncedEdit } from '../../matrix/client/syncedEdits';
import { isUnreadableYet } from '../../matrix/decryptionWaits';
import {
  cloneRawEvent,
  getSerializedReplacementEvent,
  getSerializedReplacementEventId,
} from '../../matrix/editEvent';
import {
  collectKnownRedactedEventIds,
  createIsKnownRedacted,
  mergeRawEventRevisions,
  mergeSameIdEventRevision,
  stripRedactedBorrowedEditMetadata,
  stripRedactedRelationsFromRawEvent,
  withoutRawReplacement,
} from '../../matrix/eventRevision';
import { getAiRunInfo } from '../../matrix/protocol/aiRun';
import { isMindroomAgentUserId } from '../../matrix/protocol/agentIdentity';
import { getAppliedEdit } from '../../matrix/protocol/untrustedContent';
import {
  collectMessageEdits,
  resolveMessageEdits,
  withLiveBorrowedEditDonors,
} from '../../matrix/room';
import { hydrateCachedEvents } from '../cache/eventCacheEditUtils';
import {
  decryptWithoutCacheWriteThrough,
  loadThreadCachedSnapshot,
} from '../cache/eventRepository';
import { THREAD_BATCH_SIZE } from '../cache/preloadSettings';
import { isCompleteCachedThreadSnapshot } from '../cache/threadCacheSnapshot';
import { enqueueThreadBackfillJob, type BackfillScheduler } from '../engine';
import {
  isThreadHistoryUnavailable,
  MAX_THREAD_FETCH_ITERATIONS,
} from '../engine/threadRelationsFetcher';
import { getThreadTimelineEvents } from '../timeline/linkedTimelines';
import {
  cutThreadAtForkPoint,
  isThreadHistoryEvent,
  parseThreadForkRef,
  resolveHopRoom,
} from './threadFork';
import { compareThreadRenderOrder } from './threadRenderUtils';

export type ThreadHistory = {
  events: MatrixEvent[];
  edits: MatrixEvent[];
  complete: boolean;
  unavailable?: boolean;
};
export type ThreadHistorySources = {
  mx: MatrixClient;
  room: Room;
  sessionId?: string;
  isCurrent: () => boolean;
  signal?: AbortSignal;
  scheduler?: BackfillScheduler;
  drainToStart?: boolean;
  revalidate?: boolean;
  redactions?: readonly MatrixEvent[];
};

const emptyHistory = (): ThreadHistory => ({ events: [], edits: [], complete: false });
const unavailableHistory = (): ThreadHistory => ({ ...emptyHistory(), unavailable: true });

const copyThreadHistoryEvent = (source: MatrixEvent, raw = source.event) => {
  const copy = new MatrixEvent(cloneRawEvent(raw));
  const clear = source.getClearContent();
  if (clear && !source.isDecryptionFailure() && !copy.isRedacted()) {
    copy['setClearData']({ clearEvent: cloneRawEvent({ type: source.getType(), content: clear }) });
  }
  copy.status = source.status;
  return copy;
};

const indexEvents = (events: readonly MatrixEvent[]) =>
  new Map(
    events.flatMap((event) => {
      const id = event.getId();
      return id ? [[id, event] as const] : [];
    })
  );

/** Validate history beside the SDK timeline. Only a visible fork cut may reuse live rows. */
export const readThreadHistory = async (
  {
    mx,
    room,
    sessionId,
    scheduler,
    isCurrent: sourceIsCurrent,
    signal,
    drainToStart,
    revalidate,
    redactions = [],
  }: ThreadHistorySources,
  threadId: string,
  {
    liveEvents = [],
    forkPointId,
    reuseLiveRows = false,
  }: { liveEvents?: readonly MatrixEvent[]; forkPointId?: string; reuseLiveRows?: boolean } = {}
): Promise<ThreadHistory> => {
  const isCurrent = () => !signal?.aborted && sourceIsCurrent();
  if (!isCurrent()) return emptyHistory();
  const withRoom = (raw: Partial<IEvent>) =>
    withBundledEditRoom({ ...raw, room_id: raw.room_id ?? room.roomId });
  const mapEvent = (raw: Partial<IEvent>) => new MatrixEvent(cloneRawEvent(withRoom(raw)));
  const snapshot =
    sessionId && !revalidate
      ? await loadThreadCachedSnapshot({
          sessionId,
          roomId: room.roomId,
          threadId,
          limit: THREAD_BATCH_SIZE,
          maxPages: MAX_THREAD_FETCH_ITERATIONS,
          mapEvent,
          // A read must not trigger legacy-edit cleanup.
          deleteEvents: () => Promise.resolve(),
          shouldContinue: isCurrent,
        }).catch(() => undefined)
      : undefined;
  if (!isCurrent()) return emptyHistory();
  const thread = room.getThread(threadId);
  const liveRoot = thread?.rootEvent ?? room.findEventById(threadId);
  const live = indexEvents([...liveEvents, ...(thread ? getThreadTimelineEvents(thread) : [])]);
  const cached = snapshot?.events ?? [];
  const cachedById = indexEvents(cached);
  const cachedRoot = cachedById.get(threadId);
  const completeCache =
    !!snapshot &&
    !!(liveRoot ?? cachedRoot) &&
    (!forkPointId || cachedById.has(forkPointId)) &&
    [...live].every(
      ([id, event]) =>
        event.status ||
        event.isRedacted() ||
        !isThreadHistoryEvent(event, threadId) ||
        id === threadId ||
        cachedById.has(id)
    ) &&
    isCompleteCachedThreadSnapshot({
      ...snapshot,
      room,
      threadId,
      beforeToken: snapshot.beforeToken ?? null,
      rootEvent: liveRoot,
      cachedRootEvent: cachedRoot,
      cachedEvents: cached.filter((event) => isThreadHistoryEvent(event, threadId)),
      snapshotComplete: snapshot.snapshotComplete === true,
      tailLoaded: snapshot.tailLoaded === true,
    });
  let root = cachedRoot?.isRedacted() ? cachedRoot : (liveRoot ?? cachedRoot);
  // The root is outside /relations. A stale SDK root must not hide a newer cached bundle.
  if (forkPointId && !drainToStart && liveRoot && cachedRoot?.getRoomId() === room.roomId) {
    root = mapEvent(mergeRawEventRevisions(cachedRoot.event, liveRoot.event));
  }
  // A locally held root may still show spend or ancestry that the server has redacted.
  const verifyRoot =
    scheduler &&
    (!root ||
      (drainToStart &&
        !root.isRedacted() &&
        (root.isEncrypted() ||
          isMindroomAgentUserId(root.getSender()) ||
          getAiRunInfo(root.getOriginalContent()) ||
          parseThreadForkRef(root.getOriginalContent()))));
  const [[error, page], [rootError, rawRoot]] = await Promise.all([
    scheduler && (drainToStart || !completeCache)
      ? to(
          enqueueThreadBackfillJob({
            mx,
            scheduler,
            room,
            threadId,
            kind: drainToStart ? 'thread-backfill-drain' : 'thread-backfill-read',
            mapEvent,
            signal,
          })
        )
      : [],
    verifyRoot && typeof mx.fetchRoomEvent === 'function'
      ? to(mx.fetchRoomEvent(room.roomId, threadId))
      : [],
  ]);
  if (!isCurrent()) return emptyHistory();
  if (isThreadHistoryUnavailable(error) || isThreadHistoryUnavailable(rootError))
    return unavailableHistory();
  if (rawRoot) root = mapEvent(rawRoot);
  const rootVerified = !verifyRoot || !!rawRoot;

  const inRoom = (event: MatrixEvent) => event.getRoomId() === room.roomId;
  const remote = page?.events ?? [];
  const exhausted = !!page && !page.nextBatchToken;
  const replies = indexEvents([...(exhausted ? [] : cached), ...remote].filter(inRoom));
  if (root) replies.set(threadId, root);
  for (const [id, event] of live) {
    if (
      inRoom(event) &&
      !replies.has(id) &&
      (!exhausted || event.status) &&
      isThreadHistoryEvent(event, threadId)
    )
      replies.set(id, event);
  }
  // SDK makeRedacted can move a thread row to the main timeline. Give it a private timeline and
  // still let cache hydration consult the live room's redaction decisions.
  const detachedRoom = Object.create(room) as Room;
  const detachedTimeline = new EventTimelineSet(undefined).getLiveTimeline();
  detachedRoom.getLiveTimeline = () => detachedTimeline;
  const editsAuthoritative = exhausted && page.includesNestedRelations;
  const localRedactions = [...cached, ...redactions].filter(
    (event) => event.isRedaction() && inRoom(event)
  );
  const batch = [...cached, ...remote, ...redactions, ...live.values()].filter(inRoom);
  if (root && inRoom(root)) batch.push(root);
  const redactedIds = collectKnownRedactedEventIds(
    room,
    batch.map(({ event }) => event)
  );
  const isKnownRedacted = createIsKnownRedacted(room, redactedIds);
  const rootBundle =
    editsAuthoritative && !rawRoot && root && getSerializedReplacementEventId(root);
  const staleRootBundle =
    rootBundle && !replies.has(rootBundle) ? new Set([rootBundle]) : undefined;
  const detached = (event: MatrixEvent) => {
    const id = event.getId();
    const known = id ? (room.findEventById(id) ?? live.get(id)) : undefined;
    let raw = stripRedactedRelationsFromRawEvent(
      withRoom(withLiveBorrowedEditDonors(event)),
      redactedIds
    );
    raw = stripRedactedBorrowedEditMetadata(raw, redactedIds);
    // A root from live state or cache is outside the replies response. Its stale bundle cannot
    // override an authoritative nested-relations read.
    if (id === threadId && staleRootBundle)
      raw = stripRedactedRelationsFromRawEvent(raw, staleRootBundle);
    const copy = copyThreadHistoryEvent(event.getClearContent() ? event : (known ?? event), raw);
    const redaction = event.getUnsigned().redacted_because ?? known?.getUnsigned().redacted_because;
    if (redaction) copy.makeRedacted(new MatrixEvent(cloneRawEvent(redaction)), detachedRoom);
    return copy;
  };
  const editHints = new Set<string>();
  const knownEdits = new Map<string, MatrixEvent>();
  const relations = thread?.timelineSet ?? room.getUnfilteredTimelineSet?.();
  for (const [id, event] of replies) {
    if (!isThreadHistoryEvent(event, threadId)) continue;
    const sdk = room.findEventById(id) ?? live.get(id) ?? event;
    const candidates = collectMessageEdits(id, sdk, relations, getSyncedEdit(id));
    const bundle = !editsAuthoritative && sdk !== event && getSerializedReplacementEvent(event);
    if (getAppliedEdit(sdk) || getSerializedReplacementEventId(sdk)) editHints.add(id);
    for (const edit of [...candidates, ...(bundle ? [bundle] : [])]) {
      const editId = edit.getId();
      if (
        editId &&
        (!edit.getRoomId() || edit.getRoomId() === room.roomId) &&
        !isKnownRedacted(edit) &&
        (!editsAuthoritative || replies.has(editId) || edit.status) &&
        (edit.getClearContent() || !knownEdits.get(editId)?.getClearContent())
      ) {
        knownEdits.set(editId, edit);
      }
    }
  }
  for (const id of collectKnownRedactedEventIds(
    room,
    [...knownEdits.values()].map(withLiveBorrowedEditDonors)
  )) {
    redactedIds.add(id);
  }
  const events = [
    ...[...replies].map(([id, event]) => {
      const copy = detached(event);
      const sdkEdit = knownEdits.get(id);
      return sdkEdit?.getClearContent() && !copy.getClearContent() && !copy.isRedacted()
        ? copyThreadHistoryEvent(sdkEdit, copy.event)
        : copy;
    }),
    ...[...knownEdits].filter(([id]) => !replies.has(id)).map(([, event]) => detached(event)),
    ...localRedactions.map(detached),
  ];
  hydrateCachedEvents({ room: detachedRoom, events });
  if (scheduler) {
    const encrypted = new Set(events.flatMap((event) => [event, getAppliedEdit(event) ?? event]));
    const copies = [...encrypted].filter((event) => event.isEncrypted());
    const decryptions = copies.map((event) => decryptWithoutCacheWriteThrough(mx, event));
    if (signal && copies.length) releaseDetachedDecryptionsOnAbort(mx, copies, signal);
    await Promise.all(decryptions);
    hydrateCachedEvents({ room: detachedRoom, events });
  }
  if (!isCurrent()) return emptyHistory();
  const rows = events
    .filter((event) => isThreadHistoryEvent(event, threadId))
    .sort(compareThreadRenderOrder);
  const ids = indexEvents(rows);
  const editsByTarget = new Map<string, MatrixEvent[]>();
  const bundledEdits = [...ids].flatMap(([id, row]) => collectMessageEdits(id, row, undefined));
  const edits = [...new Set([...events, ...bundledEdits])].filter((event) => {
    const relation = event.getRelation();
    const targetId = relation?.event_id;
    if (!targetId || relation.rel_type !== RelationType.Replace || isKnownRedacted(event))
      return false;
    const target = ids.get(targetId);
    if (!target || target.isRedacted() || target.getSender() !== event.getSender()) return false;
    const siblings = editsByTarget.get(targetId) ?? [];
    siblings.push(event);
    editsByTarget.set(targetId, siblings);
    return true;
  });
  // Reply counts do not tell us whether compaction dropped a cost-bearing older edit. Check
  // edit evidence before hydration strips known-redacted bundles and applies the newest edit.
  for (const event of batch) {
    const relation = event.getRelation();
    const target = relation?.rel_type === RelationType.Replace ? relation.event_id : undefined;
    if (target && ids.get(target)?.getSender() === event.getSender()) editHints.add(target);
    const id = event.getId();
    if (id && (getSerializedReplacementEventId(event) || getAppliedEdit(event))) editHints.add(id);
  }
  const editsProved =
    !drainToStart ||
    editsAuthoritative ||
    rows.every((row) => {
      const id = row.getId();
      if (!id || row.isRedacted() || !isMindroomAgentUserId(row.getSender())) return true;
      const candidates = editsByTarget.get(id) ?? [];
      if (!candidates.length && !editHints.has(id)) return true;
      const { shown, content } = resolveMessageEdits(row, candidates);
      return !!shown && !!getAiRunInfo(content);
    });
  const complete = drainToStart
    ? exhausted && !!root && rootVerified && editsProved
    : completeCache || (exhausted && !!root);
  const cut =
    reuseLiveRows && !drainToStart && forkPointId
      ? cutThreadAtForkPoint(threadId, rows, forkPointId)
      : undefined;
  if (!cut) return { events: rows, edits, complete };

  // Membership, decryption and redaction are validated on copies first. Only the displayed
  // rows get their SDK identity back; do not map standalone rows into the room or its timelines.
  const visible = new Set(cut);
  const sdkThread = room.getThread(threadId);
  const sdkRows = indexEvents(sdkThread ? getThreadTimelineEvents(sdkThread) : []);
  const mapSdkEvent = mx.getEventMapper();
  const display = rows.map((row) => {
    if (!visible.has(row) || !isCurrent()) return row;
    const id = row.getId()!;
    const sdk =
      room.findEventById(id) ?? (id === threadId ? sdkThread?.rootEvent : sdkRows.get(id));
    if (!sdk || !inRoom(sdk) || sdk.getSender() !== row.getSender()) return row;
    if (sdk.status) return sdk;

    const replacement = getAppliedEdit(row);
    const applied = getAppliedEdit(sdk);
    const pruned = stripRedactedRelationsFromRawEvent(sdk.event, redactedIds);
    if (pruned !== sdk.event) sdk.setUnsigned(pruned.unsigned ?? {});
    if (applied && isKnownRedacted(applied)) sdk.makeReplaced();
    else if (applied && replacement && applied.getId() === replacement.getId()) {
      const raw = withLiveBorrowedEditDonors(applied);
      const prunedEdit = stripRedactedBorrowedEditMetadata(raw, redactedIds);
      if (prunedEdit !== raw) sdk.makeReplaced(new MatrixEvent(prunedEdit));
    }

    // Include the validated applied edit (which may have arrived as a standalone relation).
    // Revision merging keeps a newer live edit, and uses the already-decrypted edit when mapped.
    const rawEvent = replacement
      ? {
          ...row.event,
          unsigned: {
            ...row.getUnsigned(),
            'm.relations': { ...row.getUnsigned()['m.relations'], 'm.replace': replacement.event },
          },
        }
      : withoutRawReplacement(row.event);
    mergeSameIdEventRevision({
      liveEvent: sdk,
      rawEvent,
      // An unreadable replacement must have SDK-owned key retries, not this read's lease.
      mapEvent: (raw) =>
        replacement && raw.event_id === replacement.getId() && !isUnreadableYet(replacement)
          ? replacement
          : mapSdkEvent(raw),
      room,
    });
    if (isUnreadableYet(sdk) && row.getClearContent()) {
      // The SDK owns decryption of its event; the view's abort still releases its copies.
      void mx.decryptEventIfNeeded(sdk).catch(() => undefined);
    }
    return sdk;
  });
  return isCurrent() ? { events: display, edits, complete } : emptyHistory();
};

export const loadForkHopHistory = (
  sources: ThreadHistorySources,
  roomId: string,
  threadId: string,
  forkPointId: string,
  { reuseLiveRows = false }: { reuseLiveRows?: boolean } = {}
): Promise<ThreadHistory> => {
  const { mx, room, isCurrent } = sources;
  const parent = resolveHopRoom(mx, room, roomId);
  if (!parent) return Promise.resolve(unavailableHistory());
  return readThreadHistory(
    {
      ...sources,
      room: parent,
      isCurrent: () => isCurrent() && resolveHopRoom(mx, room, roomId) === parent,
    },
    threadId,
    { forkPointId, reuseLiveRows }
  );
};
