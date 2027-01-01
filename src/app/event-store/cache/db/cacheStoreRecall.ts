import { randomUuid } from '../../../lib/randomUuid';
import { notifyHistoryCacheChange } from '../historyCacheChanges';
import {
  dirtyKeywordSources,
  keywordStores,
  presentKeywordStores,
  purgeKeywordRoomRows,
} from './cacheStoreKeywords';
import { enqueueCacheWork } from './cacheScheduler';
import { openCacheStore } from './cacheStoreDb';
import { adjustRecallBytes } from './cacheStoreLedger';
import { requestResult, transactionComplete } from './cacheStorePages';
import {
  META_STORE,
  recallEncryptionKey,
  recallMembershipKey,
  RECALL_VECTORS_STORE,
  ROOM_LEDGER_STORE,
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
  // A room discard or vector purge can be queued while this work is waiting for its turn.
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

export const recallMutationStores = (db: IDBDatabase) => [
  ...keywordStores(db),
  ...(db.objectStoreNames.contains(RECALL_VECTORS_STORE) ? [RECALL_VECTORS_STORE] : []),
];
export const recallScrubStores = (db: IDBDatabase) => [
  ...presentKeywordStores(db),
  ...(db.objectStoreNames.contains(RECALL_VECTORS_STORE) ? [RECALL_VECTORS_STORE] : []),
];

async function purgeVectorRows(txn: IDBTransaction, roomId?: string, ids?: ReadonlySet<string>) {
  const deltas = new Map<string, number>();
  if (!txn.objectStoreNames.contains(RECALL_VECTORS_STORE)) return deltas;
  const store = txn.objectStore(RECALL_VECTORS_STORE);
  if (roomId && ids && !(await requestResult(store.getKey(recallVectorRoomRange(roomId)))))
    return deltas;
  const sourceIndex = store.index('sources');
  const retire = (request: IDBRequest<IDBCursorWithValue | null>) =>
    new Promise<void>((resolve, reject) => {
      request.onerror = () => reject(request.error);
      request.onsuccess = () => {
        const cursor = request.result;
        if (!cursor) {
          resolve();
          return;
        }
        const row = cursor.value as CachedRecallVector;
        deltas.set(row.roomId, (deltas.get(row.roomId) ?? 0) - recallVectorCost(row));
        cursor.delete();
        cursor.continue();
      };
    });
  if (roomId && ids) {
    // Delete the preceding source's rows before visiting the next source, so
    // shared vectors are counted once without keeping a set of all vector keys.
    for (const id of ids) {
      // eslint-disable-next-line no-await-in-loop
      await retire(sourceIndex.openCursor(IDBKeyRange.only([roomId, id])));
    }
  } else await retire(store.openCursor(roomId ? recallVectorRoomRange(roomId) : undefined));
  return deltas;
}

export async function invalidateRecallSources(
  txn: IDBTransaction,
  roomId: string,
  ids: Set<string>,
  removed?: ReadonlySet<string>
) {
  if (!ids.size) return;
  const { targets, delta } = await dirtyKeywordSources(txn, roomId, ids, removed);
  const vectors = await purgeVectorRows(txn, roomId, targets);
  adjustRecallBytes(txn, roomId, delta + (vectors.get(roomId) ?? 0));
  targets.forEach((id) => ids.add(id));
}

type MembershipLoss = { metaKey: string; roomId: string; generation: string };

const readMembershipLosses = (meta: IDBObjectStore) =>
  requestResult<MembershipLoss[]>(
    meta.getAll(IDBKeyRange.bound(recallMembershipKey(''), recallMembershipKey('\uffff')))
  );

export async function readRecallMembershipLosses(sessionId: string) {
  const db = await openCacheStore(sessionId, false);
  if (!db) return;
  return readMembershipLosses(db.transaction(META_STORE).objectStore(META_STORE));
}

export async function readRecallAccountAdmission(sessionId: string) {
  const db = await openCacheStore(sessionId, false);
  if (!db) return;
  const meta = db.transaction(META_STORE).objectStore(META_STORE);
  const prefix = recallEncryptionKey('');
  const [losses, encrypted] = await Promise.all([
    readMembershipLosses(meta),
    requestResult(meta.getAllKeys(IDBKeyRange.bound(prefix, recallEncryptionKey('\uffff')))),
  ]);
  return { losses, encrypted: encrypted.map((key) => String(key).slice(prefix.length)) };
}

export async function readRecallRoomAdmission(sessionId: string, roomId: string) {
  const db = await openCacheStore(sessionId, false);
  if (!db) throw new Error('History cache unavailable');
  const meta = db.transaction(META_STORE).objectStore(META_STORE);
  const [encrypted, left] = await Promise.all([
    requestResult(meta.getKey(recallEncryptionKey(roomId))),
    requestResult(meta.getKey(recallMembershipKey(roomId))),
  ]);
  return { encrypted: encrypted !== undefined, left: left !== undefined };
}

/** Only clear the loss generation that preceded the joined-rooms request. */
export async function clearRecallMembershipLosses(
  sessionId: string,
  confirmed: MembershipLoss[],
  current: (roomId: string) => boolean
) {
  if (!confirmed.length) return;
  const db = await openCacheStore(sessionId, false);
  if (!db) return;
  const txn = db.transaction(META_STORE, 'readwrite');
  const done = transactionComplete(txn);
  const meta = txn.objectStore(META_STORE);
  const cleared: string[] = [];
  for (const { metaKey, generation, roomId } of confirmed) {
    const get = meta.get(metaKey);
    get.onsuccess = () => {
      if ((get.result as MembershipLoss | undefined)?.generation !== generation || !current(roomId))
        return;
      meta.delete(metaKey);
      cleared.push(roomId);
    };
  }
  await done;
  for (const roomId of cleared)
    notifyHistoryCacheChange(sessionId, { roomId, ids: null, membershipLost: false });
}

export function discardRecallRoom(
  sessionId: string,
  roomId: string,
  membershipLost?: true,
  current?: () => boolean,
  existingOnly = false
) {
  const task = openCacheStore(sessionId, existingOnly ? 'existing' : false).then(async (db) => {
    if (!db || current?.() === false) return;
    const txn = db.transaction(
      [...recallScrubStores(db), META_STORE, ROOM_LEDGER_STORE],
      'readwrite'
    );
    const done = transactionComplete(txn);
    void done.catch(() => undefined);
    if (membershipLost)
      txn.objectStore(META_STORE).put({
        metaKey: recallMembershipKey(roomId),
        roomId,
        generation: randomUuid(),
      } satisfies MembershipLoss);
    adjustRecallBytes(txn, roomId, await scrubRecallRoom(txn, roomId));
    await done;
    notifyHistoryCacheChange(sessionId, { roomId, ids: null, membershipLost });
  });
  return trackPurge(sessionId, task);
}

export async function scrubRecallRoom(txn: IDBTransaction, roomId: string, encrypted = false) {
  if (encrypted) txn.objectStore(META_STORE).put({ metaKey: recallEncryptionKey(roomId) });
  const [keywords, vectors] = await Promise.all([
    purgeKeywordRoomRows(txn, roomId),
    purgeVectorRows(txn, roomId),
  ]);
  return (vectors.get(roomId) ?? 0) - keywords;
}

async function purge(db: IDBDatabase, roomId?: string) {
  const txn = db.transaction([RECALL_VECTORS_STORE, ROOM_LEDGER_STORE], 'readwrite');
  const done = transactionComplete(txn);
  void done.catch(() => undefined);
  const deltas = await purgeVectorRows(txn, roomId);
  deltas.forEach((delta, room) => adjustRecallBytes(txn, room, delta));
  await done;
}

// Publish the barrier before the task resumes after opening IDB, so reprojection cannot reuse these rows.
function trackPurge(sessionId: string, task: Promise<void>) {
  const pending = Promise.allSettled([purges.get(sessionId), task]).then(() => {
    if (purges.get(sessionId) === pending) purges.delete(sessionId);
  });
  purges.set(sessionId, pending);
  return task;
}

export function purgeRecallVectors(sessionId: string, roomId?: string) {
  return trackPurge(
    sessionId,
    openRecallVectorStore(sessionId).then((db) =>
      enqueueCacheWork(sessionId, 'background', () => purge(db, roomId))
    )
  );
}
