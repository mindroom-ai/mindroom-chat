import 'fake-indexeddb/auto';
import { act, create } from 'react-test-renderer';
import { MatrixClient, MatrixEvent, Room } from 'matrix-js-sdk';
import { expect, it, vi } from 'vitest';
import {
  deleteCacheStoreDb,
  loadCachedThreadSummaries,
  loadLatestCachedThreadEventsBatch,
  saveThreadEventsToCache,
} from '../../event-store/cache/db';
import {
  clearThreadSummarySharedState,
  getThreadSummaryStateSnapshot,
  subscribeToThreadSummaryState,
} from '../../event-store/threads/threadSummaryState';
import { useRoomThreadSummaryState } from '../../event-store/threads/useRoomThreadSummaryState';
import { buildThreadRecord } from '../../event-store/threads/threadRecord';
import { useThreadOverviewCachedMetadata } from './threadOverviewCacheMetadata';
import {
  resolveCachedOverviewUpdate,
  useThreadOverviewCacheHydration,
} from './threadOverviewCacheHydration';

it('reads later overview batches even when the first threads have no cached replies', async () => {
  const sessionId = 'overview-batches';
  const mx = new MatrixClient({ baseUrl: 'https://example.org', userId: '@alice:example.org' });
  const room = new Room('!room:example.org', mx, '@alice:example.org');
  const roots = ['$empty-a', '$empty-b', '$saved-a', '$saved-b'];
  const saved = (rootId: string) => ({
    event_id: `${rootId}-summary`,
    room_id: room.roomId,
    sender: '@alice:example.org',
    origin_server_ts: 2000,
    type: 'm.room.message',
    content: {
      msgtype: 'm.notice',
      body: 'Saved summary',
      'io.mindroom.thread_summary': true,
      'm.relates_to': { rel_type: 'm.thread', event_id: rootId },
    },
  });
  for (const rootId of roots.slice(2)) {
    await saveThreadEventsToCache(sessionId, room.roomId, rootId, [
      {
        event_id: `${rootId}-reply`,
        room_id: room.roomId,
        sender: '@alice:example.org',
        origin_server_ts: 1000,
        type: 'm.room.message',
        content: {
          msgtype: 'm.text',
          body: 'Saved reply',
          'm.relates_to': { rel_type: 'm.thread', event_id: rootId },
        },
      },
      saved(rootId),
    ]);
  }
  const noRecords = new Map();
  let previews: ReadonlyMap<string, string> = new Map();
  function Harness() {
    const { storeThreadSummary } = useRoomThreadSummaryState({ sessionId, roomId: room.roomId });
    const cachedMetadata = useThreadOverviewCachedMetadata(room, sessionId);
    previews = new Map(
      [...cachedMetadata.rows].flatMap(([id, row]) =>
        row.reply?.text ? [[id, row.reply.text] as const] : []
      )
    );
    useThreadOverviewCacheHydration({
      overviewThreadRootIds: roots,
      overviewThreadMetadataCacheLimit: 2,
      room,
      sessionId,
      mx,
      showCompactRoomView: true,
      threadRecordMap: noRecords,
      cachedMetadata,
      onStoreThreadSummary: storeThreadSummary,
    });
    return null;
  }
  let renderer: ReturnType<typeof create> | undefined;
  const notify = vi.fn();
  const unsubscribe = subscribeToThreadSummaryState(sessionId, room.roomId, notify);
  try {
    await act(async () => {
      renderer = create(<Harness />);
    });
    await vi.waitFor(async () => {
      await act(async () => {});
      expect(previews.get('$saved-b')).toBe('Saved reply');
      const summaries = getThreadSummaryStateSnapshot(sessionId, room.roomId);
      expect(summaries.get('$saved-b')).toEqual({
        summaryText: 'Saved summary',
        eventTs: 2000,
        eventId: '$saved-b-summary',
      });
      const cached = await loadCachedThreadSummaries(sessionId, room.roomId);
      expect([...cached.keys()].sort()).toEqual(roots.slice(2));
      expect(notify).toHaveBeenCalledTimes(1);
    });
    // The current title must not beat the surviving notice when the cache removes it.
    const rootId = '$saved-b';
    const title = saved(rootId);
    await saveThreadEventsToCache(sessionId, room.roomId, rootId, [
      {
        ...title,
        content: {},
        unsigned: {
          redacted_because: {
            ...title,
            event_id: '$redact',
            unsigned: {},
            type: 'm.room.redaction',
            redacts: title.event_id,
            content: {},
          },
        },
      },
      {
        ...title,
        event_id: '$prior',
        origin_server_ts: 1500,
        content: { ...title.content, body: 'Prior title' },
      },
    ]);
    await vi.waitFor(async () => {
      await act(async () => {});
      expect(getThreadSummaryStateSnapshot(sessionId, room.roomId).get(rootId)?.eventId).toBe(
        '$prior'
      );
      expect((await loadCachedThreadSummaries(sessionId, room.roomId)).get(rootId)?.eventId).toBe(
        '$prior'
      );
    });
  } finally {
    await act(async () => renderer?.unmount());
    unsubscribe();
    clearThreadSummarySharedState(sessionId);
    await deleteCacheStoreDb(sessionId);
  }
});

it('distinguishes real empty batch pages from a saved zero-reply root', async () => {
  const sessionId = 'overview-empty-pages';
  const mx = new MatrixClient({ baseUrl: 'https://example.org', userId: '@alice:example.org' });
  const roomId = '!room:example.org';
  const room = new Room(roomId, mx, '@alice:example.org');
  vi.spyOn(mx, 'supportsThreads').mockReturnValue(true);
  const savedRoot = {
    event_id: '$zero',
    room_id: roomId,
    type: 'm.room.message',
    sender: room.myUserId,
    origin_server_ts: 100,
    content: { msgtype: 'm.text', body: 'Saved root' },
  };
  const reply = new MatrixEvent({
    ...savedRoot,
    event_id: '$live-reply',
    origin_server_ts: 200,
    content: { msgtype: 'm.text', 'm.relates_to': { rel_type: 'm.thread', event_id: '$absent' } },
  });
  const liveRoot = new MatrixEvent({ ...savedRoot, event_id: '$absent' });
  room.createThread('$absent', liveRoot, [reply], false);
  room.createThread(
    '$zero',
    new MatrixEvent({ ...savedRoot, content: { msgtype: 'm.text', body: 'Thinking…' } }),
    [
      new MatrixEvent({
        ...reply.event,
        event_id: '$zero-live-reply',
        content: { msgtype: 'm.text', 'm.relates_to': { rel_type: 'm.thread', event_id: '$zero' } },
      }),
    ],
    false
  );
  const read = (limit: number) =>
    loadLatestCachedThreadEventsBatch(sessionId, roomId, ['$absent', '$zero'], limit);
  const mapper = mx.getEventMapper();
  const build = (pages: Awaited<ReturnType<typeof read>>, rootId: string) => {
    const cachedPage = pages.get(rootId)!;
    const history = resolveCachedOverviewUpdate({ room, rootId, mapper, cachedPage });
    return buildThreadRecord({ room, threadRootId: rootId, history: history ?? undefined });
  };
  try {
    vi.stubGlobal('indexedDB', undefined);
    const unavailable = await read(32);
    vi.unstubAllGlobals();
    await deleteCacheStoreDb(sessionId);
    await saveThreadEventsToCache(sessionId, roomId, '$zero', [], savedRoot, null, true, true, 0);
    const [pages, disabled] = await Promise.all([read(32), read(0)]);
    for (const [label, batch] of Object.entries({ unavailable, disabled, absent: pages })) {
      expect.soft(build(batch, '$absent').eventBounds?.newestTs, label).toBe(200);
    }
    expect(build(disabled, '$zero')).toMatchObject({
      presentation: { rootPreviewText: 'Thinking…' },
      eventBounds: { newestTs: 200 },
    });
    const zero = build(pages, '$zero');
    expect(zero.presentation.rootPreviewText).toBe('Saved root');
    expect(zero.eventBounds).toEqual({});
  } finally {
    vi.unstubAllGlobals();
    await deleteCacheStoreDb(sessionId);
  }
});
