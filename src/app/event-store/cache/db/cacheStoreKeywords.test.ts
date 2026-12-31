import 'fake-indexeddb/auto';
import { expect, it, vi } from 'vitest';
import { captureCacheStoreWriteLease, openCacheStore } from './cacheStoreDb';
import { saveRoomEventsToCacheCommitted } from './cacheStoreSaves';
import { loadCachedRoomEvent } from './cacheStoreEvents';
import { loadCachedThreadSummaries, saveCachedThreadSummaries } from './cacheStoreSummaries';
import { subscribeHistoryCacheChanges, writeRecallVectors } from '../recallRepository';
import { scrubAllThreadsPlaintext } from './cacheStoreAllThreads';
import { clearRoomCachedContent, runCacheEvictionIfOverBudget } from './cacheEviction';
import type { KeywordRoom } from '../keywordEntries';
import { recallRawEvidence } from '../recallEvidence';
import { requestResult } from './cacheStorePages';
import {
  beginKeywordRoom,
  commitKeywordPage,
  getKeywordRoom,
  keywordDirtyPage,
  openKeywordGate,
  purgeKeywordRoom,
  setKeywordEnabled,
} from './cacheStoreKeywords';
import {
  __setCacheStoreByteBudgetForTests,
  KEYWORD_DOCS,
  KEYWORD_DIRTY,
  KEYWORD_LINKS,
  KEYWORD_POS,
  KEYWORD_SHARDS,
  KEYWORD_STORES,
  RECALL_VECTORS_STORE,
  ROOM_LEDGER_STORE,
  type CachedRoomLedgerRecord,
} from './cacheStoreSchema';

const roomId = '!room:example.test';
const original = {
  event_id: '$msg',
  room_id: roomId,
  origin_server_ts: 1,
  type: 'm.room.message',
  sender: '@writer:example.test',
  content: { msgtype: 'm.text', body: 'synthetic prompt' },
};
const key = JSON.stringify(['message', roomId, original.event_id]);
const put = {
  entry: {
    key,
    roomId,
    kind: 'message' as const,
    eventId: original.event_id,
    sourceIds: [original.event_id],
    timestamp: 1,
    text: original.content.body,
    stamp: 'revision',
    revision: original.event_id,
    encrypted: false,
    sender: original.sender,
  },
  folded: ' synthetic prompt ',
  offsets: [0],
  starts: [0],
  proof: new Map([[original.event_id, recallRawEvidence(original)!]]),
};

it('journals changed sources and rejects an older writer without affecting history', async () => {
  const session = 'keyword-journal';
  await saveRoomEventsToCacheCommitted(session, roomId, [original]);
  const db = (await openCacheStore(session))!;
  const gate = (await openKeywordGate(db))!;
  const state = (await beginKeywordRoom(db, gate, roomId, 'projection', () => true))!;
  const current = await commitKeywordPage(db, gate, state, [], [put], null);
  expect(current?.state.cursor).toBeNull();
  await saveRoomEventsToCacheCommitted(session, roomId, [original]);
  expect(
    await requestResult(db.transaction(KEYWORD_DIRTY).objectStore(KEYWORD_DIRTY).count())
  ).toBe(0);
  const newer = { ...original, content: { ...original.content, body: 'new words' } };
  await saveRoomEventsToCacheCommitted(session, roomId, [newer]);
  expect(
    await requestResult(
      db.transaction(KEYWORD_DIRTY).objectStore(KEYWORD_DIRTY).getKey([roomId, original.event_id])
    )
  ).toBeDefined();
  expect(await requestResult(db.transaction(KEYWORD_DOCS).objectStore(KEYWORD_DOCS).count())).toBe(
    0
  );
  expect(await commitKeywordPage(db, gate, current!.state, [], [put], undefined)).toBeUndefined();
  expect(await loadCachedRoomEvent(session, roomId, original.event_id)).toMatchObject({
    content: newer.content,
  });
});

const readLedger = (db: IDBDatabase) =>
  requestResult<CachedRoomLedgerRecord>(
    db.transaction(ROOM_LEDGER_STORE).objectStore(ROOM_LEDGER_STORE).get(roomId)
  );

it('leaves the bookmark, dirty rows and ledger untouched when a page exceeds its allowance', async () => {
  const session = 'keyword-pressure';
  await saveRoomEventsToCacheCommitted(session, roomId, [original]);
  const db = (await openCacheStore(session))!;
  const gate = (await openKeywordGate(db))!;
  const state = (await beginKeywordRoom(db, gate, roomId, 'projection', () => true))!;
  const id = original.event_id;
  const receipt = { id, stamp: 'old', proof: put.proof.get(id) };
  await commitKeywordPage(db, gate, state, [], [put], id, [receipt]);
  const edited = { ...original, content: { ...original.content, body: 'updated searchable text' } };
  await saveRoomEventsToCacheCommitted(session, roomId, [edited]);
  const next = {
    ...put,
    entry: { ...put.entry, text: edited.content.body },
    folded: ` ${edited.content.body} `,
    proof: new Map([[id, recallRawEvidence(edited)!]]),
  };
  const current = (await getKeywordRoom(db.transaction(KEYWORD_STORES), roomId))!;
  const snapshot = () => {
    const stores = [...KEYWORD_STORES, ROOM_LEDGER_STORE];
    const txn = db.transaction(stores);
    return Promise.all(stores.map((name) => requestResult(txn.objectStore(name).getAll())));
  };
  const before = await snapshot();
  expect(await commitKeywordPage(db, gate, current, [id], [next], null, [], [key], 0)).toEqual({
    parked: true,
  });
  expect(await snapshot()).toEqual(before);
  expect(await loadCachedRoomEvent(session, roomId, id)).toMatchObject({ content: edited.content });

  const shrank = await commitKeywordPage(db, gate, current, [id], [], null, [], [key], 0);
  expect(shrank).toMatchObject({
    state: { bytes: 0, cursor: null, revision: current.revision + 1 },
  });
  expect(await readLedger(db)).not.toHaveProperty('recallBytes');
  expect(
    await commitKeywordPage(db, gate, current, [id], [next], null, [], [key], 0)
  ).toBeUndefined();
});

it('charges receipt overwrites and journals without an events store in the summary transaction', async () => {
  const session = 'keyword-journal-budget';
  await saveRoomEventsToCacheCommitted(session, roomId, [original]);
  const db = (await openCacheStore(session))!;
  const baseline = await readLedger(db);
  const gate = (await openKeywordGate(db))!;
  const start = (await beginKeywordRoom(db, gate, roomId, 'projection', () => true))!;
  const id = original.event_id;
  const owner = '$owner';
  const receipt = { id, stamp: 's', owner, relation: 'notice' as const, proof: put.proof.get(id) };
  expect(await commitKeywordPage(db, gate, start, [], [], null, [receipt], [], 0)).toEqual({
    parked: true,
  });
  expect(await readLedger(db)).toEqual(baseline);
  const indexed = (await commitKeywordPage(db, gate, start, [], [], null, [receipt]))!;
  expect(indexed.state.bytes).toBeGreaterThan(0);
  const updated = { ...receipt, stamp: `${receipt.stamp} wider` };
  const overwritten = (await commitKeywordPage(db, gate, indexed.state, [], [], null, [updated]))!;
  expect(overwritten.state.bytes - indexed.state.bytes).toBeGreaterThan(0);
  const readRoom = async () => (await getKeywordRoom(db.transaction(KEYWORD_STORES), roomId))!;
  const journal = (after?: string) =>
    keywordDirtyPage(db.transaction(KEYWORD_DIRTY), roomId, 1, after);
  const saveTitle = (summaryText: string) =>
    saveCachedThreadSummaries(
      session,
      roomId,
      new Map([[id, { summaryText, generatedTs: 1, messageCount: 1 }]])
    );
  await saveTitle('first summary');
  expect((await loadCachedThreadSummaries(session, roomId)).get(id)?.summaryText).toBe(
    'first summary'
  );
  const pending = await readRoom();
  expect(pending.bytes).toBeGreaterThan(overwritten.state.bytes);
  expect(await journal()).toEqual([{ id }]);
  expect(await journal(id)).toEqual([{ id: owner }]);
  expect(await journal(owner)).toEqual([]);
  expect(await readLedger(db)).toEqual({
    ...baseline,
    approxBytes: baseline.approxBytes + pending.bytes,
    recallBytes: pending.bytes,
  });
  await saveTitle('second summary');
  const repeated = await readRoom();
  expect(repeated.bytes).toBe(pending.bytes);
  expect(repeated.revision).toBe(pending.revision + 1);
  const repaired = await commitKeywordPage(
    db,
    gate,
    repeated,
    [id, owner],
    [],
    null,
    [updated],
    [],
    0
  );
  expect(repaired).toMatchObject({ state: { bytes: overwritten.state.bytes } });
  expect(await journal()).toEqual([]);
  expect(await readLedger(db)).toEqual({
    ...baseline,
    approxBytes: baseline.approxBytes + overwritten.state.bytes,
    recallBytes: overwritten.state.bytes,
  });
  await purgeKeywordRoom(db, roomId);
  expect(await readLedger(db)).toEqual(baseline);
});

it('never admits unknown rooms or ciphertext, and fences room and settings clears', async () => {
  const session = 'keyword-clear';
  await saveRoomEventsToCacheCommitted(session, roomId, [original]);
  const db = (await openCacheStore(session))!;
  const gate = (await openKeywordGate(db))!;
  expect(await beginKeywordRoom(db, gate, roomId, 'projection', () => false)).toBeUndefined();
  const state = (await beginKeywordRoom(db, gate, roomId, 'projection', () => true))!;
  const current = await commitKeywordPage(db, gate, state, [], [put], null);
  expect(current).toBeDefined();
  await clearRoomCachedContent(session, roomId);
  for (const store of KEYWORD_STORES.slice(1))
    expect(await requestResult(db.transaction(store).objectStore(store).count())).toBe(0);
  expect(await commitKeywordPage(db, gate, current!.state, [], [put], undefined)).toBeUndefined();
  await purgeKeywordRoom(db, roomId, true);
  expect(await beginKeywordRoom(db, gate, roomId, 'projection', () => true)).toBeUndefined();
  await setKeywordEnabled(db, false);
  expect(await openKeywordGate(db)).toBeUndefined();
  expect(
    await beginKeywordRoom(db, gate, '!other:example.test', 'projection', () => true)
  ).toBeUndefined();
});

it('retires both keyword and vector derivatives in the transaction that accepts a redaction', async () => {
  const session = 'keyword-redaction';
  await saveRoomEventsToCacheCommitted(session, roomId, [original]);
  const db = (await openCacheStore(session))!;
  const gate = (await openKeywordGate(db))!;
  const state = (await beginKeywordRoom(db, gate, roomId, 'projection', () => true))!;
  const indexed = (await commitKeywordPage(db, gate, state, [], [put], null, [
    { id: original.event_id, stamp: 'receipt', proof: put.proof.get(original.event_id) },
  ]))!;
  expect(
    await writeRecallVectors(
      session,
      roomId,
      captureCacheStoreWriteLease(session, roomId),
      put.proof,
      [
        {
          roomId,
          key,
          signature: 'fixture',
          revision: '$msg',
          sourceIds: ['$msg'],
          scale: 1,
          vector: new Int8Array([1]),
        },
      ],
      () => true
    )
  ).toBe(true);
  let atRedaction:
    Promise<[number, number, number, CachedRoomLedgerRecord, KeywordRoom | undefined]> | undefined;
  const unsubscribe = subscribeHistoryCacheChanges(session, ({ removed }) => {
    if (!removed?.includes('$msg')) return;
    const txn = db.transaction([...KEYWORD_STORES, RECALL_VECTORS_STORE, ROOM_LEDGER_STORE]);
    atRedaction = Promise.all([
      requestResult(txn.objectStore(KEYWORD_DOCS).count()),
      requestResult(txn.objectStore(RECALL_VECTORS_STORE).count()),
      requestResult(txn.objectStore(KEYWORD_LINKS).count()),
      requestResult<CachedRoomLedgerRecord>(txn.objectStore(ROOM_LEDGER_STORE).get(roomId)),
      getKeywordRoom(txn, roomId),
    ]);
  });
  try {
    await saveRoomEventsToCacheCommitted(session, roomId, [
      { ...original, type: 'm.room.redaction', event_id: '$redact', redacts: '$msg', content: {} },
    ]);
    const snapshot = await atRedaction;
    expect(snapshot?.slice(0, 3)).toEqual([0, 0, 0]);
    expect(snapshot?.[4]?.bytes).toBeGreaterThan(0);
    expect(snapshot?.[3].recallBytes).toBe(snapshot?.[4]?.bytes);
    expect(await commitKeywordPage(db, gate, indexed.state, [], [put])).toBeUndefined();
  } finally {
    unsubscribe();
  }
});

it.each(['journal', 'manifest'] as const)(
  'commits history and discards a derivative when %s hits quota',
  async (target) => {
    const session = `keyword-quota-${target}`;
    await saveRoomEventsToCacheCommitted(session, roomId, [original]);
    const db = (await openCacheStore(session))!;
    const gate = (await openKeywordGate(db))!;
    const state = (await beginKeywordRoom(db, gate, roomId, 'projection', () => true))!;
    const indexed = (await commitKeywordPage(db, gate, state, [], [put], null))!;
    const putRow = IDBObjectStore.prototype.put;
    const fail = vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (
      this: IDBObjectStore,
      value: unknown,
      key
    ) {
      if (
        (target === 'journal' && this.name === KEYWORD_DIRTY) ||
        (target === 'manifest' && this.name === KEYWORD_STORES[0])
      )
        throw new DOMException('Storage full', 'QuotaExceededError');
      return key === undefined ? putRow.call(this, value) : putRow.call(this, value, key);
    });
    const changed = {
      ...original,
      content: { ...original.content, body: 'saved regardless of derivative quota' },
    };
    try {
      expect(await saveRoomEventsToCacheCommitted(session, roomId, [changed])).toBe(true);
    } finally {
      fail.mockRestore();
    }
    expect(await loadCachedRoomEvent(session, roomId, original.event_id)).toMatchObject({
      content: changed.content,
    });
    const txn = db.transaction([...KEYWORD_STORES]);
    expect(
      await Promise.all(
        KEYWORD_STORES.slice(1).map((name) => requestResult(txn.objectStore(name).count()))
      )
    ).toEqual([0, 0, 0, 0, 0, 0]);
    expect(await commitKeywordPage(db, gate, indexed.state, [], [put])).toBeUndefined();
  }
);

it('fences a second connection after encryption, including after room eviction', async () => {
  const session = 'keyword-encryption';
  await saveRoomEventsToCacheCommitted(session, roomId, [original]);
  const db = (await openCacheStore(session))!;
  const second = await requestResult(indexedDB.open(db.name, db.version));
  try {
    const gate = (await openKeywordGate(second))!;
    const state = (await beginKeywordRoom(second, gate, roomId, 'projection', () => true))!;
    const indexed = (await commitKeywordPage(second, gate, state, [], [put], null))!;
    const vector = [
      {
        roomId,
        key,
        signature: 'fixture',
        revision: '$msg',
        sourceIds: ['$msg'],
        scale: 1,
        vector: new Int8Array([1]),
      },
    ];
    const write = () =>
      writeRecallVectors(
        session,
        roomId,
        captureCacheStoreWriteLease(session, roomId),
        put.proof,
        vector,
        () => true
      );
    expect(await write()).toBe(true);
    await scrubAllThreadsPlaintext(session, roomId);
    const stores = [...KEYWORD_STORES.slice(1), RECALL_VECTORS_STORE];
    const txn = second.transaction(stores);
    expect(
      await Promise.all(stores.map((name) => requestResult(txn.objectStore(name).count())))
    ).toEqual([0, 0, 0, 0, 0, 0, 0]);
    expect(await commitKeywordPage(second, gate, indexed.state, [], [put])).toBeUndefined();
    expect(await write()).toBe(false);
    await clearRoomCachedContent(session, roomId);
    await saveRoomEventsToCacheCommitted(session, roomId, [original]);
    expect(await beginKeywordRoom(second, gate, roomId, 'projection', () => true)).toBeUndefined();
    expect(await write()).toBe(false);
  } finally {
    second.close();
  }
});

it('retires a saturated position row after its final source is removed', async () => {
  const session = 'keyword-saturation';
  const longText = `${'quartz '.repeat(9000)}blue`;
  const one = { ...original, content: { ...original.content, body: longText } };
  const two = {
    ...original,
    event_id: '$also',
    content: { ...original.content, body: 'quartz blue' },
  };
  const prepare = (raw: typeof original) => ({
    ...put,
    entry: {
      ...put.entry,
      key: JSON.stringify(['message', roomId, raw.event_id]),
      eventId: raw.event_id,
      sourceIds: [raw.event_id],
      revision: raw.event_id,
      text: raw.content.body,
    },
    folded: ` ${raw.content.body} `,
    proof: new Map([[raw.event_id, recallRawEvidence(raw)!]]),
  });
  await saveRoomEventsToCacheCommitted(session, roomId, [one, two]);
  const db = (await openCacheStore(session))!;
  const gate = (await openKeywordGate(db))!;
  const state = (await beginKeywordRoom(db, gate, roomId, 'projection', () => true))!;
  const indexed = (await commitKeywordPage(
    db,
    gate,
    state,
    [],
    [prepare(one), prepare(two)],
    null
  ))!;
  const position = () =>
    requestResult(db.transaction(KEYWORD_POS).objectStore(KEYWORD_POS).get([roomId, 0, 'wquartz']));
  expect(await position()).toBe(2);
  const edited = { ...one, content: { ...one.content, body: 'blue quartz' } };
  await saveRoomEventsToCacheCommitted(session, roomId, [edited]);
  expect(await position()).toBe(1);
  const current = (await getKeywordRoom(db.transaction(KEYWORD_STORES), roomId))!;
  const updated = (await commitKeywordPage(db, gate, current, [one.event_id], [prepare(edited)]))!;
  expect(updated.state.next).toBe(indexed.state.next);
  expect(await position()).toBe(2);
  const removed = (await commitKeywordPage(
    db,
    gate,
    updated.state,
    [],
    [],
    undefined,
    [],
    [put.entry.key, prepare(two).entry.key]
  ))!;
  expect(await position()).toBeUndefined();
  expect(removed.state.bytes).toBe(0);
  expect(
    await requestResult(db.transaction(KEYWORD_SHARDS).objectStore(KEYWORD_SHARDS).count())
  ).toBe(0);
  await commitKeywordPage(db, gate, removed.state, [], [prepare(edited), prepare(two)]);
  expect(await position()).toBeInstanceOf(Uint8Array);
  __setCacheStoreByteBudgetForTests(1);
  try {
    expect(await runCacheEvictionIfOverBudget(session)).toMatchObject({ evictedRoomIds: [roomId] });
  } finally {
    __setCacheStoreByteBudgetForTests(undefined);
  }
  for (const store of [KEYWORD_POS, KEYWORD_SHARDS])
    expect(await requestResult(db.transaction(store).objectStore(store).count())).toBe(0);
});
