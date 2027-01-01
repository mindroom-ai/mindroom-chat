import { MatrixEvent, RelationType, type MatrixClient, type Room } from 'matrix-js-sdk';
import { startDeepTracePhase } from '../../diagnostics/deepTrace';
import { combineAbortSignals } from '../../lib/combineAbortSignals';
import { arePlainValuesEqual } from '../../lib/arePlainValuesEqual';
import { waitForInteractionIdle } from '../../navigation/interactionIdle';
import { hydrateCachedEvents } from '../../event-store/cache/eventCacheEditUtils';
import {
  captureCacheStoreWriteLease,
  decryptDetachedEvents,
  isCacheStoreWriteLeaseCurrent,
  loadCachedEventsAcrossRoomScopes,
  type AllThreadsFact,
  PAGE_SIZE,
  saveAllThreadsLocation,
  yieldMacrotask,
  type AllThreadsLocation,
} from '../../event-store/cache/eventRepository';
import type { SyncEngine } from '../../event-store/engine/types';
import {
  getKnownThreadReplyCount,
  getThreadRootCandidate,
  isVisibleThreadReplyEvent,
} from '../../event-store/threads/threadUtils';
import type { ScrollAnchorSnapshot } from '../../ui/scrollAnchorMemory';
import { isUnreadableYet } from '../../matrix/decryptionWaits';
import { isKnownRedactedEventId, mergeRawEventRevisions } from '../../matrix/eventRevision';
import { resolveThreadRevision } from '../../event-store/threads/threadRevision';
import { getThreadSummaryEventInfo } from '../../matrix/protocol/threadSummary';
import {
  getCrossRoomThreadIndexKey,
  parseCrossRoomThreadIndexKey,
} from '../cross-room/crossRoomThreadIndexKey';
import { getThreadSummaryReply } from '../../matrix/client/unopenedThreadEdits';
import {
  getThreadListRoot,
  hasCompleteServerThreadList,
} from '../../event-store/threads/roomThreadList';
import { isZeroReplyStandaloneThreadRootEvent } from '../../event-store/threads/compactThreadRootData';
import { pendingThreadReplyCount } from '../../matrix/client/threadReplyCounts';
import { persistThreadListRoot } from '../overview/threadRootPersistence';
import {
  previewPointers,
  type AllThreadsLocalEvents,
  type AllThreadsRow,
  type createAllThreadsRoomSnapshot,
} from './allThreadsRoomSnapshot';
import { getAppliedEdit } from '../../matrix/protocol/untrustedContent';
import { isToolApprovalEvent } from '../../matrix/protocol/toolApproval';

const SEARCH_ROOM_LIMIT = 4; // The IndexedDB lane does not bound detached decryption.

export const checkpointLocation = ({
  scrollTop,
  anchors,
  columns,
}: ScrollAnchorSnapshot): AllThreadsLocation => ({
  scrollTop,
  ...(columns && { columns }),
  anchors: anchors.flatMap(({ key, offset, index }) => {
    const entry = parseCrossRoomThreadIndexKey(key);
    if (!entry?.threadRootId.startsWith('$')) return [];
    const { roomId, threadRootId: rootId } = entry;
    return [{ roomId, rootId, offset, ...(index !== undefined && { index }) }];
  }),
});

export const scrollSnapshot = (
  location: AllThreadsLocation,
  rooms: ReadonlyMap<string, Room>
): ScrollAnchorSnapshot => ({
  scrollTop: location.scrollTop,
  anchors: location.anchors
    .filter(({ roomId }) => rooms.has(roomId))
    .map(({ roomId, rootId, offset, index }) => ({
      key: getCrossRoomThreadIndexKey(roomId, rootId),
      offset,
      ...(index !== undefined && { index }),
    })),
});

export type RoomSnapshot = ReturnType<typeof createAllThreadsRoomSnapshot>;
export const createCheckpointWindow = () => ({
  rooms: new Map<string, RoomSnapshot>(),
  viewport: undefined as AllThreadsLocation | undefined,
  searchRooms: undefined as ReadonlySet<string> | undefined,
  completedSearchRooms: undefined as ReadonlySet<string> | undefined,
});
type CheckpointWindow = ReturnType<typeof createCheckpointWindow>;
type WindowAnchor = Pick<AllThreadsLocation['anchors'][number], 'roomId' | 'rootId'>;
export const keyOf = ({ roomId, rootId }: WindowAnchor) =>
  getCrossRoomThreadIndexKey(roomId, rootId);

/** Tagged standalones can enter the shared index without ever becoming threads. */
export const hasCheckpointThreadEvidence = (
  room: Room,
  id: string,
  retained?: AllThreadsFact,
  thread = room.getThread(id),
  root = getThreadRootCandidate(room, id, thread)
) => {
  if (retained?.indexed && (thread || !hasCompleteServerThreadList(room))) return true;
  return (
    !!getThreadListRoot(room, id) ||
    !!thread?.serverThreadSummary ||
    (thread?.length ?? 0) > pendingThreadReplyCount(thread) ||
    (!!root && (getKnownThreadReplyCount(root) ?? 0) > 0) ||
    (!!retained?.indexed && !isZeroReplyStandaloneThreadRootEvent(root, undefined, room))
  );
};

/** Admission precedes both live fallback and durable proposals; hidden is not removed. */
export const checkpointRootRejection = (
  room: Room,
  id: string,
  root: MatrixEvent | undefined,
  retained?: AllThreadsFact,
  removed?: (id: string) => boolean
) => {
  if (removed?.(id) || room.redactedBundledEdits?.has(id) || root?.isRedacted()) return 'removed';
  if (
    root?.messageVisibility?.().visible === false &&
    !hasCheckpointThreadEvidence(room, id, retained)
  )
    return 'hidden';
  return undefined;
};

type WindowReads = WeakMap<Room, Map<string, string[]>>;

export const checkpointEventIds = (fact: AllThreadsFact, preview = true, encrypted = true) =>
  (fact.waitingIds ?? []).concat(
    preview
      ? previewPointers(fact).flatMap(([, id, edit]) =>
          id && encrypted && edit ? [id, edit.eventId] : (id ?? [])
        )
      : [fact.id]
  );

// Wire records are JSON. Unusual prototypes or excessive nesting fall back to decryption.
const sameWireValue = (a: unknown, b: unknown, depth = 0): boolean => {
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return Object.is(a, b);
  if (depth === 32 || Object.getPrototypeOf(a) !== Object.getPrototypeOf(b)) return false;
  if (
    Array.isArray(a)
      ? !Array.isArray(b) || a.length !== b.length
      : Object.getPrototypeOf(a) !== Object.prototype
  )
    return false;
  const keys = Object.keys(a);
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  return (
    keys.length === Object.keys(b).length &&
    keys.every(
      (key) => Object.hasOwn(right, key) && sameWireValue(left[key], right[key], depth + 1)
    )
  );
};

/** Cache-only: visible cards and the few events that may change workflow grouping offscreen. */
export const readCheckpointWindow = async (
  mx: MatrixClient,
  sessionId: string,
  rooms: ReadonlyMap<string, Room>,
  anchors: readonly WindowAnchor[],
  facts: (roomId: string) => Iterable<AllThreadsFact>,
  {
    includeOffscreenSignals = true,
    searchRoomIds,
    signal,
    reads,
    retainedRows,
  }: {
    includeOffscreenSignals?: boolean;
    searchRoomIds?: ReadonlySet<string>;
    signal?: AbortSignal;
    reads?: WindowReads;
    retainedRows?: (room: Room) => ReadonlyMap<string, AllThreadsRow> | undefined;
  } = {}
) => {
  const restored = new Map<string, AllThreadsLocalEvents>();
  const searched = new Set<string>();
  const incomplete = new Set<string>();
  const visible = new Set(anchors.map(keyOf));
  const visibleRooms = new Set(anchors.map(({ roomId }) => roomId));
  const read = async (
    room: Room,
    rows: AllThreadsFact[],
    previews: (id: string) => boolean,
    lane: 'interactive' | 'background'
  ) => {
    if (signal?.aborted || !rows.length) return;
    const { roomId } = room;
    const lease = captureCacheStoreWriteLease(sessionId, roomId);
    const stale = () => {
      const revoked = signal?.aborted || !isCacheStoreWriteLeaseCurrent(lease);
      if (revoked) incomplete.add(roomId);
      return revoked;
    };
    // When the SDK lacked the target, write-through stored the edit separately. Read both
    // ciphertexts in this batch so hydration can apply the same sender and revision checks.
    const encrypted = room.hasEncryptionStateEvent();
    const seen = reads && (reads.get(room) ?? new Map<string, string[]>());
    if (seen) reads?.set(room, seen);
    const ids = rows.flatMap((fact) => {
      const pointers = checkpointEventIds(fact, previews(fact.id), encrypted);
      seen?.set(fact.id, pointers);
      return pointers;
    });
    const batch = await loadCachedEventsAcrossRoomScopes(sessionId, roomId, ids, lane);
    if (stale()) return;
    const valid: MatrixEvent[] = [];
    for (const [id, raw] of batch) {
      if (
        raw.event_id !== id ||
        (raw.room_id && raw.room_id !== roomId) ||
        raw.unsigned?.redacted_because ||
        (encrypted && raw.type !== 'm.room.encrypted') ||
        isKnownRedactedEventId(room, id)
      )
        continue;
      valid.push(new MatrixEvent({ ...raw, room_id: roomId }));
    }
    hydrateCachedEvents({ room, events: valid });
    // The window retains only readable copies. Unlike Home it has no subsequent key listener.
    const copies = new Set(valid);
    for (const event of valid) copies.add(event.replacingEvent() ?? event);
    const held = retainedRows?.(room);
    if (held) {
      // An ID used for anything other than a single root/reply keeps the fresh copy.
      const retained = new Map<string, MatrixEvent | undefined>();
      for (const fact of rows) {
        for (const id of fact.waitingIds ?? []) retained.set(id, undefined);
        const row = held.get(fact.id);
        for (const [slot, id, edit] of previewPointers(fact)) {
          if (edit) retained.set(edit.eventId, undefined);
          if (!id) continue;
          const local =
            row && !edit && !retained.has(id) && arePlainValuesEqual(row.fact, fact)
              ? row.local
              : undefined;
          const event = slot === 'root' || slot === 'reply' ? local?.[slot] : undefined;
          retained.set(id, event?.getId() === id ? event : undefined);
        }
      }
      // Clear content is separate in MatrixEvent; event is the full wire entry including unsigned.
      for (const [i, fresh] of valid.entries()) {
        const id = fresh.getId()!;
        const event = retained.get(id);
        const wire = batch.get(id);
        if (
          !event ||
          !event.isEncrypted() ||
          !event.getClearContent() ||
          isUnreadableYet(event) ||
          event.isRedacted() ||
          fresh.isRedacted() ||
          getAppliedEdit(event) ||
          getAppliedEdit(fresh) ||
          fresh.getRelation()?.rel_type === RelationType.Replace ||
          fresh.getUnsigned()['m.relations']?.[RelationType.Replace] !== undefined ||
          fresh.event.unsigned !== wire?.unsigned ||
          !sameWireValue(event.event, wire)
        )
          continue;
        valid[i] = event;
        copies.delete(fresh);
      }
    }
    const detached = [...copies];
    const batchLife = new AbortController();
    const batchSignal = combineAbortSignals(signal, batchLife.signal).signal;
    await decryptDetachedEvents(mx, detached, batchSignal);
    batchLife.abort();
    if (stale()) return;
    if (encrypted && detached.some((event) => !event.isRedacted() && isUnreadableYet(event)))
      incomplete.add(roomId);
    const events = new Map<string, MatrixEvent>();
    for (const event of valid)
      if (!isUnreadableYet(event) && !event.isRedacted()) events.set(event.getId()!, event);
    for (const { id, replyId, titleId, presentation, waitingIds } of rows) {
      if (isKnownRedactedEventId(room, id)) continue;
      const preview = previews(id);
      const root = events.get(id);
      const related = (pointer?: string) => {
        if (!pointer || isKnownRedactedEventId(room, pointer)) return undefined;
        const event = events.get(pointer);
        return event?.threadRootId === id ? event : undefined;
      };
      const reply = preview ? related(replyId) : undefined;
      const title = preview ? related(titleId) : undefined;
      const caption = preview ? related(presentation?.caption?.eventId) : undefined;
      const waiting = (waitingIds ?? []).flatMap((pointer) => {
        const event = related(pointer);
        return event && (isVisibleThreadReplyEvent(event, room) || isToolApprovalEvent(event))
          ? [event]
          : [];
      });
      if (root || reply || title || caption || waiting.length)
        restored.set(getCrossRoomThreadIndexKey(roomId, id), {
          root,
          caption,
          reply: reply && isVisibleThreadReplyEvent(reply, room) ? reply : undefined,
          title: title && getThreadSummaryEventInfo(title)?.summaryText ? title : undefined,
          waiting,
        });
    }
  };
  // Queue visible cards and waiting evidence for every room before newer writes.
  await Promise.all(
    [...rooms].map(([roomId, room]) => {
      const previews = (id: string) => visible.has(getCrossRoomThreadIndexKey(roomId, id));
      if (!includeOffscreenSignals && !visibleRooms.has(roomId)) return;
      const rows = [...facts(roomId)].filter(
        ({ id, waitingIds }) => previews(id) || (includeOffscreenSignals && waitingIds?.length)
      );
      return read(room, rows, previews, 'interactive');
    })
  );
  // A committed encrypted search hydrates offscreen rows in idle batches.
  if (searchRoomIds?.size && signal && mx.getCrypto()) {
    const lane = includeOffscreenSignals ? 'interactive' : 'background';
    const finish = startDeepTracePhase('allThreads.search');
    const pending = searchRoomIds.values();
    const search = async () => {
      for (const roomId of pending) {
        const room = rooms.get(roomId);
        if (signal.aborted) return;
        if (!room?.hasEncryptionStateEvent()) continue;
        const rows = [...facts(roomId)];
        // Warm All refresh keeps rows omitted by the bounded catalogue. Search them too,
        // without letting retained facts replace fresh pointers or widen the anchor window.
        const held = includeOffscreenSignals ? retainedRows?.(room) : undefined;
        if (held?.size) {
          const listed = new Set(rows.map(({ id }) => id));
          for (const { fact } of held.values()) if (!listed.has(fact.id)) rows.push(fact);
        }
        const offscreen = rows.filter(
          ({ id }) => !visible.has(getCrossRoomThreadIndexKey(roomId, id))
        );
        for (let offset = 0; offset < offscreen.length; offset += PAGE_SIZE) {
          // eslint-disable-next-line no-await-in-loop
          await yieldMacrotask().then(() => waitForInteractionIdle(signal));
          if (signal.aborted) return;
          // eslint-disable-next-line no-await-in-loop
          await read(room, offscreen.slice(offset, offset + PAGE_SIZE), () => true, lane);
        }
        if (!incomplete.has(roomId)) searched.add(roomId);
      }
    };
    const limit = includeOffscreenSignals ? SEARCH_ROOM_LIMIT : 1;
    await Promise.all(Array.from({ length: limit }, search)).finally(finish);
  }
  return { events: restored, searched: signal?.aborted ? undefined : searched };
};

export const storeWindow = (
  visit: CheckpointWindow,
  events: Map<string, AllThreadsLocalEvents>,
  owns?: (snapshot: RoomSnapshot, key: string) => boolean
) => {
  let changed = false;
  events.forEach((local, key) => {
    const id = parseCrossRoomThreadIndexKey(key);
    if (!id) return;
    const held = visit.rooms.get(id.roomId);
    if (!held || (owns && !owns(held, key))) return;
    if (held.hydrate(id.threadRootId, local)) changed = true;
  });
  return changed;
};

export const clearSearchWindow = (
  visit: CheckpointWindow,
  saved: ScrollAnchorSnapshot | undefined,
  searchRooms?: ReadonlySet<string>
) => {
  const previous = visit.searchRooms;
  visit.searchRooms = searchRooms;
  if (!previous || previous === searchRooms) return false;
  if (visit.completedSearchRooms)
    visit.completedSearchRooms =
      searchRooms && new Set([...visit.completedSearchRooms].filter((id) => searchRooms.has(id)));
  const visible = new Set(
    visit.viewport?.anchors.map(keyOf) ?? saved?.anchors.map(({ key }) => key)
  );
  let changed = false;
  previous.forEach((id) => {
    const held = visit.rooms.get(id);
    if (searchRooms?.has(id) || !held?.room.hasEncryptionStateEvent()) return;
    held.read().forEach((row, root) => {
      if (row.local && !visible.has(getCrossRoomThreadIndexKey(id, root))) {
        held.releaseLocal(root, 'search');
        changed = true;
      }
    });
  });
  return changed;
};

export const reportCheckpointViewport = async (
  visit: CheckpointWindow & {
    engine?: SyncEngine;
    locationLease?: ReturnType<typeof captureCacheStoreWriteLease>;
  },
  mx: MatrixClient,
  rooms: ReadonlyMap<string, Room>,
  snapshot: ScrollAnchorSnapshot,
  departing?: boolean,
  global = true,
  reads?: WindowReads
) => {
  const { engine } = visit;
  if (!engine?.isStarted()) return false;
  const location = checkpointLocation(snapshot);
  const previous = visit.viewport;
  // The in-memory viewport is not a write acknowledgement. Retry once on departure.
  if (departing || JSON.stringify(previous) !== JSON.stringify(location)) {
    visit.viewport = location;
    if (global && visit.locationLease) void saveAllThreadsLocation(visit.locationLease, location);
  }
  const visible = new Set(location.anchors.map(keyOf));
  for (const anchor of previous?.anchors ?? []) {
    if (visible.has(keyOf(anchor))) continue;
    const held = visit.rooms.get(anchor.roomId);
    if (held?.room.hasEncryptionStateEvent() && visit.searchRooms?.has(anchor.roomId)) continue;
    held?.releaseLocal(anchor.rootId, 'viewport');
  }
  const requested = new Map<string, RoomSnapshot>();
  const missing = location.anchors.filter((anchor) => {
    const { roomId, rootId } = anchor;
    const snapshot = visit.rooms.get(roomId);
    if (!snapshot?.current() || rooms.get(roomId) !== snapshot.room) return false;
    const { room } = snapshot;
    const row = snapshot.read().get(rootId);
    const root = getThreadRootCandidate(room, rootId);
    if (checkpointRootRejection(room, rootId, root, row?.fact, snapshot.removed)) return false;
    const page = { isRemoved: snapshot.removed };
    const key = keyOf(anchor);
    const encrypted = room.hasEncryptionStateEvent();
    if (
      root &&
      !root.isRedacted() &&
      !root.isSending() &&
      root ===
        resolveThreadRevision(room, rootId, [root, row?.local?.root], undefined, undefined, page)
          ?.event &&
      (!encrypted || root.isEncrypted())
    ) {
      const persist = engine.persist.forRoom(room);
      // A standalone is room history, not a thread to recreate from cache.
      if (!hasCheckpointThreadEvidence(room, rootId, row?.fact))
        persist.persistRoomEventCache([root]);
      else
        persistThreadListRoot(room, persist, rootId, root, (raw) => {
          // Serialize both revisions without mapping the bundle onto an SDK-owned reply.
          const held = room.findEventById(raw.event_id);
          const copy = new MatrixEvent(mergeRawEventRevisions(held?.event, raw));
          const edit = held?.replacingEvent();
          if (edit) copy.makeReplaced(edit);
          return copy;
        });
    }
    if (departing || !row || snapshot.pending.has(rootId)) return false;
    const thread = room.getThread(rootId);
    const summary = getThreadSummaryReply(thread);
    const needed = previewPointers(row.fact).some(([field, id, edit]) => {
      if (!id) return false;
      const live = field === 'root' ? (root ?? getThreadListRoot(room, rootId)) : summary;
      const copies = [live, row.local?.[field], thread?.findEventById(id)];
      return !resolveThreadRevision(
        room,
        id,
        encrypted ? copies.filter((event) => event?.isEncrypted()) : copies,
        { eventId: id, edit },
        thread?.timelineSet,
        page
      )?.event;
    });
    if (needed) {
      snapshot.pending.add(rootId);
      requested.set(key, snapshot);
    }
    return needed;
  });
  if (!missing.length) return false;
  try {
    const facts = (id: string) =>
      Array.from(visit.rooms.get(id)?.read().values() ?? [], ({ fact }) => fact);
    const { events } = await readCheckpointWindow(mx, engine.sessionId, rooms, missing, facts, {
      includeOffscreenSignals: false,
      reads,
    });
    const visible = new Set(visit.viewport?.anchors.map(keyOf));
    return storeWindow(
      visit,
      events,
      (held, key) => held === requested.get(key) && visible.has(key)
    );
  } finally {
    for (const anchor of missing) requested.get(keyOf(anchor))?.pending.delete(anchor.rootId);
  }
};
