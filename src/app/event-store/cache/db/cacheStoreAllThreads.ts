import { isCacheWritable, reportCacheWriteError } from '../cacheHealth';
import {
  captureCacheStoreWriteLease,
  getCacheStoreRevocationVersion,
  isCacheStoreWriteLeaseCurrent,
  openCacheStore,
  subscribeCacheStoreRevocation,
  roomLeaseKey,
  type CacheStoreWriteLease,
} from './cacheStoreDb';
import { isEncryptedRoom } from './cacheStoreEncryption';
import { loadBatchRedactions } from './cacheStoreRedactions';
import { CacheStoreMetaUnavailableError, updateMetaRecord } from './cacheStoreMeta';
import { requestResult, transactionComplete } from './cacheStorePages';
import { enqueueCacheWork } from './cacheScheduler';
import { adjustThreadBytes, type LedgerTracker } from './cacheStoreLedger';
import { maybeScheduleEvictionCheck } from './cacheEviction';
import { arePlainValuesEqual } from '../../../lib/arePlainValuesEqual';
import {
  buildMetaKey,
  META_STORE,
  META_THREAD_INDEX,
  ROOM_LEDGER_STORE,
  type CachedMetaRecord,
} from './cacheStoreSchema';
import {
  ALL_THREADS_LOCATION_ROOM,
  SCOPE,
  THREAD_CATALOGUE_LIMIT,
  type ActivityPath,
  activityPath,
  factEventIds,
  factKey,
  isEventId,
  isRoomId,
  normalizeFact,
  normalizeLocation,
  replaceFact,
  scrubAllThreadsFact,
  type AllThreadsFact,
  type AllThreadsLocation,
} from './cacheStoreThreadFacts';

const createRoomFence = (lease: CacheStoreWriteLease, version = 0) => ({
  lease,
  removed: new Set<string>(),
  version,
  writeVersion: 0, // Only a plaintext scrub invalidates proposals within a current lease.
  discarded: false,
});
const roomFences = new Map<string, ReturnType<typeof createRoomFence>>();
const roomFence = (lease: CacheStoreWriteLease, roomId: string) => {
  const key = roomLeaseKey(lease.sessionId, roomId);
  const current = roomFences.get(key);
  if (current && !current.discarded && isCacheStoreWriteLeaseCurrent(current.lease)) return current;
  // A mounted reader can span a discard or write lease replacement. Its room revision
  // must not go backwards even though the old tombstones no longer apply.
  const next = createRoomFence({ ...lease, signal: undefined }, current?.version);
  if (isCacheStoreWriteLeaseCurrent(lease)) roomFences.set(key, next);
  return next;
};
type InvalidationListener = (roomId?: string) => void;
const subscribers = new Map<string, Set<InvalidationListener>>();
/** Removal evidence already seen by the cache, not an estimate from what's loaded or listed. */
export const isAllThreadsEventRemoved = (sessionId: string, roomId: string, eventId: string) => {
  const fence = roomFences.get(roomLeaseKey(sessionId, roomId));
  return (
    !!fence?.removed.has(eventId) && !fence.discarded && isCacheStoreWriteLeaseCurrent(fence.lease)
  );
};
export const getAllThreadsRoomRevision = (sessionId: string, roomId: string) =>
  roomFences.get(roomLeaseKey(sessionId, roomId))?.version ?? 0;

export const getAllThreadsRevision = (sessionId: string, roomIds: Iterable<string>) => {
  let roomRevision = 0;
  // Each room revision only increases. For a fixed room set its sum detects any change.
  for (const id of roomIds) roomRevision += getAllThreadsRoomRevision(sessionId, id);
  return `${getCacheStoreRevocationVersion(sessionId)}:${roomRevision}`;
};
export const subscribeAllThreadsInvalidation = (
  sessionId: string,
  notify: InvalidationListener
) => {
  const listeners = subscribers.get(sessionId) ?? new Set<InvalidationListener>();
  subscribers.set(sessionId, listeners);
  listeners.add(notify);
  const stop = subscribeCacheStoreRevocation(sessionId, notify);
  return () => {
    stop();
    listeners.delete(notify);
    if (!listeners.size) subscribers.delete(sessionId);
  };
};
export const captureAllThreadsWriteLease = (sessionId: string, roomId: string) => {
  const lease = captureCacheStoreWriteLease(sessionId, roomId);
  const fence = roomFence(lease, roomId);
  return { ...lease, roomId, fence, version: fence.version, writeVersion: fence.writeVersion };
};

export const notifyAllThreadsInvalidation = (sessionId: string, roomId?: string) =>
  subscribers.get(sessionId)?.forEach((notify) => notify(roomId));

/** Fence confirmed redactions without waiting for the durable scrub. Revert note: `useAllThreadsCheckpoint`. */
export const recordAllThreadsRemovals = (lease: CacheStoreWriteLease, ids: ReadonlySet<string>) => {
  if (!ids.size || !lease.roomId || !isCacheStoreWriteLeaseCurrent(lease)) return;
  const fence = roomFence(lease, lease.roomId);
  const before = fence.removed.size;
  ids.forEach((id) => fence.removed.add(id));
  if (before === fence.removed.size) return;
  fence.version++;
  notifyAllThreadsInvalidation(lease.sessionId, lease.roomId);
};

type Lease = ReturnType<typeof captureAllThreadsWriteLease>;
export const isAllThreadsWriteLeaseCurrent = (lease: Lease) =>
  !lease.fence.discarded && isCacheStoreWriteLeaseCurrent(lease);
const stores = [META_STORE, ROOM_LEDGER_STORE];
const roomRange = (roomId: string) =>
  IDBKeyRange.bound(factKey(roomId, ''), buildMetaKey(roomId, `${SCOPE};`), false, true);

/** Leaving a room invalidates its reopen facts, not the user's other offline data. */
export const discardAllThreadsRoom = async (sessionId: string, roomId: string) => {
  const { fence } = captureAllThreadsWriteLease(sessionId, roomId);
  fence.discarded = true;
  fence.version++;
  // Queue before notifying readers. Unlike a save, a removal must survive engine shutdown.
  const removal = openCacheStore(sessionId).then((db) => {
    if (!db) return;
    const txn = db.transaction(stores, 'readwrite');
    txn.objectStore(META_STORE).delete(roomRange(roomId));
    adjustThreadBytes(txn, roomId, 'clear');
    return transactionComplete(txn);
  });
  notifyAllThreadsInvalidation(sessionId, roomId);
  await removal.catch((error) => reportCacheWriteError('allThreadsCheckpoint.discard', error));
};

type Item = { roomId: string; fact: AllThreadsFact };
type Row = CachedMetaRecord & { threadPaths: [ActivityPath, ...IDBValidKey[]] };
const order = ([roomA, a, idA]: ActivityPath, [roomB, b, idB]: ActivityPath) => {
  if (a !== b) return a - b;
  const left = roomA === roomB ? idA : roomA;
  const right = roomA === roomB ? idB : roomB;
  return left < right ? -1 : left > right ? 1 : 0;
};
const stored = (roomId: string, row?: CachedMetaRecord) =>
  row?.roomId === roomId && row.fact && row.metaKey === factKey(roomId, row.fact.id)
    ? row.fact
    : undefined;

/** Queue these reads before the event lookups that finalize the same ledger. IDB executes
 * requests in order. An owner of multiple removed events gets exactly one delta. */
export const removeAllThreadsFactsForEvents = (
  meta: IDBObjectStore,
  sessionId: string,
  roomId: string,
  ids: ReadonlySet<string>,
  ledger: LedgerTracker
) => {
  if (!ids.size) return;
  const lease = captureAllThreadsWriteLease(sessionId, roomId);
  recordAllThreadsRemovals(lease, ids);
  const seen = new Set<string>();
  const index = meta.index(META_THREAD_INDEX);
  for (const id of ids) {
    const request = index.getAll([roomId, id]);
    request.onsuccess = () => {
      for (const row of request.result as Row[]) {
        if (seen.has(row.metaKey)) continue;
        seen.add(row.metaKey);
        const fact = normalizeFact(stored(roomId, row), isEncryptedRoom(sessionId, roomId));
        if (!fact) continue;
        const clean = scrubAllThreadsFact(fact, (id) => lease.fence.removed.has(id));
        ledger.noteFacts(replaceFact(meta, roomId, row, clean));
      }
    };
  }
};

/** An encryption transition is the only reason to revisit all plaintext in a room. */
const stripPlaintext = (db: IDBDatabase, roomId: string, discard = false) => {
  const txn = db.transaction(stores, 'readwrite');
  const meta = txn.objectStore(META_STORE);
  const request = meta.index(META_THREAD_INDEX).getAll([roomId]);
  request.onsuccess = () => {
    let delta = 0;
    for (const row of request.result as Row[]) {
      const pointer = discard ? undefined : normalizeFact(stored(roomId, row), true);
      delta += replaceFact(meta, roomId, row, pointer);
    }
    adjustThreadBytes(txn, roomId, delta);
  };
  return transactionComplete(txn);
};

export const scrubAllThreadsPlaintext = async (sessionId: string, roomId: string) => {
  const { fence } = captureAllThreadsWriteLease(sessionId, roomId);
  fence.version++;
  fence.writeVersion++;
  notifyAllThreadsInvalidation(sessionId, roomId);
  try {
    const db = await openCacheStore(sessionId);
    if (!db) return;
    await stripPlaintext(db, roomId).catch((error) => {
      // Quota may prevent a pointer put. Drop only remaining plaintext, without reopening.
      reportCacheWriteError('allThreadsCheckpoint.pointers', error);
      return stripPlaintext(db, roomId, true);
    });
  } catch (error) {
    reportCacheWriteError('allThreadsCheckpoint.scrub', error);
  }
};

const confirmRemovals = (
  meta: IDBObjectStore,
  lease: Lease,
  ids: ReadonlySet<string>,
  ready: () => void
) => {
  const { roomId, fence } = lease;
  loadBatchRedactions(meta, roomId, ids, fence.removed, (removed) => {
    if (removed !== fence.removed && isAllThreadsWriteLeaseCurrent(lease))
      recordAllThreadsRemovals(lease, removed);
    ready();
  });
};

const checked = (
  meta: IDBObjectStore,
  lease: Lease,
  values: readonly (AllThreadsFact | undefined)[],
  accept: (valid: (raw?: AllThreadsFact) => AllThreadsFact | undefined) => void,
  unchecked?: Set<string>
) => {
  const { sessionId, roomId, fence } = lease;
  const prepared = new Map<AllThreadsFact, AllThreadsFact>();
  const encrypted = isEncryptedRoom(sessionId, roomId);
  for (const raw of values) {
    const value = raw && normalizeFact(raw, encrypted);
    if (raw && value) prepared.set(raw, value);
  }
  const gone = (id: string) => fence.removed.has(id);
  const ids = new Set([...prepared.values()].flatMap(factEventIds));
  if (unchecked) ids.forEach((id) => unchecked.delete(id));
  // Validate against the live fence, not just this transaction's durable snapshot.
  confirmRemovals(meta, lease, ids, () => {
    const transitioned = !encrypted && isEncryptedRoom(sessionId, roomId);
    accept((raw) => {
      const fact = raw && (transitioned ? normalizeFact(raw, true) : prepared.get(raw));
      return fact && fence.removed.size ? scrubAllThreadsFact(fact, gone) : fact;
    });
  });
};

const pendingCheckpointSaves = new Map<string, Promise<void>>();
const trackCheckpointSave = <T>(sessionId: string, save: Promise<T>): Promise<T> => {
  const release = () => {
    if (pendingCheckpointSaves.get(sessionId) === tail) pendingCheckpointSaves.delete(sessionId);
  };
  const tail = save.then(release, release);
  // Both saves enter the same FIFO, so the newest pending save covers earlier ones.
  pendingCheckpointSaves.set(sessionId, tail);
  return save;
};

export type ThreadFactChange = { before?: AllThreadsFact; next?: AllThreadsFact };
/** Only changed keys participate. A successful transaction returns the stored evidence
 * wherever it differs from the proposal, including a removed root (undefined). */
export const saveAllThreadsFacts = async (
  lease: Lease,
  changes: ReadonlyMap<string, ThreadFactChange>,
  canWrite = () => true
) => {
  const { sessionId, roomId, fence } = lease;
  const writable = () =>
    isCacheWritable() &&
    isAllThreadsWriteLeaseCurrent(lease) &&
    lease.writeVersion === fence.writeVersion &&
    canWrite();
  if (!isRoomId(roomId) || !writable()) return false;
  const conflicts = new Map<string, AllThreadsFact | undefined>();
  if (!changes.size) return conflicts;
  try {
    let applied = false;
    const save = enqueueCacheWork(sessionId, 'background', async () => {
      if (!writable()) return;
      const db = await openCacheStore(sessionId);
      if (!db || !writable()) return;
      const txn = db.transaction(stores, 'readwrite');
      const meta = txn.objectStore(META_STORE);
      const pending = Array.from(changes, ([id, change]) => ({
        ...change,
        id,
        read: meta.get(factKey(roomId, id)),
      }));
      pending.at(-1)!.read.onsuccess = () => {
        if (!writable()) return;
        const rows = pending.map(({ read, id, before, next }) => {
          const row = read.result as CachedMetaRecord | undefined;
          return { row, id, before, next, previous: stored(roomId, row) };
        });
        checked(
          meta,
          lease,
          rows.flatMap(({ before, previous, next }) => [before, previous, next]),
          (valid) => {
            if (!writable()) return;
            let delta = 0;
            for (const { row, id, before, next, previous } of rows) {
              const existing = valid(previous);
              const proposal = valid(next);
              const accepted =
                isEventId(id) &&
                (!before || before.id === id) &&
                (!next || proposal?.id === id) &&
                arePlainValuesEqual(existing, valid(before));
              const winner = accepted ? proposal : existing;
              if (!arePlainValuesEqual(winner, next)) conflicts.set(id, winner);
              if (!arePlainValuesEqual(winner, previous))
                delta += replaceFact(meta, roomId, row, winner);
            }
            adjustThreadBytes(txn, roomId, delta);
            applied = true;
          }
        );
      };
      await transactionComplete(txn);
    });
    await trackCheckpointSave(sessionId, save);
    if (!applied || !writable()) return false;
    maybeScheduleEvictionCheck(sessionId);
    return conflicts;
  } catch (error) {
    if (isAllThreadsWriteLeaseCurrent(lease)) reportCacheWriteError('allThreadsCheckpoint', error);
    return false;
  }
};

export const saveAllThreadsLocation = async (
  lease: CacheStoreWriteLease,
  value: AllThreadsLocation
) => {
  const { sessionId, roomId } = lease;
  const location = normalizeLocation(value);
  const writable = () => isCacheWritable() && isCacheStoreWriteLeaseCurrent(lease);
  if (!location || roomId !== ALL_THREADS_LOCATION_ROOM || !writable()) return false;
  try {
    const save = updateMetaRecord(
      sessionId,
      roomId,
      SCOPE,
      (_, meta) => {
        meta.put({
          roomId,
          scope: SCOPE,
          metaKey: buildMetaKey(roomId, SCOPE),
          updatedAt: Date.now(),
          allThreads: { v: 2, location },
        } satisfies CachedMetaRecord);
        return true;
      },
      writable
    );
    return await trackCheckpointSave(sessionId, save);
  } catch (error) {
    if (writable()) reportCacheWriteError('allThreadsCheckpoint.location', error);
    return false;
  }
};

export type ThreadFactCursor = { roomId: string; activity: number; id: string };
type Query = {
  limit?: number;
  global?: boolean;
  after?: ThreadFactCursor;
  anchors?: readonly { roomId: string; rootId: string }[];
  known?: (roomId: string) => { facts: Iterable<AllThreadsFact>; liveIds: Iterable<string> };
};
const startKey = (roomId: string, after?: ThreadFactCursor) => {
  if (!after) return [roomId];
  // Across rooms, ties are ordered first by room and then by root.
  if (roomId > after.roomId) return [roomId, -after.activity];
  return [roomId, -after.activity, roomId === after.roomId ? after.id : []];
};

/** Read anchors directly. Merge one bounded page per eligible room, refilling only
 * exhausted streams. A room page does not consult or move the All threads location. */
export const loadAllThreadsCheckpoint = async (
  sessionId: string,
  roomIds: readonly string[],
  query: Query = { global: true }
) => {
  // A cold restore must see checkpoint saves started on departure, not unrelated work.
  const pending = query.after ? undefined : pendingCheckpointSaves.get(sessionId);
  if (pending) await pending;
  const leases = new Map(
    roomIds.filter(isRoomId).map((id) => [id, captureAllThreadsWriteLease(sessionId, id)])
  );
  const locationLease = captureCacheStoreWriteLease(sessionId, ALL_THREADS_LOCATION_ROOM);
  const limit = Math.max(
    1,
    Math.min(query.limit ?? THREAD_CATALOGUE_LIMIT, THREAD_CATALOGUE_LIMIT)
  );
  const db = await openCacheStore(sessionId);
  if (!db) throw new CacheStoreMetaUnavailableError();
  const txn = db.transaction(META_STORE);
  const meta = txn.objectStore(META_STORE);
  const index = meta.index(META_THREAD_INDEX);
  const plaintext = new Set<string>();
  const unchecked = new Map<string, Set<string>>();
  const candidates = (roomId: string) => {
    let ids = unchecked.get(roomId);
    if (!ids) unchecked.set(roomId, (ids = new Set()));
    return ids;
  };
  if (query.known) {
    for (const roomId of leases.keys()) {
      const { facts, liveIds } = query.known(roomId);
      for (const id of liveIds) if (isEventId(id)) candidates(roomId).add(id);
      for (const fact of facts) for (const id of factEventIds(fact)) candidates(roomId).add(id);
    }
  }
  const anchors = new Map<string, Item>();
  const recent: Item[] = [];
  const validate = (lease: Lease, rows: Row[]) =>
    new Promise<(AllThreadsFact | undefined)[]>((resolve) => {
      const values = rows.map((row) => stored(lease.roomId, row));
      if (values.some((f) => f?.presentation)) plaintext.add(lease.roomId);
      checked(
        meta,
        lease,
        values,
        (valid) => resolve(values.map(valid)),
        unchecked.get(lease.roomId)
      );
    });
  let location: AllThreadsLocation | undefined;
  let next: ThreadFactCursor | undefined;
  const read = async () => {
    if (query.global) {
      const row = await requestResult<CachedMetaRecord | undefined>(
        meta.get(buildMetaKey(ALL_THREADS_LOCATION_ROOM, SCOPE))
      );
      if (
        row?.roomId === ALL_THREADS_LOCATION_ROOM &&
        row.scope === SCOPE &&
        row.allThreads?.v === 2
      )
        location = normalizeLocation(row.allThreads.location);
    }
    const requested = (query.anchors ?? location?.anchors)?.filter(
      ({ roomId, rootId }) => leases.has(roomId) && isEventId(rootId)
    );
    if (requested?.length)
      await Promise.all(
        requested.slice(0, limit).map(async ({ roomId, rootId }) => {
          const lease = leases.get(roomId)!;
          candidates(roomId).add(rootId);
          const row = await requestResult<Row | undefined>(meta.get(factKey(roomId, rootId)));
          if (!row) return;
          const [fact] = await validate(lease, [row]);
          if (fact) anchors.set(row.metaKey, { roomId, fact });
        })
      );
    let needed = limit - anchors.size;
    if (!needed) {
      // Anchors consumed no activity. Resume at the prior cursor or above every finite timestamp.
      next = query.after ?? { roomId: '', activity: Infinity, id: '' };
      return;
    }
    if (!leases.size) return;
    const initialSize = Math.ceil(limit / leases.size);
    const fill = async (lease: Lease, start: IDBValidKey, size: number) => {
      const range = IDBKeyRange.bound(start, [lease.roomId, ''], true, true);
      const rows = await requestResult<Row[]>(index.getAll(range, size));
      if (!rows.length) return;
      const valid = await validate(lease, rows);
      insert({ lease, rows, valid, i: 0, more: rows.length === size });
    };
    type Stream = {
      lease: Lease;
      rows: Row[];
      valid: (AllThreadsFact | undefined)[];
      i: number;
      more: boolean;
    };
    const streams: Stream[] = [];
    const head = (s: Stream) => s.rows[s.i]!.threadPaths[0];
    const insert = (stream: Stream) => {
      const row = head(stream);
      let lo = 0,
        hi = streams.length;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (order(row, head(streams[mid]!)) < 0) lo = mid + 1;
        else hi = mid;
      }
      streams.splice(lo, 0, stream);
    };
    await Promise.all(
      Array.from(leases.values(), (lease) =>
        fill(lease, startKey(lease.roomId, query.after), initialSize)
      )
    );
    const refillSize = Math.ceil(limit / Math.max(1, streams.length));
    // Share only the slots not already buffered, and only among full first pages.
    const skewSize = query.global
      ? Math.ceil(
          (limit - streams.reduce((total, { rows }) => total + rows.length, 0)) /
            Math.max(1, streams.filter(({ more }) => more).length)
        )
      : refillSize;
    // Anchors may also be recent. Allow a second window for duplicates and stale rows,
    // but never scan an arbitrarily large room full of tombstones on reopen.
    let budget = limit * 2;
    while (streams.length && needed && budget--) {
      const stream = streams.pop()!;
      const [roomId, negativeActivity, id] = head(stream);
      const { metaKey } = stream.rows[stream.i]!;
      const fact = stream.valid[stream.i++];
      if (fact && !anchors.has(metaKey)) {
        recent.push({ roomId, fact });
        // A stale dependency can lower activity. Don't let its obsolete index key
        // displace a newer survivor from the global selection.
        if (!query.global || fact.activity === -negativeActivity) needed--;
      }
      next = { roomId, id, activity: -negativeActivity };
      if (stream.i < stream.rows.length) insert(stream);
      else if (stream.more && needed) {
        const size = Math.max(refillSize, Math.min(skewSize, needed, budget));
        // eslint-disable-next-line no-await-in-loop
        await fill(stream.lease, startKey(roomId, next), size);
      } else if (!streams.length && !stream.more) next = undefined;
    }
  };
  const readUncatalogued = async () => {
    await read();
    // The scrub may have physically removed a fact or a dependency from the activity index.
    // Probe only the demanded keys not already checked above, in this same bounded read.
    await Promise.all(
      [...unchecked].map(
        ([id, ids]) =>
          new Promise<void>((resolve) => {
            const lease = leases.get(id)!;
            for (const key of ids) if (lease.fence.removed.has(key)) ids.delete(key);
            if (ids.size) confirmRemovals(meta, lease, ids, resolve);
            else resolve();
          })
      )
    );
  };
  await Promise.all([transactionComplete(txn), readUncatalogued()]);
  const facts = new Map<string, AllThreadsFact[]>();
  let remaining = limit;
  if (query.global && recent.length > limit - anchors.size)
    recent.sort((a, b) => order(activityPath(a.roomId, a.fact), activityPath(b.roomId, b.fact)));
  for (const { roomId, fact } of [...anchors.values(), ...recent]) {
    if (--remaining < 0) break;
    const lease = leases.get(roomId)!;
    if (!isAllThreadsWriteLeaseCurrent(lease)) continue;
    const valid = lease.fence.removed.size
      ? scrubAllThreadsFact(fact, (id) => lease.fence.removed.has(id))
      : fact;
    if (!valid) continue;
    let room = facts.get(roomId);
    if (!room) facts.set(roomId, (room = []));
    room.push(
      valid.presentation && isEncryptedRoom(sessionId, roomId) ? normalizeFact(valid, true)! : valid
    );
  }
  for (const roomId of plaintext)
    if (isEncryptedRoom(sessionId, roomId)) void scrubAllThreadsPlaintext(sessionId, roomId);
  return {
    facts,
    location: isCacheStoreWriteLeaseCurrent(locationLease) ? location : undefined,
    next,
  };
};
