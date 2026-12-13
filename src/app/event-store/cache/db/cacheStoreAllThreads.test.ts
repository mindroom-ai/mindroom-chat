import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearRoomCachedContent } from './cacheEviction';
import {
  ALL_THREADS_CHECKPOINT_SCOPE as SCOPE,
  ALL_THREADS_LOCATION_ROOM,
  captureAllThreadsWriteLease,
  loadAllThreadsCheckpoint,
  saveAllThreadsFacts,
  saveAllThreadsLocation,
  scrubAllThreadsPlaintext,
  type AllThreadsFact,
} from './cacheStoreAllThreads';
import {
  captureCacheStoreWriteLease,
  deleteCacheStoreDb,
  resetCacheStoreForTesting,
  revokeCacheStoreWrites,
  revokeAllCacheStoreWrites,
  isCacheStoreWriteLeaseCurrent,
  subscribeCacheStoreRevocation,
} from './cacheStoreDb';
import { registerEncryptedRoomCheck } from './cacheStoreEncryptedRooms';
import {
  deleteRoomEventsFromCache,
  loadCachedThreadEvent,
  saveRoomEventsToCache,
  saveThreadEventsToCache,
} from './cacheStoreEvents';
import { CacheStoreMetaUnavailableError, readMetaRecord, updateMetaRecord } from './cacheStoreMeta';
import { buildMetaKey, buildRedactedRelationMetaKey } from './cacheStoreSchema';
import { reportCacheWriteError, resetCacheHealthForTesting } from '../cacheHealth';
import { loadCachedThreadSnapshot } from '../eventRepository';

vi.mock('./cacheStoreLegacyWipe', () => ({ performLegacyDbWipe: vi.fn(async () => undefined) }));

const SESSION = 'checkpoint-session';
const ORCHARD = '!orchard:example.org';
const GARDEN = '!garden:example.org';
const GATE = 'Invented gate plans';
const pointerFact = (id = '$gate', indexed = true): AllThreadsFact => ({
  id,
  indexed,
  activity: 50,
  rootTs: 10,
  replyCount: indexed ? 2 : 0,
  replyEdit: indexed ? { eventId: '$edit', ts: 50 } : undefined,
  unread: indexed,
});
const fact = (id = '$gate', indexed = true): AllThreadsFact => ({
  ...pointerFact(id, indexed),
  presentation: {
    involved: true,
    forUser: indexed,
    participants: [],
    people: [],
    title: { summaryText: GATE, isManual: false },
    preview: 'Paint the gate green',
  },
});
const save = (roomId: string, ...facts: AllThreadsFact[]) =>
  saveAllThreadsFacts(captureAllThreadsWriteLease(SESSION, roomId), facts);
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

  it('keeps only approved column IDs and numeric viewport fields', async () => {
    const position = {
      scrollTop: 0,
      anchors: [{ roomId: GARDEN, rootId: '$bench', offset: -8, hidden: GATE }],
      columns: {
        left: -72,
        panels: [
          { id: 'needsYou', top: 910, limit: 80, note: GATE },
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
      columns: { left: -72, panels: [{ id: 'needsYou', top: 910, limit: 80 }] },
    });
    expect(
      JSON.stringify(await readMetaRecord(SESSION, ALL_THREADS_LOCATION_ROOM, SCOPE))
    ).not.toContain(GATE);
  });

  it('distinguishes invalid identity and schema from unavailable storage', async () => {
    await updateMetaRecord(SESSION, ORCHARD, SCOPE, (_row, store) =>
      store.put({
        metaKey: buildMetaKey(ORCHARD, SCOPE),
        roomId: GARDEN,
        scope: SCOPE,
        allThreads: { v: 1, facts: [fact()] },
      })
    );
    expect((await load(ORCHARD)).facts.size).toBe(0);
    vi.stubGlobal('indexedDB', undefined);
    await expect(loadAllThreadsCheckpoint('no-idb', [ORCHARD])).rejects.toBeInstanceOf(
      CacheStoreMetaUnavailableError
    );
  });

  it('replaces one room without blanking its neighbours and fences clears and sign-out', async () => {
    await Promise.all([save(ORCHARD, fact()), save(GARDEN, fact('$bench', false))]);
    await save(ORCHARD, fact('$gate', false));
    expect((await load(ORCHARD, GARDEN)).facts.get(GARDEN)).toEqual([fact('$bench', false)]);
    const stale = captureAllThreadsWriteLease(SESSION, ORCHARD);
    const race = saveAllThreadsFacts(stale, [fact()]);
    await clearRoomCachedContent(SESSION, ORCHARD);
    await race;
    expect(await saveAllThreadsFacts(stale, [fact()])).toBe(false);
    expect((await load(ORCHARD)).facts.has(ORCHARD)).toBe(false);
    const other = captureAllThreadsWriteLease(SESSION, GARDEN);
    revokeCacheStoreWrites(SESSION);
    expect(await saveAllThreadsFacts(other, [fact()])).toBe(false);
  });

  it('finishes an encryption scrub after stop without reopening a deleted cache', async () => {
    await save(ORCHARD, fact());
    const scrub = scrubAllThreadsPlaintext(SESSION, ORCHARD);
    revokeCacheStoreWrites(SESSION);
    await scrub;
    const row = await readMetaRecord(SESSION, ORCHARD, SCOPE);
    expect.soft(row?.allThreads?.facts).toEqual([pointerFact()]);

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
    expect(await saveAllThreadsFacts(stale, [fact()])).toBe(false);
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
      limit: 20,
      maxPages: 1,
    });
    expect(snapshot?.events.map((event) => event.event_id)).toEqual(['$reply', '$edit']);
    await vi.waitFor(async () => {
      expect(await loadCachedThreadEvent(SESSION, ORCHARD, row.id, '$edit')).toBeUndefined();
    });
    expect(await loadCachedThreadEvent(SESSION, ORCHARD, row.id, '$reply')).toMatchObject(target);
    expect((await load(ORCHARD)).facts.get(ORCHARD)).toEqual([row]);
    await save(ORCHARD, { ...row, activity: 60 });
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
      expect(JSON.stringify(await readMetaRecord(SESSION, ORCHARD, SCOPE))).toContain(GATE);
      encrypted = true;
      expect((await load(ORCHARD)).facts.get(ORCHARD)).toEqual([pointerFact()]);
      await scrubAllThreadsPlaintext(SESSION, ORCHARD);
      const read = () => readMetaRecord(SESSION, ORCHARD, SCOPE);
      expect(JSON.stringify(await read())).not.toContain(GATE);
      const point = { eventId: '$approval', ts: 50 };
      const row = { ...fact('$branch'), unreadReply: { ...point, text: GATE } };
      await save(ORCHARD, row);
      expect((await read())?.allThreads?.facts).toEqual([
        { ...pointerFact('$branch'), unreadReply: point },
      ]);
      await deleteRoomEventsFromCache(SESSION, ORCHARD, ['$approval']);
      expect((await read())?.allThreads?.facts).toEqual([pointerFact('$branch')]);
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
    await updateMetaRecord(SESSION, ORCHARD, SCOPE, (_row, store) =>
      store.put({
        roomId: ORCHARD,
        scope: SCOPE,
        metaKey: buildMetaKey(ORCHARD, SCOPE),
        allThreads: { v: 2, facts: [null, fact()] },
      })
    );
    await save(GARDEN, fact('$bench', false));
    const { facts } = await load(ORCHARD, GARDEN);
    expect(facts.get(ORCHARD)).toEqual([pointerFact()]);
    expect(facts.get(GARDEN)).toEqual([fact('$bench', false)]);
    await scrubAllThreadsPlaintext(SESSION, ORCHARD);
    expect(JSON.stringify(await readMetaRecord(SESSION, ORCHARD, SCOPE))).not.toContain(GATE);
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
    store.put({
      metaKey: buildMetaKey(ORCHARD, SCOPE),
      roomId: ORCHARD,
      scope: SCOPE,
      allThreads: { v: 2, facts: [stale, valid] },
    });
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
  expect(await save(ORCHARD, stale, valid)).toBe(true);
  expect(get).not.toHaveBeenCalledWith(expect.stringContaining('__redactedRelation:'));
  expect(scans).toHaveBeenCalledTimes(3);
  expect((await readMetaRecord(SESSION, ORCHARD, SCOPE))?.allThreads?.facts).toEqual(
    (await load(ORCHARD)).facts.get(ORCHARD)
  );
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
