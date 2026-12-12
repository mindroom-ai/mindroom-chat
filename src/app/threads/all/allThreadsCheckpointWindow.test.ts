import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import { createClient, MatrixEvent, Room, type IEvent } from 'matrix-js-sdk';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { resetCacheStoreForTesting } from '../../event-store/cache/db/cacheStoreDb';
import { saveRoomEventsToCache } from '../../event-store/cache/db/cacheStoreEvents';
import { getCrossRoomThreadIndexKey } from '../cross-room/crossRoomThreadIndex';
import { readCheckpointWindow } from './allThreadsCheckpointWindow';

vi.mock('../../event-store/cache/db/cacheStoreLegacyWipe', () => ({
  performLegacyDbWipe: vi.fn(async () => undefined),
}));

const SESSION = 'orchard-session';
const ROOM = '!orchard:example.org';
const ME = '@tester:example.org';
const message = (
  id: string,
  body: string,
  relation?: Record<string, unknown>
): Partial<IEvent> => ({
  room_id: ROOM,
  event_id: id,
  sender: '@grower:example.org',
  origin_server_ts: 100,
  type: 'm.room.message',
  content: { msgtype: 'm.text', body, 'm.relates_to': relation },
});
const open = () => {
  const mx = createClient({ baseUrl: 'https://example.org', userId: ME });
  const room = new Room(ROOM, mx, ME);
  const read = () =>
    readCheckpointWindow(
      mx,
      SESSION,
      new Map([[ROOM, room]]),
      [{ roomId: ROOM, rootId: '$bench', offset: -8 }],
      new Map([
        [
          ROOM,
          new Map([['$bench', { id: '$bench', indexed: false, activity: 100, replyId: '$reply' }]]),
        ],
      ])
    );
  return { room, read };
};

beforeEach(() => vi.stubGlobal('indexedDB', new IDBFactory()));
afterEach(() => {
  resetCacheStoreForTesting();
  vi.unstubAllGlobals();
});

it('reads only viewport roots and related previews, without changing the SDK room', async () => {
  const { room, read } = open();
  await saveRoomEventsToCache(SESSION, ROOM, [
    message('$bench', 'Check the potting bench'),
    message('$reply', 'Set aside the lavender', { rel_type: 'm.thread', event_id: '$bench' }),
    message('$shed', 'Sort the garden shed'),
  ]);
  const roots = await read();
  expect([...roots.keys()]).toEqual([getCrossRoomThreadIndexKey(ROOM, '$bench')]);
  const events = [...roots.values()][0];
  expect(events?.root?.getContent().body).toBe('Check the potting bench');
  expect(events?.reply?.getContent().body).toBe('Set aside the lavender');
  expect(room.getThreads()).toEqual([]);
  expect(room.getLiveTimeline().getEvents()).toEqual([]);
});

it('never uses an old plaintext event for an encrypted viewport', async () => {
  const { room, read } = open();
  await saveRoomEventsToCache(SESSION, ROOM, [message('$bench', 'Old potting bench note')]);
  room.currentState.setStateEvents([
    new MatrixEvent({
      room_id: ROOM,
      event_id: '$encryption',
      sender: ME,
      origin_server_ts: 200,
      type: 'm.room.encryption',
      state_key: '',
      content: { algorithm: 'm.megolm.v1.aes-sha2' },
    }),
  ]);
  expect((await read()).size).toBe(0);
});
