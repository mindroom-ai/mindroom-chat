import { recallRawEvidence } from '../../recallEvidence';
import 'fake-indexeddb/auto';
import { expect, it, vi } from 'vitest';
import {
  captureCacheStoreWriteLease,
  openCacheStore,
  readRoomTextBytes,
  readSessionTotalCachedBytes,
  resetCacheStoreForTesting,
} from '../cacheStoreDb';
import { saveRoomEventsToCacheCommitted } from '../cacheStoreSaves';
import { readRecallVectorBlock, writeRecallVectors } from '../../recallRepository';
import { purgeRecallVectors } from '../cacheStoreRecall';
import { beginEvictionProof, getEvictionProof } from '../cacheEvictionProof';
import { updateMetaRecord } from '../cacheStoreMeta';
import { requestResult, transactionComplete } from '../cacheStorePages';
import {
  buildMetaKey,
  EVENTS_STORE,
  getCacheStoreByteBudget,
  META_STORE,
  KEYWORD_STORES,
  RECALL_VECTORS_STORE,
  ROOM_LEDGER_STORE,
  type CachedMetaRecord,
  type CachedRoomLedgerRecord,
} from '../cacheStoreSchema';

const roomId = '!room:example.test';
const raw = {
  event_id: '$source',
  room_id: roomId,
  origin_server_ts: 1,
  type: 'm.room.message',
  sender: '@writer:example.test',
  content: { msgtype: 'm.text', body: 'Synthetic reply' },
};
const vector = {
  roomId,
  key: 'chunk',
  signature: 'model',
  revision: 'digest',
  sourceIds: [raw.event_id],
  scale: 1 / 127,
  vector: Int8Array.of(127, 0),
};
const cacheVector = (session: string, bytes = vector.vector) => {
  const evidence = new Map([[raw.event_id, recallRawEvidence(raw)!]]);
  return writeRecallVectors(
    session,
    roomId,
    captureCacheStoreWriteLease(session, roomId),
    evidence,
    [{ ...vector, vector: bytes }],
    () => true
  );
};

it('upgrades schema 10 by removing receipt rows and only their ledger bytes', async () => {
  const session = 'recall-v10-upgrade';
  const open = indexedDB.open.bind(indexedDB);
  const v10 = vi.spyOn(indexedDB, 'open').mockImplementationOnce((name) => open(name, 10));
  const old = (await openCacheStore(session))!;
  v10.mockRestore();
  await saveRoomEventsToCacheCommitted(session, roomId, [raw]);
  expect(await cacheVector(session)).toBe(true);
  const bytes = await readSessionTotalCachedBytes(session);
  const textBytes = await readRoomTextBytes(session, roomId);
  const receiptBytes = 200;
  const txn = old.transaction([META_STORE, ROOM_LEDGER_STORE], 'readwrite');
  const meta = txn.objectStore(META_STORE);
  for (const [scope, fields] of [
    ['__recall_access', { recallAccess: { receiptBytes } }],
    [`__recall_access|${raw.event_id}`, { recallGeneration: 'joined' }],
  ] as const) {
    meta.put({ metaKey: buildMetaKey(roomId, scope), roomId, scope, updatedAt: 1, ...fields });
  }
  const ledger = txn.objectStore(ROOM_LEDGER_STORE);
  const get = ledger.get(roomId);
  get.onsuccess = () => {
    const row = get.result as CachedRoomLedgerRecord;
    ledger.put({
      ...row,
      approxBytes: row.approxBytes + receiptBytes,
      recallBytes: row.recallBytes! + receiptBytes,
    });
  };
  await transactionComplete(txn);
  old.close();
  resetCacheStoreForTesting();

  const db = (await openCacheStore(session))!;
  expect(db.version).toBe(12);
  const rows = await requestResult<CachedMetaRecord[]>(
    db.transaction(META_STORE).objectStore(META_STORE).getAll()
  );
  expect(rows.some(({ scope }) => scope.startsWith('__recall_access'))).toBe(false);
  expect(await readSessionTotalCachedBytes(session)).toBe(bytes);
  expect(await readRoomTextBytes(session, roomId)).toBe(textBytes);
  expect((await readRecallVectorBlock(session, roomId)).rows).toEqual([vector]);
});

it('charges and purges a vector whose only eligible source is a cached root', async () => {
  const session = 'recall-meta-only';
  await updateMetaRecord(session, roomId, raw.event_id, (_, store) => {
    store.put({
      metaKey: buildMetaKey(roomId, raw.event_id),
      roomId,
      scope: raw.event_id,
      updatedAt: 1,
      rootEvent: raw,
    });
  });
  expect(await readSessionTotalCachedBytes(session)).toBe(0);
  expect(await cacheVector(session)).toBe(true);
  const bytes = await readSessionTotalCachedBytes(session);
  expect(bytes).toBeGreaterThan(0);
  expect(await readRoomTextBytes(session, roomId)).toBe(0);
  await purgeRecallVectors(session, roomId);
  expect(await readSessionTotalCachedBytes(session)).toBe(0);
});

it('drops a cached protected-budget verdict when a vector shrinks or is purged', async () => {
  const session = 'recall-proof-purge';
  await saveRoomEventsToCacheCommitted(session, roomId, [raw]);
  const baseline = await readSessionTotalCachedBytes(session);
  const wide = new Int8Array(64);
  expect(await cacheVector(session, wide)).toBe(true);
  const before = await readSessionTotalCachedBytes(session);
  const shrink = wide.byteLength - vector.vector.byteLength;
  const db = (await openCacheStore(session))!;
  const setVerdict = (excess: number) => {
    const budget = getCacheStoreByteBudget();
    const verdict = beginEvictionProof(session, db);
    verdict.install({
      budget,
      totalProtectedBytes: budget + excess,
      expiresAt: Date.now() + 30_000,
      result: {
        underPressure: true,
        bytesBefore: budget + excess,
        bytesAfter: budget + excess,
        evictedMxcUris: [],
        evictedRoomIds: [],
      },
    });
    verdict.finish();
    expect(getEvictionProof(session)).toMatchObject({ underPressure: true });
  };
  setVerdict(shrink);
  expect(await cacheVector(session)).toBe(true);
  expect(await readSessionTotalCachedBytes(session)).toBe(before - shrink);
  expect(getEvictionProof(session)).toBeUndefined();

  const bytes = before - shrink - baseline;
  expect(bytes).toBeGreaterThan(0);
  setVerdict(bytes);
  const purge = purgeRecallVectors(session, roomId);
  expect(getEvictionProof(session)).toMatchObject({ underPressure: true });
  await purge;
  expect(await readSessionTotalCachedBytes(session)).toBe(baseline);
  expect(getEvictionProof(session)).toBeUndefined();
});

it('still purges a changed event when earlier writes left its vector unaccounted', async () => {
  const session = 'recall-previously-unaccounted';
  await saveRoomEventsToCacheCommitted(session, roomId, [raw]);
  expect(await cacheVector(session)).toBe(true);
  const db = (await openCacheStore(session))!;
  await new Promise<void>((resolve, reject) => {
    const txn = db.transaction(ROOM_LEDGER_STORE, 'readwrite');
    txn.objectStore(ROOM_LEDGER_STORE).delete(roomId);
    txn.oncomplete = () => resolve();
    txn.onabort = () => reject(txn.error);
  });
  const edited = { ...raw, content: { ...raw.content, body: 'Changed evidence' } };
  const transactions = vi.spyOn(db, 'transaction');
  try {
    expect(await saveRoomEventsToCacheCommitted(session, roomId, [edited])).toBe(true);
    // The single source transaction retires the vector even with a missing prior byte charge.
    expect((await readRecallVectorBlock(session, roomId)).rows).toEqual([]);
    const writes = transactions.mock.calls
      .filter(([, mode]) => mode === 'readwrite')
      .map(([stores]) => stores);
    expect(writes).toEqual([
      expect.arrayContaining([
        EVENTS_STORE,
        META_STORE,
        ROOM_LEDGER_STORE,
        RECALL_VECTORS_STORE,
        ...KEYWORD_STORES,
      ]),
    ]);
  } finally {
    transactions.mockRestore();
  }
});
