import 'fake-indexeddb/auto';
import { filterRecallObservations } from './__tests__/recallObservations';
import { createClient, KnownMembership, MatrixEvent, Room } from 'matrix-js-sdk';
import { expect, it, vi } from 'vitest';
import { reportCacheWriteError, resetCacheHealthForTesting } from '../cacheHealth';
import { persistRoomChunkWithPreferLive } from '../eventRepository';
import {
  captureCacheStoreWriteLease,
  openCacheStore,
  readRoomTextBytes,
  readSessionTotalCachedBytes,
  resetCacheStoreForTesting,
} from './cacheStoreDb';
import {
  readMetaRecord,
  readRoomOfflineProgress,
  updateRoomOfflineProgress,
} from './cacheStoreMeta';
import { readRecallVectorBlock, recallRawEvidence, writeRecallVectors } from '../recallRepository';
import { purgeRecallVectors } from './cacheStoreRecall';
import { __setCacheStoreByteBudgetForTests } from './cacheStoreSchema';
import {
  bindRecallAccess,
  captureRecallObservation,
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

it.each([true, false])('binds only unchanged membership IDs (same event: %s)', async (same) => {
  const sessionId = `recall-access-redelivered-${same}`;
  const { mx, room } = joined('$join', 1);
  const grant = await bindRecallAccess(sessionId, mx, room);
  expect(typeof grant).toBe('string');
  const { event } = room.getMember(reader)!.events.member!;
  const binding = bindRecallAccess(sessionId, mx, room);
  const next = new MatrixEvent(
    same ? { ...event } : { ...event, event_id: '$rejoin', origin_server_ts: 2 }
  );
  room.currentState.setStateEvents([next]);
  expect(room.getMember(reader)?.events.member).toBe(next);
  expect(await binding).toBe(same ? grant : null);
});

it('records sync receipts captured before the same membership is redelivered', async () => {
  const sessionId = 'recall-access-redelivered-sync';
  const { mx, room } = joined('$join', 1);
  const observed = await captureRecallObservation(sessionId, mx, room);
  const { event } = room.getMember(reader)!.events.member!;
  room.currentState.setStateEvents([new MatrixEvent({ ...event })]);
  await recordRecallSync(sessionId, roomId, observed.forEvents([message('$seen')]));
  expect(await filterRecallObservations(sessionId, roomId, observed.generation, ['$seen'])).toEqual(
    new Set(['$seen'])
  );
});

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
  const observed = await captureRecallObservation(sessionId, original.mx, original.room);
  await recordRecallSync(sessionId, roomId, observed.forEvents([message('$old')]));
  expect(await filterRecallObservations(sessionId, roomId, observed.generation, ['$old'])).toEqual(
    new Set(['$old'])
  );
  const newer = joined('$new-join', 2);
  const generation = await bindRecallAccess(sessionId, newer.mx, newer.room);
  expect(typeof generation).toBe('string');
  expect(await readMetaRecord(sessionId, roomId, '__recall_access|$old')).toBeUndefined();
  expect(await readSessionTotalCachedBytes(sessionId)).toBe(0);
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

it('charges wire receipts while search is off without counting them as downloaded text', async () => {
  const sessionId = 'recall-access-receipt-budget';
  const initial = joined('$join', 1);
  const observed = await captureRecallObservation(sessionId, initial.mx, initial.room);
  const edit = {
    ...message('$edit'),
    content: {
      msgtype: 'm.text',
      body: '* Revised prose',
      'm.new_content': { msgtype: 'm.text', body: 'Revised prose' },
      'm.relates_to': { rel_type: 'm.replace', event_id: '$seen' },
    },
  };
  const raw = { ...message('$seen'), unsigned: { 'm.relations': { 'm.replace': edit } } };
  await recordRecallSync(sessionId, roomId, observed.forEvents([raw]));
  const syncBytes = await readSessionTotalCachedBytes(sessionId);
  expect(syncBytes).toBeGreaterThan(0);
  expect(await readRoomTextBytes(sessionId, roomId)).toBe(0);
  await recordRecallSync(sessionId, roomId, observed.forEvents([raw]));
  expect(await readSessionTotalCachedBytes(sessionId)).toBe(syncBytes);

  const page = message('$page');
  await persistRoomChunkWithPreferLive({
    sessionId,
    ...initial,
    chunk: [raw, page],
    recallObservation: observed.forEvents([raw, page]),
  });
  resetCacheStoreForTesting();
  const reopened = joined('$join', 1);
  const generation = await bindRecallAccess(sessionId, reopened.mx, reopened.room);
  const ids = ['$seen', '$edit', '$page'];
  expect(await filterRecallObservations(sessionId, roomId, generation, ids)).toEqual(new Set(ids));

  const text = await readRoomTextBytes(sessionId, roomId);
  const withReceipts = await readSessionTotalCachedBytes(sessionId);
  expect(text).toBeGreaterThan(0);
  expect(withReceipts - text).toBeGreaterThan(syncBytes);
  expect(
    await writeRecallVectors(
      sessionId,
      roomId,
      captureCacheStoreWriteLease(sessionId, roomId),
      new Map([[page.event_id, recallRawEvidence(page)!]]),
      [
        {
          roomId,
          key: 'slice',
          signature: 'test',
          revision: '1',
          sourceIds: [page.event_id],
          scale: 1,
          vector: Int8Array.of(1),
        },
      ],
      () => true
    )
  ).toBe(true);
  expect(await readSessionTotalCachedBytes(sessionId)).toBeGreaterThan(withReceipts);
  expect(await readRoomTextBytes(sessionId, roomId)).toBe(text);
  await purgeRecallVectors(sessionId);
  expect(await readSessionTotalCachedBytes(sessionId)).toBe(withReceipts);
  expect(await filterRecallObservations(sessionId, roomId, generation, ids)).toEqual(new Set(ids));

  await revokeRecallAccess(sessionId, roomId);
  expect(await readSessionTotalCachedBytes(sessionId)).toBe(text);
  expect(await readMetaRecord(sessionId, roomId, '__recall_access|$edit')).toBeUndefined();
  await recordRecallSync(sessionId, roomId, observed.forEvents([raw]));
  expect(await readSessionTotalCachedBytes(sessionId)).toBe(text);
});

it('evicts a receipt-only room when its wire receipts exceed the existing budget', async () => {
  const sessionId = 'recall-access-receipt-eviction';
  const { mx, room } = joined('$join', 1);
  const observed = await captureRecallObservation(sessionId, mx, room);
  __setCacheStoreByteBudgetForTests(1);
  try {
    await recordRecallSync(sessionId, roomId, observed.forEvents([message('$seen')]));
    await vi.waitFor(async () => {
      expect(
        await filterRecallObservations(sessionId, roomId, observed.generation, ['$seen'])
      ).toEqual(new Set());
      expect(await readSessionTotalCachedBytes(sessionId)).toBe(0);
    });
  } finally {
    __setCacheStoreByteBudgetForTests(undefined);
  }
});

it('keeps authorized reads and revocation working without writing new recall data in read-only cache', async () => {
  const sessionId = 'recall-read-only';
  const initial = joined('$join', 1);
  const observed = await captureRecallObservation(sessionId, initial.mx, initial.room);
  const page = message('$page');
  await persistRoomChunkWithPreferLive({
    sessionId,
    ...initial,
    chunk: [page],
    recallObservation: observed.forEvents([page]),
  });
  const writeVector = (key: string) =>
    writeRecallVectors(
      sessionId,
      roomId,
      captureCacheStoreWriteLease(sessionId, roomId),
      new Map([[page.event_id, recallRawEvidence(page)!]]),
      [
        {
          roomId,
          key,
          signature: 'test',
          revision: '1',
          sourceIds: [page.event_id],
          scale: 1,
          vector: Int8Array.of(1),
        },
      ],
      () => true
    );
  expect(await writeVector('existing')).toBe(true);
  const db = await openCacheStore(sessionId);
  const transactions = vi.spyOn(db!, 'transaction');
  reportCacheWriteError('test', new DOMException('Full', 'QuotaExceededError'));
  try {
    expect(await bindRecallAccess(sessionId, initial.mx, initial.room)).toBe(observed.generation);
    const rejoin = joined('$next-join', 2);
    expect.soft(await bindRecallAccess(sessionId, rejoin.mx, rejoin.room)).toBeNull();
    await recordRecallSync(sessionId, roomId, observed.forEvents([message('$skipped')]));
    expect.soft(await writeVector('skipped')).toBe(false);
    expect.soft(transactions.mock.calls.filter(([, mode]) => mode === 'readwrite')).toEqual([]);
    expect
      .soft(
        await filterRecallObservations(sessionId, roomId, observed.generation, [
          '$page',
          '$skipped',
        ])
      )
      .toEqual(new Set(['$page']));
    await revokeRecallAccess(sessionId, roomId);
    expect(await readMetaRecord(sessionId, roomId, '__recall_access|$page')).toBeUndefined();
    expect((await readRecallVectorBlock(sessionId, [[roomId, 'existing']])).rows).toEqual([]);
    expect(await bindRecallAccess(sessionId, initial.mx, initial.room)).toBeNull();
  } finally {
    transactions.mockRestore();
    resetCacheHealthForTesting();
  }
});
