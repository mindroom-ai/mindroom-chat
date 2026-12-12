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
  createPreferLiveEventMapper,
  isAllThreadsWriteLeaseCurrent,
  isCacheStoreWriteLeaseCurrent,
  loadAllThreadsCheckpoint,
  saveAllThreadsFacts,
  saveAllThreadsLocation,
  subscribeCacheStoreRevocation,
  type AllThreadsFact,
  type AllThreadsLocation,
} from '../../event-store/cache/eventRepository';
import { useOptionalSyncEngine } from '../../event-store/engine/engineContext';
import { readOnlyEventMapper } from '../../event-store/sdk/readOnlyEventMapper';
import { getThreadRootCandidate } from '../../event-store/threads/threadUtils';
import { getRoomThreadSchedules } from '../../event-store/threads/threadScheduledStatus';
import { useLatestRef } from '../../lib/hooks/useLatestRef';
import {
  collectExplicitRedactedEventIds,
  isKnownRedactedEventId,
} from '../../matrix/eventRevision';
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

type RoomSnapshot = {
  room: Room;
  lease: ReturnType<typeof captureCacheStoreWriteLease>;
  facts: Map<string, AllThreadsFact>;
  events: Map<string, CheckpointEvents>;
  saved?: string;
};

const createCheckpointVisit = (sessionId: string | undefined) => ({
  rooms: new Map<string, RoomSnapshot>(),
  placement: undefined as { coldPosition: boolean; priority: readonly string[] } | undefined,
  viewport: undefined as AllThreadsLocation | undefined,
  pendingFacts: undefined as ReturnType<typeof setTimeout> | undefined,
  pendingLocation: undefined as ReturnType<typeof setTimeout> | undefined,
  sessionLease: sessionId ? captureCacheStoreWriteLease(sessionId) : undefined,
});

const checkpointEventList = ({ root, title, reply, waiting }: CheckpointEvents) => [
  root,
  title,
  reply,
  ...(waiting ?? []),
];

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
    !!sessionId &&
    [...roomById.values()].some((room) => visit.rooms.get(room.roomId)?.room !== room);
  const ready = !needsRead || !!visit.placement;
  const userId = mx.getSafeUserId();
  const current = useLatestRef({ roomById, paused, ready });
  const subscribe = useCallback(
    (notify: () => void) =>
      sessionId ? subscribeCacheStoreRevocation(sessionId, notify) : () => {},
    [sessionId]
  );
  // A parked React Activity keeps the snapshots but disconnects subscriptions. Compare their
  // generations during render too, so neither the first Back frame nor a save can reuse them.
  const revoked = useSyncExternalStore(subscribe, () => {
    let count = 0;
    for (const { lease } of visit.rooms.values())
      if (!isCacheStoreWriteLeaseCurrent(lease)) count++;
    return count;
  });

  useEffect(() => {
    if (
      !sessionId ||
      paused ||
      !needsRead ||
      (visit.sessionLease && !isCacheStoreWriteLeaseCurrent(visit.sessionLease))
    )
      return undefined;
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
      const stored = new Map(
        [...facts].map(([id, facts]) => [id, new Map(facts.map((fact) => [fact.id, fact]))])
      );
      const events = await readCheckpointWindow(
        mx,
        sessionId,
        reading,
        window?.anchors ?? [],
        stored
      );
      if (cancelled) return;
      leases.forEach(([room, lease]) => {
        const snapshot: RoomSnapshot = { room, lease, facts: new Map(), events: new Map() };
        const facts = stored.get(room.roomId);
        if (facts && isAllThreadsWriteLeaseCurrent(lease)) {
          snapshot.facts = facts;
          snapshot.saved = JSON.stringify([...facts.values()]);
        }
        visit.rooms.set(room.roomId, snapshot);
      });
      events.forEach((local, key) => {
        const id = parseCrossRoomThreadIndexKey(key);
        const snapshot = id && visit.rooms.get(id.roomId);
        if (
          id &&
          snapshot &&
          isCacheStoreWriteLeaseCurrent(snapshot.lease) &&
          snapshot.facts.has(id.threadRootId)
        )
          snapshot.events.set(id.threadRootId, local);
      });
      if (!visit.placement && window) {
        const priority = [...new Set(window.anchors.map(({ roomId }) => roomId))];
        let coldPosition = false;
        if (priority.some((id) => visit.rooms.get(id)?.facts.size)) {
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
            visit.rooms.set(room.roomId, { room, lease, facts: new Map(), events: new Map() });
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
    void [revision, revoked, roomsVersion];
    if (!ready) return { entries: [] };
    if (!sessionId) return { entries: live };
    const entries = new Map(live.map((entry) => [entry.key, entry]));
    const keep = new Map<string, AllThreadsFact>();
    const roots = new Map<string, CheckpointEvents>();
    const retired: [RoomSnapshot, string][] = [];
    let scheduleDeadline = Infinity;
    visit.rooms.forEach((snapshot, roomId) => {
      const { room, lease, facts, events } = snapshot;
      if (roomById.get(roomId) !== room || !isCacheStoreWriteLeaseCurrent(lease) || !facts.size)
        return;
      const { statusMap, nextExpiryTs } = getRoomThreadSchedules(room);
      scheduleDeadline = Math.min(scheduleDeadline, nextExpiryTs ?? Infinity);
      const read = createCheckpointRoomReader(room, userId, statusMap);
      facts.forEach((fact, id) => {
        const key = getCrossRoomThreadIndexKey(roomId, id);
        const local = events.get(id);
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
  }, [live, ready, revision, revoked, roomById, roomsVersion, sessionId, userId, visit]);

  useWorkflowDeadline(refresh, paused ? undefined : merged.scheduleDeadline);
  useLayoutEffect(() => {
    merged.retired?.forEach(([snapshot, id]) => {
      snapshot.facts.delete(id);
      snapshot.events.delete(id);
    });
    visit.rooms.forEach((snapshot) => {
      if (!isCacheStoreWriteLeaseCurrent(snapshot.lease)) {
        snapshot.facts.clear();
        snapshot.events.clear();
        delete snapshot.saved;
      }
    });
  }, [merged, visit]);

  useEffect(() => {
    if (!sessionId) return undefined;
    const stopSeen = onSeenThreadRootsChange((roomId) => {
      if (visit.rooms.get(roomId)?.facts.size) refresh();
    });
    const onRedaction = (event: MatrixEvent, room: Room) => {
      const snapshot = visit.rooms.get(room.roomId);
      if (!snapshot?.facts.size) return;
      const ids = collectExplicitRedactedEventIds([event.event]);
      snapshot.facts.forEach((fact, id) => {
        if (
          allThreadsFactReferences(fact, (id) => ids.has(id)) ||
          checkpointEventList(snapshot.events.get(id) ?? {}).some(
            (local) =>
              !!local &&
              (ids.has(local.getId() ?? '') || ids.has(local.replacingEvent()?.getId() ?? ''))
          )
        ) {
          snapshot.facts.delete(id);
          snapshot.events.delete(id);
        }
      });
      refresh();
    };
    const onReceipt = (event: MatrixEvent, room: Room) => {
      if (visit.rooms.get(room.roomId)?.facts.size && receiptThreadIds(event, userId)?.length !== 0)
        refresh();
    };
    const onState = (event: MatrixEvent) => {
      if (event.getType() === (StateEvent.RoomEncryption as string)) refresh();
    };
    mx.on(RoomEvent.Redaction, onRedaction);
    mx.on(RoomEvent.Receipt, onReceipt);
    mx.on(RoomStateEvent.Events, onState);
    return () => {
      stopSeen();
      mx.removeListener(RoomEvent.Redaction, onRedaction);
      mx.removeListener(RoomEvent.Receipt, onReceipt);
      mx.removeListener(RoomStateEvent.Events, onState);
    };
  }, [mx, sessionId, userId, visit]);

  const latest = useLatestRef({ ...merged, indexed });
  useEffect(() => {
    if (!sessionId || paused || !ready) return;
    visit.pendingFacts ??= setTimeout(() => {
      visit.pendingFacts = undefined;
      if (current.current.paused) return;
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
        const snapshot = visit.rooms.get(entry.roomId);
        if (
          !snapshot ||
          !isCacheStoreWriteLeaseCurrent(snapshot.lease) ||
          !entry.threadRootId.startsWith('$')
        )
          continue;
        const { room } = snapshot;
        const cached = snapshot.facts.get(entry.threadRootId);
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
          visit.rooms.get(id.roomId)?.facts.has(id.threadRootId)
        ) {
          add(id.roomId, fact);
          left--;
        }
      });
      visit.rooms.forEach((snapshot, id) => {
        const { room, lease } = snapshot;
        if (current.current.roomById.get(id) !== room || !isCacheStoreWriteLeaseCurrent(lease))
          return;
        const facts = groups.get(id) ?? [];
        if (!facts.length && snapshot.saved === undefined && !snapshot.facts.size) return;
        const value = JSON.stringify(facts);
        if (snapshot.saved === value) return;
        snapshot.saved = value;
        void saveAllThreadsFacts(
          captureAllThreadsWriteLease(sessionId, id),
          facts,
          () => isCacheStoreWriteLeaseCurrent(lease) && mx.getRoom(id) === room
        ).then((saved) => {
          if (!saved && snapshot.saved === value) delete snapshot.saved;
        });
      });
    }, CHECKPOINT_INTERVAL_MS);
  }, [current, latest, merged, mx, paused, ready, sessionId, userId, visit]);

  useEffect(
    () => () => {
      clearTimeout(visit.pendingFacts);
      clearTimeout(visit.pendingLocation);
      visit.pendingFacts = undefined;
      visit.pendingLocation = undefined;
    },
    [visit]
  );

  const onViewport = useCallback(
    (snapshot: ScrollAnchorSnapshot) => {
      if (
        !sessionId ||
        current.current.paused ||
        !current.current.ready ||
        (!snapshot.anchors.length && !snapshot.columns)
      )
        return;
      const location = checkpointLocation(snapshot);
      if (JSON.stringify(visit.viewport) === JSON.stringify(location)) return;
      const previous = visit.viewport;
      visit.viewport = location;
      const lease = captureCacheStoreWriteLease(sessionId, ALL_THREADS_LOCATION_ROOM);
      visit.pendingLocation ??= setTimeout(() => {
        visit.pendingLocation = undefined;
        if (
          visit.viewport &&
          visit.sessionLease &&
          isCacheStoreWriteLeaseCurrent(visit.sessionLease)
        )
          void saveAllThreadsLocation(lease, visit.viewport);
      }, CHECKPOINT_INTERVAL_MS);
      const readers = new Map<Room, (raw: IEvent) => MatrixEvent>();
      const visible = new Set(
        location.anchors.map(({ roomId, rootId }) => getCrossRoomThreadIndexKey(roomId, rootId))
      );
      const preceding = new Set(
        previous?.anchors.map(({ roomId, rootId }) => getCrossRoomThreadIndexKey(roomId, rootId))
      );
      visit.rooms.forEach(({ room, events }) =>
        events.forEach((local, id) => {
          if (!local.waiting?.length && !visible.has(getCrossRoomThreadIndexKey(room.roomId, id)))
            events.delete(id);
        })
      );
      const missing = location.anchors.filter(({ roomId, rootId }) => {
        const snapshot = visit.rooms.get(roomId);
        if (!snapshot || !isCacheStoreWriteLeaseCurrent(snapshot.lease)) return false;
        const { room, events, facts } = snapshot;
        const root = getThreadRootCandidate(room, rootId);
        if (root) {
          if (
            !engine ||
            root.isRedacted() ||
            root.isSending() ||
            root !== preferCheckpointEvent(root, events.get(rootId)?.root) ||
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
          facts.has(rootId) &&
          !events.get(rootId)?.root &&
          !preceding.has(getCrossRoomThreadIndexKey(roomId, rootId))
        );
      });
      if (!missing.length) return;
      const { roomById: rooms } = current.current;
      void readCheckpointWindow(
        mx,
        sessionId,
        rooms,
        missing,
        new Map([...visit.rooms].map(([id, room]) => [id, room.facts])),
        false
      )
        .then((events) => {
          if (visit.viewport !== location) return;
          events.forEach((local, key) => {
            const id = parseCrossRoomThreadIndexKey(key);
            const snapshot = id && visit.rooms.get(id.roomId);
            if (
              id &&
              snapshot &&
              isCacheStoreWriteLeaseCurrent(snapshot.lease) &&
              snapshot.facts.has(id.threadRootId)
            )
              snapshot.events.set(id.threadRootId, local);
          });
          if (events.size) refresh();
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
