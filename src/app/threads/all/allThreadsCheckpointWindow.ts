import { MatrixEvent, type IEvent, type MatrixClient, type Room } from 'matrix-js-sdk';
import { combineAbortSignals } from '../../lib/combineAbortSignals';
import { waitForInteractionIdle } from '../../navigation/interactionIdle';
import { hydrateCachedEvents } from '../../event-store/cache/eventCacheEditUtils';
import {
  captureCacheStoreWriteLease,
  createPreferLiveEventMapper,
  decryptDetachedEvents,
  isCacheStoreWriteLeaseCurrent,
  loadCachedEventsAcrossRoomScopes,
  type AllThreadsFact,
  PAGE_SIZE,
  saveAllThreadsLocation,
  yieldMacrotask,
  type AllThreadsLocation,
} from '../../event-store/cache/eventRepository';
import { readOnlyEventMapper } from '../../event-store/sdk/readOnlyEventMapper';
import type { SyncEngine } from '../../event-store/engine/types';
import {
  getThreadRootCandidate,
  isVisibleThreadReplyEvent,
} from '../../event-store/threads/threadUtils';
import type { ScrollAnchorSnapshot } from '../../ui/scrollAnchorMemory';
import { isUnreadableYet } from '../../matrix/decryptionWaits';
import {
  compareReplacementRevision,
  supersedesLiveEvent,
  isKnownRedactedEventId,
} from '../../matrix/eventRevision';
import { getThreadSummaryEventInfo } from '../../matrix/protocol/threadSummary';
import {
  getCrossRoomThreadIndexKey,
  parseCrossRoomThreadIndexKey,
} from '../cross-room/crossRoomThreadIndex';
import { getThreadSummaryReply } from '../../matrix/client/unopenedThreadEdits';
import {
  getThreadListRoot,
  hasCompleteServerThreadList,
} from '../../event-store/threads/roomThreadList';
import { isZeroReplyStandaloneThreadRootEvent } from '../../event-store/threads/compactThreadRootData';
import { getKnownThreadReplyCount } from '../../event-store/threads/threadRecord';
import { pendingThreadReplyCount } from '../../matrix/client/threadReplyCounts';
import { persistThreadListRoot } from '../overview/threadRootPersistence';
import type { AllThreadsLocalEvents, createAllThreadsRoomSnapshot } from './allThreadsRoomSnapshot';
import { MINDROOM_TOOL_APPROVAL_EVENT } from '../../matrix/protocol/toolApproval';

export const checkpointLocation = ({
  scrollTop,
  anchors,
  columns,
}: ScrollAnchorSnapshot): AllThreadsLocation => ({
  scrollTop,
  ...(columns && { columns }),
  anchors: anchors.flatMap(({ key, offset }) => {
    const entry = parseCrossRoomThreadIndexKey(key);
    return entry && entry.threadRootId.startsWith('$')
      ? [{ roomId: entry.roomId, rootId: entry.threadRootId, offset }]
      : [];
  }),
});

export const scrollSnapshot = (
  location: AllThreadsLocation,
  rooms: ReadonlyMap<string, Room>
): ScrollAnchorSnapshot => ({
  scrollTop: location.scrollTop,
  anchors: location.anchors
    .filter(({ roomId }) => rooms.has(roomId))
    .map(({ roomId, rootId, offset }) => ({
      key: getCrossRoomThreadIndexKey(roomId, rootId),
      offset,
    })),
});

export type RoomSnapshot = ReturnType<typeof createAllThreadsRoomSnapshot>;
export const createCheckpointWindow = () => ({
  rooms: new Map<string, RoomSnapshot>(),
  viewport: undefined as AllThreadsLocation | undefined,
  searchRooms: undefined as ReadonlySet<string> | undefined,
});
type CheckpointWindow = ReturnType<typeof createCheckpointWindow>;
export const keyOf = ({ roomId, rootId }: AllThreadsLocation['anchors'][number]) =>
  getCrossRoomThreadIndexKey(roomId, rootId);

/** Detached data may fill a hole or upgrade an older saved-sync copy, never a redaction. */
export const preferCheckpointEvent = (
  live: MatrixEvent | undefined,
  local: MatrixEvent | undefined
) => (local && !isUnreadableYet(local) && supersedesLiveEvent(local, live) ? local : live);

/** Tagged standalones can enter the shared index without ever becoming threads. */
export const hasCheckpointThreadEvidence = (room: Room, id: string, retained?: AllThreadsFact) => {
  const thread = room.getThread(id);
  if (retained?.indexed && (thread || !hasCompleteServerThreadList(room))) return true;
  const root = getThreadRootCandidate(room, id, thread);
  return (
    !!getThreadListRoot(room, id) ||
    !!thread?.serverThreadSummary ||
    (thread?.length ?? 0) > pendingThreadReplyCount(thread) ||
    (!!root && (getKnownThreadReplyCount(root) ?? 0) > 0) ||
    (!!retained?.indexed && !isZeroReplyStandaloneThreadRootEvent(root, undefined, room))
  );
};

/** Cache-only: visible cards and the few events that may change workflow grouping offscreen. */
export const readCheckpointWindow = async (
  mx: MatrixClient,
  sessionId: string,
  rooms: ReadonlyMap<string, Room>,
  anchors: AllThreadsLocation['anchors'],
  facts: (roomId: string) => Iterable<AllThreadsFact>,
  {
    includeOffscreenSignals = true,
    searchRoomIds,
    signal,
  }: {
    includeOffscreenSignals?: boolean;
    searchRoomIds?: ReadonlySet<string>;
    signal?: AbortSignal;
  } = {}
): Promise<Map<string, AllThreadsLocalEvents>> => {
  const restored = new Map<string, AllThreadsLocalEvents>();
  const visible = new Set(anchors.map(keyOf));
  const visibleRooms = new Set(anchors.map(({ roomId }) => roomId));
  const read = async (
    roomId: string,
    room: Room,
    rows: AllThreadsFact[],
    previews: (id: string) => boolean
  ) => {
    if (signal?.aborted || !rows.length) return;
    const lease = captureCacheStoreWriteLease(sessionId, roomId);
    const batch = await loadCachedEventsAcrossRoomScopes(
      sessionId,
      roomId,
      rows.flatMap(({ id, replyId, titleId, waitingIds }) => [
        id,
        ...(waitingIds ?? []),
        ...(previews(id) ? [replyId, titleId].filter((id): id is string => !!id) : []),
      ])
    );
    if (signal?.aborted || !isCacheStoreWriteLeaseCurrent(lease)) return;
    const encrypted = room.hasEncryptionStateEvent();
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
    const batchLife = new AbortController();
    const copies = valid.flatMap((event) => {
      const edit = event.replacingEvent();
      return edit ? [event, edit] : [event];
    });
    await decryptDetachedEvents(mx, copies, combineAbortSignals(signal, batchLife.signal).signal);
    batchLife.abort();
    const events = new Map<string, MatrixEvent>();
    for (const event of valid)
      if (!isUnreadableYet(event) && !event.isRedacted()) events.set(event.getId()!, event);
    if (signal?.aborted || !isCacheStoreWriteLeaseCurrent(lease)) return;
    for (const { id, replyId, titleId, waitingIds } of rows) {
      if (isKnownRedactedEventId(room, id)) continue;
      const root = events.get(id);
      const related = (pointer?: string) => {
        if (!pointer || isKnownRedactedEventId(room, pointer)) return undefined;
        const event = events.get(pointer);
        return event?.threadRootId === id ? event : undefined;
      };
      const preview = previews(id);
      const reply = preview ? related(replyId) : undefined;
      const title = preview ? related(titleId) : undefined;
      const waiting = (waitingIds ?? []).flatMap((pointer) => {
        const event = related(pointer);
        return event &&
          (isVisibleThreadReplyEvent(event, room) ||
            event.getType() === MINDROOM_TOOL_APPROVAL_EVENT)
          ? [event]
          : [];
      });
      if (root || reply || title || waiting.length)
        restored.set(getCrossRoomThreadIndexKey(roomId, id), {
          root,
          reply: reply && isVisibleThreadReplyEvent(reply, room) ? reply : undefined,
          title: title && getThreadSummaryEventInfo(title)?.summaryText ? title : undefined,
          waiting,
        });
    }
  };
  await Promise.all(
    [...rooms].map(([roomId, room]) => {
      const previews = (id: string) => visible.has(getCrossRoomThreadIndexKey(roomId, id));
      if (!includeOffscreenSignals && !visibleRooms.has(roomId)) return;
      const rows = [...facts(roomId)].filter(
        ({ id, waitingIds }) => previews(id) || (includeOffscreenSignals && waitingIds?.length)
      );
      return read(roomId, room, rows, previews);
    })
  );
  // A committed encrypted search hydrates offscreen rows in idle batches.
  if (searchRoomIds?.size && signal && mx.getCrypto()) {
    for (const roomId of searchRoomIds) {
      const room = rooms.get(roomId);
      if (!room?.hasEncryptionStateEvent()) continue;
      const rows = [...facts(roomId)].filter(
        ({ id }) => !visible.has(getCrossRoomThreadIndexKey(roomId, id))
      );
      for (let offset = 0; offset < rows.length; offset += PAGE_SIZE) {
        // eslint-disable-next-line no-await-in-loop
        await yieldMacrotask().then(() => waitForInteractionIdle(signal));
        if (signal.aborted) return restored;
        // eslint-disable-next-line no-await-in-loop
        await read(roomId, room, rows.slice(offset, offset + PAGE_SIZE), () => true);
      }
    }
  }
  return restored;
};

const previewPointers = (fact: AllThreadsFact) =>
  [
    ['root', fact.id, fact.rootEdit],
    ['reply', fact.replyId, fact.replyEdit],
    [
      'title',
      fact.titleId,
      fact.titleEditId && fact.titleTs !== undefined
        ? { eventId: fact.titleEditId, ts: fact.titleTs }
        : undefined,
    ],
  ] as const;

export const storeWindow = (
  visit: CheckpointWindow,
  events: Map<string, AllThreadsLocalEvents>,
  pending?: ReadonlyMap<string, RoomSnapshot>
) => {
  const visible = pending && new Set(visit.viewport?.anchors.map(keyOf));
  let changed = false;
  events.forEach((local, key) => {
    const id = parseCrossRoomThreadIndexKey(key);
    if (!id) return;
    const held = visit.rooms.get(id.roomId);
    if (!held || (pending && (held !== pending.get(key) || !visible?.has(key)))) return;
    const row = held.read().get(id.threadRootId);
    if (!row) return;
    const next = { ...row.local };
    let added = false;
    for (const [field, pointer] of previewPointers(row.fact)) {
      const event = local[field];
      if (!event || event.getId() !== pointer || !supersedesLiveEvent(event, next[field])) continue;
      next[field] = event;
      added = true;
    }
    const waiting = local.waiting?.filter((event) => {
      const id = event.getId()!;
      return row.fact.waitingIds?.includes(id) && !next.waiting?.some((old) => old.getId() === id);
    });
    if (waiting?.length) next.waiting = [...(next.waiting ?? []), ...waiting];
    if ((added || waiting?.length) && held.setLocal(id.threadRootId, next)) changed = true;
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
  const visible = new Set(
    visit.viewport?.anchors.map(keyOf) ?? saved?.anchors.map(({ key }) => key)
  );
  let changed = false;
  previous.forEach((id) => {
    const held = visit.rooms.get(id);
    if (searchRooms?.has(id) || !held?.room.hasEncryptionStateEvent()) return;
    held.read().forEach((row, root) => {
      if (!row.local || visible.has(getCrossRoomThreadIndexKey(id, root))) return;
      row.local = row.local.waiting?.length ? { waiting: row.local.waiting } : undefined;
      changed = true;
    });
  });
  return changed;
};

export const reportCheckpointViewport = async (
  visit: CheckpointWindow & { locationLease?: ReturnType<typeof captureCacheStoreWriteLease> },
  mx: MatrixClient,
  engine: SyncEngine,
  rooms: ReadonlyMap<string, Room>,
  snapshot: ScrollAnchorSnapshot,
  departing?: boolean
) => {
  if (!engine.isStarted() || (!snapshot.anchors.length && !snapshot.columns)) return false;
  const location = checkpointLocation(snapshot);
  const previous = visit.viewport;
  if (JSON.stringify(previous) !== JSON.stringify(location)) {
    visit.viewport = location;
    if (visit.locationLease) void saveAllThreadsLocation(visit.locationLease, location);
  }
  const visible = new Set(location.anchors.map(keyOf));
  for (const anchor of previous?.anchors ?? []) {
    if (visible.has(keyOf(anchor))) continue;
    const held = visit.rooms.get(anchor.roomId);
    if (held?.room.hasEncryptionStateEvent() && visit.searchRooms?.has(anchor.roomId)) continue;
    const row = held?.read().get(anchor.rootId);
    if (row && !row.local?.waiting?.length) row.local = undefined;
  }
  const readers = new Map<Room, (raw: IEvent) => MatrixEvent>();
  const requested = new Map<string, RoomSnapshot>();
  const missing = location.anchors.filter((anchor) => {
    const { roomId, rootId } = anchor;
    const snapshot = visit.rooms.get(roomId);
    if (!snapshot || rooms.get(roomId) !== snapshot.room) return false;
    const { room } = snapshot;
    const row = snapshot.read().get(rootId);
    const root = getThreadRootCandidate(room, rootId);
    const key = keyOf(anchor);
    const encrypted = room.hasEncryptionStateEvent();
    if (
      root &&
      !root.isRedacted() &&
      !root.isSending() &&
      root === preferCheckpointEvent(root, row?.local?.root) &&
      (!encrypted || root.isEncrypted())
    ) {
      const persist = engine.persist.forRoom(room);
      // A standalone is room history, not a thread to recreate from cache.
      if (!hasCheckpointThreadEvidence(room, rootId, row?.fact))
        persist.persistRoomEventCache([root]);
      else {
        let mapper = readers.get(room);
        if (!mapper) {
          mapper = readOnlyEventMapper(
            room,
            createPreferLiveEventMapper(room, mx.getEventMapper())
          );
          readers.set(room, mapper);
        }
        persistThreadListRoot(room, persist, rootId, root, mapper);
      }
    }
    if (departing || !row || snapshot.pending.has(rootId)) return false;
    const thread = room.getThread(rootId);
    const live = {
      root: root ?? getThreadListRoot(room, rootId),
      reply: getThreadSummaryReply(thread),
      title: undefined,
    };
    const needed = previewPointers(row.fact).some(
      ([field, id, revision]) =>
        id &&
        ![row.local?.[field], live[field], thread?.findEventById(id)].some((event) => {
          if (
            event?.getId() !== id ||
            isUnreadableYet(event) ||
            event.isRedacted() ||
            (encrypted && !event.isEncrypted())
          )
            return false;
          if (!revision) return true;
          const edit = event.replacingEvent();
          const eventId = edit?.getId();
          return (
            !!edit &&
            !!eventId &&
            !isUnreadableYet(edit) &&
            compareReplacementRevision({ eventId, ts: edit.getTs() }, revision) >= 0
          );
        })
    );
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
    const events = await readCheckpointWindow(mx, engine.sessionId, rooms, missing, facts, {
      includeOffscreenSignals: false,
    });
    return storeWindow(visit, events, requested);
  } finally {
    for (const anchor of missing) requested.get(keyOf(anchor))?.pending.delete(anchor.rootId);
  }
};
