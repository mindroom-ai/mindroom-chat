// @vitest-environment jsdom
import { act, renderHook } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  ClientEvent,
  Direction,
  MatrixEvent,
  RoomEvent,
  ThreadEvent,
  type IEvent,
} from 'matrix-js-sdk';
import { expect, it, vi } from 'vitest';
import {
  clearRoomCachedContent,
  loadCachedRoomEvent,
  saveRoomEventsToCache,
} from '../../event-store/cache/db';
import { revokeRoomCacheStoreWrites } from '../../event-store/cache/db/cacheStoreDb';
import { updateRoomOfflineProgress } from '../../event-store/cache/db/cacheStoreMeta';
import { MAX_STANDALONE_ROOTS } from '../../event-store/cache/eventRepository';
import { createBackfillScheduler } from '../../event-store/engine/backfillScheduler';
import { createGapFillExecutor } from '../../event-store/engine/gapFillExecutor';
import { buildCompactZeroReplyRootData } from '../../event-store/threads/compactThreadRootData';
import {
  getRoomStandaloneRoots,
  getRoomStandaloneRootsStatus,
  isDeletedThreadStandaloneRoot,
  loadRoomStandaloneRoots,
  notifyStandaloneRootRecovery,
  subscribeRoomStandaloneRoots,
} from '../../event-store/threads/roomStandaloneRoots';
import {
  buildThreadRecord,
  createThreadRecordChanges,
} from '../../event-store/threads/threadRecord';
import { MatrixClientProvider } from '../../matrix/hooks/useMatrixClient';
import { runThreadOpenSdkBootstrap } from '../open/threadOpenSdkBootstrap';
import { usePinnedThreadEvents } from '../usePinnedThreadEvents';
import {
  buildThreadIndexRecordMaps,
  type BuildThreadIndexRecordMapsOptions,
} from './threadIndexRecords';
import { useThreadOverviewCachedMetadata } from './threadOverviewCacheMetadata';
import { useRoomStandaloneRoots } from './useRoomStandaloneRoots';
import { buildThreadRootEventMap, withStandaloneThreadRoots } from './useThreadIndex';
import {
  messages,
  roomId,
  sessionId,
  setup,
  startSyncEngine,
  text,
  userId,
  waitFor,
} from './useRoomStandaloneRoots.test.shared';

it('notifies mounted readers when the room lease is already revoked', async () => {
  const { room, request, wrapper } = setup();
  const removeListener = vi.spyOn(room, 'removeListener');
  const on = vi.spyOn(room, 'on');
  await saveRoomEventsToCache(sessionId, roomId, [text('$past', 100)], null);
  const { result } = renderHook(() => useRoomStandaloneRoots(room, true), { wrapper });
  await waitFor(() => expect(result.current.standaloneRoots).toHaveLength(1));
  const onThreadDelete = on.mock.calls.filter(([name]) => name === ThreadEvent.Delete).at(-1)?.[1];
  const listener = vi.fn();
  const unsubscribe = subscribeRoomStandaloneRoots(room, listener);
  act(() => revokeRoomCacheStoreWrites(sessionId, roomId));
  await clearRoomCachedContent(sessionId, roomId);
  expect(room.getKnownEvent('$past')).toBeUndefined();
  expect(onThreadDelete).toBeDefined();
  expect(removeListener).toHaveBeenCalledWith(ThreadEvent.Delete, onThreadDelete);
  expect(listener).toHaveBeenCalledOnce();
  expect(result.current.standaloneRoots).toEqual([]);
  unsubscribe();
  expect(request).not.toHaveBeenCalled();
});

it('disposes a forgotten room catalog and unsubscribes before later cache revocation', async () => {
  const { mx, room, options } = setup();
  await saveRoomEventsToCache(sessionId, roomId, [text('$past', 100)], null);
  const pin = room.addKnownEvent(new MatrixEvent(text('$pin', 101)));
  await loadRoomStandaloneRoots(options);
  const listener = vi.fn();
  const unsubscribe = subscribeRoomStandaloneRoots(room, listener);
  const remove = vi.spyOn(mx, 'removeListener');
  mx.emit(ClientEvent.DeleteRoom, roomId);
  expect(room.findEventById('$past')).toBeUndefined();
  expect(room.getKnownEvent('$pin')).toBe(pin);
  expect(getRoomStandaloneRoots(room)).toEqual([]);
  expect(remove).toHaveBeenCalledWith(ClientEvent.DeleteRoom, expect.any(Function));
  revokeRoomCacheStoreWrites(sessionId, roomId);
  expect(listener).toHaveBeenCalledOnce();
  unsubscribe();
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
  await saveRoomEventsToCache(sessionId, roomId, [root], 'edge');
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
      bodyBeforeTombstone = room.getKnownEvent('$root')?.getContent().body;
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

  notifyStandaloneRootRecovery(room);
  await loadRoomStandaloneRoots(options);
  expect(getRoomStandaloneRoots(room)).toEqual([]);
  expect(request).toHaveBeenCalledTimes(3);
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
  const roomRedaction = vi.fn();
  room.on(RoomEvent.Redaction, roomRedaction);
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
      expect(room.getKnownEvent('$detached')?.getContent().body).toBe('Recovered edit')
    );
    recover('redaction-gap', redaction('$detached'));
    await waitFor(() => expect(getRoomStandaloneRoots(room)).toEqual([]));
    expect(room.findEventById('$detached')?.isRedacted()).toBe(true);
    expect(room.getTimelineForEvent('$detached')).toBeNull();
    expect(roomRedaction).not.toHaveBeenCalled();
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
    expect(room.getTimelineForEvent('$deleted')).toBeNull();
    expect(room.findEventById('$deleted')).toBe(room.getKnownEvent('$deleted'));
    expect(room.getKnownEvent('$deleted')).toBeDefined();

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
    expect(room.getKnownEvent('$deleted')).toBeDefined();
    const pin = new MatrixEvent(structuredClone(deleted));
    const pinnedEntries = () => withStandaloneThreadRoots([], room, [pin], [], () => true);
    expect(pinnedEntries().map(({ event }) => event.getId())).toEqual(['$deleted']);
    await deliver(new MatrixEvent(redaction('$deleted')));
    expect(pin.isRedacted()).toBe(false);
    expect(pinnedEntries()).toEqual([]);
    expect(roomRedaction).toHaveBeenCalledOnce();
    expect(getRoomStandaloneRoots(room).map((event) => event.getId())).toEqual(['$target']);
    expect(room.getKnownEvent('$deleted')?.isRedacted()).toBe(true);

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
    expect(room.getKnownEvent('$target')?.getContent().body).toBe('Revised sample');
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

it.each(['edit', 'redaction'])(
  'uses a fresh pinned /event %s in the pin and standalone catalog',
  async (change) => {
    const { mx, room, options } = setup();
    const root = text('$pinned', 100);
    await saveRoomEventsToCache(sessionId, roomId, [root], null);
    await loadRoomStandaloneRoots(options);
    room.currentState.setStateEvents([
      new MatrixEvent({
        ...text('$pin-state', 120),
        type: 'm.room.pinned_events',
        state_key: '',
        content: { pinned: [root.event_id] },
      }),
    ]);
    const fresh =
      change === 'redaction'
        ? { ...root, content: {}, unsigned: { redacted_because: redaction(root.event_id) } }
        : {
            ...root,
            unsigned: {
              'm.relations': { 'm.replace': edit(root.event_id, 'Fresh edit from the server') },
            },
          };
    let completeFetch!: (event: IEvent) => void;
    const fetch = vi.spyOn(mx, 'fetchRoomEvent').mockReturnValue(
      new Promise((resolve) => {
        completeFetch = resolve;
      })
    );
    const client = new QueryClient();
    client.setQueryData([roomId, root.event_id, undefined], new MatrixEvent(structuredClone(root)));
    const { result, unmount } = renderHook(() => usePinnedThreadEvents(room, true), {
      wrapper: ({ children }) => (
        <MatrixClientProvider value={mx}>
          <QueryClientProvider client={client}>{children}</QueryClientProvider>
        </MatrixClientProvider>
      ),
    });
    const rows = () =>
      withStandaloneThreadRoots([], room, result.current, getRoomStandaloneRoots(room), () => true);
    try {
      await waitFor(() => expect(fetch).toHaveBeenCalledWith(roomId, root.event_id));
      expect(rows()[0]?.event.getContent().body).toBe('Sample question');
      await act(async () => completeFetch(fresh));
      const expected = change === 'redaction' ? [] : ['Fresh edit from the server'];
      const bodies = (events: readonly MatrixEvent[]) =>
        events.map((event) => event.getContent().body);
      await waitFor(() => expect(bodies(result.current)).toEqual(expected));
      expect(bodies(getRoomStandaloneRoots(room))).toEqual(expected);
      expect(bodies(rows().map(({ event }) => event))).toEqual(expected);
      if (change === 'edit') expect(rows()[0]?.event).toBe(result.current[0]);

      notifyStandaloneRootRecovery(room);
      await loadRoomStandaloneRoots(options);
      expect(bodies(getRoomStandaloneRoots(room))).toEqual(expected);
    } finally {
      unmount();
      client.clear();
    }
  }
);

it.each(['older edit', 'no edit', 'live edit'] as const)(
  'refreshes an unchanged detached pin authoritatively but preserves a concurrent %s',
  async (change) => {
    const { mx, room } = setup();
    const raw = text('$pin', 100);
    const oldEdit = { ...edit(raw.event_id, 'A'), event_id: '$edit-A' };
    const cachedEdit = { ...edit(raw.event_id, 'B'), event_id: '$edit-B', origin_server_ts: 150 };
    const bundle = (replacement: typeof oldEdit) => ({
      'm.relations': { 'm.replace': replacement },
    });
    const map = mx.getEventMapper({ decrypt: false });
    const cached = map({ ...raw, unsigned: bundle(cachedEdit) });
    const held = room.addKnownEvent(map({ ...raw, unsigned: bundle(cachedEdit) }));
    room.currentState.setStateEvents([
      new MatrixEvent({
        ...text('$pin-state', 120),
        type: 'm.room.pinned_events',
        state_key: '',
        content: { pinned: [raw.event_id] },
      }),
    ]);
    let completeFetch!: (event: IEvent) => void;
    const fetch = vi.spyOn(mx, 'fetchRoomEvent').mockReturnValue(
      new Promise((resolve) => {
        completeFetch = resolve;
      })
    );
    const client = new QueryClient();
    const key = [roomId, raw.event_id, undefined];
    client.setQueryData(key, cached);
    const { result, unmount } = renderHook(() => usePinnedThreadEvents(room, true), {
      wrapper: ({ children }) => (
        <MatrixClientProvider value={mx}>
          <QueryClientProvider client={client}>{children}</QueryClientProvider>
        </MatrixClientProvider>
      ),
    });
    try {
      await waitFor(() => expect(fetch).toHaveBeenCalledWith(roomId, raw.event_id));
      expect(result.current[0]?.getContent().body).toBe('B');
      if (change === 'live edit') {
        // The preferred Room instance changes, but the React Query instance is untouched.
        await act(async () => {
          await room.addLiveEvents(
            [map({ ...edit(raw.event_id, 'C'), event_id: '$edit-C', origin_server_ts: 200 })],
            { addToState: false }
          );
        });
        expect(held.replacingEvent()?.getId()).toBe('$edit-C');
      }
      await act(async () =>
        completeFetch(change === 'no edit' ? raw : { ...raw, unsigned: bundle(oldEdit) })
      );
      const expected =
        change === 'older edit' ? 'A' : change === 'no edit' ? 'Sample question' : 'C';
      await waitFor(() => expect(result.current[0]?.getContent().body).toBe(expected));
      expect(result.current[0]).toBe(held);
      if (change === 'live edit') {
        expect(client.getQueryData(key)).toBe(cached);
        expect(held.replacingEvent()?.getId()).toBe('$edit-C');
      } else {
        const appliedId = change === 'older edit' ? '$edit-A' : undefined;
        expect(held.replacingEvent()?.getId()).toBe(appliedId);
        expect(held.getUnsigned()['m.relations']?.['m.replace']?.event_id).toBe(appliedId);
      }
    } finally {
      unmount();
      client.clear();
    }
  }
);

it('does not rediscover a stale cached root after its pinned refresh returned a tombstone', async () => {
  const { mx, room, wrapper, request } = setup();
  const root = text('$old-pin', 10);
  const older = text('$even-older', 5);
  await saveRoomEventsToCache(
    sessionId,
    roomId,
    [...messages(MAX_STANDALONE_ROOTS), root, older],
    null
  );
  await updateRoomOfflineProgress(sessionId, roomId, { exhausted: true });
  const catalog = renderHook(() => useRoomStandaloneRoots(room, true), { wrapper });
  await waitFor(() => expect(catalog.result.current.hasMore).toBe(true));
  expect(catalog.result.current.standaloneRoots).toHaveLength(MAX_STANDALONE_ROOTS);
  expect(room.getKnownEvent(root.event_id)).toBeUndefined();
  room.currentState.setStateEvents([
    new MatrixEvent({
      ...text('$pin-state', 120),
      type: 'm.room.pinned_events',
      state_key: '',
      content: { pinned: [root.event_id] },
    }),
  ]);
  vi.spyOn(mx, 'fetchRoomEvent').mockResolvedValue({
    ...root,
    content: {},
    unsigned: { redacted_because: redaction(root.event_id) },
  });
  const client = new QueryClient();
  const queryKey = [roomId, root.event_id, undefined];
  client.setQueryData(queryKey, new MatrixEvent(structuredClone(root)));
  const pins = renderHook(() => usePinnedThreadEvents(room, true), {
    wrapper: ({ children }) => (
      <MatrixClientProvider value={mx}>
        <QueryClientProvider client={client}>{children}</QueryClientProvider>
      </MatrixClientProvider>
    ),
  });
  try {
    await waitFor(() =>
      expect(client.getQueryData<MatrixEvent>(queryKey)?.isRedacted()).toBe(true)
    );
    await act(async () => catalog.result.current.loadMore());
    expect(catalog.result.current.hasMore).toBe(false);
    expect(catalog.result.current.standaloneRoots).toHaveLength(MAX_STANDALONE_ROOTS + 1);
    expect(catalog.result.current.standaloneRoots.at(-1)?.getId()).toBe(older.event_id);
    expect(room.getKnownEvent(root.event_id)?.isRedacted()).toBe(true);
    expect(pins.result.current).toEqual([]);
    expect(request).not.toHaveBeenCalled();
  } finally {
    pins.unmount();
    client.clear();
  }
});

it('keeps a tombstone received by an empty catalog without spending the active root budget', async () => {
  const { room, options, request } = setup();
  const root = text('$deleted', 10);
  await saveRoomEventsToCache(sessionId, roomId, messages(MAX_STANDALONE_ROOTS - 1), 'edge');
  room.getLiveTimeline().setPaginationToken('edge', Direction.Backward);
  request
    .mockResolvedValueOnce({
      start: 'edge',
      end: 'last',
      chunk: [{ ...root, content: {}, unsigned: { redacted_because: redaction(root.event_id) } }],
    })
    .mockResolvedValueOnce({ start: 'last', chunk: [root, text('$undiscovered', 5)] });
  await loadRoomStandaloneRoots(options);
  expect(room.getKnownEvent(root.event_id)?.isRedacted()).toBe(true);
  expect(getRoomStandaloneRootsStatus(room)).toBe('complete');
  expect(getRoomStandaloneRoots(room)).toHaveLength(MAX_STANDALONE_ROOTS);
  expect(getRoomStandaloneRoots(room).at(-1)?.getId()).toBe('$undiscovered');
});

const buildStandaloneIndexRecord = (
  rootId: string,
  roots: readonly MatrixEvent[],
  options: Pick<
    BuildThreadIndexRecordMapsOptions,
    'room' | 'cachedMetadata' | 'fallbackParticipantMap'
  > &
    Partial<Pick<BuildThreadIndexRecordMapsOptions, 'fallbackReplyCountMap'>>
) => {
  const { room } = options;
  const entries = withStandaloneThreadRoots([], room, [], roots, () => true);
  const data = buildCompactZeroReplyRootData({
    room,
    roomSurfaceEntries: entries,
    knownThreadRootIds: [],
  });
  return buildThreadIndexRecordMaps({
    threadId: undefined,
    compactViewRequested: true,
    visibleThreadRootData: { ids: [], indexMap: new Map(), bodyMap: new Map() },
    compactThreadRootData: data,
    visibleThreadRootEventMap: new Map(),
    compactThreadRootEventMap: buildThreadRootEventMap(entries, data.indexMap),
    compactThreadRootBodyMap: data.bodyMap,
    summaryMap: new Map(),
    fallbackSummaryMap: new Map(),
    fallbackReplyCountMap: new Map(),
    threadResolutionMap: new Map(),
    currentUserId: undefined,
    scheduledStatusMap: new Map(),
    changes: createThreadRecordChanges(),
    ignoreReplyFallback: (id) => isDeletedThreadStandaloneRoot(room, id),
    ...options,
  }).compactThreadRecordMap.get(rootId);
};

const replier = '@replier:example.org';

it('retains cached reply metadata for an answered room-scope root before threads load', async () => {
  const { room, options } = setup();
  const rootId = '$answered';
  const replyTs = 40;
  await saveRoomEventsToCache(sessionId, roomId, [text(rootId, 30)], null);
  await loadRoomStandaloneRoots(options);
  const roots = getRoomStandaloneRoots(room);
  expect(roots.map((root) => root.getId())).toEqual([rootId]);
  expect(roots[0]?.getUnsigned()['m.relations']?.['m.thread']).toBeUndefined();
  expect(room.getThread(rootId)).toBeNull();

  const record = buildStandaloneIndexRecord(rootId, roots, {
    room,
    cachedMetadata: {
      messageCountMap: new Map([[rootId, 1]]),
      latestReplyPreviewMap: new Map([[rootId, 'Cached reply']]),
      latestReplyTsMap: new Map([[rootId, replyTs]]),
      lastSenderIdMap: new Map([[rootId, replier]]),
      lastActivityTsMap: new Map([[rootId, replyTs]]),
      coverageMap: new Map(),
    },
    fallbackParticipantMap: new Map([[rootId, [replier]]]),
  });
  expect(record?.status).toMatchObject({ replyCount: 1, lastActivityTs: replyTs });
  expect(record?.presentation).toMatchObject({
    latestReplyPreviewText: 'Cached reply',
    latestReplyTs: replyTs,
    lastSenderId: replier,
    replyParticipantIds: [replier],
    participantIds: [replier, userId],
  });
});

it.each(['mounted', 'unmounted'])(
  'adopts a thread after last-reply redaction with Compact %s, including after a cache reread',
  async (compact) => {
    const { mx, room, request, wrapper, options } = setup();
    vi.spyOn(mx, 'supportsThreads').mockReturnValue(true);
    const rootId = '$older';
    const reply = (id: string, ts: number, body = 'Sample reply') =>
      new MatrixEvent({
        ...text(id, ts),
        sender: replier,
        content: {
          msgtype: 'm.text',
          body,
          'm.relates_to': { rel_type: 'm.thread', event_id: rootId },
        },
      });
    const lastReply = reply('$last-reply', 40);
    const root = {
      ...text(rootId, 30),
      unsigned: {
        'm.relations': {
          'm.thread': {
            count: 1,
            latest_event: lastReply.event,
            'io.mindroom.latest_reply': lastReply.event,
          },
        },
      },
    };
    await saveRoomEventsToCache(sessionId, roomId, [root], null);
    await updateRoomOfflineProgress(sessionId, roomId, { exhausted: true });
    vi.spyOn(mx, 'fetchRoomEvent').mockResolvedValue(root);
    vi.spyOn(mx, 'getOrCreateFilter').mockResolvedValue('thread-filter');
    request.mockResolvedValueOnce({ start: '', chunk: [structuredClone(root)] });
    await room.fetchRoomThreads();
    request.mockClear();
    const thread = room.getThread(rootId)!;
    thread.addEvents([mx.getEventMapper()({ ...lastReply.event })], false);
    expect(thread.length).toBe(1);
    expect(room.findEventById('$last-reply')?.threadRootId).toBe(rootId);
    const onDelete = vi.fn();
    room.on(ThreadEvent.Delete, onDelete);
    const mountCompact = () =>
      renderHook(
        () => ({
          ...useRoomStandaloneRoots(room, true),
          cachedMetadata: useThreadOverviewCachedMetadata(room),
        }),
        { wrapper }
      );
    const first = mountCompact();
    await waitFor(() => expect(first.result.current.settled).toBe(true));
    expect(first.result.current.standaloneRoots).toEqual([]);
    expect(room.getUnfilteredTimelineSet().findEventById(rootId)).toBeUndefined();
    const before = thread.rootEvent?.getUnsigned()['m.relations'];
    expect(before?.['m.thread']).toBeDefined();
    act(() =>
      first.result.current.cachedMetadata.applyUpdate({
        rootId,
        nextReplyPreviewText: 'Sample reply',
        nextReplyTs: lastReply.getTs(),
        nextActivityTs: lastReply.getTs(),
        nextLastSenderId: replier,
        nextMessageCount: 1,
      })
    );
    if (compact === 'unmounted') first.unmount();

    const redactLastReply = redaction('$last-reply', replier);
    await act(async () => {
      await room.addLiveEvents([new MatrixEvent(redactLastReply)], { addToState: false });
    });
    expect(onDelete.mock.calls[0]?.[0]).toBe(thread);
    expect(room.getThread(rootId)).toBeNull();
    expect(before?.['m.thread']).toBeDefined();
    expect(thread.rootEvent?.getUnsigned()['m.relations']?.['m.thread']).toBeUndefined();
    const { result } = compact === 'unmounted' ? mountCompact() : first;
    const checkRecord = () => {
      const { cachedMetadata, standaloneRoots } = result.current;
      expect(standaloneRoots).toEqual([thread.rootEvent]);
      expect(cachedMetadata.latestReplyPreviewMap.get(rootId)).toBe('Sample reply');
      const record = buildStandaloneIndexRecord(rootId, standaloneRoots, {
        room,
        fallbackReplyCountMap: new Map([[rootId, 1]]),
        cachedMetadata,
        fallbackParticipantMap: new Map([[rootId, [replier]]]),
      });
      expect(record?.status).toMatchObject({
        isKnownThreadRoot: true,
        replyCount: 0,
        lastActivityTs: root.origin_server_ts,
      });
      expect(record?.presentation.messageCount).toBe(0);
      expect(record?.presentation.latestReplyPreviewText).toBeUndefined();
      expect(record?.presentation.latestReplyTs).toBeUndefined();
      expect(record?.presentation.lastSenderId).not.toBe(replier);
      expect(record?.presentation.participantIds).not.toContain(replier);
      expect(record?.presentation.peopleIds).not.toContain(replier);
    };
    await waitFor(checkRecord);

    await saveRoomEventsToCache(sessionId, roomId, [redactLastReply]);
    expect(
      (await loadCachedRoomEvent(sessionId, roomId, rootId))?.unsigned?.['m.relations']?.[
        'm.thread'
      ]?.count
    ).toBe(0);
    await act(async () => {
      notifyStandaloneRootRecovery(room);
      await loadRoomStandaloneRoots(options);
    });
    await waitFor(checkRecord);
    expect(request).not.toHaveBeenCalled();

    vi.spyOn(mx, 'fetchRelations').mockResolvedValue({ chunk: [] });
    await act(async () => {
      await runThreadOpenSdkBootstrap({
        room,
        mx,
        threadId: rootId,
        debugTraceId: undefined,
        isMounted: () => true,
        pinThreadToBottomOnOpen: vi.fn(),
        persistThreadEventCache: vi.fn(),
        setSupplementalThreadEvents: vi.fn(),
        shouldScrollToLatestOnOpen: false,
        onBootstrap: vi.fn(),
      });
    });
    expect(room.getThread(rootId)?.length).toBe(0);
    expect(room.getThread(rootId)?.replyToEvent).toBeFalsy();
    checkRecord();

    await act(async () => {
      await room.addLiveEvents([reply('$new-reply', 150, 'New reply')], { addToState: false });
    });
    await waitFor(() => expect(room.getThread(rootId)?.length).toBeGreaterThan(0));
    await waitFor(() => expect(result.current.standaloneRoots).toEqual([]));
    const answered = buildThreadRecord({ room, threadRootId: rootId });
    expect(answered.status.replyCount).toBe(1);
    expect(answered.presentation.latestReplyPreviewText).toBe('New reply');
  }
);

it('discards a stranded preview from a zero-count cached thread bundle on cold load', async () => {
  const { room, request, options } = setup();
  const rootId = '$older';
  const stale = text('$deleted-reply', 40);
  stale.content = {
    msgtype: 'm.text',
    body: 'Deleted preview',
    'm.relates_to': { rel_type: 'm.thread', event_id: rootId },
  };
  await saveRoomEventsToCache(
    sessionId,
    roomId,
    [
      {
        ...text(rootId, 30),
        unsigned: {
          'm.relations': { 'm.thread': { count: 0, 'io.mindroom.latest_reply': stale } },
        },
      },
    ],
    null
  );
  await loadRoomStandaloneRoots(options);
  const root = room.getKnownEvent(rootId);
  expect(root?.getId()).toBe(rootId);
  expect(root?.getUnsigned()['m.relations']?.['m.thread']).toBeUndefined();
  const record = buildThreadRecord({ room, threadRootId: rootId, threadRootEvent: root! });
  expect(record.presentation.messageCount).toBe(0);
  expect(record.presentation.latestReplyPreviewText ?? '').not.toContain('Deleted preview');
  expect(request).not.toHaveBeenCalled();
});
