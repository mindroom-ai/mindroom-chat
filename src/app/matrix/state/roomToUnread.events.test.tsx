// @vitest-environment jsdom
import { EventEmitter } from 'events';
import { renderHook } from '@testing-library/react';
import { createStore, Provider } from 'jotai';
import type { ReactNode } from 'react';
import {
  ClientEvent,
  createClient,
  MatrixEvent,
  MatrixEventEvent,
  type MatrixClient,
  NotificationCountType,
  ReceiptType,
  RelationType,
  Room,
  RoomEvent,
  ThreadEvent,
} from 'matrix-js-sdk';
import { synthesizeReceipt } from 'matrix-js-sdk/lib/models/read-receipt';
import { FeatureSupport, Thread } from 'matrix-js-sdk/lib/models/thread';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import {
  markRoomAndThreadsAsRead,
  markShownThreadRepliesAsRead,
  markThreadAsRead,
  markThreadFinishAsRead,
} from '../../notifications/readReceipts';
import {
  ignoredThreadsAccountAtom,
  ignoreThread,
  pendingIgnoredThreadsAtom,
  unignoreThread,
} from '../../preferences/roamingIgnoredThreads';
import { clearSeenThreadRoots, isSeenThreadRoot, rememberSeenThreadRoot } from '../seenThreadRoots';
import { getFinishingEdit as getSyncedFinish, keepSyncedEdits } from '../client/syncedEdits';
import { relistThreadsAfterGaps } from '../client/threadListGaps';
import {
  getRetainedThreadSummaryReply,
  keepUnopenedThreadEditsShown,
} from '../client/unopenedThreadEdits';
import { MINDROOM_TOOL_APPROVAL_EVENT } from '../protocol/toolApproval';
import { keepUnthreadedReceiptEvents } from '../receiptReadTs';
import { clearThreadReceiptTargets } from '../threadReceiptTargets';
import { deferred } from '../../threads/open/test-utils/deferred';
import { roomToParentsAtom } from './roomToParents';
import { roomToUnreadAtom, sendOwnReceipt, useBindRoomToUnreadAtom } from './roomToUnread';

import { setKnownMindroomAgents } from '../protocol/agentTrustStore';

const USER_ID = '@reader:example.org';
const THREAD_ID = '$root';
const IGNORE = { ignored_at: 2, watermark_ts: 1 };

afterEach(() => {
  clearSeenThreadRoots(USER_ID);
  clearThreadReceiptTargets(USER_ID);
});

const message = (eventId: string, roomId: string) =>
  new MatrixEvent({
    content: { body: eventId, msgtype: 'm.text' },
    event_id: eventId,
    origin_server_ts: 1,
    room_id: roomId,
    sender: '@writer:example.org',
    type: 'm.room.message',
  });

const threadReply = (eventId: string, roomId: string, sender: string, ts: number) =>
  new MatrixEvent({
    content: {
      body: eventId,
      msgtype: 'm.text',
      'm.relates_to': { event_id: THREAD_ID, rel_type: RelationType.Thread },
    },
    event_id: eventId,
    origin_server_ts: ts,
    room_id: roomId,
    sender,
    type: 'm.room.message',
  });

const finishOf = (target: MatrixEvent, id: string, ts: number) =>
  new MatrixEvent({
    ...target.event,
    event_id: id,
    origin_server_ts: ts,
    content: {
      'm.relates_to': { rel_type: RelationType.Replace, event_id: target.getId() },
      'm.new_content': {
        msgtype: 'm.text',
        body: 'Done',
        'io.mindroom.stream_status': 'completed',
      },
    },
  });

/** A room whose counts, membership and loaded messages the test changes. */
const makeRoom = (roomId = '!desk:example.org') => {
  const state = {
    main: { total: 0, highlight: 0 },
    thread: { total: 0, highlight: 0 },
    membership: 'join',
    events: [] as MatrixEvent[],
    knownEvents: new Map<string, MatrixEvent>(),
    threads: [] as { rootEvent?: MatrixEvent }[],
    read: undefined as MatrixEvent | undefined,
  };
  const liveTimeline = { getEvents: () => state.events };
  const room = new EventEmitter();
  return Object.assign(room, {
    roomId,
    state,
    getMyMembership: () => state.membership,
    isSpaceRoom: () => false,
    getUnreadNotificationCount: vi.fn(
      (type: 'total' | 'highlight' = 'total') => state.main[type] + state.thread[type]
    ),
    getRoomUnreadNotificationCount: (type: 'total' | 'highlight' = 'total') => state.main[type],
    getThreadUnreadNotificationCount: (threadId: string, type: 'total' | 'highlight' = 'total') =>
      threadId === THREAD_ID ? state.thread[type] : 0,
    getLiveTimeline: () => liveTimeline,
    findEventById: (id: string) => state.knownEvents.get(id),
    addKnownEvent: (event: MatrixEvent) => {
      const id = event.getId();
      if (!id) return;
      state.knownEvents.set(id, event);
      room.emit(RoomEvent.KnownEventsChanged, room, [id]);
    },
    getEventReadUpTo: () => state.read?.getId() ?? null,
    getReadReceiptForUserId: () =>
      state.read && { eventId: state.read.getId(), data: { ts: state.read.getTs() } },
    getThreads: () => state.threads,
    threadsTimelineSets: [{}],
    hasThreadUnreadNotification: () => state.thread.total > 0,
  });
};

const bindUnread = (mx: MatrixClient) => {
  const store = createStore();
  store.set(ignoredThreadsAccountAtom, { userId: USER_ID, rooms: {} });
  store.set(pendingIgnoredThreadsAtom, { userId: USER_ID, deviceId: 'dev1', edits: {} });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <Provider store={store}>{children}</Provider>
  );
  const { unmount } = renderHook(() => useBindRoomToUnreadAtom(mx), { wrapper });
  return { store, unmount };
};

const setUp = (room = makeRoom(), ...otherRooms: ReturnType<typeof makeRoom>[]) => {
  const rooms = [room, ...otherRooms];
  const mx = Object.assign(new EventEmitter(), {
    getRooms: () => rooms,
    getRoom: (roomId: string) => rooms.find((found) => found.roomId === roomId),
    getPushActionsForEvent: () => ({ notify: true }),
    getUserId: () => USER_ID,
  });
  const { store, unmount } = bindUnread(mx as never);
  const entry = (roomId = room.roomId) => store.get(roomToUnreadAtom).get(roomId);
  /** Announces a read receipt of the user on the event. */
  const emitReceipt = (event = message('$read', room.roomId), unthreaded = false) =>
    mx.emit(
      RoomEvent.Receipt,
      synthesizeReceipt(USER_ID, event, ReceiptType.Read, unthreaded),
      room
    );
  return { mx, room, store, entry, emitReceipt, unmount };
};

/** Lets the recount that waits for the end of a burst of count changes run. */
const afterCounts = () => Promise.resolve();

describe('useBindRoomToUnreadAtom', () => {
  it('recounts an already loaded notice when discovery grants or revokes room agent trust', async () => {
    const sender = '@custom:example.org';
    const room = Object.assign(makeRoom(), {
      myUserId: USER_ID,
      getMembers: () => [{ userId: sender, membership: 'join' }],
    });
    room.state.events = [
      new MatrixEvent({
        ...message('$notice', room.roomId).event,
        content: { body: 'Indexing finished', msgtype: 'm.notice' },
        sender,
      }),
    ];
    const { entry, unmount } = setUp(room);
    try {
      expect(entry()).toBeDefined();
      setKnownMindroomAgents(USER_ID, new Set([sender]));
      await afterCounts();
      expect(entry()).toBeUndefined();
      setKnownMindroomAgents(USER_ID, new Set());
      await afterCounts();
      expect(entry()).toBeDefined();
    } finally {
      unmount();
      setKnownMindroomAgents(USER_ID, new Set());
    }
  });

  it('recomputes only the rooms whose ignores change, including their Space aggregate', async () => {
    const room = makeRoom();
    room.state.events = [message(THREAD_ID, room.roomId)];
    room.state.thread = { total: 2, highlight: 1 };
    const other = makeRoom('!other:example.org');
    const { store, entry, unmount } = setUp(room, other);
    const spaceId = '!space:example.org';
    store.set(roomToParentsAtom, {
      type: 'INITIALIZE',
      roomToParents: new Map([[room.roomId, new Set([spaceId])]]),
      chatRooms: [],
    });
    ignoreThread(store, other.roomId, THREAD_ID, IGNORE);
    await afterCounts();
    other.getUnreadNotificationCount.mockClear();

    ignoreThread(store, room.roomId, THREAD_ID, IGNORE);
    await afterCounts();
    expect(entry()).toBeUndefined();
    expect(entry(spaceId)).toBeUndefined();
    expect(other.getUnreadNotificationCount).not.toHaveBeenCalled();

    // Both Stop ignoring and a wake remove the effective ignore via unignoreThread.
    unignoreThread(store, room.roomId, THREAD_ID);
    await afterCounts();
    expect(entry()).toEqual({ total: 2, highlight: 1 });
    expect(entry(spaceId)).toEqual({ total: 2, highlight: 1, from: new Set([room.roomId]) });

    unmount();
    ignoreThread(store, room.roomId, THREAD_ID, IGNORE);
    await afterCounts();
    expect(entry()?.total).toBe(2);
  });

  it.each([
    { kind: 'ignored', source: 'pagination', toStart: true },
    { kind: 'seen', source: 'pagination', toStart: true },
    { kind: 'ignored', source: 'cache hydration', toStart: false },
  ])(
    'reconciles a previously $kind root when $source inserts it into the live timeline',
    async ({ kind, toStart }) => {
      const room = makeRoom();
      room.state.main.total = 1;
      const root = message(THREAD_ID, room.roomId);
      if (kind === 'seen') rememberSeenThreadRoot(USER_ID, room.roomId, root, 0);
      const { mx, store, entry } = setUp(room);
      if (kind === 'ignored') ignoreThread(store, room.roomId, THREAD_ID, IGNORE);
      await afterCounts();
      expect(entry()?.total).toBe(1);

      room.getUnreadNotificationCount.mockClear();
      mx.emit(RoomEvent.Timeline, root, room, toStart, false, {
        liveEvent: false,
        timeline: { getEvents: () => [root] },
      });
      await afterCounts();
      expect(room.getUnreadNotificationCount).not.toHaveBeenCalled();

      // The SDK also reports liveEvent: false for addLiveEvents({ fromCache: true }).
      if (toStart) room.state.events.unshift(root);
      else room.state.events.push(root);
      mx.emit(RoomEvent.Timeline, root, room, toStart, false, {
        liveEvent: false,
        timeline: room.getLiveTimeline(),
      });
      expect(entry()?.total).toBe(1);
      await afterCounts();
      expect(entry()).toBeUndefined();
    }
  );

  it.each([ThreadEvent.New, ThreadEvent.Update, 'thread list pagination'])(
    'recounts an ignored root loaded outside the live timeline by %s',
    async (source) => {
      const room = makeRoom();
      room.state.main.total = 1;
      const { mx, store, entry, unmount } = setUp(room);
      ignoreThread(store, room.roomId, THREAD_ID, IGNORE);
      await afterCounts();
      expect(entry()?.total).toBe(1);

      const rootEvent = message(THREAD_ID, room.roomId);
      const thread = { rootEvent };
      if (source === 'thread list pagination') {
        mx.emit(RoomEvent.Timeline, rootEvent, room, true, false, {
          liveEvent: false,
          timeline: { getTimelineSet: () => room.threadsTimelineSets[0] },
        });
      } else {
        room.emit(source, thread);
      }
      room.state.threads.push(thread);
      expect(entry()?.total).toBe(1);
      await afterCounts();
      expect(entry()).toBeUndefined();

      unmount();
      expect(room.listenerCount(ThreadEvent.New)).toBe(0);
      expect(room.listenerCount(ThreadEvent.Update)).toBe(0);
    }
  );

  it.each(['ignored', 'seen'])(
    'recounts a restored %s standalone root on KnownEventsChanged',
    async (kind) => {
      const room = makeRoom();
      room.state.main.total = 1;
      const root = message(THREAD_ID, room.roomId);
      if (kind === 'seen') rememberSeenThreadRoot(USER_ID, room.roomId, root, 0);
      const { store, entry } = setUp(room);
      if (kind === 'ignored') ignoreThread(store, room.roomId, THREAD_ID, IGNORE);
      await afterCounts();
      expect(entry()?.total).toBe(1);

      room.getUnreadNotificationCount.mockClear();
      room.addKnownEvent(message('$unrelated', room.roomId));
      await afterCounts();
      expect(room.getUnreadNotificationCount).not.toHaveBeenCalled();

      room.addKnownEvent(root);
      expect(entry()?.total).toBe(1);
      await afterCounts();
      expect(entry()).toBeUndefined();
    }
  );

  it('subtracts an ignored thread only once when its receipt echoes', async () => {
    const room = makeRoom();
    room.state.thread.total = 2;
    room.state.main.total = 3;
    const { entry, emitReceipt, store } = setUp(room);
    ignoreThread(store, room.roomId, THREAD_ID, IGNORE);
    await afterCounts();
    expect(entry()?.total).toBe(3);

    sendOwnReceipt(() => emitReceipt(threadReply('$read', room.roomId, '@writer:example.org', 2)));
    expect(entry()?.total).toBe(3);
  });

  it('reconciles roots seen in this tab and another without a room event', async () => {
    const room = makeRoom();
    const first = message('$first', room.roomId);
    const second = message('$second', room.roomId);
    room.state.events = [first, second];
    room.state.main.total = 2;
    rememberSeenThreadRoot(USER_ID, room.roomId, message('$offscreen', room.roomId), 0);
    const { entry } = setUp(room);
    expect(entry()?.total).toBe(2);

    rememberSeenThreadRoot(USER_ID, room.roomId, first, 0);
    await afterCounts();
    expect(entry()?.total).toBe(1);

    const key = `mindroom.seenThreadRoots:${encodeURIComponent(USER_ID)}`;
    const newValue = JSON.stringify({ [room.roomId]: { $offscreen: 1, $first: 1, $second: 1 } });
    localStorage.setItem(key, newValue);
    window.dispatchEvent(new StorageEvent('storage', { key, newValue }));
    await afterCounts();
    expect(entry()).toBeUndefined();
  });

  it.each([
    { lookupOk: true, postOk: true },
    { lookupOk: false, postOk: true },
    { lookupOk: true, postOk: false },
  ])(
    'prunes seen roots only after a successful room receipt (lookup: $lookupOk, POST: $postOk)',
    async ({ lookupOk, postOk }) => {
      const room = makeRoom();
      const root = message(THREAD_ID, room.roomId);
      room.state.events = [root];
      room.state.main.total = 1;
      room.state.thread.total = 2;
      rememberSeenThreadRoot(USER_ID, room.roomId, root, 0);
      const { mx, entry, emitReceipt } = setUp(room);
      const createMessagesRequest = vi.fn().mockResolvedValue({ chunk: [] });
      if (!lookupOk) createMessagesRequest.mockRejectedValue(new Error('Offline'));
      const sendReadReceipt = vi.fn(
        (target: MatrixEvent, _type: ReceiptType, unthreaded: boolean) => {
          expect(isSeenThreadRoot(USER_ID, room.roomId, THREAD_ID)).toBe(true);
          room.state.read = target;
          emitReceipt(target, unthreaded);
          return postOk ? Promise.resolve() : Promise.reject(new Error('Receipt POST failed'));
        }
      );
      Object.assign(mx, { createMessagesRequest, sendReadReceipt });

      await markRoomAndThreadsAsRead(mx as never, room.roomId, false);

      expect(sendReadReceipt).toHaveBeenCalledExactlyOnceWith(root, ReceiptType.Read, true);
      expect(isSeenThreadRoot(USER_ID, room.roomId, THREAD_ID)).toBe(!postOk);
      const key = `mindroom.seenThreadRoots:${encodeURIComponent(USER_ID)}`;
      expect(localStorage.getItem(key)).toBe(
        postOk ? null : JSON.stringify({ [room.roomId]: { [THREAD_ID]: root.getTs() } })
      );
      // A lookup failure sends the best-effort receipt without claiming the server's counts cleared.
      expect(entry()).toEqual(lookupOk ? undefined : { total: 3, highlight: 0 });
    }
  );

  it('lists a room for a new message without a count, at once', () => {
    const { mx, room, entry } = setUp();
    expect(entry()).toBeUndefined();
    const event = message('$new', room.roomId);
    room.state.events = [event];
    mx.emit(RoomEvent.Timeline, event, room, false, false, { liveEvent: true });
    expect(entry()).toEqual({ total: 0, highlight: 0 });
  });

  it('restores the zero-count unread dot when another tab learns a receipt target', async () => {
    const room = makeRoom();
    const newer = message('$newer', room.roomId);
    newer.event.origin_server_ts = 2000;
    room.state.events = [newer];
    const { mx, entry, unmount } = setUp(room);
    onTestFinished(keepUnthreadedReceiptEvents(mx as never));
    expect(entry()).toEqual({ total: 0, highlight: 0 });

    mx.emit(
      RoomEvent.Receipt,
      new MatrixEvent({
        type: 'm.receipt',
        room_id: room.roomId,
        content: { $offTimeline: { [ReceiptType.Read]: { [USER_ID]: { ts: 3000 } } } },
      }),
      room
    );
    expect(entry()).toBeUndefined();

    const key = `mindroom.threadReceiptTargets:${encodeURIComponent(USER_ID)}`;
    const newValue = JSON.stringify([[room.roomId, THREAD_ID, '$offTimeline', 1000]]);
    localStorage.setItem(key, newValue);
    window.dispatchEvent(new StorageEvent('storage', { key, newValue }));
    await afterCounts();
    expect(entry()).toEqual({ total: 0, highlight: 0 });

    unmount();
    localStorage.removeItem(key);
    window.dispatchEvent(new StorageEvent('storage', { key, newValue: null }));
    await afterCounts();
    expect(entry()).toEqual({ total: 0, highlight: 0 });
  });

  it('counts the room again when the server changes its notification count', async () => {
    const { room, entry } = setUp();
    room.state.main.total = 2;
    room.emit(RoomEvent.UnreadNotifications, room.state.main);
    await afterCounts();
    expect(entry()).toEqual({ total: 2, highlight: 0 });
  });

  it('counts the room again when its highlight count changes', async () => {
    const room = makeRoom();
    room.state.main.total = 1;
    const { entry } = setUp(room);
    expect(entry()).toEqual({ total: 1, highlight: 0 });
    room.state.main.highlight = 1;
    room.emit(RoomEvent.UnreadNotifications, room.state.main);
    await afterCounts();
    expect(entry()).toEqual({ total: 1, highlight: 1 });
  });

  it('counts the room again when the counts of a thread change, and when they are reset', async () => {
    const { room, entry } = setUp();
    room.state.thread = { total: 3, highlight: 1 };
    room.emit(RoomEvent.UnreadNotifications, room.state.thread, THREAD_ID);
    await afterCounts();
    expect(entry()).toEqual({ total: 3, highlight: 1 });

    // The SDK's reset before a sync's thread counts has no arguments.
    room.state.thread = { total: 0, highlight: 0 };
    room.emit(RoomEvent.UnreadNotifications);
    await afterCounts();
    expect(entry()).toBeUndefined();
  });

  it('counts the room once for a burst of count changes, with the last counts', async () => {
    const { room, entry } = setUp();
    room.getUnreadNotificationCount.mockClear();
    const queued = vi.spyOn(globalThis, 'queueMicrotask');
    for (let total = 1; total <= 100; total += 1) {
      room.state.thread.total = total;
      room.emit(RoomEvent.UnreadNotifications, room.state.thread, THREAD_ID);
    }
    await afterCounts();
    expect(entry()).toEqual({ total: 100, highlight: 0 });
    // One count: the total and the highlights.
    expect(room.getUnreadNotificationCount).toHaveBeenCalledTimes(2);
    // A sync of a room with hundreds of threads announces a thousand changes.
    expect(queued).toHaveBeenCalledTimes(1);
    queued.mockRestore();

    room.state.thread.total = 101;
    room.emit(RoomEvent.UnreadNotifications, room.state.thread, THREAD_ID);
    await afterCounts();
    expect(entry()).toEqual({ total: 101, highlight: 0 });
  });

  it('counts the room again for a count change after a new message in the same task', async () => {
    const { mx, room, entry } = setUp();
    room.state.main.total = 1;
    room.emit(RoomEvent.UnreadNotifications, room.state.main);
    mx.emit(RoomEvent.Timeline, message('$new', room.roomId), room, false, false, {
      liveEvent: true,
    });
    expect(entry()).toEqual({ total: 1, highlight: 0 });
    room.state.main.total = 2;
    room.emit(RoomEvent.UnreadNotifications, room.state.main);
    await afterCounts();
    expect(entry()).toEqual({ total: 2, highlight: 0 });
  });

  it('keeps the counts a receipt of this client lowered after a count change before it', async () => {
    // Sending a receipt, the SDK sets the highlight count before it announces the receipt.
    const { room, entry, emitReceipt } = setUp();
    room.state.main.total = 3;
    room.state.thread.total = 2;
    sendOwnReceipt(() => {
      room.emit(RoomEvent.UnreadNotifications, room.state.main);
      emitReceipt();
    });
    expect(entry()).toEqual({ total: 2, highlight: 0 });
    await afterCounts();
    expect(entry()).toEqual({ total: 2, highlight: 0 });
  });

  it('counts the room again for a receipt of the user from a sync, at once', () => {
    const { room, entry, emitReceipt } = setUp();
    room.state.main.total = 4;
    emitReceipt();
    expect(entry()).toEqual({ total: 4, highlight: 0 });
  });

  it('lowers the counts of the thread for a receipt this client sends in it', () => {
    const room = makeRoom();
    room.state.main.total = 3;
    room.state.thread.total = 2;
    const { entry, emitReceipt } = setUp(room);
    expect(entry()?.total).toBe(5);
    sendOwnReceipt(() =>
      emitReceipt(threadReply('$newest', room.roomId, '@writer:example.org', 3))
    );
    expect(entry()?.total).toBe(3);
  });

  it.each([
    'newer loaded reply',
    'newer bundled reply',
    'another later finish',
    'unknown tail',
    'known tail',
  ])('scopes the finish receipt without clearing unread counts past a %s', async (caseName) => {
    const room = makeRoom();
    room.state.main = { total: 3, highlight: 0 };
    room.state.thread = { total: 2, highlight: 1 };
    const { mx, entry, emitReceipt } = setUp(room);
    const reply = threadReply('$reply', room.roomId, '@writer:example.org', 1);
    const laterTs = caseName === 'newer loaded reply' || caseName === 'newer bundled reply' ? 4 : 2;
    const later = threadReply('$later', room.roomId, '@writer:example.org', laterTs);
    const finish = finishOf(reply, '$finish', 3);
    reply.makeReplaced(finish);
    if (caseName === 'another later finish')
      later.makeReplaced(finishOf(later, '$other-finish', 4));
    const events = caseName === 'newer bundled reply' ? [reply] : [reply, later];
    const thread = {
      room,
      roomId: room.roomId,
      id: THREAD_ID,
      events,
      replyToEvent: later,
      getEventReadUpTo: () => reply.getId(),
      getReadReceiptForUserId: () => undefined,
    };
    const client = Object.assign(mx, {
      sendReceipt: vi.fn((target: MatrixEvent) => {
        emitReceipt(target);
      }),
    });
    const loadedTail = caseName === 'unknown tail' ? undefined : events;

    await markThreadFinishAsRead(client as never, thread as never, finish, true, loadedTail);

    expect(client.sendReceipt).toHaveBeenCalledExactlyOnceWith(
      expect.any(MatrixEvent),
      ReceiptType.ReadPrivate,
      { thread_id: THREAD_ID }
    );
    const target = client.sendReceipt.mock.calls[0]![0];
    expect(target.getId()).toBe(finish.getId());
    expect(target.threadRootId).toBe(THREAD_ID);
    expect(entry()).toEqual(
      caseName === 'known tail' ? { total: 3, highlight: 0 } : { total: 5, highlight: 1 }
    );
  });

  it.each(['none', 'shown replies', 'SDK timeline', 'SDK summary'])(
    'sends the bottom reply receipt without clearing past a newer finish (source: %s)',
    async (source) => {
      const room = makeRoom();
      room.state.main = { total: 3, highlight: 0 };
      room.state.thread = { total: 2, highlight: 1 };
      const { mx, entry, emitReceipt } = setUp(room);
      const earlier = threadReply('$earlier', room.roomId, '@writer:example.org', 100);
      const bottom = threadReply('$bottom', room.roomId, '@writer:example.org', 200);
      if (source !== 'none') earlier.makeReplaced(finishOf(earlier, '$finish', 300));
      const shown = source === 'shown replies' ? [earlier, bottom] : [bottom];
      const thread = {
        room,
        id: THREAD_ID,
        events: source === 'SDK timeline' ? [earlier, bottom] : [bottom],
        replyToEvent: source === 'SDK summary' ? earlier : bottom,
        getEventReadUpTo: () => null,
        getReadReceiptForUserId: () => undefined,
      };
      Object.assign(room, { getThread: () => thread, findEventById: () => undefined });
      const client = Object.assign(mx, {
        getRoom: () => room,
        sendReceipt: vi.fn((target: MatrixEvent) => {
          emitReceipt(target);
        }),
      });

      await markThreadAsRead(client as never, room.roomId, THREAD_ID, true, undefined, shown);

      expect(client.sendReceipt).toHaveBeenCalledExactlyOnceWith(bottom, ReceiptType.ReadPrivate, {
        thread_id: THREAD_ID,
      });
      expect(entry()).toEqual(
        source === 'none' ? { total: 3, highlight: 0 } : { total: 5, highlight: 1 }
      );
    }
  );

  it.each([
    ['full', '$shown-finish', 3],
    ['SDK timeline', '$shown-finish', 5],
    ['SDK summary', '$shown-finish', 5],
    ['SDK summary with an opaque reply', '$shown-finish', 5],
    ['SDK summary with an opaque pending parent finish', '$shown-finish', 5],
    [
      'SDK summary with a decrypted finish before its opaque pending parent finish',
      '$shown-finish',
      5,
    ],
    ['SDK timeline with an opaque pending reply', '$shown-finish', 3],
    ['listing ahead of repair', '$shown-finish', 5],
    ['listing with an opaque reply', '$shown-finish', 5],
    ['listing with an opaque older reply', '$shown-finish', 3],
    ['listing with an opaque wrong-root reply', '$shown-finish', 3],
    ['listing with an opaque redacted reply', '$shown-finish', 3],
    ['listing with an opaque reply contradicted by a held copy', '$shown-finish', 3],
    ['listing with an opaque extension reply', '$shown-finish', 3],
    ['merged unsigned with an opaque reply', '$shown-finish', 3],
    ['listing with two distinct reply slots', '$shown-finish', 5],
    ['listing with a redacted reply', '$shown-finish', 3],
    ['earlier shown reply finishes later', '$shown-finish', 5],
    ['later bundled finish', '$shown-finish', 5],
    ['earlier bundled finish', '$shown-finish', 3],
    ['later quiet title', '$shown-finish', 3],
    ['retained opaque reply behind title', '$shown-finish', 5],
    ['redacted retained opaque reply behind title', '$shown-finish', 3],
    ['shown quiet title', '$title', 3],
    ['retained finish behind approval', '$approval', 5],
    ['opaque retained finish behind approval', '$approval', 5],
    ['opaque parent retained finish behind approval', '$approval', 5],
    ['redacted opaque retained finish behind approval', '$approval', 3],
    ['resumed opaque retained finish behind approval', '$approval', 5],
    ['wrong-room opaque retained finish behind approval', '$approval', 3],
    ['redacted retained finish behind approval', '$approval', 3],
    ['missing thread', '$shown', 5],
  ])('reads Classic rows with %s', async (coverage, expectedTarget, expectedTotal) => {
    const previousSupport = Thread.hasServerSideSupport;
    const previousListSupport = Thread.hasServerSideListSupport;
    Thread.hasServerSideSupport = FeatureSupport.Stable;
    Thread.hasServerSideListSupport = FeatureSupport.Stable;
    onTestFinished(() => {
      Thread.hasServerSideSupport = previousSupport;
      Thread.hasServerSideListSupport = previousListSupport;
      vi.restoreAllMocks();
    });
    const mx = createClient({ baseUrl: 'https://example.org', userId: USER_ID });
    vi.spyOn(mx, 'supportsThreads').mockReturnValue(true);
    const room = new Room('!classic:example.org', mx, USER_ID);
    mx.store.storeRoom(room);
    mx.reEmitter.reEmit(room, [RoomEvent.Receipt]);
    room.updateMyMembership('join');
    onTestFinished(keepUnopenedThreadEditsShown(mx));
    const post = deferred<object>();
    const transport = vi.spyOn(mx.http, 'authedRequest').mockReturnValue(post.promise);

    const reply = (id: string, ts: number) =>
      threadReply(id, room.roomId, '@writer:example.org', ts);
    const shown = reply('$shown', 200);
    if (coverage !== 'missing thread') shown.makeReplaced(finishOf(shown, '$shown-finish', 250));
    const behindTitle = coverage.endsWith('retained opaque reply behind title');
    const plainDetached = reply('$other', behindTitle ? 300 : 210);
    const opaqueParent = coverage.includes('opaque parent');
    const detached =
      opaqueParent || behindTitle
        ? new MatrixEvent({
            ...plainDetached.event,
            type: 'm.room.encrypted',
            content: {
              'm.relates_to': plainDetached.getWireContent()['m.relates_to'],
              ...(opaqueParent && { 'io.mindroom.stream_status': 'pending' }),
              ciphertext: 'opaque',
            },
          })
        : plainDetached;
    const earlier = reply('$earlier', 180);
    const laterId = coverage.includes('decrypted finish') ? '$decrypt-later' : '$later';
    const later = reply(laterId, 300);
    const opaqueReply = {
      ...later.event,
      type: 'm.room.encrypted',
      origin_server_ts: coverage.includes('older') ? 240 : later.getTs(),
      content: {
        'm.relates_to': {
          rel_type: RelationType.Thread,
          event_id: coverage.includes('wrong-root') ? '$wrong-root' : THREAD_ID,
        },
        ciphertext: 'opaque',
        ...(coverage.includes('pending') && { 'io.mindroom.stream_status': 'pending' }),
      },
    };
    const rawTitle = reply(
      '$title',
      behindTitle ? 350 : coverage.endsWith('quiet title') ? 300 : 225
    );
    const title = new MatrixEvent({
      ...rawTitle.event,
      content: {
        ...rawTitle.getContent(),
        msgtype: 'm.notice',
        'io.mindroom.thread_summary': true,
      },
    });
    const syncOpaqueFinish = (parent: MatrixEvent, roomId = room.roomId) => {
      onTestFinished(keepSyncedEdits(mx));
      const finish = finishOf(parent, '$retained-finish', 400);
      const opaque = new MatrixEvent({
        ...finish.event,
        room_id: roomId,
        type: 'm.room.encrypted',
        content: {
          'm.relates_to': finish.getWireContent()['m.relates_to'],
          'io.mindroom.stream_status': 'completed',
          ciphertext: 'opaque',
        },
      });
      mx.emit(ClientEvent.Event, opaque);
      expect(getSyncedFinish(parent)).toBe(opaque);
      expect(opaque.getClearContent()).toBeNull();
      return opaque;
    };
    const withBundle = coverage.endsWith('bundled finish') || coverage === 'later quiet title';
    if (withBundle) {
      const ts = coverage === 'later bundled finish' ? 400 : 240;
      detached.setUnsigned({
        'm.relations': { 'm.replace': finishOf(detached, '$bundled-finish', ts).event },
      });
    }
    const summary =
      withBundle || coverage === 'shown quiet title'
        ? title
        : coverage.startsWith('SDK summary')
          ? later
          : detached;
    const root = message(THREAD_ID, room.roomId);
    root.setUnsigned({
      'm.relations': {
        'm.thread': {
          count: 2,
          latest_event: coverage.startsWith('SDK summary with') ? opaqueReply : summary.event,
          ...(withBundle && { 'io.mindroom.latest_reply': detached.event }),
        },
      },
    });
    const rows = [shown];
    if (coverage !== 'missing thread') {
      const thread = room.createThread(THREAD_ID, root, [], false);
      await vi.waitFor(() => expect(thread.replyToEvent?.getId()).toBe(summary.getId()));
      if (coverage.startsWith('SDK summary with')) {
        expect(thread.serverThreadSummary).toBeUndefined();
        expect(thread.replyToEvent?.isEncrypted()).toBe(true);
        expect(thread.findEventById(laterId)).toBeUndefined();
        if (coverage.endsWith('parent finish')) {
          const finish = syncOpaqueFinish(later);
          if (coverage.includes('decrypted finish')) {
            mx.reEmitter.reEmit(finish, [MatrixEventEvent.Decrypted]);
            await finish.attemptDecryption({
              decryptEvent: async () => ({
                clearEvent: {
                  type: 'm.room.message',
                  content: finishOf(later, '$retained-finish', 400).getContent(),
                },
              }),
            } as never);
            expect(finish.getClearContent()).not.toBeNull();
            expect(getSyncedFinish(later)).toBe(finish);
            expect(thread.replyToEvent?.getClearContent()).toBeNull();
            expect(thread.replyToEvent?.replacingEvent()).toBeNull();
          }
          expect(thread.findEventById('$retained-finish')).toBeUndefined();
        }
      }
      const opaque = coverage.includes('opaque');
      // Isolate Chat's optimistic subtraction from the SDK's encrypted highlight recount.
      if (coverage.startsWith('merged unsigned')) {
        root.setUnsigned({
          'm.relations': { 'm.thread': { count: 3, latest_event: opaqueReply } },
        });
        expect(thread.serverThreadSummary).toBeUndefined();
      }
      if (coverage.startsWith('listing ')) {
        thread.initialEventsFetched = true;
        thread.addEvents([shown], false);
        const redacted = coverage.includes('redacted');
        const contradicted = coverage.includes('contradicted');
        if (redacted)
          later.setUnsigned({
            redacted_because: {
              event_id: '$redaction',
              type: 'm.room.redaction',
              sender: '@writer:example.org',
              origin_server_ts: 500,
              content: { redacts: '$later' },
              unsigned: {},
            },
          });
        const extension = coverage.includes('opaque extension');
        const latestEvent = !opaque
          ? later.event
          : extension
            ? detached.event
            : { ...opaqueReply, unsigned: later.getUnsigned() };
        if (contradicted)
          room.addKnownEvent(new MatrixEvent({ ...opaqueReply, sender: '@other:example.org' }));
        const listed = {
          ...root.event,
          event_id: THREAD_ID,
          room_id: room.roomId,
          type: root.getType(),
          sender: '@writer:example.org',
          origin_server_ts: root.getTs(),
          content: root.getContent(),
          unsigned: {
            'm.relations': {
              'm.thread': {
                count: 3,
                latest_event: latestEvent,
                ...(coverage === 'listing with two distinct reply slots' && {
                  'io.mindroom.latest_reply': detached.event,
                }),
                ...(extension && { 'io.mindroom.latest_reply': opaqueReply }),
              },
            },
          },
        };
        vi.spyOn(mx, 'createThreadListMessagesRequest').mockResolvedValue({
          start: 'listing',
          chunk: [listed],
        });
        vi.spyOn(mx, 'createMessagesRequest').mockResolvedValue({
          chunk: [],
          start: 'fwd',
          end: 'back',
        });
        const page = deferred<{ chunk: never[] }>();
        const repair = vi.spyOn(mx, 'fetchRelations').mockReturnValue(page.promise);
        const stop = relistThreadsAfterGaps(mx);
        onTestFinished(() => {
          stop();
          page.resolve({ chunk: [] });
        });
        room.resetLiveTimeline('sync-back', 'sync-forward');
        await vi.waitFor(() =>
          expect(thread.serverThreadSummary?.latest_event).toEqual(latestEvent)
        );
        if (extension) syncOpaqueFinish(later);
        if (!redacted) expect(repair).toHaveBeenCalledOnce();
        expect(thread.initialEventsFetched).toBe(true);
        expect(thread.replyToEvent?.getId()).not.toBe('$later');
        expect(thread.findEventById('$later')).toBeUndefined();
        expect(room.findEventById('$later')?.getSender()).toBe(
          contradicted ? '@other:example.org' : undefined
        );
      }
      if (coverage === 'SDK timeline') thread.addEvents([later], false);
      if (coverage.startsWith('SDK timeline with'))
        thread.addEvents([new MatrixEvent(opaqueReply)], false);
      if (behindTitle) {
        await vi.waitFor(() =>
          expect(getRetainedThreadSummaryReply(thread)?.getId()).toBe('$other')
        );
        thread.addEvents([title], false);
        await vi.waitFor(() => expect(thread.replyToEvent).toBe(title));
        const retained = getRetainedThreadSummaryReply(thread);
        expect(retained?.getId()).toBe('$other');
        expect(retained?.getClearContent()).toBeNull();
        expect(thread.findEventById('$other')).toBeUndefined();
        if (coverage.startsWith('redacted')) room.redactedBundledEdits.add('$other');
      }
      if (coverage === 'shown quiet title') rows.push(title);
      if (coverage === 'earlier shown reply finishes later') {
        earlier.makeReplaced(finishOf(earlier, '$later-finish', 400));
        rows.unshift(earlier);
      }
      if (coverage.endsWith('retained finish behind approval')) {
        await vi.waitFor(() =>
          expect(getRetainedThreadSummaryReply(thread)?.getId()).toBe('$other')
        );
        const approval = new MatrixEvent({
          ...later.event,
          event_id: '$approval',
          type: MINDROOM_TOOL_APPROVAL_EVENT,
        });
        const finish = finishOf(detached, '$retained-finish', 400);
        if (coverage.includes('opaque')) {
          thread.addEvents([approval], false);
          const opaque = syncOpaqueFinish(
            detached,
            coverage.startsWith('wrong-room') ? '!other:example.org' : room.roomId
          );
          if (coverage.startsWith('redacted')) room.redactedBundledEdits.add('$retained-finish');
          if (coverage.startsWith('resumed')) {
            mx.emit(
              ClientEvent.Event,
              new MatrixEvent({
                ...opaque.event,
                event_id: '$resume',
                origin_server_ts: 450,
                content: { ...opaque.getWireContent(), 'io.mindroom.stream_status': 'streaming' },
              })
            );
          }
        } else thread.addEvents([approval, finish], false);
        await vi.waitFor(() => expect(thread.replyToEvent).toBe(approval));
        expect(getRetainedThreadSummaryReply(thread)?.replacingEvent()).toBe(
          coverage.includes('opaque') ? null : finish
        );
        if (opaqueParent) {
          const retained = getRetainedThreadSummaryReply(thread);
          expect(retained?.isEncrypted()).toBe(true);
          expect(retained?.getClearContent()).toBeNull();
          expect(retained?.getUnsigned()['m.relations']).toBeUndefined();
        }
        expect(thread.findEventById('$other')).toBeUndefined();
        expect(thread.findEventById('$retained-finish')).toBeUndefined();
        if (coverage === 'redacted retained finish behind approval')
          room.redactedBundledEdits.add('$other');
        rows.splice(0, 1, approval);
      }
    }
    room.setUnreadNotificationCount(NotificationCountType.Total, 3);
    room.setThreadUnreadNotificationCount(THREAD_ID, NotificationCountType.Total, 2);
    room.setThreadUnreadNotificationCount(THREAD_ID, NotificationCountType.Highlight, 1);
    const { store } = bindUnread(mx);
    const entry = () => store.get(roomToUnreadAtom).get(room.roomId);
    expect(entry()).toEqual({ total: 5, highlight: 1 });
    const read = markShownThreadRepliesAsRead(mx, room.roomId, rows, false);
    try {
      await vi.waitFor(() =>
        expect(transport).toHaveBeenCalledExactlyOnceWith(
          'POST',
          `/rooms/${encodeURIComponent(room.roomId)}/receipt/m.read/${encodeURIComponent(expectedTarget)}`,
          undefined,
          { thread_id: THREAD_ID }
        )
      );
      expect(room.getThreadUnreadNotificationCount(THREAD_ID, NotificationCountType.Total)).toBe(2);
      expect(entry()).toEqual({ total: expectedTotal, highlight: expectedTotal === 5 ? 1 : 0 });
    } finally {
      post.resolve({});
      await read;
    }
  });

  it('keeps the counts for a receipt the SDK makes up on an older reply of the user', () => {
    // Loading the thread, the SDK gives the user a receipt on their own reply, which two
    // replies of someone else's follow.
    const room = makeRoom();
    room.state.main.total = 3;
    room.state.thread.total = 2;
    const { entry, emitReceipt } = setUp(room);
    emitReceipt(threadReply('$own', room.roomId, USER_ID, 1));
    expect(entry()?.total).toBe(5);
  });

  it('drops the room when the user leaves it and lists it again on a join, at once', () => {
    const room = makeRoom();
    room.state.main.total = 1;
    const { mx, entry } = setUp(room);
    expect(entry()).toEqual({ total: 1, highlight: 0 });
    room.state.membership = 'leave';
    mx.emit(RoomEvent.MyMembership, room, 'leave');
    expect(entry()).toBeUndefined();
    room.state.membership = 'join';
    mx.emit(RoomEvent.MyMembership, room, 'join');
    expect(entry()).toEqual({ total: 1, highlight: 0 });
  });

  it('watches the counts of a room that arrives later', async () => {
    const { mx, entry } = setUp();
    const later = makeRoom('!later:example.org');
    later.state.main.total = 1;
    mx.emit(ClientEvent.Room, later);
    expect(entry(later.roomId)).toEqual({ total: 1, highlight: 0 });
    later.state.main.total = 2;
    later.emit(RoomEvent.UnreadNotifications, later.state.main);
    await afterCounts();
    expect(entry(later.roomId)).toEqual({ total: 2, highlight: 0 });
  });

  it('unsubscribes a deleted room and cancels its pending recount', async () => {
    const { mx, room, entry } = setUp();
    room.state.main.total = 1;
    room.emit(RoomEvent.UnreadNotifications, room.state.main);
    mx.emit(ClientEvent.DeleteRoom, room.roomId);
    await afterCounts();
    expect(entry()).toBeUndefined();
    expect(room.listenerCount(RoomEvent.UnreadNotifications)).toBe(0);
    expect(room.listenerCount(RoomEvent.KnownEventsChanged)).toBe(0);
    expect(room.listenerCount(ThreadEvent.New)).toBe(0);
    expect(room.listenerCount(ThreadEvent.Update)).toBe(0);
  });

  it('counts nothing after it stops', async () => {
    const { room, entry, unmount } = setUp();
    room.state.main.total = 1;
    room.emit(RoomEvent.UnreadNotifications, room.state.main);
    unmount();
    await afterCounts();
    expect(entry()).toBeUndefined();
  });

  it('skips live edit and reaction events in handleTimeline', () => {
    const { mx, room } = setUp();
    room.getUnreadNotificationCount.mockClear();
    const edit = new MatrixEvent({
      event_id: '$edit',
      room_id: room.roomId,
      sender: '@writer:example.org',
      type: 'm.room.message',
      content: {
        body: '* edited',
        msgtype: 'm.text',
        'm.relates_to': { rel_type: RelationType.Replace, event_id: '$target' },
      },
    });
    const reaction = new MatrixEvent({
      event_id: '$react',
      room_id: room.roomId,
      sender: '@writer:example.org',
      type: 'm.reaction',
      content: {
        'm.relates_to': { rel_type: RelationType.Annotation, event_id: '$target', key: '👍' },
      },
    });
    mx.emit(RoomEvent.Timeline, edit, room, false, false, { liveEvent: true });
    mx.emit(RoomEvent.Timeline, reaction, room, false, false, { liveEvent: true });
    expect(room.getUnreadNotificationCount).not.toHaveBeenCalled();
  });
});
