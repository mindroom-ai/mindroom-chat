import 'fake-indexeddb/auto';
import { Activity } from 'react';
import { act, create } from 'react-test-renderer';
import { MatrixClient, MatrixEvent, Room } from 'matrix-js-sdk';
import { expect, it, vi } from 'vitest';
import { deleteCacheStoreDb, saveThreadEventsToCache } from '../../event-store/cache/db';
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
    content: {
      msgtype: 'm.text',
      body: '* The release notes are ready.',
      'm.new_content': {
        msgtype: 'm.text',
        body: 'The release notes are ready.',
        'io.mindroom.stream_status': 'completed',
      },
      'm.relates_to': { rel_type: 'm.replace', event_id: '$reply' },
    },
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

const modes = ['visible', 'hidden'] as const;
it.each(modes)('updates a cache-only reply after a write while %s', async (mode) => {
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
  const storeSummary = () => {};
  let records = new Map([[rootId, buildThreadRecord({ room, threadRootId: rootId })]]);
  let preview: string | undefined;
  let overviewRootCached = false;
  let revision: string | undefined;
  function Harness() {
    const cachedMetadata = useThreadOverviewCachedMetadata(room, sessionId);
    const row = cachedMetadata.rows.get(rootId);
    const card = buildThreadRecord({ room, threadRootId: rootId, history: row });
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
  try {
    // Warm both coverage and the root preview so the usual hydration predicates are false.
    await saveThreadEventsToCache(sessionId, room.roomId, rootId, [reply], {
      ...reply,
      event_id: rootId,
      origin_server_ts: 500,
      content: { msgtype: 'm.text', body: 'Draft the release notes.' },
    });
    await act(async () => {
      renderer = create(tree('visible'));
    });
    await vi.waitFor(async () => {
      await act(async () => {});
      expect(preview).toBe('Thinking...');
      expect(overviewRootCached).toBe(true);
    });
    if (mode === 'hidden') await act(async () => renderer?.update(tree('hidden')));
    const edit = {
      ...reply,
      event_id: '$finished',
      origin_server_ts: 2000,
      content: {
        msgtype: 'm.text',
        body: '* The release notes are ready.',
        'm.new_content': {
          msgtype: 'm.text',
          body: 'The release notes are ready.',
          'io.mindroom.stream_status': 'completed',
        },
        'm.relates_to': { rel_type: 'm.replace', event_id: '$reply' },
      },
    };
    await saveThreadEventsToCache(sessionId, room.roomId, rootId, [
      { ...reply, unsigned: { 'm.relations': { 'm.replace': edit } } },
    ]);
    expect(room.findEventById(edit.event_id)).toBeUndefined();
    if (mode === 'hidden') {
      expect(preview).toBe('Thinking...');
    } else {
      const record = buildThreadRecord({
        room,
        threadRootId: rootId,
        history: { activity: 2000 },
      });
      records = new Map([[rootId, record]]);
    }
    await act(async () => renderer?.update(tree('visible')));
    await vi.waitFor(async () => {
      await act(async () => {});
      expect(preview).toBe('The release notes are ready.');
    });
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
    await vi.waitFor(async () => {
      await act(async () => {});
      expect(revision).toBe('$clear');
      expect(preview).toBeUndefined();
    });
  } finally {
    await act(async () => renderer?.unmount());
    await deleteCacheStoreDb(sessionId);
  }
});
