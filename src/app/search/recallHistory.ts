import {
  ClientEvent,
  EventType,
  KnownMembership,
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
  createRecallKeywordSpaceReader,
  isConfirmedPlaintextRoom,
  openRecallKeywordHistory,
  readCachedRedactedEventIds,
  readRecallAccountAdmission,
  readRecallRoomAdmission,
  subscribeHistoryCacheChanges,
  type KeywordTimeCursor,
  type RecallKeywordHistoryAccess,
} from '../event-store/cache/recallRepository';
import {
  ensureThreadSummaryStateLoaded,
  getThreadSummaryStateSnapshot,
  subscribeToThreadSummaryState,
} from '../event-store/threads/threadSummaryState';
import { noteRecallMembershipLoss } from '../event-store/engine/activeSyncEngines';
import { subscribeAgentTrust } from '../matrix/protocol/agentTrustStore';
import { isClientDeactivated, onClientDeactivate } from '../matrix/client/closeClient';
import {
  collectExplicitRedactedEventIds,
  compareReplacementRevision,
  getReplacementRevision,
  isKnownRedactedEventId,
} from '../matrix/eventRevision';
import { getSameSenderBundledEdit } from '../matrix/editEvent';
import { matchesEnum } from '../lib/matchesEnum';
import type { ThreadSummaryInfo } from '../matrix/protocol/threadSummary';
import { recallRoomVisible, recallThreadRootId } from './recallSources';
import { recallPut } from './recallText';
import { addTo, createRecallProjection, editTarget, projectRecallBatch } from './recallProjection';
import { readDownloadedLongText } from '../event-store/cache/attachmentRepository';
import { createRecallRoomSources } from './recallRoomSources';
import { createRecallWorker } from './recallWorkerClient';
import type { RecallPut, RecallQuery } from './recallIndex';
import { recallRevisionProof, recallStamp } from './recallRevisionProof';

import {
  changedKeywordTrust,
  recallTargetKey,
  type KeywordEntry,
  type KeywordRoom,
  type KeywordSourceWrite,
} from '../event-store/cache/keywordEntries';
import { forEachSyncedEdit, getSyncedEdit } from '../matrix/client/syncedEdits';
import { isThreadSummaryContent } from '../matrix/protocol/threadSummary';
import {
  keywordKeys,
  keywordSignature,
  keywordSummaryStamp,
  keywordTrust,
  keywordWireReceipt,
  coveredKeywordEdits,
  matchesKeywordLive,
  observeKeywordSource,
  type KeywordObservation,
  possibleKeywordSource,
} from './recallKeywordHistory';

export type RecallEntry = KeywordEntry;
type Pressure = { revision: number; dirtyAfter?: string | null; cursor?: string | null };
type Disk = {
  store: RecallKeywordHistoryAccess;
  state: KeywordRoom;
  trust: string[];
  check: boolean;
  ramAfter: [number, string?];
  conflict?: 'epoch' | 'sender';
  foreground?: { visibility: number; query?: true };
  pressure?: Pressure;
};
type DurableBatch = {
  disk: Disk;
  basis: KeywordRoom;
  dirty: string[];
  reclaim: () => Promise<boolean>;
  cursor?: string | null;
};
type RoomScan = {
  room: Room;
  lease: CacheStoreWriteLease;
  encrypted: boolean;
  confirmed: boolean;
  initialized: boolean;
  disk?: Disk;
  masked: Set<string>;
  live: Map<string, MatrixEvent>;
  observed: Map<string, KeywordObservation & { titleRoot?: string }>;
  observedEdits: Map<string, Set<string>>;
  detached: Map<string, MatrixEvent>;
  liveTitles: Set<string>;
  cacheOptional?: boolean;
  cursor?: string | null;
  ready?: boolean;
  complete?: boolean;
  sources: ReturnType<typeof createRecallRoomSources>;
  retryAt?: number;
  removed: Set<string>;
  pending: Set<string>;
  reconciling?: string[];
  dependents: Map<string, Set<string>>;
  held: Set<WeakRef<RecallEntry>>;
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
export const DISK_PAGE = 24;
const DISK_RETRY_MS = 15000;
const SIDECAR_READ_FAILED = new Error('Downloaded sidecar read failed');
const deferSidecarRead = () => {
  throw SIDECAR_READ_FAILED;
};
const sameEntry = (row: RecallEntry, other?: RecallEntry) =>
  row.stamp === other?.stamp &&
  row.timestamp === other.timestamp &&
  row.evidenceStamp === other.evidenceStamp;
const noticeRoot = (event: MatrixEvent | undefined) =>
  event && isThreadSummaryContent(event.getOriginalContent())
    ? recallThreadRootId(event)
    : undefined;

export function startRecallHistory(
  mx: MatrixClient,
  sessionId: string,
  changed: () => void,
  onEntry: (entry: RecallEntry) => void,
  onRemove: (key: string) => void,
  selectedRoom?: () => string | undefined,
  keywordConsent?: { current: () => boolean; persisted: () => boolean | string | undefined },
  onDurableKeys?: (keys: string[]) => void
) {
  const worker = createRecallWorker();
  const budget = (window.matchMedia?.('(max-width: 600px)').matches ? 12 : 64) * 1024 * 1024;
  const controller = new AbortController();
  const { signal } = controller;
  const keywordActive = () => !signal.aborted && (keywordConsent?.current() ?? true);
  const rooms = new Map<string, RoomScan>();
  const fenced = new Set<string>();
  let admissionCheck: Promise<boolean> | undefined;
  const scrubbed = new WeakSet<Room>();
  const entries = new Map<string, RecallEntry>();
  type Authority = { scan: RoomScan; manifest?: string; epoch?: number };
  const hydrated = new WeakMap<RecallEntry, Authority>();
  // Track published rows weakly; one-use scans carry only their snapshot epoch.
  const collectHeld = new FinalizationRegistry<[RoomScan['held'], WeakRef<RecallEntry>]>(
    ([held, ref]) => held.delete(ref)
  );
  const trackHeld = (scan: RoomScan, entry: RecallEntry) => {
    const ref = new WeakRef(entry);
    scan.held.add(ref);
    collectHeld.register(entry, [scan.held, ref], ref);
  };
  const heldInRam = (scan: RoomScan, entry: RecallEntry) => {
    const authority = hydrated.get(entry);
    return authority?.scan === scan && authority.manifest === undefined;
  };
  const retireHeld = (scan: RoomScan, ref: WeakRef<RecallEntry>, entry?: RecallEntry) => {
    if (entry) hydrated.delete(entry);
    scan.held.delete(ref);
    collectHeld.unregister(ref);
  };
  const visitHeld = (scan: RoomScan, retire = (_entry: RecallEntry) => true) => {
    for (const ref of scan.held) {
      const entry = ref.deref();
      if (!entry || retire(entry)) retireHeld(scan, ref, entry);
    }
  };
  const invalidateHeld = (scan: RoomScan, ids: ReadonlySet<string>) =>
    visitHeld(scan, (entry) => ids.has(entry.eventId) || entry.sourceIds.some((id) => ids.has(id)));
  let storage: Promise<RecallKeywordHistoryAccess | undefined> | undefined;
  const availableSpace = createRecallKeywordSpaceReader(sessionId);
  const openStorage = () =>
    (storage ??= openRecallKeywordHistory(sessionId, keywordActive, keywordConsent?.persisted)
      .then(async (store) => {
        if (!store || !keywordActive()) return undefined;
        const ready = await worker.send({
          action: 'storage',
          name: store.name,
          gate: store.gate,
        });
        return ready && !ready.unavailable && keywordActive() ? store : undefined;
      })
      .catch(() => undefined));
  let titles = 0;
  let limited = false;
  let ignored = new Set(mx.getIgnoredUsers());
  let scheduled = false;
  let visibilityRevision = 0;
  const discardedRooms = new Set<RoomScan>();
  const removes = new Set<string>();
  const roomAdmitted = (scan: RoomScan) =>
    !signal.aborted &&
    recallRoomVisible(mx, scan.room) &&
    scan.encrypted === scan.room.hasEncryptionStateEvent() &&
    scan.confirmed === isConfirmedPlaintextRoom(scan.room) &&
    isCacheStoreWriteLeaseCurrent(scan.lease);
  const roomCurrent = (scan: RoomScan) =>
    rooms.get(scan.room.roomId) === scan && roomAdmitted(scan);

  const remove = (scan: RoomScan, key: string) => {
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
    removes.add(key);
    onRemove(key);
  };
  const mask = (scan: RoomScan, ids: Iterable<string>) => {
    if (!scan.disk) return;
    const keys: string[] = [];
    for (const id of ids) {
      if (scan.masked.has(id)) continue;
      scan.masked.add(id);
      keys.push(...keywordKeys(scan.room.roomId, id));
    }
    if (keys.length) void worker.send({ action: 'update', puts: [], removes: [], mask: keys });
  };
  const unmask = (
    scan: RoomScan,
    ids: ReadonlySet<string>,
    keepRam: ReadonlySet<string>,
    handoff: (entry: RecallEntry) => string | undefined
  ) => {
    const retired: string[] = [];
    for (const id of ids) {
      const masked = scan.masked.delete(id);
      scan.live.delete(id);
      const owner = scan.observed.get(id)?.owner;
      if (owner) {
        const edits = scan.observedEdits.get(owner);
        edits?.delete(id);
        if (!edits?.size) scan.observedEdits.delete(owner);
      }
      scan.observed.delete(id);
      scan.detached.delete(id);
      scan.liveTitles.delete(id);
      for (const key of keywordKeys(scan.room.roomId, id)) {
        const entry = entries.get(key);
        if (keepRam.has(id) && entry?.encrypted) continue;
        if (!masked && !entry) continue;
        if (entry && heldInRam(scan, entry)) {
          const manifest = handoff(entry);
          if (manifest !== undefined) hydrated.set(entry, { scan, manifest });
        }
        remove(scan, key);
        removes.add(key);
        retired.push(key);
      }
    }
    flushRemoves();
    return retired;
  };
  const invalidate = (scan: RoomScan, ids: Iterable<string>, coverageChanged = false) => {
    const affected = new Set(ids);
    invalidateHeld(scan, affected);
    mask(scan, affected);
    for (const id of affected) {
      scan.pending.add(id);
      const owner = scan.sources.replacementOwner(id);
      if (owner) scan.pending.add(owner);
      if (scan.removed.has(id)) scan.sources.forget(id);
      for (const key of scan.dependents.get(id) ?? []) {
        const entry = entries.get(key);
        if (entry) {
          scan.pending.add(entry.eventId);
          mask(scan, [entry.eventId]);
        }
        remove(scan, key);
      }
    }
    if (coverageChanged) scan.complete = undefined;
    if (scan.disk?.pressure) scan.retryAt = undefined;
    scan.epoch++;
    flushRemoves();
    schedule();
    changed();
  };
  const update = (puts: RecallPut[] = [], shadow = false) => {
    const mask = new Set(shadow ? puts.map(({ key }) => key) : []);
    const unmask = [...removes].filter((key) => {
      if (mask.has(key)) return false;
      const [, room, id] = JSON.parse(key) as [string, string, string];
      return !rooms.get(room)?.masked.has(id);
    });
    const result = worker.send({
      action: 'update',
      removes: [...removes],
      puts,
      mask: [...mask],
      unmask,
      budget,
    });
    removes.clear();
    return result;
  };
  const flushRemoves = () => {
    if (removes.size) void update();
  };
  const releaseMasks = (scan: RoomScan) => {
    const unmask = [...scan.masked].flatMap((id) => keywordKeys(scan.room.roomId, id));
    unmask.push(...scan.entries);
    scan.masked.clear();
    if (unmask.length) void worker.send({ action: 'update', puts: [], removes: [], unmask });
  };
  const dropRoom = (scan: RoomScan) => {
    discardedRooms.delete(scan);
    rooms.delete(scan.room.roomId);
    visitHeld(scan);
    scan.stopTitles();
    scan.sources.stop();
    scan.entries.forEach((key) => remove(scan, key));
    if (scan.disk) void worker.send({ action: 'room', roomId: scan.room.roomId });
    releaseMasks(scan);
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
  const reprojectionIds = (scan: RoomScan) => {
    const pending = new Set([
      ...scan.pending,
      ...(scan.reconciling ?? []),
      ...scan.masked,
      ...scan.live.keys(),
      ...scan.observed.keys(),
      ...scan.detached.keys(),
      ...scan.liveTitles,
    ]);
    for (const id of pending) {
      const seen = scan.observed.get(id);
      const event = scan.live.get(id) ?? scan.detached.get(id);
      const owner =
        seen?.owner ??
        (event && editTarget(event)) ??
        scan.sources.replacementOwner(id) ??
        scan.projection.editOwners.get(id);
      const root = seen?.titleRoot ?? noticeRoot(event) ?? scan.projection.noticeRoots.get(id);
      if (owner) pending.add(owner);
      if (root) pending.add(root);
    }
    return pending;
  };
  const updateRooms = (reproject?: (roomId: string) => boolean) => {
    if (signal.aborted) return;
    const overlays = reproject && new Map<Room, { scan: RoomScan; pending: Set<string> }>();
    rooms.forEach((scan, id) => {
      if (roomCurrent(scan)) {
        if (!reproject?.(id)) return;
        // Capture outstanding IDs before dropRoom clears the masks. Keep only the
        // live evidence in the new projection, never old entries or disk authority.
        if (keywordActive()) overlays?.set(scan.room, { scan, pending: reprojectionIds(scan) });
        dropRoom(scan);
        return;
      }
      const room = mx.getRoom(id);
      // The sync engine owns membership loss and deletion, even without a mounted search.
      if (
        !isClientDeactivated(mx) &&
        room &&
        matchesEnum(room.getMyMembership(), KnownMembership.Join) &&
        !recallRoomVisible(mx, room)
      ) {
        void discardRecallRoom(sessionId, id).catch(() => undefined);
      }
      dropRoom(scan);
    });
    const seedRooms: (() => void)[] = [];
    const seedEdits = new Map<string, RoomScan>();
    for (const room of mx.getRooms()) {
      if (rooms.has(room.roomId) || fenced.has(room.roomId) || !recallRoomVisible(mx, room))
        continue;
      if (scrubbed.has(room) && !room.hasEncryptionStateEvent()) continue;
      const { roomId } = room;
      const captured = overlays?.get(room);
      const carry =
        captured && keywordActive() && roomAdmitted(captured.scan) ? captured : undefined;
      const previous = carry?.scan;
      const removed = previous?.removed ?? new Set<string>();
      const scan: RoomScan = {
        room,
        lease: captureCacheStoreWriteLease(sessionId, roomId),
        encrypted: room.hasEncryptionStateEvent(),
        confirmed: isConfirmedPlaintextRoom(room),
        initialized: false,
        live: previous?.live ?? new Map(),
        observed: previous?.observed ?? new Map(),
        observedEdits: previous?.observedEdits ?? new Map(),
        detached: previous?.detached ?? new Map(),
        liveTitles: previous?.liveTitles ?? new Set(),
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
        pending: carry?.pending ?? new Set(),
        dependents: new Map(),
        held: new Set(),
        projection: createRecallProjection(),
        winners: previous?.disk ? previous.winners : new Map(),
        entries: new Set(),
        stopTitles: () => undefined,
        epoch: 0,
      };
      rooms.set(roomId, scan);
      if (!previous && scan.confirmed) seedEdits.set(roomId, scan);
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
        if (!previous?.disk) seedLive(scan);
      });
    }
    if (seedEdits.size && keywordActive()) {
      // An unopened thread's edit may have arrived before Recall and be on no timeline.
      // Check the target's receipt first so an already folded edit does not need projection.
      forEachSyncedEdit(mx, (edit, target) => {
        const roomId = edit.getRoomId();
        const scan = roomId ? seedEdits.get(roomId) : undefined;
        const id = edit.getId();
        if (scan && id && !edit.status && !isKnownRedactedEventId(scan.room, id)) {
          scan.pending.add(target);
        }
      });
    }
    seedRooms.forEach((seed) => seed());
    schedule();
    changed();
  };
  const refreshRooms = () => updateRooms();
  const reprojectRooms = (roomId?: string) => updateRooms((id) => !roomId || id === roomId);
  const scrubPlaintextRoom = (roomId: string) => {
    // Do not rebuild stale plaintext or tear down an already encrypted RAM index.
    const scan = rooms.get(roomId);
    if (scan?.encrypted && roomCurrent(scan)) return false;
    const room = mx.getRoom(roomId);
    if (room && !room.hasEncryptionStateEvent()) scrubbed.add(room);
    if (!scan) return false;
    dropRoom(scan);
    return true;
  };
  const revalidateMembership = () => {
    if (admissionCheck) return admissionCheck;
    const check: Promise<boolean> = readRecallAccountAdmission(sessionId)
      .then((admission) => {
        if (!admission || signal.aborted || admissionCheck !== check) return false;
        const { losses, encrypted } = admission;
        const next = new Set(losses.map(({ roomId }) => roomId));
        let changed = false;
        for (const id of fenced) {
          if (!next.has(id)) {
            fenced.delete(id);
            changed = true;
          }
        }
        for (const { roomId: id, generation } of losses) {
          fenced.add(id);
          noteRecallMembershipLoss(mx, id, generation);
          const scan = rooms.get(id);
          if (scan) {
            dropRoom(scan);
            changed = true;
          }
        }
        for (const id of encrypted) {
          if (rooms.has(id) && scrubPlaintextRoom(id)) changed = true;
        }
        if (changed) refreshRooms();
        return !signal.aborted && admissionCheck === check;
      })
      .catch(() => false)
      .finally(() => {
        if (admissionCheck === check) admissionCheck = undefined;
      });
    return (admissionCheck = check);
  };
  const initialAdmission = revalidateMembership();
  const recheckRoomMembership = (roomId: string, lost: boolean) => {
    // A read started before this commit must not reopen the room.
    admissionCheck = undefined;
    if (lost) fenced.add(roomId);
    const scan = rooms.get(roomId);
    if (scan) dropRoom(scan);
    void revalidateMembership();
    refreshRooms();
  };
  const admitRoom = async (scan: RoomScan, allowUnavailable = false) => {
    const { roomId } = scan.room;
    const admission = await readRecallRoomAdmission(sessionId, roomId).catch((error: unknown) => {
      if (!allowUnavailable) throw error;
      scan.cacheOptional = true;
    });
    if (!roomCurrent(scan)) return false;
    if (admission?.left) {
      recheckRoomMembership(roomId, true);
      return false;
    }
    if (admission?.encrypted && !scan.encrypted) {
      if (scrubPlaintextRoom(roomId)) refreshRooms();
      return false;
    }
    return true;
  };

  const markStale = (scan: RoomScan, disk: Disk) => {
    if (disk.conflict === 'epoch') return false;
    disk.conflict = 'epoch';
    visitHeld(scan);
    scan.epoch++;
    return true;
  };
  const clearConflict = (disk: Disk) => {
    disk.conflict = undefined;
    if (disk.foreground?.query) disk.foreground = undefined;
  };
  const parkForPeerEpoch = (scan: RoomScan, disk: Disk, state: KeywordRoom) => {
    if (state.epoch === disk.state.epoch || !changedKeywordTrust(disk.trust, state.trust).size)
      return false;
    // Do not adopt a peer's authority or replay this room into memory. Its disk rows
    // cannot be read with our old epoch. Retry on visibility, work, or new local trust.
    markStale(scan, disk);
    disk.check = true;
    scan.retryAt = Date.now() + DISK_RETRY_MS;
    return true;
  };
  const adoptDiskState = async (scan: RoomScan, disk: Disk, state: KeywordRoom) => {
    if (disk.state.epoch !== state.epoch) disk.ramAfter = [0];
    if (disk.state.epoch !== state.epoch && scan.ready) {
      visitHeld(scan);
      const ack = await worker.send({ action: 'room', roomId: state.roomId, epoch: state.epoch });
      if (!roomCurrent(scan) || scan.disk !== disk) return false;
      if (!ack || ack.unavailable) {
        await fallback(scan);
        return false;
      }
    }
    disk.state = state;
    if (
      disk.conflict === 'epoch' ||
      (disk.conflict === 'sender' && !changedKeywordTrust(disk.trust, state.trust).size)
    ) {
      clearConflict(disk);
    }
    return true;
  };
  const syncedSource = (id: string, owner?: string) => {
    const edit = owner ? getSyncedEdit(owner, mx) : undefined;
    return edit?.getId() === id ? edit : undefined;
  };
  const liveInput = (scan: RoomScan, id: string) =>
    scan.live.get(id) ?? scan.detached.get(id) ?? syncedSource(id, scan.observed.get(id)?.owner);
  const releaseDetached = (scan: RoomScan, ids: Iterable<string>) => {
    for (const id of ids) if (!scan.dependents.has(id)) scan.detached.delete(id);
  };
  const process = async (
    scan: RoomScan,
    ids: string[],
    mode?: DurableBatch | 'pressure' | 'ram' | 'rebase'
  ) => {
    const pressure = mode === 'pressure';
    const ram = mode === 'ram';
    const durable = typeof mode === 'object' ? mode : undefined;
    const committed = !!durable || ram;
    const epoch = scan.epoch;
    const batchCurrent = () => epoch === scan.epoch;
    const projectionCurrent = () => roomCurrent(scan) && batchCurrent();
    const bundledEdits = new Map<string, MatrixEvent>();
    const load = async (needed: string[]) => {
      const raw = await scan.sources.read(needed).catch((error: unknown) => {
        if (!scan.cacheOptional || durable) throw error;
        return new Map();
      });
      const events = await scan.sources.adapt(
        needed,
        raw,
        bundledEdits,
        batchCurrent,
        committed,
        scan.cacheOptional,
        (id) => liveInput(scan, id)
      );
      if (!committed && scan.observedEdits.size) {
        for (const id of needed) {
          const owner = scan.observed.get(id)?.owner;
          if (
            !owner ||
            scan.room.findEventById(id) ||
            liveInput(scan, id) ||
            scan.removed.has(id) ||
            isKnownRedactedEventId(scan.room, id)
          )
            continue;
          // An unopened thread can still show this edit after the synced lookup moves on.
          // Treat it as a source, not as a live lookup that bypasses the wire check below.
          const edit = scan.room.findEventById(owner)?.replacingEvent();
          if (edit?.getId() === id && !edit.status && !edit.isRedacted()) events.set(id, edit);
        }
      }
      return events;
    };
    const disk = scan.disk;
    const roomId = scan.room.roomId;
    let hints: ReadonlyMap<string, ThreadSummaryInfo> = new Map();
    const winnersFor =
      disk &&
      (async (targets: string[]) => {
        const cached: Map<string, ThreadSummaryInfo> = await disk.store.titleHints(roomId, targets);
        if (!committed)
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
        const known = await disk.store.ownedSources(roomId, targets);
        if (committed) return known;
        for (const owner of targets) {
          for (const id of scan.observedEdits.get(owner) ?? [])
            known.push({ id, owner, relation: 'edit' });
        }
        const owners = new Set(targets);
        for (const [id, event] of scan.live) {
          const edit = editTarget(event);
          const root = noticeRoot(event);
          if (edit && owners.has(edit)) known.push({ id, owner: edit, relation: 'edit' });
          else if (root && owners.has(root)) known.push({ id, owner: root, relation: 'notice' });
        }
        return known;
      });
    const initial = await load(ids);
    if (!projectionCurrent()) return false;
    const batch = await projectRecallBatch(
      committed ? createRecallProjection() : scan.projection,
      scan.room,
      ids,
      initial,
      scan.winners,
      ignored,
      mx,
      load,
      projectionCurrent,
      (source) =>
        readDownloadedLongText(
          sessionId,
          source,
          committed || pressure ? deferSidecarRead : undefined
        ),
      bundledEdits,
      loadRelations,
      committed,
      winnersFor
    ).catch((error: unknown) => {
      if (error !== SIDECAR_READ_FAILED) throw error;
      // Retry before advancing any source, dirty, or sparse restoration checkpoint.
      if (projectionCurrent()) scan.retryAt = Date.now() + DISK_RETRY_MS;
    });
    if (!batch) return false;
    const { dirty, candidates } = batch;
    const requeue = () => {
      if (!durable && !pressure && roomCurrent(scan)) dirty.forEach((id) => scan.pending.add(id));
      return false;
    };
    if (!candidates || !projectionCurrent()) return requeue();
    const ramIds = ram ? new Set(ids) : undefined;
    // Without a reader for a released revision, do not turn an older cached copy into a RAM hit.
    const unsupported = new Set<string>();
    if (!committed && scan.observed.size) {
      const inputs = new Set([...dirty, ...initial.keys()]);
      for (const id of inputs) {
        for (const edit of scan.observedEdits.get(id) ?? []) inputs.add(edit);
      }
      await Promise.all(
        [...inputs].map(async (id) => {
          const seen = scan.observed.get(id);
          if (!seen || scan.removed.has(id) || isKnownRedactedEventId(scan.room, id)) return;
          if (scan.room.findEventById(id) || liveInput(scan, id)) return;
          const source = initial.get(id);
          if (!source || !matchesKeywordLive(seen, (await observeKeywordSource(id, source)).wire)) {
            unsupported.add(id);
          }
        })
      );
    }
    const supports = (doc: (typeof candidates)[number]) =>
      doc.sourceIds.every((id) => {
        if (unsupported.has(id)) return false;
        const source = initial.get(id);
        const revision = [
          initial.get(doc.revision)?.event,
          bundledEdits.get(id)?.event,
          source?.replacingEvent()?.event,
          source && getSameSenderBundledEdit(source.event),
          getSyncedEdit(id, mx)?.event,
        ].find((edit) => edit?.event_id === doc.revision);
        const winner = getReplacementRevision(source?.getSender(), revision);
        for (const edit of scan.observedEdits.get(id) ?? []) {
          if (!unsupported.has(edit)) continue;
          const seen = scan.observed.get(edit)!;
          if (
            seen.revision &&
            seen.sender === source?.getSender() &&
            (!winner ||
              winner.eventId === edit ||
              compareReplacementRevision(winner, seen.revision) <= 0)
          )
            return false;
        }
        return true;
      });
    let projected = await Promise.all(
      candidates
        .filter((doc) => !ramIds || (doc.encrypted && ramIds.has(doc.eventId)))
        .filter((doc) => durable || doc.sourceIds.every((id) => !scan.removed.has(id)))
        .filter((doc) => !unsupported.size || supports(doc))
        .map(async (doc): Promise<RecallEntry> => {
          const proof = !doc.encrypted && recallRevisionProof(doc, (id) => initial.get(id)?.event);
          const [textStamp, evidenceStamp] = await Promise.all([
            recallStamp([1, doc.sourceIds, doc.revision, doc.text]),
            proof ? recallStamp([...proof]) : undefined,
          ]);
          return {
            ...doc,
            key: recallTargetKey(doc.kind, doc.roomId, doc.eventId),
            stamp: textStamp,
            evidenceStamp,
          };
        })
    );
    if (!projectionCurrent()) return requeue();
    if (durable) {
      const disagreement = changedKeywordTrust(durable.disk.trust, durable.basis.trust);
      if (
        disagreement.size &&
        [...initial.values()].some((event) => disagreement.has(event.getSender() ?? ''))
      ) {
        // A peer claimed a different decision before any receipt existed. Unrelated pages
        // can still commit, but this page must not acknowledge dirty rows or move coverage.
        durable.disk.conflict = 'sender';
        scan.retryAt = Date.now() + DISK_RETRY_MS;
        return durable.reclaim();
      }
      const sources: KeywordSourceWrite[] = [];
      const ramOwners = new Set(
        projected.filter(({ encrypted }) => encrypted).map(({ eventId }) => eventId)
      );
      await Promise.all(
        // Owners and omitted projections can depend on raw rows loaded through a relation
        // or title hint before their own source page reaches those rows.
        [...new Set([...dirty, ...initial.keys()])].map(async (id) => {
          const event = initial.get(id);
          const receipt = await keywordWireReceipt(event);
          const summary = await keywordSummaryStamp(hints.get(id));
          if (!receipt && !summary) return;
          const parent = event && editTarget(event);
          const root = noticeRoot(event);
          sources.push({
            id,
            ...receipt,
            summary,
            ...(ramOwners.has(id) ? { ramOnly: true } : {}),
            ...(parent
              ? { owner: parent, relation: 'edit' }
              : root && root !== id
                ? { owner: root, relation: 'notice' }
                : {}),
          });
        })
      );
      const allowance = await availableSpace();
      if (!projectionCurrent()) return false;
      if (!keywordActive()) return false;
      if (!allowance || allowance.bytes <= 0) {
        park(scan, durable.disk, durable.basis);
        return true;
      }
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
        maxDelta: allowance.bytes,
      });
      if (!roomCurrent(scan) || scan.disk !== durable.disk) return false;
      if (!result || result.unavailable) {
        await fallback(scan);
        return false;
      }
      if (result.parked) {
        park(scan, durable.disk, durable.basis);
        return true;
      }
      if (!result.state) return false; // A source or another tab won the CAS.
      allowance.bytes -= result.state.bytes - durable.basis.bytes;
      if (parkForPeerEpoch(scan, durable.disk, result.state)) return true;
      scan.epoch++;
      if (!(await adoptDiskState(scan, durable.disk, result.state))) return false;
      // A local CAS with no RAM projections cannot have added a marker to its revision.
      const { ramAfter } = durable.disk;
      if (!ramOwners.size && ramAfter.length === 1 && ramAfter[0] === result.state.revision)
        durable.disk.ramAfter = [result.state.revision + 1];
      if (durable.disk.pressure) durable.disk.pressure.revision = result.state.revision;
      await verifyHeld(scan, dirty);
      if (!roomCurrent(scan)) return false;
      const affected = [...dirty].filter((id) => hasOverlay(scan, id));
      const overlays = new Set(
        affected.flatMap((id) =>
          keywordKeys(roomId, id).filter((key) => scan.masked.has(id) || entries.has(key))
        )
      );
      if (affected.length && !(await reconcile(scan, affected, false))) durable.disk.check = true;
      if (onDurableKeys && durable.dirty.length && scan.ready && roomCurrent(scan)) {
        const admitted = new Set(result.admitted);
        onDurableKeys(
          projected
            .filter(
              ({ key, eventId }) =>
                admitted.has(key) && !overlays.has(key) && !hasOverlay(scan, eventId)
            )
            .map(({ key }) => key)
        );
      }
      return true;
    }
    if (disk && pressure) {
      // An unindexed relation can lead back to an already indexed target.
      // Keep an identical disk posting instead of counting it a second time in RAM.
      const rows = await diskEntries(scan, [...dirty]);
      if (!projectionCurrent()) return requeue();
      projected = projected.filter((entry) => {
        const existing = rows.get(entry.key);
        if (scan.masked.has(entry.eventId)) return true;
        if (existing?.stamp === entry.stamp) return false;
        if (existing) mask(scan, [entry.eventId]);
        return true;
      });
    }
    const consume = (id: string, event: MatrixEvent) =>
      observeKeywordSource(id, event).then((seen) => ({ seen, event }));
    const consumed =
      disk && !ram
        ? await Promise.all(
            ids.flatMap((id) => {
              const event = scan.live.get(id);
              const inputs = event ? [consume(id, event)] : [];
              // A pre-mount edit can affect projection without having passed through onEvent.
              const edit = pressure ? undefined : getSyncedEdit(id, mx);
              const editId = edit?.getId();
              if (
                edit &&
                editId &&
                !edit.status &&
                edit.getRoomId() === roomId &&
                !scan.live.has(editId) &&
                !scan.observed.has(editId) &&
                !scan.removed.has(editId) &&
                !isKnownRedactedEventId(scan.room, editId)
              ) {
                inputs.push(consume(editId, edit));
              }
              return inputs;
            })
          )
        : [];
    if (!projectionCurrent()) return requeue();
    if (disk && !pressure && !ram) mask(scan, [...dirty, ...consumed.map(({ seen }) => seen.id)]);
    const retained = mode === 'rebase' ? new Set<string>() : undefined;
    if (retained) {
      // A pre-commit reconciliation can reproject an identical RAM winner before promotion.
      projected = projected.filter((next) => {
        const entry = entries.get(next.key);
        if (!entry || !heldInRam(scan, entry) || !sameEntry(entry, next)) return true;
        retained.add(entry.key);
        return false;
      });
    }
    for (const id of ramIds ?? dirty)
      for (const key of keywordKeys(roomId, id))
        if (!retained?.has(key) && (!ram || entries.get(key)?.encrypted)) remove(scan, key);
    const updates = projected.map(recallPut);
    if (updates.length || removes.size) {
      const result = await update(updates, !!disk);
      const admitted = new Set(result?.admitted);
      if (admitted.size !== projected.length || !result || result.evicted?.length) limited = true;
      for (const key of result?.evicted ?? []) {
        const entry = entries.get(key);
        const scan = entry && rooms.get(entry.roomId);
        if (scan) {
          remove(scan, key);
          releaseDetached(scan, entry.sourceIds);
        }
      }
      if (!projectionCurrent()) {
        updates.forEach(({ key }) => removes.add(key));
        flushRemoves();
        return requeue();
      }
      updates.forEach(({ key }) => {
        if (!admitted.has(key)) removes.add(key);
      });
      flushRemoves();
      for (const entry of projected) {
        if (!admitted.has(entry.key)) continue;
        entries.set(entry.key, entry);
        scan.entries.add(entry.key);
        if (entry.kind === 'title') titles++;
        entry.sourceIds.forEach((id) => addTo(scan.dependents, id, entry.key));
        if (scan.ready && !entry.encrypted) onEntry(entry);
      }
    }
    // A current projection consumes inputs, not the mask's obligation to prove the same revision.
    // Only detached edits still needed by an admitted posting get extra wrapper ownership.
    for (const { seen, event } of consumed) {
      const { id, owner } = seen;
      scan.live.delete(id);
      const before = scan.observed.get(id)?.owner;
      if (before && before !== owner) {
        const edits = scan.observedEdits.get(before);
        edits?.delete(id);
        if (!edits?.size) scan.observedEdits.delete(before);
      }
      scan.observed.set(id, { ...seen, titleRoot: noticeRoot(event) });
      if (owner) {
        addTo(scan.observedEdits, owner, id);
        if (scan.dependents.has(id) && !scan.room.findEventById(id) && !syncedSource(id, owner)) {
          scan.detached.set(id, event);
        } else scan.detached.delete(id);
      }
    }
    if (disk) releaseDetached(scan, [...dirty, ...initial.keys()]);
    if (!disk)
      for (const id of ids) {
        scan.live.delete(id);
        scan.liveTitles.delete(id);
      }
    return true;
  };

  const fallback = async (scan: RoomScan) => {
    const disk = scan.disk;
    if (!disk || !(await admitRoom(scan, true)) || scan.disk !== disk) return;
    scan.disk = undefined;
    scan.epoch++;
    visitHeld(scan);
    scan.cacheOptional = true;
    scan.cursor = undefined;
    scan.projection = createRecallProjection();
    scan.ready = false;
    limited = true;
    void worker.send({ action: 'room', roomId: scan.room.roomId });
    releaseMasks(scan);
    for (const id of [...scan.live.keys(), ...scan.detached.keys()]) scan.pending.add(id);
    seedLive(scan);
  };
  const init = async (scan: RoomScan) => {
    scan.initialized = true;
    await initialAdmission;
    if (!roomCurrent(scan)) return;
    const store = scan.confirmed ? await openStorage() : undefined;
    if (!roomCurrent(scan)) return;
    const trust = store ? keywordTrust(mx, scan.room) : [];
    const state =
      store &&
      (await store
        .beginRoom(
          scan.room.roomId,
          await keywordSignature(ignored),
          () => keywordActive() && roomCurrent(scan),
          trust
        )
        .catch(() => undefined));
    if (!roomCurrent(scan)) return;
    if (!store || !state) {
      await admitRoom(scan, true);
      return;
    }
    scan.disk = { store, state, trust, check: true, ramAfter: [0] };
    mask(scan, scan.pending);
  };
  const hasOverlay = (scan: RoomScan, id: string) =>
    scan.masked.has(id) || keywordKeys(scan.room.roomId, id).some((key) => entries.has(key));
  const readDiskEntries = (
    store: RecallKeywordHistoryAccess,
    manifests: ReadonlyMap<string, string>,
    keys: string[]
  ) => store.hydrateWinners(manifests, keys, () => undefined, false);
  const diskEntries = (scan: RoomScan, ids: string[], epoch?: string) => {
    const disk = scan.disk!;
    const roomId = scan.room.roomId;
    return readDiskEntries(
      disk.store,
      new Map([[roomId, epoch ?? disk.state.epoch]]),
      ids.flatMap((id) => keywordKeys(roomId, id))
    );
  };
  const checkHeld = async (
    scans: ReadonlyMap<RoomScan, string>,
    includes: (entry: RecallEntry) => boolean,
    requested: RecallEntry[] = []
  ) => {
    const held = new Map<RecallEntry, { authority: Authority; ref?: WeakRef<RecallEntry> }>();
    const capture = (entry: RecallEntry, ref?: WeakRef<RecallEntry>) => {
      if (!includes(entry) || entries.get(entry.key) === entry) return;
      const authority = hydrated.get(entry);
      if (authority?.manifest !== undefined && scans.get(authority.scan) === authority.manifest)
        held.set(entry, { authority, ref });
    };
    requested.forEach((entry) => capture(entry));
    for (const scan of scans.keys()) {
      for (const ref of scan.held) {
        const entry = ref.deref();
        if (entry) capture(entry, ref);
      }
    }
    if (!held.size) return false;
    // Compare snapshots of the same key independently, and never retire a later read.
    const rows = await readDiskEntries(
      scans.keys().next().value!.disk!.store,
      new Map([...scans].map(([scan, manifest]) => [scan.room.roomId, manifest])),
      [...new Set([...held.keys()].map(({ key }) => key))]
    );
    let retired = false;
    for (const [entry, { authority, ref }] of held) {
      if (
        hydrated.get(entry) !== authority ||
        entries.get(entry.key) === entry ||
        sameEntry(entry, rows.get(entry.key))
      )
        continue;
      if (ref) retireHeld(authority.scan, ref, entry);
      else hydrated.delete(entry);
      retired = true;
    }
    return retired;
  };
  const verifyHeld = (scan: RoomScan, ids?: ReadonlySet<string>) =>
    checkHeld(new Map([[scan, scan.disk!.state.epoch]]), ({ eventId }) => !ids || ids.has(eventId));
  const reconcile = async (
    scan: RoomScan,
    ids: string[],
    project = true,
    manifestEpoch?: string,
    rebased = false
  ): Promise<boolean> => {
    const disk = scan.disk;
    if (!disk) return project ? process(scan, ids) : true;
    const { room, epoch } = scan;
    const manifest = manifestEpoch ?? disk.state.epoch;
    const get = (id: string) => room.findEventById(id) ?? liveInput(scan, id);
    const work = new Map(
      ids.map((id) => {
        const live = get(id);
        const edits = [live?.replacingEvent(), getSyncedEdit(id, mx)].filter(
          (event): event is MatrixEvent => !!event
        );
        const released = scan.observedEdits.get(id) ?? new Set<string>();
        released.forEach((edit) => {
          const event = get(edit);
          if (event) edits.push(event);
        });
        return [id, { live, edits: new Set(edits), released }] as const;
      })
    );
    const checkRedacted = new Set(ids.filter((id) => scan.removed.has(id)));
    for (const [owner, { released }] of work) {
      for (const id of released) if (scan.masked.has(id)) checkRedacted.add(id).add(owner);
    }
    for (const [id, event] of scan.live) {
      const owner = editTarget(event);
      const target = owner ? work.get(owner) : undefined;
      if (!owner || !target) continue;
      target.edits.add(event);
      if (scan.masked.has(id)) checkRedacted.add(id).add(owner);
    }
    const needed = [
      ...new Set([
        ...ids,
        ...[...work.values()].flatMap(({ edits, released }) => [
          ...released,
          ...[...edits].flatMap((edit) => edit.getId() ?? []),
        ]),
      ]),
    ];
    const [{ receipts, queued }, docs, redacted] = await Promise.all([
      disk.store.reconcileSources(room.roomId, needed, needed),
      ids.some((id) => keywordKeys(room.roomId, id).some((key) => entries.has(key)))
        ? diskEntries(scan, ids, manifest)
        : undefined,
      readCachedRedactedEventIds(sessionId, room.roomId, [...checkRedacted]),
    ]);
    const dirty = new Set(needed.filter((_, i) => queued[i] !== undefined));
    const pending = (id: string) => dirty.has(id) || scan.pending.has(id);
    const blocked = (id: string) =>
      pending(id) || scan.removed.has(id) || redacted.has(id) || isKnownRedactedEventId(room, id);
    const readOwner = async (id: string, winner: string) => {
      const [{ queued }, raw, tombstones] = await Promise.all([
        disk.store.reconcileSources(room.roomId, [], [winner]),
        scan.sources.read([id]),
        readCachedRedactedEventIds(sessionId, room.roomId, [winner]),
      ]);
      return queued[0] === undefined && !tombstones.has(winner) ? raw.get(id) : undefined;
    };
    const clean = new Set<string>();
    const keepRam = new Set<string>();
    const restoreRam: string[] = [];
    const changedIds: string[] = [];
    const rebase: string[] = [];
    await Promise.all(
      ids.map(async (id) => {
        const { live, edits, released } = work.get(id)!;
        const observed = live ? await observeKeywordSource(id, live) : scan.observed.get(id);
        const receipt = receipts.get(id);
        const matchesEntries = keywordKeys(room.roomId, id).every((key) => {
          const local = entries.get(key);
          return (
            !local ||
            (local.encrypted && !!receipt?.ramKey) ||
            local.stamp === docs?.get(key)?.stamp
          );
        });
        const matchesTitle =
          !scan.liveTitles.has(id) ||
          receipt?.summary === (await keywordSummaryStamp(scan.winners.get(id)));
        const removed = scan.removed.has(id) && redacted.has(id);
        if (
          dirty.has(id) ||
          !matchesTitle ||
          (!removed && (scan.removed.has(id) || !matchesKeywordLive(observed, receipt)))
        ) {
          changedIds.push(id);
          return;
        }
        const liveEdits = await Promise.all(
          [...edits].flatMap((event) => {
            const edit = event.getId();
            return edit ? [observeKeywordSource(edit, event)] : [];
          })
        );
        const readEdits = new Set(liveEdits.map(({ id }) => id));
        const known = [
          ...liveEdits,
          ...[...released].flatMap((edit) => {
            const seen = scan.observed.get(edit);
            return seen && !readEdits.has(edit) ? [seen] : [];
          }),
        ];
        const folded = removed
          ? []
          : await coveredKeywordEdits(known, receipt, receipts, readOwner);
        const winner = receipt?.bundle?.eventId;
        if (
          !folded ||
          (winner &&
            folded.length &&
            (blocked(id) ||
              blocked(winner) ||
              folded.some(blocked) ||
              known.some((edit) => pending(edit.id))))
        ) {
          changedIds.push(id);
          return;
        }
        if (!matchesEntries && !removed) {
          if (!project && !rebased) rebase.push(id);
          else changedIds.push(id);
          return;
        }
        for (const source of folded) {
          if (scan.masked.has(source)) clean.add(source);
        }
        clean.add(id);
        if (receipt?.ramKey && !removed) {
          keepRam.add(id);
          // Only queued invalidations can replenish a missing RAM message, not overlay checks.
          if (
            project &&
            !blocked(id) &&
            !entries.has(recallTargetKey('message', room.roomId, id))
          ) {
            const [, revision] = receipt.ramKey;
            const [after, last] = disk.ramAfter;
            if (revision < after || (revision === after && last !== undefined && id <= last)) {
              restoreRam.push(id);
            } else {
              // Let the sparse pass discover a marker it has not visited yet.
              disk.check = true;
            }
          }
        }
      })
    );
    if (!roomCurrent(scan) || epoch !== scan.epoch) return false;
    const retired = unmask(scan, clean, keepRam, (entry) => {
      // Only a held RAM row proven identical in the current clean manifest can inherit authority.
      if (
        scan.disk === disk &&
        disk.conflict !== 'epoch' &&
        manifest === disk.state.epoch &&
        sameEntry(entry, docs?.get(entry.key)) &&
        !blocked(entry.eventId) &&
        entry.sourceIds.every((id) => !blocked(id) && (!scan.masked.has(id) || clean.has(id)))
      )
        return manifest;
      return undefined;
    });
    // The accepted posting replaces the overlay, regardless of which tab committed it.
    if (scan.ready && manifest === disk.state.epoch && retired.length) onDurableKeys?.(retired);
    // A newly committed relation can supersede RAM even when the live original still matches.
    if (rebase.length)
      return (
        (await process(scan, rebase, 'rebase')) && reconcile(scan, rebase, false, manifest, true)
      );
    if (!project) return true;
    const remaining = changedIds.filter((id) => !clean.has(id));
    if (remaining.length && !(await process(scan, remaining))) return false;
    if (!restoreRam.length) return true;
    if (!roomCurrent(scan) || epoch !== scan.epoch) return false;
    // Retirement unmasks the committed title; only the restored message shadows disk again.
    const owners = restoreRam.filter((id) => !scan.masked.has(id));
    return !owners.length || process(scan, owners, 'ram');
  };
  const pressureDone = (pressure: Pressure | undefined) =>
    pressure?.cursor === null && pressure.dirtyAfter === null;
  const park = (scan: RoomScan, disk: Disk, basis: KeywordRoom) => {
    const pressure = (disk.pressure ??= { revision: basis.revision, cursor: basis.cursor });
    // Keep already projected coverage while waiting to sample space again.
    if (pressureDone(pressure)) scan.retryAt = Date.now() + DISK_RETRY_MS;
    return pressure;
  };
  const ramPending = (disk: Disk) => disk.ramAfter[0] <= disk.state.revision;
  const diskHasWork = (disk: Disk) =>
    disk.check || disk.state.cursor !== null || !!disk.pressure || ramPending(disk);
  const sourcePage = async (scan: RoomScan, after?: string | null) => {
    const { roomId } = scan.room;
    const disk = scan.disk;
    if (!disk && !after) await ensureThreadSummaryStateLoaded(sessionId, roomId);
    return enqueueRecallHistoryScan(sessionId, async () => {
      if (!roomCurrent(scan)) return;
      if (disk) return disk.store.sourcePage(roomId, after ?? undefined, DISK_PAGE);
      const page = await loadRoomOfflineEventBatch(
        sessionId,
        roomId,
        after ?? undefined,
        PAGE,
        true
      );
      return {
        ids: page.events.flatMap(({ event_id }) => event_id ?? []),
        next: page.nextEventId ?? null,
      };
    });
  };
  const runDisk = async (scan: RoomScan, disk: Disk) => {
    const { store } = disk;
    const roomId = scan.room.roomId;
    const reclaim = async () => {
      const activation = disk.foreground;
      const confirmed = () =>
        activation?.visibility === visibilityRevision &&
        document.visibilityState === 'visible' &&
        keywordActive() &&
        roomCurrent(scan);
      if (!confirmed()) return true;
      // Spend the foreground attempt only on a real disagreement under the room lock.
      // Polling or other writers must not continually switch the room's authority.
      disk.foreground = undefined;
      const trust = keywordTrust(mx, scan.room);
      const state = await store
        .beginRoom(roomId, disk.state.signature, confirmed, trust)
        .catch(() => undefined);
      if (state && confirmed()) {
        disk.trust = trust;
        disk.check = true;
        scan.retryAt = undefined;
      }
      return true;
    };
    const run = async () => {
      // Consume this wakeup before reading. A newer wakeup can arrive during reconciliation or ack.
      const check = disk.check;
      disk.check = false;
      // Replay committed dirty work at the same granularity as a downloaded history page.
      const [basis, dirty] = await store.roomWork(roomId, PAGE);
      if (!roomCurrent(scan)) return false;
      if (!basis || basis.signature !== disk.state.signature) {
        await fallback(scan);
        return false;
      }
      if (parkForPeerEpoch(scan, disk, basis)) return reclaim();
      const advanced = basis.epoch !== disk.state.epoch || disk.state.revision !== basis.revision;
      if (advanced) {
        scan.epoch++;
        if (basis.epoch === disk.state.epoch) await verifyHeld(scan);
        if (!roomCurrent(scan)) return false;
      }
      if (dirty.length) disk.check = true;
      if (advanced || (check && !dirty.length)) {
        const overlays = new Set(scan.masked);
        scan.entries.forEach((key) => {
          const entry = entries.get(key);
          if (entry) overlays.add(entry.eventId);
        });
        const ids = [...overlays];
        for (let i = 0; i < ids.length; i += DISK_PAGE) {
          // eslint-disable-next-line no-await-in-loop
          if (!(await reconcile(scan, ids.slice(i, i + DISK_PAGE), false, basis.epoch))) {
            disk.check = true;
            return false;
          }
        }
      }
      if (!(await adoptDiskState(scan, disk, basis))) return false;
      // The watermark is local to this room attachment. Only new or changed markers
      // are read after an ordinary commit, even if bounded RAM evicted earlier rows.
      if (ramPending(disk)) {
        const epoch = scan.epoch;
        const page = await store.ramPage(basis, disk.ramAfter, DISK_PAGE);
        if (!page || !roomCurrent(scan) || epoch !== scan.epoch) {
          disk.check = true;
          return false;
        }
        // Live work has precedence over a committed marker for the same target.
        const ids = page.flatMap(([, , id]) => (scan.masked.has(id) ? [] : [id]));
        if (ids.length && !(await process(scan, ids, 'ram'))) return false;
        if (page.length === DISK_PAGE) {
          const [, revision, id] = page.at(-1)!;
          disk.ramAfter = [revision, id];
          return true;
        }
        disk.ramAfter = [basis.revision + 1];
      }
      if (!dirty.length && basis.cursor === null) {
        clearConflict(disk);
        disk.pressure = undefined;
        return true;
      }
      const allowance = await availableSpace();
      if (!roomCurrent(scan)) return false;
      if ((!disk.pressure || pressureDone(disk.pressure)) && allowance && allowance.bytes > 0) {
        if (dirty.length) {
          const ids = dirty.map(({ id }) => id);
          return process(scan, ids, { disk, basis, dirty: ids, reclaim });
        }
        const page = await sourcePage(scan, basis.cursor);
        return (
          !!page &&
          roomCurrent(scan) &&
          process(scan, page.ids, { disk, basis, dirty: [], cursor: page.next, reclaim })
        );
      }
      const pressure = park(scan, disk, basis);
      if (pressure.revision !== basis.revision) {
        pressure.revision = basis.revision;
        pressure.dirtyAfter = undefined;
      }
      if (pressure.dirtyAfter !== null && dirty.length) {
        const rows =
          pressure.dirtyAfter === undefined
            ? dirty.slice(0, DISK_PAGE)
            : await store.dirtyPage(roomId, DISK_PAGE, pressure.dirtyAfter);
        if (!roomCurrent(scan)) return false;
        const ids = rows.map(({ id }) => id);
        if (ids.length && !(await process(scan, ids, 'pressure'))) return false;
        pressure.dirtyAfter = ids.length === DISK_PAGE ? ids.at(-1)! : null;
      } else pressure.dirtyAfter = null;
      if (pressure.dirtyAfter === null && pressure.cursor !== null) {
        const page = await sourcePage(scan, pressure.cursor);
        if (!page || !(await process(scan, page.ids, 'pressure'))) return false;
        pressure.cursor = page.next;
      }
      if (pressureDone(pressure)) park(scan, disk, basis);
      return true;
    };
    return navigator.locks?.request
      ? navigator.locks.request(
          `mindroom-keywords:${store.name}:${roomId}`,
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
        (scan.disk ? diskHasWork(scan.disk) : scan.cursor !== null) ||
        scan.pending.size ||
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
          scan.reconciling = ids;
          ids.forEach((id) => scan.pending.delete(id));
          discarded = !(await reconcile(scan, ids));
          scan.reconciling = undefined;
          if (discarded && roomCurrent(scan)) ids.forEach((id) => scan.pending.add(id));
        } else if (scan.disk && diskHasWork(scan.disk)) {
          discarded = !(await runDisk(scan, scan.disk));
        } else if (!scan.disk && scan.cursor !== null) {
          const page = await sourcePage(scan, scan.cursor).catch((error: unknown) => {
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
            discarded = !(await process(scan, page.ids));
            if (!discarded) {
              scan.cursor = page.next;
              discardedRooms.clear();
            }
          }
        }
        // A standalone edit can sort after its original. Publish once the local
        // cursor and queued changes drain, independently of server coverage.
        if (
          !scan.ready &&
          (scan.disk
            ? !ramPending(scan.disk) &&
              ((!scan.disk.check && scan.disk.state.cursor === null) ||
                pressureDone(scan.disk.pressure))
            : scan.cursor === null) &&
          !scan.pending.size &&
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
        if (
          scan.ready &&
          !scan.disk?.pressure &&
          scan.complete === undefined &&
          roomCurrent(scan)
        ) {
          const epoch = scan.epoch;
          const complete = await scan.sources.complete().catch((error: unknown) => {
            if (!scan.cacheOptional) throw error;
            return false;
          });
          if (roomCurrent(scan) && epoch === scan.epoch) scan.complete = complete;
        }
        if ((scan.retryAt ?? 0) <= Date.now()) scan.retryAt = undefined;
      } catch {
        await revalidateMembership();
        if (roomCurrent(scan)) {
          await fallback(scan);
          ids.forEach((id) => scan.pending.add(id));
          scan.retryAt = Date.now() + (scan.retryAt === undefined ? 1000 : 15000);
        }
      } finally {
        scan.reconciling = undefined;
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
    ({ roomId, ids, removed, coverageChanged, plaintextScrub, membershipLost }) => {
      const scan = rooms.get(roomId);
      if (membershipLost !== undefined) return recheckRoomMembership(roomId, membershipLost);
      if (plaintextScrub) {
        if (scrubPlaintextRoom(roomId) || !scan) refreshRooms();
        return;
      }
      if (!scan || ids === null) {
        if (scan) dropRoom(scan);
        refreshRooms();
        return;
      }
      removed?.forEach((id) => scan.removed.add(id));
      if (!scan.disk) invalidate(scan, [...ids, ...(removed ?? [])], coverageChanged);
      else {
        scan.disk.check = true;
        scan.retryAt = undefined;
        if (coverageChanged) scan.complete = undefined;
        scan.epoch++;
        const affected = new Set([...ids, ...(removed ?? [])]);
        invalidateHeld(scan, affected);
        for (const id of affected) {
          if (hasOverlay(scan, id)) scan.pending.add(id);
          for (const key of scan.dependents.get(id) ?? []) {
            const entry = entries.get(key);
            if (entry) scan.pending.add(entry.eventId);
            remove(scan, key);
          }
          keywordKeys(roomId, id).forEach(onRemove);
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
  const unregisterTrust = subscribeAgentTrust(reprojectRooms, mx);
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
    void purgeRecallVectors(sessionId).catch(() => undefined);
    reprojectRooms();
  };
  const onEvent = (event: MatrixEvent) => {
    const scan = rooms.get(event.getRoomId() ?? '');
    const id = event.getId();
    if (!scan || !id || event.status || !possibleKeywordSource(event)) return;
    if (scan.confirmed && !event.isRedaction()) scan.live.set(id, event);
    const affected = event.isRedaction()
      ? [...collectExplicitRedactedEventIds([event.event])][0]
      : editTarget(event);
    if (affected) {
      if (event.isRedaction()) scan.removed.add(affected);
      const root =
        noticeRoot(scan.room.findEventById(affected) ?? liveInput(scan, affected)) ??
        scan.observed.get(affected)?.titleRoot;
      const ids = root ? [affected, root] : [affected];
      invalidate(scan, event.isRedaction() ? ids : [id, ...ids]);
    } else if (scan.room.findEventById(id) === event) {
      const root = noticeRoot(event);
      invalidate(scan, root ? [id, root] : [id]);
    } else scan.live.delete(id);
  };
  const onVisibility = () => {
    visibilityRevision++;
    if (document.visibilityState !== 'visible') return;
    for (const scan of rooms.values()) {
      if (!scan.disk) continue;
      scan.disk.foreground = { visibility: visibilityRevision };
      scan.disk.check = true;
      scan.retryAt = undefined;
    }
    schedule();
  };
  document.addEventListener('visibilitychange', onVisibility);
  mx.on(ClientEvent.Room, refreshRooms);
  mx.on(ClientEvent.DeleteRoom, refreshRooms);
  mx.on(RoomEvent.MyMembership, refreshRooms);
  mx.on(RoomEvent.AccountData, refreshRooms);
  mx.on(RoomStateEvent.Events, onState);
  mx.on(ClientEvent.AccountData, onAccountData);
  mx.on(ClientEvent.Event, onEvent);
  mx.on(MatrixEventEvent.Decrypted, onEvent);
  const current = (entry: RecallEntry) => {
    const scan = rooms.get(entry.roomId);
    if (!keywordActive() || !scan?.ready || !roomCurrent(scan) || ignored.has(entry.sender))
      return false;
    if (entry.sourceIds.some((id) => scan.removed.has(id) || isKnownRedactedEventId(scan.room, id)))
      return false;
    if (entries.has(entry.key)) return entries.get(entry.key) === entry;
    const authority = hydrated.get(entry);
    return (
      !!scan.disk &&
      scan.disk.conflict !== 'epoch' &&
      authority?.scan === scan &&
      authority.manifest === scan.disk.state.epoch &&
      (authority.epoch === undefined || authority.epoch === scan.epoch) &&
      !scan.masked.has(entry.eventId) &&
      entry.sourceIds.every((id) => !scan.pending.has(id) && !scan.masked.has(id))
    );
  };
  const semanticCurrent = (entry: RecallEntry) =>
    !entry.encrypted && rooms.get(entry.roomId)?.confirmed === true && current(entry);
  const storageSnapshot = (hold = false) => {
    const selected = new Map<string, { scan: RoomScan; epoch: number; manifest: string }>();
    let store: RecallKeywordHistoryAccess | undefined;
    for (const scan of rooms.values()) {
      if (!scan.disk || scan.disk.conflict === 'epoch' || !scan.ready || !roomCurrent(scan))
        continue;
      store = scan.disk.store;
      selected.set(scan.room.roomId, { scan, epoch: scan.epoch, manifest: scan.disk.state.epoch });
    }
    const manifests = new Map([...selected].map(([id, { manifest }]) => [id, manifest]));
    const accept = (
      entry: RecallEntry,
      onStale?: (key: string, interrupted?: RecallEntry) => void
    ) => {
      const authority = selected.get(entry.roomId);
      if (
        authority &&
        authority.scan.epoch === authority.epoch &&
        authority.scan.disk?.state.epoch === authority.manifest
      ) {
        const { scan, manifest } = authority;
        hydrated.set(entry, hold ? { scan, manifest } : authority);
        if (current(entry)) {
          if (hold) trackHeld(scan, entry);
          return entry;
        }
        hydrated.delete(entry);
      } else if (authority && onStale) {
        const { scan, manifest } = authority;
        // Report the read as evidence, not as authority to publish a new row.
        const interrupted =
          keywordActive() &&
          roomCurrent(scan) &&
          scan.disk?.state.epoch === manifest &&
          scan.disk.conflict !== 'epoch';
        onStale(entry.key, interrupted ? entry : undefined);
      }
      return undefined;
    };
    return { store, manifests, accept, selected };
  };
  const verify = async (candidates: Iterable<RecallEntry>) => {
    const wanted = [...candidates].filter(current);
    const durable = wanted.filter((entry) => entries.get(entry.key) !== entry);
    if (durable.length) {
      const scans = new Map<RoomScan, string>();
      const keys = new Set<string>();
      for (const entry of durable) {
        const { scan, manifest } = hydrated.get(entry)!;
        scans.set(scan, manifest!);
        keys.add(entry.key);
      }
      try {
        if (await checkHeld(scans, ({ key }) => keys.has(key), durable)) changed();
      } catch {
        return new Set(
          wanted.filter((entry) => entries.get(entry.key) === entry && current(entry))
        );
      }
    }
    return new Set(wanted.filter(current));
  };
  const search = async (query: RecallQuery, titlesOnly: boolean, activate = false) => {
    if (!keywordActive()) return undefined;
    await revalidateMembership();
    if (!keywordActive()) return undefined;
    const visibility = visibilityRevision;
    const visibleAction = activate && query.terms.length && document.visibilityState === 'visible';
    const result = await worker.send({ action: 'search', query, titlesOnly });
    if (!keywordActive()) return undefined;
    if (result?.unavailable) {
      await Promise.all([...rooms.values()].map(fallback));
      storage = undefined;
      schedule();
    }
    const foreground =
      visibleAction && visibility === visibilityRevision && document.visibilityState === 'visible';
    let recovery = false;
    let stale = false;
    const wake = (scan: RoomScan, disk: Disk) => {
      if (foreground) disk.foreground = { visibility, query: true };
      disk.check = true;
      scan.retryAt = undefined;
      recovery = true;
    };
    if (foreground) {
      // A query only wakes known conflicts, including a blocked page in the same epoch.
      rooms.forEach((scan) => {
        if (scan.disk?.conflict) wake(scan, scan.disk);
      });
    }
    result?.staleRooms?.forEach((epoch, id) => {
      const scan = rooms.get(id);
      const disk = scan?.disk;
      if (scan && disk && disk.state.epoch === epoch && markStale(scan, disk)) {
        wake(scan, disk);
        stale = true;
      }
    });
    if (recovery) schedule();
    if (stale) changed();
    if (result?.ranks && result.stamps) return { ranks: result.ranks, stamps: result.stamps };
    return undefined;
  };
  const semanticRooms = () =>
    [...rooms.values()]
      .filter((scan) => roomCurrent(scan) && scan.confirmed && scan.ready)
      .map((scan) => scan.room.roomId);
  const resolve = async (
    keys: string[],
    context = false,
    onStale?: (key: string, interrupted?: RecallEntry) => void
  ) => {
    if (!keywordActive()) return new Map<string, RecallEntry>();
    const hold = context || !!onStale;
    const { store, manifests, accept, selected } = storageSnapshot(hold);
    const fromMemory = new Set<RecallEntry>();
    const readMemory = (key: string) => {
      const entry = entries.get(key);
      if (entry) fromMemory.add(entry);
      return entry;
    };
    try {
      const rows = store
        ? await store.hydrateWinners(manifests, keys, readMemory, context)
        : keys.flatMap((key) => {
            const entry = readMemory(key);
            return entry ? [[key, entry] as const] : [];
          });
      const admitted = await revalidateMembership();
      const stale: typeof onStale =
        onStale && ((key, interrupted) => onStale(key, admitted ? interrupted : undefined));
      return new Map(
        [...rows].flatMap(([key, entry]) => {
          if (!fromMemory.has(entry)) return accept(entry, stale) ? [[key, entry] as const] : [];
          // Eviction during admission does not turn a RAM read into a disk read.
          if (!current(entry)) return [];
          const scan = selected.get(entry.roomId)?.scan;
          if (
            hold &&
            admitted &&
            scan &&
            roomCurrent(scan) &&
            !entry.encrypted &&
            !hydrated.has(entry)
          ) {
            hydrated.set(entry, { scan });
            trackHeld(scan, entry);
          }
          return [[key, entry] as const];
        })
      );
    } catch {
      await Promise.all([...selected.values()].map(({ scan }) => fallback(scan)));
      schedule();
      return new Map<string, RecallEntry>();
    }
  };
  const semanticCandidates = async (before?: KeywordTimeCursor) => {
    if (!keywordActive()) return { entries: [], next: undefined };
    const { store, manifests, accept } = storageSnapshot(true);
    if (!store) return { entries: [], next: undefined };
    const { entries, next } = await store.newestEntries(manifests, DISK_PAGE, before);
    await revalidateMembership();
    return { entries: entries.flatMap((entry) => accept(entry) ?? []), next };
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
    mx.off(ClientEvent.Room, refreshRooms);
    mx.off(ClientEvent.DeleteRoom, refreshRooms);
    mx.off(RoomEvent.MyMembership, refreshRooms);
    mx.off(RoomEvent.AccountData, refreshRooms);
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
    semanticCurrent,
    search,
    resolve,
    verify,
    semanticRooms,
    semanticCandidates,
    revalidateMembership,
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
      limited:
        limited ||
        [...rooms.values()].some(
          (room) => room.disk?.conflict || room.disk?.pressure || room.retryAt !== undefined
        ),
      warming: [...rooms.values()].some((room) => !room.ready && room.retryAt === undefined),
      partial: [...rooms.values()].some((room) => room.disk?.pressure || !room.complete),
      missingKeys: [...rooms.values()].some((room) => room.sources.missingKeys()),
    }),
    evidence: async (entry: RecallEntry) => {
      const scan = rooms.get(entry.roomId);
      if (!scan || !semanticCurrent(entry) || !entry.evidenceStamp) return undefined;
      const [raw, redacted, currentRow] = await Promise.all([
        scan.sources.read(entry.sourceIds),
        readCachedRedactedEventIds(sessionId, entry.roomId, entry.sourceIds),
        scan.disk && hydrated.get(entry)?.manifest !== undefined
          ? diskEntries(scan, [entry.eventId]).then((rows) => sameEntry(entry, rows.get(entry.key)))
          : undefined,
      ]);
      const proof =
        currentRow !== false && !entry.sourceIds.some((id) => redacted.has(id))
          ? recallRevisionProof(entry, (id) => raw.get(id))
          : undefined;
      // The post-write guard compares this read to the eventual commit; compare it
      // to the displayed sources first, before any document can leave the device.
      const stamp = proof && (await recallStamp([...proof]));
      if (
        !(await admitRoom(scan)) ||
        !proof ||
        stamp !== entry.evidenceStamp ||
        !semanticCurrent(entry)
      )
        return undefined;
      return { lease: scan.lease, proof };
    },
  };
}
export type RecallHistory = ReturnType<typeof startRecallHistory>;
