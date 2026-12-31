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
  discardRecallRoom,
  enqueueRecallHistoryScan,
  keywordSourcePage,
  keywordTitleHints,
  openRecallKeywordHistory,
  readSessionTotalCachedBytes,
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
  recallThreadRootId,
  splitRecallText,
} from './recallSources';
import { addTo, createRecallProjection, editTarget, projectRecallBatch } from './recallProjection';
import { readDownloadedLongText } from '../event-store/cache/attachmentRepository';
import { createRecallRoomSources } from './recallRoomSources';
import { createRecallWorker } from './recallWorkerClient';
import type { RecallQuery } from './recallIndex';
import { recallRevisionProof, recallStamp } from './recallRevisionProof';

import { isConfirmedPlaintextRoom } from '../event-store/cache/keywordAccess';
import { isCacheWritable } from '../event-store/cache/cacheHealth';
import {
  getCacheStoreByteBudget,
  KEYWORD_DIRTY,
  KEYWORD_LINKS,
  KEYWORD_STATE,
} from '../event-store/cache/keywordAccess';
import {
  beginKeywordRoom,
  getKeywordRoom,
  keywordDirtyPage,
  readKeywordOwnedSources,
  readKeywordSources,
  type KeywordEntry,
  type KeywordRoom,
  type KeywordSourceWrite,
} from '../event-store/cache/keywordAccess';
import { getSyncedEdit } from '../matrix/client/syncedEdits';
import { isThreadSummaryContent } from '../matrix/protocol/threadSummary';
import {
  hydrateKeywordWinners,
  keywordKeys,
  keywordSignature,
  keywordSummaryStamp,
  keywordWireReceipt,
  matchesKeywordSource,
  newestKeywordEntries,
  possibleKeywordSource,
  type KeywordTimeCursor,
} from './recallKeywordHistory';

export type RecallEntry = KeywordEntry;
type Storage = NonNullable<Awaited<ReturnType<typeof openRecallKeywordHistory>>>;
type Disk = { store: Storage; state: KeywordRoom; check: boolean; parked: boolean };
type DurableBatch = { disk: Disk; basis: KeywordRoom; dirty: string[]; cursor?: string | null };
type RoomScan = {
  room: Room;
  lease: CacheStoreWriteLease;
  encrypted: boolean;
  confirmed: boolean;
  initialized: boolean;
  disk?: Disk;
  volatile: Set<string>;
  masked: Set<string>;
  live: Map<string, MatrixEvent>;
  liveTitles: Set<string>;
  cacheOptional?: boolean;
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
const DISK_PAGE = 24;
const HYDRATED = 320;

export function startRecallHistory(
  mx: MatrixClient,
  sessionId: string,
  changed: () => void,
  onEntry: (entry: RecallEntry) => void,
  onRemove: (key: string) => void,
  selectedRoom?: () => string | undefined,
  keywordConsent?: { current: () => boolean; restore: () => boolean }
) {
  const worker = createRecallWorker();
  const budget = (window.matchMedia?.('(max-width: 600px)').matches ? 12 : 64) * 1024 * 1024;
  const controller = new AbortController();
  const { signal } = controller;
  const keywordActive = () => !signal.aborted && (keywordConsent?.current() ?? true);
  const startupLease = captureCacheStoreWriteLease(sessionId);
  const restore = () =>
    isCacheStoreWriteLeaseCurrent(startupLease) && keywordConsent?.restore() === true;
  const rooms = new Map<string, RoomScan>();
  const entries = new Map<string, RecallEntry>();
  const hydrated = new Map<string, RecallEntry>();
  let storage: Promise<Storage | undefined> | undefined;
  let writableUntil = 0;
  let space = true;
  const openStorage = () =>
    (storage ??= openRecallKeywordHistory(sessionId, keywordActive, restore)
      .then(async (store) => {
        if (!store || !keywordActive()) return undefined;
        const ready = await worker.send({
          action: 'storage',
          name: store.db.name,
          gate: store.gate,
        });
        return ready && !ready.unavailable && keywordActive() ? store : undefined;
      })
      .catch(() => undefined));
  const hasSpace = async () => {
    if (!isCacheWritable()) return false;
    if (Date.now() < writableUntil) return space;
    space = (await readSessionTotalCachedBytes(sessionId)) < getCacheStoreByteBudget() * 0.95;
    writableUntil = Date.now() + 5000;
    return space;
  };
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
    scan.confirmed === isConfirmedPlaintextRoom(scan.room) &&
    isCacheStoreWriteLeaseCurrent(scan.lease);

  const remove = (scan: RoomScan, key: string, fromWorker = false) => {
    const entry = entries.get(key) ?? hydrated.get(key);
    if (!entry) return;
    scan.entries.delete(key);
    const memory = entries.delete(key);
    hydrated.delete(key);
    if (memory && entry.kind === 'title') titles--;
    entry.sourceIds.forEach((id) => {
      const dependents = scan.dependents.get(id);
      dependents?.delete(key);
      if (dependents?.size === 0) scan.dependents.delete(id);
    });
    if (!fromWorker) removes.add(key);
    onRemove(key);
  };
  const mask = (scan: RoomScan, ids: Iterable<string>) => {
    if (!scan.disk) return;
    const keys: string[] = [];
    for (const id of ids)
      for (const key of keywordKeys(scan.room.roomId, id)) {
        if (scan.masked.has(key)) continue;
        scan.masked.add(key);
        keys.push(key);
      }
    if (keys.length) void worker.send({ action: 'update', puts: [], removes: [], mask: keys });
  };
  const unmask = (scan: RoomScan, ids: string[]) => {
    const removed = ids.flatMap((id) => {
      scan.volatile.delete(id);
      scan.live.delete(id);
      scan.liveTitles.delete(id);
      return keywordKeys(scan.room.roomId, id).filter((key) => scan.masked.delete(key));
    });
    removed.forEach((key) => remove(scan, key));
    if (removed.length) {
      flushRemoves();
      void worker.send({ action: 'update', puts: [], removes: [], unmask: removed });
    }
  };
  const evictHydrated = (key: string) => {
    const entry = hydrated.get(key);
    if (!entry) return;
    hydrated.delete(key);
    const scan = rooms.get(entry.roomId);
    if (!scan) return;
    for (const id of entry.sourceIds) {
      const dependents = scan.dependents.get(id);
      dependents?.delete(key);
      if (!dependents?.size) scan.dependents.delete(id);
    }
  };
  const invalidate = (scan: RoomScan, ids: Iterable<string>, coverageChanged = false) => {
    mask(scan, ids);
    for (const id of ids) {
      scan.pending.add(id);
      const owner = scan.sources.replacementOwner(id);
      if (owner) scan.pending.add(owner);
      if (scan.removed.has(id)) scan.sources.forget(id);
      for (const key of scan.dependents.get(id) ?? []) {
        const entry = entries.get(key) ?? hydrated.get(key);
        if (entry) {
          scan.pending.add(entry.eventId);
          mask(scan, [entry.eventId]);
        }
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
    for (const [key, entry] of hydrated) if (entry.roomId === scan.room.roomId) remove(scan, key);
    if (scan.disk) void worker.send({ action: 'room', roomId: scan.room.roomId });
    if (scan.masked.size)
      void worker.send({ action: 'update', puts: [], removes: [], unmask: [...scan.masked] });
    flushRemoves();
  };
  const seedLive = (scan: RoomScan) => {
    const live = scan.room.getLiveTimeline().getEvents();
    for (const event of live.slice(-PAGE)) {
      const id = event.getId();
      if (!event.status && id && possibleKeywordSource(event)) {
        scan.pending.add(id);
        if (scan.confirmed) scan.live.set(id, event);
      }
    }
  };
  const refreshRooms = () => {
    if (signal.aborted) return;
    rooms.forEach((scan, id) => {
      if (roomCurrent(scan)) return;
      if (!recallRoomVisible(mx, scan.room)) {
        void discardRecallRoom(sessionId, id).catch(() => undefined);
      }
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
        confirmed: isConfirmedPlaintextRoom(room),
        initialized: false,
        live: new Map(),
        liveTitles: new Set(),
        volatile: new Set(),
        masked: new Set(),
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
        dirty.forEach((id) => scan.liveTitles.add(id));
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
        seedLive(scan);
      });
    }
    seedRooms.forEach((seed) => seed());
    schedule();
    changed();
  };
  const process = async (scan: RoomScan, ids: string[], durable?: DurableBatch) => {
    const epoch = scan.epoch;
    const batchCurrent = () => epoch === scan.epoch;
    const projectionCurrent = () => roomCurrent(scan) && batchCurrent();
    const bundledEdits = new Map<string, MatrixEvent>();
    const load = async (needed: string[]) => {
      const raw = await scan.sources.read(needed).catch((error: unknown) => {
        if (!scan.cacheOptional || durable) throw error;
        return new Map();
      });
      return scan.sources.adapt(
        needed,
        raw,
        bundledEdits,
        batchCurrent,
        !!durable,
        scan.cacheOptional,
        (id) => scan.live.get(id)
      );
    };
    const disk = scan.disk;
    const roomId = scan.room.roomId;
    let hints: ReadonlyMap<string, ThreadSummaryInfo> = new Map();
    const winnersFor =
      disk &&
      (async (targets: string[]) => {
        const cached: Map<string, ThreadSummaryInfo> = await keywordTitleHints(
          disk.store.db,
          roomId,
          targets
        );
        if (!durable)
          for (const id of targets) {
            const info = scan.winners.get(id);
            if (info) cached.set(id, info);
            else if (scan.liveTitles.has(id)) cached.delete(id);
          }
        hints = cached;
        return cached;
      });
    const loadRelations =
      disk &&
      (async (targets: string[]) => {
        if (!targets.length) return [];
        const txn = disk.store.db.transaction(KEYWORD_LINKS);
        const known = (await readKeywordOwnedSources(txn, roomId, targets)).flat();
        if (durable || !scan.live.size) return known;
        const owners = new Set(targets);
        for (const [id, event] of scan.live) {
          const edit = editTarget(event);
          const root = isThreadSummaryContent(event.getOriginalContent())
            ? recallThreadRootId(event)
            : undefined;
          if (edit && owners.has(edit)) known.push({ id, owner: edit, relation: 'edit' });
          else if (root && owners.has(root)) known.push({ id, owner: root, relation: 'notice' });
        }
        return known;
      });
    const initial = await load(ids);
    if (!projectionCurrent()) return false;
    const { dirty, candidates } = await projectRecallBatch(
      disk ? createRecallProjection() : scan.projection,
      scan.room,
      ids,
      initial,
      scan.winners,
      ignored,
      mx,
      load,
      projectionCurrent,
      (source) => readDownloadedLongText(sessionId, source),
      bundledEdits,
      loadRelations,
      !!durable,
      winnersFor
    );
    const requeue = () => {
      if (!durable && roomCurrent(scan)) dirty.forEach((id) => scan.pending.add(id));
      return false;
    };
    if (!candidates || !projectionCurrent()) return requeue();
    const projected = await Promise.all(
      candidates
        .filter((doc) => durable || doc.sourceIds.every((id) => !scan.removed.has(id)))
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
    if (durable) {
      const sources: KeywordSourceWrite[] = [];
      await Promise.all(
        [...dirty].map(async (id) => {
          const event = initial.get(id);
          const receipt = await keywordWireReceipt(event);
          const summary = await keywordSummaryStamp(hints.get(id));
          if (!receipt && !summary) return;
          const parent = event && editTarget(event);
          const root =
            event && isThreadSummaryContent(event.getOriginalContent())
              ? recallThreadRootId(event)
              : undefined;
          sources.push({
            id,
            ...receipt,
            summary,
            ...(parent
              ? { owner: parent, relation: 'edit' }
              : root && root !== id
                ? { owner: root, relation: 'notice' }
                : {}),
          });
        })
      );
      if (!projectionCurrent()) return false;
      const result = await worker.send({
        action: 'commit',
        basis: durable.basis,
        entries: projected.flatMap((entry) => {
          if (entry.encrypted) return [];
          const proof = recallRevisionProof(entry, (id) => initial.get(id)?.event);
          return proof ? [{ entry, proof }] : [];
        }),
        cursor: durable.cursor,
        dirty: durable.dirty,
        sources,
        removeKeys: [...dirty].flatMap((id) => keywordKeys(roomId, id)),
      });
      if (!roomCurrent(scan)) return false;
      if (!result || result.unavailable) {
        fallback(scan);
        return false;
      }
      if (!result.state) return false; // A source or another tab won the CAS.
      durable.disk.state = result.state;
      scan.cursor = result.state.cursor;
      const stillLive = [...dirty].filter(
        (id) =>
          !scan.pending.has(id) &&
          (scan.volatile.has(id) || scan.liveTitles.has(id) || !!scan.room.findEventById(id))
      );
      if (projectionCurrent() && stillLive.length) await reconcile(scan, stillLive, false);
      return true;
    }
    if (disk) {
      dirty.forEach((id) => scan.volatile.add(id));
      mask(scan, dirty);
    }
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

  const fallback = (scan: RoomScan) => {
    const disk = scan.disk;
    if (!disk) return;
    scan.disk = undefined;
    scan.cacheOptional = true;
    scan.cursor = undefined;
    scan.projection = createRecallProjection();
    scan.ready = false;
    limited = true;
    void worker.send({ action: 'room', roomId: scan.room.roomId });
    if (scan.masked.size)
      void worker.send({ action: 'update', puts: [], removes: [], unmask: [...scan.masked] });
    scan.masked.clear();
    scan.volatile.clear();
    for (const [key, entry] of hydrated) if (entry.roomId === scan.room.roomId) remove(scan, key);
    flushRemoves();
    seedLive(scan);
  };
  const init = async (scan: RoomScan) => {
    scan.initialized = true;
    if (!scan.confirmed) return;
    const store = await openStorage();
    if (!store || !roomCurrent(scan)) return;
    const signature = await keywordSignature(mx, scan.room, ignored);
    const state = await beginKeywordRoom(store.db, store.gate, scan.room.roomId, signature, () =>
      roomCurrent(scan)
    );
    if (!state || !roomCurrent(scan)) return;
    scan.disk = { store, state, check: true, parked: false };
    scan.cursor = state.cursor;
    mask(scan, scan.pending);
  };
  const reconcile = async (scan: RoomScan, ids: string[], project = true) => {
    const disk = scan.disk;
    if (!disk) return project ? process(scan, ids) : true;
    const { room, epoch } = scan;
    const get = (id: string) => room.findEventById(id) ?? scan.live.get(id);
    const work = new Map(
      ids.map((id) => {
        const live = get(id);
        return [id, { live, edit: live?.replacingEvent() ?? getSyncedEdit(id, mx) }];
      })
    );
    const needed = [
      ...new Set([...ids, ...[...work.values()].flatMap(({ edit }) => edit?.getId() ?? [])]),
    ];
    const rows = await readKeywordSources(
      disk.store.db.transaction(KEYWORD_LINKS),
      room.roomId,
      needed
    );
    const receipts = new Map(rows.flatMap((row) => (row ? [[row.id, row] as const] : [])));
    const clean: string[] = [];
    const changedIds: string[] = [];
    await Promise.all(
      ids.map(async (id) => {
        const { live, edit } = work.get(id)!;
        const receipt = receipts.get(id);
        const same = await matchesKeywordSource(live, edit, receipt, receipts);
        const matchesTitle =
          !scan.liveTitles.has(id) ||
          receipt?.summary === (await keywordSummaryStamp(scan.winners.get(id)));
        if (same && matchesTitle && !scan.removed.has(id)) clean.push(id);
        else changedIds.push(id);
      })
    );
    if (!roomCurrent(scan) || epoch !== scan.epoch) return false;
    unmask(scan, clean);
    if (!project) {
      changedIds.filter((id) => !scan.volatile.has(id)).forEach((id) => scan.pending.add(id));
      return true;
    }
    return !changedIds.length || process(scan, changedIds);
  };
  const runDisk = async (scan: RoomScan, disk: Disk) => {
    const { db } = disk.store;
    const roomId = scan.room.roomId;
    const run = async () => {
      const txn = db.transaction([KEYWORD_STATE, KEYWORD_DIRTY]);
      const [basis, dirty] = await Promise.all([
        getKeywordRoom(txn, roomId),
        keywordDirtyPage(txn, roomId, DISK_PAGE),
      ]);
      if (!roomCurrent(scan)) return false;
      if (!basis || basis.epoch !== disk.state.epoch) {
        fallback(scan);
        return false;
      }
      disk.state = basis;
      scan.cursor = basis.cursor;
      disk.check = dirty.length > 0;
      if (!disk.check && basis.cursor === null) return true;
      if (!(await hasSpace())) {
        limited = true;
        disk.parked = true;
        scan.retryAt = Date.now() + 15000;
        return true;
      }
      disk.parked = false;
      if (dirty.length) {
        const ids = dirty.map(({ id }) => id);
        return process(scan, ids, { disk, basis, dirty: ids });
      }
      const page = await enqueueRecallHistoryScan(sessionId, () =>
        keywordSourcePage(db, roomId, basis.cursor ?? undefined, DISK_PAGE)
      );
      if (!roomCurrent(scan)) return false;
      return process(scan, page.ids, { disk, basis, dirty: [], cursor: page.next });
    };
    return navigator.locks?.request
      ? navigator.locks.request(
          `mindroom-keywords:${db.name}:${roomId}`,
          { ifAvailable: true },
          (lock) => {
            if (lock) return run();
            scan.retryAt = Date.now() + 300;
            return true;
          }
        )
      : run();
  };

  let retry: number | undefined;
  const schedule = () => {
    if (scheduled || signal.aborted) return;
    window.clearTimeout(retry);
    const now = Date.now();
    const work = [...rooms.values()].filter(
      (scan) =>
        !scan.initialized ||
        scan.cursor !== null ||
        scan.pending.size ||
        scan.disk?.check ||
        scan.complete === undefined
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
      const ids = [...scan.pending].slice(0, scan.confirmed ? DISK_PAGE : PAGE);
      let discarded = false;
      try {
        if (!roomCurrent(scan)) {
          if (rooms.get(scan.room.roomId) === scan) refreshRooms();
          return;
        }
        if (!scan.initialized) await init(scan);
        if (!roomCurrent(scan)) return;
        if (ids.length) {
          ids.forEach((id) => scan.pending.delete(id));
          discarded = !(await reconcile(scan, ids));
          if (discarded && roomCurrent(scan)) ids.forEach((id) => scan.pending.add(id));
        } else if (scan.disk && (scan.disk.check || scan.cursor !== null)) {
          discarded = !(await runDisk(scan, scan.disk));
        } else if (!scan.disk && scan.cursor !== null) {
          if (!scan.cursor) await ensureThreadSummaryStateLoaded(sessionId, scan.room.roomId);
          const after = scan.cursor;
          const page = await enqueueRecallHistoryScan(sessionId, () =>
            roomCurrent(scan)
              ? loadRoomOfflineEventBatch(sessionId, scan.room.roomId, after, PAGE, true)
              : Promise.resolve(undefined)
          ).catch((error: unknown) => {
            if (scan.cacheOptional) return undefined;
            scan.cacheOptional = true;
            throw error;
          });
          if (!page && scan.cacheOptional) {
            scan.cursor = null;
            limited = true;
          }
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
        if (
          !scan.ready &&
          (scan.cursor === null || scan.disk?.parked) &&
          !scan.pending.size &&
          (!scan.disk?.check || scan.disk.parked) &&
          roomCurrent(scan)
        ) {
          scan.ready = true;
          if (scan.disk)
            await worker.send({
              action: 'room',
              roomId: scan.room.roomId,
              epoch: scan.disk.state.epoch,
            });
          for (const key of scan.entries) {
            const entry = entries.get(key);
            if (entry && !entry.encrypted) onEntry(entry);
          }
        }
        if (scan.cursor === null && scan.complete === undefined && roomCurrent(scan)) {
          const epoch = scan.epoch;
          const complete = await scan.sources.complete().catch((error: unknown) => {
            if (!scan.cacheOptional) throw error;
            return false;
          });
          if (roomCurrent(scan) && epoch === scan.epoch) scan.complete = complete;
        }
        if ((scan.retryAt ?? 0) <= Date.now()) scan.retryAt = undefined;
      } catch {
        if (roomCurrent(scan)) {
          if (scan.disk) fallback(scan);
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
      if (!scan.disk) invalidate(scan, [...ids, ...(removed ?? [])], coverageChanged);
      else {
        scan.disk.check = true;
        if (coverageChanged) scan.complete = undefined;
        scan.epoch++;
        for (const id of [...ids, ...(removed ?? [])]) {
          for (const key of scan.dependents.get(id) ?? []) remove(scan, key);
        }
        flushRemoves();
        schedule();
        changed();
      }
    }
  );
  const unregisterLease = subscribeCacheStoreRevocation(sessionId, (roomId) => {
    if (!roomId) {
      storage = undefined;
      void worker.send({ action: 'storage' });
    }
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
      matchesEnum(event.getType(), EventType.RoomCreate) ||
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
    if (!scan || !id || event.status || !possibleKeywordSource(event)) return;
    if (scan.confirmed) scan.live.set(id, event);
    const affected = event.isRedaction()
      ? [...collectExplicitRedactedEventIds([event.event])][0]
      : editTarget(event);
    if (affected) {
      if (event.isRedaction()) scan.removed.add(affected);
      const notice = scan.room.findEventById(affected) ?? scan.live.get(affected);
      const root =
        notice && isThreadSummaryContent(notice.getOriginalContent()) && recallThreadRootId(notice);
      invalidate(scan, root ? [id, affected, root] : [id, affected]);
    } else if (scan.room.findEventById(id) === event) {
      const root = isThreadSummaryContent(event.getOriginalContent()) && recallThreadRootId(event);
      invalidate(scan, root ? [id, root] : [id]);
    } else scan.live.delete(id);
  };
  const onVisibility = () => {
    if (document.visibilityState !== 'visible') return;
    for (const scan of rooms.values()) if (scan.disk) scan.disk.check = true;
    schedule();
  };
  document.addEventListener('visibilitychange', onVisibility);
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
      (entries.get(entry.key) === entry || hydrated.get(entry.key) === entry) &&
      scan?.ready === true &&
      roomCurrent(scan) &&
      !ignored.has(entry.sender) &&
      (entries.get(entry.key) === entry || entry.sourceIds.every((id) => !scan.pending.has(id))) &&
      (entries.get(entry.key) === entry || !scan.masked.has(entry.key)) &&
      entry.sourceIds.every((id) => !scan.removed.has(id) && !isKnownRedactedEventId(scan.room, id))
    );
  };
  const remember = (entry: RecallEntry) => {
    const scan = rooms.get(entry.roomId);
    if (!scan) return undefined;
    const old = hydrated.get(entry.key);
    if (old && old.stamp === entry.stamp && current(old)) {
      hydrated.delete(old.key);
      hydrated.set(old.key, old);
      return old;
    }
    if (old) evictHydrated(old.key);
    hydrated.set(entry.key, entry);
    entry.sourceIds.forEach((id) => addTo(scan.dependents, id, entry.key));
    while (hydrated.size > HYDRATED) evictHydrated(hydrated.keys().next().value!);
    if (current(entry)) return entry;
    evictHydrated(entry.key);
    return undefined;
  };
  const search = async (query: RecallQuery, titlesOnly: boolean) => {
    const result = await worker.send({ action: 'search', query, titlesOnly });
    if (result?.unavailable && !signal.aborted) {
      rooms.forEach(fallback);
      storage = undefined;
      schedule();
    }
    return result?.ranks;
  };
  const semanticRooms = () =>
    [...rooms.values()]
      .filter((scan) => roomCurrent(scan) && !scan.encrypted && scan.ready)
      .map((scan) => scan.room.roomId);
  const resolve = async (keys: string[], context = false) => {
    const ready = [...rooms.values()].filter(
      (scan) => scan.disk && scan.ready && roomCurrent(scan)
    );
    const db = ready[0]?.disk?.store.db;
    const memory = (key: string) => entries.get(key);
    if (!db)
      return new Map(
        keys.flatMap((key) => {
          const entry = memory(key);
          return entry && current(entry) ? [[key, entry] as const] : [];
        })
      );
    try {
      const manifests = new Map(ready.map((scan) => [scan.room.roomId, scan.disk!.state.epoch]));
      const revisions = new Map(ready.map((scan) => [scan.room.roomId, scan.epoch]));
      const rows = await hydrateKeywordWinners(db, manifests, keys, memory, context);
      return new Map(
        [...rows].flatMap(([key, entry]) => {
          const scan = rooms.get(entry.roomId);
          const same =
            scan?.disk?.state.epoch === manifests.get(entry.roomId) &&
            scan?.epoch === revisions.get(entry.roomId);
          const accepted =
            memory(key) === entry
              ? current(entry)
                ? entry
                : undefined
              : same
                ? remember(entry)
                : undefined;
          return accepted ? [[key, accepted] as const] : [];
        })
      );
    } catch {
      ready.forEach(fallback);
      schedule();
      return new Map<string, RecallEntry>();
    }
  };
  const semanticCandidates = async (before?: KeywordTimeCursor) => {
    const ready = [...rooms.values()].filter(
      (scan) => scan.disk && scan.ready && roomCurrent(scan)
    );
    const db = ready[0]?.disk?.store.db;
    if (!db) return { entries: [], next: undefined };
    const manifests = new Map(ready.map((scan) => [scan.room.roomId, scan.disk!.state.epoch]));
    const { entries, next } = await newestKeywordEntries(db, manifests, DISK_PAGE, before);
    return {
      entries: entries.flatMap((entry) =>
        rooms.get(entry.roomId)?.disk?.state.epoch === manifests.get(entry.roomId)
          ? (remember(entry) ?? [])
          : []
      ),
      next,
    };
  };
  const stop = () => {
    if (signal.aborted) return;
    controller.abort();
    window.clearTimeout(retry);
    document.removeEventListener('visibilitychange', onVisibility);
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
    search,
    resolve,
    semanticRooms,
    semanticCandidates,
    coverage: (): RecallCoverage => ({
      rooms: rooms.size,
      titles:
        titles + [...rooms.values()].reduce((n, scan) => n + (scan.disk?.state.titles ?? 0), 0),
      passages:
        entries.size -
        titles +
        [...rooms.values()].reduce(
          (n, scan) => n + (scan.disk ? scan.disk.state.count - scan.disk.state.titles : 0),
          0
        ),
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
