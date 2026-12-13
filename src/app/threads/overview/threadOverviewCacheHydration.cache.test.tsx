import 'fake-indexeddb/auto';
import { act, create } from 'react-test-renderer';
import { MatrixClient, Room } from 'matrix-js-sdk';
import { expect, it, vi } from 'vitest';
import {
  deleteCacheStoreDb,
  loadCachedThreadSummaries,
  saveThreadEventsToCache,
} from '../../event-store/cache/db';
import {
  clearThreadSummarySharedState,
  getThreadSummaryStateSnapshot,
  subscribeToThreadSummaryState,
} from '../../event-store/threads/threadSummaryState';
import { useRoomThreadSummaryState } from '../../event-store/threads/useRoomThreadSummaryState';
import { useThreadOverviewCachedMetadata } from './threadOverviewCacheMetadata';
import { useThreadOverviewCacheHydration } from './threadOverviewCacheHydration';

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
