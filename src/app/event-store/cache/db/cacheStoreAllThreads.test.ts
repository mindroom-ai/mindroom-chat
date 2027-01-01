import 'fake-indexeddb/auto';
import { requestResult } from './cacheStorePages';
import { createLedgerTracker, readLedgerSnapshot } from './cacheStoreLedger';
import { IDBFactory } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearRoomCachedContent, runCacheEvictionIfOverBudget } from './cacheEviction';
import {
  SCOPE,
  ALL_THREADS_LOCATION_ROOM,
  normalizeLocation,
  type AllThreadsFact,
  replaceFact,
} from './cacheStoreThreadFacts';
import {
  captureAllThreadsWriteLease,
  discardAllThreadsRoom,
  isAllThreadsEventRemoved,
  recordAllThreadsRemovals,
  removeAllThreadsFactsForEvents,
  loadAllThreadsCheckpoint,
  saveAllThreadsFacts,
  saveAllThreadsLocation,
  scrubAllThreadsPlaintext,
} from './cacheStoreAllThreads';
import {
  captureCacheStoreWriteLease,
  getCacheStoreDbName,
  openCacheStore,
  readSessionTotalCachedBytes,
  deleteCacheStoreDb,
  resetCacheStoreForTesting,
  revokeCacheStoreWrites,
  revokeRoomCacheStoreWrites,
  revokeAllCacheStoreWrites,
  isCacheStoreWriteLeaseCurrent,
  subscribeCacheStoreRevocation,
} from './cacheStoreDb';
import { registerEncryptedRoomCheck } from './cacheStoreEncryption';
import { deleteRoomEventsFromCache } from './cacheStoreDeletes';
import { loadCachedThreadEvent } from './cacheStoreThreadReads';
import { enqueueCacheWork } from './cacheScheduler';
import { saveRoomEventsToCache, saveThreadEventsToCache } from './cacheStoreSaves';
import { CacheStoreMetaUnavailableError, readMetaRecord, updateMetaRecord } from './cacheStoreMeta';
import {
  buildMetaKey,
  buildRedactedRelationMetaKey,
  __setCacheStoreByteBudgetForTests,
  META_STORE,
  EVENTS_STORE,
  EVENTS_BY_ROOM_EVENT_INDEX,
  EVENTS_BY_SCOPE_TS_INDEX,
} from './cacheStoreSchema';
import { reportCacheWriteError, resetCacheHealthForTesting } from '../cacheHealth';
import { loadCachedThreadSnapshot } from '../eventRepository';
import { deferred } from '../../../threads/open/test-utils/deferred';

vi.mock('./cacheStoreLegacyWipe', () => ({ performLegacyDbWipe: vi.fn(async () => undefined) }));

const SESSION = 'checkpoint-session';
const ORCHARD = '!orchard:example.org';
const GARDEN = '!garden:example.org';
const GATE = 'Invented gate plans';
const pointerFact = (id = '$gate', indexed = true): AllThreadsFact => ({
  id,
  indexed,
  activity: indexed ? 50 : 10,
  rootTs: 10,
  replyCount: indexed ? 2 : 0,
  replyEdit: indexed ? { eventId: '$edit', ts: 50 } : undefined,
  unread: indexed,
});
const fact = (id = '$gate', indexed = true): AllThreadsFact => ({
  ...pointerFact(id, indexed),
  presentation: {
    mentionsViewer: true,
    originalSenderIsViewer: indexed,
    participants: [],
    people: [],
    title: { summaryText: GATE, isManual: false },
    preview: 'Paint the gate green',
  },
});
const changes = (...facts: AllThreadsFact[]) => new Map(facts.map((next) => [next.id, { next }]));
const save = (roomId: string, ...facts: AllThreadsFact[]) =>
  saveAllThreadsFacts(captureAllThreadsWriteLease(SESSION, roomId), changes(...facts));
const stored = async (id = '$gate') =>
  (await readMetaRecord(SESSION, ORCHARD, `${SCOPE}:${id}`))?.fact;
const load = (...ids: string[]) => loadAllThreadsCheckpoint(SESSION, ids);

beforeEach(() => {
  vi.stubGlobal('indexedDB', new IDBFactory());
  resetCacheHealthForTesting();
});
afterEach(() => {
  vi.restoreAllMocks();
  resetCacheStoreForTesting();
  vi.unstubAllGlobals();
});

describe('All threads checkpoint', () => {
  it('loads selected room facts and text-free location in one session, preserving provenance', async () => {
    await Promise.all([save(ORCHARD, fact()), save(GARDEN, fact('$bench', false))]);
    const location = {
      scrollTop: 527,
      anchors: [{ roomId: GARDEN, rootId: '$bench', offset: -12 }],
    };
    const lease = captureCacheStoreWriteLease(SESSION, ALL_THREADS_LOCATION_ROOM);
    await saveAllThreadsLocation(lease, location);
    expect(await saveAllThreadsLocation(lease, { ...location, scrollTop: -1 })).toBe(false);
    const { facts, location: loaded } = await load(GARDEN, '!absent:example.org');
    expect([...facts]).toEqual([[GARDEN, [fact('$bench', false)]]]);
    expect(loaded).toEqual(location);
    expect((await loadAllThreadsCheckpoint('other-session', [GARDEN])).facts.size).toBe(0);
  });

  it('round-trips safe anchor ordinals and omits invalid ordinals without dropping anchors', async () => {
    const anchor = { roomId: GARDEN, rootId: '$bench', offset: -12 };
    const indexes = [0, 6001, -1, 2.5, Number.MAX_SAFE_INTEGER + 1, Infinity, '9', undefined];
    const anchors = indexes.map((index, i) => ({ ...anchor, rootId: `$bench${i}`, index }));
    const lease = captureCacheStoreWriteLease(SESSION, ALL_THREADS_LOCATION_ROOM);
    const location = { scrollTop: 527, anchors };
    const normalized = {
      scrollTop: location.scrollTop,
      anchors: anchors.map(({ index, ...row }) =>
        index === 0 || index === 6001 ? { ...row, index } : row
      ),
    };
    expect(normalizeLocation(location)).toEqual(normalized);
    expect(await saveAllThreadsLocation(lease, normalized)).toBe(true);
    expect((await load(GARDEN)).location).toEqual(normalized);
  });

  it('keeps only approved column IDs and numeric viewport fields', async () => {
    const position = {
      scrollTop: 0,
      anchors: [{ roomId: GARDEN, rootId: '$bench', offset: -8, hidden: GATE }],
      columns: {
        left: -72,
        panels: [
          { id: 'needsYou', top: 910, limit: 80, row: { index: 14, offset: -12, note: GATE } },
          { id: 'done', top: 30, row: { index: 2.5, offset: 0 } },
          { id: GATE, top: 1 },
        ],
      },
    };
    await saveAllThreadsLocation(
      captureCacheStoreWriteLease(SESSION, ALL_THREADS_LOCATION_ROOM),
      position
    );
    expect((await load(GARDEN)).location).toEqual({
      scrollTop: 0,
      anchors: [{ roomId: GARDEN, rootId: '$bench', offset: -8 }],
      columns: {
        left: -72,
        panels: [
          { id: 'needsYou', top: 910, limit: 80, row: { index: 14, offset: -12 } },
          { id: 'done', top: 30 },
        ],
      },
    });
    expect(
      JSON.stringify(await readMetaRecord(SESSION, ALL_THREADS_LOCATION_ROOM, SCOPE))
    ).not.toContain(GATE);
  });

  it('distinguishes a mismatched indexed room from unavailable storage', async () => {
    const scope = `${SCOPE}:$gate`;
    await updateMetaRecord(SESSION, ORCHARD, scope, (_row, store) =>
      store.put({
        metaKey: buildMetaKey(ORCHARD, scope),
        roomId: GARDEN,
        scope,
        fact: fact(),
        threadPaths: [[ORCHARD, -50, '$gate']],
      })
    );
    expect((await load(ORCHARD)).facts.size).toBe(0);
    vi.stubGlobal('indexedDB', undefined);
    await expect(loadAllThreadsCheckpoint('no-idb', [ORCHARD])).rejects.toBeInstanceOf(
      CacheStoreMetaUnavailableError
    );
  });

  it('changes one room without blanking its neighbours and fences clears and sign-out', async () => {
    await Promise.all([save(ORCHARD, fact()), save(GARDEN, fact('$bench', false))]);
    const stale = captureAllThreadsWriteLease(SESSION, ORCHARD);
    const next = fact('$gate', false);
    await saveAllThreadsFacts(stale, new Map([[next.id, { before: fact(), next }]]));
    const { facts } = await load(ORCHARD, GARDEN);
    expect(facts.get(ORCHARD)).toEqual([next]);
    expect(facts.get(GARDEN)).toEqual([fact('$bench', false)]);
    const race = saveAllThreadsFacts(stale, changes(fact()));
    await clearRoomCachedContent(SESSION, ORCHARD);
    await race;
    expect(await saveAllThreadsFacts(stale, changes(fact()))).toBe(false);
    expect((await load(ORCHARD)).facts.has(ORCHARD)).toBe(false);
    const other = captureAllThreadsWriteLease(SESSION, GARDEN);
    revokeCacheStoreWrites(SESSION);
    expect(await saveAllThreadsFacts(other, changes(fact()))).toBe(false);
  });

  it.each(['room', 'session'] as const)(
    'retains the removal fence after its operation aborts, until %s revocation',
    (scope) => {
      const operation = new AbortController();
      const lease = { ...captureCacheStoreWriteLease(SESSION, ORCHARD), signal: operation.signal };
      const removed = (id: string) => isAllThreadsEventRemoved(SESSION, ORCHARD, id);
      recordAllThreadsRemovals(lease, new Set(['$accepted']));
      operation.abort();
      recordAllThreadsRemovals(lease, new Set(['$aborted']));
      expect(removed('$aborted')).toBe(false);
      expect.soft(removed('$accepted')).toBe(true);
      const fence = captureAllThreadsWriteLease(SESSION, ORCHARD);
      expect.soft(fence.fence.removed.has('$accepted')).toBe(true);
      if (scope === 'room') revokeRoomCacheStoreWrites(SESSION, ORCHARD);
      else revokeCacheStoreWrites(SESSION);
      expect(removed('$accepted')).toBe(false);
      recordAllThreadsRemovals(fence, new Set(['$revoked']));
      expect(removed('$revoked')).toBe(false);
    }
  );

  it('scrubs accumulated removals from a shared fact after an aborted transaction', async () => {
    const row = { ...fact(), titleId: '$title' };
    await save(ORCHARD, row);
    const db = (await openCacheStore(SESSION))!;
    const txn = db.transaction(META_STORE, 'readwrite');
    removeAllThreadsFactsForEvents(
      txn.objectStore(META_STORE),
      SESSION,
      ORCHARD,
      new Set(['$edit']),
      createLedgerTracker(ORCHARD)
    );
    txn.abort();
    expect(await stored()).toEqual(row);
    expect(isAllThreadsEventRemoved(SESSION, ORCHARD, '$edit')).toBe(true);

    await deleteRoomEventsFromCache(SESSION, ORCHARD, ['$title']);
    expect((await stored())?.titleId).toBeUndefined();
    expect((await stored())?.replyEdit).toBeUndefined();
  });

  it('finishes an encryption scrub after stop without reopening a deleted cache', async () => {
    await save(ORCHARD, fact());
    const scrub = scrubAllThreadsPlaintext(SESSION, ORCHARD);
    revokeCacheStoreWrites(SESSION);
    await scrub;
    expect.soft(await stored()).toEqual(pointerFact());

    await save(ORCHARD, fact());
    await Promise.all([scrubAllThreadsPlaintext(SESSION, ORCHARD), deleteCacheStoreDb(SESSION)]);
    expect(await indexedDB.databases()).toEqual([]);
  });

  it('removes the root but only scrubs fields supplied by redacted edits or replies', async () => {
    const edited: AllThreadsFact = {
      ...fact(),
      replyId: '$reply',
      waitingIds: ['$reply', '$waiting'],
      rootEdit: { eventId: '$root-edit', ts: 40 },
      titleId: '$title',
      presentation: {
        ...fact().presentation!,
        root: 'Gate caption',
        caption: { eventId: '$caption' },
        title: { summaryText: GATE, eventId: '$title', isManual: false },
      },
    };
    await save(ORCHARD, edited, fact('$bench', false), fact('$path', false));
    const stale = captureAllThreadsWriteLease(SESSION, ORCHARD);
    await saveRoomEventsToCache(SESSION, ORCHARD, [
      {
        event_id: '$redaction',
        room_id: ORCHARD,
        type: 'm.room.redaction',
        sender: '@reader:example.org',
        origin_server_ts: 200,
        redacts: '$edit',
        content: {},
      },
    ]);
    const next = { ...edited, activity: 60 };
    const result = await saveAllThreadsFacts(
      stale,
      new Map([[edited.id, { before: edited, next }]])
    );
    expect(result).toBeInstanceOf(Map);
    expect(await stored()).toMatchObject({ activity: 60 });
    expect((await stored())?.replyEdit).toBeUndefined();
    expect((await stored())?.presentation?.preview).toBeUndefined();
    await deleteRoomEventsFromCache(SESSION, ORCHARD, ['$bench', '$title', '$root-edit']);
    const [kept, path] = (await load(ORCHARD)).facts.get(ORCHARD) ?? [];
    expect(kept).toMatchObject({
      id: '$gate',
      replyCount: 2,
      replyId: '$reply',
      waitingIds: ['$reply', '$waiting'],
      presentation: { root: 'Gate caption', caption: { eventId: '$caption' } },
    });
    expect(kept?.rootEdit).toBeUndefined();
    expect(kept?.replyEdit).toBeUndefined();
    expect(kept?.titleId).toBeUndefined();
    expect(kept?.presentation?.title).toBeUndefined();
    expect(kept?.presentation?.preview).toBeUndefined();
    expect(path).toEqual(fact('$path', false));

    await deleteRoomEventsFromCache(SESSION, ORCHARD, ['$reply', '$caption']);
    const after = (await load(ORCHARD)).facts.get(ORCHARD)?.[0];
    expect(after?.waitingIds).toEqual(['$waiting']);
    expect(after?.presentation?.caption).toBeUndefined();
    expect(after?.presentation?.root).toBeUndefined();
  });

  it('fences a removed encrypted participation pointer even when it is not the preview', async () => {
    const row = {
      id: '$gate',
      indexed: true,
      activity: 50,
      ownReplyId: '$mine',
      replyId: '$preview',
      replyCount: 2,
      confirmedCount: { ts: 50, eventId: '$preview', viewerParticipated: true as const },
    };
    const stop = registerEncryptedRoomCheck(SESSION, (id) => id === ORCHARD);
    try {
      await save(ORCHARD, row);
      expect((await load(ORCHARD)).facts.get(ORCHARD)).toEqual([row]);
      await deleteRoomEventsFromCache(SESSION, ORCHARD, ['$mine']);
      const retained = {
        ...row,
        ownReplyId: undefined,
        confirmedCount: { ts: 50, eventId: '$preview' },
      };
      expect((await load(ORCHARD)).facts.get(ORCHARD)).toEqual([retained]);
      await save(ORCHARD, row);
      expect((await load(ORCHARD)).facts.get(ORCHARD)).toEqual([retained]);
    } finally {
      stop();
    }
  });

  it('keeps a checkpoint when opening cached history compacts a duplicate edit', async () => {
    const row = fact();
    const reply = {
      event_id: '$reply',
      room_id: ORCHARD,
      type: 'm.room.message',
      sender: '@reader:example.org',
      origin_server_ts: 40,
      content: {
        msgtype: 'm.text',
        body: 'Paint the gate',
        'm.relates_to': { rel_type: 'm.thread', event_id: row.id },
      },
    };
    const edit = {
      ...reply,
      event_id: '$edit',
      origin_server_ts: 50,
      content: {
        msgtype: 'm.text',
        body: '* Paint the gate green',
        'm.new_content': { msgtype: 'm.text', body: 'Paint the gate green' },
        'm.relates_to': { rel_type: 'm.replace', event_id: '$reply' },
      },
    };
    const target = { ...reply, unsigned: { 'm.relations': { 'm.replace': edit } } };
    await saveThreadEventsToCache(SESSION, ORCHARD, row.id, [target, edit]);
    await save(ORCHARD, row);
    const snapshot = await loadCachedThreadSnapshot({
      sessionId: SESSION,
      roomId: ORCHARD,
      threadId: row.id,
    });
    expect(snapshot?.events.map((event) => event.event_id)).toEqual(['$reply', '$edit']);
    await vi.waitFor(async () => {
      expect(await loadCachedThreadEvent(SESSION, ORCHARD, row.id, '$edit')).toBeUndefined();
    });
    expect(await loadCachedThreadEvent(SESSION, ORCHARD, row.id, '$reply')).toMatchObject(target);
    expect((await load(ORCHARD)).facts.get(ORCHARD)).toEqual([row]);
    await saveAllThreadsFacts(
      captureAllThreadsWriteLease(SESSION, ORCHARD),
      new Map([[row.id, { before: row, next: { ...row, activity: 60 } }]])
    );
    expect((await load(ORCHARD)).facts.get(ORCHARD)?.[0]?.activity).toBe(60);
  });

  it('writes only pointers to encrypted rooms and scrubs a plaintext checkpoint on transition', async () => {
    let encrypted = false;
    const unregister = registerEncryptedRoomCheck(
      SESSION,
      (roomId) => roomId === ORCHARD && encrypted
    );
    try {
      await save(ORCHARD, fact());
      expect(JSON.stringify(await stored())).toContain(GATE);
      const stale = captureAllThreadsWriteLease(SESSION, ORCHARD);
      encrypted = true;
      expect((await load(ORCHARD)).facts.get(ORCHARD)).toEqual([pointerFact()]);
      await scrubAllThreadsPlaintext(SESSION, ORCHARD);
      expect(JSON.stringify(await stored())).not.toContain(GATE);
      expect(await saveAllThreadsFacts(stale, changes(fact('$late')))).toBe(false);
      const point = { eventId: '$approval', ts: 50 };
      const row = { ...fact('$branch'), unreadReply: { ...point, text: GATE } };
      await save(ORCHARD, row);
      expect(await stored('$branch')).toEqual({
        ...pointerFact('$branch'),
        unreadReply: point,
      });
      await deleteRoomEventsFromCache(SESSION, ORCHARD, ['$approval']);
      expect(await stored('$branch')).toEqual(pointerFact('$branch'));
      reportCacheWriteError('test', new DOMException('quota', 'QuotaExceededError'));
      expect(await save(ORCHARD, fact())).toBe(false);
    } finally {
      unregister();
    }
  });
});

it('skips malformed facts in an encrypted row without blocking other data', async () => {
  const stop = registerEncryptedRoomCheck(SESSION, (id) => id === ORCHARD);
  try {
    await updateMetaRecord(SESSION, ORCHARD, SCOPE, (_row, store) => {
      store.put({
        roomId: ORCHARD,
        metaKey: buildMetaKey(ORCHARD, `${SCOPE}:$bad`),
        fact: { id: '$bad', activity: 10 },
        threadPaths: [[ORCHARD, -10, '$bad']],
      });
      store.put({
        roomId: ORCHARD,
        metaKey: buildMetaKey(ORCHARD, `${SCOPE}:$empty`),
        threadPaths: [[ORCHARD, -20, '$empty']],
      });
      replaceFact(store, ORCHARD, undefined, fact());
    });
    await save(GARDEN, fact('$bench', false));
    const { facts } = await load(ORCHARD, GARDEN);
    expect(facts.get(ORCHARD)).toEqual([pointerFact()]);
    expect(facts.get(GARDEN)).toEqual([fact('$bench', false)]);
    await scrubAllThreadsPlaintext(SESSION, ORCHARD);
    expect(JSON.stringify(await stored())).not.toContain(GATE);
  } finally {
    stop();
  }
});

it('filters durable redactions on both load and save after a fresh room fence', async () => {
  await saveRoomEventsToCache(SESSION, ORCHARD, [
    {
      event_id: '$redaction',
      room_id: ORCHARD,
      origin_server_ts: 200,
      type: 'm.room.redaction',
      redacts: '$edit',
      content: {},
    },
  ]);
  const stale = fact();
  const valid = fact('$bench', false);
  await save(GARDEN, stale);
  await updateMetaRecord(SESSION, ORCHARD, SCOPE, (_row, store) => {
    store.put({ metaKey: `${buildRedactedRelationMetaKey(ORCHARD, '')}%` });
    replaceFact(store, ORCHARD, undefined, stale);
    replaceFact(store, ORCHARD, undefined, valid);
  });
  resetCacheStoreForTesting();
  const check = (rows: AllThreadsFact[] | undefined) => {
    expect(rows?.map(({ id }) => id)).toEqual(['$gate', '$bench']);
    expect(rows?.[0]?.replyEdit).toBeUndefined();
    expect(rows?.[0]?.presentation?.preview).toBeUndefined();
    expect(rows?.[1]).toEqual(valid);
  };
  const get = vi.spyOn(IDBObjectStore.prototype, 'get');
  const scans = vi.spyOn(IDBObjectStore.prototype, 'getAllKeys');
  const { facts } = await load(ORCHARD, GARDEN);
  check(facts.get(ORCHARD));
  expect(facts.get(GARDEN)).toEqual([stale]);
  expect(await save(ORCHARD, stale, valid)).toEqual(new Map([[stale.id, facts.get(ORCHARD)?.[0]]]));
  expect(get).not.toHaveBeenCalledWith(expect.stringContaining('__redactedRelation:'));
  expect(scans).toHaveBeenCalledTimes(3);
  expect(await stored()).toEqual(facts.get(ORCHARD)?.[0]);
  check((await load(ORCHARD)).facts.get(ORCHARD));
});

it('bounds dense marker reads by distinct candidates and still finds a late edit', async () => {
  const edited = { ...fact(), replyId: '$reply', waitingIds: ['$reply'] };
  await save(ORCHARD, edited, fact('$bench', false));
  const key = (id: string) => buildRedactedRelationMetaKey(ORCHARD, id);
  await updateMetaRecord(SESSION, ORCHARD, SCOPE, (_row, store) => {
    for (const metaKey of [`${key('')}%`, key('$a'), key('$b'), key('$c'), key('$edit')])
      store.put({ metaKey });
  });
  resetCacheStoreForTesting();
  const scans = vi.spyOn(IDBObjectStore.prototype, 'getAllKeys');
  const get = vi.spyOn(IDBObjectStore.prototype, 'get');
  const stale = (await load(ORCHARD)).facts.get(ORCHARD)![0]!;
  expect(stale).toMatchObject({ id: '$gate', replyId: '$reply' });
  expect(stale.presentation?.preview).toBeUndefined();
  expect(scans).toHaveBeenCalledExactlyOnceWith(expect.any(IDBKeyRange), 4);
  expect(get).toHaveBeenCalledWith(key('$edit'));
});

it('checks uncatalogued keys in bulk without treating a page omission as deletion', async () => {
  const page = { ...fact('$page', false), activity: 200 };
  const omitted = fact('$quiet', false);
  const retained = { ...fact('$retained', false), rootEdit: { eventId: '$gone-edit', ts: 15 } };
  await save(ORCHARD, page, omitted, retained);
  const key = (id: string) => buildRedactedRelationMetaKey(ORCHARD, id);
  await updateMetaRecord(SESSION, ORCHARD, SCOPE, (_row, meta) => {
    for (const id of ['$saved-anchor', '$gone-edit', '$live']) meta.put({ metaKey: key(id) });
  });
  const get = vi.spyOn(IDBObjectStore.prototype, 'get');
  const { facts } = await loadAllThreadsCheckpoint(SESSION, [ORCHARD], {
    limit: 1,
    anchors: [{ roomId: ORCHARD, rootId: '$saved-anchor' }],
    known: () => ({ facts: [omitted, retained], liveIds: ['$live'] }),
  });
  expect(facts.get(ORCHARD)).toEqual([page]);
  const { fence } = captureAllThreadsWriteLease(SESSION, ORCHARD);
  expect(fence.removed).toEqual(new Set(['$saved-anchor', '$gone-edit', '$live']));
  for (const id of ['$quiet', '$retained', '$saved-anchor', '$gone-edit', '$live'])
    expect(get).not.toHaveBeenCalledWith(key(id));
});

it('notifies sessions without a lease only after all session leases are revoked', () => {
  const first = captureCacheStoreWriteLease('first-global-revoke');
  const second = captureCacheStoreWriteLease('second-global-revoke');
  const check = vi.fn(() =>
    expect([first, second].some(isCacheStoreWriteLeaseCurrent)).toBe(false)
  );
  const stopFirst = subscribeCacheStoreRevocation(first.sessionId, check);
  const stopOther = subscribeCacheStoreRevocation('listener-only', check);
  revokeAllCacheStoreWrites();
  stopFirst();
  stopOther();
  expect(check).toHaveBeenCalledTimes(2);
});

it.each([6, 8])(
  'upgrades v%s checkpoints in place without reading event history',
  async (version) => {
    const request = indexedDB.open(getCacheStoreDbName(SESSION), version);
    const location = {
      scrollTop: 3000,
      anchors: [{ roomId: ORCHARD, rootId: '$gate', offset: 4 }],
    };
    request.onupgradeneeded = () => {
      const db = request.result;
      if (version === 8) {
        db.createObjectStore('embedded_events');
        db.createObjectStore('attachments', { keyPath: 'mxcUri' });
        db.createObjectStore('attachment_references', { keyPath: 'referenceKey' });
        db.createObjectStore('room_ledger', { keyPath: 'roomId' });
        db.createObjectStore('thread_summaries', { keyPath: 'cacheKey' });
      }
      const events = db.createObjectStore(EVENTS_STORE, { keyPath: 'cacheKey' });
      events.createIndex(EVENTS_BY_SCOPE_TS_INDEX, ['roomId', 'scope', 'ts', 'eventId']);
      events.createIndex(EVENTS_BY_ROOM_EVENT_INDEX, ['roomId', 'eventId']);
      events.put({
        cacheKey: 'unchanged',
        roomId: ORCHARD,
        scope: '',
        ts: 1,
        eventId: '$old',
        approxBytes: 77,
      });
      const meta = db.createObjectStore(META_STORE, { keyPath: 'metaKey' });
      if (version === 8) meta.createIndex('by_room_opened', ['roomId', 'lastOpenedTs']);
      const seed = (roomId: string, data: unknown) =>
        meta.put({
          roomId,
          metaKey: buildMetaKey(roomId, SCOPE),
          scope: SCOPE,
          lastOpenedTs: 0,
          allThreads: data,
        });
      seed(ALL_THREADS_LOCATION_ROOM, { v: 2, location });
      const legacy = (id?: string, indexed = true) => ({
        ...fact(id, indexed),
        presentation: {
          involved: true,
          forUser: indexed,
          participants: [],
          people: [],
          preview: 'Withdrawn',
        },
      });
      seed(ORCHARD, { v: 2, facts: [null, legacy(), legacy('$older', false)] });
      seed(GARDEN, { v: 2, facts: [legacy('$bench')] });
      meta.put({ metaKey: buildRedactedRelationMetaKey(ORCHARD, '$edit') });
    };
    (await requestResult(request)).close();
    const cursor = vi.spyOn(IDBIndex.prototype, 'openCursor');
    const stop = registerEncryptedRoomCheck(SESSION, (r) => r === GARDEN);
    try {
      const result = await load(ORCHARD, GARDEN);
      expect(result.location).toEqual(location);
      expect(result.facts.get(GARDEN)).toEqual([pointerFact('$bench')]);
      expect(
        result.facts.get(ORCHARD)?.find((f) => f.id === '$gate')?.presentation?.preview
      ).toBeUndefined();
      expect(result.facts.get(ORCHARD)).toHaveLength(2);
      expect(await readMetaRecord(SESSION, ORCHARD, SCOPE)).toBeUndefined();
      expect((await stored())?.presentation).not.toHaveProperty('involved');
      expect((await stored())?.presentation).not.toHaveProperty('forUser');
      expect((await stored())?.presentation?.preview).toBeUndefined();
      expect((await readMetaRecord(SESSION, GARDEN, `${SCOPE}:$bench`))?.fact).toEqual(
        pointerFact('$bench')
      );
      expect(cursor.mock.contexts.map((c) => (c as IDBIndex).objectStore.name)).not.toContain(
        EVENTS_STORE
      );
      const db = (await openCacheStore(SESSION))!;
      const rows = await readLedgerSnapshot(db);
      expect(rows).toHaveLength(2);
      expect(rows.every((row) => row.eventCount === 0 && row.approxBytes > 0)).toBe(true);
      await saveRoomEventsToCache(SESSION, ORCHARD, [
        {
          event_id: '$new',
          room_id: ORCHARD,
          type: 'm.room.message',
          origin_server_ts: 2,
          content: { body: 'Rose' },
        },
      ]);
      const updated = (await readLedgerSnapshot(db)).find((row) => row.roomId === ORCHARD)!;
      expect(updated.eventCount).toBe(2);
      expect(updated.approxBytes).toBeGreaterThan(
        rows.find((row) => row.roomId === ORCHARD)!.approxBytes + 77
      );
    } finally {
      stop();
    }
  }
);

// A delete does not wait for a scan. The checkpoint saves behind the scan start after it.
const deleteDuringScan = async (eventId: string) => {
  await openCacheStore(SESSION);
  const scan = deferred<void>();
  const running = enqueueCacheWork(SESSION, 'background', () => scan.promise);
  const deleted = deleteRoomEventsFromCache(SESSION, ORCHARD, [eventId]);
  await new Promise((resolve) => setImmediate(resolve));
  return {
    finishScan: async () => {
      scan.resolve();
      await Promise.all([running, deleted]);
    },
  };
};

it('saves a discovery made after a delete during a scan, without the deleted event', async () => {
  const { finishScan } = await deleteDuringScan('$reaction');
  const owner = pointerFact('$gate', false);
  const kept = { ...owner, waitingIds: ['$question'] };
  const saved = save(ORCHARD, fact('$bench'), { ...owner, waitingIds: ['$reaction', '$question'] });
  await finishScan();
  expect(await saved).toEqual(new Map([['$gate', kept]]));
  expect(await stored('$bench')).toEqual(fact('$bench'));
  expect(await stored()).toEqual(kept);
});

it('keeps the promotion of a standalone message after an unrelated delete during a scan', async () => {
  const standalone = fact('$gate', false);
  await save(ORCHARD, standalone);
  const { finishScan } = await deleteDuringScan('$unrelated');
  // Compact tries insert-only first, then promotes the row it found with the same lease.
  const lease = captureAllThreadsWriteLease(SESSION, ORCHARD);
  const promoted = saveAllThreadsFacts(lease, changes(fact())).then(
    (conflicts) =>
      conflicts &&
      saveAllThreadsFacts(
        lease,
        new Map([['$gate', { before: conflicts.get('$gate'), next: fact() }]])
      )
  );
  await finishScan();
  expect(await promoted).toEqual(new Map());
  expect(await stored()).toEqual(fact());
});

it.each([
  ['batches of thread saves', false],
  ['rooms of one batch of thread saves', true],
])('restores the newest checkpoint before the %s queued ahead of it', async (_, oneBatch) => {
  let committed = 0;
  const backlog: Promise<void>[] = [];
  for (let i = 0; i < 20; i++) {
    const roomId = oneBatch ? `!garden${i}:example.org` : GARDEN;
    const root = { event_id: `$bed${i}`, origin_server_ts: i };
    backlog.push(
      saveThreadEventsToCache(SESSION, roomId, root.event_id, [], root).then(() => {
        committed += 1;
      })
    );
    // A batch ends in the microtask after its first save.
    // eslint-disable-next-line no-await-in-loop
    if (!oneBatch) await Promise.resolve();
  }
  await Promise.resolve();
  const lease = captureCacheStoreWriteLease(SESSION, ALL_THREADS_LOCATION_ROOM);
  const location = { scrollTop: 40, anchors: [] };
  const checkpoint = [
    save(ORCHARD, fact()),
    saveAllThreadsLocation(lease, { ...location, scrollTop: 20 }),
    saveAllThreadsLocation(lease, location),
  ];
  const restored = await load(ORCHARD);
  expect(committed).toBeLessThan(backlog.length);
  expect(restored).toMatchObject({ facts: new Map([[ORCHARD, [fact()]]]), location });
  expect(await Promise.all(checkpoint)).toEqual([new Map(), true, true]);
  await Promise.all(backlog);
});

it('retains unseen discoveries and accounts for summary-only rooms in the eviction budget', async () => {
  await save(ORCHARD, fact());
  const initial = await readSessionTotalCachedBytes(SESSION);
  await save(ORCHARD, fact('$path', false));
  expect((await load(ORCHARD)).facts.get(ORCHARD)).toHaveLength(2);
  expect(initial).toBeGreaterThan(0);
  expect(await readSessionTotalCachedBytes(SESSION)).toBeGreaterThan(initial);
  await deleteRoomEventsFromCache(SESSION, ORCHARD, ['$path']);
  expect(await readSessionTotalCachedBytes(SESSION)).toBe(initial);
  __setCacheStoreByteBudgetForTests(1);
  try {
    const lease = captureAllThreadsWriteLease(SESSION, ORCHARD);
    expect((await runCacheEvictionIfOverBudget(SESSION)).evictedRoomIds).toEqual([ORCHARD]);
    expect(isCacheStoreWriteLeaseCurrent(lease)).toBe(false);
    expect((await load(ORCHARD)).facts.size).toBe(0);
    expect(await readSessionTotalCachedBytes(SESSION)).toBe(0);
  } finally {
    __setCacheStoreByteBudgetForTests(undefined);
  }
});

it('merges only eligible streams, keeping deep anchors distinct and older tied rows reachable', async () => {
  await save(ORCHARD, ...['$d', '$b', '$c', '$a'].map((id) => fact(id, false)));
  await save(GARDEN, { ...fact('$bench'), activity: 80 });
  await saveAllThreadsLocation(captureCacheStoreWriteLease(SESSION, ALL_THREADS_LOCATION_ROOM), {
    scrollTop: 20,
    anchors: ['$d', '$d'].map((rootId) => ({ roomId: ORCHARD, rootId, offset: 0 })),
  });
  const getAll = vi.spyOn(IDBIndex.prototype, 'getAll');
  const global = await loadAllThreadsCheckpoint(SESSION, [ORCHARD, GARDEN], {
    limit: 3,
    global: true,
  });
  expect(global.facts.get(ORCHARD)?.map((f) => f.id)).toEqual(['$d', '$a']);
  expect(global.facts.get(GARDEN)).toHaveLength(1);
  getAll.mockClear();
  const page = await loadAllThreadsCheckpoint(SESSION, [ORCHARD], { limit: 2 });
  expect(page.location).toBeUndefined();
  expect(page.facts.get(ORCHARD)?.map((f) => f.id)).toEqual(['$a', '$b']);
  expect(getAll).toHaveBeenCalledExactlyOnceWith(expect.any(IDBKeyRange), 2);
  const older = await loadAllThreadsCheckpoint(SESSION, [ORCHARD], { limit: 2, after: page.next });
  expect(older.facts.get(ORCHARD)?.map((f) => f.id)).toEqual(['$c', '$d']);
});

it.each([false, true])('bounds skewed global refills (full stale rooms: %s)', async (stale) => {
  const quiet = Array.from({ length: 10 }, (_, i) => `!quiet${i}:example.org`);
  const rooms = [ORCHARD, GARDEN, ...quiet];
  const limit = 48;
  const quietRows = stale ? 5 : 1;
  const count = stale ? 2 * limit - quietRows * quiet.length : limit;
  const hot = Array.from({ length: limit + 1 }, (_, i) => ({
    ...pointerFact(`$hot${i}`, false),
    activity: 100 - i,
  }));
  const tie = { ...pointerFact('$tie', false), activity: hot[count - 1]!.activity };
  await Promise.all([
    save(ORCHARD, ...hot),
    save(GARDEN, tie),
    ...quiet.map((roomId) =>
      updateMetaRecord(SESSION, roomId, SCOPE, (_, store) => {
        for (let i = 0; i < quietRows; i++) {
          const id = `$old${i}`;
          replaceFact(store, roomId, undefined, {
            ...pointerFact(id, false),
            activity: stale ? 200 : 10,
          });
          if (stale) store.put({ metaKey: buildRedactedRelationMetaKey(roomId, id) });
        }
      })
    ),
  ]);
  const getAll = vi.spyOn(IDBIndex.prototype, 'getAll');
  const page = await loadAllThreadsCheckpoint(SESSION, rooms, { global: true, limit });
  const reads = getAll.mock.calls.map(([, size]) => size);
  expect([...page.facts]).toEqual([
    [ORCHARD, hot.slice(0, count - 1)],
    [GARDEN, [tie]],
  ]);
  expect(page.next).toEqual({ roomId: GARDEN, id: tie.id, activity: tie.activity });
  const older = await loadAllThreadsCheckpoint(SESSION, rooms, {
    global: true,
    limit: 1,
    after: page.next,
  });
  expect([...older.facts]).toEqual([[ORCHARD, [hot[count - 1]]]]);
  expect(reads.slice(0, rooms.length)).toEqual(rooms.map(() => 4));
  // Full first pages, even when stale, only need to match main's fixed-size refills.
  const maxRefills = stale ? quiet.length + Math.floor((count - 1) / 4) : 4;
  expect(reads.length - rooms.length).toBeLessThanOrEqual(maxRefills);
});

it.each([0, 8])(
  'bounds interleaved global refills with %i rooms running out early',
  async (quietCount) => {
    const quiet = Array.from({ length: quietCount }, (_, i) => `!quiet${i}:example.org`);
    const deep = Array.from({ length: 4 }, (_, i) => `!deep${i}:example.org`);
    const rooms = [...quiet, ...deep];
    const pageSize = 4;
    const limit = pageSize * rooms.length;
    const rows = Array.from({ length: limit }, (_, i) => ({
      ...pointerFact(`$root${i}`, false),
      activity: 100 - i,
    }));
    const newer = rows.slice(0, pageSize).map((row) => ({ ...row, activity: row.activity + 100 }));
    const tail = { ...pointerFact('$tail', false), activity: 20 };
    await Promise.all([
      ...quiet.map((roomId) => save(roomId, ...newer, tail)),
      ...deep.map((roomId) => save(roomId, ...rows)),
    ]);
    const getAll = vi.spyOn(IDBIndex.prototype, 'getAll');
    const page = await loadAllThreadsCheckpoint(SESSION, rooms, { global: true, limit });
    expect([...page.facts]).toEqual([
      ...quiet.map((roomId) => [roomId, newer]),
      ...deep.map((roomId) => [roomId, rows.slice(0, pageSize)]),
    ]);
    const fetched = getAll.mock.results.reduce(
      (sum, read) => sum + (read.type === 'return' ? read.value.result.length : 0),
      0
    );
    // Main fetches the first pages, one old tail per quiet room, and all but one deep refill.
    expect(fetched).toBeLessThanOrEqual(limit + quietCount + (deep.length - 1) * pageSize);
  }
);

it('keeps one small refill when newer short pages nearly fill the global limit', async () => {
  const quiet = Array.from({ length: 9 }, (_, i) => `!quiet${i}:example.org`);
  const rooms = [ORCHARD, ...quiet];
  const limit = 100;
  const firstSize = limit / rooms.length;
  const hot = Array.from({ length: limit }, (_, i) => ({
    ...pointerFact(`$hot${i}`, false),
    activity: (i < firstSize ? 300 : 100) - i,
  }));
  const newer = hot.slice(0, firstSize - 1).map((row, i) => ({ ...row, activity: 200 - i }));
  await Promise.all([save(ORCHARD, ...hot), ...quiet.map((roomId) => save(roomId, ...newer))]);
  const getAll = vi.spyOn(IDBIndex.prototype, 'getAll');
  const page = await loadAllThreadsCheckpoint(SESSION, rooms, { global: true, limit });
  expect([...page.facts]).toEqual([
    [ORCHARD, hot.slice(0, limit - quiet.length * newer.length)],
    ...quiet.map((roomId) => [roomId, newer]),
  ]);
  // Main fetches 91 initial rows and one 10-row refill for the 9 unbuffered rows.
  expect(getAll).toHaveBeenCalledTimes(quiet.length + 2);
  expect(getAll.mock.lastCall?.[1]).toBeLessThanOrEqual(firstSize);
});

it('checks only the dirty key, returns the winner, and scrubs only indexed owners', async () => {
  const before = fact();
  const winner = { ...before, activity: 80, rootEdit: { eventId: '$winner', ts: 80 } };
  await save(
    ORCHARD,
    before,
    ...Array.from({ length: 80 }, (_, i) => fact(`$neighbor${i}`, false))
  );
  const lease = captureAllThreadsWriteLease(SESSION, ORCHARD);
  const get = vi.spyOn(IDBObjectStore.prototype, 'get');
  const put = vi.spyOn(IDBObjectStore.prototype, 'put');
  const getAll = vi.spyOn(IDBIndex.prototype, 'getAll');
  const saveChange = (next?: AllThreadsFact) =>
    saveAllThreadsFacts(lease, new Map([[before.id, { before, next }]]));
  expect(await saveChange(winner)).toEqual(new Map());
  expect(get.mock.calls.filter(([key]) => String(key).includes(SCOPE))).toHaveLength(1);
  expect(put.mock.calls.filter(([row]) => row.fact)).toHaveLength(1);
  expect(getAll).not.toHaveBeenCalled();
  const conflict = new Map([[before.id, winner]]);
  expect(await saveChange({ ...before, activity: 75 })).toEqual(conflict);
  expect(await saveChange()).toEqual(conflict);
  expect(await saveAllThreadsFacts(lease, new Map([[before.id, { next: before }]]))).toEqual(
    conflict
  );
  expect(put.mock.calls.filter(([row]) => row.fact)).toHaveLength(1);
  put.mockClear();
  await deleteRoomEventsFromCache(SESSION, ORCHARD, ['$winner', '$edit']);
  expect(getAll).toHaveBeenCalledWith([ORCHARD, '$winner']);
  expect(put.mock.calls.filter(([row]) => row.fact)).toHaveLength(1);
  const all = (await load(ORCHARD)).facts.get(ORCHARD)!;
  expect(all).toHaveLength(81);
  expect(all.find((f) => f.id === '$gate')?.rootEdit).toBeUndefined();
});

it('paginates equal activity across overlapping room names without repeating a root', async () => {
  const rooms = ['!orchard', '!orchard2'];
  await Promise.all(rooms.map((room) => save(room, fact())));
  const first = await loadAllThreadsCheckpoint(SESSION, rooms, { limit: 1 });
  const second = await loadAllThreadsCheckpoint(SESSION, rooms, { limit: 1, after: first.next });
  expect([...first.facts.keys(), ...second.facts.keys()]).toEqual(rooms);
});

it('rolls back a quota failure and never leaves the previous plaintext after encryption', async () => {
  const before = fact();
  await save(ORCHARD, before);
  const initial = await readSessionTotalCachedBytes(SESSION);
  const put = IDBObjectStore.prototype.put;
  vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (
    this: IDBObjectStore,
    value: unknown,
    key
  ) {
    if (this.name === META_STORE && (value as { fact?: AllThreadsFact }).fact?.id === before.id) {
      // A duplicate add gives a real asynchronous error, including transaction rollback.
      const request = this.add(value);
      Object.defineProperty(request, 'error', {
        get: () => new DOMException('Storage full', 'QuotaExceededError'),
        set: () => undefined,
      });
      return request;
    }
    return put.call(this, value, key);
  });
  const changes = new Map<string, { before?: AllThreadsFact; next: AllThreadsFact }>([
    ['$new', { next: fact('$new') }],
    [before.id, { before, next: { ...before, activity: 100 } }],
  ]);
  expect(await saveAllThreadsFacts(captureAllThreadsWriteLease(SESSION, ORCHARD), changes)).toBe(
    false
  );
  expect((await load(ORCHARD)).facts.get(ORCHARD)).toEqual([before]);
  expect(await readSessionTotalCachedBytes(SESSION)).toBe(initial);
  await scrubAllThreadsPlaintext(SESSION, ORCHARD);
  expect((await stored())?.presentation).toBeUndefined();
  expect(await readSessionTotalCachedBytes(SESSION)).toBeLessThan(initial);
});

it('preserves event bytes and other rooms when discarding only a room index', async () => {
  await saveRoomEventsToCache(SESSION, ORCHARD, [
    {
      room_id: ORCHARD,
      event_id: '$event',
      type: 'm.room.message',
      origin_server_ts: 7,
      content: { body: 'Tulip' },
    },
  ]);
  await save(GARDEN, fact('$bench'));
  const baseline = await readSessionTotalCachedBytes(SESSION);
  await save(ORCHARD, fact(), fact('$path'));
  await deleteRoomEventsFromCache(SESSION, ORCHARD, ['$edit']);
  expect(await readSessionTotalCachedBytes(SESSION)).toBeGreaterThan(baseline);
  const lease = captureAllThreadsWriteLease(SESSION, ORCHARD);
  await discardAllThreadsRoom(SESSION, ORCHARD);
  expect(await saveAllThreadsFacts(lease, changes(fact()))).toBe(false);
  expect(await readSessionTotalCachedBytes(SESSION)).toBe(baseline);
  expect([...(await load(ORCHARD, GARDEN)).facts.keys()]).toEqual([GARDEN]);
});

it('ranks a stale dependency by surviving activity when filling the cold window', async () => {
  await save(
    ORCHARD,
    { ...fact(), replyId: '$reply', replyTs: 50 },
    { ...fact('$younger', false), activity: 40 }
  );
  await updateMetaRecord(SESSION, ORCHARD, SCOPE, (_, meta) =>
    meta.put({ metaKey: buildRedactedRelationMetaKey(ORCHARD, '$reply') })
  );
  const page = await loadAllThreadsCheckpoint(SESSION, [ORCHARD], { global: true, limit: 1 });
  expect(page.facts.get(ORCHARD)?.map((f) => f.id)).toEqual(['$younger']);
});

it('skips ineligible anchors and resumes at newest after an anchor-only page', async () => {
  await save(ORCHARD, fact('$recent'), fact('$deep', false));
  const deep = { roomId: ORCHARD, rootId: '$deep' };
  const global = await loadAllThreadsCheckpoint(SESSION, [ORCHARD], {
    global: true,
    limit: 1,
    anchors: [{ ...deep, roomId: GARDEN }, { ...deep, rootId: 'invalid' }, deep],
  });
  expect.soft(global.facts.get(ORCHARD)).toEqual([fact('$deep', false)]);
  const page = await loadAllThreadsCheckpoint(SESSION, [ORCHARD], { limit: 1, anchors: [deep] });
  expect(page.next).toBeDefined();
  const recent = await loadAllThreadsCheckpoint(SESSION, [ORCHARD], { limit: 1, after: page.next });
  expect(recent.facts.get(ORCHARD)).toEqual([fact('$recent')]);
});
