import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import {
  createClient,
  EventStatus,
  FeatureSupport,
  MatrixEvent,
  Room,
  Thread,
  type IEvent,
} from 'matrix-js-sdk';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createSessionId } from '../../matrix/session/sessions';
import { resetCacheHealthForTesting } from './cacheHealth';
import {
  EVENTS_STORE,
  loadCachedRoomEvent,
  loadCachedRoomPaginationToken,
  loadLatestCachedThreadEvents,
  loadLatestCachedThreadEventsBatch,
  openCacheStore,
  resetCacheStoreForTesting,
  saveRoomEventsToCacheCommitted,
} from './db';
import { readRoomOfflineProgress } from './db/cacheStoreMeta';
import { createPreferLiveEventMapper, persistRoomChunkWithPreferLive } from './eventRepository';

const roomId = '!relation-repair:test';
const userId = '@alice:test';
const raw = (
  id: string,
  content: IEvent['content'] = { msgtype: 'm.text', body: id }
): Partial<IEvent> => ({
  event_id: id,
  room_id: roomId,
  sender: userId,
  origin_server_ts: 1,
  type: 'm.room.message',
  content,
});
const fixture = () => {
  const mx = createClient({ baseUrl: 'https://matrix.test', userId });
  const room = new Room(roomId, mx, userId);
  mx.getRoom = (id) => (id === roomId ? room : null);
  const sessionId = createSessionId(mx.getHomeserverUrl(), userId);
  const persist = (chunk: Partial<IEvent>[]) =>
    persistRoomChunkWithPreferLive({ mx, room, sessionId, chunk });
  return { mx, room, sessionId, persist };
};
beforeEach(() => {
  globalThis.indexedDB = new IDBFactory();
  resetCacheStoreForTesting();
  resetCacheHealthForTesting();
});
afterEach(() => {
  resetCacheStoreForTesting();
  vi.restoreAllMocks();
});

it('does not track ordinary reply links as unresolved mutation work', async () => {
  const { sessionId, persist } = fixture();
  await persist([
    raw('$reply', {
      msgtype: 'm.text',
      body: 'reply',
      'm.relates_to': { 'm.in_reply_to': { event_id: '$absent' } },
    }),
  ]);
  const progress = await readRoomOfflineProgress(sessionId, roomId);
  expect(progress.unresolvedRelations).toEqual({});
});

it('does not rewrite or rescan unrelated unresolved redactions on a live message', async () => {
  const { persist } = fixture();
  await persist([{ ...raw('$unknown-redaction'), type: 'm.room.redaction', redacts: '$absent' }]);
  const puts = vi.spyOn(IDBObjectStore.prototype, 'put');
  const cursors = vi.spyOn(IDBIndex.prototype, 'openCursor');
  const result = await persist([raw('$fresh')]);
  const written = puts.mock.calls
    .map(([record]) => (record as { eventId?: string }).eventId)
    .filter(Boolean);
  expect(written).toEqual(['$fresh']);
  expect(result!.events.map((event) => event.getId())).toEqual(['$fresh']);
  expect(cursors.mock.calls).toHaveLength(0);
});

it('repairs an earlier edit as soon as its missing target arrives', async () => {
  const { sessionId, persist } = fixture();
  await persist([
    raw('$edit', {
      msgtype: 'm.text',
      body: 'edit',
      'm.new_content': { msgtype: 'm.text', body: 'latest' },
      'm.relates_to': { rel_type: 'm.replace', event_id: '$target' },
    }),
  ]);
  const saved = await persist([raw('$target')]);
  expect(saved!.events.find((event) => event.getId() === '$target')?.getContent().body).toBe(
    'latest'
  );
  expect(
    (await loadCachedRoomEvent(sessionId, roomId, '$target'))?.unsigned?.['m.relations']?.[
      'm.replace'
    ]?.event_id
  ).toBe('$edit');
});

it('applies an earlier redaction when its detached target arrives', async () => {
  const { room, sessionId, persist } = fixture();
  const version = room.redactionVersion;
  await persist([{ ...raw('$redaction'), type: 'm.room.redaction', redacts: '$target' }]);
  const saved = await persist([raw('$target')]);
  expect(saved!.events.find((event) => event.getId() === '$target')?.isRedacted()).toBe(true);
  expect((await loadCachedRoomEvent(sessionId, roomId, '$target'))?.content).not.toHaveProperty(
    'body'
  );
  expect(room.redactionVersion).toBe(version);
});

it('advances the live room revision when history repair redacts a placed message', async () => {
  const { room, persist } = fixture();
  const target = new MatrixEvent(raw('$target'));
  await room.addLiveEvents([target], { addToState: false });
  const version = room.redactionVersion;

  await persist([{ ...raw('$redaction'), type: 'm.room.redaction', redacts: '$target' }]);

  expect(room.findEventById('$target')).toBe(target);
  expect(target.isRedacted()).toBe(true);
  expect(room.redactionVersion).toBe(version + 1);
});

it('advances the thread bundle version when history repair prunes a live root’s reply preview', async () => {
  const { mx, room, persist } = fixture();
  vi.spyOn(mx, 'supportsThreads').mockReturnValue(true);
  const relation = { 'm.relates_to': { rel_type: 'm.thread', event_id: '$root' } };
  const latestReply = {
    ...raw('$reply', { msgtype: 'm.text', ...relation }),
    origin_server_ts: 300,
  };
  const title = {
    ...raw('$title', {
      msgtype: 'm.notice',
      'io.mindroom.thread_summary': { version: 1, summary: 'Seedlings' },
      ...relation,
    }),
    origin_server_ts: 350,
  };
  const root = new MatrixEvent({
    ...raw('$root'),
    origin_server_ts: 100,
    unsigned: {
      'm.relations': {
        'm.thread': { count: 2, latest_event: title, 'io.mindroom.latest_reply': latestReply },
      },
    },
  });
  const { hasServerSideSupport } = Thread;
  Thread.hasServerSideSupport = FeatureSupport.Stable;
  try {
    await room.addLiveEvents([root], { addToState: false });
  } finally {
    Thread.hasServerSideSupport = hasServerSideSupport;
  }
  const thread = room.getThread('$root');
  expect(room.getLiveTimeline().getEvents()).toContain(root);
  expect(thread?.rootEvent).toBe(root);
  expect(thread?.replyToEvent?.getId()).toBe('$title');
  expect(room.findEventById('$reply')).toBeUndefined();
  const version = room.threadBundleVersion;
  const redactionVersion = room.redactionVersion;
  const redactedBundleCount = room.redactedBundledEdits.size;

  // The history page need not repeat the bundled preview already held by the SDK.
  await persist([
    { ...raw('$root'), origin_server_ts: 100 },
    {
      ...raw('$redaction', {}),
      type: 'm.room.redaction',
      redacts: '$reply',
      origin_server_ts: 400,
    },
  ]);

  expect(root.getUnsigned()['m.relations']?.['m.thread']).not.toHaveProperty(
    'io.mindroom.latest_reply'
  );
  expect(room.threadBundleVersion).toBeGreaterThan(version);
  expect(room.redactionVersion).toBe(redactionVersion);
  expect(room.redactedBundledEdits.size).toBe(redactedBundleCount);
});

it('tracks a bundle added and replaced by prefer-live history mapping on the registered root', async () => {
  const { mx, room } = fixture();
  const root = new MatrixEvent(raw('$root'));
  await room.addLiveEvents([root], { addToState: false });
  const thread = room.createThread('$root', root, [], false, true);
  const version = room.threadBundleVersion;
  const map = createPreferLiveEventMapper(room, mx.getEventMapper({ decrypt: false }));
  const bundle = (id: string, ts: number) => ({
    'm.relations': { 'm.thread': { count: 1, latest_event: { ...raw(id), origin_server_ts: ts } } },
  });

  expect(root.getUnsigned()['m.relations']?.['m.thread']).toBeUndefined();
  expect(map({ ...raw('$root'), unsigned: bundle('$reply', 2) })).toBe(root);
  expect(room.threadBundleVersion).toBe(version + 1);
  expect(map({ ...raw('$root'), unsigned: bundle('$newer', 3) })).toBe(root);
  expect(root.getUnsigned()['m.relations']?.['m.thread']).toMatchObject({
    latest_event: { event_id: '$newer' },
  });
  expect(room.threadBundleVersion).toBe(version + 2);

  const detached = new MatrixEvent(raw('$root'));
  detached.setThread(thread);
  detached.setUnsigned(bundle('$detached', 4));
  root.setUnsigned({ ...root.getUnsigned(), age: 1 });
  expect(room.threadBundleVersion).toBe(version + 2);
});

it('repairs a pending redaction when its compacted edit arrives inside the owner', async () => {
  const { sessionId, persist } = fixture();
  await persist([{ ...raw('$redaction'), type: 'm.room.redaction', redacts: '$edit' }]);
  const root = raw('$target');
  root.unsigned = {
    'm.relations': {
      'm.replace': {
        ...raw('$edit', {
          msgtype: 'm.text',
          body: 'edited',
          'm.new_content': { msgtype: 'm.text', body: 'deleted edit' },
          'm.relates_to': { rel_type: 'm.replace', event_id: '$target' },
        }),
        origin_server_ts: 2,
      },
    },
  };
  const saved = await persist([root]);
  expect(saved!.events.find((event) => event.getId() === '$target')?.getContent().body).toBe(
    '$target'
  );
  expect((await readRoomOfflineProgress(sessionId, roomId)).unresolvedRelations).toEqual({});
});

it('anchors a history cursor only to events from its own page', async () => {
  const { mx, room, sessionId } = fixture();
  const token = (id: string) => loadCachedRoomPaginationToken(sessionId, roomId, id);
  const persist = (event: Partial<IEvent>, beforeTokenForEarliest: string) =>
    persistRoomChunkWithPreferLive({ mx, room, sessionId, chunk: [event], beforeTokenForEarliest });
  await saveRoomEventsToCacheCommitted(sessionId, roomId, [raw('$msg')], 'before-message');
  await saveRoomEventsToCacheCommitted(sessionId, roomId, [
    {
      ...raw('$rxn', { 'm.relates_to': { rel_type: 'm.annotation', event_id: '$msg', key: '👍' } }),
      type: 'm.reaction',
      origin_server_ts: 2,
    },
  ]);

  const redaction = {
    ...raw('$redaction'),
    type: 'm.room.redaction',
    redacts: '$rxn',
    origin_server_ts: 3,
  };
  const removed = await persist(redaction, 'before-redaction');
  expect(await token('$msg')).toBe('before-message');
  expect(await token('$redaction')).toBe('before-redaction');
  expect(removed?.events.map((event) => event.getId())).not.toContain('$msg');

  const edit = {
    ...raw('$edit', {
      'm.new_content': { msgtype: 'm.text', body: 'edited' },
      'm.relates_to': { rel_type: 'm.replace', event_id: '$msg' },
    }),
    origin_server_ts: 4,
  };
  const edited = await persist(edit, 'before-edit');
  expect(edited?.events.find((event) => event.getId() === '$msg')?.getContent().body).toBe(
    'edited'
  );
  expect(await token('$msg')).toBe('before-message');
});

it('only uses positive room-tail observations as thread coverage', async () => {
  const { mx, room, sessionId } = fixture();
  const threadId = '$root';
  const reply = (id: string) =>
    raw(id, {
      msgtype: 'm.text',
      body: id,
      'm.relates_to': { rel_type: 'm.thread', event_id: threadId },
    });
  const persist = (event: Partial<IEvent>, roomTailLoaded?: boolean) =>
    persistRoomChunkWithPreferLive({
      mx,
      room,
      sessionId,
      chunk: [event],
      roomTailLoaded,
      threadId,
    });
  const read = () => loadLatestCachedThreadEvents(sessionId, roomId, threadId, 10);

  await persist(reply('$unqualified'));
  expect((await read()).tailLoaded).toBe(false);
  await persist(reply('$first'), false);
  expect((await read()).tailLoaded).toBe(false);
  await persist(reply('$second'), true);
  expect((await read()).tailLoaded).toBe(true);
  await persist({ ...raw('$redaction'), type: 'm.room.redaction', redacts: '$first' }, false);
  const snapshot = await read();
  expect(snapshot.tailLoaded).toBe(true);
  expect(snapshot.events.find(({ event_id }) => event_id === '$first')?.unsigned).toHaveProperty(
    'redacted_because'
  );
});

it('does not restore a stale bundled edit already redacted on the live timeline', async () => {
  const { room, sessionId, persist } = fixture();
  const stale = {
    ...raw('$edit', {
      msgtype: 'm.text',
      body: 'removed edit',
      'm.new_content': { msgtype: 'm.text', body: 'removed edit' },
      'm.relates_to': { rel_type: 'm.replace', event_id: '$parent' },
    }),
    origin_server_ts: 2,
  };
  const edit = new MatrixEvent(structuredClone(stale));
  await room.addLiveEvents([edit], { addToState: false });
  edit.makeRedacted(
    new MatrixEvent({ ...raw('$redaction'), type: 'm.room.redaction', redacts: '$edit' }),
    room
  );
  expect(room.findEventById('$edit')).toBe(edit);
  expect(edit.isRedacted()).toBe(true);
  expect(room.findEventById('$parent')).toBeUndefined();

  const { room_id: _roomId, ...bundle } = stale;
  const parent = { ...raw('$parent'), unsigned: { 'm.relations': { 'm.replace': bundle } } };
  const saved = await persist([parent]);
  const mapped = saved?.events.find((event) => event.getId() === '$parent');
  expect(mapped?.getContent().body).toBe('$parent');
  expect(mapped?.replacingEvent()).toBeNull();
  const retained = await loadCachedRoomEvent(sessionId, roomId, '$parent');
  expect(retained?.content?.body).toBe('$parent');
  expect(retained?.unsigned?.['m.relations']?.['m.replace']).toBeUndefined();
  expect(await loadCachedRoomEvent(sessionId, roomId, '$edit')).toBeUndefined();
});

it('does not add new retry work for a dangling relation discovered only in the cache', async () => {
  const { sessionId, persist } = fixture();
  await saveRoomEventsToCacheCommitted(sessionId, roomId, [
    raw('$old-edit', { 'm.relates_to': { rel_type: 'm.replace', event_id: '$missing' } }),
  ]);
  const saved = await persist([
    {
      ...raw('$reaction', {
        'm.relates_to': { rel_type: 'm.annotation', event_id: '$old-edit', key: '✓' },
      }),
      type: 'm.reaction',
    },
  ]);
  expect(saved?.events.map((event) => event.getId())).toContain('$old-edit');
  expect((await readRoomOfflineProgress(sessionId, roomId)).unresolvedRelations).toEqual({});
});

it('does not make a pending local edit authoritative after cache replay', async () => {
  const client = fixture();
  const root = new MatrixEvent(raw('$target'));
  await client.room.addLiveEvents([root], { addToState: false });
  await client.persist([root.event]);
  const pending = new MatrixEvent({
    ...raw('~local-edit', {
      msgtype: 'm.text',
      body: 'local',
      'm.new_content': { msgtype: 'm.text', body: 'pending content' },
      'm.relates_to': { rel_type: 'm.replace', event_id: '$target' },
    }),
    origin_server_ts: 100,
  });
  pending.setStatus(EventStatus.SENDING);
  pending.setTxnId('pending-edit');
  client.room.addPendingEvent(pending, 'pending-edit');
  await vi.waitFor(() => expect(root.replacingEvent()).toBe(pending));
  // Revision reconciliation can copy the current replacement into raw unsigned data.
  root.setUnsigned({ 'm.relations': { 'm.replace': pending.event } });
  await persistRoomChunkWithPreferLive({ ...client, chunk: [root.event], mappedEvents: [root] });
  const retained = (await loadCachedRoomEvent(client.sessionId, roomId, '$target'))!;
  expect(retained.unsigned?.['m.relations']?.['m.replace']).toBeUndefined();
  const cold = fixture();
  await cold.persist([retained]);
  const saved = await cold.persist([
    { ...pending.event, event_id: '$server-edit', origin_server_ts: 2 },
  ]);
  expect(
    saved!.events
      .find((event) => event.getId() === '$target')
      ?.replacingEvent()
      ?.getId()
  ).toBe('$server-edit');
  expect(
    (await loadCachedRoomEvent(client.sessionId, roomId, '$target'))?.unsigned?.['m.relations']?.[
      'm.replace'
    ]?.event_id
  ).toBe('$server-edit');
});

it('does not rescan retained events or attachment owners when retrying a marked unknown redaction', async () => {
  const { persist } = fixture();
  const redaction = { ...raw('$unknown'), type: 'm.room.redaction', redacts: '$absent' };
  await persist([redaction]);
  const scans = vi.spyOn(IDBIndex.prototype, 'openCursor');
  const references = vi.spyOn(IDBIndex.prototype, 'getAll');
  await persist([redaction]);
  expect(scans).not.toHaveBeenCalled();
  expect(
    (references.mock.instances as unknown as IDBIndex[]).filter(
      (index) => index.objectStore.name === 'attachment_references'
    )
  ).toHaveLength(0);
});

it('batches pending relations and cached targets, then commits both thread scopes and coverage together', async () => {
  const { sessionId, persist } = fixture();
  const relation = (id: string, type: string, target: string) =>
    raw(id, {
      msgtype: 'm.text',
      body: id,
      'm.relates_to': { rel_type: type, event_id: target },
      ...(type === 'm.replace' ? { 'm.new_content': { msgtype: 'm.text', body: id } } : {}),
    });
  await persist([
    relation('$reply-a', 'm.thread', '$root-a'),
    relation('$reply-b', 'm.thread', '$root-b'),
    relation('$pending-a', 'm.replace', '$incoming-a'),
    relation('$pending-b', 'm.replace', '$incoming-b'),
  ]);
  const db = (await openCacheStore(sessionId))!;
  const transactions = vi.spyOn(db, 'transaction');
  const saved = await persist([
    raw('$incoming-a'),
    raw('$incoming-b'),
    relation('$edit-a', 'm.replace', '$reply-a'),
    relation('$edit-b', 'm.replace', '$reply-b'),
    relation('$still-unresolved', 'm.replace', '$missing'),
  ]);
  expect(
    transactions.mock.calls
      .filter(
        ([stores, mode]) =>
          mode === 'readwrite' ||
          (typeof stores === 'string'
            ? stores === EVENTS_STORE
            : [...stores].includes(EVENTS_STORE))
      )
      .map(([, mode]) => mode)
  ).toEqual(['readonly', 'readonly', 'readwrite']);
  expect(
    saved?.events
      .find((event) => event.getId() === '$incoming-a')
      ?.replacingEvent()
      ?.getId()
  ).toBe('$pending-a');
  expect(
    saved?.events
      .find((event) => event.getId() === '$incoming-b')
      ?.replacingEvent()
      ?.getId()
  ).toBe('$pending-b');
  const pages = await loadLatestCachedThreadEventsBatch(
    sessionId,
    roomId,
    ['$root-a', '$root-b'],
    10
  );
  for (const suffix of ['a', 'b']) {
    const reply = pages
      .get(`$root-${suffix}`)
      ?.events.find((event) => event.event_id === `$reply-${suffix}`);
    expect(reply?.unsigned?.['m.relations']?.['m.replace']?.event_id).toBe(`$edit-${suffix}`);
  }
  expect((await readRoomOfflineProgress(sessionId, roomId)).unresolvedRelations).toEqual({
    '$still-unresolved': '$missing',
  });
});
