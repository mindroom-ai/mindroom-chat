import 'fake-indexeddb/auto';
import { createClient, KnownMembership, MatrixEvent, Room } from 'matrix-js-sdk';
import { expect, it, vi } from 'vitest';
import { persistRoomChunkWithPreferLive } from '../eventRepository';
import { resetCacheStoreForTesting } from './cacheStoreDb';
import { readRoomOfflineProgress, updateRoomOfflineProgress } from './cacheStoreMeta';
import {
  bindRecallAccess,
  captureRecallObservation,
  filterRecallObservations,
  revokeRecallAccess,
  recordRecallSync,
  readRecallVerification,
} from './cacheStoreRecallAccess';

const roomId = '!room:example.test';
const reader = '@reader:example.test';
const sender = '@writer:example.test';
const message = (id: string) => ({
  event_id: id,
  room_id: roomId,
  sender,
  type: 'm.room.message',
  content: { msgtype: 'm.text', body: 'Previously downloaded prose' },
  origin_server_ts: 1,
});
const joined = (eventId: string, ts: number) => {
  const mx = createClient({ baseUrl: 'https://example.test', userId: reader });
  const room = new Room(roomId, mx, reader);
  room.currentState.setStateEvents([
    new MatrixEvent({
      type: 'm.room.member',
      room_id: roomId,
      sender: reader,
      state_key: reader,
      event_id: eventId,
      origin_server_ts: ts,
      content: { membership: 'join' },
    }),
  ]);
  room.updateMyMembership(KnownMembership.Join);
  vi.spyOn(mx, 'getRoom').mockReturnValue(room);
  return { mx, room };
};

it('preserves local rows but does not treat rewrites or reload as new viewer evidence', async () => {
  const sessionId = 'recall-access-join';
  const initial = joined('$first-join', 1);
  const old = message('$old');
  const visible = message('$visible');
  const ids = [old.event_id, visible.event_id];
  await persistRoomChunkWithPreferLive({ sessionId, ...initial, chunk: [old, visible] });
  expect(typeof (await bindRecallAccess(sessionId, initial.mx, initial.room))).toBe('string');
  await updateRoomOfflineProgress(sessionId, roomId, { nextToken: 'old', exhausted: true });
  const stalePage = await captureRecallObservation(sessionId, initial.mx, initial.room);
  initial.room.updateMyMembership(KnownMembership.Leave);
  await revokeRecallAccess(sessionId, roomId);
  expect(await readRoomOfflineProgress(sessionId, roomId)).toMatchObject({
    nextToken: 'old',
    exhausted: true,
  });

  const rejoined = joined('$second-join', 2);
  const generation = await bindRecallAccess(sessionId, rejoined.mx, rejoined.room);
  expect(typeof generation).toBe('string');
  await persistRoomChunkWithPreferLive({ sessionId, ...rejoined, chunk: [old, visible] });
  await recordRecallSync(sessionId, roomId, stalePage.forEvents([old]));
  expect(await filterRecallObservations(sessionId, roomId, generation, ids)).toEqual(new Set());
  const authenticatedPage = await captureRecallObservation(sessionId, rejoined.mx, rejoined.room);
  await recordRecallSync(sessionId, roomId, authenticatedPage.forEvents([visible]));

  resetCacheStoreForTesting();
  const reopened = joined('$second-join', 2);
  const afterReload = await bindRecallAccess(sessionId, reopened.mx, reopened.room);
  expect(afterReload).toBe(generation);
  expect(await filterRecallObservations(sessionId, roomId, afterReload, ids)).toEqual(
    new Set([visible.event_id])
  );
  expect(await bindRecallAccess(sessionId, initial.mx, initial.room)).toBeNull();
});

it('requires fresh evidence when a device was offline for the membership change', async () => {
  const sessionId = 'recall-access-offline';
  const original = joined('$first-join', 1);
  await bindRecallAccess(sessionId, original.mx, original.room);
  const newer = joined('$new-join', 2);
  const generation = await bindRecallAccess(sessionId, newer.mx, newer.room);
  expect(typeof generation).toBe('string');
  expect(await filterRecallObservations(sessionId, roomId, generation, ['$old'])).toEqual(
    new Set()
  );
  expect(await bindRecallAccess(sessionId, original.mx, original.room)).toBeNull();
});

it('does not grant a first-seen membership access to retained legacy history', async () => {
  const sessionId = 'recall-access-legacy';
  const { mx, room } = joined('$current-join', 2);
  const old = message('$old');
  const visible = message('$visible');
  // A pre-upgrade download can keep its rows and its checkpoint after a leave.
  await persistRoomChunkWithPreferLive({ sessionId, mx, room, chunk: [old, visible] });
  await updateRoomOfflineProgress(sessionId, roomId, { exhausted: true });
  const generation = await bindRecallAccess(sessionId, mx, room);
  expect(await filterRecallObservations(sessionId, roomId, generation, [old.event_id])).toEqual(
    new Set()
  );
  expect(await readRoomOfflineProgress(sessionId, roomId)).toMatchObject({ exhausted: true });
  expect(await readRecallVerification(sessionId, roomId, generation)).toEqual({});
  const observed = await captureRecallObservation(sessionId, mx, room);
  await recordRecallSync(sessionId, roomId, observed.forEvents([visible]));

  resetCacheStoreForTesting();
  const reopened = joined('$current-join', 2);
  const afterReload = await bindRecallAccess(sessionId, reopened.mx, reopened.room);
  expect(afterReload).toBe(generation);
  expect(
    await filterRecallObservations(sessionId, roomId, afterReload, [old.event_id, visible.event_id])
  ).toEqual(new Set([visible.event_id]));
});

it('keeps the completed offline download intact when a legacy room first gets a grant', async () => {
  const sessionId = 'recall-access-legacy-complete';
  const { mx, room } = joined('$existing', 2);
  const saved = { nextToken: null, exhausted: true, savedEvents: 250, recentTokens: [] };
  await updateRoomOfflineProgress(sessionId, roomId, saved);
  await bindRecallAccess(sessionId, mx, room);
  expect(await readRoomOfflineProgress(sessionId, roomId)).toEqual(saved);
});
