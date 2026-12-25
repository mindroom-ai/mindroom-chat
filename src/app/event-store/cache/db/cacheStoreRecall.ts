import { enqueueCacheWork } from './cacheScheduler';
import { openCacheStore } from './cacheStoreDb';
import { adjustRecallBytes } from './cacheStoreLedger';
import { requestResult } from './cacheStorePages';
import { RECALL_VECTORS_STORE, ROOM_LEDGER_STORE } from './cacheStoreSchema';

export type CachedRecallVector = {
  roomId: string;
  key: string;
  signature: string;
  revision: string;
  sourceIds: string[];
  scale: number;
  vector: Int8Array;
};

export const recallVectorCost = (row: CachedRecallVector) =>
  row.vector.byteLength +
  48 +
  new TextEncoder().encode(
    JSON.stringify([row.roomId, row.key, row.signature, row.revision, row.sourceIds])
  ).length;

const purges = new Map<string, Promise<void>>();

export const openRecallVectorStore = async (sessionId: string) => {
  const db = await openCacheStore(sessionId, false);
  if (!db?.objectStoreNames.contains(RECALL_VECTORS_STORE))
    throw new Error('Recall cache unavailable');
  return db;
};
export const recallVectorRoomRange = (roomId: string, after?: string) =>
  IDBKeyRange.bound([roomId, after ?? ''], [roomId, []], after !== undefined);

export async function enqueueRecallVectorWork<T>(
  sessionId: string,
  run: () => Promise<T>,
  lane: 'background' | 'interactive' = 'background'
) {
  if (lane === 'interactive') {
    // Ranking checks row revisions, so only wait for the purge already pending.
    await purges.get(sessionId);
    return enqueueCacheWork(sessionId, lane, run);
  }
  // A history commit can queue a purge while this work is waiting for its turn.
  // Release the turn if that happens: the purge needs the same lane.
  /* eslint-disable no-await-in-loop */
  for (;;) {
    await purges.get(sessionId);
    const result = await enqueueCacheWork(sessionId, 'background', async () =>
      purges.has(sessionId) ? undefined : { value: await run() }
    );
    if (result) return result.value;
  }
  /* eslint-enable no-await-in-loop */
}

/** The history transaction has already committed. Optional cleanup cannot fail that write. */
async function purge(db: IDBDatabase, roomId?: string, ids?: readonly string[]) {
  if (roomId && ids) {
    if (!ids.length) return;
    // Most history commits have no vectors to invalidate. The purge barrier is
    // already published, so check IndexedDB (not the ledger) without a write lock.
    const store = db.transaction(RECALL_VECTORS_STORE).objectStore(RECALL_VECTORS_STORE);
    if ((await requestResult(store.getKey(recallVectorRoomRange(roomId)))) === undefined) return;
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
        : [store.openCursor(roomId ? recallVectorRoomRange(roomId) : undefined)];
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
          deltas.set(row.roomId, (deltas.get(row.roomId) ?? 0) - recallVectorCost(row));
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
  const task = openRecallVectorStore(sessionId).then((db) =>
    enqueueCacheWork(sessionId, 'background', () => purge(db, roomId, ids))
  );
  const pending = Promise.allSettled([purges.get(sessionId), task]).then(() => {
    if (purges.get(sessionId) === pending) purges.delete(sessionId);
  });
  purges.set(sessionId, pending);
  return task;
}
