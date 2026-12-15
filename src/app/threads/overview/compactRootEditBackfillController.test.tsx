import 'fake-indexeddb/auto';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { useState } from 'react';
import { Direction, MatrixClient, MatrixEvent, Room } from 'matrix-js-sdk';
import { afterEach, expect, it, onTestFinished, vi } from 'vitest';
import { deleteCacheStoreDb, saveRoomEventsToCache } from '../../event-store/cache/db';
import {
  getRoomStandaloneRoots,
  loadRoomStandaloneRoots,
} from '../../event-store/threads/roomStandaloneRoots';
import { recordThreadLinkHistory } from '../../event-store/thread-links/threadLinkHistory';
import { threadLinkIndex } from '../../event-store/thread-links/threadLinkIndex';
import { useCompactRootEditBackfillController } from './compactRootEditBackfillController';

let renderer: ReactTestRenderer | undefined;
const sessionId = 'detached-backfill-test';
afterEach(async () => {
  act(() => renderer?.unmount());
  renderer = undefined;
  vi.useRealTimers();
  vi.unstubAllGlobals();
  await deleteCacheStoreDb(sessionId);
});

it('starts root edit requests after paint and does not mark a cancelled start as attempted', async () => {
  vi.useFakeTimers();
  let frame!: FrameRequestCallback;
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
    frame = callback;
    return 1;
  });
  vi.stubGlobal('cancelAnimationFrame', vi.fn());
  const roomId = '!room:example.org';
  const userId = '@agent:example.org';
  const mx = new MatrixClient({ baseUrl: 'https://example.org', userId });
  const room = new Room(roomId, mx, userId);
  const relations = vi
    .spyOn(mx, 'relations')
    .mockResolvedValue({ events: [], originalEvent: null, nextBatch: null, prevBatch: null });
  const root = new MatrixEvent({
    event_id: '$root',
    room_id: roomId,
    sender: userId,
    type: 'm.room.message',
    content: { msgtype: 'm.text', body: 'Thinking...' },
  });
  const options = {
    mx,
    room,
    overviewThreadRootIds: ['$root'],
    roomSurfaceEventEntries: [{ event: root }],
    roomThreadListThreads: [],
    beginRoomCacheWrite: () => vi.fn(),
    setOverviewRefreshCounter: vi.fn(),
  };
  const Harness = ({ enabled }: { enabled: boolean }) => {
    useCompactRootEditBackfillController({ ...options, enabled });
    return null;
  };
  act(() => {
    renderer = create(<Harness enabled />);
  });
  expect(relations).not.toHaveBeenCalled();
  frame(0);
  expect(relations).not.toHaveBeenCalled();
  act(() => renderer?.update(<Harness enabled={false} />));
  await vi.runOnlyPendingTimersAsync();
  expect(relations).not.toHaveBeenCalled();

  act(() => renderer?.update(<Harness enabled />));
  frame(0);
  await vi.runOnlyPendingTimersAsync();
  expect(relations).toHaveBeenCalledOnce();
  expect(relations).toHaveBeenCalledWith(
    roomId,
    '$root',
    'm.replace',
    'm.room.message',
    expect.anything()
  );
});

it.each([
  ['remote-only', false],
  ['remote-only', true],
  ['cached', false],
] as const)(
  'repairs a %s detached streaming placeholder and its citation (bundled edit: %s)',
  async (source, bundled) => {
    const roomId = '!room:example.org';
    const userId = '@agent:example.org';
    const mx = new MatrixClient({ baseUrl: 'https://example.org', userId });
    const room = new Room(roomId, mx, userId);
    mx.store.storeRoom(room);
    room.updateMyMembership('join');
    const body = `Thinking… https://matrix.to/#/${roomId}/$target`;
    const raw = {
      event_id: '$detached',
      room_id: roomId,
      sender: userId,
      origin_server_ts: 100,
      unsigned: {},
      type: 'm.room.message',
      content: { msgtype: 'm.text', body },
    };
    await room.addLiveEvents(
      [
        new MatrixEvent({
          ...raw,
          event_id: '$target',
          content: { msgtype: 'm.text', body: 'Target' },
        }),
      ],
      { addToState: false }
    );
    onTestFinished(recordThreadLinkHistory(mx));
    const request = vi
      .spyOn(mx, 'createMessagesRequest')
      .mockResolvedValueOnce({ start: 'edge', chunk: [raw] });
    if (source === 'cached') await saveRoomEventsToCache(sessionId, roomId, [raw], null);
    else room.getLiveTimeline().setPaginationToken('edge', Direction.Backward);
    await loadRoomStandaloneRoots({
      room,
      sessionId,
      signal: new AbortController().signal,
    });
    expect(request).toHaveBeenCalledTimes(source === 'cached' ? 0 : 1);
    expect(room.getTimelineForEvent(raw.event_id)).toBeNull();
    expect(room.findEventById(raw.event_id)?.getId()).toBe(raw.event_id);
    const [root] = getRoomStandaloneRoots(room);
    expect(root?.getId()).toBe(raw.event_id);
    const completed = { msgtype: 'm.text', body: 'Sample completed result' };
    const edit = {
      ...raw,
      event_id: '$completed',
      origin_server_ts: 200,
      content: {
        ...completed,
        'm.new_content': completed,
        'm.relates_to': { rel_type: 'm.replace', event_id: raw.event_id },
      },
    };
    // Exercise SDK mapping, including when /event applies a distinct model of the same edit.
    vi.spyOn(mx, 'fetchRoomEvent').mockResolvedValue(
      bundled ? { ...raw, unsigned: { 'm.relations': { 'm.replace': edit } } } : raw
    );
    vi.spyOn(mx, 'fetchRelations').mockResolvedValue({ chunk: [edit] });
    const index = threadLinkIndex(mx);
    const citations = () => {
      index.flush();
      return index.connections({ roomId, threadId: '$target' });
    };
    expect(citations()).toHaveLength(source === 'cached' ? 0 : 1);
    const persist = vi.fn();
    const options = {
      mx,
      room,
      enabled: true,
      overviewThreadRootIds: [raw.event_id],
      roomSurfaceEventEntries: [],
      roomThreadListThreads: [],
      beginRoomCacheWrite: () => persist,
    };
    const Harness = () => {
      const [, setOverviewRefreshCounter] = useState(0);
      useCompactRootEditBackfillController({ ...options, setOverviewRefreshCounter });
      return <output>{String(root?.getContent().body)}</output>;
    };
    vi.useFakeTimers();
    act(() => {
      renderer = create(<Harness />);
    });
    expect(renderer?.root.findByType('output').children).toEqual([body]);
    await act(async () => {
      await vi.runAllTimersAsync();
    });
    expect(root?.getContent().body).toBe(completed.body);
    if (!bundled) expect(renderer?.root.findByType('output').children).toEqual([completed.body]);
    expect(citations()).toEqual([]);
    if (source === 'cached') expect(persist).toHaveBeenCalledExactlyOnceWith([root]);
    else expect(persist).not.toHaveBeenCalled();
  }
);
