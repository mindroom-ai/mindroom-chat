import {
  ClientEvent,
  EventType,
  type MatrixEvent,
  MatrixEventEvent,
  RoomEvent,
  RoomStateEvent,
  type IEvent,
  type MatrixClient,
  type Room,
} from 'matrix-js-sdk';
import {
  captureCacheStoreWriteLease,
  isCacheStoreWriteLeaseCurrent,
  loadRoomOfflineEventBatch,
  purgeRecallVectors,
  recallRawEvidence,
  subscribeCacheStoreRevocation,
  subscribeHistoryCacheChanges,
  type CacheStoreWriteLease,
} from '../event-store/cache/eventRepository';
import {
  ensureThreadSummaryStateLoaded,
  getThreadSummaryStateSnapshot,
  subscribeToThreadSummaryState,
} from '../event-store/threads/threadSummaryState';
import { onClientDeactivate } from '../matrix/client/closeClient';
import { collectExplicitRedactedEventIds, isKnownRedactedEventId } from '../matrix/eventRevision';
import { matchesEnum } from '../lib/matchesEnum';
import type { ThreadSummaryInfo } from '../matrix/protocol/threadSummary';
import {
  documentKey,
  recallRoomVisible,
  recallTargetKey,
  splitRecallText,
  type RecallDocument,
} from './recallSources';
import { addTo, createRecallProjection, editTarget, projectRecallBatch } from './recallProjection';
import { readDownloadedLongText } from '../event-store/cache/attachmentRepository';
import { createRecallRoomSources } from './recallRoomSources';
import { createRecallWorker } from './recallWorkerClient';

export type RecallEntry = RecallDocument & { key: string; stamp: string };
type RoomScan = {
  room: Room;
  lease: CacheStoreWriteLease;
  encrypted: boolean;
  cursor?: string;
  scanned: boolean;
  complete: boolean;
  sources: ReturnType<typeof createRecallRoomSources>;
  retryAt?: number;
  removed: Set<string>;
  pending: Set<string>;
  dependents: Map<string, Set<string>>;
  entries: Set<string>;
  projection: ReturnType<typeof createRecallProjection>;
  winners: ReadonlyMap<string, ThreadSummaryInfo>;
  stopTitles: () => void;
  epoch: number;
};

export type RecallCoverage = {
  rooms: number;
  titles: number;
  passages: number;
  warming: boolean;
  partial: boolean;
  limited: boolean;
  missingKeys: boolean;
};
const PAGE = 200;

export function startRecallHistory(
  mx: MatrixClient,
  sessionId: string,
  changed: () => void,
  onEntry: (entry: RecallEntry) => void,
  onRemove: (key: string) => void
) {
  const worker = createRecallWorker();
  const controller = new AbortController();
  const { signal } = controller;
  const rooms = new Map<string, RoomScan>();
  const evicted = new Set<string>();
  const entries = new Map<string, RecallEntry>();
  let titles = 0;
  let passages = 0;
  let limited = false;
  let ignored = new Set(mx.getIgnoredUsers());
  let scheduled = false;
  const removes = new Set<string>();
  const roomCurrent = (scan: RoomScan) =>
    !signal.aborted &&
    rooms.get(scan.room.roomId) === scan &&
    recallRoomVisible(mx, scan.room) &&
    scan.encrypted === scan.room.hasEncryptionStateEvent() &&
    scan.sources.membershipCurrent() &&
    isCacheStoreWriteLeaseCurrent(scan.lease);

  const remove = (scan: RoomScan, key: string) => {
    const entry = entries.get(key);
    if (!entry) return;
    scan.entries.delete(key);
    entries.delete(key);
    if (entry.kind === 'title') titles--;
    else passages--;
    entry.sourceIds.forEach((id) => {
      const dependents = scan.dependents.get(id);
      dependents?.delete(key);
      if (dependents?.size === 0) scan.dependents.delete(id);
    });
    removes.add(key);
    onRemove(key);
  };
  const invalidate = (scan: RoomScan, ids: Iterable<string>) => {
    for (const id of ids) {
      scan.pending.add(id);
      if (scan.removed.has(id)) scan.sources.forget(id);
      scan.projection.deferred.get(id)?.forEach((reply) => scan.pending.add(reply));
      scan.projection.deferred.delete(id);
      const noticeRoot = scan.projection.noticeRoots.get(id);
      if (noticeRoot) scan.pending.add(noticeRoot);
      for (const key of [...(scan.dependents.get(id) ?? [])]) {
        const entry = entries.get(key);
        if (entry) scan.pending.add(entry.eventId);
        remove(scan, key);
      }
      const owner = scan.projection.editOwners.get(id);
      if (owner) {
        scan.pending.add(owner);
        const root = scan.projection.noticeRoots.get(owner);
        if (root) scan.pending.add(root);
      }
    }
    scan.epoch++;
    flushRemoves();
    schedule();
    changed();
  };
  const flushRemoves = () => {
    if (!removes.size) return;
    void worker.send({ action: 'update', removes: [...removes], puts: [] });
    removes.clear();
  };
  const dropRoom = (scan: RoomScan) => {
    rooms.delete(scan.room.roomId);
    scan.stopTitles();
    scan.sources.stop();
    scan.entries.forEach((key) => remove(scan, key));
    flushRemoves();
  };
  const refreshRooms = () => {
    if (signal.aborted) return;
    rooms.forEach((scan, id) => {
      if (roomCurrent(scan)) return;
      if (!recallRoomVisible(mx, scan.room) || scan.room.hasEncryptionStateEvent())
        void purgeRecallVectors(sessionId, id).catch(() => undefined);
      dropRoom(scan);
    });
    for (const room of mx.getRooms()) {
      if (rooms.has(room.roomId) || !recallRoomVisible(mx, room)) continue;
      const { roomId } = room;
      const removed = new Set<string>();
      const scan: RoomScan = {
        room,
        lease: captureCacheStoreWriteLease(sessionId, roomId),
        encrypted: room.hasEncryptionStateEvent(),
        scanned: evicted.has(roomId),
        complete: false,
        sources: createRecallRoomSources(
          mx,
          sessionId,
          room,
          removed,
          () => roomCurrent(scan),
          (id) => {
            if (roomCurrent(scan)) invalidate(scan, [id]);
          }
        ),
        removed,
        pending: new Set(),
        dependents: new Map(),
        projection: createRecallProjection(),
        winners: new Map(),
        entries: new Set(),
        stopTitles: () => undefined,
        epoch: 0,
      };
      rooms.set(roomId, scan);
      if (scan.encrypted) void purgeRecallVectors(sessionId, roomId).catch(() => undefined);
      const titlesChanged = (redacted?: ReadonlySet<string>) => {
        if (!roomCurrent(scan)) return;
        const next = getThreadSummaryStateSnapshot(sessionId, roomId);
        const keys = new Set([...next.keys(), ...scan.winners.keys()]);
        const dirty = [...keys].filter((key) => next.get(key) !== scan.winners.get(key));
        scan.winners = next;
        redacted?.forEach((id) => {
          scan.removed.add(id);
          dirty.push(id);
        });
        if (dirty.length) invalidate(scan, dirty);
      };
      scan.stopTitles = subscribeToThreadSummaryState(sessionId, roomId, titlesChanged, {
        includeUnchangedRedactions: true,
      });
      titlesChanged();
      const live = room.getLiveTimeline().getEvents();
      live.slice(-PAGE).forEach((event) => {
        if (!event.status && event.getId() && !evicted.has(roomId))
          scan.pending.add(event.getId()!);
      });
    }
    schedule();
    changed();
  };
  const process = async (
    scan: RoomScan,
    ids: string[],
    initialRaw?: Map<string, Partial<IEvent>>
  ) => {
    const epoch = scan.epoch;
    const raw = initialRaw ?? (await scan.sources.read(ids));
    const initial = await scan.sources.adapt(ids, raw);
    if (!roomCurrent(scan) || epoch !== scan.epoch) return false;
    const { dirty, candidates } = await projectRecallBatch(
      scan.projection,
      scan.room,
      ids,
      initial,
      scan.winners,
      scan.removed,
      ignored,
      mx,
      async (needed) => scan.sources.adapt(needed, await scan.sources.read(needed)),
      (source) => readDownloadedLongText(sessionId, source)
    );
    if (!roomCurrent(scan) || epoch !== scan.epoch) return false;
    const sources = await scan.sources.admit(candidates.flatMap((doc) => doc.sourceIds));
    const projected = await Promise.all(
      candidates
        .filter((doc) => doc.sourceIds.every((id) => sources.has(id)))
        .map(async (doc): Promise<RecallEntry> => {
          const hash = await crypto.subtle.digest(
            'SHA-256',
            new TextEncoder().encode(JSON.stringify([1, doc.sourceIds, doc.revision, doc.text]))
          );
          return {
            ...doc,
            key: documentKey(doc),
            stamp: btoa(String.fromCharCode(...new Uint8Array(hash))),
          };
        })
    );
    if (!roomCurrent(scan) || epoch !== scan.epoch) return false;
    dirty.forEach((id) => {
      remove(scan, recallTargetKey('title', scan.room.roomId, id));
      remove(scan, recallTargetKey('message', scan.room.roomId, id));
    });
    const updates = projected.map((entry) => ({
      key: entry.key,
      parts: splitRecallText(entry.text).map(({ start, end }) => ({
        start,
        text: entry.text.slice(start, end),
      })),
    }));
    if (updates.length || removes.size) {
      const update = worker.send({ action: 'update', removes: [...removes], puts: updates });
      removes.clear();
      const result = await update;
      const admitted = new Set(result?.admitted);
      if (admitted.size !== projected.length || !result) limited = true;
      if (!roomCurrent(scan) || epoch !== scan.epoch) {
        admitted.forEach((key) => removes.add(key));
        flushRemoves();
        return false;
      }
      for (const entry of projected) {
        if (!admitted.has(entry.key)) continue;
        entries.set(entry.key, entry);
        scan.entries.add(entry.key);
        if (entry.kind === 'title') titles++;
        else passages++;
        entry.sourceIds.forEach((id) => addTo(scan.dependents, id, entry.key));
        if (!entry.encrypted) onEntry(entry);
      }
    }
    return true;
  };

  let roomNumber = 0;
  let retry: number | undefined;
  const schedule = () => {
    if (scheduled || signal.aborted) return;
    window.clearTimeout(retry);
    const now = Date.now();
    const work = [...rooms.values()].filter((scan) => !scan.scanned || scan.pending.size);
    const ready = work.filter((scan) => (scan.retryAt ?? 0) <= now);
    if (!ready.length) {
      const next = Math.min(...work.map((scan) => scan.retryAt ?? now));
      if (Number.isFinite(next)) retry = window.setTimeout(schedule, next - now);
      return;
    }
    const pending = ready.find((scan) => scan.pending.size);
    const scan = pending ?? ready[roomNumber++ % ready.length]!;
    scheduled = true;
    const run = async () => {
      const ids = [...scan.pending].slice(0, PAGE);
      try {
        if (!roomCurrent(scan)) return;
        await scan.sources.bind();
        if (!roomCurrent(scan)) return;
        if (ids.length) {
          ids.forEach((id) => scan.pending.delete(id));
          if (!(await process(scan, ids)) && roomCurrent(scan))
            ids.forEach((id) => scan.pending.add(id));
        } else {
          if (!scan.cursor) await ensureThreadSummaryStateLoaded(sessionId, scan.room.roomId);
          const page = await loadRoomOfflineEventBatch(
            sessionId,
            scan.room.roomId,
            scan.cursor,
            PAGE,
            true
          );
          const raw = new Map(
            page.events.flatMap((event) =>
              event.event_id ? [[event.event_id, event] as const] : []
            )
          );
          if (roomCurrent(scan) && (await process(scan, [...raw.keys()], raw))) {
            if (!page.nextEventId) scan.complete = await scan.sources.complete();
            scan.cursor = page.nextEventId;
            scan.scanned = !scan.cursor;
          }
        }
        scan.retryAt = undefined;
      } catch {
        if (roomCurrent(scan)) {
          ids.forEach((id) => scan.pending.add(id));
          scan.retryAt = Date.now() + (scan.retryAt === undefined ? 1000 : 15000);
        }
      } finally {
        scheduled = false;
        if (!signal.aborted) {
          changed();
          schedule();
        }
      }
    };
    if (typeof requestIdleCallback === 'function')
      requestIdleCallback(
        () => {
          void run();
        },
        { timeout: 300 }
      );
    else window.setTimeout(() => void run(), 16);
  };
  const unregisterChanges = subscribeHistoryCacheChanges(
    sessionId,
    ({ roomId, ids, removed, accessChanged, exhausted }) => {
      if (accessChanged) {
        const scan = rooms.get(roomId);
        if (scan) dropRoom(scan);
        refreshRooms();
        return;
      }
      if (ids === null) {
        evicted.add(roomId);
        const scan = rooms.get(roomId);
        if (scan) dropRoom(scan);
        refreshRooms();
        return;
      }
      if (!rooms.has(roomId)) refreshRooms();
      const scan = rooms.get(roomId);
      if (!scan) return;
      if (exhausted !== undefined) {
        void scan.sources
          .complete()
          .then((complete) => {
            if (roomCurrent(scan)) {
              scan.complete = complete;
              changed();
            }
          })
          .catch(() => undefined);
      }
      removed?.forEach((id) => scan.removed.add(id));
      if (ids.length) invalidate(scan, ids);
      else changed();
    }
  );
  const unregisterLease = subscribeCacheStoreRevocation(sessionId, (roomId) => {
    rooms.forEach((scan, id) => {
      if (!roomId || id === roomId) {
        evicted.add(id);
        dropRoom(scan);
      }
    });
    changed();
  });
  const onRoomData = () => refreshRooms();
  const onState = (event: MatrixEvent) => {
    if (
      matchesEnum(event.getType(), EventType.RoomEncryption) ||
      matchesEnum(event.getType(), EventType.RoomTombstone) ||
      (matchesEnum(event.getType(), EventType.RoomMember) && event.getStateKey() === mx.getUserId())
    )
      refreshRooms();
  };
  const onAccountData = (event: MatrixEvent) => {
    if (!matchesEnum(event.getType(), EventType.IgnoredUserList)) return;
    ignored = new Set(mx.getIgnoredUsers());
    rooms.forEach((scan) => dropRoom(scan));
    void purgeRecallVectors(sessionId).catch(() => undefined);
    refreshRooms();
  };
  const onEvent = (event: MatrixEvent) => {
    const scan = rooms.get(event.getRoomId() ?? '');
    const id = event.getId();
    if (!scan || !id || event.status) return;
    const affected = event.isRedaction()
      ? [...collectExplicitRedactedEventIds([event.event])][0]
      : editTarget(event);
    if (affected) {
      if (event.isRedaction()) scan.removed.add(affected);
      invalidate(scan, [id, affected]);
    } else if (scan.room.findEventById(id) === event) invalidate(scan, [id]);
  };
  mx.on(ClientEvent.Room, onRoomData);
  mx.on(ClientEvent.DeleteRoom, onRoomData);
  mx.on(RoomEvent.MyMembership, onRoomData);
  mx.on(RoomEvent.AccountData, onRoomData);
  mx.on(RoomStateEvent.Events, onState);
  mx.on(ClientEvent.AccountData, onAccountData);
  mx.on(ClientEvent.Event, onEvent);
  mx.on(MatrixEventEvent.Decrypted, onEvent);
  const stop = () => {
    if (signal.aborted) return;
    controller.abort();
    window.clearTimeout(retry);
    unregisterChanges();
    unregisterLease();
    unregisterClient();
    mx.off(ClientEvent.Room, onRoomData);
    mx.off(ClientEvent.DeleteRoom, onRoomData);
    mx.off(RoomEvent.MyMembership, onRoomData);
    mx.off(RoomEvent.AccountData, onRoomData);
    mx.off(RoomStateEvent.Events, onState);
    mx.off(ClientEvent.AccountData, onAccountData);
    mx.off(ClientEvent.Event, onEvent);
    mx.off(MatrixEventEvent.Decrypted, onEvent);
    rooms.forEach((scan) => dropRoom(scan));
    worker.stop();
  };
  let unregisterClient = () => {};
  unregisterClient = onClientDeactivate(mx, stop);
  refreshRooms();
  const current = (entry: RecallEntry) => {
    const scan = rooms.get(entry.roomId);
    return (
      entries.get(entry.key) === entry &&
      !!scan &&
      roomCurrent(scan) &&
      !ignored.has(entry.sender) &&
      entry.sourceIds.every((id) => !scan.removed.has(id) && !isKnownRedactedEventId(scan.room, id))
    );
  };
  return {
    stop,
    worker,
    entries,
    current,
    coverage: (): RecallCoverage => ({
      rooms: rooms.size,
      titles,
      passages,
      limited: limited || [...rooms.values()].some((room) => room.retryAt !== undefined),
      warming: scheduled,
      partial: [...rooms.values()].some((room) => !room.complete),
      missingKeys: [...rooms.values()].some((room) => room.sources.missingKeys()),
    }),
    evidence: async (entry: RecallEntry) => {
      const scan = rooms.get(entry.roomId);
      if (!scan || !current(entry) || entry.encrypted) return undefined;
      const [raw, sources] = await Promise.all([
        scan.sources.read(entry.sourceIds),
        scan.sources.admit(entry.sourceIds),
      ]);
      if (!current(entry) || entry.sourceIds.some((id) => !sources.has(id))) return undefined;
      const proof = new Map<string, string>();
      for (const id of entry.sourceIds) {
        const source = recallRawEvidence(raw.get(id));
        if (source) proof.set(id, source);
        // The edit can be included in its owner's committed bundle rather than its own row.
        else if (
          id !== entry.revision ||
          ![...raw.values()].some(
            (event) =>
              (event.unsigned?.['m.relations']?.['m.replace'] as Partial<IEvent> | undefined)
                ?.event_id === id
          )
        )
          return undefined;
      }
      return { lease: scan.lease, proof };
    },
  };
}
export type RecallHistory = ReturnType<typeof startRecallHistory>;
