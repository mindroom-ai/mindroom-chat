import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useReducer,
  useState,
  useSyncExternalStore,
} from 'react';
import {
  type MatrixClient,
  KnownMembership,
  type Room,
  type IThreadBundledRelationship,
} from 'matrix-js-sdk';
import {
  ALL_THREADS_LOCATION_ROOM,
  THREAD_CATALOGUE_LIMIT,
  captureAllThreadsWriteLease,
  captureCacheStoreWriteLease,
  getAllThreadsRevision,
  isCacheStoreWriteLeaseCurrent,
  loadAllThreadsCheckpoint,
  subscribeAllThreadsInvalidation,
  type AllThreadsFact,
} from '../../event-store/cache/eventRepository';
import { useOptionalSyncEngine } from '../../event-store/engine/engineContext';
import type { SyncEngine } from '../../event-store/engine/types';
import { directlyMentions } from '../../event-store/threads/threadInvolvement';
import { getThreadMessagePreviewText } from '../../event-store/threads/threadMessagePreview';
import { getRoomThreadSchedules } from '../../event-store/threads/threadScheduledStatus';
import { matchesEnum } from '../../lib/matchesEnum';
import { useLatestRef } from '../../lib/hooks/useLatestRef';
import { compareReplacementRevision, isKnownRedactedEventId } from '../../matrix/eventRevision';
import { roomActiveRuns } from '../../matrix/protocol/activeRunsContract';
import { getSyncedEdit, onSyncedEdit } from '../../matrix/client/syncedEdits';
import { isReadableEdit } from '../../matrix/room';
import { onSeenThreadRootsChange } from '../../matrix/seenThreadRoots';
import type { ScrollAnchorMemory, ScrollAnchorSnapshot } from '../../ui/scrollAnchorMemory';
import {
  getCrossRoomThreadIndexKey,
  type CrossRoomThreadIndexEntry,
} from '../cross-room/crossRoomThreadIndex';
import { useWorkflowDeadline } from '../cross-room/useWorkflowDeadline';
import { seedCompactColumnsPosition } from '../overview/useCompactColumnsBoard';
import { createCheckpointRoomReader } from './allThreadsCheckpointModel';
import {
  checkpointLocation,
  keyOf,
  type RoomSnapshot,
  clearSearchWindow,
  createCheckpointWindow,
  reportCheckpointViewport,
  readCheckpointWindow,
  scrollSnapshot,
  storeWindow,
} from './allThreadsCheckpointWindow';
import {
  createAllThreadsRoomSnapshot,
  type AllThreadsLocalEvents,
  type AllThreadsRow,
} from './allThreadsRoomSnapshot';

const CHECKPOINT_INTERVAL_MS = 250;
const NO_PRIORITY: readonly string[] = [];

type Candidate = { key: string; snapshot: RoomSnapshot; id: string; row?: AllThreadsRow };
type Projection = {
  live?: CrossRoomThreadIndexEntry;
  restored?: AllThreadsLocalEvents;
  summary?: IThreadBundledRelationship;
  result: ReturnType<ReturnType<typeof createCheckpointRoomReader>>;
};
type RoomProjections = { membersLoaded: boolean; rows: WeakMap<AllThreadsFact, Projection> };

const createCheckpointVisit = (engine: SyncEngine | undefined) => ({
  engine,
  dirty: new Set<string>(),
  timer: undefined as ReturnType<typeof setTimeout> | undefined,
  ...createCheckpointWindow(),
  placement: undefined as { priority: readonly string[]; coldPosition: boolean } | undefined,
  locationLease: engine?.isStarted()
    ? captureCacheStoreWriteLease(engine.sessionId, ALL_THREADS_LOCATION_ROOM)
    : undefined,
});

// Warm remounts reuse the catalogue only within the same engine lifetime.
const checkpoints = new WeakMap<MatrixClient, ReturnType<typeof createCheckpointVisit>>();

export function useAllThreadsCheckpoint({
  mx,
  roomById,
  live,
  paused,
  global,
  scrollMemory,
  scopeKey,
  roomsVersion,
  pinnedByRoom,
  memberVersion = 0,
  searchRoomIds,
}: {
  mx: MatrixClient;
  roomById: ReadonlyMap<string, Room>;
  live: readonly CrossRoomThreadIndexEntry[];
  paused: boolean;
  global: boolean;
  scrollMemory: ScrollAnchorMemory;
  scopeKey: string;
  roomsVersion: number;
  pinnedByRoom?: ReadonlyMap<string, readonly string[]>;
  memberVersion?: number;
  searchRoomIds?: ReadonlySet<string>;
}) {
  const providedEngine = useOptionalSyncEngine();
  const engine = global ? providedEngine : undefined;
  const sessionId = engine?.sessionId;
  const visit = useMemo(() => {
    const warm = checkpoints.get(mx);
    if (
      engine &&
      warm?.engine === engine &&
      warm.locationLease &&
      isCacheStoreWriteLeaseCurrent(warm.locationLease)
    )
      return warm;
    return createCheckpointVisit(engine);
  }, [mx, engine]);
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
  const [unavailable, fallBack] = useState<typeof visit>();
  const ready = paused || !needsRead || !!visit.placement || unavailable === visit;
  const userId = mx.getSafeUserId();
  const subscribe = useCallback(
    (notify: () => void) =>
      sessionId ? subscribeAllThreadsInvalidation(sessionId, notify) : () => {},
    [sessionId]
  );
  const invalidation = useSyncExternalStore(
    subscribe,
    () => sessionId && getAllThreadsRevision(sessionId)
  );

  // A confirmed plaintext revision belongs to the retained fact, even without a hydrated root.
  const retainEdit = useCallback(
    (room: Room, row: { fact: AllThreadsFact }) => {
      const { fact } = row;
      const { senderId, presentation } = fact;
      if (!presentation || !senderId || room.hasEncryptionStateEvent()) return;
      const edit = getSyncedEdit(fact.id, mx);
      const eventId = edit?.getId();
      if (!edit || !eventId || edit.getSender() !== senderId) return;
      const rootEdit = { eventId, ts: edit.getTs() };
      if (
        edit.getRoomId() !== room.roomId ||
        edit.isEncrypted() ||
        !Number.isFinite(rootEdit.ts) ||
        compareReplacementRevision(rootEdit, fact.rootEdit) <= 0 ||
        isKnownRedactedEventId(room, eventId) ||
        !isReadableEdit(edit)
      )
        return;
      const root = getThreadMessagePreviewText(edit.getContent());
      const involved = senderId === room.myUserId || directlyMentions(edit, room.myUserId);
      row.fact = { ...fact, rootEdit, presentation: { ...presentation, root, involved } };
      visit.dirty.add(room.roomId);
    },
    [mx, visit]
  );

  // Cold placement and warm filter changes share one cancellable cache read.
  useEffect(() => {
    const { engine, locationLease } = visit;
    if (
      !sessionId ||
      unavailable === visit ||
      paused ||
      !engine?.isStarted() ||
      !locationLease ||
      !isCacheStoreWriteLeaseCurrent(locationLease)
    )
      return undefined;
    const reading = new Map(
      [...roomById].filter(([id, room]) => visit.rooms.get(id)?.room !== room)
    );
    if (!reading.size && !searchRoomIds?.size) return undefined;
    const leases = [...reading.keys()].map((id) => captureAllThreadsWriteLease(sessionId, id));
    const restoreWork = new AbortController();
    const signal = restoreWork.signal;
    const restore = async () => {
      const savedCatalogue = reading.size
        ? await loadAllThreadsCheckpoint(sessionId, [...reading.keys()])
        : undefined;
      const { facts, location } = savedCatalogue ?? {};
      if (signal.aborted || !engine.isStarted()) return;
      const saved = scrollMemory.get(scopeKey);
      const warmPosition = saved?.anchors.length && !location?.columns;
      const window = visit.placement
        ? undefined
        : warmPosition
          ? checkpointLocation(saved)
          : location;
      const events = await readCheckpointWindow(
        mx,
        sessionId,
        searchRoomIds?.size ? roomById : reading,
        window?.anchors ?? [],
        (id) =>
          reading.has(id)
            ? (facts?.get(id) ?? [])
            : searchRoomIds?.has(id)
              ? Array.from(visit.rooms.get(id)?.read().values() ?? [], ({ fact }) => fact)
              : [],
        { includeOffscreenSignals: reading.size > 0, searchRoomIds, signal }
      ).catch(() => undefined);
      if (signal.aborted || !engine.isStarted()) return;
      if (!isCacheStoreWriteLeaseCurrent(locationLease)) return;
      for (const lease of leases) {
        const { roomId } = lease;
        const room = reading.get(roomId)!;
        const snapshot = createAllThreadsRoomSnapshot(room, lease, facts?.get(roomId));
        visit.rooms.set(roomId, snapshot);
        snapshot.read().forEach((row) => retainEdit(room, row));
      }
      if (events) storeWindow(visit, events);
      if (!visit.placement && reading.size) {
        const priority = window
          ? [...new Set(window.anchors.map(({ roomId }) => roomId))]
          : NO_PRIORITY;
        let coldPosition = false;
        if (window && priority.some((id) => visit.rooms.get(id)?.read().size)) {
          if (window.columns)
            coldPosition = seedCompactColumnsPosition(scrollMemory, scopeKey, window.columns);
          else if (!warmPosition) {
            scrollMemory.set(scopeKey, scrollSnapshot(window, roomById));
            coldPosition = window.scrollTop > 0;
          }
        }
        visit.viewport = window;
        visit.placement = { priority, coldPosition };
      }
      refreshWindow();
    };
    // Unread rooms have no writable snapshot. A later mount can retry the catalogue.
    void restore().catch(() => {
      if (!signal.aborted && engine.isStarted()) fallBack(visit);
    });
    return () => restoreWork.abort();
  }, [
    mx,
    paused,
    retainEdit,
    roomById,
    scopeKey,
    scrollMemory,
    searchRoomIds,
    sessionId,
    unavailable,
    visit,
  ]);

  // Reconcile retained evidence at the existing merge seam, without retiring it on handoff.
  const projections = useMemo(() => {
    void [invalidation, revision, roomById, roomsVersion, pinnedByRoom];
    return new WeakMap<Room, RoomProjections>();
  }, [invalidation, revision, roomById, roomsVersion, pinnedByRoom]);
  const currentProjections = useLatestRef(projections);
  const onListed = useCallback(
    (room: Room) => {
      currentProjections.current.delete(room);
      refreshWindow();
    },
    [currentProjections]
  );
  const merged = useMemo(() => {
    // The aggregate member notification wakes the merge; only that room's SDK state expires rows.
    void [memberVersion, windowVersion];
    if (!ready) return { entries: [] };
    if (!sessionId) return { entries: live };
    const entries = new Map<string, CrossRoomThreadIndexEntry>();
    const catalogue: Candidate[] = [];
    const byRoom = new Map<string, Map<string, CrossRoomThreadIndexEntry | undefined>>();
    for (const entry of live) {
      entries.set(entry.key, entry);
      let rows = byRoom.get(entry.roomId);
      if (!rows) byRoom.set(entry.roomId, (rows = new Map()));
      rows.set(entry.threadRootId, entry);
    }
    const roots = new Map<string, AllThreadsLocalEvents>();
    let workflowDeadline = Infinity;
    visit.rooms.forEach((snapshot, roomId) => {
      const { room } = snapshot;
      if (roomById.get(roomId) !== room || !snapshot.current()) return;
      const rows = snapshot.read();
      const inputs = byRoom.get(roomId) ?? new Map<string, CrossRoomThreadIndexEntry | undefined>();
      rows.forEach((_row, id) => {
        if (!inputs.has(id)) inputs.set(id, undefined);
      });
      if (!inputs.size) return;
      const { statusMap, nextExpiryTs } = getRoomThreadSchedules(room);
      workflowDeadline = Math.min(
        workflowDeadline,
        nextExpiryTs ?? Infinity,
        roomActiveRuns(room).nextExpiryTs ?? Infinity
      );
      const membersLoaded = room.membersLoaded();
      let bucket = projections.get(room);
      if (!bucket || bucket.membersLoaded !== membersLoaded) {
        bucket = { membersLoaded, rows: new WeakMap() };
        projections.set(room, bucket);
      }
      const cachedRows = bucket.rows;
      let read: ReturnType<typeof createCheckpointRoomReader> | undefined;
      inputs.forEach((live, id) => {
        const key = live?.key ?? getCrossRoomThreadIndexKey(roomId, id);
        const row = rows.get(id);
        const { fact, local, replies } = row ?? {};
        const summary = room.getThread(id)?.serverThreadSummary;
        let cached = fact && cachedRows.get(fact);
        if (
          !cached ||
          cached.live !== live ||
          cached.restored !== local ||
          cached.summary !== summary
        ) {
          read ??= createCheckpointRoomReader(room, userId, statusMap);
          cached = { live, restored: local, summary, result: read(fact, live, local, replies) };
          if (fact) cachedRows.set(fact, cached);
        }
        const { entry, local: hydrated, removed, next } = cached.result;
        if (entry) entries.set(key, entry);
        else entries.delete(key);
        if (hydrated) roots.set(key, hydrated);
        catalogue.push({ key, snapshot, id, row: removed ? undefined : (next ?? row) });
      });
    });
    return { entries: [...entries.values()], roots, catalogue, workflowDeadline };
  }, [live, memberVersion, ready, projections, roomById, sessionId, userId, visit, windowVersion]);

  useWorkflowDeadline(refresh, paused ? undefined : merged.workflowDeadline);

  useEffect(() => {
    if (!sessionId) return undefined;
    const stopSeen = onSeenThreadRootsChange((id) => {
      if (visit.rooms.get(id)?.read().size) refresh();
    });
    const stopEdits = onSyncedEdit((client, edit, targetId) => {
      const roomId = edit.getRoomId();
      if (mx !== client || !roomId || !visit.engine?.isStarted()) return;
      const held = visit.rooms.get(roomId);
      const row = held?.read().get(targetId);
      if (!held || !row) return;
      const { fact } = row;
      retainEdit(held.room, row);
      if (row.local?.root) currentProjections.current.get(held.room)?.rows.delete(fact);
      if (fact !== row.fact || row.local?.root) refreshWindow();
    });
    if (visit.engine?.isStarted()) {
      visit.rooms.forEach(({ room, read }) => read().forEach((row) => retainEdit(room, row)));
      if (visit.dirty.size) refreshWindow();
    }
    return () => {
      stopSeen();
      stopEdits();
    };
  }, [currentProjections, mx, retainEdit, sessionId, visit]);

  const flush = useCallback(() => {
    clearTimeout(visit.timer);
    visit.timer = undefined;
    visit.dirty.forEach((id) => {
      const held = visit.rooms.get(id);
      held?.save(
        () =>
          matchesEnum(held.room.getMyMembership(), KnownMembership.Join) &&
          mx.getRoom(id) === held.room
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

  // Keep the full live projection. Only its bounded, viewport-first subset survives a restart.
  const commit = useCallback(
    (catalogue: Candidate[], anchors?: readonly string[]) => {
      let excess: Set<Candidate> | undefined;
      if (catalogue.length > THREAD_CATALOGUE_LIMIT) {
        const visible = new Set(anchors);
        const rank = ({ key, row }: Candidate) =>
          visible.has(key) ? Infinity : (row?.fact.activity ?? 0);
        const ranked = catalogue.filter(({ row }) => row).sort((a, b) => rank(b) - rank(a));
        excess = new Set(ranked.slice(THREAD_CATALOGUE_LIMIT));
      }
      for (const candidate of catalogue) {
        const { snapshot, id } = candidate;
        const { roomId } = snapshot.room;
        if (!snapshot.current() || visit.rooms.get(roomId) !== snapshot) continue;
        const rows = snapshot.read();
        const previous = rows.get(id);
        const next = excess?.has(candidate) ? undefined : candidate.row;
        if (previous === next) continue;
        if (next) rows.set(id, next);
        else rows.delete(id);
        if (previous?.fact !== next?.fact) visit.dirty.add(roomId);
      }
      if (visit.dirty.size) visit.timer ??= setTimeout(flush, CHECKPOINT_INTERVAL_MS);
    },
    [flush, visit]
  );
  useLayoutEffect(() => {
    visit.rooms.forEach(({ room }, id) => {
      if (roomById.get(id) !== room) visit.rooms.delete(id);
    });
    if (!sessionId || paused || !ready || !visit.engine?.isStarted()) return;
    if (visit.locationLease && !isCacheStoreWriteLeaseCurrent(visit.locationLease)) {
      // A same-engine clear leaves revoked room leases for the usual replacement below.
      visit.locationLease = captureCacheStoreWriteLease(sessionId, ALL_THREADS_LOCATION_ROOM);
      visit.dirty.clear();
      visit.viewport = undefined;
      visit.placement ??= { priority: NO_PRIORITY, coldPosition: false };
    }
    if (!visit.placement) return;
    commit(merged.catalogue ?? [], visit.viewport?.anchors.map(keyOf));
    visit.rooms.forEach((held, id) => {
      if (!held.current())
        visit.rooms.set(
          id,
          createAllThreadsRoomSnapshot(held.room, captureAllThreadsWriteLease(sessionId, id))
        );
    });
  }, [commit, merged, paused, ready, roomById, sessionId, visit]);
  useLayoutEffect(() => {
    if (clearSearchWindow(visit, scrollMemory.get(scopeKey), searchRoomIds)) refreshWindow();
  }, [scopeKey, scrollMemory, searchRoomIds, visit]);

  const current = useLatestRef({ paused, roomById, catalogue: merged.catalogue });
  const onViewport = useCallback(
    (snapshot: ScrollAnchorSnapshot, departing?: boolean) => {
      const { paused, roomById, catalogue } = current.current;
      if (!engine?.isStarted() || (paused && !departing)) return;
      if (catalogue && catalogue.length > THREAD_CATALOGUE_LIMIT) {
        const previous = visit.viewport?.anchors;
        if (snapshot.anchors.some(({ key }, i) => !previous?.[i] || keyOf(previous[i]) !== key))
          commit(
            catalogue,
            snapshot.anchors.map(({ key }) => key)
          );
      }
      void reportCheckpointViewport(visit, mx, engine, roomById, snapshot, departing)
        .then((changed) => {
          if (changed) refreshWindow();
        })
        .catch(() => {});
    },
    [commit, current, engine, mx, visit]
  );

  return {
    entries: merged.entries,
    ready,
    priority: visit.placement?.priority ?? NO_PRIORITY,
    coldPosition: visit.placement?.coldPosition ?? false,
    restored: !!visit.placement,
    roots: merged.roots,
    onListed: sessionId ? onListed : undefined,
    refresh: sessionId ? refresh : undefined,
    onViewport: sessionId && visit.placement ? onViewport : undefined,
  };
}
