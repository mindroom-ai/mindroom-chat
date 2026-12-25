import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import { createClient, Room, type IEvent } from 'matrix-js-sdk';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createSessionId } from '../../matrix/session/sessions';
import {
  getThreadSummaryStateSnapshot,
  subscribeToThreadSummaryState,
} from '../threads/threadSummaryState';
import { resetCacheHealthForTesting } from './cacheHealth';
import * as cacheDb from './db';
import { OFFLINE_SCOPE } from './db/cacheStoreMeta';
import { persistRoomChunkWithPreferLive } from './eventRepository';
import * as openSeeds from './threadOpenSeedCache';

beforeEach(() => {
  globalThis.indexedDB = new IDBFactory();
  cacheDb.resetCacheStoreForTesting();
  resetCacheHealthForTesting();
});

afterEach(() => {
  cacheDb.resetCacheStoreForTesting();
  resetCacheHealthForTesting();
  vi.restoreAllMocks();
});

const fixture = () => {
  const mx = createClient({ baseUrl: 'https://example.org', userId: '@alice:example.org' });
  const roomId = '!summary-batch:example.org';
  const room = new Room(roomId, mx, mx.getSafeUserId());
  const sessionId = createSessionId(mx.getHomeserverUrl(), mx.getSafeUserId());
  const message = (eventId: string, content: Record<string, unknown>): Partial<IEvent> => ({
    event_id: eventId,
    room_id: roomId,
    origin_server_ts: 2,
    sender: '@alice:example.org',
    type: 'm.room.message',
    content,
  });
  const notice = (id: string, rootId: string, summary: string) =>
    message(id, {
      msgtype: 'm.notice',
      body: summary,
      'io.mindroom.thread_summary': { summary },
      'm.relates_to': { rel_type: 'm.thread', event_id: rootId },
    });
  return { mx, roomId, room, sessionId, message, notice };
};

it('does not stamp and store a foreign event from a room chunk', async () => {
  const { mx, room, roomId, sessionId, message } = fixture();
  const local = message('$local', { msgtype: 'm.text', body: 'Local' });
  const foreign = { ...local, event_id: '$foreign', room_id: '!foreign:example.org' };
  await persistRoomChunkWithPreferLive({ mx, sessionId, room, chunk: [local, foreign] });
  const rows = await cacheDb.loadCachedEventsAcrossRoomScopes(
    sessionId,
    roomId,
    ['$local', '$foreign'],
    'interactive'
  );
  expect([...rows.keys()]).toEqual(['$local']);
});

it('verifies and publishes the committed summary notices of multiple threads in one batch', async () => {
  const { mx, roomId, room, sessionId, message, notice } = fixture();
  const notify = vi.fn();
  const unsubscribe = subscribeToThreadSummaryState(sessionId, roomId, notify);
  const load = vi.spyOn(cacheDb, 'loadCachedEventsAcrossRoomScopes');
  const save = vi.spyOn(cacheDb, 'saveCachedThreadSummaries');
  const getSeed = vi.spyOn(openSeeds, 'getThreadOpenSeedSnapshot');
  const saveSeed = vi.spyOn(openSeeds, 'saveThreadOpenSeedSnapshot');
  try {
    const redacted = notice('$redacted', '$root-b', 'Must not surface');
    await persistRoomChunkWithPreferLive({
      mx,
      sessionId,
      room,
      chunk: [
        {
          ...message('$redaction', {}),
          type: 'm.room.redaction',
          redacts: redacted.event_id,
        },
        message('$plain-reply', {
          msgtype: 'm.text',
          body: 'Not a title',
          'm.relates_to': { rel_type: 'm.thread', event_id: '$root-a' },
        }),
      ],
    });
    expect(load).not.toHaveBeenCalledWith(sessionId, roomId, [], 'background');
    const rootA = {
      ...message('$root-a', { msgtype: 'm.text', body: 'Root' }),
      origin_server_ts: 1,
    };
    const rootB = message('$root-b', { msgtype: 'm.text', body: 'Root' });
    const commit = vi.spyOn(cacheDb, 'saveRoomChunkToCacheCommitted');
    const saved = await persistRoomChunkWithPreferLive({
      mx,
      sessionId,
      room,
      beforeTokenForEarliest: 'before-roots',
      chunk: [
        rootA,
        rootB,
        notice('$a', '$root-a', 'First title'),
        notice('$b', '$root-b', 'Second title'),
        redacted,
      ],
    });
    expect(commit).toHaveBeenCalledOnce();
    expect(saved?.write).toBe(commit.mock.results[0]?.value);
    await vi.waitFor(() => expect(save).toHaveBeenCalledOnce());
    const verified = load.mock.calls.filter(
      ([, , ids]) => ids.includes('$a') || ids.includes('$b')
    );
    expect(verified).toHaveLength(1);
    expect(verified[0]?.[2]).toEqual(expect.arrayContaining(['$a', '$b']));
    expect(save).toHaveBeenCalledWith(
      sessionId,
      roomId,
      new Map([
        ['$root-a', expect.objectContaining({ eventId: '$a', summaryText: 'First title' })],
        ['$root-b', expect.objectContaining({ eventId: '$b', summaryText: 'Second title' })],
      ])
    );
    expect(notify).toHaveBeenCalledOnce();
    expect(getSeed).not.toHaveBeenCalled();
    expect(saveSeed).not.toHaveBeenCalled();
    expect(await cacheDb.loadCachedRoomPaginationToken(sessionId, roomId, '$root-a')).toBe(
      'before-roots'
    );
  } finally {
    unsubscribe();
  }
});

it('does not verify or publish a title when the chunk transaction rolls back', async () => {
  const { mx, roomId, room, sessionId, notice } = fixture();
  const title = notice('$notice', '$root', 'Not committed as a title');
  // A previous write can already hold the notice without having published its title.
  await cacheDb.saveThreadEventsToCacheCommitted(sessionId, roomId, '$root', [title]);
  const load = vi.spyOn(cacheDb, 'loadCachedEventsAcrossRoomScopes');
  const published = vi.spyOn(cacheDb, 'saveCachedThreadSummaries').mock.calls;
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  const put = IDBObjectStore.prototype.put;
  vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (
    this: IDBObjectStore,
    value: unknown,
    key
  ) {
    const request = put.call(this, value, key);
    if (this.name === cacheDb.META_STORE && (value as { scope?: string }).scope === OFFLINE_SCOPE)
      request.addEventListener('success', () => this.transaction.abort());
    return request;
  });

  await expect(
    persistRoomChunkWithPreferLive({
      mx,
      sessionId,
      room,
      chunk: [title],
      offlineProgressPatch: () => ({ opened: true }),
    })
  ).rejects.toThrow('cache chunk did not commit');
  expect(getThreadSummaryStateSnapshot(sessionId, roomId).size).toBe(0);
  expect(published).toHaveLength(0);
  expect(load.mock.calls.flatMap(([, , ids]) => ids)).not.toContain('$notice');
});
