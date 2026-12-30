import 'fake-indexeddb/auto';
import type { IEvent } from 'matrix-js-sdk';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import {
  buildMetaKey,
  captureCacheStoreWriteLease,
  clearRoomCachedContent,
  deleteCacheStoreDb,
  deleteRoomEventsFromCache,
  deleteThreadEventFromCacheByEventId,
  deleteThreadEventsFromCache,
  estimateRawEventBytes,
  holdUnsavedRoomCacheGap,
  loadCachedEventsAcrossRoomScopes,
  loadCachedThreadRootsByIds,
  loadCachedThreadRootsForRoom,
  loadCachedThreadSummaries,
  loadLatestCachedRoomEvents,
  loadLatestCachedThreadEvents,
  loadLatestCachedThreadEventsBatch,
  markRoomTailDiscontinuity,
  openCacheStore,
  readLedgerSnapshot,
  revokeRoomCacheStoreWrites,
  saveRoomChunkToCacheCommitted,
  saveRoomEventsToCacheCommitted,
  saveCachedThreadSummary,
  saveThreadEventsToCache,
  saveThreadEventsToCacheCommitted,
  EVENTS_STORE,
  META_STORE,
  ROOM_LEDGER_STORE,
} from '../index';
import { PAGE_SIZE } from '../cacheStoreEvents';
import {
  captureAllThreadsWriteLease,
  loadAllThreadsCheckpoint,
  saveAllThreadsFacts,
} from '../cacheStoreAllThreads';
import { loadCachedThreadSnapshot } from '../../eventRepository';
import {
  OFFLINE_SCOPE,
  readRoomOfflineProgress,
  updateMetaRecord,
  updateRoomOfflineProgress,
} from '../cacheStoreMeta';
import { putLegacyRows } from './legacyRows';
import { readRecallVectorBlock } from '../../recallRepository';
import {
  ATTACHMENT_REFERENCES_STORE,
  RECALL_VECTORS_STORE,
  buildAttachmentReferenceKey,
  type CachedEventRecord,
} from '../cacheStoreSchema';
import { requestResult } from '../cacheStorePages';
import { getCacheProbeSnapshot } from '../../cacheProbe';
import { subscribeThreadCacheChanges } from '../../threadCacheChanges';

const SESSION_ID = 'cache-batch-session';
const ROOM_ID = '!room:example.org';

const rawEvent = (eventId: string, ts: number) => ({
  event_id: eventId,
  origin_server_ts: ts,
  sender: '@alice:example.org',
  type: 'm.room.message',
  content: { body: eventId },
});

const startTailScan = async (threadId: string, limit: number) => {
  const db = (await openCacheStore(SESSION_ID))!;
  const transaction = db.transaction.bind(db);
  const started = new Promise<IDBTransaction>((resolve) => {
    vi.spyOn(db, 'transaction').mockImplementationOnce((stores, mode, options) => {
      const tx = transaction(stores, mode, options);
      resolve(tx);
      return tx;
    });
  });
  const scan = loadLatestCachedThreadEventsBatch(SESSION_ID, ROOM_ID, [threadId], limit);
  return { background: await started, scan };
};

describe('loadLatestCachedThreadEventsBatch', () => {
  afterEach(async () => {
    await deleteCacheStoreDb(SESSION_ID);
    vi.restoreAllMocks();
  });

  it('serializes tail chunks with root scans and lets a queued meta write through', async () => {
    const db = (await openCacheStore(SESSION_ID))!;
    const transaction = db.transaction.bind(db);
    const reads: string[] = [];
    const rootEvent = rawEvent('$c', 1);
    const spy = vi.spyOn(db, 'transaction').mockImplementation((stores, mode, options) => {
      const tx = transaction(stores, mode, options);
      if (
        mode !== 'readonly' ||
        typeof stores === 'string' ||
        !Array.from(stores).includes(META_STORE)
      )
        return tx;
      reads.push('open');
      tx.addEventListener('complete', () => reads.push('complete'));
      if (reads.length === 1) {
        const write = transaction(META_STORE, 'readwrite');
        write.objectStore(META_STORE).put({
          metaKey: buildMetaKey(ROOM_ID, '$c'),
          roomId: ROOM_ID,
          scope: '$c',
          rootEvent,
        });
      }
      return tx;
    });
    const [pages, roots, requested] = await Promise.all([
      loadLatestCachedThreadEventsBatch(SESSION_ID, ROOM_ID, ['$a', '$b', '$c', '$a'], 200),
      loadCachedThreadRootsForRoom(SESSION_ID, ROOM_ID),
      loadCachedThreadRootsByIds(SESSION_ID, ROOM_ID, ['$c']),
    ]);
    expect(spy).toHaveBeenCalledTimes(5); // Three tail chunks, one scan, one lookup.
    expect(reads).toEqual(Array.from({ length: 5 }, () => ['open', 'complete']).flat());
    expect([...pages.keys()]).toEqual(['$a', '$b', '$c']);
    expect(pages.get('$c')?.rootEvent).toEqual(rootEvent);
    expect(roots).toEqual([{ rootEvent }]);
    expect(requested).toEqual([{ rootEvent }]);
  });

  it('lets an opened thread read before saves waiting behind a background scan', async () => {
    const threadId = '$thread';
    const replies = Array.from({ length: 205 }, (_, i) => rawEvent(`$reply-${i}`, i + 2));
    await saveThreadEventsToCache(SESSION_ID, ROOM_ID, threadId, replies, rawEvent(threadId, 1));
    // Let the scan start its transaction before scheduling the saves.
    const { background, scan } = await startTailScan(threadId, replies.length);
    const order: string[] = [];
    background.addEventListener('complete', () => order.push('scan'));
    const record = (label: string) => (saved: boolean) => {
      order.push(label);
      return saved;
    };
    const saves = Promise.all([
      updateRoomOfflineProgress(SESSION_ID, ROOM_ID, { opened: true }).then(record('meta 1')),
      updateRoomOfflineProgress(SESSION_ID, ROOM_ID, { savedEvents: 1 }).then(record('meta 2')),
      save('$other', '$saved', 1).then(record('message')),
    ]);
    const title = saveCachedThreadSummary(SESSION_ID, ROOM_ID, threadId, {
      summaryText: 'A saved title',
      eventId: '$notice',
    }).then(() => {
      order.push('title');
    });
    // Let the saves reach IDB admission before the scan finishes its requests.
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
    const snapshot = await loadCachedThreadSnapshot({
      sessionId: SESSION_ID,
      roomId: ROOM_ID,
      threadId,
    });
    order.push('thread');
    await scan;
    expect(await saves).toEqual([true, true, true]);
    await title;
    expect((await loadCachedThreadSummaries(SESSION_ID, ROOM_ID)).get(threadId)?.summaryText).toBe(
      'A saved title'
    );
    expect(snapshot?.events).toEqual(replies);
    expect(order.slice(0, 2).sort()).toEqual(['scan', 'thread']);
  });

  it('opens a thread without a reply that was redacted during a background scan', async () => {
    const threadId = '$thread';
    const replies = Array.from({ length: 205 }, (_, i) => rawEvent(`$reply-${i}`, i + 2));
    await saveThreadEventsToCache(SESSION_ID, ROOM_ID, threadId, replies, rawEvent(threadId, 1));
    const { scan } = await startTailScan(threadId, replies.length);
    // The engine knows no thread for this event, because nobody opened it yet.
    const deleted = deleteThreadEventFromCacheByEventId(SESSION_ID, ROOM_ID, '$reply-7');
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
    const snapshot = await loadCachedThreadSnapshot({
      sessionId: SESSION_ID,
      roomId: ROOM_ID,
      threadId,
    });
    expect(snapshot?.events).toEqual(replies.filter(({ event_id: id }) => id !== '$reply-7'));
    expect(await deleted).toEqual([threadId]);
    await scan;
  });

  it('restores All threads before unrelated saves waiting behind a background scan', async () => {
    const fact = { id: '$root', indexed: true, activity: 1 };
    const lease = captureAllThreadsWriteLease(SESSION_ID, ROOM_ID);
    expect(await saveAllThreadsFacts(lease, new Map([[fact.id, { next: fact }]]))).toEqual(
      new Map()
    );
    await save('$thread', '$reply', 2);
    const { scan } = await startTailScan('$thread', 10);
    const order: string[] = [];
    const saves = [
      updateRoomOfflineProgress(SESSION_ID, ROOM_ID, { opened: true }),
      save('$other', '$saved', 3),
    ].map((result) =>
      result.then((saved) => {
        order.push('save');
        return saved;
      })
    );
    // Give the unrelated writes a chance to queue while the scan is running.
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
    const { facts } = await loadAllThreadsCheckpoint(SESSION_ID, [ROOM_ID]);
    order.push('restore');
    await scan;
    expect(await Promise.all(saves)).toEqual([true, true]);
    expect(facts.get(ROOM_ID)).toEqual([expect.objectContaining(fact)]);
    expect(order).toEqual(['restore', 'save', 'save']);
  });

  it('does not request event rows for an empty scope', async () => {
    const rows = vi.spyOn(IDBIndex.prototype, 'getAll');
    const page = await loadLatestCachedThreadEvents(SESSION_ID, ROOM_ID, '$missing', 10);
    expect(page).toMatchObject({ events: [], hasMoreBefore: false });
    expect(rows).not.toHaveBeenCalled();
  });

  it('fills a tail across skipped rows and only counts valid replies as older history', async () => {
    const scope = '$thread';
    const newest = rawEvent('$new', 4);
    const older = rawEvent('$old', 2);
    const otherRoom = '!other:example.org';
    const foreign = (id: string, ts: number) => ({ ...rawEvent(id, ts), room_id: otherRoom });
    await putLegacyRows(SESSION_ID, ROOM_ID, {
      events: [
        foreign('$first', 1),
        older,
        rawEvent('', 3),
        newest,
        rawEvent(scope, 5),
        foreign('$foreign-1', 6),
        foreign('$foreign-2', 7),
        foreign('$foreign-3', 8),
      ].map((rawEvent) => ({ scope, rawEvent })),
    });
    const snapshot = await loadCachedThreadSnapshot({
      sessionId: SESSION_ID,
      roomId: ROOM_ID,
      threadId: scope,
    });
    expect(snapshot?.events).toEqual([older, newest]);
    for (const [limit, events, hasMoreBefore] of [
      [1, [newest], true],
      [2, [older, newest], false],
    ] as const) {
      const single = loadLatestCachedThreadEvents(SESSION_ID, ROOM_ID, scope, limit);
      const batch = loadLatestCachedThreadEventsBatch(SESSION_ID, ROOM_ID, [scope], limit);
      // eslint-disable-next-line no-await-in-loop
      const [page, pages] = await Promise.all([single, batch]);
      expect(page).toMatchObject({ events, hasMoreBefore });
      expect(pages.get(scope)).toEqual(page);
    }
  });

  it.each([
    [32, [4, 1]],
    [40, [3, 2]],
  ])('bounds tail transactions at a limit of %i events per thread', async (limit, chunks) => {
    await saveThreadEventsToCache(
      SESSION_ID,
      ROOM_ID,
      '$thread-a',
      [rawEvent('$a1', 10), rawEvent('$a2', 20)],
      rawEvent('$thread-a', 1)
    );
    await saveThreadEventsToCache(
      SESSION_ID,
      ROOM_ID,
      '$thread-b',
      [rawEvent('$b1', 30)],
      rawEvent('$thread-b', 2)
    );
    const db = await openCacheStore(SESSION_ID);
    const transactionSpy = vi.spyOn(db!, 'transaction');
    const gets = vi.spyOn(IDBObjectStore.prototype, 'get');

    const threadIds = ['$thread-a', '$thread-b', '$missing-1', '$missing-2', '$missing-3'];
    const keys = new Set(threadIds.map((id) => buildMetaKey(ROOM_ID, id)));
    const pages = await loadLatestCachedThreadEventsBatch(SESSION_ID, ROOM_ID, threadIds, limit);

    expect(
      transactionSpy.mock.results.map(
        ({ value: tx }) =>
          gets.mock.contexts.filter((context, i) => {
            const store = context as IDBObjectStore;
            const key = gets.mock.calls[i]?.[0];
            return (
              store.name === META_STORE &&
              store.transaction === tx &&
              typeof key === 'string' &&
              keys.has(key)
            );
          }).length
      )
    ).toEqual(chunks);
    expect(pages.get('$thread-a')?.events.map((event) => event.event_id)).toEqual(['$a1', '$a2']);
    expect(pages.get('$thread-b')?.events.map((event) => event.event_id)).toEqual(['$b1']);
  });
});

const save = (thread: string, event: string, ts: number, room = ROOM_ID) =>
  saveThreadEventsToCacheCommitted(SESSION_ID, room, thread, [rawEvent(event, ts)]);

const traceWrites = async () => {
  const db = (await openCacheStore(SESSION_ID))!;
  const original = db.transaction.bind(db);
  const order: string[] = [];
  let open = 0;
  let peak = 0;
  let opened!: () => void;
  const firstWrite = new Promise<void>((resolve) => {
    opened = resolve;
  });
  vi.spyOn(db, 'transaction').mockImplementation((stores, mode, options) => {
    const tx = original(stores, mode, options);
    const includesEvents =
      typeof stores === 'string' ? stores === EVENTS_STORE : [...stores].includes(EVENTS_STORE);
    if (!includesEvents) return tx;
    if (mode === 'readwrite') {
      order.push('write:open');
      peak = Math.max(peak, ++open);
      opened();
    } else order.push('read:open');
    tx.addEventListener('complete', () => {
      order.push(mode === 'readwrite' ? 'write:complete' : 'read:complete');
      if (mode === 'readwrite') open -= 1;
    });
    return tx;
  });
  return { firstWrite, order, peak: () => peak };
};

describe('saveThreadEventsToCacheCommitted', () => {
  afterEach(async () => {
    vi.restoreAllMocks();
    await deleteCacheStoreDb(SESSION_ID);
  });

  it('coalesces a page into one transaction with one baseline and ordered duplicate-thread updates', async () => {
    const trace = await traceWrites();
    const gets = vi.spyOn(IDBObjectStore.prototype, 'get');
    const reply = rawEvent('$reply', 2);
    const root = rawEvent('$root', 0);
    const first = saveThreadEventsToCacheCommitted(
      SESSION_ID,
      ROOM_ID,
      '$root',
      [reply],
      root,
      'first-token',
      undefined,
      true,
      2
    );
    const second = save('$other-root', '$other-reply', 3);
    const third = saveThreadEventsToCacheCommitted(
      SESSION_ID,
      ROOM_ID,
      '$root',
      [reply, rawEvent('$earlier', 1)],
      undefined,
      'earlier-token',
      true
    );
    expect(await Promise.all([first, second, third])).toEqual([true, true, true]);
    expect(trace.order).toEqual(['write:open', 'write:complete']);
    expect(
      gets.mock.contexts.filter((store) => (store as IDBObjectStore).name === ROOM_LEDGER_STORE)
    ).toHaveLength(1);
    const page = await loadLatestCachedThreadEvents(SESSION_ID, ROOM_ID, '$root', 5);
    expect(page).toMatchObject({
      rootEvent: root,
      events: [rawEvent('$earlier', 1), reply],
      beforeToken: 'earlier-token',
      snapshotComplete: true,
      tailLoaded: true,
      expectedReplyCount: 2,
    });
    expect((await loadLatestCachedThreadEvents(SESSION_ID, ROOM_ID, '$root', 1)).beforeToken).toBe(
      'first-token'
    );
  });

  it('publishes accepted root-only changes but not replays, foreign edits or aggregates', async () => {
    const root = { ...rawEvent('$root', 1), content: { msgtype: 'm.text', body: 'A' } };
    const replay = { ...root, unsigned: { age: 100 }, content: { body: 'A', msgtype: 'm.text' } };
    const edit = {
      ...rawEvent('$edit', 2),
      content: {
        'm.new_content': { msgtype: 'm.text', body: 'Edited' },
        'm.relates_to': { rel_type: 'm.replace', event_id: '$root' },
      },
    };
    const edited = (replacement: typeof edit, count: number) => ({
      ...root,
      unsigned: { 'm.relations': { 'm.replace': replacement, 'm.thread': { count } } },
    });
    const saveRoot = (event: Partial<IEvent>) =>
      saveThreadEventsToCacheCommitted(SESSION_ID, ROOM_ID, '$root', [], event);
    const notify = vi.fn();
    const stop = subscribeThreadCacheChanges(SESSION_ID, ROOM_ID, notify);
    try {
      expect(await saveRoot(root)).toBe(true);
      expect(notify.mock.calls).toEqual([['$root']]);
      expect(await saveRoot(replay)).toBe(true);
      expect(notify.mock.calls).toEqual([['$root']]);
      expect(await saveRoot({ ...root, content: { ...root.content, body: 'B' } })).toBe(true);
      expect(notify.mock.calls).toEqual([['$root'], ['$root']]);
      expect(await saveRoot(edited(edit, 1))).toBe(true);
      expect(await saveRoot(edited(edit, 2))).toBe(true);
      const foreign = {
        ...edit,
        event_id: '$foreign',
        origin_server_ts: 3,
        sender: '@bob:example.org',
      };
      expect(await saveRoot(edited(foreign, 2))).toBe(true);
      expect(notify.mock.calls).toEqual([['$root'], ['$root'], ['$root']]);
    } finally {
      stop();
    }
  });

  it('keeps waiting rooms out of IDB so an interactive read goes before them', async () => {
    const trace = await traceWrites();
    const initial = save('$root', '$reply', 1);
    await trace.firstWrite;
    const waiting = save('$root-b', '$r2', 2, '!second:example.org');
    const read = loadLatestCachedThreadEvents(SESSION_ID, ROOM_ID, '$root', 10);
    expect((await read).events.map(({ event_id }) => event_id)).toEqual(['$reply']);
    expect(await Promise.all([initial, waiting])).toEqual([true, true]);
    expect(trace.peak()).toBe(1);
    expect(trace.order).toEqual([
      'write:open',
      'read:open',
      'write:complete',
      'write:open',
      'read:complete',
      'write:complete',
    ]);
  });

  it('seals each page while busy instead of growing one long transaction', async () => {
    const trace = await traceWrites();
    const active = save('$initial', '$reply', 1);
    await trace.firstWrite;
    const pageOne = [save('$thread-a', '$a', 2), save('$thread-b', '$b', 3)];
    await Promise.resolve();
    const pageTwo = [save('$thread-c', '$c', 4), save('$thread-d', '$d', 5)];
    expect(await Promise.all([active, ...pageOne, ...pageTwo])).toEqual([
      true,
      true,
      true,
      true,
      true,
    ]);
    expect(trace.order).toEqual([
      'write:open',
      'write:complete',
      'write:open',
      'write:complete',
      'write:open',
      'write:complete',
    ]);
  });

  it('settles revoked queued entries without dropping fresh entries for the same or another room', async () => {
    const trace = await traceWrites();
    const otherRoom = '!second:example.org';
    const initial = save('$active', '$initial', 1, otherRoom);
    await trace.firstWrite;
    const revoked = save('$root', '$revoked', 2);
    const clear = clearRoomCachedContent(SESSION_ID, ROOM_ID);
    const retained = save('$root', '$retained', 3);
    const unrelated = save('$other', '$unrelated', 4, otherRoom);
    expect(await Promise.all([initial, revoked, retained, unrelated])).toEqual([
      true,
      false,
      true,
      true,
    ]);
    await clear;
    expect(
      (await loadLatestCachedThreadEvents(SESSION_ID, ROOM_ID, '$root', 10)).events.map(
        ({ event_id }) => event_id
      )
    ).toEqual(['$retained']);
  });

  it('settles an active and a queued write across database deletion, then accepts a fresh one', async () => {
    const trace = await traceWrites();
    const active = save('$root', '$active', 1);
    await trace.firstWrite;
    const queued = save('$root', '$queued', 2);
    const deleted = deleteCacheStoreDb(SESSION_ID);
    expect(await Promise.all([active, queued])).toEqual([false, false]);
    await deleted;
    expect(await save('$root', '$fresh', 3)).toBe(true);
    const page = await loadLatestCachedThreadEvents(SESSION_ID, ROOM_ID, '$root', 5);
    expect(page.events.map(({ event_id }) => event_id)).toEqual(['$fresh']);
  });
});

describe('room delete batching', () => {
  afterEach(async () => {
    vi.restoreAllMocks();
    await deleteCacheStoreDb(SESSION_ID);
  });

  it('shares a transaction and baseline for overlapping scoped and by-event deletes', async () => {
    const kept = rawEvent('$kept', 2);
    await saveRoomEventsToCacheCommitted(SESSION_ID, ROOM_ID, [rawEvent('$shared', 1), kept]);
    await save('$root', '$shared', 1);
    await readRecallVectorBlock(SESSION_ID, ROOM_ID); // Drain cleanup from setup writes.
    const db = (await openCacheStore(SESSION_ID))!;
    const transactions = vi.spyOn(db, 'transaction');
    const gets = vi.spyOn(IDBObjectStore.prototype, 'get');
    const [, , scopes, otherScopes] = await Promise.all([
      deleteRoomEventsFromCache(SESSION_ID, ROOM_ID, ['$shared']),
      deleteThreadEventsFromCache(SESSION_ID, ROOM_ID, '$root', ['$shared']),
      deleteThreadEventFromCacheByEventId(SESSION_ID, ROOM_ID, '$shared'),
      deleteThreadEventFromCacheByEventId(SESSION_ID, ROOM_ID, '$shared'),
    ]);
    // The reader waits for the optional post-commit purge before opening its own transaction.
    expect((await readRecallVectorBlock(SESSION_ID, ROOM_ID)).rows).toEqual([]);
    expect(transactions.mock.calls.map(([stores, mode = 'readonly']) => [stores, mode])).toEqual([
      [[EVENTS_STORE, ROOM_LEDGER_STORE, META_STORE], 'readwrite'],
      [RECALL_VECTORS_STORE, 'readonly'], // Purge existence check, with no vectors to delete.
      [RECALL_VECTORS_STORE, 'readonly'], // The reader above.
    ]);
    expect(
      gets.mock.contexts.filter((store) => (store as IDBObjectStore).name === ROOM_LEDGER_STORE)
    ).toHaveLength(1);
    expect(scopes).toEqual(['$root']);
    expect(otherScopes).toEqual(scopes);
    expect(otherScopes).not.toBe(scopes);
    expect(await readLedgerSnapshot(db)).toMatchObject([{ eventCount: 1 }]);
    expect(
      await loadCachedEventsAcrossRoomScopes(SESSION_ID, ROOM_ID, ['$shared'], 'background')
    ).toEqual(new Map());
  });

  it('queues deletes ahead of a following room save', async () => {
    const event = rawEvent('$restored', 1);
    const trace = await traceWrites();
    const deleted = deleteRoomEventsFromCache(SESSION_ID, ROOM_ID, [event.event_id]);
    const saved = saveRoomEventsToCacheCommitted(SESSION_ID, ROOM_ID, [event]);
    expect(await Promise.all([deleted, saved])).toEqual([undefined, true]);
    expect(trace.order).toEqual(['write:open', 'write:complete', 'write:open', 'write:complete']);
    expect((await loadLatestCachedRoomEvents(SESSION_ID, ROOM_ID, 10)).events).toEqual([event]);
  });

  it('settles revoked and empty deletes without opening the database', async () => {
    const open = vi.spyOn(indexedDB, 'open');
    await deleteRoomEventsFromCache(SESSION_ID, ROOM_ID, []);
    const scoped = deleteRoomEventsFromCache(SESSION_ID, ROOM_ID, ['$old']);
    const byEventId = deleteThreadEventFromCacheByEventId(SESSION_ID, ROOM_ID, '$old');
    await deleteCacheStoreDb(SESSION_ID);
    expect(await Promise.all([scoped, byEventId])).toEqual([undefined, []]);
    expect(open).not.toHaveBeenCalled();
  });
});

describe('room chunk batching', () => {
  afterEach(async () => {
    vi.restoreAllMocks();
    await deleteCacheStoreDb(SESSION_ID);
  });

  const watchEventPuts = () => {
    const puts = vi.spyOn(IDBObjectStore.prototype, 'put');
    return () =>
      puts.mock.calls.flatMap(([row], index) =>
        (puts.mock.contexts[index] as IDBObjectStore).name === EVENTS_STORE
          ? [(row as CachedEventRecord).eventId]
          : []
      );
  };

  it('skips repeat room and thread event puts but still records ownership and pagination', async () => {
    const mxcUri = 'mxc://example.org/file';
    const file = {
      ...rawEvent('$file', 1),
      content: { msgtype: 'm.file', body: 'file.txt', url: mxcUri },
    };
    const reply = rawEvent('$reply', 2);
    const chunk = {
      sessionId: SESSION_ID,
      roomId: ROOM_ID,
      writeLease: captureCacheStoreWriteLease(SESSION_ID, ROOM_ID),
      roomSave: { rawEvents: [file] },
      threadSaves: [{ threadId: '$thread', rawEvents: [reply] }],
    };
    expect(await saveRoomChunkToCacheCommitted(chunk)).toBe(true);
    const { roomEventPuts, threadEventPuts } = getCacheProbeSnapshot();
    const eventPuts = watchEventPuts();
    const notify = vi.fn();
    onTestFinished(subscribeThreadCacheChanges(SESSION_ID, ROOM_ID, notify));

    const repeated = await saveRoomChunkToCacheCommitted({
      ...chunk,
      roomSave: {
        ...chunk.roomSave,
        beforeTokenForEarliest: 'room-token',
        attachmentOwners: [
          {
            roomId: ROOM_ID,
            eventId: file.event_id,
            revisionTs: file.origin_server_ts,
            attachments: [{ mxcUri, tier: 'files', essential: false, autoDownload: false }],
          },
        ],
      },
    });
    expect(repeated).toBe(true);

    const db = (await openCacheStore(SESSION_ID))!;
    expect(await readLedgerSnapshot(db)).toEqual([
      {
        roomId: ROOM_ID,
        eventCount: 2,
        approxBytes: estimateRawEventBytes(file) + estimateRawEventBytes(reply),
        lastActivityTs: 2,
      },
    ]);
    expect(await loadLatestCachedRoomEvents(SESSION_ID, ROOM_ID, 10)).toMatchObject({
      beforeToken: 'room-token',
    });
    const refs = db
      .transaction(ATTACHMENT_REFERENCES_STORE)
      .objectStore(ATTACHMENT_REFERENCES_STORE);
    const key = buildAttachmentReferenceKey(ROOM_ID, mxcUri, file.event_id);
    expect(await requestResult(refs.get(key))).toMatchObject({ revisionTs: file.origin_server_ts });
    expect(eventPuts()).toEqual([]);
    expect(getCacheProbeSnapshot()).toMatchObject({ roomEventPuts, threadEventPuts });

    const repeatNotices = notify.mock.calls.length;
    await saveThreadEventsToCache(SESSION_ID, ROOM_ID, '$thread', [
      { ...reply, content: { body: 'changed' } },
    ]);
    expect([repeatNotices, notify.mock.calls]).toEqual([0, [['$thread']]]);
  });

  it('writes changed, new and newly redacted events', async () => {
    const changed = rawEvent('$old', 1);
    const redacted = rawEvent('$redacted', 2);
    const fresh = rawEvent('$fresh', 3);
    const next = { ...changed, content: { body: 'edit' } };
    const tombstone = {
      ...redacted,
      content: {},
      unsigned: {
        redacted_because: {
          ...rawEvent('$redaction', 4),
          type: 'm.room.redaction',
          redacts: redacted.event_id,
          content: {},
          unsigned: {},
        },
      },
    };
    await saveRoomEventsToCacheCommitted(SESSION_ID, ROOM_ID, [changed, redacted]);
    const eventPuts = watchEventPuts();

    expect(
      await saveRoomEventsToCacheCommitted(SESSION_ID, ROOM_ID, [next, tombstone, fresh])
    ).toBe(true);

    expect((await loadLatestCachedRoomEvents(SESSION_ID, ROOM_ID, 10)).events).toEqual([
      next,
      tombstone,
      fresh,
    ]);
    // The scrub writes the tombstone; the following batch must not write it again.
    expect(eventPuts().sort()).toEqual([fresh.event_id, changed.event_id, redacted.event_id]);
  });

  it('deduplicates cross-scope lookups and merges revisions while hiding foreign roots', async () => {
    const open = vi.spyOn(indexedDB, 'open');
    expect(await loadCachedEventsAcrossRoomScopes(SESSION_ID, ROOM_ID, [], 'background')).toEqual(
      new Map()
    );
    expect(open).not.toHaveBeenCalled();
    const root = rawEvent('$root', 1);
    const edit = {
      ...rawEvent('$edit', 2),
      content: { 'm.relates_to': { rel_type: 'm.replace', event_id: '$root' } },
    };
    const revised = { ...root, unsigned: { 'm.relations': { 'm.replace': edit } } };
    const hidden = rawEvent('$hidden', 3);
    const reply = rawEvent('$reply', 4);
    const metaOnly = rawEvent('$meta-only', 5);
    const roomEvents = Array.from({ length: PAGE_SIZE }, (_, i) => rawEvent(`$event-${i}`, i + 6));
    await saveRoomEventsToCacheCommitted(SESSION_ID, ROOM_ID, [revised, hidden, ...roomEvents]);
    await Promise.all([
      saveThreadEventsToCacheCommitted(SESSION_ID, ROOM_ID, '$root', [reply], root),
      saveThreadEventsToCacheCommitted(SESSION_ID, ROOM_ID, '$meta-only', [], metaOnly),
    ]);
    const db = (await openCacheStore(SESSION_ID))!;
    const seed = db.transaction(META_STORE, 'readwrite');
    seed.objectStore(META_STORE).put({
      metaKey: buildMetaKey(ROOM_ID, '$hidden'),
      rootEvent: { ...hidden, room_id: '!other:example.org' },
    });
    await new Promise<void>((resolve) => seed.addEventListener('complete', () => resolve()));
    const transactions = vi.spyOn(db, 'transaction');
    const gets = vi.spyOn(IDBIndex.prototype, 'getAll');
    const ids = ['$reply', '$root', '$meta-only', '$hidden', '$missing'];

    const loaded = await loadCachedEventsAcrossRoomScopes(
      SESSION_ID,
      ROOM_ID,
      [...ids, '$root'],
      'background'
    );

    expect(transactions.mock.calls).toEqual([[[EVENTS_STORE, META_STORE], 'readonly']]);
    expect(gets.mock.calls).toEqual(ids.map((id) => [[ROOM_ID, id]]));
    expect(loaded).toEqual(
      new Map([
        ['$reply', reply],
        ['$root', revised],
        ['$meta-only', metaOnly],
      ])
    );
    transactions.mockClear();
    const paged = await loadCachedEventsAcrossRoomScopes(
      SESSION_ID,
      ROOM_ID,
      [...roomEvents.map(({ event_id }) => event_id), ...ids],
      'background'
    );
    expect(transactions.mock.calls).toEqual(
      Array.from({ length: 2 }, () => [[EVENTS_STORE, META_STORE], 'readonly'])
    );
    expect(paged).toEqual(
      new Map<string, Partial<IEvent>>([
        ...roomEvents.map((event): [string, Partial<IEvent>] => [event.event_id, event]),
        ...loaded,
      ])
    );
  });

  const saveChunk = () =>
    saveRoomChunkToCacheCommitted({
      sessionId: SESSION_ID,
      roomId: ROOM_ID,
      writeLease: captureCacheStoreWriteLease(SESSION_ID, ROOM_ID),
      roomSave: { rawEvents: [rawEvent('$room-event', 1)], beforeTokenForEarliest: 'room-token' },
      threadSaves: ['$a', '$b'].map((threadId) => ({
        threadId,
        rootEvent: rawEvent(threadId, 1),
        rawEvents: [rawEvent(`${threadId}-reply`, 2)],
        beforeTokenForEarliest: `${threadId}-token`,
        tailLoaded: true,
      })),
      offlineProgressPatch: { opened: true, nextToken: 'chunk-token', savedEvents: 3 },
    });

  it('commits room, thread and progress metadata with one write and one ledger baseline', async () => {
    const trace = await traceWrites();
    const gets = vi.spyOn(IDBObjectStore.prototype, 'get');
    const notified = vi.fn<(threadId: string) => void>(() => {
      expect(trace.order).toEqual(['write:open', 'write:complete']);
    });
    const stop = subscribeThreadCacheChanges(SESSION_ID, ROOM_ID, notified);
    try {
      expect(await saveChunk()).toBe(true);
    } finally {
      stop();
    }
    expect(trace.order).toEqual(['write:open', 'write:complete']);
    expect(
      gets.mock.contexts.filter((store) => (store as IDBObjectStore).name === ROOM_LEDGER_STORE)
    ).toHaveLength(1);
    expect(notified.mock.calls.map(([threadId]) => threadId).sort()).toEqual(['$a', '$b']);
    expect(await loadLatestCachedRoomEvents(SESSION_ID, ROOM_ID, 10)).toMatchObject({
      events: [rawEvent('$room-event', 1)],
      beforeToken: 'room-token',
    });
    const pages = await loadLatestCachedThreadEventsBatch(SESSION_ID, ROOM_ID, ['$a', '$b'], 10);
    for (const threadId of ['$a', '$b']) {
      expect(pages.get(threadId)).toMatchObject({
        rootEvent: rawEvent(threadId, 1),
        events: [rawEvent(`${threadId}-reply`, 2)],
        beforeToken: `${threadId}-token`,
        tailLoaded: true,
      });
    }
    expect(await readRoomOfflineProgress(SESSION_ID, ROOM_ID)).toEqual({
      opened: true,
      nextToken: 'chunk-token',
      savedEvents: 3,
    });
  });

  it.each(['committed', 'scrub aborted', 'lease revoked'] as const)(
    'publishes the final combined root only for a committed write with a current lease (%s)',
    async (outcome) => {
      const root = rawEvent('$root', 1);
      const edit = {
        ...rawEvent('$edit', 2),
        content: { 'm.relates_to': { rel_type: 'm.replace', event_id: root.event_id } },
      };
      await saveThreadEventsToCache(SESSION_ID, ROOM_ID, root.event_id, [], {
        ...root,
        unsigned: { 'm.relations': { 'm.replace': edit } },
      });
      const finalRoot = { ...root, content: { body: 'Final root' } };
      const redaction = {
        ...rawEvent('$redaction', 3),
        type: 'm.room.redaction',
        redacts: '$edit',
      };
      const commits: string[] = [];
      const notifications: { threadId: string; commits: string[] }[] = [];
      const put = IDBObjectStore.prototype.put;
      vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (
        this: IDBObjectStore,
        value: { rootEvent?: Partial<IEvent> },
        key?: IDBValidKey
      ) {
        const request = put.call(this, value, key);
        if (this.name !== META_STORE || value.rootEvent?.event_id !== root.event_id) return request;
        const phase = value.rootEvent.content?.body === 'Final root' ? 'chunk' : 'scrub';
        this.transaction.addEventListener('complete', () => {
          commits.push(phase);
          if (phase === 'scrub' && outcome === 'lease revoked')
            revokeRoomCacheStoreWrites(SESSION_ID, ROOM_ID);
        });
        if (phase === 'scrub' && outcome === 'scrub aborted')
          request.addEventListener('success', () => this.transaction.abort());
        return request;
      });
      const stop = subscribeThreadCacheChanges(SESSION_ID, ROOM_ID, (threadId) => {
        notifications.push({ threadId, commits: [...commits] });
      });
      try {
        expect(
          await saveRoomChunkToCacheCommitted({
            sessionId: SESSION_ID,
            roomId: ROOM_ID,
            writeLease: captureCacheStoreWriteLease(SESSION_ID, ROOM_ID),
            roomSave: { rawEvents: [redaction] },
            threadSaves: [{ threadId: root.event_id, rootEvent: finalRoot, rawEvents: [] }],
          })
        ).toBe(outcome === 'committed');
      } finally {
        stop();
      }
      expect(commits).toEqual(
        outcome === 'committed' ? ['scrub', 'chunk'] : outcome === 'scrub aborted' ? [] : ['scrub']
      );
      expect(notifications).toEqual(
        outcome === 'committed' ? [{ threadId: root.event_id, commits: ['scrub', 'chunk'] }] : []
      );
      const { rootEvent } = await loadLatestCachedThreadEvents(
        SESSION_ID,
        ROOM_ID,
        root.event_id,
        5
      );
      expect(rootEvent?.content).toEqual(
        outcome === 'committed' ? finalRoot.content : root.content
      );
      expect(rootEvent?.unsigned?.['m.relations']?.['m.replace']?.event_id).toBe(
        outcome === 'scrub aborted' ? '$edit' : undefined
      );
    }
  );

  it('saves a new gap marker before a room batch that is still waiting to enter IDB', async () => {
    const { scan } = await startTailScan('$thread', 40);
    const order: string[] = [];
    const saved = saveRoomEventsToCacheCommitted(SESSION_ID, ROOM_ID, [rawEvent('$reply', 2)]).then(
      (result) => {
        order.push('message');
        return result;
      }
    );
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
    const releaseGap = holdUnsavedRoomCacheGap(SESSION_ID, ROOM_ID);
    const marker = await markRoomTailDiscontinuity(SESSION_ID, ROOM_ID, {
      markedAt: 1,
      prevBatch: 'gap',
    }).finally(releaseGap);
    order.push('marker');
    await scan;
    expect(await saved).toBe(true);
    expect(marker.prevBatch).toBe('gap');
    expect(order).toEqual(['marker', 'message']);
  });

  it('releases the background queue after an explicitly committed meta write aborts', async () => {
    const failed = updateMetaRecord(SESSION_ID, ROOM_ID, 'scope', (_, store) => {
      const row = { metaKey: buildMetaKey(ROOM_ID, 'scope') };
      store.add(row);
      store.add(row); // A failed request aborts even after commit was requested.
    });
    const saved = updateRoomOfflineProgress(SESSION_ID, ROOM_ID, { opened: true });
    await expect(failed).rejects.toMatchObject({ name: 'ConstraintError' });
    expect(await saved).toBe(true);
    expect(await readRoomOfflineProgress(SESSION_ID, ROOM_ID)).toEqual({ opened: true });
  });

  it('lets a foreground read go between a room write and waiting chunk and thread writes', async () => {
    const trace = await traceWrites();
    const initial = saveRoomEventsToCacheCommitted(SESSION_ID, ROOM_ID, [rawEvent('$first', 0)]);
    await trace.firstWrite;
    const chunk = saveChunk();
    const thread = save('$last-thread', '$last-reply', 3);
    const read = await loadLatestCachedRoomEvents(SESSION_ID, ROOM_ID, 10);
    expect(read.events.map(({ event_id }) => event_id)).toEqual(['$first']);
    expect(await Promise.all([initial, chunk, thread])).toEqual([true, true, true]);
    expect(trace.peak()).toBe(1);
    expect(trace.order.filter((status) => status.endsWith(':complete'))).toEqual([
      'write:complete',
      'read:complete',
      'write:complete',
      'write:complete',
    ]);
  });

  it('rolls back every scope if the lease is revoked before writing the progress row', async () => {
    const get = IDBObjectStore.prototype.get;
    const spy = vi.spyOn(IDBObjectStore.prototype, 'get').mockImplementation(function (
      this: IDBObjectStore,
      key
    ) {
      const request = get.call(this, key);
      if (this.name === META_STORE && key === buildMetaKey(ROOM_ID, OFFLINE_SCOPE)) {
        request.addEventListener('success', () => revokeRoomCacheStoreWrites(SESSION_ID, ROOM_ID));
      }
      return request;
    });
    const notify = vi.fn();
    const stop = subscribeThreadCacheChanges(SESSION_ID, ROOM_ID, notify);
    try {
      expect(await saveChunk()).toBe(false);
      expect(notify).not.toHaveBeenCalled();
    } finally {
      stop();
      spy.mockRestore();
    }
    expect((await loadLatestCachedRoomEvents(SESSION_ID, ROOM_ID, 10)).events).toEqual([]);
    expect((await loadLatestCachedThreadEvents(SESSION_ID, ROOM_ID, '$a', 10)).events).toEqual([]);
    expect(await readRoomOfflineProgress(SESSION_ID, ROOM_ID)).toEqual({});
  });
});
