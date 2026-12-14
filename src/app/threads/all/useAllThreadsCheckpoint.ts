import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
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
  captureAllThreadsWriteLease,
  captureCacheStoreWriteLease,
  getAllThreadsRevision,
  isCacheStoreWriteLeaseCurrent,
  loadAllThreadsCheckpoint,
  subscribeAllThreadsInvalidation,
  type AllThreadsFact,
  type AllThreadsLocation,
  type ThreadFactCursor,
} from '../../event-store/cache/eventRepository';
import { useOptionalSyncEngine } from '../../event-store/engine/engineContext';
import type { SyncEngine } from '../../event-store/engine/types';
import { getRoomThreadSchedules } from '../../event-store/threads/threadScheduledStatus';
import { matchesEnum } from '../../lib/matchesEnum';
import { useLatestRef } from '../../lib/hooks/useLatestRef';
import { roomActiveRuns } from '../../matrix/protocol/activeRunsContract';
import { onSyncedEdit } from '../../matrix/client/syncedEdits';
import { onSeenThreadRootsChange } from '../../matrix/seenThreadRoots';
import type { ScrollAnchorMemory, ScrollAnchorSnapshot } from '../../ui/scrollAnchorMemory';
import {
  getCrossRoomThreadIndexKey,
  type CrossRoomThreadIndexEntry,
} from '../cross-room/crossRoomThreadIndex';
import type { LocalThreadSignalEvents } from '../cross-room/threadSignals';
import { useWorkflowDeadline } from '../cross-room/useWorkflowDeadline';
import {
  hasRenderedCompactColumns,
  seedCompactColumnsPosition,
} from '../overview/useCompactColumnsBoard';
import {
  createCheckpointRoomReader,
  createThreadDiscoveryReader,
  promoteDiscovery,
} from './allThreadsCheckpointModel';
import {
  checkpointLocation,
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

import { listedThreadRoots } from '../../event-store/threads/compactThreadRootData';
import { roomThreadListHasFirstPage } from '../../event-store/threads/roomThreadList';
import { THREAD_OVERVIEW_PAGE_SIZE } from '../../event-store/timeline/roomTimelineViewState';
const CHECKPOINT_INTERVAL_MS = 250;
const NO_PRIORITY: readonly string[] = [];

type Candidate = { snapshot: RoomSnapshot; id: string; row?: AllThreadsRow };
type Projection = {
  live?: CrossRoomThreadIndexEntry;
  restored?: AllThreadsLocalEvents;
  summary?: IThreadBundledRelationship;
  result: ReturnType<ReturnType<typeof createCheckpointRoomReader>>;
};
type RoomProjections = {
  membersLoaded: boolean;
  readVersion?: number;
  rows: WeakMap<AllThreadsFact, Projection>;
};

const joined = (mx: MatrixClient, room?: Room) =>
  !!room &&
  matchesEnum(room.getMyMembership(), KnownMembership.Join) &&
  mx.getRoom(room.roomId) === room;

const createCheckpointVisit = (engine: SyncEngine | undefined) => ({
  engine,
  dirty: new Set<string>(),
  timer: undefined as ReturnType<typeof setTimeout> | undefined,
  ...createCheckpointWindow(),
  next: undefined as ThreadFactCursor | undefined,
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
  roomsVersion: { metadata, roomReads },
  pinnedByRoom,
  memberVersion = 0,
  searchRoomIds,
}: {
  mx: MatrixClient;
  roomById: ReadonlyMap<string, Room>;
  live: readonly CrossRoomThreadIndexEntry[];
  paused: boolean;
  global?: boolean;
  scrollMemory: ScrollAnchorMemory;
  scopeKey: string;
  roomsVersion: { metadata: number; roomReads?: ReadonlyMap<string, number> };
  pinnedByRoom?: ReadonlyMap<string, readonly string[]>;
  memberVersion?: number;
  searchRoomIds?: ReadonlySet<string>;
}) {
  const providedEngine = useOptionalSyncEngine();
  const engine = global !== undefined && providedEngine?.isStarted?.() ? providedEngine : undefined;
  const sessionId = engine?.sessionId;
  const visit = useMemo(() => {
    const warm = global ? checkpoints.get(mx) : undefined;
    if (
      engine &&
      warm?.engine === engine &&
      warm.locationLease &&
      isCacheStoreWriteLeaseCurrent(warm.locationLease)
    )
      return warm;
    void scopeKey; // Space visits belong to a single scope.
    return createCheckpointVisit(engine);
  }, [mx, engine, global, scopeKey]);
  useLayoutEffect(() => {
    if (sessionId && global) checkpoints.set(mx, visit);
  }, [global, mx, sessionId, visit]);
  const [revision, refresh] = useReducer((n: number) => n + 1, 0);
  const [windowVersion, refreshWindow] = useReducer((n: number) => n + 1, 0);
  // Restore before showing an active cold list. A Space that already showed a list or
  // Columns board can keep using live entries on return.
  const ready =
    paused ||
    !!visit.placement ||
    !visit.locationLease ||
    !isCacheStoreWriteLeaseCurrent(visit.locationLease) ||
    (global === false &&
      live.length > 0 &&
      (scrollMemory.has(scopeKey) || hasRenderedCompactColumns(scrollMemory, scopeKey))) ||
    [...roomById.values()].every((room) => visit.rooms.get(room.roomId)?.room === room);
  const userId = engine ? mx.getSafeUserId() : '';
  const subscribe = useCallback(
    (notify: () => void) =>
      sessionId ? subscribeAllThreadsInvalidation(sessionId, notify) : () => {},
    [sessionId]
  );
  const invalidation = useSyncExternalStore(
    subscribe,
    () => sessionId && getAllThreadsRevision(sessionId)
  );

  // Re-read even on warm reentry: other views may have learned more in our absence.
  const more = useRef<() => Promise<void>>(undefined);
  const loadMore = useCallback(async () => more.current?.(), []);
  const onSearch = useRef<() => void>(undefined);
  useEffect(() => {
    const { engine, locationLease } = visit;
    if (!sessionId || paused || !roomById.size || !engine || !locationLease) return undefined;
    let work = new AbortController();
    const current = () =>
      !work.signal.aborted && engine.isStarted() && isCacheStoreWriteLeaseCurrent(locationLease);
    const read = (
      page?: Map<string, AllThreadsFact[]>,
      anchors: AllThreadsLocation['anchors'] = []
    ) =>
      readCheckpointWindow(
        mx,
        sessionId,
        roomById,
        anchors,
        (id) =>
          page
            ? (page.get(id) ?? [])
            : Array.from(visit.rooms.get(id)?.read().values() ?? [], ({ fact }) => fact),
        { includeOffscreenSignals: !!page, searchRoomIds: visit.searchRooms, signal: work.signal }
      ).catch(() => undefined);
    onSearch.current = () => {
      work.abort();
      work = new AbortController();
      if (!visit.placement || !visit.searchRooms?.size) return;
      const { signal } = work;
      void read().then((events) => {
        if (events && current() && !signal.aborted && storeWindow(visit, events)) refreshWindow();
      });
    };
    const restore = async (after?: ThreadFactCursor) => {
      if (!current()) return;
      const leases = [...roomById.keys()].map((id) => captureAllThreadsWriteLease(sessionId, id));
      const saved = scrollMemory.get(scopeKey);
      const memory = saved?.anchors.length ? checkpointLocation(saved) : undefined;
      const page = await loadAllThreadsCheckpoint(sessionId, [...roomById.keys()], {
        global,
        after,
        limit: after ? THREAD_OVERVIEW_PAGE_SIZE : undefined,
        anchors: after ? undefined : memory?.anchors,
      }).catch((error: unknown) => {
        if (after) throw error;
        return undefined;
      });
      if (!current() || (!page && visit.placement)) return;
      const location = page?.location;
      const window = !after ? (location?.columns ? location : (memory ?? location)) : undefined;
      // Retry only the pending event window, not the catalogue or its paging cursor.
      let events, signal;
      do {
        signal = work.signal;
        // eslint-disable-next-line no-await-in-loop
        events = page && (await read(page.facts, window?.anchors));
        if (!current()) return;
      } while (signal.aborted);
      for (const lease of leases) {
        const { roomId } = lease;
        const room = roomById.get(roomId)!;
        const held = visit.rooms.get(roomId);
        const facts = page?.facts.get(roomId);
        if (held?.room === room && held.current()) held.include(facts ?? [], !after, lease.version);
        else
          visit.rooms.set(
            roomId,
            createAllThreadsRoomSnapshot(room, lease, visit.dirty, facts, global)
          );
      }
      // Empty snapshots still project SDK listings. Without placement they cannot write.
      if (!page) return refreshWindow();
      if (events) storeWindow(visit, events);
      visit.next = global ? undefined : page.next;
      if (!visit.placement) {
        const priority = window
          ? [...new Set(window.anchors.map(({ roomId }) => roomId))]
          : NO_PRIORITY;
        let coldPosition = false;
        if (
          location &&
          window === location &&
          priority.some((id) => visit.rooms.get(id)?.read().size)
        ) {
          if (location.columns)
            coldPosition = seedCompactColumnsPosition(scrollMemory, scopeKey, location.columns);
          else {
            scrollMemory.set(scopeKey, scrollSnapshot(location, roomById));
            coldPosition = location.scrollTop > 0;
          }
        }
        visit.viewport = window;
        visit.placement = { priority, coldPosition };
      }
      refreshWindow();
    };
    const load = (after?: ThreadFactCursor): Promise<void> => {
      more.current = undefined;
      return restore(after).finally(() => {
        const { next } = visit;
        if (next && current()) more.current = () => load(next);
      });
    };
    void load();
    return () => {
      work.abort();
      onSearch.current = undefined;
      more.current = undefined;
    };
  }, [mx, paused, roomById, scopeKey, scrollMemory, sessionId, visit, global]);

  const projections = useMemo(() => {
    void [invalidation, revision, roomById, metadata, pinnedByRoom];
    return new WeakMap<Room, RoomProjections>();
  }, [invalidation, revision, roomById, metadata, pinnedByRoom]);
  const currentProjections = useLatestRef(projections);
  const invalidateRoom = useCallback(
    (room: Room) => {
      currentProjections.current.delete(room);
      refreshWindow();
    },
    [currentProjections]
  );
  const merged = useMemo(() => {
    // Receipts can change read boundaries for an entire room, never a different one.
    void [memberVersion, windowVersion];
    if (!ready || !sessionId) return { entries: ready ? live : [] };
    const entries = new Map<string, CrossRoomThreadIndexEntry>();
    const catalogue: Candidate[] = [];
    type Input = CrossRoomThreadIndexEntry | 'listed' | undefined;
    const byRoom = new Map<string, Map<string, Input>>();
    for (const entry of live) {
      entries.set(entry.key, entry);
      let rows = byRoom.get(entry.roomId);
      if (!rows) byRoom.set(entry.roomId, (rows = new Map()));
      rows.set(entry.threadRootId, entry);
    }
    const roots = new Map<string, LocalThreadSignalEvents>();
    let workflowDeadline = Infinity;
    visit.rooms.forEach((snapshot, roomId) => {
      const { room } = snapshot;
      if (roomById.get(roomId) !== room || !snapshot.current()) return;
      const rows = snapshot.read();
      const inputs = byRoom.get(roomId) ?? new Map<string, Input>();
      // The sidebar index is bounded. A real listing can contain older threads that
      // never get a turn there, including when discovery stops after a partial page.
      if (roomThreadListHasFirstPage(room)) {
        for (const { id } of listedThreadRoots(room, room.getThreads(), new Set(inputs.keys())))
          if (room.getThread(id)?.serverThreadSummary) inputs.set(id, 'listed');
      }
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
      const readVersion = roomReads?.get(roomId);
      let bucket = projections.get(room);
      if (!bucket || bucket.membersLoaded !== membersLoaded || bucket.readVersion !== readVersion) {
        bucket = { membersLoaded, readVersion, rows: new WeakMap() };
        projections.set(room, bucket);
      }
      const cachedRows = bucket.rows;
      let discover: ReturnType<typeof createThreadDiscoveryReader> | undefined;
      let read: ReturnType<typeof createCheckpointRoomReader> | undefined;
      inputs.forEach((input, id) => {
        const listed = input === 'listed';
        const live = listed ? undefined : input;
        const key = live?.key ?? getCrossRoomThreadIndexKey(roomId, id);
        const canDiscover = input && (!global || listed);
        if (canDiscover && snapshot.removed(id)) {
          entries.delete(key);
          return;
        }
        const row = rows.get(id);
        const { local, replies } = row ?? {};
        const thread = room.getThread(id);
        const summary = thread?.serverThreadSummary;
        let fact = row?.fact;
        if (canDiscover && !fact?.indexed) {
          discover ??= createThreadDiscoveryReader(room);
          const root = thread?.rootEvent ?? room.getUnfilteredTimelineSet().findEventById(id);
          const candidate = discover(root, thread);
          const next = candidate && promoteDiscovery(fact, candidate);
          if (next) {
            fact = next;
            catalogue.push({ snapshot, id, row: { fact } });
          }
        }
        // Space adds missing cards only. Even a live stub owns its signals and counts.
        if (live && !global) return;
        let cached = fact && cachedRows.get(fact);
        if (
          !cached ||
          cached.live !== live ||
          cached.restored !== local ||
          cached.summary !== summary
        ) {
          read ??= createCheckpointRoomReader(room, userId, statusMap, snapshot.removed);
          const result = read(fact, live, local, replies);
          cached = { live, restored: local, summary, result };
          const key = result.next?.fact ?? fact;
          if (key) cachedRows.set(key, cached);
        }
        const { entry, local: hydrated, removed, next } = cached.result;
        if (entry) entries.set(key, entry);
        else entries.delete(key);
        if (hydrated) roots.set(key, hydrated);
        if (global && !listed && (removed || next))
          catalogue.push({ snapshot, id, row: removed ? undefined : next });
      });
    });
    return { entries: [...entries.values()], roots, catalogue, workflowDeadline };
  }, [
    global,
    live,
    memberVersion,
    ready,
    projections,
    roomById,
    roomReads,
    sessionId,
    userId,
    visit,
    windowVersion,
  ]);

  useWorkflowDeadline(refresh, paused ? undefined : merged.workflowDeadline);

  useEffect(() => {
    if (!sessionId) return undefined;
    const stopSeen = onSeenThreadRootsChange((id) => {
      const held = visit.rooms.get(id);
      if (held?.read().size) invalidateRoom(held.room);
    });
    const stopEdits = onSyncedEdit((client, edit, targetId) => {
      const roomId = edit.getRoomId();
      if (mx !== client || !roomId || !visit.engine?.isStarted()) return;
      const held = visit.rooms.get(roomId);
      if (!held) return;
      const stale = held.retainEdit(targetId);
      if (!stale) return;
      currentProjections.current.get(held.room)?.rows.delete(stale);
      refreshWindow();
    });
    if (visit.engine?.isStarted()) {
      visit.rooms.forEach((held) => held.retainEdits());
      if (visit.dirty.size) refreshWindow();
    }
    return () => {
      stopSeen();
      stopEdits();
    };
  }, [currentProjections, invalidateRoom, mx, sessionId, visit]);

  const flush = useCallback(() => {
    clearTimeout(visit.timer);
    visit.timer = undefined;
    visit.dirty.forEach((id) => {
      const held = visit.rooms.get(id);
      void held
        ?.save(() => joined(mx, held.room))
        .then((changed) => {
          if (changed) refreshWindow();
        });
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
    if (!sessionId || paused || !ready || !visit.engine?.isStarted()) return;
    if (visit.locationLease && !isCacheStoreWriteLeaseCurrent(visit.locationLease)) {
      // A same-engine clear leaves revoked room leases for the usual replacement below.
      visit.locationLease = captureCacheStoreWriteLease(sessionId, ALL_THREADS_LOCATION_ROOM);
      visit.dirty.clear();
      visit.viewport = undefined;
      visit.placement ??= { priority: NO_PRIORITY, coldPosition: false };
    }
    if (!visit.placement) return;
    // Start the whole discovery batch before a fast close can strand its saved anchors.
    // Keep coalescing edits, receipt changes and subsequent updates as usual.
    let discovered = false;
    for (const { snapshot, id, row } of merged.catalogue ?? []) {
      if (visit.rooms.get(snapshot.room.roomId) === snapshot && snapshot.commit(id, row))
        discovered = true;
    }
    if (discovered) flush();
    else if (visit.dirty.size) visit.timer ??= setTimeout(flush, CHECKPOINT_INTERVAL_MS);
    visit.rooms.forEach((held, id) => {
      if (!held.current())
        visit.rooms.set(
          id,
          createAllThreadsRoomSnapshot(
            held.room,
            captureAllThreadsWriteLease(sessionId, id),
            visit.dirty,
            undefined,
            global
          )
        );
    });
  }, [flush, global, merged, paused, ready, roomById, sessionId, visit]);
  useLayoutEffect(() => {
    if (clearSearchWindow(visit, scrollMemory.get(scopeKey), searchRoomIds)) refreshWindow();
    onSearch.current?.();
  }, [scopeKey, scrollMemory, searchRoomIds, visit]);

  const current = useLatestRef({ paused, roomById });
  const onViewport = useCallback(
    (snapshot: ScrollAnchorSnapshot, departing?: boolean) => {
      const { paused, roomById } = current.current;
      const { anchors, columns } = snapshot;
      if (!engine?.isStarted() || (paused && !departing) || (!anchors.length && !columns)) return;
      void reportCheckpointViewport(visit, mx, engine, roomById, snapshot, departing, global)
        .then((changed) => {
          if (changed) refreshWindow();
        })
        .catch(() => {});
    },
    [current, engine, mx, visit, global]
  );

  return {
    entries: merged.entries,
    hasMore: !!visit.next,
    loadMore,
    ready,
    priority: visit.placement?.priority ?? NO_PRIORITY,
    coldPosition: visit.placement?.coldPosition ?? false,
    restored: !!visit.placement,
    roots: merged.roots,
    onListed: sessionId ? invalidateRoom : undefined,
    onPage: sessionId ? refreshWindow : undefined,
    refresh: sessionId ? refresh : undefined,
    onViewport: sessionId && visit.placement ? onViewport : undefined,
  };
}
