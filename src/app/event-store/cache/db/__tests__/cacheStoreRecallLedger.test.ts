import 'fake-indexeddb/auto';
import { expect, it, vi } from 'vitest';
import {
  captureCacheStoreWriteLease,
  openCacheStore,
  readRoomTextBytes,
  readSessionTotalCachedBytes,
} from '../cacheStoreDb';
import { saveRoomEventsToCacheCommitted } from '../cacheStoreEvents';
import {
  readRecallVectorBlock,
  recallRawEvidence,
  writeRecallVectors,
} from '../../recallVectorRepository';
import { purgeRecallVectors } from '../cacheStoreRecall';
import { beginEvictionProof, getEvictionProof } from '../cacheEvictionProof';
import { updateMetaRecord } from '../cacheStoreMeta';
import {
  buildMetaKey,
  EVENTS_STORE,
  getCacheStoreByteBudget,
  META_STORE,
  RECALL_VECTORS_STORE,
  ROOM_LEDGER_STORE,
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
    // Readers wait for cleanup, which owns only the derivative and its byte charge.
    expect((await readRecallVectorBlock(session, roomId)).rows).toEqual([]);
    const writes = transactions.mock.calls
      .filter(([, mode]) => mode === 'readwrite')
      .map(([stores]) => stores);
    expect(writes).toEqual([
      expect.arrayContaining([EVENTS_STORE, META_STORE, ROOM_LEDGER_STORE]),
      [RECALL_VECTORS_STORE, ROOM_LEDGER_STORE],
    ]);
  } finally {
    transactions.mockRestore();
  }
});
