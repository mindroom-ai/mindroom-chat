// @vitest-environment jsdom
import { act, renderHook } from '@testing-library/react';
import { createClient, type Room } from 'matrix-js-sdk';
import { expect, it, vi } from 'vitest';
import type { ThreadRecord } from '../../event-store/threads/types';
import {
  useThreadWritersBackfill,
  type UseThreadWritersBackfillOptions,
} from './useThreadWritersBackfill';

const read = vi.hoisted(() =>
  vi
    .fn<
      (
        ...args: [session: string, roomId: string, ids: string[], limit: number]
      ) => Promise<Map<string, never>>
    >()
    .mockResolvedValue(new Map<string, never>())
);
vi.mock('../../event-store/cache/eventRepository', () => ({
  loadLatestCachedThreadEventsBatch: read,
}));
vi.mock('../../event-store/engine', () => ({ useSyncEngine: () => ({}) }));

it('does not re-read checked threads on remount, but resumes the unfinished batches', async () => {
  vi.useFakeTimers();
  try {
    const room = { roomId: '!room:example.org', getThread: () => undefined } as unknown as Room;
    const ids = Array.from({ length: 17 }, (_, i) => `$thread-${i}`);
    const records = new Map(ids.map((id) => [id, { status: { replyCount: 2 } } as ThreadRecord]));
    const options: UseThreadWritersBackfillOptions = {
      room,
      mx: createClient({ baseUrl: 'https://example.org' }),
      sessionId: 'session',
      records,
      fetchMissing: false,
      onApplyThreadRelations: vi.fn(),
      onStoreThreadSummary: vi.fn(),
      beginThreadCacheWrite: () => vi.fn(),
    };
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
