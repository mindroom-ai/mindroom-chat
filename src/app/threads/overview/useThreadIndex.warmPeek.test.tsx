// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, render } from '@testing-library/react';
import { createStore, Provider } from 'jotai';
import { createClient, MatrixEvent, ReceiptType, Room } from 'matrix-js-sdk';
import { useLayoutEffect } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { SyncEngineProvider } from '../../event-store/engine/engineContext';
import { createSyncEngine } from '../../event-store/engine/syncEngine';
import type { ThreadFilterState } from '../../event-store/threads/roomThreadOverviewModel';
import * as roomThreadList from '../../event-store/threads/roomThreadList';
import * as threadRecord from '../../event-store/threads/threadRecord';
import { DIRECT_ROOM_TIMELINE_FILTER_STATE } from '../../event-store/timeline/roomTimelineViewState';
import { PassivePeekContext, usePanePaused } from '../../lib/hooks/usePaneCollapsed';
import { MatrixClientProvider } from '../../matrix/hooks/useMatrixClient';
import { StateEvent } from '../../matrix/types/room';
import {
  ignoredThreadsAccountAtom,
  pendingIgnoredThreadsAtom,
  unignoreThread,
} from '../../preferences/roamingIgnoredThreads';
import {
  useReusedRoomOverview,
  useRoomOverviewReuse,
  type RoomOverviewReuse,
} from './roomOverviewReuse';
import {
  useThreadOverviewListenedFirst,
  useThreadOverviewRefreshCounter,
  type ThreadOverviewRefresh,
} from './threadOverviewRefreshCounter';
import { useThreadIndex, type UseThreadIndexResult } from './useThreadIndex';

const triggersState = vi.hoisted(() => ({ triggersReady: true }));

vi.mock('../../triggers/useRoomTriggers', async () => {
  const shared = await import('../../triggers/useRoomTriggers.test.shared');
  return {
    ...shared,
    useRoomTriggers: () => ({
      ...shared.useRoomTriggers(),
      triggersReady: triggersState.triggersReady,
    }),
  };
});

afterEach(() => {
  triggersState.triggersReady = true;
  cleanup();
  vi.restoreAllMocks();
});

it('freezes matching Compact peeks and refreshes the warm snapshot when the drag commits', async () => {
  const userId = '@self:example.org';
  const roomId = '!warm-peek:example.org';
  const mx = createClient({ baseUrl: 'https://matrix.example.org', userId });
  vi.spyOn(mx, 'supportsThreads').mockReturnValue(true);
  const engine = createSyncEngine({ mx });
  const room = new Room(roomId, mx, userId);
  const queryClient = new QueryClient();
  const store = createStore();
  const message = (id: string, body: string, ts: number, threadId?: string) =>
    new MatrixEvent({
      type: 'm.room.message',
      room_id: roomId,
      event_id: id,
      sender: '@member:example.org',
      origin_server_ts: ts,
      content: {
        msgtype: 'm.text',
        body,
        ...(threadId ? { 'm.relates_to': { rel_type: 'm.thread', event_id: threadId } } : {}),
      },
    });
  const first = message('$root-1', 'First topic', 1_000);
  const second = message('$root-2', 'Second topic', 2_000);
  await room.addLiveEvents([first], { addToState: false });
  const firstReply = message('$reply-1', 'Later reply', 3_000, '$root-1');
  room.createThread('$root-1', first, [firstReply], false);
  const linkedTimelines = [room.getLiveTimeline()];
  let entries = [{ event: first, absoluteIndex: 0 }];
  const ignoredUsersSet = new Set<string>();
  const threadResolutionMap = new Map();
  const summaryMap = new Map();
  const onStoreThreadSummary = () => undefined;

  const build = vi.spyOn(threadRecord, 'buildThreadRecordMap');
  const buildUnreads = vi.spyOn(threadRecord, 'buildThreadUnreadMap');
  const sort = vi.spyOn(roomThreadList, 'sortThreadsByActivity');
  const readThreads = vi.spyOn(room, 'getThreads');
  const load = vi.spyOn(roomThreadList, 'loadRoomThreads').mockResolvedValue(undefined);
  const clearWork = () => {
    build.mockClear();
    buildUnreads.mockClear();
    sort.mockClear();
    readThreads.mockClear();
    load.mockClear();
  };

  type Props = {
    focus?: 'event' | 'overview';
    filter?: ThreadFilterState;
    uncommittedBackPeek?: boolean;
  };
  type ListProps = Props & { roomOverviewReuse?: RoomOverviewReuse };
  type IndexProps = ListProps & { listened: ThreadOverviewRefresh | undefined };
  let committed: UseThreadIndexResult | undefined;
  let waitingCommits = 0;
  const listCommits: string[][] = [];
  function Index({
    focus,
    filter = DIRECT_ROOM_TIMELINE_FILTER_STATE,
    uncommittedBackPeek = false,
    listened,
    roomOverviewReuse,
  }: IndexProps) {
    const { overviewRefreshCounter, overviewChanges } = useThreadOverviewRefreshCounter(
      room,
      undefined,
      listened
    );
    const index = useThreadIndex({
      room,
      roomOverviewReuse,
      uncommittedBackPeek,
      threadId: undefined,
      eventId: focus ? '$root-2' : undefined,
      focusEventInRoom: focus === 'event',
      focusedRoomOverviewRequested: focus === 'overview',
      compactViewRequested: true,
      effectiveViewMode: 'compact',
      linkedTimelines,
      renderableEventEntries: entries,
      ignoredUsersSet,
      showHiddenEvents: false,
      hideMembershipEvents: false,
      hideNickAvatarEvents: false,
      summaryMap,
      threadResolutionMap,
      currentUserId: userId,
      requestedThreadFilterState: filter,
      threadSortFreezeState: null,
      overviewRefreshCounter,
      overviewChanges,
      sessionId: engine.sessionId,
      mx,
      onStoreThreadSummary,
    });
    useLayoutEffect(() => {
      committed = index;
      listCommits.push(index.roomThreadListThreads.map(({ id }) => id));
      return () => {
        committed = undefined;
      };
    }, [index]);
    return null;
  }
  function List(props: ListProps) {
    const paused = usePanePaused();
    const reuse = useReusedRoomOverview(props.roomOverviewReuse);
    const listened = useThreadOverviewListenedFirst(room, undefined, !reuse);
    useLayoutEffect(() => {
      if (listened === 'waiting') waitingCommits += 1;
    }, [listened]);
    if (listened === 'waiting' || (reuse && !paused && !reuse.overviewChanges.listened)) {
      return null;
    }
    return <Index {...props} listened={reuse ?? listened} />;
  }
  function RetainedList({ props }: { props: Props | null }) {
    const roomOverviewReuse = useRoomOverviewReuse(room, true, !props);
    return props && <List {...props} roomOverviewReuse={roomOverviewReuse} />;
  }
  const page = (passive: boolean, props: Props | null = {}, retain = false) => (
    <Provider store={store}>
      <QueryClientProvider client={queryClient}>
        <MatrixClientProvider value={mx}>
          <SyncEngineProvider engine={engine}>
            <PassivePeekContext.Provider value={passive}>
              {retain ? <RetainedList props={props} /> : props && <List {...props} />}
            </PassivePeekContext.Provider>
          </SyncEngineProvider>
        </MatrixClientProvider>
      </QueryClientProvider>
    </Provider>
  );
  const snapshot = () => {
    if (!committed) throw new Error('Expected a committed index');
    return committed;
  };
  const cards = () => snapshot().compactOverviewOrdering.displayOrderedIds;
  const expectFrozen = (warm: UseThreadIndexResult) => {
    expect(snapshot().roomThreadListThreads).toBe(warm.roomThreadListThreads);
    expect(cards()).toBe(warm.compactOverviewOrdering.displayOrderedIds);
    expect(snapshot().compactThreadRecordMap).toBe(warm.compactThreadRecordMap);
    expect(snapshot().triggersReady).toBe(triggersState.triggersReady);
    expect(build).not.toHaveBeenCalled();
    expect(buildUnreads).not.toHaveBeenCalled();
    expect(sort).not.toHaveBeenCalled();
    expect(readThreads).not.toHaveBeenCalled();
    expect(load).not.toHaveBeenCalled();
  };

  triggersState.triggersReady = false;
  let view!: ReturnType<typeof render>;
  await act(async () => {
    view = render(page(false));
    await Promise.resolve();
  });
  expect(cards()).toEqual(['$root-1']);
  const frozen = snapshot();
  expect(frozen.triggersReady).toBe(false);
  view.rerender(page(false, null));
  triggersState.triggersReady = true;
  await room.addLiveEvents([second], { addToState: false });
  entries = [...entries, { event: second, absoluteIndex: 1 }];

  clearWork();
  waitingCommits = 0;
  view.rerender(page(true));
  expect(waitingCommits).toBe(0);
  expectFrozen(frozen);
  act(() => {
    room.currentState.setStateEvents([
      new MatrixEvent({
        type: StateEvent.RoomPinnedEvents,
        event_id: '$live-pins',
        state_key: '',
        room_id: roomId,
        content: { pinned: ['$outside-index'] },
      }),
    ]);
  });
  expect(snapshot().pinnedEventIds).toEqual(['$outside-index']);
  expectFrozen(frozen);

  // Isolate each focus flag with the same cache key, then return to the frozen snapshot.
  for (const focus of ['event', 'overview'] as const) {
    view.rerender(page(true, { focus }));
    expect(build).toHaveBeenCalled();
    expect(sort).toHaveBeenCalled();
    expect(load).not.toHaveBeenCalled();
    expect(new Set(cards())).toEqual(new Set(['$root-1', '$root-2']));
    clearWork();
    view.rerender(page(true));
    expectFrozen(frozen);
  }

  const filter = { ...DIRECT_ROOM_TIMELINE_FILTER_STATE, freeText: 'second' };
  view.rerender(page(true, { filter }));
  expect(build).toHaveBeenCalled();
  expect(cards()).toEqual(['$root-2']);

  // The retained owner keeps the unread baseline while the Index remounts paused.
  clearWork();
  view.rerender(page(false, {}, true));
  const retained = snapshot();
  const previousUnreads = sort.mock.lastCall?.[1];
  expect(previousUnreads?.get('$root-1')).toBe(true);
  view.rerender(page(false, null, true));
  clearWork();
  view.rerender(page(true, {}, true));
  expectFrozen(retained);
  // Creating a thread delivers a real ThreadEvent.New while the peek is paused.
  await act(async () => {
    const reply = message('$reply-2', 'New reply', 2_100, '$root-2');
    room.createThread('$root-2', second, [reply], false);
    // The SDK looks up the new reply for its synthetic sender receipt during createThread.
    expect(readThreads).toHaveBeenCalledOnce();
    readThreads.mockClear();
    room.addReceipt(
      new MatrixEvent({
        type: 'm.receipt',
        room_id: roomId,
        content: {
          '$reply-1': { [ReceiptType.Read]: { [userId]: { ts: 3_000, thread_id: '$root-1' } } },
        },
      })
    );
    await Promise.resolve();
  });
  expectFrozen(retained);

  listCommits.length = 0;
  await act(async () => {
    view.rerender(page(false, {}, true));
    await Promise.resolve();
  });
  expect(build).toHaveBeenCalled();
  expect(new Set(cards())).toEqual(new Set(['$root-1', '$root-2']));
  const refreshed = snapshot();
  // The older unread thread comes first, ahead of the more recent thread read during the peek.
  expect(buildUnreads.mock.calls[0]?.[3]?.previous).toBe(previousUnreads);
  expect(sort.mock.calls[0]?.[1]?.get('$root-1')).toBe(false);
  expect(listCommits[0]).toEqual(['$root-2', '$root-1']);
  expect(refreshed.triggersReady).toBe(true);
  const presentation = refreshed.compactThreadRecordMap.get('$root-2')?.presentation;
  expect(presentation?.latestReplyPreviewText).toBe('New reply');

  view.rerender(page(false, null));
  clearWork();
  view.rerender(page(true));
  expectFrozen(refreshed);

  // The explicit peek flag works without a passive pane, but a warm index is not proof of listing.
  view.rerender(page(false, null));
  view.rerender(page(false, { uncommittedBackPeek: true }));
  expectFrozen(refreshed);
  expect(snapshot().threadListLoading).toBe(true);
  expect(snapshot().threadListSettled).toBe(false);
  await act(async () => snapshot().refreshRoomThreadList());
  expect(load).toHaveBeenCalledOnce();
  load.mockClear();
  expectFrozen(refreshed);

  const hideIgnored = { ...DIRECT_ROOM_TIMELINE_FILTER_STATE, ignored: 'exclude' as const };
  act(() => {
    store.set(ignoredThreadsAccountAtom, {
      userId,
      rooms: { [roomId]: { '$root-1': { ignored_at: 2_200, watermark_ts: 1_000 } } },
    });
    store.set(pendingIgnoredThreadsAtom, { userId, deviceId: 'device', edits: {} });
    view.rerender(page(false, { filter: hideIgnored }));
  });
  expect(cards()).toEqual(['$root-2']);
  expect(snapshot().ignoredCount).toBe(1);
  view.rerender(page(false, null));
  act(() => unignoreThread(store, roomId, '$root-1'));
  view.rerender(page(true, { filter: hideIgnored }));
  expect(new Set(cards())).toEqual(new Set(['$root-1', '$root-2']));
  expect(snapshot().ignoredCount).toBe(0);
});
