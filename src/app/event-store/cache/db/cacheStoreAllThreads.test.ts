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
  resetCacheStoreForTesting,
  revokeCacheStoreWrites,
} from './cacheStoreDb';
import { registerEncryptedRoomCheck } from './cacheStoreEncryptedRooms';
import { deleteRoomEventsFromCache, saveRoomEventsToCache } from './cacheStoreEvents';
import { readMetaRecord, updateMetaRecord } from './cacheStoreMeta';
import { buildMetaKey } from './cacheStoreSchema';
import { reportCacheWriteError, resetCacheHealthForTesting } from '../cacheHealth';

vi.mock('./cacheStoreLegacyWipe', () => ({ performLegacyDbWipe: vi.fn(async () => undefined) }));

const SESSION = 'checkpoint-session';
const ORCHARD = '!orchard:example.org';
const GARDEN = '!garden:example.org';
const GATE = 'Invented gate plans';
const fact = (id = '$gate', indexed = true): AllThreadsFact => ({
  id,
  indexed,
  activity: 50,
  presentation: {
    rootTs: 10,
    replyCount: indexed ? 2 : 0,
    messageCount: indexed ? 2 : 0,
    unread: indexed,
    involved: true,
    forUser: indexed,
    participants: [],
    people: [],
    repliers: [],
    title: { summaryText: GATE, isManual: false },
    preview: 'Paint the gate green',
    replyEdit: indexed ? { eventId: '$edit', ts: 50 } : undefined,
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
    await saveAllThreadsLocation(
      captureCacheStoreWriteLease(SESSION, ALL_THREADS_LOCATION_ROOM),
      location
    );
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

  it('ignores incompatible identity and schema, and falls back with no storage', async () => {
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
    expect((await loadAllThreadsCheckpoint('no-idb', [ORCHARD])).facts.size).toBe(0);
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

  it('removes facts whose root, reply or edit incurred a cache redaction or removal', async () => {
    await save(ORCHARD, fact(), fact('$bench', false), fact('$path', false));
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
    await deleteRoomEventsFromCache(SESSION, ORCHARD, ['$bench']);
    expect((await load(ORCHARD)).facts.get(ORCHARD)?.map(({ id }) => id)).toEqual(['$path']);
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
      expect((await load(ORCHARD)).facts.get(ORCHARD)).toEqual([
        { id: '$gate', indexed: true, activity: 50 },
      ]);
      await scrubAllThreadsPlaintext(SESSION, ORCHARD);
      const read = () => readMetaRecord(SESSION, ORCHARD, SCOPE);
      expect(JSON.stringify(await read())).not.toContain(GATE);
      await save(ORCHARD, fact('$branch'));
      expect((await read())?.allThreads?.facts).toEqual([
        { id: '$branch', indexed: true, activity: 50 },
      ]);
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
    expect(facts.get(ORCHARD)).toEqual([{ id: '$gate', indexed: true, activity: 50 }]);
    expect(facts.get(GARDEN)).toEqual([fact('$bench', false)]);
    await scrubAllThreadsPlaintext(SESSION, ORCHARD);
    expect(JSON.stringify(await readMetaRecord(SESSION, ORCHARD, SCOPE))).not.toContain(GATE);
  } finally {
    stop();
  }
});
