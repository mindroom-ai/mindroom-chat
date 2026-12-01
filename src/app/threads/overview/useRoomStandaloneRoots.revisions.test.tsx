// @vitest-environment jsdom
import { act, renderHook } from '@testing-library/react';
import {
  ClientEvent,
  Direction,
  MatrixEvent,
  RoomEvent,
  ThreadEvent,
  type IEvent,
} from 'matrix-js-sdk';
import { expect, it, vi } from 'vitest';
import { clearRoomCachedContent, saveRoomEventsToCache } from '../../event-store/cache/db';
import { revokeRoomCacheStoreWrites } from '../../event-store/cache/db/cacheStoreDb';
import { updateRoomOfflineProgress } from '../../event-store/cache/db/cacheStoreMeta';
import { createBackfillScheduler } from '../../event-store/engine/backfillScheduler';
import { createGapFillExecutor } from '../../event-store/engine/gapFillExecutor';
import {
  findRoomStandaloneRootEvent,
  getRoomStandaloneRoots,
  getRoomStandaloneRootsStatus,
  loadRoomStandaloneRoots,
  notifyStandaloneRootRecovery,
  subscribeRoomStandaloneRoots,
} from '../../event-store/threads/roomStandaloneRoots';
import { buildCompactZeroReplyRootData } from '../../event-store/threads/compactThreadRootData';
import { useRoomStandaloneRoots } from './useRoomStandaloneRoots';
import { withStandaloneThreadRoots } from './useThreadIndex';
import {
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
    const pin = new MatrixEvent(structuredClone(deleted));
    const pinnedEntries = () => withStandaloneThreadRoots([], room, [pin], [], () => true);
    expect(pinnedEntries().map(({ event }) => event.getId())).toEqual(['$deleted']);
    await deliver(new MatrixEvent(redaction('$deleted')));
    expect(pin.isRedacted()).toBe(false);
    expect(pinnedEntries()).toEqual([]);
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

it('shows an older thread as standalone after its last reply is redacted, even with a stale summary', async () => {
  const { mx, room, request, wrapper, options } = setup();
  vi.spyOn(mx, 'supportsThreads').mockReturnValue(true);
  const rootId = '$older';
  const reply = (id: string, ts: number) =>
    new MatrixEvent({
      ...text(id, ts),
      content: {
        msgtype: 'm.text',
        body: 'Sample reply',
        'm.relates_to': { rel_type: 'm.thread', event_id: rootId },
      },
    });
  const lastReply = reply('$last-reply', 40);
  const root = {
    ...text(rootId, 30),
    unsigned: { 'm.relations': { 'm.thread': { count: 1, latest_event: lastReply.event } } },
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
  const { result } = renderHook(
    () => {
      const { standaloneRoots, settled } = useRoomStandaloneRoots(room, true);
      const roomSurfaceEntries = withStandaloneThreadRoots(
        [],
        room,
        [],
        standaloneRoots,
        () => true
      );
      const { ids } = buildCompactZeroReplyRootData({
        room,
        roomSurfaceEntries,
        knownThreadRootIds: [],
      });
      return { ids, settled };
    },
    { wrapper }
  );
  await waitFor(() => expect(result.current.settled).toBe(true));
  expect(result.current.ids).toEqual([]);
  expect(room.getUnfilteredTimelineSet().findEventById(rootId)).toBeUndefined();

  await act(async () => {
    await room.addLiveEvents([new MatrixEvent(redaction('$last-reply'))], { addToState: false });
  });
  expect(onDelete.mock.calls[0]?.[0]).toBe(thread);
  expect(room.getThread(rootId)).toBeNull();
  expect(thread.rootEvent?.getUnsigned()['m.relations']?.['m.thread']).toBeDefined();
  await waitFor(() => expect(result.current.ids).toEqual([rootId]));

  await act(async () => {
    notifyStandaloneRootRecovery(room);
    await loadRoomStandaloneRoots(options);
  });
  expect(result.current.ids).toEqual([rootId]);
  expect(findRoomStandaloneRootEvent(room, rootId)).toBeDefined();
  expect(request).not.toHaveBeenCalled();

  await act(async () => {
    await room.addLiveEvents([reply('$new-reply', 150)], { addToState: false });
  });
  await waitFor(() => expect(room.getThread(rootId)?.length).toBeGreaterThan(0));
  await waitFor(() => expect(result.current.ids).toEqual([]));
});
