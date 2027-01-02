// @vitest-environment jsdom
import { createStore, Provider } from 'jotai';
import { createClient, MatrixEvent, NotificationCountType, Room, RoomEvent } from 'matrix-js-sdk';
import type { ReactNode } from 'react';
import { act, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PassivePeekContext } from '../../lib/hooks/usePaneCollapsed';
import {
  buildPerTagStateKey,
  MINDROOM_THREAD_TAGS_EVENT,
  RESOLVED_TAG,
} from '../../event-store/threads/threadTags';
import { QUIET_AFTER_MS } from '../../event-store/threads/threadWorkflow';
import type { ThreadRecord, ThreadStatusSnapshot } from '../../event-store/threads/types';
import { getThreadUnread } from '../../event-store/threads/roomThreadList';
import { keepUnthreadedReceiptEvents } from '../../matrix/receiptReadTs';
import {
  clearThreadReceiptTargets,
  rememberThreadReceiptTargets,
} from '../../matrix/threadReceiptTargets';
import { roomToUnreadAtom } from '../../matrix/state/roomToUnread';
import type { CompactLaterSort } from '../../preferences/compactLaterSort';
import {
  crossRoomThreadIndexAtom,
  emptyCrossRoomThreadIndexSnapshot,
  getCrossRoomThreadIndexKey,
  type CrossRoomThreadIndexEntry,
} from '../cross-room/crossRoomThreadIndex';
import { useCompactThreadSections } from './useCompactThreadSections';

const readSignals = vi.hoisted(() => vi.fn<() => Record<string, unknown>>(() => ({})));
vi.mock('../cross-room/threadSignalsReader', () => ({
  getThreadSignalsReader: () => ({ read: readSignals }),
}));

const ROOM_ID = '!room:example.org';
const NOW = 1_000;

/** A room whose state the hook must not read: the records carry the job flags. */
const room = () => {
  const getStateEvents = vi.fn(() => []);
  const value = {
    roomId: ROOM_ID,
    myUserId: '@me:example.org',
    client: {},
    currentState: { getStateEvents },
  } as unknown as Room;
  return { room: value, getStateEvents };
};

const record = (rootId: string, status: Partial<ThreadStatusSnapshot> = {}): ThreadRecord =>
  ({
    roomId: ROOM_ID,
    threadRootId: rootId,
    status: { isStreaming: false, isResolved: false, scheduledTaskCount: 0, tags: [], ...status },
  }) as unknown as ThreadRecord;

const recordsOf = (...items: ThreadRecord[]) =>
  new Map(items.map((item) => [item.threadRootId, item] as const));

const EMPTY_NEEDS_YOU = { id: 'needsYou', rootIds: [] };

const wrapperOf =
  (store: ReturnType<typeof createStore>) =>
  ({ children }: { children: ReactNode }) => <Provider store={store}>{children}</Provider>;

describe('useCompactThreadSections', () => {
  afterEach(() => {
    vi.useRealTimers();
    readSignals.mockReset().mockReturnValue({});
  });

  it('reads nothing while Sections are off', () => {
    const { room: offRoom } = room();
    const { result } = renderHook(
      () =>
        useCompactThreadSections({
          room: offRoom,
          now: undefined,
          threadRootIds: ['$a'],
          threadRecordMap: recordsOf(record('$a')),
          pinnedRootIds: [],
          laterSort: 'nextUp',
        }),
      { wrapper: wrapperOf(createStore()) }
    );

    expect(result.current).toBeUndefined();
  });

  it('starts a read thread with replies in Quiet before the cross-room index has entries', () => {
    const rootId = '$read';
    const userId = '@me:example.org';
    const sdkRoom = new Room(
      ROOM_ID,
      createClient({ baseUrl: 'https://example.org', userId }),
      userId
    );
    sdkRoom.getUnfilteredTimelineSet().addLiveEvent(
      new MatrixEvent({
        event_id: rootId,
        room_id: ROOM_ID,
        sender: userId,
        origin_server_ts: NOW,
        type: 'm.room.message',
        content: { msgtype: 'm.text', body: 'Notes' },
      }),
      { addToState: false }
    );
    const findEventById = vi.spyOn(sdkRoom, 'findEventById');
    const store = createStore();
    readSignals.mockReturnValue({ mentionedMe: false, newCount: 0 });
    const input = {
      room: sdkRoom,
      now: NOW + QUIET_AFTER_MS,
      threadRootIds: [rootId],
      threadRecordMap: recordsOf(record(rootId, { lastActivityTs: NOW, replyCount: 2 })),
      pinnedRootIds: [],
      laterSort: 'nextUp' as const,
    };
    const renders: ReturnType<typeof useCompactThreadSections>[] = [];
    renderHook(
      () => {
        const snapshot = useCompactThreadSections(input);
        renders.push(snapshot);
        return snapshot;
      },
      { wrapper: wrapperOf(store) }
    );

    expect(store.get(crossRoomThreadIndexAtom).entries.size).toBe(0);
    expect(renders[0]?.sections).toEqual([EMPTY_NEEDS_YOU, { id: 'quiet', rootIds: [rootId] }]);
    // The signal reader is mocked; this checks only fallback entry construction.
    expect(findEventById).not.toHaveBeenCalled();
  });

  it('never puts a warm-replayed thread in Needs you when its receipt names a detached edit', async () => {
    const userId = '@me:example.org';
    const mx = createClient({ baseUrl: 'https://example.org', userId });
    mx.threadSupportPending = new Promise(() => {});
    vi.spyOn(mx, 'supportsThreads').mockReturnValue(true);
    const room = new Room(ROOM_ID, mx, userId);
    mx.store.storeRoom(room);
    mx.reEmitter.reEmit(room, [RoomEvent.Receipt]);
    const stop = keepUnthreadedReceiptEvents(mx);
    const root = new MatrixEvent({
      event_id: '$root',
      room_id: ROOM_ID,
      sender: userId,
      type: 'm.room.message',
      origin_server_ts: 10,
      content: { msgtype: 'm.text', body: 'Plans' },
    });
    const reply = new MatrixEvent({
      ...root.event,
      event_id: '$reply',
      sender: '@writer:example.org',
      origin_server_ts: 30,
      content: {
        ...root.event.content,
        'm.relates_to': { rel_type: 'm.thread', event_id: '$root' },
      },
    });
    room.getUnfilteredTimelineSet().addLiveEvent(root, { addToState: false });
    const thread = room.createThread('$root', root, [reply], false);
    await vi.waitFor(() => expect(thread.findEventById('$reply')).toBe(reply));
    const receipt = {
      type: 'm.receipt',
      content: {
        '$detached-edit': {
          'm.read': {
            [userId]: {
              ts: 1000,
              thread_id: '$root',
            },
          },
        },
      },
    };
    rememberThreadReceiptTargets(userId, ROOM_ID, [
      {
        threadId: '$root',
        raw: {
          ...reply.event,
          event_id: '$detached-edit',
          origin_server_ts: 40,
          content: { 'm.relates_to': { rel_type: 'm.replace', event_id: '$reply' } },
        },
        find: (id) => (id === '$reply' ? reply.event : undefined),
      },
    ]);
    room.addReceipt(new MatrixEvent(receipt));
    const fetchEvent = vi.spyOn(mx, 'fetchRoomEvent');
    const store = createStore();
    const renders: ReturnType<typeof useCompactThreadSections>[] = [];
    try {
      renderHook(
        () => {
          const snapshot = useCompactThreadSections({
            room,
            now: NOW + QUIET_AFTER_MS,
            threadRootIds: ['$root'],
            pinnedRootIds: [],
            laterSort: 'nextUp',
            threadRecordMap: recordsOf(
              record('$root', {
                lastActivityTs: 30,
                replyCount: 1,
                isUnread: getThreadUnread(thread, userId),
              })
            ),
          });
          renders.push(snapshot);
          return snapshot;
        },
        { wrapper: wrapperOf(store) }
      );
      expect(room.findEventById('$detached-edit')).toBeUndefined();
      expect(renders.length).toBeGreaterThan(0);
      for (const render of renders) {
        expect(render?.sections).toEqual([EMPTY_NEEDS_YOU, { id: 'quiet', rootIds: ['$root'] }]);
      }
      expect(fetchEvent).not.toHaveBeenCalled();
    } finally {
      stop();
      clearThreadReceiptTargets(userId);
    }
  });

  it('keeps an old thread with replies in Needs you if neither the room nor the index has it', () => {
    const { room: missingRoom } = room();
    const rootId = '$missing';
    const { result } = renderHook(
      () =>
        useCompactThreadSections({
          room: missingRoom,
          now: NOW + QUIET_AFTER_MS,
          threadRootIds: [rootId],
          threadRecordMap: recordsOf(record(rootId, { lastActivityTs: NOW, replyCount: 2 })),
          pinnedRootIds: [],
          laterSort: 'nextUp',
        }),
      { wrapper: wrapperOf(createStore()) }
    );

    expect(result.current?.sections).toEqual([{ id: 'needsYou', rootIds: [rootId] }]);
    expect(readSignals).not.toHaveBeenCalled();
  });

  it("follows the records' job flags, without reading the agents' jobs state", () => {
    const { room: jobsRoom, getStateEvents } = room();
    const running = recordsOf(
      record('$a'),
      record('$b', { hasBackgroundJob: true }),
      record('$c', { isResolved: true })
    );
    const { result, rerender } = renderHook(
      ({ threadRecordMap }) =>
        useCompactThreadSections({
          room: jobsRoom,
          now: NOW,
          threadRootIds: ['$a', '$b', '$c'],
          threadRecordMap,
          pinnedRootIds: [],
          laterSort: 'nextUp',
        }),
      { wrapper: wrapperOf(createStore()), initialProps: { threadRecordMap: running } }
    );
    expect(result.current?.sections).toEqual([
      { id: 'needsYou', rootIds: ['$a'] },
      { id: 'working', rootIds: ['$b'] },
      { id: 'done', rootIds: ['$c'] },
    ]);

    rerender({
      threadRecordMap: recordsOf(
        record('$a'),
        record('$b', { hasBackgroundJob: true, hasBackgroundApproval: true }),
        record('$c', { isResolved: true })
      ),
    });

    expect(result.current?.sections).toEqual([
      { id: 'needsYou', rootIds: ['$a', '$b'] },
      { id: 'done', rootIds: ['$c'] },
    ]);
    expect(getStateEvents).not.toHaveBeenCalled();
  });

  it('reuses each room’s committed sections across paused remounts and rebuilds on resume', () => {
    const { room: firstRoom } = room();
    const { room: otherRoom } = room();
    const ids = ['$root'];
    const before = recordsOf(record('$root'));
    const changed = recordsOf(record('$root', { isResolved: true }));
    let paused = false;
    const store = createStore();
    const wrapper = ({ children }: { children: ReactNode }) => (
      <Provider store={store}>
        <PassivePeekContext value={paused}>{children}</PassivePeekContext>
      </Provider>
    );
    const useSections = ({
      activeRoom,
      records,
      keepEmptyNeedsYou = true,
    }: {
      activeRoom: Room;
      records: typeof before;
      keepEmptyNeedsYou?: boolean;
    }) =>
      useCompactThreadSections({
        room: activeRoom,
        now: NOW,
        threadRootIds: ids,
        threadRecordMap: records,
        keepEmptyNeedsYou,
        pinnedRootIds: [],
        laterSort: 'nextUp',
      });
    const visible = renderHook(useSections, {
      wrapper,
      initialProps: { activeRoom: firstRoom, records: before },
    });
    const snapshot = visible.result.current;
    expect(snapshot?.sections).toEqual([{ id: 'needsYou', rootIds: ids }]);
    visible.unmount();
    const other = renderHook(useSections, {
      wrapper,
      initialProps: { activeRoom: otherRoom, records: changed },
    });
    const otherSnapshot = other.result.current;
    expect(otherSnapshot?.sections).toEqual([EMPTY_NEEDS_YOU, { id: 'done', rootIds: ids }]);
    other.unmount();

    paused = true;
    const peek = renderHook<ReturnType<typeof useSections>, Parameters<typeof useSections>[0]>(
      useSections,
      {
        wrapper,
        initialProps: { activeRoom: firstRoom, records: changed },
      }
    );
    expect(peek.result.current).toBe(snapshot);
    peek.rerender({ activeRoom: otherRoom, records: before });
    expect(peek.result.current).toBe(otherSnapshot);
    peek.rerender({ activeRoom: otherRoom, records: changed, keepEmptyNeedsYou: false });
    expect(peek.result.current?.sections).toEqual([{ id: 'done', rootIds: ids }]);

    paused = false;
    peek.rerender({ activeRoom: firstRoom, records: changed });
    expect(peek.result.current?.sections).toEqual([EMPTY_NEEDS_YOU, { id: 'done', rootIds: ids }]);
  });

  it('does not reuse a warm peek when the Later sort changes', () => {
    const input = {
      room: room().room,
      now: NOW,
      threadRootIds: ['$scheduled', '$trigger'],
      threadRecordMap: recordsOf(
        record('$scheduled', {
          scheduledTaskCount: 1,
          nextScheduledTs: NOW + 10,
          lastActivityTs: 1,
        }),
        record('$trigger', { activeTriggerCount: 1, lastActivityTs: 2 })
      ),
      pinnedRootIds: [],
    };
    let paused = false;
    const wrapper = ({ children }: { children: ReactNode }) => (
      <PassivePeekContext value={paused}>{children}</PassivePeekContext>
    );
    const { result, rerender } = renderHook(
      ({ laterSort }: { laterSort: CompactLaterSort }) =>
        useCompactThreadSections({ ...input, laterSort }),
      { wrapper, initialProps: { laterSort: 'lastReply' } }
    );
    const lastReply = result.current;
    expect(lastReply?.sections.at(-1)?.rootIds).toEqual(['$trigger', '$scheduled']);
    paused = true;
    rerender({ laterSort: 'lastReply' });
    expect(result.current).toBe(lastReply);
    expect(result.current).toStrictEqual({
      sections: lastReply?.sections,
      needsYouActivityTs: new Map(),
    });
    rerender({ laterSort: 'nextUp' });
    expect(result.current?.sections.at(-1)?.rootIds).toEqual(['$scheduled', '$trigger']);
  });

  it('orders Done by the resolve time the index holds for the room', () => {
    const store = createStore();
    const entry = (rootId: string, resolvedTs: number) =>
      ({
        key: getCrossRoomThreadIndexKey(ROOM_ID, rootId),
        roomId: ROOM_ID,
        threadRootId: rootId,
        resolvedTs,
      }) as CrossRoomThreadIndexEntry;
    store.set(crossRoomThreadIndexAtom, {
      ...emptyCrossRoomThreadIndexSnapshot(),
      entries: new Map(
        [entry('$old', 1), entry('$new', 2)].map((item) => [item.key, item] as const)
      ),
    });
    const { room: doneRoom } = room();
    const { result } = renderHook(
      () =>
        useCompactThreadSections({
          room: doneRoom,
          now: NOW,
          threadRootIds: ['$old', '$new'],
          threadRecordMap: recordsOf(
            record('$old', { isResolved: true }),
            record('$new', { isResolved: true })
          ),
          pinnedRootIds: [],
          laterSort: 'nextUp',
        }),
      { wrapper: wrapperOf(store) }
    );

    expect(result.current?.sections).toEqual([
      EMPTY_NEEDS_YOU,
      { id: 'done', rootIds: ['$new', '$old'] },
    ]);
  });

  it('puts an older detached root resolved today above a newer thread resolved yesterday', () => {
    const today = Date.UTC(2026, 0, 2);
    const yesterday = Date.UTC(2026, 0, 1);
    const userId = '@me:example.org';
    const doneRoom = new Room(
      ROOM_ID,
      createClient({ baseUrl: 'https://example.org', userId }),
      userId
    );
    doneRoom.currentState.setStateEvents([
      new MatrixEvent({
        event_id: '$resolved',
        room_id: ROOM_ID,
        sender: userId,
        type: MINDROOM_THREAD_TAGS_EVENT,
        state_key: buildPerTagStateKey('$detached', RESOLVED_TAG),
        content: { set_by: userId, set_at: new Date(today).toISOString() },
        origin_server_ts: today,
      }),
    ]);
    const store = createStore();
    const entry = {
      key: getCrossRoomThreadIndexKey(ROOM_ID, '$indexed'),
      roomId: ROOM_ID,
      threadRootId: '$indexed',
      resolvedTs: yesterday,
    } as CrossRoomThreadIndexEntry;
    store.set(crossRoomThreadIndexAtom, {
      ...emptyCrossRoomThreadIndexSnapshot(),
      entries: new Map([[entry.key, entry]]),
    });
    const { result } = renderHook(
      () =>
        useCompactThreadSections({
          room: doneRoom,
          now: today,
          threadRootIds: ['$indexed', '$detached'],
          threadRecordMap: recordsOf(
            record('$indexed', { isResolved: true, lastActivityTs: yesterday - 1 }),
            record('$detached', { isResolved: true, lastActivityTs: yesterday - 2 })
          ),
          pinnedRootIds: [],
          laterSort: 'nextUp',
        }),
      { wrapper: wrapperOf(store) }
    );

    expect(result.current?.sections).toEqual([
      EMPTY_NEEDS_YOU,
      { id: 'done', rootIds: ['$detached', '$indexed'] },
    ]);
  });

  it('moves a thread to Quiet on timer at 5 days without shifting the snooze clock', () => {
    vi.useFakeTimers();
    const base = 10 * QUIET_AFTER_MS;
    vi.setSystemTime(base);
    const { room: timedRoom } = room();
    const records = recordsOf(
      record('$aging', { lastActivityTs: base - QUIET_AFTER_MS + 1_000 }),
      record('$snoozed', { snoozedUntilTs: base + 500 })
    );
    const { result } = renderHook(
      () =>
        useCompactThreadSections({
          room: timedRoom,
          now: base,
          threadRootIds: ['$aging', '$snoozed'],
          threadRecordMap: records,
          pinnedRootIds: [],
          laterSort: 'nextUp',
        }),
      { wrapper: wrapperOf(createStore()) }
    );
    expect(result.current?.sections).toEqual([
      { id: 'needsYou', rootIds: ['$aging'] },
      { id: 'later', rootIds: ['$snoozed'] },
    ]);

    act(() => {
      vi.advanceTimersByTime(1_000);
    });
    expect(result.current?.sections).toEqual([
      EMPTY_NEEDS_YOU,
      { id: 'later', rootIds: ['$snoozed'] },
      { id: 'quiet', rootIds: ['$aging'] },
    ]);
  });

  it.each(['aggregate', 'SDK event'])('re-evaluates Quiet on an unread %s change', (source) => {
    vi.useFakeTimers();
    const store = createStore();
    const base = 10 * QUIET_AFTER_MS;
    vi.setSystemTime(base);
    const rootId = '$mentioned';
    const entry = {
      key: getCrossRoomThreadIndexKey(ROOM_ID, rootId),
      roomId: ROOM_ID,
      threadRootId: rootId,
    } as CrossRoomThreadIndexEntry;
    store.set(crossRoomThreadIndexAtom, {
      ...emptyCrossRoomThreadIndexSnapshot(),
      entries: new Map([[entry.key, entry]]),
    });
    if (source === 'aggregate') {
      store.set(roomToUnreadAtom, {
        type: 'PUT',
        unreadInfo: { roomId: ROOM_ID, total: 1, highlight: 1 },
      });
    }
    let mentioned = true;
    readSignals.mockImplementation(() => ({ mentionedMe: mentioned, newCount: 0 }));

    const userId = '@me:example.org';
    const unreadRoom = new Room(
      ROOM_ID,
      createClient({ baseUrl: 'https://example.org', userId }),
      userId
    );
    unreadRoom.setThreadUnreadNotificationCount(rootId, NotificationCountType.Highlight, 1);
    const input = {
      room: unreadRoom,
      now: base,
      threadRootIds: [rootId],
      threadRecordMap: recordsOf(record(rootId, { lastActivityTs: base - QUIET_AFTER_MS })),
      pinnedRootIds: [],
      laterSort: 'nextUp' as const,
    };
    const { result } = renderHook(() => useCompactThreadSections(input), {
      wrapper: wrapperOf(store),
    });
    expect(result.current?.sections).toEqual([{ id: 'needsYou', rootIds: [rootId] }]);

    mentioned = false;
    const aggregate = store.get(roomToUnreadAtom);
    act(() => {
      if (source === 'aggregate') store.set(roomToUnreadAtom, { type: 'DELETE', roomId: ROOM_ID });
      else unreadRoom.setThreadUnreadNotificationCount(rootId, NotificationCountType.Highlight, 0);
    });
    if (source === 'SDK event') expect(store.get(roomToUnreadAtom)).toBe(aggregate);
    expect(result.current?.sections).toEqual([EMPTY_NEEDS_YOU, { id: 'quiet', rootIds: [rootId] }]);
  });

  it('folds already-due threads on the first render when Sections turns on after wall time passes, preserving snooze parity', () => {
    vi.useFakeTimers();
    const openedAt = 10 * QUIET_AFTER_MS;
    const minute = 60 * 1_000;
    const hour = 60 * minute;
    vi.setSystemTime(openedAt);
    const { room: delayedRoom } = room();
    const records = recordsOf(
      record('$due', { lastActivityTs: openedAt + hour - QUIET_AFTER_MS }),
      record('$snoozed', { snoozedUntilTs: openedAt + 30 * minute })
    );

    const { result, rerender } = renderHook(
      ({ now }: { now: number | undefined }) =>
        useCompactThreadSections({
          room: delayedRoom,
          now,
          threadRootIds: ['$due', '$snoozed'],
          threadRecordMap: records,
          pinnedRootIds: [],
          laterSort: 'nextUp',
        }),
      { wrapper: wrapperOf(createStore()), initialProps: { now: undefined as number | undefined } }
    );
    expect(result.current).toBeUndefined();

    // Wall time advances 70 minutes past room open; Sections turns on with the stale snooze clock.
    vi.setSystemTime(openedAt + 70 * minute);
    rerender({ now: openedAt });
    expect(result.current?.sections).toEqual([
      EMPTY_NEEDS_YOU,
      { id: 'later', rootIds: ['$snoozed'] },
      { id: 'quiet', rootIds: ['$due'] },
    ]);

    // Once the snooze clock catches up, the snoozed thread leaves Later for Needs you.
    rerender({ now: openedAt + 70 * minute });
    expect(result.current?.sections).toEqual([
      { id: 'needsYou', rootIds: ['$snoozed'] },
      { id: 'quiet', rootIds: ['$due'] },
    ]);
  });

  it('arms the Quiet timer against wall time when Sections turns on with a stale snooze clock', () => {
    vi.useFakeTimers();
    const openedAt = 10 * QUIET_AFTER_MS;
    const minute = 60 * 1_000;
    const hour = 60 * minute;
    vi.setSystemTime(openedAt);
    const { room: timedRoom } = room();
    const records = recordsOf(record('$due', { lastActivityTs: openedAt + hour - QUIET_AFTER_MS }));

    const { result, rerender } = renderHook(
      ({ now }: { now: number | undefined }) =>
        useCompactThreadSections({
          room: timedRoom,
          now,
          threadRootIds: ['$due'],
          threadRecordMap: records,
          pinnedRootIds: [],
          laterSort: 'nextUp',
        }),
      { wrapper: wrapperOf(createStore()), initialProps: { now: undefined as number | undefined } }
    );
    expect(result.current).toBeUndefined();

    // Enable Sections 30 minutes after room open with the stale 11:00 snooze clock; due at 12:00.
    vi.setSystemTime(openedAt + 30 * minute);
    rerender({ now: openedAt });
    expect(result.current?.sections).toEqual([{ id: 'needsYou', rootIds: ['$due'] }]);

    act(() => {
      vi.advanceTimersByTime(30 * minute - 1);
    });
    expect(result.current?.sections).toEqual([{ id: 'needsYou', rootIds: ['$due'] }]);

    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(result.current?.sections).toEqual([EMPTY_NEEDS_YOU, { id: 'quiet', rootIds: ['$due'] }]);
  });

  it('folds a past-due thread arriving while Sections is open immediately without looping', () => {
    vi.useFakeTimers();
    const openedAt = 10 * QUIET_AFTER_MS;
    const minute = 60 * 1_000;
    const hour = 60 * minute;
    vi.setSystemTime(openedAt);
    const { room: openRoom } = room();

    const { result, rerender } = renderHook(
      ({
        threadRootIds,
        threadRecordMap,
      }: {
        threadRootIds: string[];
        threadRecordMap: ReadonlyMap<string, ThreadRecord>;
      }) =>
        useCompactThreadSections({
          room: openRoom,
          now: openedAt,
          threadRootIds,
          threadRecordMap,
          pinnedRootIds: [],
          laterSort: 'nextUp',
        }),
      {
        wrapper: wrapperOf(createStore()),
        initialProps: { threadRootIds: [] as string[], threadRecordMap: recordsOf() },
      }
    );
    expect(result.current?.sections).toEqual([]);

    vi.setSystemTime(openedAt + 70 * minute);
    rerender({
      threadRootIds: ['$due'],
      threadRecordMap: recordsOf(
        record('$due', { lastActivityTs: openedAt + hour - QUIET_AFTER_MS })
      ),
    });

    act(() => {
      vi.advanceTimersByTime(0);
    });
    expect(result.current?.sections).toEqual([EMPTY_NEEDS_YOU, { id: 'quiet', rootIds: ['$due'] }]);
    expect(vi.getTimerCount()).toBe(0);
  });
});
