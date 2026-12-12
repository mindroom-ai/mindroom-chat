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
  type MatrixEvent,
  type Room,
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
import { useLatestRef } from '../../lib/hooks/useLatestRef';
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
  rooms: new Map<string, { room: Room; snapshot: RoomSnapshot }>(),
  placement: undefined as { coldPosition: boolean; priority: readonly string[] } | undefined,
  viewport: undefined as AllThreadsLocation | undefined,
  locationLease: sessionId
    ? captureCacheStoreWriteLease(sessionId, ALL_THREADS_LOCATION_ROOM)
    : undefined,
});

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
}) {
  const engine = useOptionalSyncEngine();
  const sessionId = global ? engine?.sessionId : undefined;
  const visit = useMemo(() => {
    void mx;
    return createCheckpointVisit(sessionId);
  }, [mx, sessionId]);
  const [revision, refresh] = useReducer((n: number) => n + 1, 0);
  const needsRead =
    !!visit.locationLease &&
    isCacheStoreWriteLeaseCurrent(visit.locationLease) &&
    [...roomById.values()].some((room) => visit.rooms.get(room.roomId)?.room !== room);
  const ready = !needsRead || !!visit.placement;
  const userId = mx.getSafeUserId();
  const current = useLatestRef({ roomById, paused, ready });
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
    let cancelled = false;
    const restore = async () => {
      const { facts, location } = await loadAllThreadsCheckpoint(sessionId, [...reading.keys()]);
      if (cancelled) return;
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
        (id) => facts.get(id) ?? []
      );
      if (cancelled) return;
      leases.forEach(([room, lease]) => {
        visit.rooms.set(room.roomId, {
          room,
          snapshot: createAllThreadsRoomSnapshot(lease, facts.get(room.roomId)),
        });
      });
      storeWindow(visit.rooms, events);
      if (!visit.placement && window) {
        const priority = [...new Set(window.anchors.map(({ roomId }) => roomId))];
        let coldPosition = false;
        if (priority.some((id) => visit.rooms.get(id)?.snapshot.read().size)) {
          if (window.columns) {
            coldPosition = seedCompactColumnsPosition(scrollMemory, scopeKey, window.columns);
          } else if (!saved) {
            scrollMemory.set(scopeKey, scrollSnapshot(window, roomById));
            coldPosition = window.scrollTop > 0;
          }
        }
        visit.placement = { priority, coldPosition };
      }
    };
    // Optional IDB and viewport hydration may fail independently. The live list must still start.
    void restore()
      .catch(() => {})
      .then(() => {
        if (cancelled) return;
        leases.forEach(([room, lease]) => {
          if (visit.rooms.get(room.roomId)?.room !== room)
            visit.rooms.set(room.roomId, { room, snapshot: createAllThreadsRoomSnapshot(lease) });
        });
        visit.placement ??= { coldPosition: false, priority: NO_PRIORITY };
        refresh();
      });
    return () => {
      cancelled = true;
    };
  }, [mx, needsRead, paused, roomById, scopeKey, scrollMemory, sessionId, visit]);

  // The live index stays live-only. Reconcile once before the ordinary filters and workflow reader.
  const merged = useMemo(() => {
    void [revision, invalidation, roomsVersion];
    if (!ready) return { entries: [] };
    if (!sessionId) return { entries: live };
    const entries = new Map(live.map((entry) => [entry.key, entry]));
    const keep = new Map<string, AllThreadsFact>();
    const roots = new Map<string, CheckpointEvents>();
    const retired: [RoomSnapshot, string][] = [];
    let scheduleDeadline = Infinity;
    visit.rooms.forEach(({ room, snapshot }, roomId) => {
      const rows = snapshot.read();
      if (roomById.get(roomId) !== room || !rows.size) return;
      const { statusMap, nextExpiryTs } = getRoomThreadSchedules(room);
      scheduleDeadline = Math.min(scheduleDeadline, nextExpiryTs ?? Infinity);
      const read = createCheckpointRoomReader(room, userId, statusMap);
      rows.forEach(({ fact, local }, id) => {
        const key = getCrossRoomThreadIndexKey(roomId, id);
        const { entry, retire } = read(fact, entries.get(key), local);
        if (entry) entries.set(key, entry);
        else entries.delete(key);
        if (retire) retired.push([snapshot, id]);
        else {
          keep.set(key, fact);
          if (local) roots.set(key, local);
        }
      });
    });
    return { entries: [...entries.values()], keep, roots, retired, scheduleDeadline };
  }, [live, ready, revision, invalidation, roomById, roomsVersion, sessionId, userId, visit]);

  useWorkflowDeadline(refresh, paused ? undefined : merged.scheduleDeadline);
  useLayoutEffect(() => {
    merged.retired?.forEach(([snapshot, id]) => snapshot.read().delete(id));
    visit.rooms.forEach(({ room }, id) => {
      if (roomById.get(id) !== room) visit.rooms.delete(id);
    });
  }, [merged, roomById, visit]);

  useEffect(() => {
    if (!sessionId) return undefined;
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
      stopSeen();
      mx.removeListener(RoomEvent.Receipt, onReceipt);
      mx.removeListener(RoomStateEvent.Events, onState);
    };
  }, [mx, sessionId, userId, visit]);

  const latest = useLatestRef({ ...merged, indexed });
  useEffect(() => {
    if (!sessionId || paused || !ready) return;
    const timer = setTimeout(() => {
      const frame = latest.current;
      const groups = new Map<string, AllThreadsFact[]>();
      const catalogue =
        frame.entries.length > THREAD_CATALOGUE_LIMIT
          ? [...frame.entries]
              .sort((a, b) => b.lastActivityTs - a.lastActivityTs)
              .slice(0, THREAD_CATALOGUE_LIMIT)
          : frame.entries;
      const now = Date.now();
      const add = (roomId: string, fact: AllThreadsFact) => {
        const group = groups.get(roomId) ?? [];
        group.push(fact);
        groups.set(roomId, group);
      };
      for (const entry of catalogue) {
        const value = visit.rooms.get(entry.roomId);
        if (!value || !entry.threadRootId.startsWith('$')) continue;
        const { room, snapshot } = value;
        const cached = snapshot.read().get(entry.threadRootId)?.fact;
        const fact = checkpointFact(
          room,
          entry,
          frame.indexed.has(entry.key) || cached?.indexed === true,
          cached
        );
        const local = frame.roots?.get(entry.key);
        if (local || room.getThread(fact.id)) {
          const signals = getThreadSignalsReader(mx).read(room, entry, userId, now, local);
          const pending = [signals.pendingQuestion?.eventId, signals.pendingApproval?.eventId];
          if (pending.some(Boolean)) fact.waitingIds = pending.filter((id): id is string => !!id);
        } else if (cached?.waitingIds) fact.waitingIds = cached.waitingIds;
        if (!allThreadsFactReferences(fact, (id) => isKnownRedactedEventId(room, id)))
          add(room.roomId, fact);
      }
      // Preserve bounded pointers not admitted by the current filters/read evidence.
      const displayed = new Set(frame.entries.map((entry) => entry.key));
      let left = THREAD_CATALOGUE_LIMIT - catalogue.length;
      frame.keep?.forEach((fact, key) => {
        const id = parseCrossRoomThreadIndexKey(key);
        if (
          left > 0 &&
          id &&
          !displayed.has(key) &&
          visit.rooms.get(id.roomId)?.snapshot.read().has(id.threadRootId)
        ) {
          add(id.roomId, fact);
          left--;
        }
      });
      visit.rooms.forEach(({ room, snapshot }, id) => {
        snapshot.save(groups.get(id) ?? [], () => mx.getRoom(id) === room);
      });
    }, CHECKPOINT_INTERVAL_MS);
    return () => clearTimeout(timer);
  }, [indexed, latest, merged, mx, paused, ready, sessionId, userId, visit]);

  const onViewport = useCallback(
    (snapshot: ScrollAnchorSnapshot, departing?: boolean) => {
      if (
        !sessionId ||
        (!departing && (current.current.paused || !current.current.ready)) ||
        (!snapshot.anchors.length && !snapshot.columns)
      )
        return;
      const location = checkpointLocation(snapshot);
      const previous = visit.viewport;
      if (JSON.stringify(previous) !== JSON.stringify(location)) {
        visit.viewport = location;
        if (visit.locationLease) void saveAllThreadsLocation(visit.locationLease, location);
      }
      if (departing) return;
      const applied = visit.viewport;
      const readers = new Map<Room, (raw: IEvent) => MatrixEvent>();
      const visible = new Set(
        location.anchors.map(({ roomId, rootId }) => getCrossRoomThreadIndexKey(roomId, rootId))
      );
      const preceding = new Set(
        previous?.anchors.map(({ roomId, rootId }) => getCrossRoomThreadIndexKey(roomId, rootId))
      );
      visit.rooms.forEach(({ room, snapshot }) =>
        snapshot.read().forEach((row, id) => {
          if (
            !row.local?.waiting?.length &&
            !visible.has(getCrossRoomThreadIndexKey(room.roomId, id))
          )
            row.local = undefined;
        })
      );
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
          const mapper =
            readers.get(room) ??
            readOnlyEventMapper(room, createPreferLiveEventMapper(room, mx.getEventMapper()));
          readers.set(room, mapper);
          persistThreadListRoot(room, engine.persist.forRoom(room), rootId, root, mapper);
          return false;
        }
        return (
          row && !row.local?.root && !preceding.has(getCrossRoomThreadIndexKey(roomId, rootId))
        );
      });
      if (!missing.length) return;
      const { roomById: rooms } = current.current;
      void readCheckpointWindow(
        mx,
        sessionId,
        rooms,
        missing,
        (id) => Array.from(visit.rooms.get(id)?.snapshot.read().values() ?? [], ({ fact }) => fact),
        false
      )
        .then((events) => {
          if (visit.viewport !== applied) return;
          if (storeWindow(visit.rooms, events)) refresh();
        })
        .catch(() => {});
    },
    [current, engine, mx, sessionId, visit]
  );

  return {
    entries: merged.entries,
    ready,
    priority: visit.placement?.priority ?? NO_PRIORITY,
    roots: merged.roots,
    restored: !!merged.keep?.size,
    coldPosition: visit.placement?.coldPosition ?? false,
    onListed: sessionId ? refresh : undefined,
    onViewport: sessionId && ready ? onViewport : undefined,
  };
}
