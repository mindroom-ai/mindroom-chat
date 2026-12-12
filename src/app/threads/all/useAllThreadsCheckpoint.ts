import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useReducer,
  useSyncExternalStore,
} from 'react';
import {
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
  captureAllThreadsWriteLease,
  captureCacheStoreWriteLease,
  getAllThreadsRevision,
  isCacheStoreWriteLeaseCurrent,
  loadAllThreadsCheckpoint,
  scrubAllThreadsFact,
  subscribeAllThreadsInvalidation,
  type AllThreadsFact,
} from '../../event-store/cache/eventRepository';
import { useOptionalSyncEngine } from '../../event-store/engine/engineContext';
import type { SyncEngine } from '../../event-store/engine/types';
import { directlyMentions } from '../../event-store/threads/threadInvolvement';
import { getThreadMessagePreviewText } from '../../event-store/threads/threadMessagePreview';
import { getRoomThreadSchedules } from '../../event-store/threads/threadScheduledStatus';
import { arePlainValuesEqual } from '../../lib/arePlainValuesEqual';
import { matchesEnum } from '../../lib/matchesEnum';
import { useLatestRef } from '../../lib/hooks/useLatestRef';
import { subscribeAgentTrust } from '../../matrix/protocol/agentTrustStore';
import { isUnreadableYet } from '../../matrix/decryptionWaits';
import { compareReplacementRevision, isKnownRedactedEventId } from '../../matrix/eventRevision';
import type { ThreadReplyObservation } from '../../matrix/client/threadReplyCounts';
import { roomActiveRuns } from '../../matrix/protocol/activeRunsContract';
import { getSyncedEdit, onSyncedEdit } from '../../matrix/client/syncedEdits';
import { isReadableEdit } from '../../matrix/room';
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
import { seedCompactColumnsPosition } from '../overview/useCompactColumnsBoard';
import { receiptThreadIds } from '../overview/threadOverviewRefreshCounter';
import {
  checkpointFact,
  createCheckpointRoomReader,
  replyEvidence,
} from './allThreadsCheckpointModel';
import {
  checkpointLocation,
  clearSearchWindow,
  hasCheckpointThreadEvidence,
  createCheckpointWindow,
  reportCheckpointViewport,
  readCheckpointWindow,
  scrollSnapshot,
  storeWindow,
} from './allThreadsCheckpointWindow';
import { createAllThreadsRoomSnapshot, type AllThreadsLocalEvents } from './allThreadsRoomSnapshot';

const CHECKPOINT_INTERVAL_MS = 250;
const NO_PRIORITY: readonly string[] = [];

type Observation = {
  live: CrossRoomThreadIndexEntry;
  summary: IThreadBundledRelationship | undefined;
  membersLoaded: boolean;
  replies?: ThreadReplyObservation;
};
const matchesObservation = (
  saved: Observation | undefined,
  live: CrossRoomThreadIndexEntry,
  summary: Observation['summary'],
  membersLoaded: boolean
) => saved?.live === live && saved.summary === summary && saved.membersLoaded === membersLoaded;

type Projection = {
  live?: CrossRoomThreadIndexEntry;
  restored?: AllThreadsLocalEvents;
  summary: Observation['summary'];
  result: ReturnType<ReturnType<typeof createCheckpointRoomReader>>;
};
type RoomProjections = { membersLoaded: boolean; rows: WeakMap<AllThreadsFact, Projection> };

const createCheckpointVisit = (engine: SyncEngine | undefined) => ({
  engine,
  dirty: new Set<string>(),
  timer: undefined as ReturnType<typeof setTimeout> | undefined,
  captured: new WeakMap<AllThreadsFact, Observation>(),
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
    if (engine && warm?.engine === engine) return warm;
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
  const ready = paused || !needsRead || !!visit.placement;
  const userId = mx.getSafeUserId();
  const current = useLatestRef({ paused, roomById, live, userId });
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
      if (!root) return;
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
      );
      return { facts, window, events, warmPosition };
    };
    // Optional storage and hydration can fail; always let the live list start.
    void restore()
      .catch(() => undefined)
      .then((result) => {
        if (signal.aborted || !engine.isStarted()) return;
        const restored = isCacheStoreWriteLeaseCurrent(locationLease) ? result : undefined;
        for (const lease of leases) {
          const { roomId } = lease;
          const room = reading.get(roomId)!;
          const snapshot = createAllThreadsRoomSnapshot(room, lease, restored?.facts?.get(roomId));
          visit.rooms.set(roomId, snapshot);
          snapshot.read().forEach((row) => retainEdit(room, row));
        }
        if (restored) storeWindow(visit, restored.events);
        if (!visit.placement && reading.size) {
          const window = restored?.window;
          const priority = window
            ? [...new Set(window.anchors.map(({ roomId }) => roomId))]
            : NO_PRIORITY;
          let coldPosition = false;
          if (window && priority.some((id) => visit.rooms.get(id)?.read().size)) {
            if (window.columns)
              coldPosition = seedCompactColumnsPosition(scrollMemory, scopeKey, window.columns);
            else if (!restored?.warmPosition) {
              scrollMemory.set(scopeKey, scrollSnapshot(window, roomById));
              coldPosition = window.scrollTop > 0;
            }
          }
          visit.placement = { priority, coldPosition };
        }
        refreshWindow();
      });
    return () => restoreWork.abort();
  }, [mx, paused, retainEdit, roomById, scopeKey, scrollMemory, searchRoomIds, sessionId, visit]);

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
    const entries = new Map(live.map((entry) => [entry.key, entry]));
    const roots = new Map<string, AllThreadsLocalEvents>();
    const removed = new Map<string, boolean>();
    let workflowDeadline = Infinity;
    visit.rooms.forEach((snapshot, roomId) => {
      const { room } = snapshot;
      const rows = snapshot.read();
      if (roomById.get(roomId) !== room || !rows.size) return;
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
      rows.forEach(({ fact, local }, id) => {
        const key = getCrossRoomThreadIndexKey(roomId, id);
        const live = entries.get(key);
        const summary = room.getThread(id)?.serverThreadSummary;
        let cached = cachedRows.get(fact);
        if (
          !cached ||
          cached.live !== live ||
          cached.restored !== local ||
          cached.summary !== summary
        ) {
          read ??= createCheckpointRoomReader(room, userId, statusMap);
          cached = {
            live,
            restored: local,
            summary,
            result: read(fact, live, local, visit.captured.get(fact)?.replies),
          };
          cachedRows.set(fact, cached);
        }
        const { entry, local: hydrated, removed: gone } = cached.result;
        if (entry) entries.set(key, entry);
        else entries.delete(key);
        if (gone) removed.set(key, !entry);
        else if (hydrated) roots.set(key, hydrated);
      });
    });
    return { entries: [...entries.values()], roots, removed, workflowDeadline };
  }, [live, memberVersion, ready, projections, roomById, sessionId, userId, visit, windowVersion]);

  useWorkflowDeadline(refresh, paused ? undefined : merged.workflowDeadline);

  useEffect(() => {
    if (!sessionId) return undefined;
    const refreshRoom = (id: string) => {
      if (visit.rooms.get(id)?.read().size) refresh();
    };
    const stopTrust = subscribeAgentTrust((id) => (id ? refreshRoom(id) : refresh()), mx);
    const stopSeen = onSeenThreadRootsChange(refreshRoom);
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
    const onReceipt = (event: MatrixEvent, room: Room) => {
      if (
        visit.rooms.get(room.roomId)?.read().size &&
        receiptThreadIds(event, userId)?.length !== 0
      )
        refresh();
    };
    const onState = (event: MatrixEvent) => {
      if (matchesEnum(event.getType(), StateEvent.RoomEncryption)) refresh();
    };
    mx.on(RoomEvent.Receipt, onReceipt);
    mx.on(RoomStateEvent.Events, onState);
    return () => {
      stopTrust();
      stopSeen();
      stopEdits();
      mx.removeListener(RoomEvent.Receipt, onReceipt);
      mx.removeListener(RoomStateEvent.Events, onState);
    };
  }, [currentProjections, mx, retainEdit, sessionId, userId, visit]);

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
    const drop = (roomId: string, id: string) => {
      if (visit.rooms.get(roomId)?.read().delete(id)) visit.dirty.add(roomId);
    };
    merged.removed?.forEach((_suppressed, key) => {
      const ids = parseCrossRoomThreadIndexKey(key);
      if (ids) drop(ids.roomId, ids.threadRootId);
    });
    // A new live observation triggers capture; save the facts selected by its projection.
    const { live, userId } = current.current;
    const now = Date.now();
    for (const entry of live) {
      const snapshot = visit.rooms.get(entry.roomId);
      const id = entry.threadRootId;
      if (!snapshot?.current() || !id.startsWith('$') || merged.removed?.get(entry.key)) continue;
      const { room } = snapshot;
      const rows = snapshot.read();
      const row = rows.get(id);
      const previous = row && visit.captured.get(row.fact);
      const summary = room.getThread(id)?.serverThreadSummary;
      const bucket = projections.get(room);
      const membersLoaded = bucket?.membersLoaded ?? room.membersLoaded();
      const indexed = hasCheckpointThreadEvidence(room, id, row?.fact);
      if (
        row?.fact.indexed === indexed && matchesObservation(previous, entry, summary, membersLoaded)
      )
        continue;
      const projection = row && bucket?.rows.get(row.fact)?.result;
      const local = projection?.local;
      const thread = room.getThread(id);
      const evidence = projection?.evidence ?? replyEvidence(thread, entry, row?.fact);
      const captured = checkpointFact(
        room,
        entry,
        indexed,
        row?.fact,
        projection,
        evidence
      );
      const signals =
        (local || thread) &&
        getThreadSignalsReader(mx).read(room, projection?.entry ?? entry, userId, now, local);
      const waitingIds = signals
        ? [signals.pendingQuestion?.eventId, signals.pendingApproval?.eventId]
        : [];
      if (projection?.evidence?.keepPeople) {
        for (const id of row?.fact.waitingIds ?? []) {
          const event = thread?.findEventById(id);
          if (
            (!event || isUnreadableYet(event)) &&
            !local?.waiting?.some((event) => event.getId() === id)
          )
            waitingIds.push(id);
        }
      }
      if (waitingIds.some(Boolean))
        captured.waitingIds = [...new Set(waitingIds.filter((id): id is string => !!id))].slice(
          0,
          2
        );
      let fact = scrubAllThreadsFact(captured, (id) => isKnownRedactedEventId(room, id));
      if (!fact) continue;
      // A displaced event cannot come back as a waiting pointer or a detached preview.
      let retained = row?.local;
      const title = row?.fact.indexed && !indexed ? local?.title : retained?.title;
      if (
        retained &&
        projection?.evidence?.superseded &&
        (retained.reply !== local?.reply ||
          retained.waiting !== local?.waiting ||
          retained.title !== title)
      )
        retained = { ...retained, reply: local?.reply, waiting: local?.waiting, title };
      if (row && arePlainValuesEqual(row.fact, fact)) fact = row.fact;
      rows.set(id, { fact, local: retained });
      visit.captured.set(fact, {
        live: entry,
        summary,
        membersLoaded,
        replies: evidence.observation,
      });
      visit.dirty.add(room.roomId);
    }
    const rooms = [...visit.rooms.values()];
    const count = rooms.reduce((size, snapshot) => size + snapshot.read().size, 0);
    if (count > THREAD_CATALOGUE_LIMIT) {
      const catalogue = rooms.flatMap(({ room, read }) =>
        Array.from(read().values(), ({ fact }) => ({ roomId: room.roomId, fact }))
      );
      catalogue.sort((a, b) => b.fact.activity - a.fact.activity);
      for (const { roomId, fact } of catalogue.slice(THREAD_CATALOGUE_LIMIT)) drop(roomId, fact.id);
    }
    visit.rooms.forEach((held, id) => {
      if (!held.current())
        visit.rooms.set(
          id,
          createAllThreadsRoomSnapshot(held.room, captureAllThreadsWriteLease(sessionId, id))
        );
    });
    if (visit.dirty.size) visit.timer ??= setTimeout(flush, CHECKPOINT_INTERVAL_MS);
  }, [current, flush, merged, mx, paused, projections, ready, roomById, sessionId, visit]);
  useLayoutEffect(() => {
    if (clearSearchWindow(visit, scrollMemory.get(scopeKey), searchRoomIds)) refreshWindow();
  }, [scopeKey, scrollMemory, searchRoomIds, visit]);

  const onViewport = useCallback(
    (snapshot: ScrollAnchorSnapshot, departing?: boolean) => {
      const { paused, roomById } = current.current;
      if (!engine || (paused && !departing)) return;
      void reportCheckpointViewport(visit, mx, engine, roomById, snapshot, departing)
        .then((changed) => {
          if (changed) refreshWindow();
        })
        .catch(() => {});
    },
    [current, engine, mx, visit]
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
    onViewport: sessionId && ready ? onViewport : undefined,
  };
}
