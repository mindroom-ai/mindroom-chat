import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as deepTrace from '../../../../diagnostics/deepTrace';
import * as store from '../index';
import { adjustAttachmentBytesSummary } from '../cacheStoreAttachmentBytes';
import { createLedgerTracker } from '../cacheStoreLedger';
import * as cacheStorePages from '../cacheStorePages';
import { requestResult, transactionComplete } from '../cacheStorePages';
import { scaledPictureKey } from '../cacheStoreScaledPictures';
import {
  ATTACHMENT_BYTES_STAMP_KEY,
  ATTACHMENT_BYTES_SUMMARY_KEY,
  ATTACHMENTS_BY_ACCESS_BYTES_INDEX,
  ROOM_SCOPE,
} from '../cacheStoreSchema';

const { ATTACHMENTS_STORE, ATTACHMENT_REFERENCES_STORE, META_STORE, ROOM_LEDGER_STORE } = store;

const session = 'eviction-concurrency';
const attachment = (id: string, size = 2000) => ({
  mxcUri: `mxc://test/${id}`,
  bytes: new ArrayBuffer(size),
  mimeType: 'image/png',
});

beforeEach(() => {
  globalThis.indexedDB = new IDBFactory();
  store.resetCacheStoreForTesting();
  store.__resetEvictionForTests();
});
afterEach(() => {
  store.__resetEvictionForTests();
  store.__setCacheStoreByteBudgetForTests(undefined);
  vi.restoreAllMocks();
});

const saveThread = (roomId: string, eventId: string, ts: number) =>
  store.saveThreadEventsToCacheCommitted(
    session,
    roomId,
    '$root',
    [{ event_id: eventId, type: 'm.room.message', origin_server_ts: ts, content: {} }],
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    'partial',
    undefined,
    [{ roomId, eventId, revisionTs: ts, attachments: [] }]
  );

it('reuses one pressure proof through ten recent-room focus transitions alongside thread IO', async () => {
  const rooms = ['room-a', 'room-b'];
  await Promise.all(
    rooms.map(async (roomId) => {
      await store.putCachedAttachment(session, attachment(roomId), { roomId });
      await store.noteRoomOpened(session, roomId);
    })
  );
  await store.runCacheEvictionIfOverBudget(session);
  store.__setCacheStoreByteBudgetForTests(1000);
  const trace = vi.spyOn(deepTrace, 'recordDeepTraceEvent');
  const transaction = vi.spyOn(IDBDatabase.prototype, 'transaction');
  for (let i = 0; i < 10; i += 1) {
    const roomId = rooms[i % rooms.length]!;
    const eventId = `$reply-${i}`;
    const ts = i + 1;
    store.setEvictionProtectedRoomIds([]);
    store.setEvictionProtectedRoomIds([roomId]);
    const eviction = store.runCacheEvictionIfOverBudget(session);
    const stamp = store.noteRoomOpened(session, roomId, '$root');
    const save = saveThread(roomId, eventId, ts);
    const read = store.loadLatestCachedThreadEvents(session, roomId, '$root', 10);
    // eslint-disable-next-line no-await-in-loop
    const [pressure, , committed] = await Promise.all([eviction, stamp, save, read]);
    expect(committed).toBe(true);
    expect(pressure).toMatchObject({ underPressure: true, evictedMxcUris: [] });
  }

  const readwrites = transaction.mock.calls.flatMap(([names, mode]) =>
    mode === 'readwrite' && Array.isArray(names) ? [names] : []
  );
  expect(readwrites.filter((names) => names.length === 6)).toHaveLength(10);
  expect.soft(readwrites.filter((names) => names.length === 4)).toHaveLength(0);
  expect
    .soft(trace.mock.calls.filter(([name]) => name === 'storage.cache.eviction'))
    .toHaveLength(1);
});

it.each([
  ['session', () => store.revokeCacheStoreWrites(session)],
  ['all sessions', store.revokeAllCacheStoreWrites],
] as const)(
  'checks pressure again immediately after revoking %s writes',
  async (_scope, revoke) => {
    const roomId = 'protected-room';
    await store.putCachedAttachment(session, attachment(roomId), { roomId });
    await store.noteRoomOpened(session, roomId);
    store.__setCacheStoreByteBudgetForTests(999);

    const revoked = store.runCacheEvictionIfOverBudget(session);
    revoke();
    const fresh = store.runCacheEvictionIfOverBudget(session);
    await revoked;
    const overlapping = store.runCacheEvictionIfOverBudget(session);
    const [result] = await Promise.all([fresh, overlapping]);

    expect(result).toMatchObject({ bytesBefore: 2000, bytesAfter: 2000, underPressure: true });
    expect(overlapping).toBe(fresh);
  }
);

const afterFirstMediaPage = (after: () => void) => {
  const original = IDBIndex.prototype.openKeyCursor;
  let attached = false;
  return vi.spyOn(IDBIndex.prototype, 'openKeyCursor').mockImplementation(function cursor(
    this: IDBIndex,
    ...args: Parameters<IDBIndex['openKeyCursor']>
  ) {
    const txn = this.objectStore.transaction;
    if (
      !attached &&
      this.name === ATTACHMENTS_BY_ACCESS_BYTES_INDEX &&
      txn.mode === 'readonly' &&
      txn.objectStoreNames.contains(ATTACHMENT_REFERENCES_STORE)
    ) {
      attached = true;
      txn.addEventListener('complete', after, { once: true });
    }
    return original.apply(this, args);
  });
};

const beforeFirstMediaBatch = (db: IDBDatabase, before: () => Promise<void>) => {
  const transaction = db.transaction.bind(db);
  let write: Promise<void> | undefined;
  const spy = vi.spyOn(db, 'transaction').mockImplementation((names, mode, options) => {
    if (mode === 'readwrite' && Array.isArray(names) && names.length === 4) {
      spy.mockRestore();
      write = before();
    }
    return transaction(names, mode, options);
  });
  return async () => {
    expect(write).toBeDefined();
    await write;
  };
};

it.each(['same', 'second'] as const)(
  'preserves optional media when a text-only deletion on the %s connection gets the write lock first',
  async (connection) => {
    const roomId = 'text-room';
    const blob = attachment('optional');
    await store.putCachedAttachment(session, blob, { roomId: 'media-room' });
    await store.saveRoomEventsToCacheCommitted(session, roomId, [
      {
        event_id: '$text',
        type: 'm.room.message',
        origin_server_ts: 1,
        content: { body: 'x'.repeat(3000) },
      },
    ]);
    await store.runCacheEvictionIfOverBudget(session);
    // After the text deletion, usage is below budget but still above the target.
    store.__setCacheStoreByteBudgetForTests(2100);

    const reader = (await store.openCacheStore(session))!;
    const writer =
      connection === 'same' ? reader : await requestResult(indexedDB.open(reader.name));
    const deleted = beforeFirstMediaBatch(reader, () => {
      const tx = writer.transaction([store.EVENTS_STORE, ROOM_LEDGER_STORE], 'readwrite');
      const done = transactionComplete(tx);
      const events = tx.objectStore(store.EVENTS_STORE);
      const ledger = tx.objectStore(ROOM_LEDGER_STORE);
      const tracker = createLedgerTracker(roomId);
      const key = store.buildEventCacheKey(roomId, ROOM_SCOPE, '$text');
      tracker.readBaseline(ledger, events, () => {
        const previous = events.get(key);
        previous.onsuccess = () => {
          tracker.noteDelete(previous.result as store.CachedEventRecord);
          events.delete(key);
          tracker.finalize(ledger);
        };
      });
      return done;
    });
    try {
      const result = await store.runCacheEvictionIfOverBudget(session);
      await deleted();
      expect(result).toMatchObject({
        bytesAfter: 2000,
        evictedMxcUris: [],
        evictedRoomIds: [],
        underPressure: false,
      });
      expect(await store.loadCachedAttachment(session, blob.mxcUri)).toBeDefined();
    } finally {
      if (writer !== reader) writer.close();
    }
  }
);

it('reclaims optional media despite a missing stamp and quota errors on accounting writes', async () => {
  await Promise.all(
    Array.from({ length: 20 }, (_, i) =>
      store.putCachedAttachment(session, attachment(`blob-${i}`, 100))
    )
  );
  const db = (await store.openCacheStore(session))!;
  const txn = db.transaction(ATTACHMENTS_STORE, 'readwrite');
  const blobs = txn.objectStore(ATTACHMENTS_STORE);
  blobs.delete(ATTACHMENT_BYTES_STAMP_KEY);
  blobs.delete(ATTACHMENT_BYTES_SUMMARY_KEY);
  await transactionComplete(txn);

  const put = IDBObjectStore.prototype.put;
  vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function failAccounting(
    this: IDBObjectStore,
    value: unknown,
    key
  ) {
    const mxcUri = (value as { mxcUri?: unknown } | null)?.mxcUri;
    if (
      this.name === ATTACHMENTS_STORE &&
      (mxcUri === ATTACHMENT_BYTES_STAMP_KEY || mxcUri === ATTACHMENT_BYTES_SUMMARY_KEY)
    )
      throw new DOMException('Storage full', 'QuotaExceededError');
    return key === undefined ? put.call(this, value) : put.call(this, value, key);
  });
  store.__setCacheStoreByteBudgetForTests(300);
  const result = await store.runCacheEvictionIfOverBudget(session);
  expect(result).toMatchObject({ bytesBefore: 2000, bytesAfter: 200, underPressure: false });
  expect(result.evictedMxcUris).toHaveLength(18);
  expect(await store.runCacheEvictionIfOverBudget(session)).toMatchObject({ bytesBefore: 200 });
});

it('reclaims cold media even when the focused room saves an attachment during planning', async () => {
  const cold = attachment('cold');
  const roomId = 'focused-room';
  await store.putCachedAttachment(session, cold, { roomId: 'cold-room' });
  await store.runCacheEvictionIfOverBudget(session);
  store.setEvictionProtectedRoomIds([roomId]);
  store.__setCacheStoreByteBudgetForTests(1500);

  const scan = cacheStorePages.scanIndexKeyPages;
  let writes = 0;
  // Commit after each media scan, before the planner can start reclaiming its candidates.
  vi.spyOn(cacheStorePages, 'scanIndexKeyPages').mockImplementation(async (...args) => {
    await scan(...args);
    const [, stores, index] = args;
    if (index !== ATTACHMENTS_BY_ACCESS_BYTES_INDEX) return;
    if (!stores.includes(ATTACHMENT_REFERENCES_STORE)) return;
    expect(await store.putCachedAttachment(session, attachment('focused', 1000), { roomId })).toBe(
      'committed'
    );
    writes += 1;
  });

  const result = await store.runCacheEvictionIfOverBudget(session);
  expect(writes).toBeGreaterThan(0);
  expect(result).toMatchObject({
    bytesAfter: 1000,
    evictedMxcUris: [cold.mxcUri],
    evictedRoomIds: [],
    underPressure: false,
  });
});

it('preserves optional media when a second connection shrinks a scaled picture before the batch', async () => {
  const blob = attachment('optional');
  await store.putCachedAttachment(session, blob, { roomId: 'media-room' });
  const reader = (await store.openCacheStore(session))!;
  const scaled = {
    ...attachment('picture', 4000),
    mxcUri: scaledPictureKey('mxc://test/picture'),
    byteLength: 4000,
    essential: false,
    storedAt: 1,
    lastAccessedAt: 1,
  } satisfies store.CachedAttachmentRecord;
  const seed = reader.transaction(ATTACHMENTS_STORE, 'readwrite');
  seed.objectStore(ATTACHMENTS_STORE).put(scaled);
  await transactionComplete(seed);
  expect(await store.runCacheEvictionIfOverBudget(session)).toMatchObject({ bytesBefore: 6000 });
  store.__setCacheStoreByteBudgetForTests(2700);

  const writer = await requestResult(indexedDB.open(reader.name));
  const replacement = beforeFirstMediaBatch(reader, () => {
    // The plan saw 6000 bytes. Give the other tab the write lock before the media batch.
    const tx = writer.transaction(ATTACHMENTS_STORE, 'readwrite');
    const done = transactionComplete(tx);
    const blobs = tx.objectStore(ATTACHMENTS_STORE);
    blobs.put({ ...scaled, bytes: new ArrayBuffer(500), byteLength: 500, lastAccessedAt: 2 });
    adjustAttachmentBytesSummary(blobs, -3500, 0);
    return done;
  });
  try {
    const result = await store.runCacheEvictionIfOverBudget(session);
    await replacement();
    expect(await store.loadCachedAttachment(session, blob.mxcUri)).toBeDefined();
    expect(result).toEqual({
      bytesBefore: 6000,
      bytesAfter: 2500,
      evictedMxcUris: [],
      evictedRoomIds: [],
      underPressure: false,
    });
  } finally {
    writer.close();
  }
});

it('keeps tracking volatile protection when an older eviction finishes', async () => {
  const roomId = 'volatile-room';
  const blob = attachment(roomId);
  await store.putCachedAttachment(session, blob, { roomId });
  await store.runCacheEvictionIfOverBudget(session);
  store.setEvictionProtectedRoomIds([roomId]);
  store.__setCacheStoreByteBudgetForTests(999);

  let fresh: ReturnType<typeof store.runCacheEvictionIfOverBudget> | undefined;
  const page = afterFirstMediaPage(() => {
    page.mockRestore();
    store.revokeCacheStoreWrites(session);
    fresh = store.runCacheEvictionIfOverBudget(session);
    // Drop protection after the replacement plan classifies the blob, before it installs a proof.
    afterFirstMediaPage(() => store.setEvictionProtectedRoomIds([]));
  });
  await store.runCacheEvictionIfOverBudget(session);
  expect(await fresh).toMatchObject({ evictedMxcUris: [blob.mxcUri], underPressure: false });
});

it('pages legacy seeding and media planning across equal index keys, allowing thread IO and bounded deletes', async () => {
  const db = (await store.openCacheStore(session))!;
  await new Promise<void>((resolve, reject) => {
    const txn = db.transaction(ATTACHMENTS_STORE, 'readwrite');
    for (let i = 0; i < 520; i += 1) {
      txn.objectStore(ATTACHMENTS_STORE).put({
        ...attachment(`a-${String(i).padStart(3, '0')}`, 10),
        byteLength: 10,
        essential: false,
        storedAt: 1,
        lastAccessedAt: 1,
      } satisfies store.CachedAttachmentRecord);
    }
    txn.oncomplete = () => resolve();
    txn.onabort = () => reject(txn.error);
  });
  const keyCursor = vi.spyOn(IDBIndex.prototype, 'openKeyCursor');
  expect(await store.runCacheEvictionIfOverBudget(session)).toMatchObject({ bytesBefore: 5200 });
  expect(
    keyCursor.mock.contexts.filter(
      (index) => (index as IDBIndex).name === ATTACHMENTS_BY_ACCESS_BYTES_INDEX
    )
  ).toHaveLength(3);
  keyCursor.mockRestore();

  let threadIO: Promise<unknown> | undefined;
  let threadCommitted = false;
  const mediaCursor = afterFirstMediaPage(() => {
    threadIO = saveThread('thread-room', '$reply', 1).then(async (saved) => {
      threadCommitted = saved;
      return (await store.loadLatestCachedThreadEvents(session, 'thread-room', '$root', 10)).events;
    });
  });
  const deletesPerCommit = new Map<IDBTransaction, number>();
  const originalDelete = IDBObjectStore.prototype.delete;
  vi.spyOn(IDBObjectStore.prototype, 'delete').mockImplementation(function remove(
    this: IDBObjectStore,
    key: IDBValidKey | IDBKeyRange
  ) {
    if (this.name === ATTACHMENTS_STORE) {
      expect(threadCommitted).toBe(true);
      deletesPerCommit.set(this.transaction, (deletesPerCommit.get(this.transaction) ?? 0) + 1);
    }
    return originalDelete.call(this, key);
  });
  store.__setCacheStoreByteBudgetForTests(5000);
  const result = await store.runCacheEvictionIfOverBudget(session);
  expect(
    mediaCursor.mock.contexts.filter(
      (index) => (index as IDBIndex).name === ATTACHMENTS_BY_ACCESS_BYTES_INDEX
    )
  ).toHaveLength(3);
  expect(await threadIO).toEqual([expect.objectContaining({ event_id: '$reply' })]);
  // The thread write committed after the plan read the ledger, but counts toward the live target.
  const { textBytes } = (await store.readSessionCachedByteBreakdown(session))!;
  const expectedCount = Math.ceil((5200 + textBytes - 4500) / 10);
  expect(result.evictedMxcUris).toEqual(
    Array.from(
      { length: expectedCount },
      (_, i) => attachment(`a-${String(i).padStart(3, '0')}`).mxcUri
    )
  );
  expect([...deletesPerCommit.values()]).toEqual([16, 16, 16, 16, expectedCount - 64]);
});

it('does not resurrect a room when a save queues behind its guarded clear', async () => {
  const roomId = 'room-to-clear';
  expect(await saveThread(roomId, '$original', 1)).toBe(true);
  await store.runCacheEvictionIfOverBudget(session);
  store.__setCacheStoreByteBudgetForTests(1);

  const db = (await store.openCacheStore(session))!;
  const transaction = db.transaction.bind(db);
  const pendingAttachment = attachment('late');
  let saved: Promise<[boolean, store.CacheAttachmentWriteStatus, void]> | undefined;
  vi.spyOn(db, 'transaction').mockImplementation((names, mode, options) => {
    const txn = transaction(names, mode, options);
    if (
      !saved &&
      mode === 'readwrite' &&
      txn.objectStoreNames.contains(store.THREAD_SUMMARIES_STORE)
    ) {
      // The clear owns the stores but has not yet read protection or revoked the lease.
      saved = Promise.all([
        saveThread(roomId, '$stale', 2),
        store.putCachedAttachment(session, pendingAttachment, { roomId }),
        store.saveCachedThreadSummary(session, roomId, '$root', { summaryText: 'Stale title' }),
      ]);
    }
    return txn;
  });
  expect(await store.runCacheEvictionIfOverBudget(session)).toMatchObject({
    evictedRoomIds: [roomId],
  });
  const staleWrites = await saved;
  expect(staleWrites?.[0]).toBe(false);
  const thread = await store.loadLatestCachedThreadEvents(session, roomId, '$root', 10);
  expect(thread.events).toEqual([]);
  expect(staleWrites?.[1]).toBe('revoked');
  expect(await store.loadCachedAttachment(session, pendingAttachment.mxcUri)).toBeUndefined();
  expect((await store.loadCachedThreadSummaries(session, roomId)).size).toBe(0);
  expect(await saveThread(roomId, '$fresh', 3)).toBe(true);
});

it('plans and guards media eviction without reading thread snapshots for recency', async () => {
  const roomId = 'large-cold-room';
  const db = (await store.openCacheStore(session))!;
  await new Promise<void>((resolve, reject) => {
    const txn = db.transaction(
      [META_STORE, ATTACHMENTS_STORE, ATTACHMENT_REFERENCES_STORE],
      'readwrite'
    );
    const meta = txn.objectStore(META_STORE);
    for (let i = 0; i < 1024; i += 1) {
      const scope = `$root-${i}`;
      meta.put({
        metaKey: store.buildMetaKey(roomId, scope),
        roomId,
        scope,
        rootEvent: { event_id: scope, content: { body: 'cached snapshot' } },
        updatedAt: 1,
        lastOpenedTs: 1,
      } satisfies store.CachedMetaRecord);
    }
    for (let i = 0; i < 160; i += 1) {
      const blob = attachment(`cold-${i}`, 10);
      txn.objectStore(ATTACHMENTS_STORE).put({
        ...blob,
        byteLength: 10,
        essential: false,
        storedAt: 1,
        lastAccessedAt: 1,
      } satisfies store.CachedAttachmentRecord);
      txn.objectStore(ATTACHMENT_REFERENCES_STORE).put({
        referenceKey: blob.mxcUri,
        roomId,
        mxcUri: blob.mxcUri,
        byteLength: 10,
        status: 'cached',
        essential: false,
        updatedAt: 1,
      } satisfies store.CachedAttachmentReferenceRecord);
    }
    txn.oncomplete = () => resolve();
    txn.onabort = () => reject(txn.error);
  });
  await store.runCacheEvictionIfOverBudget(session);

  const metaReads = vi.spyOn(IDBObjectStore.prototype, 'getAll');
  const keys = vi.spyOn(IDBIndex.prototype, 'getKey');
  const isGuard = (source: IDBObjectStore) =>
    source.name === META_STORE && source.transaction.mode === 'readwrite';
  store.__setCacheStoreByteBudgetForTests(0);
  const result = await store.runCacheEvictionIfOverBudget(session);
  expect(result.evictedMxcUris).toHaveLength(160);
  expect(result.evictedRoomIds).toEqual([]);
  const metaRowReads = metaReads.mock.contexts.filter(
    (source) => (source as IDBObjectStore).name === META_STORE
  );
  expect.soft(metaRowReads).toHaveLength(0);
  const guards = keys.mock.contexts
    .map((context) => (context as IDBIndex).objectStore)
    .filter(isGuard);
  expect(guards).toHaveLength(10);
  expect(new Set(guards.map((source) => source.transaction)).size).toBe(10);
});

it.each(['essential', 'protected owner', 'focused', 'pinned', 'opened'] as const)(
  'rechecks media that becomes %s after the readonly plan',
  async (protection) => {
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    const old = attachment('old');
    await store.putCachedAttachment(session, old, { roomId: 'room-old' });
    clock.mockReturnValue(now + 1);
    await store.putCachedAttachment(session, attachment('new'), { roomId: 'room-new' });
    await store.setRoomAttachmentPinned(session, 'room-other', true);
    await store.runCacheEvictionIfOverBudget(session);
    const db = (await store.openCacheStore(session))!;
    let changed = false;
    afterFirstMediaPage(() => {
      changed = true;
      if (protection === 'focused') {
        store.setEvictionProtectedRoomIds(['room-old']);
        return;
      }
      // Model a second tab: these writes do not update this tab's proof revision.
      const txn = db.transaction(
        [ATTACHMENTS_STORE, ATTACHMENT_REFERENCES_STORE, META_STORE, ROOM_LEDGER_STORE],
        'readwrite'
      );
      if (protection === 'essential') {
        txn.objectStore(ATTACHMENTS_STORE).put({
          ...old,
          byteLength: 2000,
          essential: true,
          storedAt: now,
          lastAccessedAt: now,
        } satisfies store.CachedAttachmentRecord);
      } else if (protection === 'protected owner') {
        txn.objectStore(ATTACHMENT_REFERENCES_STORE).put({
          referenceKey: 'new-owner',
          mxcUri: old.mxcUri,
          roomId: 'room-other',
          byteLength: 2000,
          essential: false,
          status: 'cached',
          updatedAt: 1,
        } satisfies store.CachedAttachmentReferenceRecord);
      } else if (protection === 'pinned') {
        txn.objectStore(ROOM_LEDGER_STORE).put({
          roomId: 'room-old',
          pinned: true,
          approxBytes: 0,
          eventCount: 0,
          lastActivityTs: 0,
        } satisfies store.CachedRoomLedgerRecord);
      } else {
        txn.objectStore(META_STORE).put({
          metaKey: store.buildMetaKey('room-old', '$opened-thread'),
          roomId: 'room-old',
          scope: '$opened-thread',
          lastOpenedTs: Date.now(),
          updatedAt: Date.now(),
        } satisfies store.CachedMetaRecord);
      }
    });
    store.__setCacheStoreByteBudgetForTests(3000);
    const result = await store.runCacheEvictionIfOverBudget(session);
    expect(changed).toBe(true);
    expect(result).toMatchObject({
      evictedMxcUris: ['mxc://test/new'],
      evictedRoomIds: [],
      underPressure: false,
    });
    expect(await store.loadCachedAttachment(session, old.mxcUri)).toBeDefined();
  }
);

it('coalesces a proof invalidated during planning into one follow-up for all callers', async () => {
  await store.putCachedAttachment(session, attachment('volatile'), { roomId: 'room-volatile' });
  await store.runCacheEvictionIfOverBudget(session);
  store.setEvictionProtectedRoomIds(['room-volatile']);
  store.__setCacheStoreByteBudgetForTests(1000);
  const trace = vi.spyOn(deepTrace, 'recordDeepTraceEvent');
  let overlapping: Promise<unknown> | undefined;
  // Flip protection after the planner has already classified the page, but before it can
  // install the proof. A stale proof would hide the newly evictable blob for ten minutes.
  const original = IDBIndex.prototype.getAll;
  vi.spyOn(IDBIndex.prototype, 'getAll').mockImplementation(function getAll(
    this: IDBIndex,
    ...args: Parameters<IDBIndex['getAll']>
  ) {
    const req = original.apply(this, args);
    if (
      this.objectStore.name === ATTACHMENT_REFERENCES_STORE &&
      this.objectStore.transaction.mode === 'readonly'
    ) {
      this.objectStore.transaction.addEventListener(
        'complete',
        () => {
          if (overlapping) return;
          store.setEvictionProtectedRoomIds([]);
          overlapping = store.runCacheEvictionIfOverBudget(session);
        },
        { once: true }
      );
    }
    return req;
  });
  const result = await store.runCacheEvictionIfOverBudget(session);
  expect(await overlapping).toBe(result);
  expect(result).toMatchObject({ evictedMxcUris: ['mxc://test/volatile'], underPressure: false });
  expect(trace.mock.calls.filter(([name]) => name === 'storage.cache.eviction')).toHaveLength(2);
});
