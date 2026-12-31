import { recallRawEvidence } from '../recallEvidence';
import 'fake-indexeddb/auto';
import { expect, it } from 'vitest';
import {
  captureCacheStoreWriteLease,
  deleteCacheStoreDb,
  getCacheStoreDbName,
  openCacheStore,
  readRoomTextBytes,
  readSessionTotalCachedBytes,
} from './cacheStoreDb';
import { loadCachedRoomEvent } from './cacheStoreEvents';
import { saveRoomEventsToCacheCommitted } from './cacheStoreSaves';
import { registerEncryptedRoomCheck } from './cacheStoreEncryption';
import { clearRoomCachedContent } from './cacheEviction';
import { enqueueCacheWork } from './cacheScheduler';
import { purgeRecallVectors } from './cacheStoreRecall';
import { readRecallVectorBlock, writeRecallVectors } from '../recallRepository';

it('charges one copy and rejects a revoked, changed or encrypted source without disturbing history', async () => {
  const session = 'recall-vector-test';
  const room = '!room:example.test';
  const original = {
    event_id: '$original',
    room_id: room,
    origin_server_ts: 1,
    type: 'm.room.message',
    sender: '@writer:example.test',
    content: { msgtype: 'm.text', body: 'Synthetic passage' },
  };
  const lease = captureCacheStoreWriteLease(session, room);
  expect(await saveRoomEventsToCacheCommitted(session, room, [original])).toBe(true);
  const textBytes = await readRoomTextBytes(session, room);
  const total = await readSessionTotalCachedBytes(session);
  const record = {
    roomId: room,
    key: 'chunk',
    signature: 'model',
    revision: 'digest',
    sourceIds: ['$original'],
    scale: 1 / 127,
    vector: Int8Array.of(127, 0),
  };
  const proof = new Map([['$original', recallRawEvidence(original)!]]);
  expect(await writeRecallVectors(session, room, lease, proof, [record], () => true)).toBe(true);
  let checks = 0;
  await expect(
    writeRecallVectors(session, room, lease, proof, [record], () => ++checks < 3)
  ).resolves.toBe(false);
  const charged = await readSessionTotalCachedBytes(session);
  expect(charged).toBeGreaterThan(total);
  expect(await writeRecallVectors(session, room, lease, proof, [record], () => true)).toBe(true);
  expect(await readSessionTotalCachedBytes(session)).toBe(charged);
  expect(await readRoomTextBytes(session, room)).toBe(textBytes);
  expect((await readRecallVectorBlock(session, room)).rows).toEqual([record]);
  expect(await writeRecallVectors(session, room, lease, proof, [record], () => false)).toBe(false);
  const edited = { ...original, content: { ...original.content, body: 'Changed evidence' } };
  expect(await saveRoomEventsToCacheCommitted(session, room, [edited])).toBe(true);
  expect(await writeRecallVectors(session, room, lease, proof, [record], () => true)).toBe(false);
  expect(await loadCachedRoomEvent(session, room, original.event_id)).toMatchObject({
    content: edited.content,
  });
  expect((await readRecallVectorBlock(session, room)).rows).toEqual([]);
  const nextProof = new Map([[original.event_id, recallRawEvidence(edited)!]]);
  const unregisterEncryption = registerEncryptedRoomCheck(session, () => true);
  try {
    expect(await writeRecallVectors(session, room, lease, nextProof, [record], () => true)).toBe(
      false
    );
  } finally {
    unregisterEncryption();
  }
  await clearRoomCachedContent(session, room);
  expect(await writeRecallVectors(session, room, lease, nextProof, [record], () => true)).toBe(
    false
  );
  expect((await readRecallVectorBlock(session, room)).rows).toEqual([]);
  expect(recallRawEvidence({ ...original, type: 'm.room.encrypted' })).toBeUndefined();
  expect((await openCacheStore(session))?.version).toBe(12);
});

it('does not recreate a deleted database when a queued purge starts late', async () => {
  const session = 'recall-queued-purge';
  const name = getCacheStoreDbName(session);
  expect(await openCacheStore(session)).toBeDefined();
  let release!: () => void;
  const blocked = new Promise<void>((resolve) => {
    release = resolve;
  });
  void enqueueCacheWork(session, 'background', () => blocked);
  const purge = purgeRecallVectors(session).catch(() => undefined);
  try {
    await deleteCacheStoreDb(session);
  } finally {
    release();
    await purge;
  }
  expect(await indexedDB.databases()).not.toContainEqual(expect.objectContaining({ name }));
});
