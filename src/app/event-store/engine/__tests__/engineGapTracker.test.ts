/**
 * ISSUE-207 P3.2: engineGapTracker.
 *
 * Covers: TimelineReset on the room's UNFILTERED timelineSet →
 * mark + dispatch limited-sync job; TimelineReset on a thread
 * timelineSet → ignored (not a gap event); Sync→PREPARED → startup
 * jobs only for rooms with durable markers; left rooms excluded;
 * probe counter increments. Jobs go straight to the executor's
 * `enqueue`; per-room coalescing lives in the executor.
 */

import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import {
  ClientEvent,
  createClient,
  Direction,
  MatrixError,
  MemoryStore,
  RoomEvent,
  SyncState,
  type EventTimelineSet,
  type MatrixClient,
  type Room,
} from 'matrix-js-sdk';
import { logger } from 'matrix-js-sdk/lib/logger';
import { THREAD_RELATION_TYPE } from 'matrix-js-sdk/lib/models/thread';
import { SyncApi } from 'matrix-js-sdk/lib/sync';
import type { ISyncResponse } from 'matrix-js-sdk/lib/sync-accumulator';
import { createEngineGapTracker, type GapFillJob } from '../engineGapTracker';
import { createSessionId } from '../../../matrix/session/sessions';
import { deferred } from '../../../threads/open/test-utils/deferred';
import { runThreadOpenSdkBootstrap } from '../../../threads/open/threadOpenSdkBootstrap';
import { createBackfillScheduler } from '../backfillScheduler';
import { createGapFillExecutor } from '../gapFillExecutor';
import { createSyncEngine } from '../syncEngine';
import { getCacheProbeSnapshot, resetCacheProbe } from '../../cache/cacheProbe';
import {
  deleteCacheStoreDb,
  hasUnsavedRoomCacheGap,
  loadLatestCachedRoomEvents,
  loadRoomTailDiscontinuity,
  saveRoomEventsToCacheCommitted,
  loadRoomCacheGap,
  revokeCacheStoreWrites,
  type CachedRoomEventPage,
} from '../../cache/db';

const makeRoom = ({
  roomId,
  membership = 'join',
  paginationToken = null,
  unfiltered,
}: {
  roomId: string;
  membership?: string;
  paginationToken?: string | null;
  unfiltered?: EventTimelineSet;
}): Room => {
  const timelineSet =
    unfiltered ?? ({ __id: `${roomId}:unfiltered` } as unknown as EventTimelineSet);
  return {
    roomId,
    getMyMembership: () => membership,
    getLiveTimeline: () =>
      ({
        getPaginationToken: (dir: Direction) =>
          dir === Direction.Backward ? paginationToken : null,
      }) as never,
    getUnfilteredTimelineSet: () => timelineSet,
  } as unknown as Room;
};

describe('createEngineGapTracker (ISSUE-207 P3.2)', () => {
  const defaultMarkDiscontinuity = async (
    _sessionId: string,
    _roomId: string,
    marker: { markedAt: number; prevBatch?: string | null; generation?: string }
  ) => marker;
  const markDiscontinuity = vi.fn(defaultMarkDiscontinuity);
  const loadCachedTail = vi.fn(async (): Promise<CachedRoomEventPage> => ({
    events: [],
    hasMoreBefore: false,
  }));

  beforeEach(() => {
    resetCacheProbe();
    markDiscontinuity.mockReset();
    markDiscontinuity.mockImplementation(defaultMarkDiscontinuity);
    loadCachedTail.mockReset();
    loadCachedTail.mockResolvedValue({ events: [], hasMoreBefore: false });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    resetCacheProbe();
  });

  it('marks the room and enqueues a limited-sync job on TimelineReset for the unfiltered timelineSet', async () => {
    const enqueued: GapFillJob[] = [];
    const room = makeRoom({ roomId: '!a', paginationToken: 'batch-1' });
    loadCachedTail.mockResolvedValueOnce({
      events: [{ event_id: '$pre-gap-tail', origin_server_ts: 1 }],
      hasMoreBefore: false,
    });
    const tracker = createEngineGapTracker({
      mx: {} as unknown as MatrixClient,
      sessionId: 'session',
      enqueueGapFill: (job) => enqueued.push(job),
      markDiscontinuity,
      loadCachedTail,
      now: () => 1000,
    });

    tracker.handleTimelineReset(room, room.getUnfilteredTimelineSet(), false);
    await vi.waitFor(() => expect(markDiscontinuity).toHaveBeenCalledTimes(1));
    await markDiscontinuity.mock.results[0]!.value;
    await Promise.resolve();

    expect(markDiscontinuity).toHaveBeenCalledWith('session', '!a', {
      markedAt: 1000,
      prevBatch: 'batch-1',
      generation: '1000:batch-1',
      nextToken: 'batch-1',
      overlapEventIds: ['$pre-gap-tail'],
    });
    expect(enqueued).toEqual([
      {
        roomId: '!a',
        reason: 'limited-sync',
        markedAt: 1000,
        prevBatch: 'batch-1',
        generation: '1000:batch-1',
      },
    ]);
    expect(getCacheProbeSnapshot().gapFillsEnqueued).toBe(1);
  });

  it('does not commit a failed pre-gap tail read as an empty boundary', async () => {
    const room = makeRoom({ roomId: '!a', paginationToken: 'batch-1' });
    loadCachedTail.mockRejectedValueOnce(new Error('read failed'));
    const tracker = createEngineGapTracker({
      mx: {} as unknown as MatrixClient,
      sessionId: 'session',
      enqueueGapFill: () => undefined,
      markDiscontinuity,
      loadCachedTail,
      now: () => 1000,
    });

    tracker.handleTimelineReset(room, room.getUnfilteredTimelineSet(), false);
    await vi.waitFor(() => expect(markDiscontinuity).toHaveBeenCalledTimes(1));

    // [] durably means "no cached boundary existed"; a failed read must leave
    // the boundary unset so the executor takes its own guarded snapshot.
    expect(markDiscontinuity).toHaveBeenCalledWith('session', '!a', {
      markedAt: 1000,
      prevBatch: 'batch-1',
      generation: '1000:batch-1',
      nextToken: 'batch-1',
      overlapEventIds: undefined,
    });
  });

  it('ignores TimelineReset on non-unfiltered timelineSets (thread resets are not gap events)', () => {
    const enqueued: GapFillJob[] = [];
    const room = makeRoom({ roomId: '!a' });
    const tracker = createEngineGapTracker({
      mx: {} as unknown as MatrixClient,
      sessionId: 'session',
      enqueueGapFill: (job) => enqueued.push(job),
      markDiscontinuity,
    });

    const differentSet = { __id: 'thread-set' } as unknown as EventTimelineSet;
    tracker.handleTimelineReset(room, differentSet, false);

    expect(markDiscontinuity).not.toHaveBeenCalled();
    expect(enqueued).toHaveLength(0);
  });

  it('ignores TimelineReset with a missing room or timelineSet (defensive)', () => {
    const enqueued: GapFillJob[] = [];
    const tracker = createEngineGapTracker({
      mx: {} as unknown as MatrixClient,
      sessionId: 'session',
      enqueueGapFill: (job) => enqueued.push(job),
      markDiscontinuity,
    });

    tracker.handleTimelineReset(undefined, undefined, false);
    tracker.handleTimelineReset(makeRoom({ roomId: '!a' }), undefined, false);
    tracker.handleTimelineReset(
      undefined,
      { __id: 'anything' } as unknown as EventTimelineSet,
      false
    );

    expect(enqueued).toHaveLength(0);
  });

  it('enqueues startup jobs only for joined rooms with durable markers', async () => {
    const enqueued: GapFillJob[] = [];
    const joinedA = makeRoom({ roomId: '!join-a', paginationToken: 'ta' });
    const joinedB = makeRoom({ roomId: '!join-b', paginationToken: null });
    const leftC = makeRoom({ roomId: '!left-c', membership: 'leave', paginationToken: 'tc' });
    const invitedD = makeRoom({ roomId: '!invited-d', membership: 'invite' });

    const mx = {
      getRooms: () => [joinedA, joinedB, leftC, invitedD],
    } as unknown as MatrixClient;

    const loadRoomDiscontinuities = vi.fn().mockResolvedValue(
      new Map([
        [
          '!join-a',
          {
            markedAt: 1000,
            prevBatch: 'ta',
            nextToken: 'ta-checkpoint',
            generation: 'gap-a',
          },
        ],
        ['!left-c', { markedAt: 1500, prevBatch: 'tc', generation: 'gap-c' }],
      ])
    );
    const tracker = createEngineGapTracker({
      mx,
      sessionId: 'session',
      enqueueGapFill: (job) => enqueued.push(job),
      markDiscontinuity,
      loadRoomDiscontinuities,
    });

    await tracker.handleSyncPrepared();
    expect(loadRoomDiscontinuities).toHaveBeenCalledTimes(1);
    expect(loadRoomDiscontinuities).toHaveBeenCalledWith('session', ['!join-a', '!join-b']);

    expect(enqueued).toEqual([
      {
        roomId: '!join-a',
        reason: 'startup',
        markedAt: 1000,
        prevBatch: 'ta-checkpoint',
        generation: 'gap-a',
      },
    ]);
    expect(getCacheProbeSnapshot().gapFillsEnqueued).toBe(1);
  });

  it('a limited-sync reset after a startup resume dispatches a newer job for the executor to coalesce', async () => {
    const enqueued: GapFillJob[] = [];
    const room = makeRoom({ roomId: '!a', paginationToken: 'batch-1' });
    const mx = { getRooms: () => [room] } as unknown as MatrixClient;
    const tracker = createEngineGapTracker({
      mx,
      sessionId: 'session',
      enqueueGapFill: (job) => enqueued.push(job),
      markDiscontinuity,
      loadCachedTail,
      loadRoomDiscontinuities: async () =>
        new Map([['!a', { markedAt: 2000, prevBatch: 'old-batch' }]]),
      now: () => 3000,
    });

    await tracker.handleSyncPrepared();
    tracker.handleTimelineReset(room, room.getUnfilteredTimelineSet(), false);
    await vi.waitFor(() => expect(markDiscontinuity).toHaveBeenCalledTimes(1));
    await markDiscontinuity.mock.results[0]!.value;
    await Promise.resolve();

    // Both jobs dispatch; the executor keeps the one with the newest
    // markedAt, so the later reset supersedes the startup resume.
    expect(enqueued.map((job) => job.reason)).toEqual(['startup', 'limited-sync']);
    expect(enqueued[1]!.prevBatch).toBe('batch-1');
    expect(enqueued[1]!.markedAt).toBeGreaterThan(enqueued[0]!.markedAt);
  });

  it('retains and retries a limited-sync job until its marker is durable', async () => {
    vi.useFakeTimers();
    const enqueued: GapFillJob[] = [];
    const room = makeRoom({ roomId: '!a', paginationToken: 'batch-1' });
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    markDiscontinuity
      .mockRejectedValueOnce(new Error('blocked cache'))
      .mockImplementationOnce(async (_sessionId, _roomId, marker) => marker);
    const tracker = createEngineGapTracker({
      mx: {} as MatrixClient,
      sessionId: 'session',
      enqueueGapFill: (job) => enqueued.push(job),
      markDiscontinuity,
      loadCachedTail,
      now: () => 1000,
    });

    tracker.handleTimelineReset(room, room.getUnfilteredTimelineSet());
    await vi.waitFor(() => expect(consoleError).toHaveBeenCalledTimes(1));
    expect(enqueued).toEqual([]);

    await vi.advanceTimersByTimeAsync(1_000);
    expect(enqueued).toEqual([
      {
        roomId: '!a',
        reason: 'limited-sync',
        markedAt: 1000,
        prevBatch: 'batch-1',
        generation: '1000:batch-1',
      },
    ]);
    tracker.stop();
  });

  it('keeps cache readers off the gap from the reset until its marker is durable', async () => {
    const noMarker = async () => undefined;
    let commit: (() => void) | undefined;
    markDiscontinuity.mockImplementationOnce(
      (_sessionId, _roomId, marker) =>
        new Promise((resolve) => {
          commit = () => resolve(marker);
        })
    );
    const tracker = createEngineGapTracker({
      mx: {} as MatrixClient,
      sessionId: 'held-session',
      enqueueGapFill: () => undefined,
      markDiscontinuity,
      loadCachedTail,
      now: () => 1000,
    });
    const room = makeRoom({ roomId: '!held', paginationToken: 'batch-1' });

    tracker.handleTimelineReset(room, room.getUnfilteredTimelineSet());
    expect(await loadRoomCacheGap('held-session', '!held', noMarker)).toBeDefined();
    await vi.waitFor(() => expect(commit).toBeDefined());
    expect(await loadRoomCacheGap('held-session', '!held', noMarker)).toBeDefined();

    commit?.();
    await vi.waitFor(async () =>
      expect(await loadRoomCacheGap('held-session', '!held', noMarker)).toBeUndefined()
    );
    tracker.stop();
  });

  it('lets go of an unsaved gap when the tracker stops', async () => {
    const noMarker = async () => undefined;
    markDiscontinuity.mockImplementationOnce(() => new Promise(() => undefined));
    const tracker = createEngineGapTracker({
      mx: {} as MatrixClient,
      sessionId: 'stopped-session',
      enqueueGapFill: () => undefined,
      markDiscontinuity,
      loadCachedTail,
    });
    const room = makeRoom({ roomId: '!stopped', paginationToken: 'batch-1' });

    tracker.handleTimelineReset(room, room.getUnfilteredTimelineSet());
    tracker.handleTimelineReset(room, room.getUnfilteredTimelineSet());
    expect(await loadRoomCacheGap('stopped-session', '!stopped', noMarker)).toBeDefined();
    tracker.stop();
    expect(await loadRoomCacheGap('stopped-session', '!stopped', noMarker)).toBeUndefined();
  });

  it('lets go of an unsaved gap whose room cache was cleared meanwhile', async () => {
    const noMarker = async () => undefined;
    let readTail: ((page: { events: never[]; hasMoreBefore: boolean }) => void) | undefined;
    loadCachedTail.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          readTail = resolve;
        })
    );
    const tracker = createEngineGapTracker({
      mx: {} as MatrixClient,
      sessionId: 'cleared-session',
      enqueueGapFill: () => undefined,
      markDiscontinuity,
      loadCachedTail,
    });
    const room = makeRoom({ roomId: '!cleared', paginationToken: 'batch-1' });

    tracker.handleTimelineReset(room, room.getUnfilteredTimelineSet());
    expect(await loadRoomCacheGap('cleared-session', '!cleared', noMarker)).toBeDefined();
    revokeCacheStoreWrites('cleared-session');
    readTail?.({ events: [], hasMoreBefore: false });

    await vi.waitFor(async () =>
      expect(await loadRoomCacheGap('cleared-session', '!cleared', noMarker)).toBeUndefined()
    );
    expect(markDiscontinuity).not.toHaveBeenCalled();
    tracker.stop();
  });

  it('cancels an undurable marker retry when the tracker stops', async () => {
    vi.useFakeTimers();
    const enqueued: GapFillJob[] = [];
    const room = makeRoom({ roomId: '!a', paginationToken: 'batch-1' });
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    markDiscontinuity.mockRejectedValue(new Error('blocked cache'));
    const tracker = createEngineGapTracker({
      mx: {} as MatrixClient,
      sessionId: 'session',
      enqueueGapFill: (job) => enqueued.push(job),
      markDiscontinuity,
      loadCachedTail,
    });

    tracker.handleTimelineReset(room, room.getUnfilteredTimelineSet());
    await vi.waitFor(() => expect(consoleError).toHaveBeenCalledTimes(1));
    tracker.stop();
    await vi.advanceTimersByTimeAsync(60_000);

    expect(markDiscontinuity).toHaveBeenCalledTimes(1);
    expect(enqueued).toEqual([]);
  });

  it('does not enqueue a stale marker after a newer reset supersedes it', async () => {
    const enqueued: GapFillJob[] = [];
    const firstRoom = makeRoom({ roomId: '!a', paginationToken: 'batch-1' });
    const secondRoom = makeRoom({ roomId: '!a', paginationToken: 'batch-2' });
    let resolveFirst:
      ((marker: { markedAt: number; prevBatch?: string | null }) => void) | undefined;
    markDiscontinuity
      .mockImplementationOnce(
        async () =>
          new Promise((resolve) => {
            resolveFirst = resolve;
          })
      )
      .mockImplementationOnce(defaultMarkDiscontinuity);
    const now = vi.fn().mockReturnValueOnce(1000).mockReturnValueOnce(2000);
    const tracker = createEngineGapTracker({
      mx: {} as MatrixClient,
      sessionId: 'session',
      enqueueGapFill: (job) => enqueued.push(job),
      markDiscontinuity,
      loadCachedTail,
      now,
    });

    tracker.handleTimelineReset(firstRoom, firstRoom.getUnfilteredTimelineSet());
    await vi.waitFor(() => expect(markDiscontinuity).toHaveBeenCalledTimes(1));
    tracker.handleTimelineReset(secondRoom, secondRoom.getUnfilteredTimelineSet());
    resolveFirst?.({ markedAt: 1000, prevBatch: 'batch-1' });
    await vi.waitFor(() => {
      expect(enqueued).toEqual([
        {
          roomId: '!a',
          reason: 'limited-sync',
          markedAt: 2000,
          prevBatch: 'batch-2',
          generation: '2000:batch-2',
        },
      ]);
    });
    tracker.stop();
  });

  it('shares the pre-gap boundary when a newer reset supersedes a pending mark', async () => {
    const enqueued: GapFillJob[] = [];
    const firstRoom = makeRoom({ roomId: '!a', paginationToken: 'batch-1' });
    const secondRoom = makeRoom({ roomId: '!a', paginationToken: 'batch-2' });
    let resolveBoundary:
      | ((page: {
          events: { event_id: string; origin_server_ts: number }[];
          hasMoreBefore: boolean;
        }) => void)
      | undefined;
    loadCachedTail.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveBoundary = resolve;
        })
    );
    const now = vi.fn().mockReturnValueOnce(1000).mockReturnValueOnce(2000);
    const tracker = createEngineGapTracker({
      mx: {} as MatrixClient,
      sessionId: 'session',
      enqueueGapFill: (job) => enqueued.push(job),
      markDiscontinuity,
      loadCachedTail,
      now,
    });

    tracker.handleTimelineReset(firstRoom, firstRoom.getUnfilteredTimelineSet());
    tracker.handleTimelineReset(secondRoom, secondRoom.getUnfilteredTimelineSet());

    expect(loadCachedTail).toHaveBeenCalledTimes(1);
    resolveBoundary?.({
      events: [{ event_id: '$pre-gap-tail', origin_server_ts: 1 }],
      hasMoreBefore: false,
    });

    await vi.waitFor(() => {
      expect(markDiscontinuity).toHaveBeenCalledTimes(1);
      expect(markDiscontinuity).toHaveBeenCalledWith('session', '!a', {
        markedAt: 2000,
        prevBatch: 'batch-2',
        generation: '2000:batch-2',
        nextToken: 'batch-2',
        overlapEventIds: ['$pre-gap-tail'],
      });
    });
    expect(enqueued).toEqual([
      {
        roomId: '!a',
        reason: 'limited-sync',
        markedAt: 2000,
        prevBatch: 'batch-2',
        generation: '2000:batch-2',
      },
    ]);
    tracker.stop();
  });

  it('serializes multi-room resets in FIFO order without stalling other rooms on retry backoff', async () => {
    vi.useFakeTimers();
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const enqueued: GapFillJob[] = [];
    const tailOrder: string[] = [];
    let inFlight = 0;
    let maxInFlight = 0;
    const serialLoadCachedTail = vi.fn(
      async (_sessionId: string, roomId: string): Promise<CachedRoomEventPage> => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        tailOrder.push(roomId);
        await Promise.resolve();
        inFlight -= 1;
        return {
          events: [{ event_id: `$tail-${roomId}`, origin_server_ts: 1 }],
          hasMoreBefore: false,
        };
      }
    );
    markDiscontinuity
      .mockRejectedValueOnce(new Error('transient idb failure'))
      .mockImplementation(defaultMarkDiscontinuity);

    const tracker = createEngineGapTracker({
      mx: {} as MatrixClient,
      sessionId: 'serial-session',
      enqueueGapFill: (job) => enqueued.push(job),
      markDiscontinuity,
      loadCachedTail: serialLoadCachedTail,
      now: () => 1000,
    });

    const r1 = makeRoom({ roomId: '!r1', paginationToken: 'b1' });
    const r2 = makeRoom({ roomId: '!r2', paginationToken: 'b2' });
    const r3 = makeRoom({ roomId: '!r3', paginationToken: 'b3' });
    tracker.handleTimelineReset(r1, r1.getUnfilteredTimelineSet());
    tracker.handleTimelineReset(r2, r2.getUnfilteredTimelineSet());
    tracker.handleTimelineReset(r3, r3.getUnfilteredTimelineSet());

    // Only !r1 started synchronously; !r2 and !r3 wait in the single-flight FIFO queue.
    expect(tailOrder).toEqual(['!r1']);
    await vi.waitFor(() => expect(enqueued.map((job) => job.roomId)).toEqual(['!r2', '!r3']));

    expect(maxInFlight).toBe(1);
    expect(tailOrder).toEqual(['!r1', '!r2', '!r3']);
    expect(consoleError).toHaveBeenCalledTimes(1);

    // !r1 retries on backoff without re-reading loadCachedTail.
    await vi.advanceTimersByTimeAsync(1_000);
    expect(enqueued.map((job) => job.roomId)).toEqual(['!r2', '!r3', '!r1']);
    expect(tailOrder).toEqual(['!r1', '!r2', '!r3']);
    tracker.stop();
  });

  it('stops retrying on VersionError while keeping the unsaved gap hold and invoking onVersionError', async () => {
    vi.useFakeTimers();
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const enqueued: GapFillJob[] = [];
    const onVersionError = vi.fn();
    markDiscontinuity.mockRejectedValue(new DOMException('newer schema', 'VersionError'));

    const tracker = createEngineGapTracker({
      mx: {} as MatrixClient,
      sessionId: 'version-error-session',
      enqueueGapFill: (job) => enqueued.push(job),
      markDiscontinuity,
      loadCachedTail,
      onVersionError,
      now: () => 1000,
    });

    const room = makeRoom({ roomId: '!a', paginationToken: 'batch-1' });
    tracker.handleTimelineReset(room, room.getUnfilteredTimelineSet());

    await vi.waitFor(() => expect(onVersionError).toHaveBeenCalledTimes(1));
    expect(hasUnsavedRoomCacheGap('version-error-session', '!a')).toBe(true);
    expect(consoleError).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(60_000);
    expect(markDiscontinuity).toHaveBeenCalledTimes(1);
    expect(onVersionError).toHaveBeenCalledTimes(1);
    expect(enqueued).toEqual([]);

    tracker.stop();
    expect(hasUnsavedRoomCacheGap('version-error-session', '!a')).toBe(false);
  });
});

describe('new joined rooms from SDK sync', () => {
  const baseUrl = 'https://join-gap.example.test';
  const reader = '@reader:example.test';
  const roomId = '!room:example.test';
  const sessionId = createSessionId(baseUrl, reader);
  const message = (event_id: string, origin_server_ts: number) => ({
    event_id,
    origin_server_ts,
    sender: reader,
    type: 'm.room.message',
    content: { msgtype: 'm.text', body: event_id },
  });
  const before = message('$before', 2);
  const missed = message('$missed', 3);
  const live = message('$live', 4);
  const joined = (...events: (typeof live)[]) => ({
    summary: { 'm.heroes': [] },
    ephemeral: { events: [] },
    account_data: { events: [] },
    unread_notifications: {},
    state: {
      events: [
        {
          event_id: '$joined',
          origin_server_ts: 1,
          sender: reader,
          state_key: reader,
          type: 'm.room.member',
          content: { membership: 'join' },
        },
      ],
    },
    timeline: { events, prev_batch: 'before-live', limited: true },
  });
  const cachedIds = async () =>
    (await loadLatestCachedRoomEvents(sessionId, roomId, 10)).events.map((event) => event.event_id);

  const setup = (saved: 'absent' | 'without-room' | 'with-room', { withPrevBatch = true } = {}) => {
    const store = new MemoryStore();
    if (saved !== 'absent') {
      vi.spyOn(store, 'getSavedSyncToken').mockResolvedValue('saved');
      vi.spyOn(store, 'getSavedSync').mockResolvedValue({
        accountData: [],
        nextBatch: 'saved',
        roomsData: {
          join: saved === 'with-room' ? { [roomId]: joined(before) } : {},
          invite: {},
          leave: {},
          knock: {},
        },
      });
    }
    const requests: URL[] = [];
    const sync = deferred<Response>();
    const messages = deferred<Response>();
    const mx = createClient({
      baseUrl,
      userId: reader,
      accessToken: 'fixture',
      store,
      timelineSupport: true,
      fetchFn: (input) => {
        const url = new URL(String(input));
        requests.push(url);
        if (url.pathname.endsWith('/sync')) {
          return requests.filter((request) => request.pathname === url.pathname).length === 1
            ? sync.promise
            : new Promise(() => undefined);
        }
        if (url.pathname.endsWith('/messages')) return messages.promise;
        if (url.pathname.endsWith('/versions'))
          return Promise.resolve(Response.json({ versions: ['v1.11'] }));
        if (url.pathname.endsWith('/filter'))
          return Promise.resolve(Response.json({ filter_id: 'fixture' }));
        return Promise.resolve(Response.json({}));
      },
    });
    const scheduler = createBackfillScheduler({ mx });
    const executor = createGapFillExecutor({
      mx,
      sessionId,
      scheduler,
      pageAllowance: () => 200,
      reservePage: () => ({ limit: 200, settle: () => undefined }),
      canSavePage: async () => true,
    });
    const loadCachedTail = vi.fn(loadLatestCachedRoomEvents);
    const gapTracker = createEngineGapTracker({
      mx,
      sessionId,
      loadCachedTail,
      enqueueGapFill: executor.enqueue,
    });
    const engine = createSyncEngine({ mx, gapTracker });
    const firstTimeline = vi.fn(() => ({
      held: hasUnsavedRoomCacheGap(sessionId, roomId),
      stored: !!mx.getRoom(roomId),
    }));
    mx.once(RoomEvent.Timeline, firstTimeline);
    engine.start();
    onTestFinished(async () => {
      executor.stop();
      engine.stop();
      scheduler.abortAll();
      mx.stopClient();
      await deleteCacheStoreDb(sessionId);
    });
    return {
      mx,
      loadCachedTail,
      firstTimeline,
      request: (name: string) => requests.find((url) => url.pathname.endsWith(name)),
      deliver: (...events: (typeof live)[]) => {
        const room = joined(...events);
        const liveRoom = withPrevBatch ? room : { ...room, timeline: { events } };
        sync.resolve(
          Response.json({ next_batch: 'live', rooms: { join: { [roomId]: liveRoom } } })
        );
      },
      deliverHistory: (
        history: { chunk: (typeof live)[]; end?: string } = {
          chunk: [missed, before],
          end: 'earlier',
        }
      ) => messages.resolve(Response.json(history)),
    };
  };

  it.each(['without-room', 'absent'] as const)(
    'marks and fills a gap with saved sync %s',
    async (saved) => {
      const fixture = setup(saved);
      expect(await saveRoomEventsToCacheCommitted(sessionId, roomId, [before])).toBe(true);
      await fixture.mx.startClient();
      await vi.waitFor(() => expect(fixture.request('/sync')).toBeDefined());
      expect(fixture.request('/sync')?.searchParams.get('since')).toBe(
        saved === 'absent' ? null : 'saved'
      );
      expect(fixture.mx.getRoom(roomId)).toBeNull();

      fixture.deliver(live);
      await vi.waitFor(async () =>
        expect(await loadRoomTailDiscontinuity(sessionId, roomId)).toMatchObject({
          prevBatch: 'before-live',
          overlapEventIds: ['$before'],
        })
      );
      await vi.waitFor(() =>
        expect(fixture.request('/messages')?.searchParams.get('from')).toBe('before-live')
      );

      fixture.deliverHistory();
      await vi.waitFor(async () => {
        expect(await loadRoomCacheGap(sessionId, roomId)).toBeUndefined();
        expect(await cachedIds()).toContain('$missed');
      });
    }
  );

  it('clears a new room gap at the start of history without overlap or prev_batch', async () => {
    const fixture = setup('without-room', { withPrevBatch: false });
    expect(await saveRoomEventsToCacheCommitted(sessionId, roomId, [before])).toBe(true);
    await fixture.mx.startClient();
    await vi.waitFor(() => expect(fixture.mx.getSyncState()).toBe(SyncState.Prepared));

    fixture.deliver(live);
    await vi.waitFor(() =>
      expect(fixture.request('/messages')?.searchParams.has('from')).toBe(false)
    );
    expect(await loadRoomTailDiscontinuity(sessionId, roomId)).toMatchObject({
      overlapEventIds: ['$before'],
    });

    fixture.deliverHistory({ chunk: [missed] });
    await vi.waitFor(async () => {
      expect(await loadRoomTailDiscontinuity(sessionId, roomId)).toBeUndefined();
      expect(await cachedIds()).toContain('$missed');
    });
  });

  it('holds the room before any timeline event and writes no live event until the marker commits', async () => {
    const fixture = setup('without-room');
    const tail = deferred<CachedRoomEventPage>();
    fixture.loadCachedTail.mockReturnValueOnce(tail.promise);
    expect(await saveRoomEventsToCacheCommitted(sessionId, roomId, [before])).toBe(true);
    await fixture.mx.startClient();
    await vi.waitFor(() => expect(fixture.mx.getSyncState()).toBe(SyncState.Prepared));

    fixture.deliver(live);
    await vi.waitFor(() => expect(fixture.mx.getRoom(roomId)).not.toBeNull());
    expect(fixture.firstTimeline.mock.results[0]?.value).toEqual({ held: true, stored: false });
    expect(await loadRoomTailDiscontinuity(sessionId, roomId)).toBeUndefined();
    expect(await cachedIds()).toEqual(['$before']);

    tail.resolve({ events: [before], hasMoreBefore: false });
    await vi.waitFor(async () => expect(await cachedIds()).toEqual(['$before', '$live']));
    expect(await loadRoomTailDiscontinuity(sessionId, roomId)).toBeDefined();
  });

  it('leaves an older saved-sync timeline alone even when later rows are cached', async () => {
    const fixture = setup('with-room');
    expect(await saveRoomEventsToCacheCommitted(sessionId, roomId, [live])).toBe(true);
    await fixture.mx.startClient();
    await vi.waitFor(() => expect(fixture.mx.getSyncState()).toBe(SyncState.Prepared));
    expect(
      fixture.mx
        .getRoom(roomId)
        ?.getLiveTimeline()
        .getEvents()
        .map((event) => event.getId())
    ).toEqual(['$before']);
    expect(fixture.firstTimeline.mock.results[0]?.value).toEqual({ held: false, stored: false });
    expect(fixture.loadCachedTail).not.toHaveBeenCalled();
    expect(await loadRoomCacheGap(sessionId, roomId)).toBeUndefined();
  });

  it.each(['empty', 'overlapping'] as const)(
    'releases the hold without marking a join with %s cache',
    async (cache) => {
      const fixture = setup('without-room');
      if (cache === 'overlapping') {
        expect(await saveRoomEventsToCacheCommitted(sessionId, roomId, [before])).toBe(true);
      }
      await fixture.mx.startClient();
      await vi.waitFor(() => expect(fixture.mx.getSyncState()).toBe(SyncState.Prepared));

      fixture.deliver(...(cache === 'overlapping' ? [before, live] : [live]));
      await vi.waitFor(async () => expect(await cachedIds()).toContain('$live'));
      expect(fixture.firstTimeline.mock.results[0]?.value).toEqual({ held: true, stored: false });
      expect(fixture.loadCachedTail).toHaveBeenCalledTimes(1);
      expect(await loadRoomCacheGap(sessionId, roomId)).toBeUndefined();
      expect(fixture.request('/messages')).toBeUndefined();
    }
  );
});

describe('limited leaves from SDK sync', () => {
  const userId = '@reader:example.test';
  const baseUrl = 'https://leave-gap.example.test';
  const roomId = '!room:example.test';
  const sessionId = createSessionId(baseUrl, userId);
  const message = (event_id: string, origin_server_ts: number) => ({
    event_id,
    origin_server_ts,
    sender: userId,
    type: 'm.room.message',
    content: { msgtype: 'm.text', body: event_id },
  });
  const first = message('$first', 2);
  const before = message('$before', 3);
  const missed = message('$missed', 4);
  const leftTail = message('$left-tail', 5);
  const rejoined = message('$rejoined', 6);

  const makeSyncClient = () => {
    const mx = createClient({ baseUrl, userId, timelineSupport: true });
    const api = new SyncApi(mx, {}, { logger, canResetEntireTimeline: () => false });
    let nextSyncToken = 'initial';
    const apply = async (
      membership: 'join' | 'leave' | undefined,
      prevBatch: string | null,
      ...events: (typeof before)[]
    ) => {
      const oldSyncToken = nextSyncToken;
      nextSyncToken = `batch-${membership}-${prevBatch ?? 'initial'}`;
      const data: ISyncResponse = {
        next_batch: nextSyncToken,
        account_data: { events: [] },
        rooms: {
          join: {},
          leave: {},
          invite: {},
          knock: {},
        },
      };
      if (membership) {
        data.rooms[membership] = {
          [roomId]: {
            summary: { 'm.heroes': [] },
            ephemeral: { events: [] },
            account_data: { events: [] },
            unread_notifications: {},
            state_after: {
              events: [
                {
                  event_id: `$membership-${nextSyncToken}`,
                  origin_server_ts: 1,
                  sender: userId,
                  state_key: userId,
                  type: 'm.room.member',
                  content: { membership },
                },
              ],
            },
            timeline: { events, prev_batch: prevBatch, limited: prevBatch !== null },
          },
        };
      }
      await api['processSyncResponse']({ oldSyncToken, nextSyncToken, catchingUp: false }, data);
    };
    return { mx, apply };
  };

  const prepare = async () => {
    const { mx, apply } = makeSyncClient();
    await apply('join', null, first, before);
    const room = mx.getRoom(roomId)!;
    const original = room.getLiveTimeline();
    const resets = vi.fn();
    room.on(RoomEvent.TimelineReset, resets);
    const notifications = vi.spyOn(mx, 'resetNotifTimelineSet');
    const liveIds = () =>
      room
        .getLiveTimeline()
        .getEvents()
        .map((event) => event.getId());
    return { mx, room, apply, original, resets, notifications, liveIds };
  };

  it('resets on a disjoint limited leave and resumes that gap from a later limited join', async () => {
    const { mx, room, apply, original, resets, notifications, liveIds } = await prepare();
    const pendingHistory = deferred<{ chunk: (typeof before)[] }>();
    const messages = vi
      .spyOn(mx, 'createMessagesRequest')
      .mockImplementation(() => pendingHistory.promise);
    const scheduler = createBackfillScheduler({ mx });
    const executor = createGapFillExecutor({
      mx,
      sessionId,
      scheduler,
      pageAllowance: () => 200,
      reservePage: () => ({ limit: 200, settle: () => undefined }),
      canSavePage: async () => true,
    });
    const engine = createSyncEngine({
      mx,
      gapTracker: createEngineGapTracker({ mx, sessionId, enqueueGapFill: executor.enqueue }),
    });
    onTestFinished(async () => {
      executor.stop();
      engine.stop();
      scheduler.abortAll();
      await deleteCacheStoreDb(sessionId);
    });
    expect(await saveRoomEventsToCacheCommitted(sessionId, roomId, [first, before])).toBe(true);
    engine.start();
    mx.emit(ClientEvent.Sync, SyncState.Syncing, null);

    await apply('leave', 'before-leave', leftTail);
    expect(room.getMyMembership()).toBe('leave');
    expect(resets).toHaveBeenCalledTimes(1);
    expect(notifications).toHaveBeenCalledTimes(1);
    expect(liveIds()).toEqual(['$left-tail']);
    expect(original.getEvents().map((event) => event.getId())).toEqual(['$first', '$before']);
    expect(original.getPaginationToken(Direction.Forward)).toBe('batch-join-initial');
    expect(room.getLiveTimeline().getPaginationToken(Direction.Backward)).toBe('before-leave');
    const cachedIds = async () =>
      (await loadLatestCachedRoomEvents(sessionId, roomId, 10)).events.map(
        (event) => event.event_id
      );
    await vi.waitFor(async () => expect(await cachedIds()).toContain('$left-tail'));
    expect(await loadRoomTailDiscontinuity(sessionId, roomId)).toMatchObject({
      prevBatch: 'before-leave',
      overlapEventIds: ['$first', '$before'],
    });

    await apply('join', 'before-rejoin', rejoined);
    // The fill waits while out of the room, so the first request follows the rejoin.
    await vi.waitFor(() =>
      expect(messages.mock.calls.map((call) => call[1])).toEqual(['before-rejoin'])
    );
    expect(await loadRoomTailDiscontinuity(sessionId, roomId)).toMatchObject({
      prevBatch: 'before-rejoin',
      overlapEventIds: ['$first', '$before'],
    });
    pendingHistory.resolve({ chunk: [leftTail, missed, before] });
    await vi.waitFor(async () => {
      expect(await loadRoomTailDiscontinuity(sessionId, roomId)).toBeUndefined();
      expect(await cachedIds()).toContain('$missed');
    });
  });

  it('resumes the saved leave gap after restarting and rejoining with overlap', async () => {
    const { mx, apply } = await prepare();
    const engine = createSyncEngine({ mx });
    const { mx: restartedMx, apply: applyRestarted } = makeSyncClient();
    const restartedEngine = createSyncEngine({
      mx: restartedMx,
      connection: {
        getSnapshot: () => ({ connected: true, unmetered: true }),
        subscribe: () => () => undefined,
      },
    });
    onTestFinished(async () => {
      engine.stop();
      restartedEngine.stop();
      await deleteCacheStoreDb(sessionId);
    });

    expect(await saveRoomEventsToCacheCommitted(sessionId, roomId, [first, before])).toBe(true);
    engine.start();
    mx.emit(ClientEvent.Sync, SyncState.Syncing, null);
    await apply('leave', 'before-leave', leftTail);
    const cachedIds = async () =>
      (await loadLatestCachedRoomEvents(sessionId, roomId, 10)).events.map(
        (event) => event.event_id
      );
    await vi.waitFor(async () => expect(await cachedIds()).toContain('$left-tail'));
    expect(await loadRoomTailDiscontinuity(sessionId, roomId)).toMatchObject({
      prevBatch: 'before-leave',
      overlapEventIds: ['$first', '$before'],
    });
    engine.stop();

    const messages = vi
      .spyOn(restartedMx, 'createMessagesRequest')
      .mockImplementation(async (_room, from) => ({
        start: from ?? '',
        chunk: from === 'before-leave' ? [missed, before] : [],
      }));
    restartedEngine.start();
    await applyRestarted(undefined, null);
    restartedMx.emit(ClientEvent.Sync, SyncState.Prepared, null);
    expect(restartedMx.getRoom(roomId)).toBeNull();
    expect(messages).not.toHaveBeenCalled();

    await applyRestarted('join', 'before-rejoin', leftTail, rejoined);
    await vi.waitFor(() =>
      expect(messages.mock.calls.map((call) => call[1])).toContain('before-leave')
    );
    await vi.waitFor(async () => {
      expect(await cachedIds()).toContain('$missed');
      expect(await loadRoomTailDiscontinuity(sessionId, roomId)).toBeUndefined();
    });
  });

  it.each([true, false])(
    'opens and pages back after refused leave conversions (flushed while left: %s)',
    async (flushWhileLeft) => {
      const { mx, room, apply } = await prepare();
      vi.spyOn(mx, 'supportsThreads').mockReturnValue(true);
      const root = room.findEventById(first.event_id)!;
      const thread = room.createThread(first.event_id, root, [], false);
      await thread.initialize();
      const old = thread.liveTimeline;
      const messages = vi
        .spyOn(mx, 'createMessagesRequest')
        .mockRejectedValue(new MatrixError({ errcode: 'M_FORBIDDEN' }, 403));

      await apply('leave', 'before-leave', leftTail);
      expect(messages.mock.calls.map(([, from, , direction]) => [from, direction])).toEqual([
        ['before-leave', Direction.Forward],
        ['batch-join-initial', Direction.Backward],
      ]);
      if (flushWhileLeft) await expect(thread.flushPendingTimelineReset()).resolves.toBeUndefined();
      expect(thread.liveTimeline === old).toBe(!flushWhileLeft);

      await apply('join', null, rejoined);
      const reply = {
        ...missed,
        room_id: roomId,
        content: {
          ...missed.content,
          'm.relates_to': { rel_type: THREAD_RELATION_TYPE.name, event_id: first.event_id },
        },
      };
      const http = vi
        .spyOn(mx.http, 'authedRequest')
        .mockResolvedValue({ chunk: [reply], next_batch: 'older' });
      const onBootstrap = vi.fn();
      await expect(
        runThreadOpenSdkBootstrap({
          mx,
          room,
          threadId: thread.id,
          isMounted: () => true,
          onBootstrap,
          debugTraceId: undefined,
          shouldScrollToLatestOnOpen: true,
          persistThreadEventCache: vi.fn(),
          setSupplementalThreadEvents: vi.fn(),
        })
      ).resolves.toBe(true);
      expect(onBootstrap).not.toHaveBeenCalledWith({ kind: 'load-error' });
      const pages = http.mock.calls.map(([, path]) => new URL(path, baseUrl));
      expect(pages.map(({ pathname }) => pathname)).toEqual([
        expect.stringContaining('/relations/'),
      ]);
      expect(pages.map(({ searchParams }) => searchParams.get('from'))).toEqual(['before-leave']);
      expect(thread.liveTimeline.getEvents().map((event) => event.getId())).toContain('$missed');
      expect(old.getPaginationToken(Direction.Forward)).toBe('batch-join-initial');
      expect(messages).toHaveBeenCalledTimes(2);
    }
  );

  it('appends only new events after the newest live overlap on a limited leave', async () => {
    const { room, apply, original, resets, notifications, liveIds } = await prepare();
    await apply('leave', 'before-leave', first, missed, before, leftTail);
    expect(room.getMyMembership()).toBe('leave');
    expect(room.getLiveTimeline()).toBe(original);
    expect(liveIds()).toEqual(['$first', '$before', '$left-tail']);
    expect(resets).not.toHaveBeenCalled();
    expect(notifications).not.toHaveBeenCalled();
  });
});
