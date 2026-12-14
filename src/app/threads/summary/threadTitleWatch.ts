import {
  MatrixEventEvent,
  RelationType,
  RoomEvent,
  RoomStateEvent,
  type MatrixClient,
  type MatrixEvent,
  type Room,
  type Thread,
} from 'matrix-js-sdk';
import { isRecord } from '../../lib/isRecord';
import { watchRoomThreads } from '../../matrix/watchRoomThreads';
import {
  getNoticeTitle,
  getThreadSummaryInfo,
  hasThreadSummary,
  isUndecrypted,
  THREAD_SUMMARY_METADATA_KEY,
  type ThreadSummaryInfo,
} from '../../matrix/protocol/threadSummary';
import { getAppliedEdit } from '../../matrix/protocol/untrustedContent';
import { getBundledThreadPreviews } from '../../event-store/threads/threadBundledPreviews';
import { isRedactedSummary } from '../../event-store/threads/threadSummarySelection';
import {
  captureThreadSummaryStateValidity,
  forgetRedactedThreadSummaries,
  getThreadSummaryStateSnapshot,
  runThreadSummaryBatch,
  storeThreadSummaryInState,
  subscribeToThreadSummaryState,
} from '../../event-store/threads/threadSummaryState';

// A device can learn a title from room state, a loaded notice, or a server bundle, including
// the latest-event wrapper. Persist it so a later reply or reload doesn't lose it.
// Encrypted rooms publish titles through encrypted notices only.

const getThreadRootId = (event: MatrixEvent): string | undefined => {
  if (event.threadRootId) return event.threadRootId;
  const relation: unknown = event.getOriginalContent()['m.relates_to'];
  if (
    isRecord(relation) &&
    relation.rel_type === RelationType.Thread &&
    typeof relation.event_id === 'string'
  )
    return relation.event_id;
  return undefined;
};

const findAppliedEditTarget = (room: Room, edit: MatrixEvent): MatrixEvent | undefined => {
  if (!hasThreadSummary(edit.getContent())) return undefined;
  const id = edit.getAssociatedId();
  if (!id) return undefined;
  const isTarget = (event: MatrixEvent | null | undefined): event is MatrixEvent =>
    event?.getId() === id && event.replacingEvent() === edit;
  const rootId = edit.threadRootId;
  const latest = rootId ? room.getThread(rootId)?.replyToEvent : undefined;
  if (isTarget(latest)) return latest;
  const target = room.findEventById(id);
  if (isTarget(target)) return target;
  // An unstamped bundled edit may only be held on an unopened thread's latest reply.
  if (!rootId) {
    for (const thread of room.getThreads()) {
      const reply = thread.replyToEvent;
      if (isTarget(reply)) return reply;
    }
  }
  return undefined;
};

/** Reads loaded notices and listens directly to detached latest-event wrappers. */
const createThreadTitleReader = (sessionId: string) => {
  type Scan = { seen: WeakSet<MatrixEvent>; lastEvents?: MatrixEvent[]; lastLength: number };
  const scanned = new WeakMap<Thread, Scan>();
  const awaiting = new WeakSet<MatrixEvent>();
  const stops = new Set<() => void>();
  const read = (room: Room, thread: Thread, excludedIds?: ReadonlySet<string>) => {
    const rescan = excludedIds !== undefined;
    if (!rescan && room.redactedBundledEdits?.size) {
      const winner = getThreadSummaryStateSnapshot(sessionId, room.roomId).get(thread.id);
      const redactedId = [winner?.eventId, winner?.replacingEventId].find(
        (id) => id !== undefined && room.redactedBundledEdits.has(id)
      );
      if (redactedId) {
        forgetRedactedThreadSummaries(sessionId, room.roomId, new Set([redactedId]));
        return;
      }
    }
    const { events, replyToEvent: latest } = thread;
    const edit = latest && getAppliedEdit(latest);
    const pending = latest && isUndecrypted(latest) ? latest : edit;
    const waiting = !!pending && isUndecrypted(pending);
    if (waiting && !awaiting.has(pending)) {
      awaiting.add(pending);
      const stop = () => {
        pending.off(MatrixEventEvent.Decrypted, onDecrypted);
        stops.delete(stop);
      };
      const onDecrypted = () => {
        // A detached wrapper may not re-emit on the client, even when a key arrives later.
        if (pending.isDecryptionFailure()) return;
        stop();
        read(room, thread);
      };
      pending.on(MatrixEventEvent.Decrypted, onDecrypted);
      stops.add(stop);
    }

    const state: Scan = scanned.get(thread) ?? { seen: new WeakSet(), lastLength: 0 };
    const scanAll = rescan || state.lastEvents !== events;
    if (latest && waiting) state.seen.delete(latest);
    const infos: ThreadSummaryInfo[] = [];
    let added = 0;
    const collect = (event: MatrixEvent) => {
      if (!state.seen.has(event)) added += 1;
      // A local echo or a pending latest wrapper may become readable in place.
      if (event.status !== null || (event === latest && waiting)) return;
      state.seen.add(event); // Client Decrypted/Replaced handles later content changes.
      const info = getNoticeTitle(room, thread.id, event);
      if (info && (!rescan || !isRedactedSummary(info, excludedIds))) infos.push(info);
    };
    let tail = events.length;
    while (tail > 0 && (scanAll || !state.seen.has(events[tail - 1]!))) collect(events[--tail]!);
    const suffix = infos.splice(0).reverse();
    let head = 0;
    while (head < tail && !state.seen.has(events[head]!)) collect(events[head++]!);
    // Growth unaccounted for by the two edges can be an out-of-order insertion.
    if (tail > 0 && added < events.length - state.lastLength) {
      for (let i = head; i < tail; i += 1) if (!state.seen.has(events[i]!)) collect(events[i]!);
    }
    const readDetached = (event: MatrixEvent | undefined | null) => {
      if (event?.status !== null || (!rescan && state.seen.has(event))) return undefined;
      state.seen.add(event);
      const info = getNoticeTitle(room, thread.id, event, true);
      return rescan && isRedactedSummary(info, excludedIds) ? undefined : info;
    };
    const previews = getBundledThreadPreviews(room, thread.rootEvent);
    const bundled = [previews.title, previews.fallbackTitle]
      .map(readDetached)
      .filter((info) => info !== undefined);
    const listed = waiting ? undefined : readDetached(latest);
    state.lastEvents = events;
    state.lastLength = events.length;
    scanned.set(thread, state);
    if (bundled.length || listed || infos.length || suffix.length) {
      storeThreadSummaryInState(
        sessionId,
        room.roomId,
        thread.id,
        ...bundled,
        listed,
        ...infos,
        ...suffix
      );
    }
  };
  return { read, stop: () => stops.forEach((stop) => stop()) };
};

/** The title a room's state holds for one thread, dated by the state event. */
const getStateTitle = (event: MatrixEvent): ThreadSummaryInfo | undefined => {
  const content = event.getContent();
  const info = getThreadSummaryInfo({ [THREAD_SUMMARY_METADATA_KEY]: content });
  if (!info?.summaryText) return undefined;
  const eventId = typeof content.event_id === 'string' ? content.event_id : undefined;
  return { ...info, eventTs: event.getTs(), ...(eventId ? { eventId } : {}) };
};

/** Saves the titles a room holds as state, now and as they change. Returns what stops it. */
const keepStateTitles = (sessionId: string, room: Room): (() => void) => {
  const save = (event: MatrixEvent) => {
    const threadRootId = event.getStateKey();
    if (event.getType() !== THREAD_SUMMARY_METADATA_KEY || !threadRootId?.startsWith('$')) return;
    if (room.hasEncryptionStateEvent()) return;
    const info = getStateTitle(event);
    if (info) storeThreadSummaryInState(sessionId, room.roomId, threadRootId, info);
  };
  room.currentState.getStateEvents(THREAD_SUMMARY_METADATA_KEY).forEach(save);
  room.on(RoomStateEvent.Events, save);
  return () => {
    room.removeListener(RoomStateEvent.Events, save);
  };
};

/**
 * Keeps the titles of every room's threads in the session's thread summary state: from the room's
 * state, and from the events each thread holds whenever the SDK announces or updates it. Returns
 * what stops it.
 */
export const keepThreadTitles = (mx: MatrixClient, sessionId: string): (() => void) => {
  const readers = new WeakMap<Room, ReturnType<typeof createThreadTitleReader>>();
  const publish = (room: Room, event: MatrixEvent) => {
    if (event.isDecryptionFailure()) return;
    const notice = event.isRelation(RelationType.Replace)
      ? findAppliedEditTarget(room, event)
      : event;
    if (!notice) return;
    const rootId = getThreadRootId(notice);
    if (!rootId) return;
    if (room.redactedBundledEdits.size) {
      const winner = getThreadSummaryStateSnapshot(sessionId, room.roomId).get(rootId);
      const editId = winner?.replacingEventId;
      if (
        winner &&
        editId &&
        winner.eventId === notice.getId() &&
        room.redactedBundledEdits.has(editId)
      ) {
        // The SDK already removed this bundled edit, but emits no Room.Redaction for it.
        forgetRedactedThreadSummaries(sessionId, room.roomId, new Set([editId]));
        return;
      }
    }
    const info = getNoticeTitle(room, rootId, notice, true);
    if (info) storeThreadSummaryInState(sessionId, room.roomId, rootId, info);
  };
  const onSummaryChanged = (event: MatrixEvent) => {
    const roomId = event.getRoomId();
    const room = roomId && mx.getRoom(roomId);
    if (room) publish(room, event);
  };
  mx.on(MatrixEventEvent.Decrypted, onSummaryChanged);
  mx.on(MatrixEventEvent.Replaced, onSummaryChanged);
  const stopRooms = watchRoomThreads(mx, {
    onThread: (room, thread) => readers.get(room)?.read(room, thread),
    onRoom: (room) => {
      const { roomId } = room;
      const reader = createThreadTitleReader(sessionId);
      readers.set(room, reader);
      let known = getThreadSummaryStateSnapshot(sessionId, roomId);
      let pending: { roots: Set<string>; excludedIds: Set<string> } | undefined;
      const onSummaryState = (redactedEventIds?: ReadonlySet<string>) => {
        const prev = known;
        known = getThreadSummaryStateSnapshot(sessionId, roomId);
        if (!redactedEventIds) return;

        const roots = pending?.roots ?? new Set<string>();
        if (known !== prev) {
          for (const rootId of prev.keys()) if (!known.has(rootId)) roots.add(rootId);
        }
        if (!roots.size) return;
        const excludedIds = pending?.excludedIds ?? new Set<string>();
        redactedEventIds.forEach((id) => excludedIds.add(id));
        if (pending) return;
        pending = { roots, excludedIds };
        const isCurrent = captureThreadSummaryStateValidity(sessionId, roomId);
        // Let the SDK finish applying the redaction before reading the surviving notices.
        queueMicrotask(() => {
          pending = undefined;
          if (readers.get(room) !== reader || !isCurrent()) return;
          for (const rootId of roots) {
            if (known.has(rootId)) continue;
            const thread = room.getThread(rootId);
            if (thread) reader.read(room, thread, excludedIds);
          }
        });
      };
      const stopSummary = subscribeToThreadSummaryState(sessionId, roomId, onSummaryState, {
        includeUnchangedRedactions: true,
      });
      const stopState = keepStateTitles(sessionId, room);
      const onEcho = (event: MatrixEvent) => {
        if (event.status === null) publish(room, event);
      };
      room.on(RoomEvent.LocalEchoUpdated, onEcho);
      return () => {
        readers.delete(room);
        reader.stop();
        room.off(RoomEvent.LocalEchoUpdated, onEcho);
        stopSummary();
        stopState();
      };
    },
    batchInitial: (room, initialize) => runThreadSummaryBatch(sessionId, room.roomId, initialize),
  });
  return () => {
    mx.off(MatrixEventEvent.Decrypted, onSummaryChanged);
    mx.off(MatrixEventEvent.Replaced, onSummaryChanged);
    stopRooms();
  };
};
