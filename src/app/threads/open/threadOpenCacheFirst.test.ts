import { captureCacheStoreWriteLease } from '../../event-store/cache/db';
import { type MatrixEvent } from 'matrix-js-sdk';
import { describe, expect, it, vi } from 'vitest';
import {
  makeEvent,
  makeRoom,
  makeTimeline,
} from '../../timeline/test-utils/RoomTimeline.test.shared';
import { buildThreadCacheCoverage } from '../../event-store/cache/threadCacheCoverage';
import type { HydratedThreadCachePage } from '../../event-store/threads/types';
import { runThreadOpenCacheFirst, type ScheduleReconcileFn } from './threadOpenCacheFirst';
import * as timelineDebug from '../../diagnostics/timelineDebug';
import { deferred } from './test-utils/deferred';

const makeDefaultOptions = () => {
  const root = makeEvent('$root', { isThreadRoot: true, ts: 1 });
  const reply = makeEvent('$reply', { threadRootId: '$root', ts: 2 });
  const threadTimeline = makeTimeline([], { backwardToken: 'stale', forwardToken: null });
  const thread = {
    id: '$root',
    rootEvent: root,
    events: [reply],
    getUnfilteredTimelineSet: () => ({
      getLiveTimeline: () => threadTimeline,
    }),
  };
  const room = makeRoom({ liveEvents: [root], threads: [thread] });

  return {
    debugTraceId: 'test',
    notifyEventsChanged: vi.fn(),
    hydrateThreadFromCache: vi.fn(),
    isCurrentThreadOpen: vi.fn(() => true),
    scheduleReconcile: vi.fn<ScheduleReconcileFn>(async () => ({
      repaired: false,
      fetchedCount: 0,
      iterations: 1,
      aborted: false,
    })),
    room,
    setSupplementalThreadEvents: vi.fn(),
    onCacheHydrated: vi.fn(),
    shouldScrollToLatestOnOpen: true,
    threadId: '$root',
    threadTimeline,
  };
};

const cacheLease = captureCacheStoreWriteLease('test');
const makeCompleteCachedPage = (): HydratedThreadCachePage & { cacheLease: typeof cacheLease } => ({
  cacheLease,
  cacheCoverage: buildThreadCacheCoverage({
    eventCount: 2,
    backwardToken: null,
    hasMoreBackward: false,
    relationSnapshotComplete: true,
    snapshotComplete: true,
    tailLoaded: true,
  }),
  events: [{ event_id: '$reply', origin_server_ts: 2 }],
  hasMoreBefore: false,
  rootEvent: { event_id: '$root', origin_server_ts: 1 },
});

describe('runThreadOpenCacheFirst', () => {
  it.each([true, false])(
    'reconciles a completed lookup only for the current visit (still open=%s)',
    async (stillOpen) => {
      const opts = makeDefaultOptions();
      const pending = deferred<void>();
      opts.hydrateThreadFromCache.mockReturnValue(pending.promise);
      const opening = runThreadOpenCacheFirst(opts as never);
      await Promise.resolve();
      expect(opts.hydrateThreadFromCache).toHaveBeenCalledOnce();
      opts.isCurrentThreadOpen.mockReturnValue(stillOpen);
      pending.resolve();
      await opening;
      expect(opts.hydrateThreadFromCache).toHaveBeenCalledOnce();
      expect(opts.scheduleReconcile).toHaveBeenCalledTimes(stillOpen ? 1 : 0);
    }
  );

  it('reports complete cache coverage without mutating the SDK timeline', async () => {
    const opts = makeDefaultOptions();
    const cachedPage = makeCompleteCachedPage();
    opts.hydrateThreadFromCache.mockResolvedValue(cachedPage);

    const result = await runThreadOpenCacheFirst(opts as never);

    expect(result).toBe(cachedPage);
    expect(opts.threadTimeline.setPaginationToken).not.toHaveBeenCalled();
    expect(opts.onCacheHydrated).toHaveBeenCalledWith(true);
    expect(opts.notifyEventsChanged).not.toHaveBeenCalled();
    expect(opts.scheduleReconcile).toHaveBeenCalledTimes(1);
    expect(opts.scheduleReconcile).toHaveBeenCalledWith(
      expect.objectContaining({
        roomId: opts.room.roomId,
        threadId: '$root',
        cachedPage,
      })
    );
  });

  it('returns and reconciles a partial cached page without requesting a pin', async () => {
    const opts = makeDefaultOptions();
    const cachedPage = {
      cacheLease,
      cacheCoverage: buildThreadCacheCoverage({
        eventCount: 2,
        backwardToken: 'next',
        hasMoreBackward: true,
        relationSnapshotComplete: false,
        snapshotComplete: false,
        tailLoaded: true,
      }),
      events: [{ event_id: '$reply', origin_server_ts: 2 }],
      expectedReplyCount: 1,
      hasMoreBefore: true,
      relationSnapshotComplete: false,
      rootEvent: { event_id: '$root', origin_server_ts: 1 },
      snapshotComplete: false,
      tailLoaded: true,
    };
    opts.hydrateThreadFromCache.mockResolvedValue(cachedPage);

    const result = await runThreadOpenCacheFirst(opts as never);

    expect(result).toBe(cachedPage);
    expect(opts.onCacheHydrated).toHaveBeenCalledWith(false);
    expect(opts.scheduleReconcile).toHaveBeenCalledTimes(1);
    const [reconcileArgs] = opts.scheduleReconcile.mock.calls[0]!;
    expect(reconcileArgs.threadId).toBe('$root');
    expect(reconcileArgs.cachedPage).toBe(cachedPage);
  });

  it.each([true, false])('notifies after repair (has rows=%s)', async (hasRows) => {
    const opts = makeDefaultOptions();
    opts.hydrateThreadFromCache.mockResolvedValue(makeCompleteCachedPage());
    await runThreadOpenCacheFirst(opts as never);

    expect(opts.scheduleReconcile).toHaveBeenCalledOnce();
    const { onRepaired } = opts.scheduleReconcile.mock.calls[0]![0];
    expect(onRepaired).toBeDefined();
    const repaired = makeEvent('$edit-v2', {
      threadRootId: '$root',
      ts: 3,
    }) as unknown as MatrixEvent;
    onRepaired?.(hasRows ? [repaired] : [], cacheLease, []);

    if (hasRows)
      expect(opts.setSupplementalThreadEvents).toHaveBeenCalledExactlyOnceWith(
        '$root',
        [repaired],
        cacheLease,
        []
      );
    else expect(opts.setSupplementalThreadEvents).not.toHaveBeenCalled();
    expect(opts.notifyEventsChanged).toHaveBeenCalledOnce();
  });

  it('reconciles a cache miss', async () => {
    const opts = makeDefaultOptions();
    opts.hydrateThreadFromCache.mockResolvedValue(undefined);

    const result = await runThreadOpenCacheFirst(opts as never);

    expect(result).toBeUndefined();
    expect(opts.onCacheHydrated).toHaveBeenCalledWith(false);
    expect(opts.scheduleReconcile).toHaveBeenCalledTimes(1);
    expect(opts.scheduleReconcile).toHaveBeenCalledWith(
      expect.objectContaining({
        roomId: opts.room.roomId,
        threadId: '$root',
        cachedPage: undefined,
      })
    );
  });

  it('paints a complete cache independently of SDK reset conversion', async () => {
    const opts = makeDefaultOptions();
    const error = new Error('token conversion unavailable');
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const trace = vi.spyOn(timelineDebug, 'logTimelineDebug');
    Object.assign(opts.room.getThread('$root')!, {
      flushPendingTimelineReset: vi.fn().mockRejectedValueOnce(error),
    });
    opts.hydrateThreadFromCache.mockResolvedValue({
      cacheLease,
      cacheCoverage: buildThreadCacheCoverage({
        eventCount: 2,
        backwardToken: null,
        hasMoreBackward: false,
        relationSnapshotComplete: true,
        snapshotComplete: true,
        tailLoaded: true,
      }),
      events: [{ event_id: '$reply', origin_server_ts: 2 }],
      hasMoreBefore: false,
      beforeToken: null,
      relationSnapshotComplete: true,
    });
    try {
      await runThreadOpenCacheFirst(opts as never);
      expect(opts.hydrateThreadFromCache).toHaveBeenCalledOnce();
      expect(opts.onCacheHydrated).toHaveBeenCalledWith(true);
      expect(opts.scheduleReconcile).toHaveBeenCalledOnce();
      expect(warning).not.toHaveBeenCalled();
      expect(trace).toHaveBeenCalledWith(opts.debugTraceId, 'thread-cache-hydrate-finished', {
        cacheHit: true,
      });
      expect(trace).not.toHaveBeenCalledWith(opts.debugTraceId, 'thread-cache-hydrate-error');
    } finally {
      warning.mockRestore();
      trace.mockRestore();
    }
  });
});
