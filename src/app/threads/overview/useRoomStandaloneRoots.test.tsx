// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { createStore, Provider } from 'jotai';
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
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
import type { ReactNode } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import {
  clearRoomCachedContent,
  deleteCacheStoreDb,
  saveRoomEventsToCache,
} from '../../event-store/cache/db';
import { markRoomTailDiscontinuity } from '../../event-store/cache/db/cacheStoreDiscontinuity';
import {
  loadCachedThreadRootsForRoom,
  loadLatestCachedRoomEvents,
} from '../../event-store/cache/eventRepository';
import { updateRoomOfflineProgress } from '../../event-store/cache/db/cacheStoreMeta';
import { SyncEngineProvider } from '../../event-store/engine/engineContext';
import { createEnginePersistFacade } from '../../event-store/engine/enginePersistFacade';
import { initialSnapshot } from '../../event-store/engine/roomOfflineState';
import { createSyncEngine } from '../../event-store/engine/syncEngine';
import type { SyncEngine } from '../../event-store/engine/types';
import { buildCompactZeroReplyRootData } from '../../event-store/threads/compactThreadRootData';
import {
  findRoomStandaloneRootEvent,
  getRoomStandaloneRoots,
  loadMoreRoomStandaloneRoots,
  loadRoomStandaloneRoots,
  getRoomStandaloneRootsStatus,
  notifyStandaloneRootRecovery,
} from '../../event-store/threads/roomStandaloneRoots';
import {
  buildThreadRecordMap,
  createThreadRecordChanges,
  type ThreadRecordChanges,
} from '../../event-store/threads/threadRecord';
import { MatrixClientProvider } from '../../matrix/hooks/useMatrixClient';
import { allRoomsAtom } from '../../matrix/state/roomList';
import { ALL_THREADS_SCOPE } from '../all/roomCatalog';
import { useAllThreadsRooms } from '../all/useAllThreadsRooms';
import { scanStandaloneThreadEntries } from '../all/standaloneThreadEntries';
import { runThreadOpenSdkBootstrap } from '../open/threadOpenSdkBootstrap';
import { useRoomStandaloneRoots } from './useRoomStandaloneRoots';
import { buildThreadRootEventMap, withStandaloneThreadRoots } from './useThreadIndex';

vi.mock('../page/useJoinedRoomThreadLists', () => ({ useJoinedRoomThreadLists: () => true }));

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
  const persist = createEnginePersistFacade({ sessionId });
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
    persist,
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
      captureLease: () => persist.forRoom(room).isCurrent,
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
  const { room, request, wrapper } = setup();
  const roots = messages(615);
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
  const all = scanStandaloneThreadEntries(room, userId).entries;
  expect(all.filter((entry) => entry.threadRecord.status.isResolved)).toHaveLength(614);
  expect(
    all.filter((entry) => !entry.threadRecord.status.isResolved).map((entry) => entry.threadRootId)
  ).toEqual(['$question614']);
  first.unmount();
  const scans = cursor.mock.calls.length;
  const second = renderHook(() => useRoomStandaloneRoots(room, true), { wrapper });
  expect(second.result.current.standaloneRoots).toHaveLength(615);
  expect(cursor).toHaveBeenCalledTimes(scans);
  expect(request).not.toHaveBeenCalled();
});

it('hydrates All Threads only while active and updates it on background cache commits', async () => {
  const { mx, room, request, wrapper: EngineProvider, commit } = setup();
  const store = createStore();
  store.set(allRoomsAtom, { type: 'INITIALIZE', rooms: [roomId] });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <Provider store={store}>
      <MatrixClientProvider value={mx}>
        <EngineProvider>{children}</EngineProvider>
      </MatrixClientProvider>
    </Provider>
  );
  const first = text('$cached', 200);
  await saveRoomEventsToCache(sessionId, roomId, [first], 'older');
  const { result, rerender } = renderHook(
    ({ passive }) => useAllThreadsRooms(ALL_THREADS_SCOPE, passive),
    {
      wrapper,
      initialProps: { passive: true },
    }
  );
  expect(getRoomStandaloneRoots(room)).toEqual([]);
  rerender({ passive: false });
  const ids = () =>
    result.current.standalone.get(roomId)?.entries.map((entry) => entry.threadRootId);
  await waitFor(() => expect(ids()).toEqual(['$cached']));
  const older = text('$older', 100);
  await saveRoomEventsToCache(sessionId, roomId, [older], null);
  act(() => commit([new MatrixEvent(older)]));
  await waitFor(() => expect(ids()).toEqual(['$cached', '$older']));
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

it('defers remote paging during an offline download, adopting committed roots before fallback', async () => {
  const { room, request, wrapper, commit, status } = setup('saving');
  const { result } = renderHook(() => useRoomStandaloneRoots(room, true), { wrapper });
  const page = text('$recovered', 100);
  await saveRoomEventsToCache(sessionId, roomId, [page], 'recovered-edge');
  await updateRoomOfflineProgress(sessionId, roomId, { nextToken: 'recovered-edge' });
  act(() => commit([new MatrixEvent(page)]));
  await waitFor(() => expect(result.current.standaloneRoots).toHaveLength(1));
  expect(result.current.loading).toBe(true);
  expect(request).not.toHaveBeenCalled();
  request.mockResolvedValueOnce({ start: 'recovered-edge', chunk: [text('$older', 90)] });
  act(() => status('limited'));
  await waitFor(() => expect(result.current.settled).toBe(true));
  expect(result.current.standaloneRoots.map((event) => event.getId())).toEqual([
    '$recovered',
    '$older',
  ]);
  expect(request).toHaveBeenCalledOnce();
});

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

it('removes a detached encrypted candidate that later decrypts as a reply to an unknown root', async () => {
  const { mx, room, request, wrapper } = setup();
  const encrypted = {
    ...text('$late', 100),
    type: 'm.room.encrypted',
    content: { ciphertext: 'sample' },
  };
  await saveRoomEventsToCache(sessionId, roomId, [encrypted], null);
  vi.spyOn(mx, 'decryptEventIfNeeded').mockResolvedValue(undefined);
  const { result } = renderHook(() => useRoomStandaloneRoots(room, true), { wrapper });
  await waitFor(() => expect(result.current.standaloneRoots).toHaveLength(1));
  const candidate = result.current.standaloneRoots[0]!;
  act(() => {
    candidate['setClearData']({
      clearEvent: {
        type: 'm.room.message',
        content: {
          msgtype: 'm.text',
          body: 'Sample reply',
          'm.relates_to': { rel_type: 'm.thread', event_id: '$unknown' },
        },
      },
    });
    mx.emit(MatrixEventEvent.Decrypted, candidate);
  });
  await waitFor(() => expect(result.current.standaloneRoots).toEqual([]));
  expect(request).not.toHaveBeenCalled();
});

it('discards cache-backed roots after the room lease rotates, even without an engine', async () => {
  const { room, mx, request } = setup();
  const options = { room, mx, sessionId, signal: new AbortController().signal };
  await saveRoomEventsToCache(sessionId, roomId, [text('$past', 100)], null);
  await loadRoomStandaloneRoots(options);
  expect(findRoomStandaloneRootEvent(room, '$past')).toBeDefined();
  await clearRoomCachedContent(sessionId, roomId);
  expect(findRoomStandaloneRootEvent(room, '$past')).toBeUndefined();
  await saveRoomEventsToCache(sessionId, roomId, [text('$new', 200)], null);
  await loadRoomStandaloneRoots(options);
  expect(getRoomStandaloneRoots(room).map((event) => event.getId())).toEqual(['$new']);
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
      new Set()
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
  const loadingMore = loadMoreRoomStandaloneRoots(options);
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
    await deliver(
      new MatrixEvent({ ...text('$redaction', 120), type: 'm.room.redaction', redacts: '$deleted' })
    );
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
