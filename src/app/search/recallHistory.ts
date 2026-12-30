import {
  ClientEvent,
  EventType,
  type MatrixEvent,
  MatrixEventEvent,
  RoomEvent,
  RoomStateEvent,
  type MatrixClient,
  type Room,
} from 'matrix-js-sdk';
import {
  captureCacheStoreWriteLease,
  isCacheStoreWriteLeaseCurrent,
  loadRoomOfflineEventBatch,
  purgeRecallVectors,
  subscribeCacheStoreRevocation,
  type CacheStoreWriteLease,
} from '../event-store/cache/eventRepository';
import {
  enqueueRecallHistoryScan,
  readCachedRedactedEventIds,
  subscribeHistoryCacheChanges,
} from '../event-store/cache/recallRepository';
import {
  ensureThreadSummaryStateLoaded,
  getThreadSummaryStateSnapshot,
  subscribeToThreadSummaryState,
} from '../event-store/threads/threadSummaryState';
import { subscribeAgentTrust } from '../matrix/protocol/agentTrustStore';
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
import { recallRevisionProof, recallStamp } from './recallRevisionProof';

export type RecallEntry = RecallDocument & { key: string; stamp: string; evidenceStamp?: string };
type RoomScan = {
  room: Room;
  lease: CacheStoreWriteLease;
  encrypted: boolean;
  cursor?: string | null;
  ready?: boolean;
  complete?: boolean;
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
  onRemove: (key: string) => void,
  selectedRoom?: () => string | undefined
) {
  const worker = createRecallWorker();
  const budget = (window.matchMedia?.('(max-width: 600px)').matches ? 12 : 64) * 1024 * 1024;
  const controller = new AbortController();
  const { signal } = controller;
  const rooms = new Map<string, RoomScan>();
  const entries = new Map<string, RecallEntry>();
  let titles = 0;
  let limited = false;
  let ignored = new Set(mx.getIgnoredUsers());
  let scheduled = false;
  const discardedRooms = new Set<RoomScan>();
  const removes = new Set<string>();
  const roomCurrent = (scan: RoomScan) =>
    !signal.aborted &&
    rooms.get(scan.room.roomId) === scan &&
    recallRoomVisible(mx, scan.room) &&
    scan.encrypted === scan.room.hasEncryptionStateEvent() &&
    isCacheStoreWriteLeaseCurrent(scan.lease);

  const remove = (scan: RoomScan, key: string, fromWorker = false) => {
    const entry = entries.get(key);
    if (!entry) return;
    scan.entries.delete(key);
    entries.delete(key);
    if (entry.kind === 'title') titles--;
    entry.sourceIds.forEach((id) => {
      const dependents = scan.dependents.get(id);
      dependents?.delete(key);
      if (dependents?.size === 0) scan.dependents.delete(id);
    });
    if (!fromWorker) removes.add(key);
    onRemove(key);
  };
  const invalidate = (scan: RoomScan, ids: Iterable<string>, coverageChanged = false) => {
    for (const id of ids) {
      scan.pending.add(id);
      const owner = scan.sources.replacementOwner(id);
      if (owner) scan.pending.add(owner);
      if (scan.removed.has(id)) scan.sources.forget(id);
      for (const key of scan.dependents.get(id) ?? []) {
        const entry = entries.get(key);
        if (entry) scan.pending.add(entry.eventId);
        remove(scan, key);
      }
    }
    if (coverageChanged) scan.complete = undefined;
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
    discardedRooms.delete(scan);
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
      if (!recallRoomVisible(mx, scan.room))
        void purgeRecallVectors(sessionId, id).catch(() => undefined);
      dropRoom(scan);
    });
    const seedRooms: (() => void)[] = [];
    for (const room of mx.getRooms()) {
      if (rooms.has(room.roomId) || !recallRoomVisible(mx, room)) continue;
      const { roomId } = room;
      const removed = new Set<string>();
      const scan: RoomScan = {
        room,
        lease: captureCacheStoreWriteLease(sessionId, roomId),
        encrypted: room.hasEncryptionStateEvent(),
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
      seedRooms.push(() => {
        titlesChanged();
        const live = room.getLiveTimeline().getEvents();
        live.slice(-PAGE).forEach((event) => {
          if (!event.status && event.getId()) scan.pending.add(event.getId()!);
        });
      });
    }
    seedRooms.forEach((seed) => seed());
    schedule();
    changed();
  };
  const process = async (scan: RoomScan, ids: string[]) => {
    const epoch = scan.epoch;
    const batchCurrent = () => epoch === scan.epoch;
    const projectionCurrent = () => roomCurrent(scan) && batchCurrent();
    const bundledEdits = new Map<string, MatrixEvent>();
    const load = async (needed: string[]) =>
      scan.sources.adapt(needed, await scan.sources.read(needed), bundledEdits, batchCurrent);
    const initial = await load(ids);
    if (!projectionCurrent()) return false;
    const { dirty, candidates } = await projectRecallBatch(
      scan.projection,
      scan.room,
      ids,
      initial,
      scan.winners,
      ignored,
      mx,
      load,
      projectionCurrent,
      (source) => readDownloadedLongText(sessionId, source),
      bundledEdits
    );
    const requeue = () => {
      if (roomCurrent(scan)) dirty.forEach((id) => scan.pending.add(id));
      return false;
    };
    if (!candidates || !projectionCurrent()) return requeue();
    const projected = await Promise.all(
      candidates
        .filter((doc) => doc.sourceIds.every((id) => !scan.removed.has(id)))
        .map(async (doc): Promise<RecallEntry> => {
          const proof = !doc.encrypted && recallRevisionProof(doc, (id) => initial.get(id)?.event);
          const [textStamp, evidenceStamp] = await Promise.all([
            recallStamp([1, doc.sourceIds, doc.revision, doc.text]),
            proof ? recallStamp([...proof]) : undefined,
          ]);
          return {
            ...doc,
            key: documentKey(doc),
            stamp: textStamp,
            evidenceStamp,
          };
        })
    );
    if (!projectionCurrent()) return requeue();
    dirty.forEach((id) => {
      remove(scan, recallTargetKey('title', scan.room.roomId, id));
      remove(scan, recallTargetKey('message', scan.room.roomId, id));
    });
    const updates = projected.map((entry) => ({
      key: entry.key,
      ts: entry.timestamp,
      text: entry.text,
      starts: splitRecallText(entry.text).map(({ start }) => start),
    }));
    if (updates.length || removes.size) {
      const update = worker.send({
        action: 'update',
        removes: [...removes],
        puts: updates,
        budget,
      });
      removes.clear();
      const result = await update;
      const admitted = new Set(result?.admitted);
      if (admitted.size !== projected.length || !result || result.evicted?.length) limited = true;
      for (const key of result?.evicted ?? []) {
        const scan = rooms.get(entries.get(key)?.roomId ?? '');
        if (scan) remove(scan, key, true);
      }
      if (!projectionCurrent()) {
        admitted.forEach((key) => removes.add(key));
        flushRemoves();
        return requeue();
      }
      for (const entry of projected) {
        if (!admitted.has(entry.key)) continue;
        entries.set(entry.key, entry);
        scan.entries.add(entry.key);
        if (entry.kind === 'title') titles++;
        entry.sourceIds.forEach((id) => addTo(scan.dependents, id, entry.key));
        if (scan.ready && !entry.encrypted) onEntry(entry);
      }
    }
    return true;
  };

  let retry: number | undefined;
  const schedule = () => {
    if (scheduled || signal.aborted) return;
    window.clearTimeout(retry);
    const now = Date.now();
    const work = [...rooms.values()].filter(
      (scan) => scan.cursor !== null || scan.pending.size || scan.complete === undefined
    );
    const ready = work.filter((scan) => (scan.retryAt ?? 0) <= now);
    if (!ready.length) {
      const next = Math.min(...work.map((scan) => scan.retryAt ?? now));
      if (Number.isFinite(next)) retry = window.setTimeout(schedule, next - now);
      return;
    }
    const others = discardedRooms.size ? ready.filter((scan) => !discardedRooms.has(scan)) : ready;
    if (!others.length) discardedRooms.clear();
    const choices = others.length ? others : ready;
    const selected = selectedRoom?.();
    const scan =
      choices.find((scan) => scan.ready && scan.pending.size) ??
      choices.find((scan) => !scan.ready && scan.room.roomId === selected) ??
      choices.reduce((latest, next) =>
        next.room.getLastActiveTimestamp() > latest.room.getLastActiveTimestamp() ? next : latest
      );
    scheduled = true;
    const run = async () => {
      const ids = [...scan.pending].slice(0, PAGE);
      let discarded = false;
      try {
        if (!roomCurrent(scan)) {
          if (rooms.get(scan.room.roomId) === scan) refreshRooms();
          return;
        }
        if (ids.length) {
          ids.forEach((id) => scan.pending.delete(id));
          discarded = !(await process(scan, ids));
          if (discarded && roomCurrent(scan)) ids.forEach((id) => scan.pending.add(id));
        } else if (scan.cursor !== null) {
          if (!scan.cursor) await ensureThreadSummaryStateLoaded(sessionId, scan.room.roomId);
          const after = scan.cursor;
          const page = await enqueueRecallHistoryScan(sessionId, () =>
            roomCurrent(scan)
              ? loadRoomOfflineEventBatch(sessionId, scan.room.roomId, after, PAGE, true)
              : Promise.resolve(undefined)
          );
          // The cursor enumerates IDs; only the cross-scope reader resolves their revisions.
          if (page && roomCurrent(scan)) {
            discarded = !(await process(
              scan,
              page.events.flatMap(({ event_id }) => (event_id ? [event_id] : []))
            ));
            if (!discarded) {
              scan.cursor = page.nextEventId ?? null;
              discardedRooms.clear();
            }
          }
        }
        // A standalone edit can sort after its original. Publish once the local
        // cursor and queued changes drain, independently of server coverage.
        if (!scan.ready && scan.cursor === null && !scan.pending.size && roomCurrent(scan)) {
          scan.ready = true;
          for (const key of scan.entries) {
            const entry = entries.get(key);
            if (entry && !entry.encrypted) onEntry(entry);
          }
        }
        if (scan.cursor === null && scan.complete === undefined && roomCurrent(scan)) {
          const epoch = scan.epoch;
          const complete = await scan.sources.complete();
          if (roomCurrent(scan) && epoch === scan.epoch) scan.complete = complete;
        }
        scan.retryAt = undefined;
      } catch {
        if (roomCurrent(scan)) {
          ids.forEach((id) => scan.pending.add(id));
          scan.retryAt = Date.now() + (scan.retryAt === undefined ? 1000 : 15000);
        }
      } finally {
        if (discarded && roomCurrent(scan)) discardedRooms.add(scan);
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
    ({ roomId, ids, removed, coverageChanged }) => {
      const scan = rooms.get(roomId);
      if (!scan || ids === null) {
        if (scan) dropRoom(scan);
        refreshRooms();
        return;
      }
      removed?.forEach((id) => scan.removed.add(id));
      invalidate(scan, [...ids, ...(removed ?? [])], coverageChanged);
    }
  );
  const unregisterLease = subscribeCacheStoreRevocation(sessionId, (roomId) => {
    rooms.forEach((scan, id) => {
      if (!roomId || id === roomId) dropRoom(scan);
    });
    changed();
    // Replacement invalidates writers, not retained rows. Reenter through the cache after
    // the lifecycle owner has queued a clear or closed an obsolete IDB connection.
    queueMicrotask(refreshRooms);
  });
  const unregisterTrust = subscribeAgentTrust((roomId) => {
    rooms.forEach((scan, id) => {
      if (!roomId || id === roomId) dropRoom(scan);
    });
    refreshRooms();
  }, mx);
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
  const current = (entry: RecallEntry) => {
    const scan = rooms.get(entry.roomId);
    return (
      entries.get(entry.key) === entry &&
      scan?.ready === true &&
      roomCurrent(scan) &&
      !ignored.has(entry.sender) &&
      entry.sourceIds.every((id) => !scan.removed.has(id) && !isKnownRedactedEventId(scan.room, id))
    );
  };
  const stop = () => {
    if (signal.aborted) return;
    controller.abort();
    window.clearTimeout(retry);
    unregisterChanges();
    unregisterLease();
    unregisterTrust();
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
  return {
    stop,
    worker,
    entries,
    current,
    coverage: (): RecallCoverage => ({
      rooms: rooms.size,
      titles,
      passages: entries.size - titles,
      limited: limited || [...rooms.values()].some((room) => room.retryAt !== undefined),
      warming: [...rooms.values()].some((room) => !room.ready && room.retryAt === undefined),
      partial: [...rooms.values()].some((room) => !room.complete),
      missingKeys: [...rooms.values()].some((room) => room.sources.missingKeys()),
    }),
    evidence: async (entry: RecallEntry) => {
      const scan = rooms.get(entry.roomId);
      if (!scan || !current(entry) || entry.encrypted || !entry.evidenceStamp) return undefined;
      const [raw, redacted] = await Promise.all([
        scan.sources.read(entry.sourceIds),
        readCachedRedactedEventIds(sessionId, entry.roomId, entry.sourceIds),
      ]);
      if (!current(entry) || entry.sourceIds.some((id) => redacted.has(id))) return undefined;
      const proof = recallRevisionProof(entry, (id) => raw.get(id));
      // The post-write guard compares this read to the eventual commit; compare it
      // to the displayed sources first, before any document can leave the device.
      if (!proof || (await recallStamp([...proof])) !== entry.evidenceStamp || !current(entry))
        return undefined;
      return { lease: scan.lease, proof };
    },
  };
}
export type RecallHistory = ReturnType<typeof startRecallHistory>;
