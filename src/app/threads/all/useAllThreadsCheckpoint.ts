import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useReducer,
  useSyncExternalStore,
} from 'react';
import {
  type IEvent,
  RoomEvent,
  RoomStateEvent,
  type MatrixClient,
  KnownMembership,
  type MatrixEvent,
  type Room,
  type IThreadBundledRelationship,
} from 'matrix-js-sdk';
import {
  ALL_THREADS_LOCATION_ROOM,
  THREAD_CATALOGUE_LIMIT,
  allThreadsFactReferences,
  captureAllThreadsWriteLease,
  captureCacheStoreWriteLease,
  createAllThreadsRoomSnapshot,
  getAllThreadsRevision,
  createPreferLiveEventMapper,
  isCacheStoreWriteLeaseCurrent,
  loadAllThreadsCheckpoint,
  saveAllThreadsLocation,
  subscribeAllThreadsInvalidation,
  type AllThreadsFact,
  type AllThreadsLocation,
} from '../../event-store/cache/eventRepository';
import { useOptionalSyncEngine } from '../../event-store/engine/engineContext';
import { readOnlyEventMapper } from '../../event-store/sdk/readOnlyEventMapper';
import { getThreadRootCandidate } from '../../event-store/threads/threadUtils';
import { getRoomThreadSchedules } from '../../event-store/threads/threadScheduledStatus';
import { matchesEnum } from '../../lib/matchesEnum';
import { useLatestRef } from '../../lib/hooks/useLatestRef';
import { subscribeAgentTrust } from '../../matrix/protocol/agentTrustStore';
import { isKnownRedactedEventId } from '../../matrix/eventRevision';
import { onSeenThreadRootsChange } from '../../matrix/seenThreadRoots';
import { StateEvent } from '../../matrix/types/room';
import type { ScrollAnchorMemory, ScrollAnchorSnapshot } from '../../ui/scrollAnchorMemory';
import {
  getCrossRoomThreadIndexKey,
  parseCrossRoomThreadIndexKey,
  type CrossRoomThreadIndexEntry,
} from '../cross-room/crossRoomThreadIndex';
import { getThreadSignalsReader } from '../cross-room/threadSignalsReader';
import { useWorkflowDeadline } from '../cross-room/useWorkflowDeadline';
import { persistThreadListRoot } from '../overview/threadRootPersistence';
import { seedCompactColumnsPosition } from '../overview/useCompactColumnsBoard';
import { receiptThreadIds } from '../overview/threadOverviewRefreshCounter';
import { checkpointFact, createCheckpointRoomReader } from './allThreadsCheckpointModel';
import {
  checkpointLocation,
  preferCheckpointEvent,
  readCheckpointWindow,
  scrollSnapshot,
  type CheckpointEvents,
} from './allThreadsCheckpointWindow';

const CHECKPOINT_INTERVAL_MS = 250;
const NO_PRIORITY: readonly string[] = [];

type RoomSnapshot = ReturnType<typeof createAllThreadsRoomSnapshot>;

const createCheckpointVisit = (sessionId: string | undefined) => ({
  sessionId,
  dirty: new Set<string>(),
  timer: undefined as ReturnType<typeof setTimeout> | undefined,
  captured: new WeakMap<
    AllThreadsFact,
    {
      live: CrossRoomThreadIndexEntry;
      summary: IThreadBundledRelationship | undefined;
      memberVersion: number;
      fresh: boolean;
    }
  >(),
  searchRooms: undefined as ReadonlySet<string> | undefined,
  rooms: new Map<string, { room: Room; snapshot: RoomSnapshot }>(),
  placement: undefined as { priority: readonly string[]; coldPosition: boolean } | undefined,
  viewport: undefined as AllThreadsLocation | undefined,
  locationLease: sessionId
    ? captureCacheStoreWriteLease(sessionId, ALL_THREADS_LOCATION_ROOM)
    : undefined,
});

// One bounded catalogue per client, also used by genuine warm remounts.
const checkpoints = new WeakMap<MatrixClient, ReturnType<typeof createCheckpointVisit>>();

const storeWindow = (
  rooms: Map<string, { snapshot: RoomSnapshot }>,
  events: Map<string, CheckpointEvents>
) => {
  let changed = false;
  events.forEach((local, key) => {
    const id = parseCrossRoomThreadIndexKey(key);
    if (id && rooms.get(id.roomId)?.snapshot.setLocal(id.threadRootId, local)) changed = true;
  });
  return changed;
};

export function useAllThreadsCheckpoint({
  mx,
  roomById,
  live,
  indexed,
  paused,
  global,
  scrollMemory,
  scopeKey,
  roomsVersion,
  memberVersion = 0,
  searchRoomIds,
}: {
  mx: MatrixClient;
  roomById: ReadonlyMap<string, Room>;
  live: readonly CrossRoomThreadIndexEntry[];
  indexed: ReadonlyMap<string, CrossRoomThreadIndexEntry>;
  paused: boolean;
  global: boolean;
  scrollMemory: ScrollAnchorMemory;
  scopeKey: string;
  roomsVersion: number;
  memberVersion?: number;
  searchRoomIds?: ReadonlySet<string>;
}) {
  const engine = useOptionalSyncEngine();
  const sessionId = global ? engine?.sessionId : undefined;
  const visit = useMemo(() => {
    const warm = checkpoints.get(mx);
    if (sessionId && warm?.sessionId === sessionId) return warm;
    return createCheckpointVisit(sessionId);
  }, [mx, sessionId]);
  useLayoutEffect(() => {
    if (sessionId) checkpoints.set(mx, visit);
  }, [mx, sessionId, visit]);
  const [revision, refresh] = useReducer((n: number) => n + 1, 0);
  const [windowVersion, refreshWindow] = useReducer((n: number) => n + 1, 0);
  const needsRead =
    !!visit.locationLease &&
    isCacheStoreWriteLeaseCurrent(visit.locationLease) &&
    [...roomById.values()].some((room) => visit.rooms.get(room.roomId)?.room !== room);
  // A cold active visit restores position first; a passive pane can always show current data.
  const ready = paused || !needsRead || !!visit.placement;
  const userId = mx.getSafeUserId();
  const current = useLatestRef({ roomById, paused });
  const subscribe = useCallback(
    (notify: () => void) =>
      sessionId ? subscribeAllThreadsInvalidation(sessionId, notify) : () => {},
    [sessionId]
  );
  const invalidation = useSyncExternalStore(
    subscribe,
    () => sessionId && getAllThreadsRevision(sessionId)
  );

  useEffect(() => {
    if (!sessionId || paused || !needsRead) return undefined;
    const leases = [...roomById.values()]
      .filter((room) => visit.rooms.get(room.roomId)?.room !== room)
      .map((room) => [room, captureAllThreadsWriteLease(sessionId, room.roomId)] as const);
    const reading = new Map(leases.map(([room]) => [room.roomId, room]));
    const restoreWork = new AbortController();
    const restore = async () => {
      const { facts, location } = await loadAllThreadsCheckpoint(sessionId, [...reading.keys()]);
      if (restoreWork.signal.aborted) return;
      const memory = scrollMemory.get(scopeKey);
      const saved = memory?.anchors.length ? memory : undefined;
      const window = visit.placement
        ? undefined
        : saved && !location?.columns
          ? checkpointLocation(saved)
          : location;
      const events = await readCheckpointWindow(
        mx,
        sessionId,
        reading,
        window?.anchors ?? [],
        (id) => facts.get(id) ?? [],
        { searchRoomIds: visit.placement ? undefined : searchRoomIds, signal: restoreWork.signal }
      );
      if (restoreWork.signal.aborted) return;
      leases.forEach(([room, lease]) => {
        visit.rooms.set(room.roomId, {
          room,
          snapshot: createAllThreadsRoomSnapshot(lease, facts.get(room.roomId)),
        });
      });
      storeWindow(visit.rooms, events);
      if (!visit.placement && window) {
        const priority = [...new Set(window.anchors.map(({ roomId }) => roomId))];
        const placement = { priority, coldPosition: false };
        if (priority.some((id) => visit.rooms.get(id)?.snapshot.read().size)) {
          if (window.columns) {
            placement.coldPosition = seedCompactColumnsPosition(
              scrollMemory,
              scopeKey,
              window.columns
            );
          } else if (!saved) {
            scrollMemory.set(scopeKey, scrollSnapshot(window, roomById));
            placement.coldPosition = window.scrollTop > 0;
          }
        }
        visit.placement = placement;
      }
    };
    // Optional IDB and viewport hydration may fail independently. The live list must still start.
    void restore()
      .catch(() => {})
      .then(() => {
        if (restoreWork.signal.aborted) return;
        leases.forEach(([room, lease]) => {
          if (visit.rooms.get(room.roomId)?.room !== room)
            visit.rooms.set(room.roomId, { room, snapshot: createAllThreadsRoomSnapshot(lease) });
        });
        visit.placement ??= { priority: NO_PRIORITY, coldPosition: false };
        refreshWindow();
      });
    return () => {
      restoreWork.abort();
    };
  }, [mx, needsRead, paused, roomById, scopeKey, scrollMemory, searchRoomIds, sessionId, visit]);

  // Reconcile retained evidence at the existing merge seam, without retiring it on handoff.
  const projections = useMemo(
    () => {
      void [invalidation, memberVersion, revision, roomById, roomsVersion];
      return new WeakMap<
        AllThreadsFact,
        {
          live?: CrossRoomThreadIndexEntry;
          restored?: CheckpointEvents;
          result: ReturnType<ReturnType<typeof createCheckpointRoomReader>>;
        }
      >();
    },
    [invalidation, memberVersion, revision, roomById, roomsVersion]
  );
  const merged = useMemo(() => {
    void windowVersion;
    if (!ready) return { entries: [] };
    if (!sessionId) return { entries: live };
    const entries = new Map(live.map((entry) => [entry.key, entry]));
    const roots = new Map<string, CheckpointEvents>();
    const removed = new Map<string, boolean>();
    let scheduleDeadline = Infinity;
    let restored = false;
    visit.rooms.forEach(({ room, snapshot }, roomId) => {
      const rows = snapshot.read();
      if (roomById.get(roomId) !== room || !rows.size) return;
      const { statusMap, nextExpiryTs } = getRoomThreadSchedules(room);
      scheduleDeadline = Math.min(scheduleDeadline, nextExpiryTs ?? Infinity);
      let read: ReturnType<typeof createCheckpointRoomReader> | undefined;
      rows.forEach(({ fact, local }, id) => {
        const key = getCrossRoomThreadIndexKey(roomId, id);
        const live = entries.get(key);
        const captured = visit.captured.get(fact);
        if (
          live &&
          !local &&
          captured?.fresh &&
          captured.live === live &&
          captured.summary === room.getThread(id)?.listedThreadSummary &&
          captured.memberVersion === memberVersion
        )
          return;
        let cached = projections.get(fact);
        if (!cached || cached.live !== live || cached.restored !== local) {
          read ??= createCheckpointRoomReader(room, userId, statusMap);
          cached = { live, restored: local, result: read(fact, live, local) };
          projections.set(fact, cached);
        }
        const { entry, local: hydrated, removed: gone } = cached.result;
        if (entry) entries.set(key, entry);
        else entries.delete(key);
        if (gone) removed.set(key, !entry);
        else {
          restored ||= !live || !!hydrated;
          if (hydrated) roots.set(key, hydrated);
        }
      });
    });
    return { entries: [...entries.values()], roots, removed, restored, scheduleDeadline };
  }, [live, memberVersion, ready, projections, roomById, sessionId, userId, visit, windowVersion]);

  useWorkflowDeadline(refresh, paused ? undefined : merged.scheduleDeadline);

  useEffect(() => {
    if (!sessionId) return undefined;
    const stopTrust = subscribeAgentTrust((roomId) => {
      if (!roomId || visit.rooms.get(roomId)?.snapshot.read().size) refresh();
    }, mx);
    const stopSeen = onSeenThreadRootsChange((roomId) => {
      if (visit.rooms.get(roomId)?.snapshot.read().size) refresh();
    });
    const onReceipt = (event: MatrixEvent, room: Room) => {
      if (
        visit.rooms.get(room.roomId)?.snapshot.read().size &&
        receiptThreadIds(event, userId)?.length !== 0
      )
        refresh();
    };
    const onState = (event: MatrixEvent) => {
      if (event.getType() === (StateEvent.RoomEncryption as string)) refresh();
    };
    mx.on(RoomEvent.Receipt, onReceipt);
    mx.on(RoomStateEvent.Events, onState);
    return () => {
      stopTrust();
      stopSeen();
      mx.removeListener(RoomEvent.Receipt, onReceipt);
      mx.removeListener(RoomStateEvent.Events, onState);
    };
  }, [mx, sessionId, userId, visit]);

  const flush = useCallback(() => {
    clearTimeout(visit.timer);
    visit.timer = undefined;
    visit.dirty.forEach((id) => {
      const held = visit.rooms.get(id);
      held?.snapshot.save(
        () =>
          mx.getRoom(id) === held.room && matchesEnum(held.room.getMyMembership(), KnownMembership.Join)
      );
    });
    visit.dirty.clear();
  }, [mx, visit]);
  useLayoutEffect(() => {
    if (!sessionId || paused) return;
    window.addEventListener('pagehide', flush);
    return () => {
      window.removeEventListener('pagehide', flush);
      flush();
    };
  }, [flush, paused, sessionId]);

  useLayoutEffect(() => {
    visit.rooms.forEach(({ room }, id) => {
      if (roomById.get(id) !== room) visit.rooms.delete(id);
    });
    if (!sessionId || paused || !ready || !visit.placement) return;
    const drop = (roomId: string, id: string) => {
      if (visit.rooms.get(roomId)?.snapshot.read().delete(id)) visit.dirty.add(roomId);
    };
    merged.removed?.forEach((_suppressed, key) => {
      const ids = parseCrossRoomThreadIndexKey(key);
      if (ids) drop(ids.roomId, ids.threadRootId);
    });
    // Capture only live observations. A restored/merged row never becomes its own evidence.
    const now = Date.now();
    for (const entry of live) {
      const held = visit.rooms.get(entry.roomId);
      const id = entry.threadRootId;
      if (
        !held ||
        !held.snapshot.current() ||
        !id.startsWith('$') ||
        merged.removed?.get(entry.key)
      )
        continue;
      const { room, snapshot } = held;
      const rows = snapshot.read();
      const row = rows.get(id);
      const previous = row && visit.captured.get(row.fact);
      const summary = room.getThread(id)?.listedThreadSummary;
      if (
        previous?.live === entry &&
        previous.summary === summary &&
        previous.memberVersion === memberVersion
      )
        continue;
      const local = merged.roots?.get(entry.key);
      const fact = checkpointFact(
        room,
        entry,
        indexed.has(entry.key) || row?.fact.indexed === true,
        row?.fact,
        local
      );
      if (local || room.getThread(id)) {
        const signals = getThreadSignalsReader(mx).read(room, entry, userId, now, local);
        const pending = [signals.pendingQuestion?.eventId, signals.pendingApproval?.eventId];
        if (pending.some(Boolean)) fact.waitingIds = pending.filter((id): id is string => !!id);
      }
      if (allThreadsFactReferences(fact, (id) => isKnownRedactedEventId(room, id))) continue;
      rows.set(id, { fact, local: row?.local });
      visit.captured.set(fact, { live: entry, summary, memberVersion, fresh: !row });
      visit.dirty.add(room.roomId);
    }
    let count = 0;
    visit.rooms.forEach(({ snapshot }) => {
      count += snapshot.read().size;
    });
    if (count > THREAD_CATALOGUE_LIMIT) {
      const catalogue = [...visit.rooms].flatMap(([roomId, { snapshot }]) =>
        Array.from(snapshot.read().values(), ({ fact }) => ({ roomId, fact }))
      );
      catalogue.sort((a, b) => b.fact.activity - a.fact.activity);
      for (const { roomId, fact } of catalogue.slice(THREAD_CATALOGUE_LIMIT)) drop(roomId, fact.id);
    }
    if (visit.dirty.size) visit.timer ??= setTimeout(flush, CHECKPOINT_INTERVAL_MS);
  }, [
    flush,
    indexed,
    live,
    memberVersion,
    merged,
    mx,
    paused,
    ready,
    roomById,
    sessionId,
    userId,
    visit,
  ]);
  const latestIndex = useLatestRef(indexed);

  useLayoutEffect(() => {
    const previous = visit.searchRooms;
    visit.searchRooms = searchRoomIds;
    if (!previous || previous === searchRoomIds) return;
    const anchors =
      visit.viewport?.anchors ??
      scrollMemory.get(scopeKey)?.anchors.flatMap(({ key }) => {
        const ids = parseCrossRoomThreadIndexKey(key);
        return ids ? [{ roomId: ids.roomId, rootId: ids.threadRootId }] : [];
      });
    const visible = new Set(
      anchors?.map(({ roomId, rootId }) => getCrossRoomThreadIndexKey(roomId, rootId))
    );
    let changed = false;
    previous.forEach((id) => {
      const held = visit.rooms.get(id);
      if (searchRoomIds?.has(id) || !held?.room.hasEncryptionStateEvent()) return;
      held.snapshot.read().forEach((row, root) => {
        if (!row.local || visible.has(getCrossRoomThreadIndexKey(id, root))) return;
        row.local = row.local.waiting?.length ? { waiting: row.local.waiting } : undefined;
        changed = true;
      });
    });
    if (changed) refreshWindow();
  }, [scopeKey, scrollMemory, searchRoomIds, visit]);

  const onViewport = useCallback(
    (snapshot: ScrollAnchorSnapshot, departing?: boolean) => {
      if (
        !sessionId ||
        (!departing && current.current.paused) ||
        (!snapshot.anchors.length && !snapshot.columns)
      )
        return;
      const location = checkpointLocation(snapshot);
      const previous = visit.viewport;
      if (JSON.stringify(previous) !== JSON.stringify(location)) {
        visit.viewport = location;
        if (visit.locationLease) void saveAllThreadsLocation(visit.locationLease, location);
      }
      const applied = visit.viewport;
      const readers = new Map<Room, (raw: IEvent) => MatrixEvent>();
      const keyOf = ({ roomId, rootId }: AllThreadsLocation['anchors'][number]) =>
        getCrossRoomThreadIndexKey(roomId, rootId);
      const visible = new Set(location.anchors.map(keyOf));
      const preceding = new Set(previous?.anchors.map(keyOf));
      for (const anchor of previous?.anchors ?? []) {
        if (visible.has(keyOf(anchor))) continue;
        const held = visit.rooms.get(anchor.roomId);
        if (held?.room.hasEncryptionStateEvent() && searchRoomIds?.has(anchor.roomId)) continue;
        const row = held?.snapshot.read().get(anchor.rootId);
        if (row && !row.local?.waiting?.length) row.local = undefined;
      }
      const missing = location.anchors.filter(({ roomId, rootId }) => {
        const held = visit.rooms.get(roomId);
        if (!held) return false;
        const { room, snapshot } = held;
        const row = snapshot.read().get(rootId);
        const root = getThreadRootCandidate(room, rootId);
        if (root) {
          if (
            !engine ||
            root.isRedacted() ||
            root.isSending() ||
            root !== preferCheckpointEvent(root, row?.local?.root) ||
            (room.hasEncryptionStateEvent() && !root.isEncrypted())
          )
            return false;
          const persist = engine.persist.forRoom(room);
          const key = getCrossRoomThreadIndexKey(roomId, rootId);
          if (!latestIndex.current.has(key) && !row?.fact.indexed) {
            // A standalone is room history. A thread-scoped root would make the room
            // catalogue restore an SDK thread for a message that has never had a reply.
            persist.persistRoomEventCache([root]);
            return false;
          }
          const mapper =
            readers.get(room) ??
            readOnlyEventMapper(room, createPreferLiveEventMapper(room, mx.getEventMapper()));
          readers.set(room, mapper);
          persistThreadListRoot(room, persist, rootId, root, mapper);
          return false;
        }
        return (
          row && !row.local?.root && !preceding.has(getCrossRoomThreadIndexKey(roomId, rootId))
        );
      });
      if (departing || !missing.length) return;
      const { roomById: rooms } = current.current;
      void readCheckpointWindow(
        mx,
        sessionId,
        rooms,
        missing,
        (id) => Array.from(visit.rooms.get(id)?.snapshot.read().values() ?? [], ({ fact }) => fact),
        { includeOffscreenSignals: false }
      )
        .then((events) => {
          if (visit.viewport !== applied) return;
          if (storeWindow(visit.rooms, events)) refreshWindow();
        })
        .catch(() => {});
    },
    [current, engine, latestIndex, mx, searchRoomIds, sessionId, visit]
  );

  return {
    entries: merged.entries,
    ready,
    priority: visit.placement?.priority ?? NO_PRIORITY,
    coldPosition: visit.placement?.coldPosition ?? false,
    restored: merged.restored ?? false,
    roots: merged.roots,
    onListed: sessionId ? refresh : undefined,
    onViewport: sessionId && ready ? onViewport : undefined,
  };
}
