import { Activity, useMemo } from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import {
  createClient,
  MatrixEventEvent,
  Room,
  type IEvent,
  type MatrixClient,
  MatrixEvent,
} from 'matrix-js-sdk';
import { DecryptionError, type CryptoBackend } from 'matrix-js-sdk/lib/common-crypto/CryptoBackend';
import { DecryptionFailureCode } from 'matrix-js-sdk/lib/crypto-api';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  loadLatestCachedThreadEventsBatch,
  type CachedThreadEventPage,
} from '../../event-store/cache/eventRepository';
import { revokeRoomCacheStoreWrites } from '../../event-store/cache/db/cacheStoreDb';
import { notifyThreadCacheChanged } from '../../event-store/cache/threadCacheChanges';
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

const pagesWithReply = (ids: readonly string[], summary = false) => {
  const result = pages(ids);
  const page = result.get('$root-2');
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
        'm.relates_to': { rel_type: 'm.thread', event_id: '$root-2' },
      },
    });
  return result;
};

const readFailures = ['rejected', 'missing', 'unreadable'] as const;
const failedRead = (ids: readonly string[], failure: (typeof readFailures)[number]) => {
  if (failure === 'rejected') throw new Error('cache unavailable');
  if (failure === 'missing') return new Map<string, CachedThreadEventPage>();
  const result = pages(ids);
  for (const page of result.values()) {
    Object.defineProperty(page, 'events', {
      get() {
        throw new Error('unreadable cached events');
      },
    });
  }
  return result;
};

const encryptedPages = (roomId: string, ids: readonly string[]) => {
  const result = pages(ids);
  for (const [id, page] of result) {
    const encrypted = (suffix: string, ts: number, relation: Record<string, string>): IEvent => ({
      event_id: `${id}-${suffix}`,
      room_id: roomId,
      origin_server_ts: ts,
      sender: '@agent:example.org',
      type: 'm.room.encrypted',
      unsigned: {},
      content: { session_id: 'test-session', 'm.relates_to': relation },
    });
    const thread = { rel_type: 'm.thread', event_id: id };
    const reply = encrypted('reply', 1, thread);
    const edit = encrypted('final', 2, { rel_type: 'm.replace', event_id: reply.event_id });
    reply.unsigned = { 'm.relations': { 'm.replace': { ...edit, room_id: undefined } } };
    page.events.push(reply, encrypted('title', 3, thread));
  }
  return result;
};

const clearCachedEvent = (event: MatrixEvent) => {
  const id = event.getId();
  const content = id?.endsWith('-title')
    ? {
        msgtype: 'm.notice',
        body: 'Cached title',
        'io.mindroom.thread_summary': { version: 1, summary: 'Cached title' },
      }
    : id?.endsWith('-final')
      ? { 'm.new_content': { msgtype: 'm.text', body: 'Final cached reply' } }
      : { msgtype: 'm.text', body: '' };
  return { clearEvent: { type: 'm.room.message', content } };
};

const supplyCrypto = (
  mx: MatrixClient,
  decryptEvent: CryptoBackend['decryptEvent'],
  eventDecryptor?: object
) => Object.assign(mx, { cryptoBackend: { decryptEvent, eventDecryptor } });

let renderer: ReactTestRenderer | undefined;
afterEach(async () => {
  await act(async () => renderer?.unmount());
  renderer = undefined;
  loadBatch.mockReset();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const mount = async ({
  rootCount = 8,
  batchSize = 2,
  compact = true,
  configureRoom,
}: {
  rootCount?: number;
  batchSize?: number;
  compact?: boolean;
  configureRoom?: (mx: MatrixClient, room: Room) => void;
} = {}) => {
  const mx = createClient({ baseUrl: 'https://example.org', userId: '@self:example.org' });
  const room = new Room('!room:example.org', mx, '@self:example.org');
  mx.store.storeRoom(room);
  configureRoom?.(mx, room);
  const roots = Array.from({ length: rootCount }, (_, index) => `$root-${index}`);
  const initial = new Map(
    roots.map((id) => [
      id,
      {
        threadRootId: id,
        presentation: { rootPreviewText: 'Complete live preview' },
      } as ThreadRecord,
    ])
  );
  const storeSummary = vi.fn();
  const publishedSizes: number[] = [];
  let getRootPreview: (id: string) => string | undefined = () => undefined;
  let replyPreviews: ReadonlyMap<string, string> = new Map();
  function Harness({
    records = initial,
    activeRoom = room,
    sessionId = 'batching',
  }: {
    records?: Map<string, ThreadRecord>;
    activeRoom?: Room;
    sessionId?: string;
  }) {
    const { overviewRefreshCounter } = useThreadOverviewRefreshCounter(
      activeRoom,
      configureRoom ? undefined : '$open-thread'
    );
    const liveRecords = useMemo(
      () => (overviewRefreshCounter ? new Map(records) : records),
      [overviewRefreshCounter, records]
    );
    const cachedMetadata = useThreadOverviewCachedMetadata(activeRoom, sessionId);
    getRootPreview = (id) => cachedMetadata.rows.get(id)?.root?.text;
    replyPreviews = new Map(
      [...cachedMetadata.rows].flatMap(([id, row]) =>
        row.reply?.text ? [[id, row.reply.text] as const] : []
      )
    );
    const size = cachedMetadata.rows.size;
    if (publishedSizes.at(-1) !== size) publishedSizes.push(size);
    useThreadOverviewCacheHydration({
      overviewThreadRootIds: roots,
      overviewThreadMetadataCacheLimit: batchSize,
      room: activeRoom,
      sessionId,
      mx,
      showCompactRoomView: compact,
      threadRecordMap: liveRecords,
      cachedMetadata,
      onStoreThreadSummary: storeSummary,
    });
    return null;
  }
  await act(async () => {
    renderer = create(
      <Activity mode="visible">
        <Harness />
      </Activity>
    );
  });
  return {
    publishedSizes,
    roots,
    storeSummary,
    getReplyPreviews: () => replyPreviews,
    getRootPreview: (id: string) => getRootPreview(id),
    refresh: async (
      records = new Map(initial),
      scope: { sessionId?: string; roomId?: string; hidden?: boolean } = {}
    ) => {
      const activeRoom = scope.roomId ? new Room(scope.roomId, mx, '@self:example.org') : room;
      await act(async () =>
        renderer?.update(
          <Activity mode={scope.hidden ? 'hidden' : 'visible'}>
            <Harness
              records={new Map([...initial, ...records])}
              activeRoom={activeRoom}
              sessionId={scope.sessionId}
            />
          </Activity>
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

  it.each(['visible', 'hidden', 'non-Compact'] as const)(
    'bounds misses and revisits them after a write while %s',
    async (mode) => {
      vi.useFakeTimers();
      const empty = {
        events: [],
        hasMoreBefore: false,
        snapshotComplete: false,
        relationSnapshotComplete: false,
        tailLoaded: false,
      };
      loadBatch.mockImplementation(
        async (_session, _room, ids) => new Map(ids.map((id) => [id, empty]))
      );
      const compact = mode !== 'non-Compact';
      const { roots, refresh, getReplyPreviews } = await mount({ rootCount: 3, compact });
      const incomplete = new Map([
        [roots[1]!, { presentation: { rootPreviewText: 'Thinking...' } } as ThreadRecord],
      ]);
      for (let pass = 0; pass < 4; pass += 1) await refresh(incomplete);
      expect(loadBatch.mock.calls.flatMap(([, , ids]) => ids)).toEqual(
        compact ? [...roots, roots[1], roots[1]] : roots
      );

      if (mode === 'hidden') await refresh(incomplete, { hidden: true });
      loadBatch.mockImplementation(async (_session, _room, ids) => pagesWithReply(ids));
      notifyThreadCacheChanged('batching', '!room:example.org', '$root-2');
      if (mode === 'hidden') {
        await refresh(incomplete);
      } else {
        await act(async () => {
          await vi.advanceTimersByTimeAsync(250);
        });
      }
      expect(getReplyPreviews().get('$root-2')).toBe('Cached reply');
    }
  );

  it('continues a Compact preview retry when only the cache token advances', async () => {
    let reads = 0;
    loadBatch.mockImplementation(async (_session, _room, ids) => {
      reads += 1;
      const result = pages(ids);
      const page = result.get('$root-0')!;
      page.beforeToken = `page-${reads}`;
      if (reads === 3) {
        page.rootEvent = {
          event_id: '$root-0',
          room_id: '!room:example.org',
          sender: '@agent:example.org',
          origin_server_ts: 100,
          type: 'm.room.message',
          content: { msgtype: 'm.text', body: 'Recovered root' },
        };
      }
      return result;
    });
    const { refresh, roots, getRootPreview } = await mount({ rootCount: 1 });
    await refresh(
      new Map([[roots[0]!, { presentation: { rootPreviewText: 'Thinking...' } } as ThreadRecord]])
    );
    expect(loadBatch).toHaveBeenCalledTimes(3);
    expect(getRootPreview('$root-0')).toBe('Recovered root');
  });

  it('reads each cold root exactly once in four-root chunks, even when derivation is slow', async () => {
    vi.useFakeTimers();
    let now = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    vi.spyOn(Room.prototype, 'getThread').mockImplementation(() => {
      now += 13;
      return null;
    });
    loadBatch.mockImplementation(async (_session, _room, ids) => pages(ids));
    const { publishedSizes, roots } = await mount({ rootCount: 24, batchSize: 64 });
    await act(async () => {
      await vi.runAllTimersAsync();
    });
    const chunks = loadBatch.mock.calls.map(([, , ids]) => ids);
    expect(chunks.flat()).toEqual(roots);
    expect(chunks.map((chunk) => chunk.length)).toEqual([4, 4, 4, 4, 4, 4]);
    expect(publishedSizes[1]).toBe(4);
    expect(publishedSizes.at(-1)).toBe(24);
  });

  it('keeps publishing while one thread repeatedly invalidates the cache', async () => {
    vi.useFakeTimers();
    vi.spyOn(performance, 'now').mockImplementation(() => Date.now());
    loadBatch.mockImplementation(async (_session, _room, ids) => {
      await new Promise<void>((resolve) => setTimeout(resolve, 100));
      return pagesWithReply(ids);
    });
    const writes = setInterval(() => {
      notifyThreadCacheChanged('batching', '!room:example.org', '$root-15');
    }, 120);
    try {
      const { publishedSizes, getReplyPreviews } = await mount({ rootCount: 16, batchSize: 64 });
      for (let elapsed = 0; elapsed < 1_200; elapsed += 60) {
        await act(async () => {
          await vi.advanceTimersByTimeAsync(60);
        });
      }
      expect(getReplyPreviews().get('$root-2')).toBe('Cached reply');
      expect(publishedSizes[1]).toBe(4);
      expect(publishedSizes.at(-1)).toBe(16);
    } finally {
      clearInterval(writes);
    }
  });

  it('publishes slow bundled edits without fast cached title decryptions restarting the read', async () => {
    vi.useFakeTimers();
    vi.spyOn(performance, 'now').mockReturnValue(0);
    loadBatch.mockImplementation(async (_session, roomId, ids) => {
      // Like IndexedDB, each read settles in a separate task.
      await new Promise<void>((resolve) => setTimeout(resolve, 10));
      return encryptedPages(roomId, ids);
    });
    const decrypted = vi.fn();
    const { getReplyPreviews, roots } = await mount({
      rootCount: 12,
      batchSize: 64,
      configureRoom: (mx, room) => {
        vi.spyOn(room, 'hasEncryptionStateEvent').mockReturnValue(true);
        mx.on(MatrixEventEvent.Decrypted, decrypted);
        supplyCrypto(mx, async (event) => {
          if (event.getId()?.endsWith('-final')) {
            await new Promise<void>((resolve) => setTimeout(resolve, 40));
          }
          return clearCachedEvent(event);
        });
      },
    });
    // Let each refresh timer commit while the corresponding edit is still decrypting.
    for (let elapsed = 0; elapsed < 160; elapsed += 5) {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5);
      });
    }
    expect.soft(loadBatch.mock.calls.flatMap(([, , ids]) => ids)).toEqual(roots);
    expect.soft(decrypted).not.toHaveBeenCalled();
    expect(getReplyPreviews().size).toBe(12);
    expect(getReplyPreviews().get('$root-11')).toBe('Final cached reply');
  });

  it.each([
    { kind: 'title', unmount: false },
    { kind: 'bundled edit', unmount: false },
    { kind: 'standalone edit', unmount: false },
    { kind: 'bundled edit', unmount: true },
    { kind: 'bundled edit', unmount: 'in flight' },
  ])('waits for a cached $kind key (unmount: $unmount)', async ({ kind, unmount }) => {
    vi.useFakeTimers();
    loadBatch.mockImplementation(async (_session, roomId, ids) => {
      const result = encryptedPages(roomId, ids);
      for (const [id, page] of result) {
        if (kind === 'standalone edit') {
          const reply = page.events.shift()!;
          const edit = reply.unsigned?.['m.relations']?.['m.replace'] as IEvent;
          page.events.push({ ...edit, room_id: roomId });
        }
        page.rootEvent = {
          event_id: id,
          room_id: roomId,
          origin_server_ts: 1,
          sender: '@self:example.org',
          type: 'm.room.message',
          content: { msgtype: 'm.text', body: 'Question' },
        };
      }
      return result;
    });
    const pending = new Set<MatrixEvent>();
    const eventDecryptor = {
      getEventsPendingRoomKey: () => [...pending],
      removeEventFromPendingList: (event: MatrixEvent) => pending.delete(event),
    };
    const waitingId = kind === 'title' ? '$root-0-title' : '$root-0-final';
    let hasKey = false;
    let finishAttempt!: () => void;
    const firstAttempt = new Promise<void>((resolve) => {
      finishAttempt = resolve;
    });
    const decryptEvent: CryptoBackend['decryptEvent'] = async (event) => {
      if (!hasKey && event.getId() === waitingId) {
        pending.add(event);
        if (unmount === 'in flight') await firstAttempt;
        throw new DecryptionError(
          DecryptionFailureCode.HISTORICAL_MESSAGE_NO_KEY_BACKUP,
          'Unavailable'
        );
      }
      pending.delete(event);
      return clearCachedEvent(event);
    };
    const decrypted = vi.fn();
    let liveReply: MatrixEvent | undefined;
    const { publishedSizes, storeSummary, getReplyPreviews } = await mount({
      rootCount: 1,
      configureRoom: (mx, room) => {
        vi.spyOn(room, 'hasEncryptionStateEvent').mockReturnValue(true);
        mx.on(MatrixEventEvent.Decrypted, decrypted);
        supplyCrypto(mx, decryptEvent, eventDecryptor);
        if (kind === 'standalone edit') {
          liveReply = new MatrixEvent({
            room_id: room.roomId,
            event_id: '$root-0-reply',
            origin_server_ts: 1,
            sender: '@agent:example.org',
            type: 'm.room.message',
            content: {
              msgtype: 'm.text',
              body: 'Original reply',
              'm.relates_to': { rel_type: 'm.thread', event_id: '$root-0' },
            },
          });
          room.getUnfilteredTimelineSet().addLiveEvent(liveReply, { addToState: false });
        }
      },
    });
    if (unmount === 'in flight') {
      expect([...pending].map((event) => event.getId())).toEqual([waitingId]);
      await act(async () => renderer?.unmount());
      await act(async () => finishAttempt());
      expect(pending.size).toBe(0);
      return;
    }
    expect(publishedSizes).toEqual([0, 1]);
    if (kind === 'title') {
      expect(getReplyPreviews().get('$root-0')).toBe('Final cached reply');
      expect(storeSummary).not.toHaveBeenCalled();
      // Cache writes can revisit the title before the key arrives. Do not accumulate copies.
      await act(async () => {
        notifyThreadCacheChanged('batching', '!room:example.org', '$root-0');
        await vi.advanceTimersByTimeAsync(250);
      });
    } else {
      expect(getReplyPreviews().get('$root-0')).not.toBe('Final cached reply');
    }
    const readsBeforeKey = kind === 'title' ? 2 : 1;
    expect(loadBatch).toHaveBeenCalledTimes(readsBeforeKey);
    expect.soft([...pending].map((event) => event.getId())).toEqual([waitingId]);

    if (unmount) {
      const copies = [...pending];
      await act(async () => renderer?.unmount());
      expect(pending.size).toBe(0);
      expect(copies.map((event) => event.listenerCount(MatrixEventEvent.Decrypted))).toEqual([0]);
      return;
    }

    hasKey = true;
    await act(async () => {
      // As Rust crypto does on a room-key update, retry only its pending event objects.
      for (const event of [...pending]) {
        void event.attemptDecryption({ decryptEvent } as CryptoBackend);
      }
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(250);
    });
    if (kind === 'title') {
      expect(storeSummary).toHaveBeenCalledWith(
        '$root-0',
        expect.objectContaining({ summaryText: 'Cached title' })
      );
    } else {
      expect(getReplyPreviews().get('$root-0')).toBe('Final cached reply');
    }
    if (liveReply) expect(liveReply.getContent().body).toBe('Original reply');
    expect(decrypted).not.toHaveBeenCalled();
    expect(loadBatch).toHaveBeenCalledTimes(readsBeforeKey + 1);
    expect(pending.size).toBe(0);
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

  it.each(readFailures)('keeps completed batches and retries a later %s read', async (failure) => {
    vi.spyOn(performance, 'now').mockReturnValue(0);
    let failed = false;
    loadBatch.mockImplementation(async (_session, _room, ids) => {
      if (ids[0] === '$root-4' && !failed) {
        failed = true;
        return failedRead(ids, failure);
      }
      return pages(ids);
    });
    const { publishedSizes } = await mount();
    expect(publishedSizes).toEqual([0, 2, failure === 'rejected' ? 4 : 6, 8]);
    expect(loadBatch.mock.calls.filter((call) => call[2][0] === '$root-4')).toHaveLength(2);
  });

  it.each(readFailures)('keeps a warm root invalidated after a %s reread', async (failure) => {
    vi.useFakeTimers();
    loadBatch.mockImplementation(async (_session, _room, ids) => pages(ids));
    const { publishedSizes, refresh, getReplyPreviews } = await mount({ rootCount: 3 });
    expect(publishedSizes.at(-1)).toBe(3);

    loadBatch.mockImplementationOnce(async (_session, _room, ids) => failedRead(ids, failure));
    notifyThreadCacheChanged('batching', '!room:example.org', '$root-2');
    await act(async () => {
      await vi.runOnlyPendingTimersAsync();
    });
    expect(loadBatch.mock.calls.at(-1)?.[2]).toEqual(['$root-2']);
    expect(loadBatch).toHaveBeenCalledTimes(3);

    loadBatch.mockImplementation(async (_session, _room, ids) => pagesWithReply(ids));
    await refresh();
    expect(loadBatch).toHaveBeenCalledTimes(4);
    expect(getReplyPreviews().get('$root-2')).toBe('Cached reply');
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
      presentation: {
        rootPreviewText: 'Complete live preview',
        latestReplyPreviewText: 'Newer live reply',
        messageCount: 1,
      },
    } as ThreadRecord;
    await refresh(new Map([['$root-2', freshRecord]]));
    expect(publishedSizes).toEqual([0, 2, 4]);
    expect(getReplyPreviews().get('$root-2')).toBe('Cached reply');
    await refresh();
    await refresh();
    expect(loadBatch.mock.calls.filter((call) => call[2][0] === '$root-2')).toHaveLength(2);
    expect(loadBatch.mock.calls.filter((call) => call[2][0] === '$root-4')).toHaveLength(1);
  });

  it.each([false, true])(
    'rejects pending reads after a room clear (restart: %s)',
    async (restart) => {
      let finish!: (pages: Map<string, CachedThreadEventPage>) => void;
      loadBatch
        .mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              finish = resolve;
            })
        )
        .mockResolvedValue(new Map());
      const { refresh, roots, storeSummary, publishedSizes } = await mount({
        rootCount: 3,
        batchSize: 3,
      });
      revokeRoomCacheStoreWrites('batching', '!room:example.org');
      if (restart) await refresh();
      await act(async () => finish(pagesWithReply(roots, true)));
      expect.soft(storeSummary).not.toHaveBeenCalled();
      expect(publishedSizes).toEqual([0]);
      if (restart) expect(loadBatch).toHaveBeenCalledTimes(2);
    }
  );

  it('keeps shared pending observations independent of newer live records', async () => {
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
      presentation: {
        rootPreviewText: 'Complete live preview',
        latestReplyPreviewText: 'Newer live reply',
        messageCount: 1,
      },
    } as ThreadRecord;
    await refresh(new Map([['$root-2', freshRecord]]));
    await act(async () => finishRead(pagesWithReply(['$root-2', '$root-3'])));
    expect(publishedSizes).toEqual([0, 2, 8]);
    expect(getReplyPreviews().get('$root-2')).toBe('Cached reply');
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
