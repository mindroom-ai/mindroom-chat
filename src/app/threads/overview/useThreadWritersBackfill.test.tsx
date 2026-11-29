// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { act, renderHook } from '@testing-library/react';
import { createClient, Room, type IEvent } from 'matrix-js-sdk';
import { afterEach, expect, it, vi } from 'vitest';
import { deleteCacheStoreDb } from '../../event-store/cache/db';
import {
  loadLatestCachedThreadEventsBatch,
  saveThreadEventsToCache,
} from '../../event-store/cache/eventRepository';
import { getThreadWriters } from '../../event-store/threads/threadWriters';
import { afterNextPaint } from '../../lib/nextPaint';
import type { ThreadRecord } from '../../event-store/threads/types';
import {
  useThreadWritersBackfill,
  type UseThreadWritersBackfillOptions,
} from './useThreadWritersBackfill';

vi.mock('../../event-store/cache/eventRepository', async (original) => {
  const repository = await original<typeof import('../../event-store/cache/eventRepository')>();
  return {
    ...repository,
    loadLatestCachedThreadEventsBatch: vi.fn(repository.loadLatestCachedThreadEventsBatch),
  };
});
vi.mock('../../event-store/engine', () => ({ useSyncEngine: () => ({}) }));

const read = vi.mocked(loadLatestCachedThreadEventsBatch);
const sessionId = 'writers-session';
const roomId = '!room:example.org';
const rootId = '$thread';
const ownId = '@reader:example.org';
const middleId = '@middle:example.org';
const optionsFor = (ids: string[]): UseThreadWritersBackfillOptions => {
  const mx = createClient({ baseUrl: 'https://example.org', userId: ownId });
  return {
    room: new Room(roomId, mx, ownId),
    mx,
    sessionId,
    records: new Map(ids.map((id) => [id, { status: { replyCount: 2 } } as ThreadRecord])),
    fetchMissing: false,
    onApplyThreadRelations: vi.fn(),
    onStoreThreadSummary: vi.fn(),
    beginThreadCacheWrite: () => vi.fn(),
  };
};

const message = (event_id: string, sender: string, origin_server_ts: number): Partial<IEvent> => ({
  room_id: roomId,
  type: 'm.room.message',
  event_id,
  sender,
  origin_server_ts,
  content: { msgtype: 'm.text', body: 'Hello' },
});
const replies = [message('$middle-reply', middleId, 2), message('$latest-reply', ownId, 3)].map(
  (event) => ({
    ...event,
    content: { ...event.content, 'm.relates_to': { rel_type: 'm.thread', event_id: rootId } },
  })
);

// Let both the scheduled start and any IndexedDB read it initiated complete.
const flushCacheRead = () =>
  act(async () => {
    await new Promise<void>((resolve) => {
      afterNextPaint(resolve);
    });
    await Promise.all(
      read.mock.results.flatMap((result) => (result.type === 'return' ? [result.value] : []))
    );
  });

const expectWriters = async (room: Room) => {
  await vi.waitFor(() =>
    expect(getThreadWriters(room).get(rootId)).toEqual({
      senderIds: [ownId, middleId],
      complete: true,
    })
  );
  expect(room.getThread(rootId)).toBeNull();
};

afterEach(async () => {
  read.mockReset();
  await deleteCacheStoreDb(sessionId);
});

it('rechecks only the thread that gained cached replies while Compact was away', async () => {
  const options = optionsFor([rootId, '$unchanged']);
  const first = renderHook(() => useThreadWritersBackfill(options));
  await flushCacheRead();
  expect(read).toHaveBeenCalledExactlyOnceWith(sessionId, roomId, [rootId, '$unchanged'], 200);
  expect(getThreadWriters(options.room).size).toBe(0);
  first.unmount();

  await saveThreadEventsToCache(sessionId, roomId, rootId, [], message(rootId, ownId, 1));
  const afterRootOnly = renderHook(() => useThreadWritersBackfill(options));
  await flushCacheRead();
  expect(read).toHaveBeenCalledOnce();
  afterRootOnly.unmount();

  await saveThreadEventsToCache(sessionId, roomId, rootId, replies);
  const reopened = renderHook(() => useThreadWritersBackfill(options));
  await flushCacheRead();
  expect(read).toHaveBeenCalledTimes(2);
  expect(read).toHaveBeenLastCalledWith(sessionId, roomId, [rootId], 200);
  await expectWriters(options.room);
  reopened.unmount();
});

it('rechecks a pre-write read instead of marking its result with the newer version', async () => {
  const repository = await vi.importActual<
    typeof import('../../event-store/cache/eventRepository')
  >('../../event-store/cache/eventRepository');
  read.mockImplementationOnce(async (...args) => {
    const empty = await repository.loadLatestCachedThreadEventsBatch(...args);
    // Let a download commit while the hook is still awaiting this now-stale page.
    await saveThreadEventsToCache(sessionId, roomId, rootId, replies);
    return empty;
  });
  const options = optionsFor([rootId]);
  const view = renderHook(useThreadWritersBackfill, { initialProps: options });
  await flushCacheRead();
  expect(read).toHaveBeenCalledOnce();
  view.rerender({ ...options, records: new Map(options.records) });
  await flushCacheRead();
  expect(read).toHaveBeenCalledTimes(2);
  await expectWriters(options.room);
  view.unmount();
});

it('does not re-read checked threads on remount, but resumes the unfinished batches', async () => {
  vi.useFakeTimers();
  try {
    const ids = Array.from({ length: 17 }, (_, i) => `$thread-${i}`);
    const options = optionsFor(ids);
    const { room } = options;
    read.mockResolvedValue(new Map<string, never>());
    let finishRead!: (pages: Map<string, never>) => void;
    read.mockReturnValueOnce(
      new Promise((resolve) => {
        finishRead = resolve;
      })
    );
    const first = renderHook<void, UseThreadWritersBackfillOptions>(useThreadWritersBackfill, {
      initialProps: { ...options, records: new Map<string, ThreadRecord>() },
      reactStrictMode: true,
    });
    act(() => {
      vi.advanceTimersToNextFrame();
    });
    expect(read).not.toHaveBeenCalled();
    // The first records arrive after the frame. Use the queued task rather than wait another frame.
    first.rerender(options);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(read.mock.calls).toEqual([[options.sessionId, room.roomId, ids.slice(0, 16), 200]]);
    await act(async () => {
      finishRead(new Map<string, never>());
    });
    expect(read).toHaveBeenCalledOnce();
    first.unmount();

    const reopened = renderHook(() => useThreadWritersBackfill(options));
    await act(async () => {
      await vi.runAllTimersAsync();
    });
    expect(read.mock.calls.slice(1)).toEqual([
      [options.sessionId, room.roomId, ids.slice(16), 200],
    ]);
    reopened.unmount();

    renderHook(() => useThreadWritersBackfill({ ...options, sessionId: 'another-session' }));
    await act(async () => {
      await vi.runAllTimersAsync();
    });
    expect(read.mock.calls.slice(2).map(([session, , batch]) => [session, batch])).toEqual([
      ['another-session', ids.slice(0, 16)],
      ['another-session', ids.slice(16)],
    ]);
  } finally {
    vi.useRealTimers();
  }
});
