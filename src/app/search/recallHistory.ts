import {
  ClientEvent,
  EventType,
  MatrixEvent,
  MatrixEventEvent,
  RoomEvent,
  RoomStateEvent,
  type IEvent,
  type MatrixClient,
  type Room,
} from 'matrix-js-sdk';
import {
  captureCacheStoreWriteLease,
  decryptDetachedEvents,
  isCacheStoreWriteLeaseCurrent,
  loadCachedEventsAcrossRoomScopes,
  loadRoomOfflineEventBatch,
  purgeRecallVectors,
  readRoomOfflineProgress,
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
import { isJoined } from '../matrix/state/roomList';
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
import { createRecallWorker } from './recallWorkerClient';

export type RecallEntry = RecallDocument & { key: string; stamp: string };
type RoomScan = {
  room: Room;
  lease: CacheStoreWriteLease;
  encrypted: boolean;
  cursor?: string;
  scanned: boolean;
  complete: boolean;
  missingKeys: boolean;
  removed: Set<string>;
  pending: Set<string>;
  fresh?: Set<string>;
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
  const left = new Set<string>();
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
    scan.entries.forEach((key) => remove(scan, key));
    flushRemoves();
  };
  const refreshRooms = () => {
    if (signal.aborted) return;
    rooms.forEach((scan, id) => {
      if (roomCurrent(scan)) return;
      if (!isJoined(scan.room) || mx.getRoom(id) !== scan.room) left.add(id);
      if (!recallRoomVisible(mx, scan.room) || scan.room.hasEncryptionStateEvent())
        void purgeRecallVectors(sessionId, id).catch(() => undefined);
      dropRoom(scan);
    });
    for (const room of mx.getRooms()) {
      if (rooms.has(room.roomId) || !recallRoomVisible(mx, room)) continue;
      const { roomId } = room;
      const scan: RoomScan = {
        room,
        lease: captureCacheStoreWriteLease(sessionId, roomId),
        encrypted: room.hasEncryptionStateEvent(),
        scanned: left.has(roomId) || evicted.has(roomId),
        complete: false,
        missingKeys: false,
        removed: new Set(),
        pending: new Set(),
        fresh: left.has(roomId) ? new Set() : undefined,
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
        if (!event.status && event.getId() && !scan.fresh && !evicted.has(roomId))
          scan.pending.add(event.getId()!);
      });
    }
    schedule();
    changed();
  };
  const read = (scan: RoomScan, ids: string[]) =>
    loadCachedEventsAcrossRoomScopes(sessionId, scan.room.roomId, ids);
  const adapt = async (scan: RoomScan, ids: string[], raw: Map<string, Partial<IEvent>>) => {
    const events = new Map<string, MatrixEvent>();
    for (const id of ids) {
      if (scan.removed.has(id) || (scan.fresh && !scan.fresh.has(id))) continue;
      const durable = raw.get(id);
      const live = scan.room.findEventById(id);
      const event =
        durable?.unsigned?.redacted_because || live?.isRedacted()
          ? undefined
          : live && !live.status && (!durable || live.isEncrypted())
            ? live
            : durable
              ? new MatrixEvent({ ...durable, room_id: durable.room_id ?? scan.room.roomId })
              : undefined;
      if (event) events.set(id, event);
    }
    if (scan.encrypted) {
      const detached = [...events.values()].filter(
        (event) =>
          matchesEnum(event.getType(), EventType.RoomMessageEncrypted) &&
          !scan.room.findEventById(event.getId()!)
      );
      if (detached.length) await decryptDetachedEvents(mx, detached, signal);
      if (detached.some((event) => matchesEnum(event.getType(), EventType.RoomMessageEncrypted)))
        scan.missingKeys = true;
    }
    return events;
  };
  const process = async (
    scan: RoomScan,
    ids: string[],
    initialRaw?: Map<string, Partial<IEvent>>
  ) => {
    const epoch = scan.epoch;
    const raw = initialRaw ?? (await read(scan, ids));
    const initial = await adapt(scan, ids, raw);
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
      async (needed) => adapt(scan, needed, await read(scan, needed))
    );
    if (!roomCurrent(scan) || epoch !== scan.epoch) return false;
    const projected = await Promise.all(
      candidates.map(async (doc): Promise<RecallEntry> => {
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
  const schedule = () => {
    if (
      scheduled ||
      signal.aborted ||
      ![...rooms.values()].some((scan) => !scan.scanned || scan.pending.size)
    )
      return;
    scheduled = true;
    const run = async () => {
      try {
        const active = [...rooms.values()];
        const pending = active.find((scan) => scan.pending.size);
        const scan =
          pending ??
          active.filter((room) => !room.scanned)[
            roomNumber++ % Math.max(1, active.filter((room) => !room.scanned).length)
          ];
        if (!scan || !roomCurrent(scan)) return;
        if (pending) {
          const ids = [...scan.pending].slice(0, PAGE);
          ids.forEach((id) => scan.pending.delete(id));
          if (!(await process(scan, ids)) && roomCurrent(scan))
            ids.forEach((id) => scan.pending.add(id));
        } else {
          if (!scan.cursor) await ensureThreadSummaryStateLoaded(sessionId, scan.room.roomId);
          const page = await loadRoomOfflineEventBatch(
            sessionId,
            scan.room.roomId,
            scan.cursor,
            PAGE
          );
          const raw = new Map(
            page.events.flatMap((event) =>
              event.event_id ? [[event.event_id, event] as const] : []
            )
          );
          if (roomCurrent(scan) && (await process(scan, [...raw.keys()], raw))) {
            scan.cursor = page.nextEventId;
            scan.scanned = !scan.cursor;
            if (scan.scanned)
              scan.complete = !!(await readRoomOfflineProgress(sessionId, scan.room.roomId))
                .exhausted;
          }
        }
      } catch {
        limited = true;
        rooms.forEach((scan) => {
          scan.scanned = true;
          scan.pending.clear();
        });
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
    else
      window.setTimeout(() => {
        void run();
      }, 16);
  };
  const unregisterChanges = subscribeHistoryCacheChanges(
    sessionId,
    ({ roomId, ids, removed, confirmed, exhausted }) => {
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
      if (exhausted !== undefined) scan.complete = exhausted;
      removed?.forEach((id) => scan.removed.add(id));
      confirmed?.forEach((id) => scan.fresh?.add(id));
      const affected = scan.fresh && confirmed ? new Set([...ids, ...confirmed]) : ids;
      if (affected instanceof Set ? affected.size : affected.length) invalidate(scan, affected);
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
      matchesEnum(event.getType(), EventType.RoomTombstone)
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
      limited,
      warming: scheduled,
      partial: [...rooms.values()].some((room) => !room.complete),
      missingKeys: [...rooms.values()].some((room) => room.missingKeys),
    }),
    evidence: async (entry: RecallEntry) => {
      const scan = rooms.get(entry.roomId);
      if (!scan || !current(entry) || entry.encrypted) return undefined;
      const raw = await read(scan, entry.sourceIds);
      if (!current(entry)) return undefined;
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
