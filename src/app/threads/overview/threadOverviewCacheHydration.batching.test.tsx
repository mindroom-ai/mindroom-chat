import { useMemo } from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import {
  createClient,
  MatrixEvent,
  MatrixEventEvent,
  Room,
  type MatrixClient,
} from 'matrix-js-sdk';
import type {
  CryptoBackend,
  EventDecryptionResult,
} from 'matrix-js-sdk/lib/common-crypto/CryptoBackend';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  loadLatestCachedThreadEventsBatch,
  type CachedThreadEventPage,
} from '../../event-store/cache/eventRepository';
import { notifyThreadCacheChanged } from '../../event-store/cache/threadCacheChanges';
import { getEditedEvent, getLatestMessageContent } from '../../matrix/room';
import { useThreadOverviewCachedMetadata } from './threadOverviewCacheMetadata';
import { useThreadOverviewCacheHydration } from './threadOverviewCacheHydration';
import { useThreadOverviewRefreshCounter } from './threadOverviewRefreshCounter';
import type { ThreadRecord } from '../../event-store/threads/types';
import { INTERACTION_IDLE_POLL_MS } from '../../navigation/interactionIdle';
import { registerNavigationMotion } from '../../navigation/motionState';

vi.mock('../../event-store/cache/eventRepository', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../event-store/cache/eventRepository')>()),
  loadLatestCachedThreadEventsBatch: vi.fn(),
}));

const loadBatch = vi.mocked(loadLatestCachedThreadEventsBatch);
const pages = (ids: readonly string[]) =>
  new Map<string, CachedThreadEventPage>(
    ids.map((id) => [id, { events: [], hasMoreBefore: false, expectedReplyCount: 1 }])
  );

const pagesWithReply = (ids: readonly string[], summary = false, rootId = '$root-2') => {
  const result = pages(ids);
  const page = result.get(rootId);
  if (page)
    page.events.push({
      event_id: summary ? '$cached-summary' : '$cached-reply',
      origin_server_ts: 1000,
      room_id: '!room:example.org',
      sender: '@agent:example.org',
      type: 'm.room.message',
      content: {
        body: summary ? 'Cached summary' : 'Cached reply',
        msgtype: summary ? 'm.notice' : 'm.text',
        ...(summary ? { 'io.mindroom.thread_summary': true } : {}),
        'm.relates_to': { rel_type: 'm.thread', event_id: rootId },
      },
    });
  return result;
};

let renderer: ReactTestRenderer | undefined;
afterEach(async () => {
  await act(async () => renderer?.unmount());
  renderer = undefined;
  loadBatch.mockReset();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const mount = async (
  configureEncryptedOverview?: (mx: MatrixClient, room: Room) => void | Promise<void>,
  batchSize = 2
) => {
  const mx = createClient({ baseUrl: 'https://example.org', userId: '@self:example.org' });
  const room = new Room('!room:example.org', mx, '@self:example.org');
  await configureEncryptedOverview?.(mx, room);
  const roots = Array.from({ length: 8 }, (_, index) => `$root-${index}`);
  const bodies = new Map(roots.map((id) => [id, 'Complete live preview']));
  const noThreads: [] = [];
  const noRecords = new Map();
  const storeSummary = vi.fn();
  const publishedSizes: number[] = [];
  let replyPreviews: ReadonlyMap<string, string> = new Map();
  let refreshCounter = 0;
  function Harness({
    records = noRecords,
    activeRoom = room,
    sessionId = 'batching',
    paused = false,
  }: {
    records?: Map<string, ThreadRecord>;
    paused?: boolean;
    activeRoom?: Room;
    sessionId?: string;
  }) {
    const { overviewRefreshCounter } = useThreadOverviewRefreshCounter(
      activeRoom,
      configureEncryptedOverview ? undefined : '$open-thread'
    );
    refreshCounter = overviewRefreshCounter;
    const liveRecords = useMemo(
      () => (overviewRefreshCounter ? new Map(records) : records),
      [overviewRefreshCounter, records]
    );
    const cachedMetadata = useThreadOverviewCachedMetadata(activeRoom);
    replyPreviews = cachedMetadata.latestReplyPreviewMap;
    const size = cachedMetadata.coverageMap.size;
    if (publishedSizes.at(-1) !== size) publishedSizes.push(size);
    useThreadOverviewCacheHydration({
      paused,
      overviewThreadRootIds: roots,
      overviewThreadMetadataCacheLimit: batchSize,
      room: activeRoom,
      roomThreadListThreads: noThreads,
      sessionId,
      mx,
      showCompactRoomView: true,
      compactThreadRootBodyMap: bodies,
      compactThreadRecordMap: liveRecords,
      threadRecordMap: liveRecords,
      cachedMetadata,
      onStoreThreadSummary: storeSummary,
    });
    return null;
  }
  await act(async () => {
    renderer = create(<Harness />);
  });
  return {
    mx,
    room,
    publishedSizes,
    roots,
    storeSummary,
    getReplyPreviews: () => replyPreviews,
    getRefreshCounter: () => refreshCounter,
    refresh: async (
      records = new Map<string, ThreadRecord>(),
      scope: { sessionId?: string; roomId?: string; paused?: boolean } = {}
    ) => {
      const activeRoom = scope.roomId ? new Room(scope.roomId, mx, '@self:example.org') : room;
      await act(async () =>
        renderer?.update(
          <Harness
            records={records}
            activeRoom={activeRoom}
            sessionId={scope.sessionId}
            paused={scope.paused}
          />
        )
      );
    },
  };
};

describe('overview cache publication', () => {
  it('shows the first batch promptly and combines subsequent fast reads', async () => {
    vi.spyOn(performance, 'now').mockReturnValue(0);
    loadBatch.mockImplementation(async (_session, _room, ids) => pages(ids));
    const { publishedSizes, roots } = await mount();
    expect(publishedSizes).toEqual([0, 2, 8]);
    expect(loadBatch.mock.calls.map((call) => call[2])).toEqual([
      roots.slice(0, 2),
      roots.slice(2, 4),
      roots.slice(4, 6),
      roots.slice(6, 8),
    ]);
  });

  it.each(['resume', 'abort'])('yields during derivation before %s', async (action) => {
    vi.useFakeTimers();
    let now = 0;
    let moving = false;
    const visited = new Set<string>();
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    vi.spyOn(Room.prototype, 'getThread').mockImplementation((id) => {
      if (id === '$root-2' && !visited.has(id)) {
        now = 13;
        moving = true;
      }
      visited.add(id);
      return null;
    });
    const unregister = registerNavigationMotion(() => moving);
    loadBatch.mockImplementation(async (_session, _room, ids) => pages(ids));
    try {
      const { publishedSizes, refresh } = await mount();
      expect([...visited]).toEqual(['$root-0', '$root-1', '$root-2']);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1);
      });
      expect([...visited]).toEqual(['$root-0', '$root-1', '$root-2']);
      if (action === 'abort') await refresh(undefined, { paused: true });
      moving = false;
      await act(async () => {
        await vi.runAllTimersAsync();
      });
      if (action === 'abort') {
        expect([...visited]).toEqual(['$root-0', '$root-1', '$root-2']);
        expect(publishedSizes).toEqual([0, 2]);
        await refresh();
      }
      expect(publishedSizes).toEqual(action === 'abort' ? [0, 2, 4, 8] : [0, 2, 8]);
    } finally {
      unregister();
    }
  });

  it('publishes decrypted cache-only previews without restarting its sliced pass', async () => {
    vi.useFakeTimers();
    let now = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    const reply = {
      event_id: '$encrypted-reply',
      room_id: '!room:example.org',
      origin_server_ts: 1000,
      sender: '@agent:example.org',
      type: 'm.room.encrypted',
      content: {
        algorithm: 'm.megolm.v1.aes-sha2',
        ciphertext: 'cached reply',
        'm.relates_to': { rel_type: 'm.thread', event_id: '$root-3' },
      },
    };
    loadBatch.mockImplementation(async (_session, _room, ids) => {
      const result = pages(ids);
      result.get('$root-3')?.events.push(reply);
      return result;
    });
    const decryptEvent: CryptoBackend['decryptEvent'] = async () => ({
      clearEvent: {
        type: 'm.room.message',
        content: { msgtype: 'm.text', body: 'Decrypted cached reply' },
      },
    });
    const crypto = { decryptEvent } as CryptoBackend;
    const { getReplyPreviews, mx } = await mount((client, room) => {
      client.store.storeRoom(room);
      vi.spyOn(room, 'hasEncryptionStateEvent').mockReturnValue(true);
      vi.spyOn(room, 'getThread').mockImplementation((id) => {
        if (id === '$root-2') now += 13;
        return null;
      });
      vi.spyOn(client, 'decryptEventIfNeeded').mockImplementation((event) =>
        event.shouldAttemptDecryption()
          ? event.attemptDecryption(crypto)
          : (event.getDecryptionPromise() ?? Promise.resolve())
      );
    });
    expect(getReplyPreviews().size).toBe(0);
    // Commit any refresh from the SDK before resuming derivation in the next task.
    await act(() => {
      vi.advanceTimersByTime(0);
    });
    expect(getReplyPreviews().get('$root-3')).toBe('Decrypted cached reply');
    expect(loadBatch.mock.calls.filter(([, , ids]) => ids.includes('$root-3'))).toHaveLength(1);

    const liveDecrypted = vi.fn();
    mx.on(MatrixEventEvent.Decrypted, liveDecrypted);
    const live = mx.getEventMapper({ decrypt: false })({ ...reply, event_id: '$live-reply' });
    await act(async () => {
      await live.attemptDecryption(crypto);
    });
    expect(liveDecrypted).toHaveBeenCalledWith(live, undefined, expect.any(MatrixEvent));
  });

  it('publishes a derived prefix while one thread keeps invalidating the cache', async () => {
    vi.useFakeTimers();
    let now = 0;
    let moving = false;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    vi.spyOn(Room.prototype, 'getThread').mockImplementation((id) => {
      if (id === '$root-0') {
        now += 13;
        moving = true;
      }
      return null;
    });
    loadBatch.mockImplementation(async (_session, _room, ids) =>
      pagesWithReply(ids, false, '$root-0')
    );
    const unregister = registerNavigationMotion(() => moving);
    const writes = setInterval(() => {
      notifyThreadCacheChanged('batching', '!room:example.org', '$root-7');
    }, 120);
    try {
      const { getReplyPreviews, publishedSizes } = await mount(undefined, 8);
      // Commit successive cache revisions while hydration is between slices.
      for (const elapsed of [370, 360]) {
        await act(async () => {
          await vi.advanceTimersByTimeAsync(elapsed);
        });
      }
      expect(getReplyPreviews().get('$root-0')).toBe('Cached reply');
      expect(publishedSizes).toEqual([0, 1]);
      moving = false;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(INTERACTION_IDLE_POLL_MS);
      });
      expect(publishedSizes).toEqual([0, 1, 8]);
    } finally {
      unregister();
      clearInterval(writes);
    }
  });

  it('refreshes the overview when a cached replacement of a live reply decrypts', async () => {
    vi.useFakeTimers();
    vi.spyOn(performance, 'now').mockReturnValue(0);
    const reply = {
      event_id: '$live-reply',
      room_id: '!room:example.org',
      origin_server_ts: 1000,
      sender: '@agent:example.org',
      type: 'm.room.encrypted',
      content: { 'm.relates_to': { rel_type: 'm.thread', event_id: '$root-0' } },
    };
    const edit = {
      ...reply,
      event_id: '$cached-edit',
      origin_server_ts: 2000,
      content: { 'm.relates_to': { rel_type: 'm.replace', event_id: reply.event_id } },
    };
    const cachedReply = { ...reply, unsigned: { 'm.relations': { 'm.replace': edit } } };
    loadBatch.mockImplementation(async (_session, _room, ids) => {
      const result = pages(ids);
      result.get('$root-0')?.events.push(cachedReply);
      return result;
    });
    let finishEdit!: (result: EventDecryptionResult) => void;
    const decryptedEdit = new Promise<EventDecryptionResult>((resolve) => {
      finishEdit = resolve;
    });
    const decryptEvent: CryptoBackend['decryptEvent'] = async (event) =>
      event.getId() === edit.event_id
        ? decryptedEdit
        : { clearEvent: { type: 'm.room.message', content: { msgtype: 'm.text', body: 'old' } } };
    const crypto = { decryptEvent } as CryptoBackend;
    const { mx, room, getRefreshCounter } = await mount(async (client, activeRoom) => {
      client.store.storeRoom(activeRoom);
      vi.spyOn(activeRoom, 'hasEncryptionStateEvent').mockReturnValue(true);
      vi.spyOn(client, 'decryptEventIfNeeded').mockImplementation((event) =>
        event.shouldAttemptDecryption()
          ? event.attemptDecryption(crypto)
          : (event.getDecryptionPromise() ?? Promise.resolve())
      );
      const live = client.getEventMapper({ decrypt: false })(reply);
      await client.decryptEventIfNeeded(live);
      activeRoom.getUnfilteredTimelineSet().addLiveEvent(live, { addToState: false });
    });
    const live = room.findEventById(reply.event_id)!;
    expect(live.replacingEvent()?.getId()).toBe(edit.event_id);
    const body = () =>
      getLatestMessageContent(
        live,
        getEditedEvent(reply.event_id, live, room.getUnfilteredTimelineSet())
      ).body;
    expect(body()).toBe('old');
    const initialRefresh = getRefreshCounter();
    const notified = vi.fn();
    mx.on(MatrixEventEvent.Decrypted, notified);
    await act(async () => {
      finishEdit({
        clearEvent: {
          type: 'm.room.message',
          content: { 'm.new_content': { msgtype: 'm.text', body: 'new' } },
        },
      });
      await live.replacingEvent()?.getDecryptionPromise();
      await vi.runAllTimersAsync();
    });
    expect(body()).toBe('new');
    expect(notified).toHaveBeenCalledWith(live.replacingEvent(), undefined, live.replacingEvent());
    expect(getRefreshCounter()).toBe(initialRefresh + 1);
  });

  it('publishes progress during slower cache reads', async () => {
    let now = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    loadBatch.mockImplementation(async (_session, _room, ids) => {
      if (ids[0] === '$root-2') now += 300;
      return pages(ids);
    });
    const { publishedSizes } = await mount();
    expect(publishedSizes).toEqual([0, 2, 4, 8]);
  });

  it('does not publish buffered updates after the overview closes', async () => {
    vi.spyOn(performance, 'now').mockReturnValue(0);
    let finishRead!: (value: Map<string, CachedThreadEventPage>) => void;
    loadBatch.mockImplementation(async (_session, _room, ids) => {
      if (ids[0] === '$root-4')
        return new Promise((resolve) => {
          finishRead = resolve;
        });
      return pagesWithReply(ids, true);
    });
    const { publishedSizes, storeSummary } = await mount();
    expect(publishedSizes).toEqual([0, 2]);
    await act(async () => renderer?.unmount());
    await act(async () => finishRead(pages(['$root-4', '$root-5'])));
    expect(publishedSizes).toEqual([0, 2]);
    expect(storeSummary).not.toHaveBeenCalled();
    expect(loadBatch).toHaveBeenCalledTimes(3);
  });

  it('publishes completed batches even when the next cache read never settles', async () => {
    vi.useFakeTimers();
    vi.spyOn(performance, 'now').mockReturnValue(0);
    loadBatch.mockImplementation(async (_session, _room, ids) => {
      if (ids[0] === '$root-4') return new Promise(() => {});
      return pages(ids);
    });
    const { publishedSizes } = await mount();
    expect(publishedSizes).toEqual([0, 2]);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(250);
    });
    expect(publishedSizes).toEqual([0, 2, 4]);
    expect(loadBatch.mock.calls.filter((call) => call[2][0] === '$root-4')).toHaveLength(1);
  });

  it('keeps completed batches when a later read fails and retries remaining roots', async () => {
    vi.spyOn(performance, 'now').mockReturnValue(0);
    let failed = false;
    loadBatch.mockImplementation(async (_session, _room, ids) => {
      if (ids[0] === '$root-4' && !failed) {
        failed = true;
        throw new Error('cache unavailable');
      }
      return pages(ids);
    });
    const { publishedSizes } = await mount();
    expect(publishedSizes).toEqual([0, 2, 4, 8]);
    expect(loadBatch.mock.calls.filter((call) => call[2][0] === '$root-4')).toHaveLength(2);
  });

  it('keeps making progress when live record updates interrupt buffered publication', async () => {
    vi.useFakeTimers();
    vi.spyOn(performance, 'now').mockReturnValue(0);
    loadBatch.mockImplementation(async (_session, _room, ids) => {
      if (ids[0] === '$root-4') return new Promise(() => {});
      return pagesWithReply(ids);
    });
    const { publishedSizes, refresh, getReplyPreviews } = await mount();
    expect(publishedSizes).toEqual([0, 2]);
    const freshRecord = {
      threadRootId: '$root-2',
      status: { lastActivityTs: 2000, replyCount: 1 },
      presentation: { latestReplyPreviewText: 'Newer live reply', messageCount: 1 },
    } as ThreadRecord;
    await refresh(new Map([['$root-2', freshRecord]]));
    expect(publishedSizes).toEqual([0, 2, 4]);
    expect(getReplyPreviews().has('$root-2')).toBe(false);
    await refresh();
    await refresh();
    expect(loadBatch.mock.calls.filter((call) => call[2][0] === '$root-2')).toHaveLength(2);
    expect(loadBatch.mock.calls.filter((call) => call[2][0] === '$root-4')).toHaveLength(1);
  });

  it('derives shared pending results against the latest live record', async () => {
    vi.spyOn(performance, 'now').mockReturnValue(0);
    let finishRead!: (value: Map<string, CachedThreadEventPage>) => void;
    loadBatch.mockImplementation(async (_session, _room, ids) => {
      if (ids[0] === '$root-2')
        return new Promise((resolve) => {
          finishRead ??= resolve;
        });
      return pages(ids);
    });
    const { publishedSizes, refresh, getReplyPreviews } = await mount();
    const freshRecord = {
      threadRootId: '$root-2',
      status: { lastActivityTs: 2000, replyCount: 1 },
      presentation: { latestReplyPreviewText: 'Newer live reply', messageCount: 1 },
    } as ThreadRecord;
    await refresh(new Map([['$root-2', freshRecord]]));
    await act(async () => finishRead(pagesWithReply(['$root-2', '$root-3'])));
    expect(publishedSizes).toEqual([0, 2, 8]);
    expect(getReplyPreviews().has('$root-2')).toBe(false);
    expect(loadBatch.mock.calls.filter((call) => call[2][0] === '$root-2')).toHaveLength(1);
  });

  it('waits for navigation on room open and between hydration batches', async () => {
    vi.useFakeTimers();
    let moving = true;
    const unregister = registerNavigationMotion(() => moving);
    loadBatch.mockImplementation(async (_session, _room, ids) => {
      if (ids[0] === '$root-0') moving = true;
      return pages(ids);
    });
    try {
      const { publishedSizes } = await mount();
      expect(loadBatch).not.toHaveBeenCalled();
      moving = false;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(INTERACTION_IDLE_POLL_MS);
      });
      expect(publishedSizes).toEqual([0, 2]);
      expect(loadBatch).toHaveBeenCalledTimes(1);
      moving = false;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(INTERACTION_IDLE_POLL_MS);
      });
      expect(publishedSizes).toEqual([0, 2, 8]);
    } finally {
      unregister();
    }
  });

  it('reuses shifted and reordered pending reads while isolating sessions and rooms', async () => {
    loadBatch.mockImplementation(() => new Promise(() => {}));
    const { roots, refresh } = await mount();
    roots.splice(0, 2, '$root-1', '$root-0');
    await refresh();
    expect(loadBatch).toHaveBeenCalledTimes(1);
    roots.splice(0, 3, '$root-2', '$root-1', '$root-0');
    await refresh();
    expect(loadBatch.mock.calls[1]?.[2]).toEqual(['$root-2']);
    await refresh(new Map(), { sessionId: 'another-session' });
    await refresh(new Map(), { sessionId: 'another-session', roomId: '!other:example.org' });
    expect(loadBatch.mock.calls.map(([sessionId, roomId]) => [sessionId, roomId])).toEqual([
      ['batching', '!room:example.org'],
      ['batching', '!room:example.org'],
      ['another-session', '!room:example.org'],
      ['another-session', '!other:example.org'],
    ]);
  });
});
