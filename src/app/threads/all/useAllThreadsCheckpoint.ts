import { useCallback, useEffect, useLayoutEffect, useMemo, useReducer } from 'react';
import {
  type IEvent,
  MatrixEventEvent,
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
import { StateEvent } from '../../matrix/types/room';
import { onSeenThreadRootsChange } from '../../matrix/seenThreadRoots';
import type { ScrollAnchorMemory, ScrollAnchorSnapshot } from '../../ui/scrollAnchorMemory';
import {
  getCrossRoomThreadIndexKey,
  type CrossRoomThreadIndexEntry,
} from '../cross-room/crossRoomThreadIndex';
import { useWorkflowDeadline } from '../cross-room/useWorkflowDeadline';
import { persistThreadListRoot } from '../overview/threadRootPersistence';
import { seedCompactColumnsPosition } from '../overview/useCompactColumnsBoard';
import { receiptThreadIds } from '../overview/threadOverviewRefreshCounter';
import { checkpointFact, createCheckpointRoomReader } from './allThreadsCheckpointModel';
import {
  checkpointLocation,
  readCheckpointWindow,
  scrollSnapshot,
  type CheckpointEvents,
} from './allThreadsCheckpointWindow';

const CHECKPOINT_INTERVAL_MS = 250;
const NO_PRIORITY: readonly string[] = [];

const createCheckpointVisit = () => ({
  loaded: new Set<Room>(),
  restored: false,
  coldPosition: false,
  cleared: new Set<string>(),
  held: new Map<string, Map<string, AllThreadsFact>>(),
  removed: new Map<string, Set<string>>(),
  roots: new Map<string, CheckpointEvents>(),
  rootRequests: new Set<string>(),
  saved: new Map<string, string>(),
  location: undefined as AllThreadsLocation | undefined,
  pendingFacts: undefined as ReturnType<typeof setTimeout> | undefined,
  pendingLocation: undefined as ReturnType<typeof setTimeout> | undefined,
  lastLocation: '',
  priority: NO_PRIORITY,
});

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
    void [mx, sessionId];
    return createCheckpointVisit();
  }, [mx, sessionId]);
  const [revision, refresh] = useReducer((n: number) => n + 1, 0);
  const needsRead = !!sessionId && [...roomById.values()].some((room) => !visit.loaded.has(room));
  const ready = !needsRead || visit.restored;
  const userId = mx.getSafeUserId();
  const current = useLatestRef({ roomById, paused, ready });

  useEffect(() => {
    if (!sessionId || paused || !needsRead) return undefined;
    const waiting = [...roomById.values()].filter((room) => !visit.loaded.has(room));
    let cancelled = false;
    const load = async () => {
      const { facts, location } = await loadAllThreadsCheckpoint(
        sessionId,
        waiting.map(({ roomId }) => roomId)
      );
      if (cancelled) return;
      const memory = scrollMemory.get(scopeKey);
      const saved = memory?.anchors.length ? memory : undefined;
      const window = saved && !location?.columns ? checkpointLocation(saved) : location;
      const roots =
        window &&
        (await readCheckpointWindow(mx, sessionId, roomById, window.anchors, (id, root) =>
          facts.get(id)?.find((fact) => fact.id === root)
        ));
      if (cancelled) return;
      waiting.forEach((room) => {
        visit.loaded.add(room);
        if (visit.cleared.has(room.roomId)) return;
        const stored = facts.get(room.roomId);
        if (stored?.length)
          visit.held.set(room.roomId, new Map(stored.map((fact) => [fact.id, fact])));
      });
      if (window && !visit.location) {
        visit.location = window;
        visit.priority = [...new Set(window.anchors.map(({ roomId }) => roomId))];
        if (window.anchors.some(({ roomId }) => visit.held.has(roomId))) {
          if (window.columns) {
            visit.coldPosition = seedCompactColumnsPosition(scrollMemory, scopeKey, window.columns);
          } else if (!saved) {
            scrollMemory.set(scopeKey, scrollSnapshot(window, roomById));
            visit.coldPosition = window.scrollTop > 0;
          }
        }
      }
      roots?.forEach((events, key) => {
        if (!visit.cleared.has(events.root.getRoomId() ?? '')) visit.roots.set(key, events);
      });
      visit.restored = true;
      refresh();
    };
    void load();
    return () => {
      cancelled = true;
    };
  }, [mx, needsRead, paused, roomById, scopeKey, scrollMemory, sessionId, visit]);

  // No checkpoint entries enter the shared index. Reconcile the full unfiltered catalogue once,
  // before the existing trigger, ignore, filter, grouping and sort owners see it.
  const merged = useMemo(() => {
    void [revision, roomsVersion];
    if (!sessionId || !ready || !visit.held.size)
      return { entries: sessionId && !ready ? [] : live };
    const entries = new Map(live.map((entry) => [entry.key, entry]));
    const retire: [string, string][] = [];
    const keep = new Map<string, AllThreadsFact>();
    let scheduleDeadline = Infinity;
    visit.held.forEach((facts, roomId) => {
      const room = roomById.get(roomId);
      if (!room || !facts.size) return;
      const { statusMap, nextExpiryTs } = getRoomThreadSchedules(room);
      scheduleDeadline = Math.min(scheduleDeadline, nextExpiryTs ?? Infinity);
      const read = createCheckpointRoomReader(room, userId, statusMap);
      const removed = visit.removed.get(roomId);
      facts.forEach((fact) => {
        const key = getCrossRoomThreadIndexKey(roomId, fact.id);
        const { entry, retire: consumed } = read(
          fact,
          entries.get(key),
          visit.roots.get(key),
          removed
        );
        if (entry) entries.set(key, entry);
        else entries.delete(key);
        if (consumed) retire.push([roomId, fact.id]);
        else keep.set(key, fact);
      });
    });
    return { entries: [...entries.values()], retire, keep, scheduleDeadline };
  }, [live, ready, revision, roomById, roomsVersion, sessionId, userId, visit]);

  useWorkflowDeadline(refresh, paused ? undefined : merged.scheduleDeadline);

  useLayoutEffect(() => {
    merged.retire?.forEach(([roomId, id]) => visit.held.get(roomId)?.delete(id));
  }, [merged, visit]);

  useEffect(() => {
    if (!sessionId) return undefined;
    const stop = subscribeCacheStoreRevocation(sessionId, (roomId) => {
      const rooms = roomId ? [roomId] : [...current.current.roomById.keys()];
      rooms.forEach((id) => {
        visit.cleared.add(id);
        visit.held.delete(id);
      });
      visit.roots.forEach(({ root }, key) => {
        if (!roomId || root.getRoomId() === roomId) visit.roots.delete(key);
      });
      refresh();
    });
    const stopSeen = onSeenThreadRootsChange((roomId) => {
      if (visit.held.has(roomId)) refresh();
    });
    const onRedaction = (event: MatrixEvent, room: Room | undefined) => {
      if (!room || !current.current.roomById.has(room.roomId)) return;
      const ids = collectExplicitRedactedEventIds([event.event]);
      const removed = visit.removed.get(room.roomId) ?? new Set<string>();
      ids.forEach((id) => removed.add(id));
      visit.removed.set(room.roomId, removed);
      visit.roots.forEach(({ root }, key) => {
        if (root.getRoomId() === room.roomId) visit.roots.delete(key);
      });
      refresh();
    };
    const onReceipt = (event: MatrixEvent, room: Room) => {
      if (visit.held.has(room.roomId) && receiptThreadIds(event, userId)?.length !== 0) refresh();
    };
    const onState = (event: MatrixEvent) => {
      if (event.getType() === (StateEvent.RoomEncryption as string)) refresh();
    };
    const onDecrypted = (event: MatrixEvent) => {
      if (
        [...visit.roots.values()].some(
          ({ root, reply, title }) => root === event || reply === event || title === event
        )
      )
        refresh();
    };
    mx.on(RoomEvent.Redaction, onRedaction);
    mx.on(RoomEvent.Receipt, onReceipt);
    mx.on(RoomStateEvent.Events, onState);
    mx.on(MatrixEventEvent.Decrypted, onDecrypted);
    return () => {
      stop();
      stopSeen();
      mx.removeListener(RoomEvent.Redaction, onRedaction);
      mx.removeListener(RoomEvent.Receipt, onReceipt);
      mx.removeListener(RoomStateEvent.Events, onState);
      mx.removeListener(MatrixEventEvent.Decrypted, onDecrypted);
    };
  }, [current, mx, sessionId, userId, visit]);

  const latest = useLatestRef({ ...merged, indexed });
  useEffect(() => {
    if (!sessionId || paused || !ready) return;
    // Don't debounce a burst indefinitely (paging and streams keep producing new frames).
    visit.pendingFacts ??= setTimeout(() => {
      visit.pendingFacts = undefined;
      if (current.current.paused) return;
      const frame = latest.current;
      const groups = new Map<string, AllThreadsFact[]>();
      const entries =
        frame.entries.length > THREAD_CATALOGUE_LIMIT
          ? [...frame.entries]
              .sort((a, b) => b.lastActivityTs - a.lastActivityTs)
              .slice(0, THREAD_CATALOGUE_LIMIT)
          : frame.entries;
      for (const entry of entries) {
        const room = current.current.roomById.get(entry.roomId);
        if (!room || visit.cleared.has(entry.roomId) || !entry.threadRootId.startsWith('$'))
          continue;
        const cached = frame.keep?.get(entry.key);
        const fact = checkpointFact(
          room,
          entry,
          frame.indexed.has(entry.key) || cached?.indexed === true,
          cached
        );
        const removed = visit.removed.get(room.roomId);
        if (
          (removed && allThreadsFactReferences(fact, removed)) ||
          fact.presentation?.sources.some((id) => isKnownRedactedEventId(room, id))
        )
          continue;
        const group = groups.get(room.roomId) ?? [];
        group.push(fact);
        groups.set(room.roomId, group);
      }
      current.current.roomById.forEach((room, id) => {
        if (visit.cleared.has(id) || !visit.loaded.has(room)) return;
        const facts = groups.get(id) ?? [];
        if (!facts.length && !visit.saved.has(id) && !visit.held.has(id)) return;
        const value = JSON.stringify(facts);
        if (visit.saved.get(id) === value) return;
        visit.saved.set(id, value);
        const lease = captureAllThreadsWriteLease(sessionId, id);
        const removed = visit.removed.get(id)?.size;
        void saveAllThreadsFacts(
          lease,
          facts,
          () => mx.getRoom(id) === room && visit.removed.get(id)?.size === removed
        ).then((saved) => {
          if (!saved && visit.saved.get(id) === value) visit.saved.delete(id);
        });
      });
    }, CHECKPOINT_INTERVAL_MS);
  }, [current, latest, merged, mx, paused, ready, sessionId, visit]);

  useEffect(
    () => () => {
      clearTimeout(visit.pendingFacts);
      // Activity disconnects effects but keeps the visit: allow the next reveal to write again.
      visit.pendingFacts = undefined;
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
      const value = JSON.stringify(location);
      if (visit.lastLocation !== value) {
        visit.lastLocation = value;
        visit.location = location;
        const lease = captureCacheStoreWriteLease(sessionId, ALL_THREADS_LOCATION_ROOM);
        visit.pendingLocation ??= setTimeout(() => {
          visit.pendingLocation = undefined;
          if (visit.location) void saveAllThreadsLocation(lease, visit.location);
        }, CHECKPOINT_INTERVAL_MS);
      }
      const { roomById: rooms } = current.current;
      const readers = new Map<Room, (raw: IEvent) => MatrixEvent>();
      const missing = location.anchors.filter(({ roomId, rootId }) => {
        const room = rooms.get(roomId);
        if (!room || visit.cleared.has(roomId)) return false;
        const root = getThreadRootCandidate(room, rootId);
        if (root) {
          if (
            !engine ||
            root.isRedacted() ||
            root.isSending() ||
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
        const key = getCrossRoomThreadIndexKey(roomId, rootId);
        if (visit.roots.has(key) || visit.rootRequests.has(key)) return false;
        visit.rootRequests.add(key);
        return true;
      });
      if (missing.length)
        void readCheckpointWindow(mx, sessionId, rooms, missing, (id, root) =>
          visit.held.get(id)?.get(root)
        ).then((roots) => {
          let changed = false;
          roots.forEach((events, key) => {
            const { root } = events;
            const roomId = root.getRoomId() ?? '';
            if (visit.cleared.has(roomId) || visit.removed.get(roomId)?.has(root.getId() ?? ''))
              return;
            visit.roots.set(key, events);
            changed = true;
          });
          if (changed && !current.current.paused) refresh();
        });
    },
    [current, engine, mx, sessionId, visit]
  );

  return {
    entries: merged.entries,
    ready,
    priority: visit.priority,
    roots: sessionId ? visit.roots : undefined,
    restored: visit.held.size > 0,
    coldPosition: visit.coldPosition,
    onListed: sessionId ? refresh : undefined,
    onViewport: sessionId && ready ? onViewport : undefined,
  };
}
