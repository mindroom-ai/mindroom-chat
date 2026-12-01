import 'fake-indexeddb/auto';
import type { IEvent } from 'matrix-js-sdk';
import { afterEach, expect, it, vi } from 'vitest';
import { deleteCacheStoreDb, saveRoomEventsToCache, saveThreadEventsToCache } from '..';
import { loadCachedStandaloneRootsForRoom } from '../cacheStoreEvents';
import { clearRoomTailDiscontinuity, markRoomTailDiscontinuity } from '../cacheStoreDiscontinuity';
import { updateRoomOfflineProgress } from '../cacheStoreMeta';

const sessionId = 'standalone-cache-test';
const roomId = '!room:example.org';
const message = (id: string, ts: number): IEvent => ({
  event_id: id,
  origin_server_ts: ts,
  room_id: roomId,
  sender: '@writer:example.org',
  type: 'm.room.message',
  unsigned: {},
  content: { msgtype: 'm.text', body: 'Sample question' },
});

afterEach(async () => {
  await deleteCacheStoreDb(sessionId);
});

it('scans bounded room-scope chunks, with durable progress independent of room pagination', async () => {
  const options = { sessionId, roomId };
  const states = Array.from({ length: 260 }, (_, index) => ({
    ...message(`$state${index}`, 10 + index),
    type: 'com.mindroom.thread.tags',
    state_key: '$old',
  }));
  const related = (type: string, id: string, ts: number) => ({
    ...message(id, ts),
    content: { 'm.relates_to': { rel_type: type, event_id: '$old' } },
  });
  await saveRoomEventsToCache(
    sessionId,
    roomId,
    [
      { ...message('$old', 1), room_id: undefined },
      ...states,
      related('m.replace', '$edit', 271),
      related('m.thread', '$legacy-reply', 272),
      {
        ...message('$redacted', 273),
        unsigned: { redacted_because: { ...message('$redaction', 277), type: 'm.room.redaction' } },
      },
      { ...message('$thread', 274), unsigned: { 'm.relations': { 'm.thread': { count: 1 } } } },
      { ...message('$foreign', 275), room_id: '!other:example.org' },
      message('~local-echo', 276),
      message('$new', 280),
    ],
    'cached-edge'
  );
  // These intentionally look like roots to prove the reader never consults the thread scope.
  await saveThreadEventsToCache(sessionId, roomId, '$thread', [message('$thread-scoped', 281)]);
  await markRoomTailDiscontinuity(sessionId, roomId, { markedAt: 10, overlapEventIds: ['$new'] });
  await updateRoomOfflineProgress(sessionId, roomId, { exhausted: true });
  const first = await loadCachedStandaloneRootsForRoom({ ...options, maxRoots: 1 });
  expect(first!.events.map((event) => event.event_id)).toEqual(['$new']);
  expect(first).toMatchObject({
    hasGap: true,
    offline: { exhausted: true },
    nextBefore: { eventId: '$new' },
  });
  const rest = await loadCachedStandaloneRootsForRoom({ ...options, before: first!.nextBefore });
  expect(rest!.events.map((event) => event.event_id)).toEqual(['$old']);
  expect(rest?.nextBefore).toBeUndefined();
  await clearRoomTailDiscontinuity(sessionId, roomId);
  await saveRoomEventsToCache(
    sessionId,
    roomId,
    [{ ...message('$create', 0), type: 'm.room.create', state_key: '' }],
    null
  );
  expect(await loadCachedStandaloneRootsForRoom(options)).toMatchObject({
    hasGap: false,
    offline: { exhausted: true },
    nextBefore: undefined,
  });
});

it('stops between cache transactions on abort without returning a partial cursor', async () => {
  const rows = Array.from({ length: 129 }, (_, i) => message(`$root${i}`, i + 1));
  await saveRoomEventsToCache(sessionId, roomId, rows);
  const controller = new AbortController();
  const original = IDBDatabase.prototype.transaction;
  const transactions = vi.spyOn(IDBDatabase.prototype, 'transaction').mockImplementation(function (
    this: IDBDatabase,
    ...args
  ) {
    const tx = original.apply(this, args);
    tx.addEventListener('complete', () => controller.abort());
    return tx;
  });
  try {
    expect(
      await loadCachedStandaloneRootsForRoom({ sessionId, roomId, signal: controller.signal })
    ).toBeUndefined();
    expect(transactions).toHaveBeenCalledTimes(1);
  } finally {
    transactions.mockRestore();
  }
  const result = await loadCachedStandaloneRootsForRoom({ sessionId, roomId });
  expect(result?.events).toHaveLength(rows.length);
  expect(result?.nextBefore).toBeUndefined();
});
