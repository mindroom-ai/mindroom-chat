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
import { seedCompactColumnsPosition } from '../overview/useCompactColumnsBoard';
import { createCheckpointRoomReader } from './allThreadsCheckpointModel';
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

import type { ThreadRecord } from '../../event-store/threads/types';
import type { ThreadHistory, threadRecordInputs } from '../../event-store/threads/threadRecord';
import type { ThreadSummaryInfo } from '../../matrix/protocol/threadSummary';

import { listedThreadRoots } from '../../event-store/threads/compactThreadRootData';
import {
  hasCompleteServerThreadList,
  roomThreadListHasFirstPage,
} from '../../event-store/threads/roomThreadList';
import { THREAD_OVERVIEW_PAGE_SIZE } from '../../event-store/timeline/roomTimelineViewState';
const CHECKPOINT_INTERVAL_MS = 250;
const EMPTY_LIVE: readonly CrossRoomThreadIndexEntry[] = [];
const NO_PRIORITY: readonly string[] = [];

type Candidate = { snapshot: RoomSnapshot; id: string; row?: AllThreadsRow };
type RecordInputs = NonNullable<ReturnType<typeof threadRecordInputs>>;
type Compact = {
  resolutions: ReadonlyMap<string, RecordInputs['threadResolution']>;
  schedules: ReadonlyMap<string, RecordInputs['scheduledStatus']>;
  revisions: ReadonlyMap<string, number>;
  records: ReadonlyMap<string, ThreadRecord>;
  history: ReadonlyMap<string, ThreadHistory>;
  summaries: ReadonlyMap<string, ThreadSummaryInfo>;
};
type Projection = {
  resolution?: RecordInputs['threadResolution'];
  schedule?: RecordInputs['scheduledStatus'];
  threadVersion?: number;
  listed?: boolean;
  live?: CrossRoomThreadIndexEntry;
  record?: ThreadRecord;
  history?: ThreadHistory;
  title?: ThreadSummaryInfo;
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
  live = EMPTY_LIVE,
  compact,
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
  live?: readonly CrossRoomThreadIndexEntry[];
  compact?: Compact;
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
  const compactRoom = compact && roomById.get(scopeKey);
  const engine =
    global !== undefined && providedEngine?.isStarted?.() && (!compact || joined(mx, compactRoom))
      ? providedEngine
      : undefined;
  const compactRoomId = compact && scopeKey;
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
    void scopeKey; // Space and Compact visits belong to a single scope.
    return createCheckpointVisit(engine);
  }, [mx, engine, global, scopeKey]);
  useLayoutEffect(() => {
    if (sessionId && global) checkpoints.set(mx, visit);
  }, [global, mx, sessionId, visit]);
  const [revision, refresh] = useReducer((n: number) => n + 1, 0);
  const [windowVersion, refreshWindow] = useReducer((n: number) => n + 1, 0);
  // A cold active visit restores position first; a passive pane can always show current data.
  const ready =
    paused ||
    !!visit.placement ||
    !visit.locationLease ||
    !isCacheStoreWriteLeaseCurrent(visit.locationLease) ||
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
      const memory = saved?.anchors.length ? checkpointLocation(saved, compactRoomId) : undefined;
      const page = await loadAllThreadsCheckpoint(sessionId, [...roomById.keys()], {
        global,
        after,
        limit: global ? undefined : THREAD_OVERVIEW_PAGE_SIZE,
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
        else visit.rooms.set(roomId, createAllThreadsRoomSnapshot(room, lease, visit.dirty, facts));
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
  }, [mx, paused, roomById, scopeKey, scrollMemory, sessionId, visit, global, compactRoomId]);

  // Completing a server listing can disprove saved roots without any event for those roots.
  const fullyListed = !!engine && !!compactRoom && hasCompleteServerThreadList(compactRoom);
  const projections = useMemo(() => {
    void [invalidation, revision, roomById, metadata, pinnedByRoom, fullyListed];
    return new WeakMap<Room, RoomProjections>();
  }, [invalidation, revision, roomById, metadata, pinnedByRoom, fullyListed]);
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
    if (!ready) return { entries: [] };
    if (!sessionId) return { entries: live };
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
      if (!compact && roomThreadListHasFirstPage(room)) {
        for (const { id } of listedThreadRoots(room, room.getThreads(), new Set(inputs.keys())))
          inputs.set(id, 'listed');
      }
      compact?.records.forEach((_record, id) => inputs.set(id, undefined));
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
      let read: ReturnType<typeof createCheckpointRoomReader> | undefined;
      inputs.forEach((input, id) => {
        const listed = input === 'listed';
        const live = listed ? undefined : input;
        const key = live?.key ?? getCrossRoomThreadIndexKey(roomId, id);
        const row = rows.get(id);
        const { fact, local, replies } = row ?? {};
        const summary = room.getThread(id)?.serverThreadSummary;
        // Saved-only roots have no base record to replace on receipts, tags, pins or schedules.
        const threadVersion = compact?.revisions.get(id);
        const resolution = compact?.resolutions.get(id);
        const schedule = compact?.schedules.get(id);
        const record = compact?.records.get(id);
        const history = compact?.history.get(id);
        const title = compact?.summaries.get(id);
        let cached = fact && cachedRows.get(fact);
        if (
          !cached ||
          cached.live !== live ||
          cached.listed !== listed ||
          cached.threadVersion !== threadVersion ||
          cached.resolution !== resolution ||
          cached.schedule !== schedule ||
          cached.record !== record ||
          cached.history !== history ||
          cached.title !== title ||
          cached.restored !== local ||
          cached.summary !== summary
        ) {
          read ??= createCheckpointRoomReader(room, userId, statusMap, snapshot.removed);
          const result = read(
            fact,
            live,
            local,
            replies,
            compact && { record, history, summary: title },
            listed ? id : undefined
          );
          cached = {
            live,
            listed,
            threadVersion,
            resolution,
            schedule,
            record,
            history,
            title,
            restored: local,
            summary,
            result,
          };
          const key = result.next?.fact ?? fact;
          if (key) cachedRows.set(key, cached);
        }
        const { entry, local: hydrated, removed, next } = cached.result;
        if (entry) entries.set(key, entry);
        else entries.delete(key);
        if (hydrated) roots.set(key, hydrated);
        catalogue.push({ snapshot, id, row: removed ? undefined : (next ?? row) });
      });
    });
    return { entries: [...entries.values()], roots, catalogue, workflowDeadline };
  }, [
    compact,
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
    for (const { snapshot, id, row } of merged.catalogue ?? []) {
      if (visit.rooms.get(snapshot.room.roomId) === snapshot) snapshot.commit(id, row);
    }
    if (visit.dirty.size) visit.timer ??= setTimeout(flush, CHECKPOINT_INTERVAL_MS);
    visit.rooms.forEach((held, id) => {
      if (!held.current())
        visit.rooms.set(
          id,
          createAllThreadsRoomSnapshot(
            held.room,
            captureAllThreadsWriteLease(sessionId, id),
            visit.dirty
          )
        );
    });
  }, [flush, merged, paused, ready, roomById, sessionId, visit]);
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
      void reportCheckpointViewport(
        visit,
        mx,
        engine,
        roomById,
        snapshot,
        departing,
        global,
        compactRoomId
      )
        .then((changed) => {
          if (changed) refreshWindow();
        })
        .catch(() => {});
    },
    [current, engine, mx, visit, global, compactRoomId]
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
