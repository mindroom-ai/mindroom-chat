import 'fake-indexeddb/auto';
import { expect, it, vi } from 'vitest';
import { captureCacheStoreWriteLease, openCacheStore } from './cacheStoreDb';
import {
  saveRoomEventsToCacheCommitted,
  saveThreadEventsToCacheCommitted,
} from './cacheStoreSaves';
import { loadCachedEventAcrossRoomScopes, loadCachedRoomEvent } from './cacheStoreEvents';
import { putLegacyRows } from './__tests__/legacyRows';
import { loadCachedThreadSummaries, saveCachedThreadSummaries } from './cacheStoreSummaries';
import {
  RecallKeywordHistoryAccess,
  subscribeHistoryCacheChanges,
  writeRecallVectors,
} from '../recallRepository';
import { KeywordSnapshot } from '../keywordSnapshot';
import { scrubAllThreadsPlaintext } from './cacheStoreAllThreads';
import { clearRoomCachedContent, runCacheEvictionIfOverBudget } from './cacheEviction';
import { recallTargetKey, type KeywordRoom } from '../keywordEntries';
import { recallRawEvidence } from '../recallEvidence';
import { requestResult } from './cacheStorePages';
import { discardRecallRoom } from './cacheStoreRecall';
import {
  beginKeywordRoom,
  commitKeywordPage,
  getKeywordRoom,
  keywordDirtyPage,
  openKeywordGate,
  setKeywordEnabled,
} from './cacheStoreKeywords';
import {
  __setCacheStoreByteBudgetForTests,
  KEYWORD_DOCS,
  KEYWORD_DIRTY,
  KEYWORD_LINKS,
  KEYWORD_POS,
  KEYWORD_SHARDS,
  KEYWORD_STATE,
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
const prepare = (raw: typeof original, proof = recallRawEvidence(raw)!) => ({
  entry: {
    key: recallTargetKey('message', raw.room_id, raw.event_id),
    roomId: raw.room_id,
    kind: 'message' as const,
    eventId: raw.event_id,
    sourceIds: [raw.event_id],
    timestamp: raw.origin_server_ts,
    text: raw.content.body,
    stamp: 'revision',
    revision: raw.event_id,
    encrypted: false,
    sender: raw.sender,
  },
  folded: ` ${raw.content.body} `,
  offsets: [0],
  starts: [0],
  proof: new Map([[raw.event_id, proof]]),
});
const put = prepare(original);
const { key } = put.entry;

const openKeywords = async (session: string) => {
  const db = (await openCacheStore(session))!;
  const gate = (await openKeywordGate(db))!;
  const state = (await beginKeywordRoom(db, gate, roomId, 'projection', () => true))!;
  return { db, gate, state };
};
const seedKeywords = async (session: string, events = [original]) => {
  await saveRoomEventsToCacheCommitted(session, roomId, events);
  return openKeywords(session);
};
const count = (txn: IDBTransaction, store: string) => requestResult(txn.objectStore(store).count());
const counts = (db: IDBDatabase, stores: string[]) => {
  const txn = db.transaction(stores);
  return Promise.all(stores.map((store) => count(txn, store)));
};
const writeVector = (session: string) =>
  writeRecallVectors(
    session,
    roomId,
    captureCacheStoreWriteLease(session, roomId),
    put.proof,
    [
      {
        roomId,
        key,
        signature: 'fixture',
        revision: original.event_id,
        sourceIds: [original.event_id],
        scale: 1,
        vector: new Int8Array([1]),
      },
    ],
    () => true
  );

it('fences a first receipt under a superseded trust basis without resetting coverage', async () => {
  const { db, gate, state } = await seedKeywords('keyword-first-trust-basis');
  const begin = (trust: string[]) =>
    beginKeywordRoom(db, gate, roomId, state.signature, () => true, trust);
  const trust = [original.sender];
  const updated = (await begin(trust))!;
  expect(updated).toMatchObject({ ...state, trust });
  const receipt = { id: original.event_id, proof: recallRawEvidence(original), stamp: 'raw' };
  expect(await commitKeywordPage(db, gate, state, [], [put], null, [receipt])).toBeUndefined();
  expect(await counts(db, [KEYWORD_DOCS, KEYWORD_LINKS])).toEqual([0, 0]);
  expect(await begin(trust)).toEqual(updated);
  const admitted = await commitKeywordPage(db, gate, updated, [], [], null, [receipt]);
  expect(admitted?.state).toMatchObject({ count: 0, cursor: null, trust });
  expect(admitted?.state.epoch).not.toBe(updated.epoch);
  const revoked = await begin([]);
  expect(revoked).toMatchObject({ count: 0, cursor: null, trust: [] });
  expect(revoked?.epoch).not.toBe(admitted?.state.epoch);
  expect(await counts(db, [KEYWORD_DIRTY, KEYWORD_LINKS])).toEqual([1, 1]);
  expect(await begin([])).toEqual(revoked);
  expect(await commitKeywordPage(db, gate, admitted!.state, [], [put], null)).toBeUndefined();
});

it.each([false, true])(
  'fences readers on the first contested receipt (peer trusts: %s)',
  async (peerTrusts) => {
    const session = `keyword-first-contested-read-${peerTrusts}`;
    const quiet = '!quiet:example.test';
    const other = { ...original, event_id: '$other', sender: '@other:example.test' };
    const quietRaw = { ...other, room_id: quiet };
    const { db, gate } = await seedKeywords(session, [original, other]);
    await saveRoomEventsToCacheCommitted(session, quiet, [quietRaw]);
    const begin = (room: string, trust: string[]) =>
      beginKeywordRoom(db, gate, room, 'projection', () => true, trust);
    const reader = new RecallKeywordHistoryAccess(db, gate);
    const receipt = (raw: typeof original) => ({
      id: raw.event_id,
      stamp: 'raw',
      proof: recallRawEvidence(raw),
    });
    const quietPut = prepare(quietRaw);
    const otherPut = prepare(other);
    const quietState = (await begin(quiet, []))!;
    await commitKeywordPage(db, gate, quietState, [], [quietPut], null, [receipt(quietRaw)]);
    const trust = [original.sender];
    const before = (await begin(roomId, peerTrusts ? [] : trust))!;
    const peer = (await begin(roomId, peerTrusts ? trust : []))!;
    const admitted = (await commitKeywordPage(db, gate, peer, [], [otherPut], null, [
      receipt(other),
    ]))!.state;
    expect(admitted.epoch).toBe(before.epoch);
    const epochs = new Map([
      [roomId, before.epoch],
      [quiet, quietState.epoch],
    ]);
    const hydrate = (manifests = epochs) =>
      reader.hydrateWinners(
        manifests,
        [key, otherPut.entry.key, quietPut.entry.key],
        () => undefined,
        false
      );
    expect([...(await hydrate()).keys()]).toEqual([otherPut.entry.key, quietPut.entry.key]);
    const snapshot = (await KeywordSnapshot.open(db.name, gate, () => {}))!;
    try {
      // The peer's projection and receipt become visible in one transaction.
      const first = (await commitKeywordPage(db, gate, admitted, [], [put], undefined, [
        receipt(original),
      ]))!.state;
      expect([...(await hydrate())]).toEqual([[quietPut.entry.key, quietPut.entry]]);
      expect((await reader.newestEntries(epochs, 10)).entries).toEqual([quietPut.entry]);
      const ranked = (await snapshot.read(epochs))!;
      await ranked.done;
      expect(ranked.manifests.map(({ roomId }) => roomId)).toEqual([quiet]);
      expect(first).toMatchObject({ count: 2, cursor: null });
      const current = await hydrate(new Map([[roomId, first.epoch]]));
      expect(current).toEqual(
        new Map([
          [key, put.entry],
          [otherPut.entry.key, otherPut.entry],
        ])
      );
    } finally {
      snapshot.close();
    }
  }
);

it('requires the current keyword gate even when the room manifest matches', async () => {
  const { db, gate } = await seedKeywords('keyword-hydration-gate');
  const stale = new RecallKeywordHistoryAccess(db, gate);
  await setKeywordEnabled(db, false);
  await setKeywordEnabled(db, true);
  const currentGate = (await openKeywordGate(db))!;
  const state = (await beginKeywordRoom(db, currentGate, roomId, 'projection', () => true))!;
  await commitKeywordPage(db, currentGate, state, [], [put], null);
  const manifest = new Map([[roomId, state.epoch]]);
  const read = async (reader: RecallKeywordHistoryAccess) => [
    [...(await reader.hydrateWinners(manifest, [key], () => undefined, false)).values()],
    (await reader.newestEntries(manifest, 10)).entries,
  ];
  expect(await read(new RecallKeywordHistoryAccess(db, currentGate))).toEqual([
    [put.entry],
    [put.entry],
  ]);
  expect(await read(stale)).toEqual([[], []]);
});

it('journals changed sources and rejects an older writer without affecting history', async () => {
  const session = 'keyword-journal';
  const { db, gate, state } = await seedKeywords(session);
  const current = await commitKeywordPage(db, gate, state, [], [put], null);
  expect(current?.state.cursor).toBeNull();
  await saveRoomEventsToCacheCommitted(session, roomId, [original]);
  expect(await count(db.transaction(KEYWORD_DIRTY), KEYWORD_DIRTY)).toBe(0);
  const newer = { ...original, content: { ...original.content, body: 'new words' } };
  await saveRoomEventsToCacheCommitted(session, roomId, [newer]);
  expect(
    await requestResult(
      db.transaction(KEYWORD_DIRTY).objectStore(KEYWORD_DIRTY).getKey([roomId, original.event_id])
    )
  ).toBeDefined();
  expect(await count(db.transaction(KEYWORD_DOCS), KEYWORD_DOCS)).toBe(0);
  expect(await commitKeywordPage(db, gate, current!.state, [], [put], undefined)).toBeUndefined();
  expect(await loadCachedRoomEvent(session, roomId, original.event_id)).toMatchObject({
    content: newer.content,
  });
});

it('commits the same room-row proof that the cross-scope reader projects over a stale root', async () => {
  const session = 'keyword-root-proof';
  const id = original.event_id;
  const newer = { ...original, content: { ...original.content, body: 'current from room scope' } };
  expect(await saveThreadEventsToCacheCommitted(session, roomId, id, [], original)).toBe(true);
  expect(await saveRoomEventsToCacheCommitted(session, roomId, [newer])).toBe(true);
  const { db, gate, state } = await openKeywords(session);
  const projected = await loadCachedEventAcrossRoomScopes(session, roomId, id);
  expect(projected).toMatchObject({ content: newer.content });
  const proof = recallRawEvidence(projected)!;
  const next = prepare(newer, proof);
  const result = await commitKeywordPage(db, gate, state, [], [next], id, [
    { id, stamp: 'room-row-receipt', proof },
  ]);
  expect(result).toMatchObject({ admitted: [key], state: { count: 1, cursor: id } });
  expect(
    await requestResult(db.transaction(KEYWORD_LINKS).objectStore(KEYWORD_LINKS).get([roomId, id]))
  ).toMatchObject({ stamp: 'room-row-receipt' });
});

it.each(['row', 'root'] as const)(
  'keeps a mismatched legacy %s out of keyword admission',
  async (source) => {
    const session = `keyword-foreign-${source}`;
    const { db, gate, state } = await openKeywords(session);
    const id = original.event_id;
    const foreign = { ...original, room_id: '!foreign:example.test' };
    // Room ID is deliberately not part of the plaintext revision proof.
    await putLegacyRows(
      session,
      roomId,
      source === 'row'
        ? { events: [{ scope: '', rawEvent: foreign }] }
        : {
            events: [{ scope: '', rawEvent: original }],
            roots: [{ scope: id, rootEvent: foreign }],
          }
    );
    expect(await loadCachedEventAcrossRoomScopes(session, roomId, id)).toBeUndefined();
    const result = await commitKeywordPage(db, gate, state, [], [put], id);
    expect(result).toMatchObject({ admitted: [], state: { count: 0 } });
  }
);

it.each(['foreign row', 'unsafe root'] as const)(
  'keeps keyword admission and vector proof comparison distinct with a %s',
  async (extra) => {
    const session = `keyword-vector-${extra}`;
    const { db, gate, state } = await openKeywords(session);
    const id = original.event_id;
    const foreign = extra === 'foreign row';
    await putLegacyRows(session, roomId, {
      events: [
        {
          scope: '',
          rawEvent: foreign
            ? { ...original, room_id: '!foreign:example.test', content: {} }
            : original,
        },
      ],
      roots: [
        { scope: id, rootEvent: foreign ? original : { ...original, type: 'm.room.encrypted' } },
      ],
    });
    expect(recallRawEvidence(await loadCachedEventAcrossRoomScopes(session, roomId, id))).toBe(
      put.proof.get(id)
    );
    const receipt = { id, stamp: 'raw', proof: put.proof.get(id) };
    expect((await commitKeywordPage(db, gate, state, [], [put], id, [receipt]))?.admitted).toEqual(
      foreign ? [key] : []
    );
    expect(await counts(db, [KEYWORD_DOCS, KEYWORD_LINKS])).toEqual(foreign ? [1, 1] : [0, 0]);
    expect(await writeVector(session)).toBe(!foreign);
  }
);

it.each(['gate', 'room'] as const)(
  'handles an aborted %s read without an unhandled rejection',
  async (target) => {
    const db = (await openCacheStore(`keyword-abort-${target}`))!;
    const gate = (await openKeywordGate(db))!;
    const get = IDBObjectStore.prototype.get;
    let finished: Promise<void> | undefined;
    const abortRead = vi.spyOn(IDBObjectStore.prototype, 'get').mockImplementation(function (
      this: IDBObjectStore,
      query
    ) {
      const request = get.call(this, query);
      if (this.name === KEYWORD_STATE && query === '' && !finished) {
        const txn = this.transaction;
        finished = new Promise((resolve) =>
          txn.addEventListener('abort', () => resolve(), { once: true })
        );
        queueMicrotask(() => txn.abort());
      }
      return request;
    });
    try {
      const action =
        target === 'gate'
          ? openKeywordGate(db)
          : beginKeywordRoom(db, gate, roomId, 'projection', () => true);
      await expect(action).rejects.toMatchObject({ name: 'AbortError' });
      expect(finished).toBeDefined();
      await finished;
    } finally {
      abortRead.mockRestore();
    }
  }
);

const readLedger = (db: IDBDatabase) =>
  requestResult<CachedRoomLedgerRecord>(
    db.transaction(ROOM_LEDGER_STORE).objectStore(ROOM_LEDGER_STORE).get(roomId)
  );

it('rotates keyword generations without reviving an old gate or charging twice', async () => {
  const session = 'keyword-consent-generation';
  const { db, gate, state } = await seedKeywords(session);
  await writeVector(session);
  const sourceLedger = await readLedger(db);
  const { state: indexed } = (await commitKeywordPage(db, gate, state, [], [put], null))!;
  expect(indexed.bytes).toBeGreaterThan(0);
  expect((await readLedger(db))?.recallBytes).toBe(
    (sourceLedger?.recallBytes ?? 0) + indexed.bytes
  );

  const first = (await openKeywordGate(db, 'generation-a'))!;
  expect(first).not.toBe(gate);
  expect(await counts(db, [...KEYWORD_STORES, RECALL_VECTORS_STORE])).toEqual([
    1, 0, 0, 0, 0, 0, 0, 1,
  ]);
  expect(await readLedger(db)).toEqual(sourceLedger);
  expect(await loadCachedRoomEvent(session, roomId, original.event_id)).toMatchObject(original);
  expect(await commitKeywordPage(db, gate, indexed, [], [put], null)).toBeUndefined();

  const fresh = (await beginKeywordRoom(db, first, roomId, 'projection', () => true))!;
  const rebuilt = (await commitKeywordPage(db, first, fresh, [], [put], null))!;
  const rebuiltLedger = await readLedger(db);
  expect(await openKeywordGate(db, 'generation-a')).toBe(first);
  expect(await getKeywordRoom(db.transaction(KEYWORD_STATE), roomId)).toEqual(rebuilt.state);
  expect(await readLedger(db)).toEqual(rebuiltLedger);

  const second = await openKeywordGate(db, 'generation-b');
  expect(second).toBeDefined();
  expect(second).not.toBe(first);
  const restored = await openKeywordGate(db, 'generation-a');
  expect(restored).toBeDefined();
  expect([gate, first, second]).not.toContain(restored);
  expect(await readLedger(db)).toEqual(sourceLedger);
});

it('leaves the bookmark, dirty rows and ledger untouched when a page exceeds its allowance', async () => {
  const session = 'keyword-pressure';
  const { db, gate, state } = await seedKeywords(session);
  const id = original.event_id;
  const receipt = { id, stamp: 'old', proof: put.proof.get(id) };
  await commitKeywordPage(db, gate, state, [], [put], id, [receipt]);
  const edited = { ...original, content: { ...original.content, body: 'updated searchable text' } };
  await saveRoomEventsToCacheCommitted(session, roomId, [edited]);
  const next = prepare(edited);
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
  await discardRecallRoom(session, roomId);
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
  expect(await counts(db, KEYWORD_STORES.slice(1))).toEqual([0, 0, 0, 0, 0, 0]);
  expect(await commitKeywordPage(db, gate, current!.state, [], [put], undefined)).toBeUndefined();
  await scrubAllThreadsPlaintext(session, roomId);
  expect(await beginKeywordRoom(db, gate, roomId, 'projection', () => true)).toBeUndefined();
  await setKeywordEnabled(db, false);
  expect(await openKeywordGate(db)).toBeUndefined();
  expect(
    await beginKeywordRoom(db, gate, '!other:example.test', 'projection', () => true)
  ).toBeUndefined();
});

it('retires both keyword and vector derivatives in the transaction that accepts a redaction', async () => {
  const session = 'keyword-redaction';
  const { db, gate, state } = await seedKeywords(session);
  const indexed = (await commitKeywordPage(db, gate, state, [], [put], null, [
    { id: original.event_id, stamp: 'receipt', proof: put.proof.get(original.event_id) },
  ]))!;
  expect(await writeVector(session)).toBe(true);
  let atRedaction:
    Promise<[number, number, number, CachedRoomLedgerRecord, KeywordRoom | undefined]> | undefined;
  const unsubscribe = subscribeHistoryCacheChanges(session, ({ removed }) => {
    if (!removed?.includes('$msg')) return;
    const txn = db.transaction([...KEYWORD_STORES, RECALL_VECTORS_STORE, ROOM_LEDGER_STORE]);
    atRedaction = Promise.all([
      count(txn, KEYWORD_DOCS),
      count(txn, RECALL_VECTORS_STORE),
      count(txn, KEYWORD_LINKS),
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
    const { db, gate, state } = await seedKeywords(session);
    const indexed = (await commitKeywordPage(db, gate, state, [], [put], null))!;
    const putRow = IDBObjectStore.prototype.put;
    const fail = vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (
      this: IDBObjectStore,
      value: unknown,
      key
    ) {
      if (
        (target === 'journal' && this.name === KEYWORD_DIRTY) ||
        (target === 'manifest' && this.name === KEYWORD_STATE)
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
    expect(await counts(db, KEYWORD_STORES.slice(1))).toEqual([0, 0, 0, 0, 0, 0]);
    expect(await commitKeywordPage(db, gate, indexed.state, [], [put])).toBeUndefined();
  }
);

it('discards later posting and position rewrites when a synchronous quota error erases a room', async () => {
  const session = 'keyword-quota-rewrite';
  const id = original.event_id;
  const other = { ...original, event_id: '$also' };
  const { db, gate, state } = await seedKeywords(session, [original, other]);
  const indexed = (await commitKeywordPage(db, gate, state, [], [put, prepare(other)], null))!;
  expect(indexed.state.count).toBe(2);
  const putRow = IDBObjectStore.prototype.put;
  let faults = 0;
  const fail = vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (
    this: IDBObjectStore,
    value: unknown,
    key
  ) {
    // Both documents share routes in this shard; pending reads will rewrite rows after it.
    if (this.name === KEYWORD_SHARDS && faults++ === 0)
      throw new DOMException('Storage full', 'QuotaExceededError');
    return key === undefined ? putRow.call(this, value) : putRow.call(this, value, key);
  });
  const changed = { ...original, content: { ...original.content, body: 'source still saves' } };
  try {
    expect(await saveRoomEventsToCacheCommitted(session, roomId, [changed])).toBe(true);
    expect(faults).toBe(1);
  } finally {
    fail.mockRestore();
  }
  expect(await loadCachedRoomEvent(session, roomId, id)).toMatchObject({
    content: changed.content,
  });
  expect(await counts(db, KEYWORD_STORES.slice(1))).toEqual([0, 0, 0, 0, 0, 0]);
  expect(await getKeywordRoom(db.transaction(KEYWORD_STATE), roomId)).toBeUndefined();
  expect(await readLedger(db)).not.toHaveProperty('recallBytes');
});

it('fences a second connection after encryption, including after room eviction', async () => {
  const session = 'keyword-encryption';
  await saveRoomEventsToCacheCommitted(session, roomId, [original]);
  const db = (await openCacheStore(session))!;
  const second = await requestResult(indexedDB.open(db.name, db.version));
  try {
    const gate = (await openKeywordGate(second))!;
    const state = (await beginKeywordRoom(second, gate, roomId, 'projection', () => true))!;
    const indexed = (await commitKeywordPage(second, gate, state, [], [put], null))!;
    const write = () => writeVector(session);
    expect(await write()).toBe(true);
    await scrubAllThreadsPlaintext(session, roomId);
    expect(await counts(second, [...KEYWORD_STORES.slice(1), RECALL_VECTORS_STORE])).toEqual([
      0, 0, 0, 0, 0, 0, 0,
    ]);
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
  const { db, gate, state } = await seedKeywords(session, [one, two]);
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
  expect(await count(db.transaction(KEYWORD_SHARDS), KEYWORD_SHARDS)).toBe(0);
  await commitKeywordPage(db, gate, removed.state, [], [prepare(edited), prepare(two)]);
  expect(await position()).toBeInstanceOf(Uint8Array);
  __setCacheStoreByteBudgetForTests(1);
  try {
    expect(await runCacheEvictionIfOverBudget(session)).toMatchObject({ evictedRoomIds: [roomId] });
  } finally {
    __setCacheStoreByteBudgetForTests(undefined);
  }
  expect(await counts(db, [KEYWORD_POS, KEYWORD_SHARDS])).toEqual([0, 0]);
});
