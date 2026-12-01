// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { act, cleanup, render, renderHook, waitFor } from '@testing-library/react';
import {
  ClientEvent,
  createClient,
  Direction,
  MatrixEvent,
  MatrixEventEvent,
  Room,
  RoomEvent,
  SyncState,
  type IEvent,
  type MatrixClient,
} from 'matrix-js-sdk';
import { useMemo, type ReactNode } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import * as cacheDb from '../../event-store/cache/db';
import {
  clearRoomCachedContent,
  deleteCacheStoreDb,
  saveRoomEventsToCache,
} from '../../event-store/cache/db';
import { markRoomTailDiscontinuity } from '../../event-store/cache/db/cacheStoreDiscontinuity';
import {
  loadCachedStandaloneRootsForRoom,
  loadCachedThreadRootsForRoom,
  loadLatestCachedRoomEvents,
} from '../../event-store/cache/eventRepository';
import { updateRoomOfflineProgress } from '../../event-store/cache/db/cacheStoreMeta';
import { SyncEngineProvider } from '../../event-store/engine/engineContext';
import { createBackfillScheduler } from '../../event-store/engine/backfillScheduler';
import { createGapFillExecutor } from '../../event-store/engine/gapFillExecutor';
import { revokeRoomCacheStoreWrites } from '../../event-store/cache/db/cacheStoreDb';
import { isRenderableEvent } from '../../event-store/timeline/roomTimelineEvents';
import { createRoomOfflineController } from '../../event-store/engine/roomOffline';
import { initialSnapshot } from '../../event-store/engine/roomOfflineState';
import { createSyncEngine } from '../../event-store/engine/syncEngine';
import type { SyncEngine } from '../../event-store/engine/types';
import { buildCompactZeroReplyRootData } from '../../event-store/threads/compactThreadRootData';
import {
  findRoomStandaloneRootEvent,
  getRoomStandaloneRoots,
  loadRoomStandaloneRoots,
  getRoomStandaloneRootsStatus,
  notifyStandaloneRootRecovery,
  subscribeRoomStandaloneRoots,
} from '../../event-store/threads/roomStandaloneRoots';
import {
  buildThreadRecordMap,
  createThreadRecordChanges,
  type ThreadRecordChanges,
} from '../../event-store/threads/threadRecord';
import { buildPerTagStateKey, RESOLVED_TAG } from '../../event-store/threads/threadTags';
import { MatrixClientProvider } from '../../matrix/hooks/useMatrixClient';
import { runThreadOpenSdkBootstrap } from '../open/threadOpenSdkBootstrap';
import { setThreadResolved } from '../tags/useMutateThreadTags';
import { useRoomThreadResolutionMap } from '../tags/useRoomThreadTags';
import { CompactRoomView } from './CompactRoomView';
import { useRoomStandaloneRoots } from './useRoomStandaloneRoots';
import { buildThreadRootEventMap, withStandaloneThreadRoots } from './useThreadIndex';

vi.mock('../../lib/nextPaint', async (original) => ({
  ...(await original<typeof import('../../lib/nextPaint')>()),
  afterNextPaint: (run: () => void) => {
    const timer = setTimeout(run, 0);
    return () => clearTimeout(timer);
  },
}));

const roomId = '!room:example.org';
const userId = '@writer:example.org';
const sessionId = 'standalone-room-test';
const text = (eventId: string, ts: number): IEvent => ({
  event_id: eventId,
  origin_server_ts: ts,
  type: 'm.room.message',
  unsigned: {},
  room_id: roomId,
  sender: userId,
  content: { msgtype: 'm.text', body: 'Sample question' },
});
const messages = (count: number, offset = 0) =>
  Array.from({ length: count }, (_, i) => text(`$question${i + offset}`, 30_000 - i - offset));

afterEach(async () => {
  cleanup();
  vi.restoreAllMocks();
  await deleteCacheStoreDb(sessionId);
});

const setup = (status: ReturnType<typeof initialSnapshot>['status'] = 'limited') => {
  const mx = createClient({
    baseUrl: 'https://example.org',
    userId,
    accessToken: 'test-token',
    timelineSupport: true,
  });
  const room = new Room(roomId, mx, userId, { timelineSupport: true });
  mx.getRoom = (id) => (id === roomId ? room : null);
  const request = vi.spyOn(mx, 'createMessagesRequest');
  const offlineListeners = new Set<() => void>();
  const offline = {
    isHistoryDownloadActive: () => status === 'saving',
    subscribe: (_id: string, notify: () => void) => {
      offlineListeners.add(notify);
      return () => {
        offlineListeners.delete(notify);
      };
    },
  };
  const engine = {
    offline,
    sessionId,
    mx,
  } as unknown as SyncEngine;
  const wrapper = ({ children }: { children: ReactNode }) => (
    <SyncEngineProvider engine={engine}>{children}</SyncEngineProvider>
  );
  return {
    mx,
    room,
    request,
    wrapper,
    commit: (events: readonly MatrixEvent[]) => notifyStandaloneRootRecovery(room, events),
    status: (next: typeof status) => {
      status = next;
      offlineListeners.forEach((notify) => notify());
    },
    options: {
      mx,
      room,
      sessionId,
      offline,
      signal: new AbortController().signal,
    },
  };
};

const pendingMessages = () => {
  type Page = Awaited<ReturnType<MatrixClient['createMessagesRequest']>>;
  let resolve!: (page: Page) => void;
  const promise = new Promise<Page>((finish) => {
    resolve = finish;
  });
  return { promise, resolve };
};

const startSyncEngine = (mx: ReturnType<typeof createClient>, room: Room) => {
  const handleLiveEvent = vi.fn();
  const engine = createSyncEngine({
    mx,
    connection: {
      getSnapshot: () => ({ connected: true, unmetered: false }),
      subscribe: () => () => undefined,
    },
    writeThrough: { handleLiveEvent, flush: vi.fn() },
    gapTracker: {
      handleTimelineReset: vi.fn(), // Gap filling defers and never commits a page.
      handleSyncPrepared: vi.fn().mockResolvedValue(undefined),
      stop: vi.fn(),
    },
  });
  vi.spyOn(mx, 'getSyncState').mockReturnValue(SyncState.Syncing);
  mx.reEmitter.reEmit(room, [RoomEvent.TimelineReset]);
  engine.start();
  return engine;
};

it('discovers 614 resolved roots and one older open root from IDB with no network or remount scan', async () => {
  const { mx, room, request, wrapper } = setup();
  const now = Date.now();
  const roots = Array.from({ length: 615 }, (_, i) => text(`$question${i}`, now - i));
  const tags = roots.slice(0, -1).map((root, i): IEvent => ({
    ...text(`$tag${i}`, root.origin_server_ts + 1),
    type: 'com.mindroom.thread.tags',
    state_key: root.event_id,
    content: { tags: { resolved: { set_by: userId, set_at: '2026-01-01T00:00:00Z' } } },
  }));
  room.currentState.setStateEvents(tags.map((tag) => new MatrixEvent(tag)));
  room
    .getLiveTimeline()
    .getEvents()
    .push(...roots.slice(0, 40).map((root) => new MatrixEvent(root)));
  await saveRoomEventsToCache(sessionId, roomId, [...roots, ...tags], null);
  const cursor = vi.spyOn(IDBIndex.prototype, 'openCursor');
  const first = renderHook(() => useRoomStandaloneRoots(room, true), { wrapper });
  await waitFor(() => expect(first.result.current.settled).toBe(true));
  expect(first.result.current.standaloneRoots).toHaveLength(615);
  expect(first.result.current.hasMore).toBe(false);
  first.unmount();
  const scans = cursor.mock.calls.length;
  const second = renderHook(() => useRoomStandaloneRoots(room, true), { wrapper });
  expect(second.result.current.standaloneRoots).toHaveLength(615);

  const memory = { current: new Map() };
  function Compact() {
    const { standaloneRoots } = useRoomStandaloneRoots(room, true);
    const threadResolutionMap = useRoomThreadResolutionMap(room);
    const { ids, records } = useMemo(() => {
      const entries = withStandaloneThreadRoots([], room, [], standaloneRoots, () => true);
      const data = buildCompactZeroReplyRootData({
        room,
        roomSurfaceEntries: entries,
        knownThreadRootIds: [],
      });
      const records = buildThreadRecordMap({
        room,
        threadRootIds: data.ids,
        threadRootEventMap: buildThreadRootEventMap(entries, data.indexMap),
        threadResolutionMap,
        currentUserId: userId,
      });
      return { ids: data.ids, records };
    }, [standaloneRoots, threadResolutionMap]);
    return (
      <CompactRoomView
        room={room}
        threadRootIds={ids}
        threadRecordMap={records}
        compactRoomScrollStateRef={memory}
        onThreadClick={vi.fn()}
        sectionsNow={now}
        columnsMode
      />
    );
  }
  const { container } = render(
    <MatrixClientProvider value={mx}>
      <Compact />
    </MatrixClientProvider>,
    { wrapper }
  );
  const count = (id: string) =>
    container.querySelector(`[data-workflow-count="${id}"]`)?.lastElementChild?.textContent;
  const openColumn = () => container.querySelector('[data-compact-column="needsYou"]');
  expect(count('done')).toBe('614');
  expect(count('needsYou')).toBe('1');
  expect(openColumn()?.querySelector('[data-thread-root-id="$question614"]')).toBeInstanceOf(
    HTMLElement
  );

  const tag = tags[40]!;
  const rootId = tag.state_key!;
  const stateKey = buildPerTagStateKey(rootId, RESOLVED_TAG);
  const send = vi.spyOn(mx, 'sendStateEvent').mockResolvedValue({ event_id: '$unresolved' });
  expect(room.findEventById(rootId)).toBeUndefined();
  await act(async () => {
    await setThreadResolved(mx, room, rootId, false);
    room.currentState.setStateEvents([
      new MatrixEvent({ ...tag, event_id: '$unresolved', state_key: stateKey, content: {} }),
    ]);
  });
  expect(send).toHaveBeenCalledWith(roomId, tag.type, {}, stateKey);
  await waitFor(() => expect(count('done')).toBe('613'));
  expect(count('needsYou')).toBe('2');
  expect(openColumn()?.querySelector('[data-thread-root-id="$question40"]')).toBeInstanceOf(
    HTMLElement
  );
  expect(cursor).toHaveBeenCalledTimes(scans);
  expect(request).not.toHaveBeenCalled();
});

it('resumes the committed offline cursor, uses a wire filter, and does not persist discovered pages', async () => {
  const { request, options, room } = setup();
  room.getLiveTimeline().setPaginationToken('live-edge', Direction.Backward);
  await saveRoomEventsToCache(sessionId, roomId, messages(200), 'edge');
  await updateRoomOfflineProgress(sessionId, roomId, { nextToken: 'edge' });
  request
    .mockResolvedValueOnce({ start: 'edge', end: 'more', chunk: messages(200, 200) })
    .mockResolvedValueOnce({ start: 'more', end: 'last', chunk: messages(200, 400) })
    .mockResolvedValueOnce({ start: 'last', chunk: messages(15, 600) });
  await loadRoomStandaloneRoots(options);
  expect(request.mock.calls.map(([, from]) => from)).toEqual(['edge', 'more', 'last']);
  expect(request.mock.calls[0]?.slice(2, 4)).toEqual([200, Direction.Backward]);
  expect(request.mock.calls[0]?.[4]?.getDefinition()).toEqual({
    room: { timeline: { types: ['m.room.message', 'm.room.encrypted'] } },
  });
  expect(getRoomStandaloneRoots(room)).toHaveLength(615);
  expect(await loadLatestCachedRoomEvents(sessionId, roomId, 1_000)).toMatchObject({
    beforeToken: 'edge',
  });
  expect((await loadLatestCachedRoomEvents(sessionId, roomId, 1_000)).events).toHaveLength(200);
  expect(await loadCachedThreadRootsForRoom(sessionId, roomId)).toEqual([]);
  expect(room.getLiveTimeline().getEvents()).toEqual([]);
});

it('owns its filtered continuation across a cache gap, ignoring the offline cursor', async () => {
  const { room, options, request } = setup();
  const cached = text('$cached', 20);
  const live = text('$live', 100);
  await saveRoomEventsToCache(sessionId, roomId, [cached, live], 'edge');
  await updateRoomOfflineProgress(sessionId, roomId, { nextToken: 'offline-edge' });
  await markRoomTailDiscontinuity(sessionId, roomId, {
    markedAt: 80,
    overlapEventIds: ['$cached'],
  });
  room.getLiveTimeline().setPaginationToken('live-edge', Direction.Backward);
  request
    .mockResolvedValueOnce({ start: 'live-edge', end: 'gap', chunk: [live, text('$gap-new', 61)] })
    .mockResolvedValueOnce({ start: 'gap', end: 'overlap', chunk: [text('$gap-old', 50), cached] })
    .mockResolvedValueOnce({ start: 'overlap', chunk: [text('$old', 10)] });
  await loadRoomStandaloneRoots(options);
  expect(request.mock.calls.map(([, from]) => from)).toEqual(['live-edge', 'gap', 'overlap']);
  expect(getRoomStandaloneRoots(room).map((event) => event.getId())).toEqual([
    '$live',
    '$gap-new',
    '$gap-old',
    '$cached',
    '$old',
  ]);
});

it('scans from the live edge even when a disconnected cached page reached the room start', async () => {
  const { room, options, request } = setup();
  const old = text('$old', 10);
  await saveRoomEventsToCache(
    sessionId,
    roomId,
    [{ ...text('$create', 1), type: 'm.room.create', state_key: '' }, old],
    null
  );
  room.getLiveTimeline().setPaginationToken('live-edge', Direction.Backward);
  request.mockResolvedValueOnce({ start: 'live-edge', chunk: [text('$middle', 20), old] });
  await loadRoomStandaloneRoots(options);
  expect(request.mock.calls.map(([, from]) => from)).toEqual(['live-edge']);
  expect(getRoomStandaloneRoots(room).map((event) => event.getId())).toEqual(['$middle', '$old']);
  expect(getRoomStandaloneRootsStatus(room)).toBe('complete');
});

it('falls back to filtered SDK history when IndexedDB is unavailable', async () => {
  const { room, options, request } = setup();
  room.getLiveTimeline().setPaginationToken('live-edge', Direction.Backward);
  request.mockResolvedValueOnce({ start: 'live-edge', chunk: [text('$older', 50)] });
  vi.stubGlobal('indexedDB', undefined);
  try {
    await expect(loadCachedStandaloneRootsForRoom({ sessionId, roomId })).resolves.toBeUndefined();
    await loadRoomStandaloneRoots(options);
    expect(request.mock.calls.map(([, from]) => from)).toEqual(['live-edge']);
    expect(request.mock.lastCall?.[4]?.getDefinition()).toEqual({
      room: { timeline: { types: ['m.room.message', 'm.room.encrypted'] } },
    });
    expect(getRoomStandaloneRoots(room).map((event) => event.getId())).toEqual(['$older']);
    expect(getRoomStandaloneRootsStatus(room)).toBe('complete');
  } finally {
    vi.unstubAllGlobals();
  }
});

it('keeps held roots and falls back to the live cursor after a cache read throws', async () => {
  const { room, options, request, commit } = setup();
  await saveRoomEventsToCache(sessionId, roomId, [text('$cached', 100)], null);
  await updateRoomOfflineProgress(sessionId, roomId, { exhausted: true });
  await loadRoomStandaloneRoots(options);
  expect(getRoomStandaloneRootsStatus(room)).toBe('complete');
  room.getLiveTimeline().setPaginationToken('live-edge', Direction.Backward);
  request.mockResolvedValueOnce({ start: 'live-edge', chunk: [text('$older', 50)] });
  vi.spyOn(IDBIndex.prototype, 'openCursor').mockImplementationOnce(() => {
    throw new Error('cache read failed');
  });
  commit([]);
  await loadRoomStandaloneRoots(options);
  expect(request.mock.calls.map(([, from]) => from)).toEqual(['live-edge']);
  expect(getRoomStandaloneRoots(room).map((event) => event.getId())).toEqual(['$cached', '$older']);
  expect(getRoomStandaloneRootsStatus(room)).toBe('complete');
});

it('does not request a null live cursor while waiting for sync or at the room start', async () => {
  const { room, options, request } = setup();
  await loadRoomStandaloneRoots(options);
  expect(getRoomStandaloneRootsStatus(room)).toBe('loading');
  await room.addLiveEvents([new MatrixEvent(text('$first', 10))], { addToState: false });
  expect(room.getLiveTimeline().getPaginationToken(Direction.Backward)).toBeNull();
  await loadRoomStandaloneRoots(options);
  expect(getRoomStandaloneRootsStatus(room)).toBe('complete');
  expect(request).not.toHaveBeenCalled();
});

it('reopens a settled reader on an unfiltered timeline reset without a recovery commit', async () => {
  const { mx, room, request, wrapper } = setup();
  const engine = startSyncEngine(mx, room);
  try {
    room.getLiveTimeline().setPaginationToken('old-live-edge', Direction.Backward);
    request.mockResolvedValueOnce({ start: 'old-live-edge', chunk: [text('$old', 20)] });
    const { result } = renderHook(() => useRoomStandaloneRoots(room, true), { wrapper });
    await waitFor(() => expect(result.current.settled).toBe(true));
    const roots = result.current.standaloneRoots;
    const pending = pendingMessages();
    request.mockReturnValueOnce(pending.promise);
    act(() => room.resetLiveTimeline('new-live-edge', null));
    expect(result.current.loading).toBe(true);
    expect(result.current.standaloneRoots).toBe(roots);
    await waitFor(() => expect(request.mock.lastCall?.[1]).toBe('new-live-edge'));
    pending.resolve({ start: 'new-live-edge', chunk: [text('$between', 30)] });
    await waitFor(() => expect(result.current.settled).toBe(true));
    expect(result.current.standaloneRoots.map((event) => event.getId())).toEqual([
      '$between',
      '$old',
    ]);
    expect((await loadLatestCachedRoomEvents(sessionId, roomId, 10)).events).toEqual([]);
  } finally {
    engine.stop();
  }
});

it.each(['error', 'space'] as const)(
  'resumes filtered discovery from committed offline history after %s',
  async (status) => {
    const { mx, room, request } = setup();
    const control = createRoomOfflineController({
      mx,
      sessionId,
      scheduler: createBackfillScheduler(),
      connection: {
        getSnapshot: () => ({ connected: true, unmetered: true }),
        subscribe: () => () => undefined,
      },
      getPrefetchConfig: () => ({ scope: 'current-room-only' }),
      isLive: () => false,
      onChanged: (_id, events) => notifyStandaloneRootRecovery(room, events),
    });
    const offline = control.controller;
    const engine = { offline, sessionId, mx } as SyncEngine;
    const wrapper = ({ children }: { children: ReactNode }) => (
      <SyncEngineProvider engine={engine}>{children}</SyncEngineProvider>
    );
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const evict = cacheDb.runCacheEvictionIfOverBudget;
    // Hold the next admission until Compact has read the committed page and deferred.
    vi.spyOn(cacheDb, 'runCacheEvictionIfOverBudget')
      .mockImplementationOnce(evict)
      .mockImplementationOnce(async (id) => {
        await held;
        return evict(id);
      });
    request.mockResolvedValueOnce({
      start: 'live-edge',
      end: 'recovered-edge',
      chunk: [text('$recovered', 100)],
    });
    if (status === 'error') request.mockRejectedValueOnce(new Error('history request failed'));
    request.mockResolvedValueOnce({ start: 'recovered-edge', chunk: [text('$older', 90)] });
    control.start();
    try {
      offline.download(roomId);
      const { result } = renderHook(() => useRoomStandaloneRoots(room, true), { wrapper });
      await waitFor(() => expect(result.current.standaloneRoots).toHaveLength(1));
      expect(result.current.loading).toBe(true);
      expect(request).toHaveBeenCalledOnce();
      if (status === 'space') {
        await evict(sessionId);
        cacheDb.__setCacheStoreByteBudgetForTests(1);
      }
      release();
      await waitFor(() => expect(result.current.settled).toBe(true));
      expect(getRoomStandaloneRootsStatus(room)).toBe('complete');
      expect(offline.getSnapshot(roomId)).toMatchObject({ status, downloading: true });
      expect(result.current.standaloneRoots.map((event) => event.getId())).toEqual([
        '$recovered',
        '$older',
      ]);
      expect(request.mock.lastCall?.[1]).toBe('recovered-edge');
      expect(request.mock.lastCall?.[4]?.getDefinition()).toEqual({
        room: { timeline: { types: ['m.room.message', 'm.room.encrypted'] } },
      });
    } finally {
      control.stop();
      release();
      cacheDb.__setCacheStoreByteBudgetForTests(undefined);
    }
  }
);

it('decrypts only wire candidates and keeps plaintext out of the room cache', async () => {
  const { mx, room, options, request } = setup();
  const encrypted = (id: string, ts: number) => ({
    ...text(id, ts),
    type: 'm.room.encrypted',
    content: { ciphertext: id },
  });
  await saveRoomEventsToCache(
    sessionId,
    roomId,
    [encrypted('$encrypted', 100), encrypted('$hidden-reply', 110)],
    null
  );
  const decrypt = vi.spyOn(mx, 'decryptEventIfNeeded').mockImplementation(async (event) => {
    event['setClearData']({
      clearEvent: {
        type: 'm.room.message',
        content: {
          msgtype: 'm.text',
          body: 'Clear sample',
          ...(event.getId() === '$hidden-reply' && {
            'm.relates_to': { rel_type: 'm.thread', event_id: '$encrypted' },
          }),
        },
      },
    });
  });
  await loadRoomStandaloneRoots(options);
  expect(decrypt).toHaveBeenCalledTimes(2);
  expect(getRoomStandaloneRoots(room).map((event) => event.getContent().body)).toEqual([
    'Clear sample',
  ]);
  expect(JSON.stringify(await loadLatestCachedRoomEvents(sessionId, roomId, 10))).not.toContain(
    'Clear sample'
  );
  expect(request).not.toHaveBeenCalled();
});

it('keeps an encrypted reference in the catalog but renders it only after visible decryption', async () => {
  const { mx, room, request, wrapper } = setup();
  const engine = startSyncEngine(mx, room);
  try {
    const encrypted = {
      ...text('$late', 100),
      type: 'm.room.encrypted',
      content: {
        ciphertext: 'sample',
        'm.relates_to': { rel_type: 'm.reference', event_id: '$canvas' },
      },
    };
    await saveRoomEventsToCache(sessionId, roomId, [encrypted], null);
    vi.spyOn(mx, 'decryptEventIfNeeded').mockResolvedValue(undefined);
    const { result } = renderHook(
      () => {
        const { standaloneRoots } = useRoomStandaloneRoots(room, true);
        const roomSurfaceEntries = withStandaloneThreadRoots(
          [],
          room,
          [],
          standaloneRoots,
          (event) => isRenderableEvent(event, room, undefined, new Set(), false, false, false)
        );
        return {
          standaloneRoots,
          cards: buildCompactZeroReplyRootData({ room, roomSurfaceEntries, knownThreadRootIds: [] })
            .ids,
        };
      },
      { wrapper }
    );
    await waitFor(() => expect(result.current.standaloneRoots).toHaveLength(1));
    expect(result.current.standaloneRoots[0]?.getType()).toBe('m.room.encrypted');
    expect(result.current.cards).toEqual([]);
    act(() => {
      const candidate = result.current.standaloneRoots[0]!;
      candidate['setClearData']({
        clearEvent: {
          type: 'm.room.message',
          content: { msgtype: 'm.text', body: 'Visible reference' },
        },
      });
      mx.emit(MatrixEventEvent.Decrypted, candidate);
    });
    await waitFor(() => expect(result.current.cards).toEqual(['$late']));
    expect(request).not.toHaveBeenCalled();
  } finally {
    engine.stop();
  }
});

it('notifies mounted readers when the room lease is already revoked', async () => {
  const { room, request, wrapper } = setup();
  await saveRoomEventsToCache(sessionId, roomId, [text('$past', 100)], null);
  const { result } = renderHook(() => useRoomStandaloneRoots(room, true), { wrapper });
  await waitFor(() => expect(result.current.standaloneRoots).toHaveLength(1));
  const listener = vi.fn();
  const unsubscribe = subscribeRoomStandaloneRoots(room, listener);
  revokeRoomCacheStoreWrites(sessionId, roomId);
  await clearRoomCachedContent(sessionId, roomId);
  expect(findRoomStandaloneRootEvent(room, '$past')).toBeUndefined();
  act(() => notifyStandaloneRootRecovery(room));
  expect(listener).toHaveBeenCalledWith(true);
  expect(result.current.standaloneRoots).toEqual([]);
  unsubscribe();
  expect(request).not.toHaveBeenCalled();
});

it('retries an aborted cache read under the new mount', async () => {
  const { room, wrapper, request } = setup();
  await saveRoomEventsToCache(sessionId, roomId, [text('$cached', 100)], null);
  const original = IDBIndex.prototype.openCursor;
  const opened = new Promise<void>((resolve) => {
    vi.spyOn(IDBIndex.prototype, 'openCursor').mockImplementationOnce(function (
      this: IDBIndex,
      ...args
    ) {
      const request = original.apply(this, args);
      resolve();
      return request;
    });
  });
  const first = renderHook(() => useRoomStandaloneRoots(room, true), { wrapper });
  await opened;
  first.unmount();
  const second = renderHook(() => useRoomStandaloneRoots(room, true), { wrapper });
  await waitFor(() =>
    expect(second.result.current.standaloneRoots.map((event) => event.getId())).toEqual(['$cached'])
  );
  expect(request).not.toHaveBeenCalled();
});

it('settles a transient history failure and automatically resumes the cursor on reopen', async () => {
  const { room, wrapper, request } = setup();
  room.getLiveTimeline().setPaginationToken('edge', Direction.Backward);
  request
    .mockResolvedValueOnce({ start: 'edge', end: 'resume', chunk: [text('$first', 100)] })
    .mockRejectedValueOnce(new Error('temporary history failure'));
  const first = renderHook(() => useRoomStandaloneRoots(room, true), { wrapper });
  await waitFor(() => expect(first.result.current.settled).toBe(true));
  expect(first.result.current.hasMore).toBe(true);
  expect(request.mock.calls.map(([, from]) => from)).toEqual(['edge', 'resume']);
  first.unmount();
  request.mockResolvedValueOnce({ start: 'resume', chunk: [text('$last', 90)] });
  const second = renderHook(() => useRoomStandaloneRoots(room, true), { wrapper });
  await waitFor(() =>
    expect(second.result.current.standaloneRoots.map((event) => event.getId())).toEqual([
      '$first',
      '$last',
    ])
  );
  expect(request.mock.calls.map(([, from]) => from)).toEqual(['edge', 'resume', 'resume']);
  expect(getRoomStandaloneRootsStatus(room)).toBe('complete');
});

it('retries load more after a failure and completes when the current token repeats', async () => {
  const { room, wrapper, request } = setup();
  room.getLiveTimeline().setPaginationToken('edge', Direction.Backward);
  request
    .mockResolvedValueOnce({ start: 'edge', end: 'resume', chunk: [text('$first', 100)] })
    .mockRejectedValueOnce(new Error('temporary history failure'))
    .mockResolvedValueOnce({ start: 'resume', end: 'resume', chunk: [text('$last', 90)] });
  const { result } = renderHook(() => useRoomStandaloneRoots(room, true), { wrapper });
  await waitFor(() => expect(result.current.hasMore).toBe(true));
  expect(getRoomStandaloneRootsStatus(room)).toBe('error');
  await act(async () => {
    await result.current.loadMore();
  });
  expect(result.current.standaloneRoots.map((event) => event.getId())).toEqual(['$first', '$last']);
  expect(request.mock.calls.map(([, from]) => from)).toEqual(['edge', 'resume', 'resume']);
  expect(result.current.hasMore).toBe(false);
  expect(getRoomStandaloneRootsStatus(room)).toBe('complete');
});

it('keeps the displaced oldest root when a complete cache refresh truncates', async () => {
  const { room, request, commit, wrapper } = setup();
  await saveRoomEventsToCache(sessionId, roomId, messages(2_000), null);
  await updateRoomOfflineProgress(sessionId, roomId, { exhausted: true });
  const { result } = renderHook(() => useRoomStandaloneRoots(room, true), { wrapper });
  await waitFor(() => expect(getRoomStandaloneRootsStatus(room)).toBe('complete'));
  const oldest = getRoomStandaloneRoots(room).at(-1);
  expect(oldest?.getId()).toBe('$question1999');
  await saveRoomEventsToCache(sessionId, roomId, [text('$newest', 31_000)]);
  act(() => commit([]));
  await waitFor(() => expect(result.current.hasMore).toBe(true));
  expect(getRoomStandaloneRoots(room)).toHaveLength(2_001);
  expect(getRoomStandaloneRoots(room)[0]?.getId()).toBe('$newest');
  expect(getRoomStandaloneRoots(room).at(-1)).toBe(oldest);
  expect(getRoomStandaloneRootsStatus(room)).toBe('partial');
  await act(async () => result.current.loadMore());
  expect(getRoomStandaloneRootsStatus(room)).toBe('complete');
  expect(getRoomStandaloneRoots(room)).toHaveLength(2_001);
  expect(request).not.toHaveBeenCalled();
});

it('caps auto discovery, then preserves newer record identity when the next older page arrives', async () => {
  const { options, request, room, commit } = setup();
  room.getLiveTimeline().setPaginationToken('0', Direction.Backward);
  request.mockImplementation(async (_roomId, from) => {
    const page = Number(from ?? 0);
    return {
      start: String(page),
      end: String(page + 1),
      chunk: messages(page < 10 ? 200 : 5, page * 200),
    };
  });
  await loadRoomStandaloneRoots(options);
  expect(request).toHaveBeenCalledTimes(10);
  expect(getRoomStandaloneRootsStatus(room)).toBe('partial');
  const changes: ThreadRecordChanges = createThreadRecordChanges();
  const records = (previous?: ReturnType<typeof buildThreadRecordMap>) => {
    const entries = withStandaloneThreadRoots(
      [],
      room,
      [],
      getRoomStandaloneRoots(room),
      () => true
    );
    const data = buildCompactZeroReplyRootData({
      room,
      roomSurfaceEntries: entries,
      knownThreadRootIds: [],
    });
    return buildThreadRecordMap({
      room,
      threadRootIds: data.ids,
      absoluteIndexMap: data.indexMap,
      threadRootEventMap: buildThreadRootEventMap(entries, data.indexMap),
      reuse: { previous, changes },
    });
  };
  const first = records();
  // The offline writer advanced while no reader was mounted. Do not resume the stale filter cursor.
  await updateRoomOfflineProgress(sessionId, roomId, { nextToken: 'offline-cursor' });
  commit([]);
  const pending = pendingMessages();
  request.mockReturnValueOnce(pending.promise);
  const loadingMore = loadRoomStandaloneRoots(options, true);
  await waitFor(() => expect(request.mock.lastCall?.[1]).toBe('offline-cursor'));
  expect(getRoomStandaloneRootsStatus(room)).toBe('partial');
  pending.resolve({ start: 'offline-cursor', chunk: messages(5, 2_000) });
  await loadingMore;
  expect(getRoomStandaloneRootsStatus(room)).toBe('complete');
  const next = records(first);
  expect(next.size).toBe(2_005);
  expect(first.get('$question0')?.absoluteIndex).toBe(-1);
  expect(next.get('$question0')).toBe(first.get('$question0'));
});

const edit = (targetId: string, body: string) => {
  const content = { msgtype: 'm.text', body };
  return {
    ...text(`$edit-${targetId}`, 125),
    content: {
      ...content,
      'm.new_content': content,
      'm.relates_to': { rel_type: 'm.replace', event_id: targetId },
    },
  };
};
const redaction = (targetId: string, sender = userId): IEvent => ({
  ...text(`$redaction-${targetId}-${sender}`, 130),
  type: 'm.room.redaction',
  sender,
  redacts: targetId,
});

it('merges a remote edit and drops held roots on tombstones or thread summaries', async () => {
  const { room, options, request } = setup();
  const root = text('$root', 100);
  const threaded = text('$threaded', 90);
  let bodyBeforeTombstone: unknown;
  room.getLiveTimeline().setPaginationToken('edge', Direction.Backward);
  request
    .mockResolvedValueOnce({ start: 'edge', end: 'edit', chunk: [root, threaded] })
    .mockResolvedValueOnce({
      start: 'edit',
      end: 'tombstone',
      chunk: [{ ...root, unsigned: { 'm.relations': { 'm.replace': edit('$root', 'Edited') } } }],
    })
    .mockImplementationOnce(async () => {
      bodyBeforeTombstone = findRoomStandaloneRootEvent(room, '$root')?.getContent().body;
      return {
        start: 'tombstone',
        chunk: [
          { ...root, content: {}, unsigned: { redacted_because: redaction('$root') } },
          { ...threaded, unsigned: { 'm.relations': { 'm.thread': { count: 1 } } } },
        ],
      };
    });
  await loadRoomStandaloneRoots(options);
  expect(bodyBeforeTombstone).toBe('Edited');
  expect(getRoomStandaloneRoots(room)).toEqual([]);
  expect(getRoomStandaloneRootsStatus(room)).toBe('complete');
});

it('reconciles edits and redactions in committed gap pages for a remote-only root', async () => {
  const { room, mx, options, request, commit } = setup();
  room.getLiveTimeline().setPaginationToken('edge', Direction.Backward);
  request.mockResolvedValueOnce({ start: 'edge', chunk: [text('$detached', 100)] });
  await loadRoomStandaloneRoots(options);
  const executor = createGapFillExecutor({
    mx,
    sessionId,
    scheduler: createBackfillScheduler({ mx }),
    canSavePage: async () => true,
    pageAllowance: () => 200,
    reservePage: () => ({ limit: 200, settle: () => undefined }),
    onRoomRecovered: (_roomId, events) => commit(events),
  });
  const recover = (token: string, event: IEvent) => {
    request.mockResolvedValueOnce({ start: token, chunk: [event] });
    executor.enqueue({
      roomId,
      reason: 'limited-sync',
      markedAt: event.origin_server_ts,
      prevBatch: token,
    });
  };
  try {
    recover('edit-gap', edit('$detached', 'Recovered edit'));
    await waitFor(() =>
      expect(findRoomStandaloneRootEvent(room, '$detached')?.getContent().body).toBe(
        'Recovered edit'
      )
    );
    recover('redaction-gap', redaction('$detached'));
    await waitFor(() => expect(getRoomStandaloneRoots(room)).toEqual([]));
    expect(room.findEventById('$detached')).toBeUndefined();
  } finally {
    executor.stop();
  }
});

it('re-reads updated cache rows and drops tombstones without dropping older scanned roots', async () => {
  const { room, request, wrapper, commit } = setup();
  const cached = text('$cached', 100);
  room.getLiveTimeline().setPaginationToken('edge', Direction.Backward);
  await saveRoomEventsToCache(sessionId, roomId, [cached], 'edge');
  request.mockResolvedValueOnce({ start: 'edge', chunk: [text('$older', 50)] });
  const { result } = renderHook(() => useRoomStandaloneRoots(room, true), { wrapper });
  await waitFor(() => expect(result.current.standaloneRoots).toHaveLength(2));
  await saveRoomEventsToCache(sessionId, roomId, [
    {
      ...cached,
      unsigned: { 'm.relations': { 'm.replace': edit('$cached', 'Revised cache body') } },
    },
  ]);
  act(() => commit([]));
  await waitFor(() =>
    expect(result.current.standaloneRoots[0]?.getContent().body).toBe('Revised cache body')
  );
  await saveRoomEventsToCache(sessionId, roomId, [
    { ...cached, content: {}, unsigned: { redacted_because: redaction('$cached') } },
  ]);
  act(() => commit([]));
  await waitFor(() =>
    expect(result.current.standaloneRoots.map((event) => event.getId())).toEqual(['$older'])
  );
});

it('reconciles SDK edits, detached redactions, and thread replies without a mounted reader', async () => {
  const { mx, room, request, options } = setup();
  const engine = startSyncEngine(mx, room);
  try {
    vi.spyOn(mx, 'supportsThreads').mockReturnValue(true);
    const target = text('$target', 100);
    const deleted = text('$deleted', 110);
    room.getLiveTimeline().setPaginationToken('live-edge', Direction.Backward);
    request.mockResolvedValueOnce({ start: 'live-edge', chunk: [target, deleted] });
    await loadRoomStandaloneRoots(options);
    expect(room.findEventById('$deleted')).toBeUndefined();
    expect(findRoomStandaloneRootEvent(room, '$deleted')).toBeDefined();

    const roomRedaction = vi.fn();
    room.on(RoomEvent.Redaction, roomRedaction);
    const deliver = async (event: MatrixEvent) => {
      await room.addLiveEvents([event], { addToState: false });
      // SyncApi emits ClientEvent.Event after Room.addLiveEvents has routed the sync chunk.
      mx.emit(ClientEvent.Event, event);
    };
    const other = '@visitor:elsewhere.org';
    room.currentState.setStateEvents([
      new MatrixEvent({
        ...text('$member', 1),
        type: 'm.room.member',
        state_key: other,
        sender: other,
        content: { membership: 'join' },
      }),
      new MatrixEvent({
        ...text('$power', 2),
        type: 'm.room.power_levels',
        state_key: '',
        content: { redact: 50, users_default: 0 },
      }),
    ]);
    const unauthorized = new MatrixEvent(redaction('$deleted', other));
    await deliver(unauthorized);
    expect(unauthorized.getAssociatedId()).toBeUndefined();
    expect(findRoomStandaloneRootEvent(room, '$deleted')).toBeDefined();
    await deliver(new MatrixEvent(redaction('$deleted')));
    expect(roomRedaction).not.toHaveBeenCalled();
    expect(getRoomStandaloneRoots(room).map((event) => event.getId())).toEqual(['$target']);
    expect(findRoomStandaloneRootEvent(room, '$deleted')).toBeUndefined();

    vi.spyOn(mx, 'fetchRoomEvent').mockResolvedValue(target);
    const content = { msgtype: 'm.text', body: 'Revised sample' };
    await deliver(
      new MatrixEvent({
        ...text('$edit', 125),
        content: {
          ...content,
          'm.new_content': content,
          'm.relates_to': { rel_type: 'm.replace', event_id: '$target' },
        },
      })
    );
    expect(findRoomStandaloneRootEvent(room, '$target')?.getContent().body).toBe('Revised sample');
    await deliver(
      new MatrixEvent({
        ...text('$reply', 130),
        content: { ...content, 'm.relates_to': { rel_type: 'm.thread', event_id: '$target' } },
      })
    );
    expect(room.getThread('$target')).toBeDefined();
    expect(getRoomStandaloneRoots(room)).toEqual([]);
  } finally {
    engine.stop();
  }
});

it('opens the same detached zero-reply root twice offline, but reports missing known replies', async () => {
  const { mx, room, request, options } = setup();
  await saveRoomEventsToCache(sessionId, roomId, [text('$detached', 100)], null);
  await loadRoomStandaloneRoots(options);
  const context = vi.spyOn(mx, 'getEventTimeline').mockRejectedValue(new Error('offline'));
  vi.spyOn(mx, 'paginateEventTimeline').mockRejectedValue(new Error('offline'));
  vi.spyOn(mx, 'fetchRelations').mockRejectedValue(new Error('offline'));
  vi.spyOn(mx, 'fetchRoomEvent').mockRejectedValue(new Error('offline'));
  const threadId = '$detached';
  const onBootstrap = vi.fn();
  const open = () =>
    runThreadOpenSdkBootstrap({
      room,
      mx,
      threadId,
      debugTraceId: undefined,
      isMounted: () => true,
      pinThreadToBottomOnOpen: vi.fn(),
      persistThreadEventCache: vi.fn(),
      setSupplementalThreadEvents: vi.fn(),
      shouldScrollToLatestOnOpen: false,
      onBootstrap,
    });
  expect(room.findEventById(threadId)).toBeUndefined();
  expect(room.getThread(threadId)).toBeNull();
  await open();
  const thread = room.getThread(threadId)!;
  expect(thread.rootEvent?.getContent().body).toBe('Sample question');
  expect(thread.length).toBe(0);
  expect(onBootstrap).toHaveBeenCalledWith({ kind: 'root-ready' });
  expect(onBootstrap).not.toHaveBeenCalledWith({ kind: 'load-error' });

  onBootstrap.mockClear();
  await open();
  expect(room.getThread(threadId)).toBe(thread);
  expect(onBootstrap).toHaveBeenCalledWith({ kind: 'root-ready' });
  expect(onBootstrap).not.toHaveBeenCalledWith({ kind: 'load-error' });

  // The SDK knows there are replies, but none of their events are loaded.
  vi.spyOn(thread, 'length', 'get').mockReturnValue(1);
  onBootstrap.mockClear();
  await open();
  expect(onBootstrap).toHaveBeenCalledExactlyOnceWith({ kind: 'load-error' });
  expect(context).not.toHaveBeenCalled();
  expect(request).not.toHaveBeenCalled();
});
