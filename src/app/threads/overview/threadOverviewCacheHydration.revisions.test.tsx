import 'fake-indexeddb/auto';
import { Activity } from 'react';
import { act, create } from 'react-test-renderer';
import { type IEvent, MatrixClient, MatrixEvent, Room } from 'matrix-js-sdk';
import { expect, it, vi } from 'vitest';
import {
  deleteCacheStoreDb,
  EVENTS_STORE,
  loadLatestCachedRoomEvents,
  loadLatestCachedThreadEvents,
  loadLatestCachedThreadEventsBatch,
  saveThreadEventsToCache,
} from '../../event-store/cache/db';
import * as eventRepository from '../../event-store/cache/eventRepository';
import { getCompactThreadTitleText } from './compactThreadCardUtils';
import {
  applyThreadOverviewCachedMetadataUpdates,
  useThreadOverviewCachedMetadata,
} from './threadOverviewCacheMetadata';
import {
  resolveCachedOverviewUpdate,
  resolveFetchedRelationOverviewUpdate,
  useThreadOverviewCacheHydration,
} from './threadOverviewCacheHydration';
import { buildThreadRecord } from '../../event-store/threads/threadRecord';
import { subscribeThreadCacheChanges } from '../../event-store/cache/threadCacheChanges';
import { resolveThreadPresentationSnapshot } from '../../event-store/threads/threadPresentation';
import { threadRecordSearchText } from '../../event-store/threads/threadFreeText';

it.each([false, true])(
  'retains a clearing history edit through older reads and opaque copies (cache first: %s)',
  (cacheFirst) => {
    const mx = new MatrixClient({ baseUrl: 'https://example.org', userId: '@reader:example.org' });
    const room = new Room('!room:example.org', mx, '@reader:example.org');
    const rootId = '$root';
    const reply = {
      event_id: '$reply',
      room_id: room.roomId,
      sender: '@writer:example.org',
      type: 'm.room.message',
      origin_server_ts: 100,
      content: {
        msgtype: 'm.text',
        body: 'Old answer',
        'm.relates_to': { rel_type: 'm.thread', event_id: rootId },
      },
    };
    const clear = {
      ...reply,
      event_id: '$clear',
      origin_server_ts: 300,
      content: {
        msgtype: 'm.text',
        body: '* ---',
        'm.new_content': { msgtype: 'm.text', body: '---' },
        'm.relates_to': { rel_type: 'm.replace', event_id: '$reply' },
      },
    };
    const cache = (events: (typeof reply)[]) =>
      resolveCachedOverviewUpdate({
        room,
        rootId,
        mapper: mx.getEventMapper(),
        cachedPage: { events, hasMoreBefore: false },
      })!;
    const held = new MatrixEvent(reply);
    const older = resolveFetchedRelationOverviewUpdate({
      room,
      rootId,
      events: [held],
    });
    const newer = cache([reply, clear]);
    const opaque = cache([{ ...reply, type: 'm.room.encrypted' }]);
    expect(opaque.reply).toBeUndefined();
    const updates = cacheFirst ? [newer, older] : [older, newer];
    const rows = applyThreadOverviewCachedMetadataUpdates(room, new Map(), [...updates, opaque]);
    const history = rows.get(rootId)!;
    const winner = history.reply!;
    const record = buildThreadRecord({
      room,
      threadRootId: rootId,
      history,
      evidence: {
        preview: { reply: { source: older.reply!, event: held, content: held.getContent() } },
      },
    });
    expect(record.presentation.replySource).toEqual(winner);
    expect(threadRecordSearchText(record)).not.toContain('Old answer');
    expect(winner.edit?.eventId).toBe('$clear');
    expect(winner.text).toBeUndefined();
    expect(winner.ts).toBe(100);
    expect(winner.senderId).toBe(reply.sender);
    const fetched = resolveFetchedRelationOverviewUpdate({
      room,
      rootId,
      events: [held, new MatrixEvent(clear)],
    });
    expect(fetched.reply).toEqual(winner);
    expect(held.replacingEvent()).toBeFalsy();
  }
);

const completedReplyEditContent = (replyId: string) => ({
  msgtype: 'm.text',
  body: '* The release notes are ready.',
  'm.new_content': {
    msgtype: 'm.text',
    body: 'The release notes are ready.',
    'io.mindroom.stream_status': 'completed',
  },
  'm.relates_to': { rel_type: 'm.replace', event_id: replyId },
});

it('applies a separately cached terminal edit before deriving the reply preview', () => {
  const mx = new MatrixClient({ baseUrl: 'https://example.org', userId: '@reader:example.org' });
  const room = new Room('!room:example.org', mx, '@reader:example.org');
  const reply = {
    event_id: '$reply',
    room_id: room.roomId,
    sender: '@agent:example.org',
    origin_server_ts: 1000,
    type: 'm.room.message',
    content: {
      msgtype: 'm.text',
      body: 'Thinking...',
      'm.relates_to': { rel_type: 'm.thread', event_id: '$root' },
    },
  };
  const edit = {
    ...reply,
    event_id: '$terminal-edit',
    origin_server_ts: 2000,
    content: completedReplyEditContent(reply.event_id),
  };
  const update = resolveCachedOverviewUpdate({
    rootId: '$root',
    room,
    mapper: mx.getEventMapper(),
    cachedPage: { events: [reply, edit], hasMoreBefore: false },
  });
  expect(update?.reply?.text).toBe('The release notes are ready.');
});

it('keeps the cached final reply when only the newer title notice is loaded', () => {
  const mx = new MatrixClient({ baseUrl: 'https://example.org', userId: '@reader:example.org' });
  const room = new Room('!room:example.org', mx, '@reader:example.org');
  const title = new MatrixEvent({
    event_id: '$title',
    room_id: room.roomId,
    sender: '@agent:example.org',
    origin_server_ts: 3000,
    type: 'm.room.message',
    content: {
      msgtype: 'm.notice',
      body: 'Release notes item 1',
      'io.mindroom.thread_summary': true,
      'm.relates_to': { rel_type: 'm.thread', event_id: '$root' },
    },
  });
  const presentation = resolveThreadPresentationSnapshot({
    room,
    threadRootId: '$root',
    thread: { events: [title], timeline: [title] },
    historyReply: { eventId: '$reply', ts: 2000, text: 'The release notes are ready.' },
  });
  expect(presentation.latestReplyPreviewText).toBe('The release notes are ready.');
});

it('lets a cached final reply replace a title notice previewed after it', () => {
  // The card's thread holds only the title, sent after the reply finished, and nothing is cached
  // yet: a title notice is never a reply preview, so the card has none. The cache then commits the
  // finished reply and the title.
  const mx = new MatrixClient({ baseUrl: 'https://example.org', userId: '@reader:example.org' });
  const room = new Room('!room:example.org', mx, '@reader:example.org');
  const thread = { 'm.relates_to': { rel_type: 'm.thread', event_id: '$root' } };
  const reply = {
    event_id: '$reply',
    room_id: room.roomId,
    sender: '@agent:example.org',
    origin_server_ts: 1000,
    type: 'm.room.message',
    content: { msgtype: 'm.text', body: 'Thinking...', ...thread },
  };
  const edit = {
    ...reply,
    event_id: '$terminal-edit',
    origin_server_ts: 2000,
    content: {
      msgtype: 'm.text',
      body: '* The release notes are ready.',
      'm.new_content': { msgtype: 'm.text', body: 'The release notes are ready.' },
      'm.relates_to': { rel_type: 'm.replace', event_id: '$reply' },
    },
  };
  const title = {
    ...reply,
    event_id: '$title',
    origin_server_ts: 3000,
    content: {
      msgtype: 'm.notice',
      body: 'Release notes item 1',
      'io.mindroom.thread_summary': { version: 1, summary: 'Release notes item 1' },
      ...thread,
    },
  };
  const loadedTitle = new MatrixEvent(title);
  const presentation = resolveThreadPresentationSnapshot({
    room,
    threadRootId: '$root',
    thread: { events: [loadedTitle], timeline: [loadedTitle] },
  });
  expect(presentation.latestReplyPreviewText).toBeUndefined();
  const update = resolveCachedOverviewUpdate({
    rootId: '$root',
    room,
    mapper: mx.getEventMapper(),
    cachedPage: { events: [reply, edit, title], hasMoreBefore: false },
  });
  expect(update?.reply?.text).toBe('The release notes are ready.');
});

it('stores the cached reply even when the card already shows the same text', () => {
  // The card may show it from a bundle on its root event; another copy of that root, without the
  // bundle, then still needs the cached reply.
  const mx = new MatrixClient({ baseUrl: 'https://example.org', userId: '@reader:example.org' });
  const room = new Room('!room:example.org', mx, '@reader:example.org');
  const reply = {
    event_id: '$reply',
    room_id: room.roomId,
    sender: '@agent:example.org',
    origin_server_ts: 1000,
    type: 'm.room.message',
    content: {
      msgtype: 'm.text',
      body: 'Thinking...',
      'm.relates_to': { rel_type: 'm.thread', event_id: '$root' },
    },
  };
  const edit = {
    ...reply,
    event_id: '$terminal-edit',
    origin_server_ts: 2000,
    content: {
      msgtype: 'm.text',
      body: '* The release notes are ready.',
      'm.new_content': { msgtype: 'm.text', body: 'The release notes are ready.' },
      'm.relates_to': { rel_type: 'm.replace', event_id: '$reply' },
    },
  };
  const update = resolveCachedOverviewUpdate({
    rootId: '$root',
    room,
    mapper: mx.getEventMapper(),
    cachedPage: { events: [reply, edit], hasMoreBefore: false },
  });
  expect(update?.reply).toMatchObject({
    eventId: '$reply',
    ts: 1000,
    edit: { eventId: '$terminal-edit', ts: 2000 },
    text: 'The release notes are ready.',
    senderId: '@agent:example.org',
  });
});

it('announces committed changes only, scoped to the reader, and ignores an older replay', async () => {
  const sessionId = 'preview-change-notifications';
  const roomId = '!room:example.org';
  const notify = vi.fn();
  const unsubscribe = subscribeThreadCacheChanges(sessionId, roomId, notify);
  const reply = {
    event_id: '$reply',
    origin_server_ts: 1000,
    room_id: roomId,
    sender: '@agent:example.org',
    type: 'm.room.message',
    content: {
      msgtype: 'm.text',
      body: 'Thinking...',
      'm.relates_to': { rel_type: 'm.thread', event_id: '$root' },
    },
  };
  try {
    await saveThreadEventsToCache(sessionId, roomId, '$root', [reply]);
    await saveThreadEventsToCache(sessionId, roomId, '$root', [reply]);
    expect(notify).toHaveBeenCalledTimes(1);
    const finished = {
      ...reply,
      unsigned: {
        'm.relations': {
          'm.replace': {
            ...reply,
            event_id: '$edit',
            origin_server_ts: 2000,
            content: {
              msgtype: 'm.text',
              body: '* Ready.',
              'm.new_content': { msgtype: 'm.text', body: 'Ready.' },
              'm.relates_to': { rel_type: 'm.replace', event_id: '$reply' },
            },
          },
        },
      },
    };
    await saveThreadEventsToCache(sessionId, roomId, '$root', [finished]);
    await saveThreadEventsToCache(sessionId, roomId, '$root', [reply]);
    expect(notify).toHaveBeenCalledTimes(2);
    await saveThreadEventsToCache(sessionId, '!elsewhere:example.org', '$root', [reply]);
    expect(notify).toHaveBeenCalledTimes(2);
    expect(notify).toHaveBeenLastCalledWith('$root');
    unsubscribe();
    await saveThreadEventsToCache(sessionId, roomId, '$other', [reply]);
    expect(notify).toHaveBeenCalledTimes(2);
  } finally {
    unsubscribe();
    await deleteCacheStoreDb(sessionId);
  }
});

const modes = [
  'visible',
  'hidden',
  'room-write-abort',
  'standalone-edit',
  'root-withdrawal',
  'plain-root-withdrawal',
  'sole-root-withdrawal',
] as const;
it.each(modes)('refreshes warm cache-only cards (%s)', async (mode) => {
  const sessionId = `preview-revisions-${mode}`;
  const mx = new MatrixClient({ baseUrl: 'https://example.org', userId: '@reader:example.org' });
  const room = new Room('!room:example.org', mx, '@reader:example.org');
  const rootId = '$root';
  const reply = {
    event_id: '$reply',
    room_id: room.roomId,
    sender: '@agent:example.org',
    origin_server_ts: 1000,
    type: 'm.room.message',
    content: {
      msgtype: 'm.text',
      body: 'Thinking...',
      'io.mindroom.stream_status': 'pending',
      'm.relates_to': { rel_type: 'm.thread', event_id: rootId },
    },
  };
  const roots = [rootId];
  const soleRoot = mode === 'sole-root-withdrawal';
  const plainRoot = mode === 'plain-root-withdrawal';
  const withdrawRoot = mode.endsWith('root-withdrawal');
  const storeSummary = () => {};
  const records = new Map([[rootId, buildThreadRecord({ room, threadRootId: rootId })]]);
  let preview: string | undefined;
  let overviewRootCached = false;
  let title: string | undefined;
  let revision: string | undefined;
  function Harness() {
    const cachedMetadata = useThreadOverviewCachedMetadata(room, sessionId);
    const row = cachedMetadata.rows.get(rootId);
    const card = buildThreadRecord({ room, threadRootId: rootId, history: row });
    title = getCompactThreadTitleText(room, card.presentation);
    preview = card.presentation.latestReplyPreviewText;
    revision = card.presentation.replySource?.edit?.eventId;
    overviewRootCached = !!row?.coverage && !!row.root;
    useThreadOverviewCacheHydration({
      overviewThreadRootIds: roots,
      overviewThreadMetadataCacheLimit: 32,
      room,
      sessionId,
      mx,
      showCompactRoomView: true,
      threadRecordMap: records,
      cachedMetadata,
      onStoreThreadSummary: storeSummary,
    });
    return null;
  }
  const tree = (activityMode: 'hidden' | 'visible') => (
    <Activity mode={activityMode}>
      <Harness />
    </Activity>
  );
  let renderer: ReturnType<typeof create> | undefined;
  const root = {
    ...reply,
    event_id: rootId,
    origin_server_ts: 500,
    content: { msgtype: 'm.text', body: 'Draft the release notes.' },
    unsigned: { 'm.relations': soleRoot ? {} : { 'm.thread': { count: 1, latest_event: reply } } },
  };
  const editedTitle = 'Draft the migration notes.';
  const rootEdit = {
    ...root,
    event_id: '$root-edit',
    origin_server_ts: 1500,
    unsigned: {},
    content: {
      ...root.content,
      'm.new_content': { ...root.content, body: editedTitle },
      'm.relates_to': { rel_type: 'm.replace', event_id: rootId },
    },
  };
  const editedRoot = {
    ...root,
    unsigned: { 'm.relations': { ...root.unsigned['m.relations'], 'm.replace': rootEdit } },
  };
  const read = () => loadLatestCachedThreadEvents(sessionId, room.roomId, rootId, 32);
  const saveRoot = (raw: Partial<IEvent>) =>
    saveThreadEventsToCache(sessionId, room.roomId, rootId, soleRoot ? [] : [reply], raw);
  const batchArgs = [sessionId, room.roomId, roots, 32] as const;
  const heldArgs = (editId: string | null) => [...batchArgs, new Map([[rootId, editId]])] as const;
  const persistChunk = (chunk: Partial<IEvent>[]) =>
    eventRepository.persistRoomChunkWithPreferLive({ mx, sessionId, room, chunk });
  const notify = vi.fn();
  const unsubscribe = subscribeThreadCacheChanges(sessionId, room.roomId, notify);
  const reread = vi.spyOn(eventRepository, 'loadLatestCachedThreadEventsBatch');
  // Control the debounce while letting the mounted hook's IndexedDB reads run normally.
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const flushOverview = async () => {
    await act(async () => {
      await vi.runOnlyPendingTimersAsync();
    });
    await act(async () => {
      await Promise.all(reread.mock.results.map(({ value }) => value));
    });
  };
  try {
    const standalone = mode === 'standalone-edit';
    // Warm both coverage and the root preview so the usual hydration predicates are false.
    await saveRoot(standalone || plainRoot || mode === 'visible' ? root : editedRoot);
    if (standalone) {
      // A reconciler relation page can carry the edit without carrying its target.
      const { write } = eventRepository.persistThreadEventCacheSnapshot({
        sessionId,
        room,
        threadId: rootId,
        events: [new MatrixEvent(rootEdit)],
        relationSnapshotMode: 'authoritative',
        authoritativeRawEvents: [rootEdit],
      });
      await expect(write).resolves.toBe(true);
      const page = await read();
      expect(page.events.map((event) => event.event_id)).toEqual([
        reply.event_id,
        rootEdit.event_id,
      ]);
      expect(page.rootEvent?.unsigned?.['m.relations']?.['m.replace']).toBeUndefined();
    }
    await act(async () => {
      renderer = create(tree('visible'));
    });
    await flushOverview();
    expect(preview).toBe(soleRoot ? undefined : 'Thinking...');
    expect(reread).toHaveBeenCalledExactlyOnceWith(...batchArgs);
    expect(overviewRootCached).toBe(true);
    if (mode === 'visible') {
      expect(title).toBe(root.content.body);
      reread.mockClear();
      // The detached page saves a root edit and exactly the reply already in the cache.
      notify.mockClear();
      const saved = await persistChunk([editedRoot, reply]);
      await expect(saved?.write).resolves.toBe(true);
      const savedPage = await read();
      expect(savedPage.events).toEqual([reply]);
      expect(savedPage.rootEvent?.unsigned?.['m.relations']?.['m.replace']?.event_id).toBe(
        rootEdit.event_id
      );
      expect(room.findEventById(rootId)).toBeUndefined();
      expect.soft(notify.mock.calls, 'root-only commit').toEqual([[rootId]]);
      await flushOverview();
      expect.soft(reread).toHaveBeenCalledExactlyOnceWith(...heldArgs(null));
      expect(title).toBe(editedTitle);
      expect(preview).toBe('Thinking...');

      notify.mockClear();
      await saveRoot(root);
      await flushOverview();
      expect(notify).not.toHaveBeenCalled();
      expect(reread).toHaveBeenCalledOnce();
      expect((await read()).rootEvent).toEqual(savedPage.rootEvent);
    }
    expect(title).toBe(plainRoot ? root.content.body : editedTitle);
    if (mode === 'hidden') await act(async () => renderer?.update(tree('hidden')));
    notify.mockClear();
    reread.mockClear();
    const redacts = withdrawRoot ? rootId : rootEdit.event_id;
    const redaction = {
      ...reply,
      event_id: '$withdraw-root-edit',
      origin_server_ts: 1750,
      type: 'm.room.redaction',
      redacts,
      content: { redacts },
    };
    if (mode === 'room-write-abort') {
      const put = IDBObjectStore.prototype.put;
      const fault = vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (
        this: IDBObjectStore,
        value: { rawEvent?: Partial<IEvent> },
        key?: IDBValidKey
      ) {
        const request = put.call(this, value, key);
        // The scrub cannot put the incoming redaction row; only the following room save can.
        if (this.name === EVENTS_STORE && value.rawEvent?.event_id === redaction.event_id)
          request.addEventListener('success', () => this.transaction.abort());
        return request;
      });
      try {
        await expect(persistChunk([redaction])).rejects.toThrow('cache chunk did not commit');
      } finally {
        fault.mockRestore();
      }
      expect((await loadLatestCachedRoomEvents(sessionId, room.roomId, 32)).events).toEqual([]);
      const pages = await loadLatestCachedThreadEventsBatch(...heldArgs(rootEdit.event_id));
      expect(pages.get(rootId)?.removed).toEqual(new Set([rootEdit.event_id]));
    } else if (withdrawRoot) {
      // A room snapshot does not synthesize a tombstone for a cache-only root.
      expect(room.findEventById(rootId)).toBeUndefined();
      const { write } = eventRepository.persistRoomEventCacheSnapshot({
        sessionId,
        room,
        events: [new MatrixEvent(redaction)],
      });
      await write;
    } else {
      await expect((await persistChunk([redaction]))?.write).resolves.toBe(true);
    }
    const scrubbed = await read();
    expect(scrubbed.rootEvent?.unsigned?.['m.relations']?.['m.replace']).toBeUndefined();
    if (standalone) expect(scrubbed.events).toEqual([reply]);
    if (withdrawRoot) expect(scrubbed.rootEvent).toBeUndefined();
    if (soleRoot) {
      const page = (await loadLatestCachedThreadEventsBatch(...heldArgs(rootEdit.event_id))).get(
        rootId
      );
      expect(page).toEqual({
        rootEvent: undefined,
        events: [],
        hasMoreBefore: false,
        beforeToken: undefined,
        expectedReplyCount: undefined,
        snapshotComplete: false,
        relationSnapshotComplete: false,
        tailLoaded: false,
        removed: new Set([rootId]),
      });
    }
    expect.soft(notify.mock.calls, 'committed root scrub').toEqual([[rootId]]);
    if (mode === 'hidden') {
      expect(reread).not.toHaveBeenCalled();
      await act(async () => renderer?.update(tree('visible')));
    }
    await flushOverview();
    expect(title).toBe(withdrawRoot ? 'Thread started' : root.content.body);
    expect(reread).toHaveBeenCalledExactlyOnceWith(
      ...heldArgs(plainRoot ? null : rootEdit.event_id)
    );
    expect(preview).toBe(soleRoot ? undefined : 'Thinking...');
    if (withdrawRoot) return;
    notify.mockClear();
    await expect((await persistChunk([redaction]))?.write).resolves.toBe(true);
    await saveRoot(editedRoot);
    expect(notify).not.toHaveBeenCalled();
    if (mode === 'hidden') await act(async () => renderer?.update(tree('hidden')));
    const edit = {
      ...reply,
      event_id: '$finished',
      origin_server_ts: 2000,
      content: completedReplyEditContent(reply.event_id),
    };
    await saveThreadEventsToCache(sessionId, room.roomId, rootId, [
      { ...reply, unsigned: { 'm.relations': { 'm.replace': edit } } },
    ]);
    expect(room.findEventById(edit.event_id)).toBeUndefined();
    if (mode === 'hidden') {
      expect(preview).toBe('Thinking...');
      await act(async () => renderer?.update(tree('visible')));
    }
    await flushOverview();
    expect(preview).toBe('The release notes are ready.');
    const clear = {
      ...edit,
      event_id: '$clear',
      origin_server_ts: 3000,
      content: {
        ...edit.content,
        body: '* ---',
        'm.new_content': { msgtype: 'm.text', body: '---' },
      },
    };
    await saveThreadEventsToCache(sessionId, room.roomId, rootId, [
      { ...reply, unsigned: { 'm.relations': { 'm.replace': clear } } },
    ]);
    await flushOverview();
    expect(revision).toBe('$clear');
    expect(preview).toBeUndefined();
  } finally {
    reread.mockRestore();
    unsubscribe();
    await act(async () => renderer?.unmount());
    vi.useRealTimers();
    await deleteCacheStoreDb(sessionId);
  }
});
