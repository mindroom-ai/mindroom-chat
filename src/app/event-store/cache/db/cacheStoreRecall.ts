import type { IEvent } from 'matrix-js-sdk';
import { describeRawEventRevision, mergeRawEventRevisions } from '../../../matrix/eventRevision';
import {
  openCacheStore,
  isCacheStoreWriteLeaseCurrent,
  type CacheStoreWriteLease,
} from './cacheStoreDb';
import { isEncryptedRoom } from './cacheStoreEncryption';
import { maybeScheduleEvictionCheck } from './cacheEviction';
import { adjustRecallBytes } from './cacheStoreLedger';
import { requestResult } from './cacheStorePages';
import {
  RECALL_VECTORS_STORE,
  META_STORE,
  EVENTS_STORE,
  EVENTS_BY_ROOM_EVENT_INDEX,
  ROOM_LEDGER_STORE,
  buildMetaKey,
  buildRedactedRelationMetaKey,
  type CachedMetaRecord,
  type CachedEventRecord,
} from './cacheStoreSchema';

export type CachedRecallVector = {
  roomId: string;
  key: string;
  signature: string;
  revision: string;
  sourceIds: string[];
  scale: number;
  vector: Int8Array;
};

const cost = (row: CachedRecallVector) =>
  row.vector.byteLength +
  48 +
  new TextEncoder().encode(
    JSON.stringify([row.roomId, row.key, row.signature, row.revision, row.sourceIds])
  ).length;

/** Transient proof of an input's committed revision. Never written to the vector store. */
export const recallRawEvidence = (raw: Partial<IEvent> | undefined) => {
  if (!raw || raw.type !== 'm.room.message' || raw.unsigned?.redacted_because) return undefined;
  const { replacement } = describeRawEventRevision(raw);
  const bundled = raw.unsigned?.['m.relations']?.['m.replace'] as Partial<IEvent> | undefined;
  if (bundled?.type === 'm.room.encrypted') return undefined;
  return JSON.stringify([
    raw.sender,
    raw.origin_server_ts,
    raw.content,
    replacement,
    bundled?.content,
  ]);
};

const purges = new Map<string, Promise<void>>();

const open = async (sessionId: string) => {
  const db = await openCacheStore(sessionId, false);
  if (!db?.objectStoreNames.contains(RECALL_VECTORS_STORE))
    throw new Error('Recall cache unavailable');
  return db;
};
const roomRange = (roomId: string, after?: string) =>
  IDBKeyRange.bound([roomId, after ?? ''], [roomId, []], after !== undefined);

/** Ranking pages by room; indexing can check exact passage keys in one bounded transaction. */
export async function readRecallVectorBlock(
  sessionId: string,
  requested: string | readonly (readonly [roomId: string, key: string])[],
  after?: string
) {
  const db = await open(sessionId);
  await purges.get(sessionId);
  return new Promise<{ rows: CachedRecallVector[]; next?: string }>((resolve, reject) => {
    const transaction = db.transaction(RECALL_VECTORS_STORE);
    const store = transaction.objectStore(RECALL_VECTORS_STORE);
    const rows: CachedRecallVector[] = [];
    let bytes = 0;
    let next: string | undefined;
    const rowValue = (value: CachedRecallVector & { sources?: string[][] }) => {
      const { sources: _sources, ...row } = value;
      return row;
    };
    transaction.oncomplete = () => resolve({ rows, next });
    transaction.onabort = () => reject(transaction.error);
    if (typeof requested !== 'string') {
      for (const key of requested) {
        const get = store.get([...key]);
        get.onsuccess = () => {
          if (get.result) rows.push(rowValue(get.result));
        };
      }
      return;
    }
    const cursorRequest = store.openCursor(roomRange(requested, after));
    cursorRequest.onsuccess = () => {
      const cursor = cursorRequest.result;
      if (!cursor) return;
      const row = rowValue(cursor.value);
      bytes += cost(row);
      if (rows.length && (rows.length >= 4000 || bytes > 4 * 1024 * 1024)) {
        next = rows.at(-1)?.key;
        return;
      }
      rows.push(row);
      cursor.continue();
    };
  });
}

export async function writeRecallVectors(
  sessionId: string,
  roomId: string,
  lease: CacheStoreWriteLease,
  evidence: ReadonlyMap<string, string>,
  rows: CachedRecallVector[],
  authorize: () => boolean
) {
  const current = () =>
    authorize() && isCacheStoreWriteLeaseCurrent(lease) && !isEncryptedRoom(sessionId, roomId);
  if (
    !rows.length ||
    !evidence.size ||
    lease.sessionId !== sessionId ||
    lease.roomId !== roomId ||
    !current() ||
    rows.some((row) => row.roomId !== roomId)
  )
    return false;
  const db = await open(sessionId);
  await purges.get(sessionId);
  const changed = await new Promise<boolean>((resolve, reject) => {
    const transaction = db.transaction(
      [RECALL_VECTORS_STORE, EVENTS_STORE, META_STORE, ROOM_LEDGER_STORE],
      'readwrite'
    );
    const store = transaction.objectStore(RECALL_VECTORS_STORE);
    const meta = transaction.objectStore(META_STORE);
    const events = transaction.objectStore(EVENTS_STORE).index(EVENTS_BY_ROOM_EVENT_INDEX);
    const requests = [...evidence].map(([id, proof]) => ({
      proof,
      copies: events.getAll([roomId, id]),
      root: meta.get(buildMetaKey(roomId, id)),
      removed: meta.getKey(buildRedactedRelationMetaKey(roomId, id)),
    }));
    let remaining = requests.length;
    let accepted = false;
    const verify = () => {
      if (--remaining || !current()) return;
      if (
        !requests.every(({ proof, copies, root, removed }) => {
          if (removed.result !== undefined) return false;
          const raw = (copies.result as CachedEventRecord[]).reduce<Partial<IEvent> | undefined>(
            (raw, copy) => mergeRawEventRevisions(raw, copy.rawEvent),
            (root.result as CachedMetaRecord | undefined)?.rootEvent
          );
          const revision = describeRawEventRevision(raw ?? {});
          if (revision.replacement) {
            const removedEdit = meta.getKey(
              buildRedactedRelationMetaKey(roomId, revision.replacement.eventId)
            );
            removedEdit.onsuccess = () => {
              if (removedEdit.result !== undefined) transaction.abort();
            };
          }
          return recallRawEvidence(raw) === proof;
        })
      )
        return;
      let waiting = rows.length;
      let delta = 0;
      for (const row of rows) {
        const get = store.get([roomId, row.key]);
        get.onsuccess = () => {
          if (!current()) {
            transaction.abort();
            return;
          }
          const old = get.result as CachedRecallVector | undefined;
          delta += cost(row) - (old ? cost(old) : 0);
          store.put({ ...row, sources: row.sourceIds.map((id) => [roomId, id]) });
          if (--waiting === 0) {
            adjustRecallBytes(transaction, roomId, delta);
            accepted = true;
          }
        };
      }
    };
    // Requests are issued in order. Each final getKey follows the two reads it guards.
    requests.forEach(({ removed }) => {
      removed.onsuccess = verify;
    });
    transaction.oncomplete = () => resolve(accepted && current());
    transaction.onabort = () => {
      // An intentional stale-proof abort is not a failure of vector storage.
      if (transaction.error) reject(transaction.error);
      else resolve(false);
    };
  });
  if (changed) maybeScheduleEvictionCheck(sessionId);
  return changed;
}

/** The history transaction has already committed. Optional cleanup cannot fail that write. */
async function purge(sessionId: string, roomId?: string, ids?: readonly string[]) {
  const db = await open(sessionId);
  if (roomId && ids) {
    if (!ids.length) return;
    // Most history commits have no vectors to invalidate. The purge barrier is
    // already published, so check IndexedDB (not the ledger) without a write lock.
    const store = db.transaction(RECALL_VECTORS_STORE).objectStore(RECALL_VECTORS_STORE);
    if ((await requestResult(store.getKey(roomRange(roomId)))) === undefined) return;
  }
  await new Promise<void>((resolve, reject) => {
    const txn = db.transaction([RECALL_VECTORS_STORE, ROOM_LEDGER_STORE], 'readwrite');
    const store = txn.objectStore(RECALL_VECTORS_STORE);
    const deltas = new Map<string, number>();
    const keys = ids ? new Set<string>() : undefined;
    const sourceIndex = store.index('sources');
    const requests =
      roomId && ids
        ? ids.map((id) => sourceIndex.openCursor(IDBKeyRange.only([roomId, id])))
        : [store.openCursor(roomId ? roomRange(roomId) : undefined)];
    let pending = requests.length;
    requests.forEach((request) => {
      request.onsuccess = () => {
        const cursor = request.result;
        if (!cursor) {
          if (--pending === 0) deltas.forEach((delta, room) => adjustRecallBytes(txn, room, delta));
          return;
        }
        const row = cursor.value as CachedRecallVector;
        const key = JSON.stringify(cursor.primaryKey);
        if (!keys?.has(key)) {
          keys?.add(key);
          deltas.set(row.roomId, (deltas.get(row.roomId) ?? 0) - cost(row));
          cursor.delete();
        }
        cursor.continue();
      };
    });
    txn.oncomplete = () => resolve();
    txn.onabort = () => reject(txn.error);
  });
}

// Publish the barrier before opening IDB so a reprojection cannot reuse rows about to be deleted.
export function purgeRecallVectors(sessionId: string, roomId?: string, ids?: readonly string[]) {
  const task = purge(sessionId, roomId, ids);
  const pending = Promise.allSettled([purges.get(sessionId), task]).then(() => {
    if (purges.get(sessionId) === pending) purges.delete(sessionId);
  });
  purges.set(sessionId, pending);
  return task;
}
