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
import { roomThreadListIsListed } from '../../event-store/threads/roomThreadList';
import { getRoomThreadSchedules } from '../../event-store/threads/threadScheduledStatus';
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

// A warm remount needs no storage round trip to show its live list. Keep only that fact,
// not room snapshots or restored events, across mounts of this client's global view.
const openedAllThreads = new WeakMap<MatrixClient, string>();

type RoomSnapshot = ReturnType<typeof createAllThreadsRoomSnapshot>;

const createCheckpointVisit = (sessionId: string | undefined) => ({
  rooms: new Map<string, { room: Room; snapshot: RoomSnapshot }>(),
  placement: undefined as { priority: readonly string[]; coldPosition: boolean } | undefined,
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
  memberVersion = 0,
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
}) {
  const engine = useOptionalSyncEngine();
  const sessionId = global ? engine?.sessionId : undefined;
  const visit = useMemo(
    () => ({
      ...createCheckpointVisit(sessionId),
      warm: !!sessionId && openedAllThreads.get(mx) === sessionId,
    }),
    [mx, sessionId]
  );
  const [revision, refresh] = useReducer((n: number) => n + 1, 0);
  const needsRead =
    !!visit.locationLease &&
    isCacheStoreWriteLeaseCurrent(visit.locationLease) &&
    [...roomById.values()].some((room) => visit.rooms.get(room.roomId)?.room !== room);
  const showLive =
    live.length > 0 && (visit.warm || [...roomById.values()].every(roomThreadListIsListed));
  const ready = !needsRead || !!visit.placement || showLive;
  const userId = mx.getSafeUserId();
  const current = useLatestRef({ roomById, paused, showLive });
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
        const placement = { priority, coldPosition: false };
        if (
          !visit.warm &&
          !current.current.showLive &&
          priority.some((id) => visit.rooms.get(id)?.snapshot.read().size)
        ) {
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
        if (cancelled) return;
        leases.forEach(([room, lease]) => {
          if (visit.rooms.get(room.roomId)?.room !== room)
            visit.rooms.set(room.roomId, { room, snapshot: createAllThreadsRoomSnapshot(lease) });
        });
        visit.placement ??= { priority: NO_PRIORITY, coldPosition: false };
        refresh();
      });
    return () => {
      cancelled = true;
    };
  }, [current, mx, needsRead, paused, roomById, scopeKey, scrollMemory, sessionId, visit]);

  // The live index stays live-only. Reconcile once before the ordinary filters and workflow reader.
  const merged = useMemo(() => {
    void [revision, invalidation, roomsVersion];
    if (!ready) return { entries: [] };
    if (!sessionId) return { entries: live };
    const entries = new Map(live.map((entry) => [entry.key, entry]));
    const deferred: [string, AllThreadsFact][] = [];
    const roots = new Map<string, CheckpointEvents>();
    const retired: [RoomSnapshot, string][] = [];
    let scheduleDeadline = Infinity;
    let restored = false;
    visit.rooms.forEach(({ room, snapshot }, roomId) => {
      const rows = snapshot.read();
      if (roomById.get(roomId) !== room || !rows.size) return;
      const { statusMap, nextExpiryTs } = getRoomThreadSchedules(room);
      scheduleDeadline = Math.min(scheduleDeadline, nextExpiryTs ?? Infinity);
      const read = createCheckpointRoomReader(room, userId, statusMap);
      rows.forEach(({ fact, local: restoredEvents }, id) => {
        const key = getCrossRoomThreadIndexKey(roomId, id);
        const { entry, local, retire } = read(fact, entries.get(key), restoredEvents);
        if (entry) entries.set(key, entry);
        else entries.delete(key);
        if (retire) retired.push([snapshot, id]);
        else {
          restored = true;
          if (!entry) deferred.push([roomId, fact]);
          else if (local) roots.set(key, local);
        }
      });
    });
    return { entries: [...entries.values()], deferred, roots, retired, restored, scheduleDeadline };
  }, [live, ready, revision, invalidation, roomById, roomsVersion, sessionId, userId, visit]);

  useWorkflowDeadline(refresh, paused ? undefined : merged.scheduleDeadline);
  useLayoutEffect(() => {
    if (sessionId && visit.placement) {
      if (!merged.restored) openedAllThreads.set(mx, sessionId);
      else if (openedAllThreads.get(mx) === sessionId) openedAllThreads.delete(mx);
    }
    merged.retired?.forEach(([snapshot, id]) => snapshot.read().delete(id));
    visit.rooms.forEach(({ room }, id) => {
      if (roomById.get(id) !== room) visit.rooms.delete(id);
    });
  }, [merged, mx, roomById, sessionId, visit]);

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

  const latest = useLatestRef({ ...merged, indexed });
  useEffect(() => {
    if (!sessionId || paused || !ready || !visit.placement) return;
    void memberVersion;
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
        const local = frame.roots?.get(entry.key);
        const fact = checkpointFact(
          room,
          entry,
          frame.indexed.has(entry.key) || cached?.indexed === true,
          cached,
          local
        );
        if (local || room.getThread(fact.id)) {
          const signals = getThreadSignalsReader(mx).read(room, entry, userId, now, local);
          const pending = [signals.pendingQuestion?.eventId, signals.pendingApproval?.eventId];
          if (pending.some(Boolean)) fact.waitingIds = pending.filter((id): id is string => !!id);
        }
        if (!allThreadsFactReferences(fact, (id) => isKnownRedactedEventId(room, id)))
          add(room.roomId, fact);
      }
      for (const [roomId, fact] of (frame.deferred ?? []).slice(
        0,
        THREAD_CATALOGUE_LIMIT - catalogue.length
      ))
        add(roomId, fact);
      visit.rooms.forEach(({ room, snapshot }, id) => {
        snapshot.save(groups.get(id) ?? [], () => mx.getRoom(id) === room);
      });
    }, CHECKPOINT_INTERVAL_MS);
    return () => clearTimeout(timer);
  }, [indexed, latest, memberVersion, merged, mx, paused, ready, sessionId, userId, visit]);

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
        const row = visit.rooms.get(anchor.roomId)?.snapshot.read().get(anchor.rootId);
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
          if (!latest.current.indexed.has(key) && !row?.fact.indexed) {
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
        false
      )
        .then((events) => {
          if (visit.viewport !== applied) return;
          if (storeWindow(visit.rooms, events)) refresh();
        })
        .catch(() => {});
    },
    [current, engine, latest, mx, sessionId, visit]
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
