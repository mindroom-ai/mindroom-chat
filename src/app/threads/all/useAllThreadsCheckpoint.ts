import { useStore } from 'jotai';
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import {
  MatrixEvent,
  THREAD_RELATION_TYPE,
  type IThreadBundledRelationship,
  type MatrixClient,
  type Room,
} from 'matrix-js-sdk';
import { startDeepTracePhase } from '../../diagnostics/deepTrace';
import {
  ALL_THREADS_LOCATION_ROOM,
  captureAllThreadsWriteLease,
  captureCacheStoreWriteLease,
  getAllThreadsRevision,
  isAllThreadsWriteLeaseCurrent,
  isCacheStoreWriteLeaseCurrent,
  loadAllThreadsCheckpoint,
  recordAllThreadsRemovals,
  subscribeAllThreadsInvalidation,
  THREAD_RESTORE_LIMIT,
  type ThreadFactCursor,
} from '../../event-store/cache/eventRepository';
import { subscribeHistoryCacheChanges } from '../../event-store/cache/recallRepository';
import {
  isBackgroundInteractionBusy,
  waitForInteractionIdle,
} from '../../navigation/interactionIdle';
import { useOptionalSyncEngine } from '../../event-store/engine/engineContext';
import { useLatestRef } from '../../lib/hooks/useLatestRef';
import { waitForScheduledWork } from '../../lib/waitForScheduledWork';
import { onSyncedEdit } from '../../matrix/client/syncedEdits';
import {
  isReplayingActiveRuns,
  onActiveRunsLive,
  roomActiveRuns,
} from '../../matrix/protocol/activeRunsContract';
import { roomThreadBackgroundJobs } from '../../matrix/protocol/threadBackgroundJobs';
import { parseThreadSnooze } from '../../event-store/threads/threadSnooze';
import { SNOOZED_TAG } from '../../event-store/threads/threadTags';
import { QUIET_AFTER_MS } from '../../event-store/threads/threadWorkflow';
import { makeThreadSidebarPreferencesAtom } from '../cross-room/threadSidebarPreferences';
import { getRoomThreadTagSnapshotMap } from '../tags/threadTagSnapshots';
import { onSeenThreadRootsChange } from '../../matrix/seenThreadRoots';
import type { ScrollAnchorMemory, ScrollAnchorSnapshot } from '../../ui/scrollAnchorMemory';
import {
  getCrossRoomThreadIndexKey,
  type CrossRoomThreadIndexEntry,
  type CrossRoomThreadIndexSnapshot,
} from '../cross-room/crossRoomThreadIndex';
import { getThreadSignalChangeReader } from '../cross-room/threadSignalsReader';
import type { LocalThreadSignalEvents } from '../cross-room/threadSignals';
import { useWorkflowDeadline } from '../cross-room/useWorkflowDeadline';
import { seedCompactColumnsPosition } from '../overview/useCompactColumnsBoard';
import {
  createThreadDiscoveryReader,
  promoteDiscovery,
  savedThreadMatchesListing,
} from './allThreadsCheckpointModel';
import {
  editTargetRoot,
  forgetSpaceVisit,
  joined,
  openCheckpointVisit,
  retainGlobalVisit,
  retainSpaceVisit,
  retainsSpaceVisit,
} from './allThreadsCheckpointVisit';
import {
  checkpointEventIds,
  checkpointLocation,
  keyOf,
  type RoomSnapshot,
  clearSearchWindow,
  reportCheckpointViewport,
  readCheckpointWindow,
  scrollSnapshot,
  storeWindow,
} from './allThreadsCheckpointWindow';
import { createAllThreadsRoomSnapshot, type AllThreadsRow } from './allThreadsRoomSnapshot';
import type { StandaloneRoomEntries } from './standaloneThreadEntries';

import { listedThreadRoots } from '../../event-store/threads/compactThreadRootData';
import {
  cameFromOlderThreadList,
  loadRoomThreads,
  readOlderThreads,
  roomThreadListHasFirstPage,
} from '../../event-store/threads/roomThreadList';
import { THREAD_OVERVIEW_PAGE_SIZE } from '../../event-store/timeline/roomTimelineViewState';
const CHECKPOINT_INTERVAL_MS = 250;
const NO_PRIORITY: readonly string[] = [];

type Candidate = { snapshot: RoomSnapshot; id: string; row?: AllThreadsRow };

/**
 * Fix or revert: #1921 sped up filtered All threads opening by searching up to four encrypted rooms at a time.
 * It also added targeted rereads when cached events change, and fences confirmed redactions before the cache scrub.
 * In the benchmark with 120 encrypted rooms and filters on, median time to first cards only fell from 7.7 s to 5.7 s.
 * Review found several regressions in delete handling.
 * If this code causes another bug, prefer reverting #1921 (dadb978520) over patching it again.
 * When reverting, keep the `event.status` check in `handleRedactionLive`, the reaction cleanup above it, and their tests.
 * That part fixed an older bug: a delete that was still sending, or had failed, already erased the saved copy.
 */
export function useAllThreadsCheckpoint({
  mx,
  roomById,
  live,
  liveSource,
  paused,
  global,
  space,
  showLiveWhileRestoring = false,
  skipSavedThreads = false,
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
  liveSource?: {
    index: CrossRoomThreadIndexSnapshot;
    standalone: ReadonlyMap<string, StandaloneRoomEntries>;
  };
  paused: boolean;
  global?: boolean;
  space?: Room;
  showLiveWhileRestoring?: boolean;
  skipSavedThreads?: boolean;
  scrollMemory: ScrollAnchorMemory;
  scopeKey: string;
  roomsVersion: { metadata: number; roomReads?: ReadonlyMap<string, number> };
  pinnedByRoom?: ReadonlyMap<string, readonly string[]>;
  memberVersion?: number;
  searchRoomIds?: ReadonlySet<string>;
}) {
  const store = useStore();
  const providedEngine = useOptionalSyncEngine();
  const engine = global !== undefined && providedEngine?.isStarted?.() ? providedEngine : undefined;
  const sessionId = engine?.sessionId;
  const latest = useLatestRef({ paused, roomById, searchRoomIds });
  const opened = useMemo(() => {
    void scopeKey; // Changing scope starts a new mounted visit.
    const { roomById, searchRoomIds } = latest.current;
    let finishRestore = () => {};
    const firstRestore = new Promise<void>((resolve) => {
      finishRestore = resolve;
    });
    return {
      visit: openCheckpointVisit(mx, engine, global, space, roomById, searchRoomIds),
      reads: new WeakMap<Room, Map<string, string[]>>(),
      wake: undefined as (() => void) | undefined,
      loading: false,
      firstRestore,
      finishRestore,
    };
  }, [engine, global, latest, mx, scopeKey, space]);
  const { visit } = opened;
  useLayoutEffect(() => {
    if (sessionId && global) retainGlobalVisit(mx, visit);
  }, [global, mx, sessionId, visit]);
  const [windowVersion, refreshWindow] = useReducer((n: number) => n + 1, 0);
  const [olderVersion, retryOlder] = useReducer((n: number) => n + 1, 0);
  // The first read belongs to this opening, not to the retained catalogue.
  const [firstRead, finishFirstRead] = useState<typeof opened>();
  const readOlder = useCallback(
    async (room: Room, signal: AbortSignal, cutoff?: number) => {
      void olderVersion;
      if (signal.aborted) return;
      if (sessionId && !visit.placement) {
        const restored = await waitForScheduledWork(signal, (run) => {
          void opened.firstRestore.then(run);
          return () => {};
        });
        if (!restored || signal.aborted) return;
      }
      const held = visit.rooms.get(room.roomId);
      if (
        !visit.placement ||
        held?.room !== room ||
        !held.current() ||
        room.hasEncryptionStateEvent() ||
        !held.read().size
      ) {
        await loadRoomThreads(room, refreshWindow, signal, { resume: true, cutoff });
        return;
      }
      const discover = createThreadDiscoveryReader(room);
      const sidebar = makeThreadSidebarPreferencesAtom(room.myUserId);
      // Live threads and Activity read the SDK index, not the saved rows.
      const needsLiveIndex = (id: string) => {
        const snooze = parseThreadSnooze(
          getRoomThreadTagSnapshotMap(room).get(id)?.content.tags?.[SNOOZED_TAG]
        );
        return (
          store
            .get(sidebar)
            .pinnedThreadKeys.includes(getCrossRoomThreadIndexKey(room.roomId, id)) ||
          roomActiveRuns(room).threads.has(id) ||
          roomThreadBackgroundJobs(room).has(id) ||
          (snooze && snooze.untilTs > Date.now() - QUIET_AFTER_MS)
        );
      };
      try {
        await readOlderThreads(room, {
          scope: held.fence,
          signal,
          cutoff,
          onLoaded: refreshWindow,
          isSaved: (raw) => {
            const id = raw.event_id;
            if (!id) return false;
            const saved = held.read().get(id)?.fact;
            if (
              !saved ||
              needsLiveIndex(id) ||
              visit.viewport?.anchors.some(
                ({ roomId, rootId }) => roomId === room.roomId && rootId === id
              )
            )
              return false;
            const event = new MatrixEvent({ ...raw, room_id: room.roomId });
            const summary = event.getServerAggregatedRelation<IThreadBundledRelationship>(
              THREAD_RELATION_TYPE.name
            );
            return savedThreadMatchesListing(saved, discover(event, null, summary));
          },
        });
      } finally {
        if (!signal.aborted) refreshWindow();
      }
    },
    [olderVersion, opened, sessionId, store, visit]
  );
  const ready =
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
    () => sessionId && getAllThreadsRevision(sessionId, roomById.keys())
  );
  // Some checkpoint rows never appear in the bounded live index and get no wakeup from it.
  const replayingActiveRuns = useSyncExternalStore(
    useCallback((notify) => onActiveRunsLive(mx, notify), [mx]),
    () => isReplayingActiveRuns(mx)
  );

  useEffect(() => {
    if (!sessionId) return;
    const { reads } = opened;
    const life = new AbortController();
    const { signal } = life;
    const pending = new Map<Room, Set<string>>();
    let running = false;
    const read = readCheckpointWindow.bind(undefined, mx, sessionId);
    const canDrain = () => !opened.loading && !latest.current.paused && !signal.aborted;
    const drain = async () => {
      if (running || !visit.placement || !engine?.isStarted() || !canDrain()) return;
      running = true;
      for (const [room, roots] of pending) {
        // eslint-disable-next-line no-await-in-loop
        await waitForInteractionIdle(signal, isBackgroundInteractionBusy);
        if (!canDrain()) break;
        pending.delete(room);
        const { roomId } = room;
        const held = visit.rooms.get(roomId);
        if (held?.room !== room) continue;
        const anchors = () =>
          room.hasEncryptionStateEvent() && latest.current.searchRoomIds?.has(roomId)
            ? Array.from(roots, (rootId) => ({ roomId, rootId }))
            : (visit.viewport?.anchors ?? []);
        const rows = held.read();
        const facts = () => [...roots].flatMap((id) => rows.get(id)?.fact ?? []);
        const rooms = new Map([[roomId, room]]);
        // eslint-disable-next-line no-await-in-loop
        const result = await read(rooms, anchors(), facts, { signal, reads }).catch(
          () => undefined
        );
        if (signal.aborted || !result || visit.rooms.get(roomId) !== held) continue;
        const visible = new Set(anchors().map(keyOf));
        for (const [key, { waiting }] of result.events)
          if (!visible.has(key)) result.events.set(key, { waiting });
        if (storeWindow(visit, result.events)) refreshWindow();
      }
      running = false;
    };
    opened.wake = () => void drain();
    const stop = subscribeHistoryCacheChanges(sessionId, ({ roomId, ids, removed }) => {
      const room = latest.current.roomById.get(roomId);
      const seen = room && reads.get(room);
      if (!room || !seen) return;
      const changed = new Set([...(ids ?? []), ...(removed ?? [])]);
      const queue = pending.get(room) ?? new Set<string>();
      const rows = visit.rooms.get(roomId)?.read();
      const matches = (id: string) => changed.has(id);
      for (const [root, pointers] of seen) {
        const fact = rows?.get(root)?.fact;
        if (pointers.some(matches) || (fact && checkpointEventIds(fact).some(matches)))
          queue.add(root);
      }
      if (!queue.size) return;
      if (removed?.length)
        recordAllThreadsRemovals(captureCacheStoreWriteLease(sessionId, roomId), new Set(removed));
      pending.set(room, queue);
      void drain();
    });
    const stopSeen = onSeenThreadRootsChange((id) => {
      if (visit.rooms.has(id)) refreshWindow();
    });
    const stopEdits = onSyncedEdit(
      (client, edit, targetId) => {
        const roomId = edit.getRoomId();
        if (mx !== client || !roomId || !visit.engine?.isStarted()) return;
        const held = visit.rooms.get(roomId);
        if (!held) return;
        const stale = held.retainEdit(targetId);
        if (!stale) return;
        visit.projections.invalidateFact(held, stale);
        refreshWindow();
      },
      global
        ? undefined
        : (room, targetId) =>
            mx === room.client ? editTargetRoot(room, targetId, visit) : undefined
    );
    if (visit.engine?.isStarted()) {
      visit.rooms.forEach((held) => held.retainEdits());
      if (visit.dirty.size) refreshWindow();
    }
    return () => {
      stop();
      stopSeen();
      stopEdits();
      life.abort();
    };
  }, [engine, global, latest, mx, opened, sessionId, visit]);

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
    const read = readCheckpointWindow.bind(undefined, mx, sessionId, roomById);
    const options = () => ({
      reads: opened.reads,
      searchRoomIds: visit.searchRooms,
      signal: work.signal,
    });
    onSearch.current = () => {
      work.abort();
      work = new AbortController();
      if (!visit.placement || !visit.searchRooms?.size) return;
      const { signal } = work;
      const owners = new Map<string, RoomSnapshot>();
      const retainedFacts = (id: string) => {
        const held = visit.rooms.get(id);
        if (!held) return [];
        owners.set(id, held);
        return Array.from(held.read().values(), ({ fact }) => fact);
      };
      const owns = (held: RoomSnapshot) => owners.get(held.room.roomId) === held && held.current();
      const retainedRows = (room: Room) => {
        const held = visit.rooms.get(room.roomId);
        return held?.room === room && current() && owns(held) ? held.read() : undefined;
      };
      void read([], retainedFacts, {
        ...options(),
        includeOffscreenSignals: false,
        retainedRows: global ? retainedRows : undefined,
      })
        .then(({ events, searched }) => {
          if (!current() || signal.aborted) return;
          searched?.forEach((id) => {
            const held = visit.rooms.get(id);
            if (!held || !owns(held)) searched.delete(id);
          });
          visit.completedSearchRooms = searched;
          if (storeWindow(visit, events, owns)) refreshWindow();
        })
        .catch(() => {});
    };
    const restore = async (after?: ThreadFactCursor) => {
      if (!current()) return;
      const leases = [...roomById.keys()].map((id) => captureAllThreadsWriteLease(sessionId, id));
      const saved = scrollMemory.get(scopeKey);
      const memory = saved?.anchors.length ? checkpointLocation(saved) : undefined;
      const finishRestore = global ? startDeepTracePhase('allThreads.restore') : undefined;
      const catalogueStartedAt = finishRestore ? performance.now() : 0;
      const page = await loadAllThreadsCheckpoint(sessionId, [...roomById.keys()], {
        global,
        after,
        limit: after
          ? THREAD_OVERVIEW_PAGE_SIZE
          : skipSavedThreads && (!global || !visit.placement)
            ? THREAD_RESTORE_LIMIT
            : undefined,
        anchors: after ? undefined : memory?.anchors,
      }).catch((error: unknown) => {
        if (after) throw error;
        return undefined;
      });
      if (!current() || (!page && visit.placement)) return;
      const location = page?.location;
      const window = !after ? (location?.columns ? location : (memory ?? location)) : undefined;
      const windowStartedAt = finishRestore ? performance.now() : 0;
      // Retry only the pending event window, not the catalogue or its paging cursor.
      let hydrated, signal;
      do {
        signal = work.signal;
        // eslint-disable-next-line no-await-in-loop
        hydrated =
          page &&
          (await read(window?.anchors ?? [], (id) => page.facts.get(id) ?? [], options()).catch(
            () => undefined
          ));
        if (!current()) return;
      } while (signal.aborted);
      finishRestore?.({
        catalogue_ms: Math.round(windowStartedAt - catalogueStartedAt),
        window_ms: Math.round(performance.now() - windowStartedAt),
      });
      const first = !visit.placement;
      const mode = after ? 'append' : retainsSpaceVisit(mx, visit) ? 'replace' : 'refresh';
      const revoked = new Set<string>();
      for (const lease of leases) {
        const { roomId } = lease;
        const room = roomById.get(roomId)!;
        const held = visit.rooms.get(roomId);
        const facts = page?.facts.get(roomId);
        const valid = isAllThreadsWriteLeaseCurrent(lease);
        if (!valid) revoked.add(roomId);
        if (held?.room === room && held.current()) {
          if (valid) held.include(facts ?? [], mode, lease.version);
        } else {
          if (held && skipSavedThreads) retryOlder();
          visit.rooms.set(
            roomId,
            createAllThreadsRoomSnapshot(
              room,
              lease,
              visit.dirty,
              valid ? facts : undefined,
              global
            )
          );
        }
      }
      // Empty snapshots still project SDK listings. Without placement they cannot write.
      if (!page) return refreshWindow();
      const complete = !!hydrated && !revoked.size;
      if (!after) visit.completedSearchRooms = complete ? hydrated?.searched : undefined;
      // A live update may have repopulated a room after its restored copies lost their lease.
      if (hydrated) storeWindow(visit, hydrated.events, ({ room }) => !revoked.has(room.roomId));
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
      if (space) {
        // Keep continuation pages in the mounted list, not in the warm slot.
        if (after) forgetSpaceVisit(mx, space, visit);
        else if (first && complete) retainSpaceVisit(mx, space, visit, roomById);
      }
      refreshWindow();
    };
    const load = (after?: ThreadFactCursor): Promise<void> => {
      more.current = undefined;
      opened.loading = true;
      return restore(after).finally(() => {
        if (!after && !work.signal.aborted) {
          if (space) finishFirstRead(opened);
          opened.finishRestore();
        }
        if (!current()) return;
        opened.loading = false;
        opened.wake?.();
        if (visit.next) more.current = () => load(visit.next);
      });
    };
    void load();
    return () => {
      work.abort();
      onSearch.current = undefined;
      more.current = undefined;
    };
  }, [
    mx,
    opened,
    paused,
    roomById,
    scopeKey,
    scrollMemory,
    sessionId,
    visit,
    global,
    space,
    skipSavedThreads,
  ]);

  const invalidateRoom = useCallback(
    (room: Room) => {
      const held = visit.rooms.get(room.roomId);
      if (held?.room === room) visit.projections.invalidateRoom(held);
      refreshWindow();
    },
    [visit]
  );
  const published = useRef<{
    visit: typeof visit;
    fullInputs: readonly unknown[];
    live: typeof live;
    indexEntries: CrossRoomThreadIndexSnapshot['entries'] | undefined;
    roomReads: typeof roomReads;
    entries: readonly CrossRoomThreadIndexEntry[];
    roots: ReadonlyMap<string, LocalThreadSignalEvents> | undefined;
  }>(undefined);
  const indexEntries = liveSource?.index.entries;
  const indexChange = liveSource?.index.change;
  const standalone = liveSource?.standalone;
  const merged = useMemo(() => {
    const fullInputs = [
      global,
      invalidation,
      memberVersion,
      metadata,
      mx,
      paused,
      pinnedByRoom,
      ready,
      replayingActiveRuns,
      roomById,
      sessionId,
      showLiveWhileRestoring,
      standalone,
      userId,
      windowVersion,
    ];
    const previous = published.current?.visit === visit ? published.current : undefined;
    const liveChanged = live !== previous?.live;
    const indexRooms =
      indexChange &&
      indexChange.to === indexEntries &&
      previous?.indexEntries &&
      indexChange.from.deref() === previous.indexEntries
        ? indexChange.roomIds
        : undefined;
    // An index batch can accompany or follow a receipt. Only trust its scope if no
    // publication was skipped and no other input called for checking mutable SDK evidence.
    const scoped =
      global &&
      !paused &&
      previous &&
      (liveChanged ? !!indexRooms : roomReads !== previous.roomReads) &&
      fullInputs.every((input, i) => Object.is(input, previous.fullInputs[i]));
    const publication = { visit, fullInputs, live, indexEntries, roomReads };
    if (!ready || !sessionId)
      return {
        ...publication,
        entries: ready || paused || showLiveWhileRestoring ? live : [],
        roots: undefined,
        catalogue: undefined,
        signalVersions: undefined,
        workflowDeadline: undefined,
      };
    const now = Date.now();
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
    const signalVersions = new Map<string, number>();
    const signalVersion = getThreadSignalChangeReader(mx);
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
      signalVersions.set(roomId, signalVersion(roomId));
      const project = visit.projections.forRoom(
        snapshot,
        userId,
        now,
        !scoped ||
          (liveChanged && !!indexRooms?.has(roomId)) ||
          roomReads?.get(roomId) !== previous.roomReads?.get(roomId)
      );
      workflowDeadline = Math.min(workflowDeadline, project.deadline);
      let discover: ReturnType<typeof createThreadDiscoveryReader> | undefined;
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
        let fact = row?.fact;
        const thread = canDiscover && !fact?.indexed ? room.getThread(id) : null;
        // Once known, only a listing with replies can promote a standalone message.
        if (canDiscover && !fact?.indexed && (!fact || thread?.serverThreadSummary?.count)) {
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
        const { entry, local: hydrated, removed, next } = project.read(id, fact, live, row);
        if (entry) entries.set(key, entry);
        else entries.delete(key);
        if (hydrated) roots.set(key, hydrated);
        if (
          (next && (global || !listed || !cameFromOlderThreadList(room.getThread(id)))) ||
          (removed && global && !listed)
        )
          catalogue.push({ snapshot, id, row: removed ? undefined : next });
      });
    });
    const ordered = [...entries.values()];
    const before = previous?.entries;
    const beforeRoots = previous?.roots;
    return {
      ...publication,
      catalogue,
      workflowDeadline,
      signalVersions,
      entries:
        before?.length === ordered.length && ordered.every((entry, i) => entry === before[i])
          ? before
          : ordered,
      // Do not compare MatrixEvents by value: a new hydrated copy or revision is evidence.
      roots:
        beforeRoots?.size === roots.size &&
        [...roots].every(([key, value]) => beforeRoots.get(key) === value)
          ? beforeRoots
          : roots,
    };
  }, [
    global,
    indexChange,
    indexEntries,
    invalidation,
    live,
    memberVersion,
    metadata,
    mx,
    paused,
    pinnedByRoom,
    ready,
    replayingActiveRuns,
    roomById,
    roomReads,
    sessionId,
    showLiveWhileRestoring,
    standalone,
    userId,
    visit,
    windowVersion,
  ]);

  useWorkflowDeadline(refreshWindow, paused ? undefined : merged.workflowDeadline);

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
    published.current = merged;
    // Replacing revoked snapshots in a mounted visit cannot make it warm again.
    if (space) forgetSpaceVisit(mx, space, visit, roomById);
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
      if (!held.current()) {
        if (skipSavedThreads) retryOlder();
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
      }
    });
  }, [
    flush,
    global,
    merged,
    mx,
    paused,
    ready,
    roomById,
    sessionId,
    space,
    visit,
    skipSavedThreads,
  ]);
  useLayoutEffect(() => {
    if (clearSearchWindow(visit, scrollMemory.get(scopeKey), searchRoomIds)) refreshWindow();
    onSearch.current?.();
  }, [scopeKey, scrollMemory, searchRoomIds, visit]);

  const onViewport = useCallback(
    (snapshot: ScrollAnchorSnapshot, departing?: boolean) => {
      const { paused, roomById } = latest.current;
      if ((paused && !departing) || (!snapshot.anchors.length && !snapshot.columns)) return;
      void reportCheckpointViewport(visit, mx, roomById, snapshot, departing, global, opened.reads)
        .then((changed) => {
          if (changed) refreshWindow();
        })
        .catch(() => {});
    },
    [latest, mx, opened, visit, global]
  );

  return {
    entries: merged.entries,
    hasMore: !!visit.next,
    loadMore,
    ready,
    priority: visit.placement?.priority ?? NO_PRIORITY,
    coldPosition: visit.placement?.coldPosition ?? false,
    restored: !!visit.placement,
    firstReadPending:
      !!(space && visit.locationLease && roomById.size) && !paused && firstRead !== opened,
    roots: merged.roots,
    signalVersions: merged.signalVersions,
    onListed: sessionId ? invalidateRoom : undefined,
    refresh: sessionId ? refreshWindow : undefined,
    readOlder: skipSavedThreads ? readOlder : undefined,
    onViewport: sessionId && visit.placement ? onViewport : undefined,
  };
}
