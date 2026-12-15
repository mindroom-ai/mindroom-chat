import {
  ClientEvent,
  createClient,
  EventStatus,
  EventTimelineSet,
  MatrixEvent,
  M_POLL_RESPONSE,
  M_POLL_START,
  ReceiptType,
  Room,
  RoomEvent,
  ThreadEvent,
  type MatrixClient,
  type Thread,
} from 'matrix-js-sdk';
import { SyncAccumulator } from 'matrix-js-sdk/lib/sync-accumulator';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { buildPollResponseContent, buildPollStartContent } from '../event-store/polls/pollProtocol';
import {
  keepEveryReceiptInSavedSync,
  readSavedReceiptEventTs,
  receiptTargetThreadId,
  SAVED_RECEIPT_EVENT_TS_KEY,
  trustSavedReceiptEvents,
} from './client/savedSyncReceipts';
import {
  contextReceiptReadTs,
  exactThreadReceiptState,
  keepUnthreadedReceiptEvents,
  receiptEventsVersion,
  receiptReadTs,
  unthreadedReceiptReadTs,
  type RoomReceiptLookup,
} from './receiptReadTs';

// A receipt reads up to the event it names, or to when the server took it while the room does not
// hold that event. `receiptEventsVersion` counts what may move that, for the thread records kept
// from one build to the next.
let mx: MatrixClient;
let room: Room;

/** A message, or with `rootId` a reply in that thread. */
const message = (eventId: string, ts: number, rootId?: string): MatrixEvent =>
  new MatrixEvent({
    type: 'm.room.message',
    room_id: room.roomId,
    event_id: eventId,
    sender: '@alice:server',
    origin_server_ts: ts,
    content: {
      msgtype: 'm.text',
      body: eventId,
      ...(rootId && { 'm.relates_to': { rel_type: 'm.thread', event_id: rootId } }),
    },
  });

beforeEach(() => {
  mx = createClient({ baseUrl: 'https://matrix.example', userId: '@me:server' });
  room = new Room('!room:server', mx, '@me:server');
});

describe('receiptReadTs', () => {
  it('reuses room lookups, including misses, but prefers the thread and keeps per-receipt fallbacks', async () => {
    await room.addLiveEvents([message('$named', 1000)], { addToState: false });
    const find = vi.spyOn(room, 'findEventById');
    const stats = { receipt_ms: 0, receipt_lookups: 0, receipt_cache_hits: 0 };
    const lookup: RoomReceiptLookup = { room, targets: new Map(), stats };
    const local = message('$named', 2000, '$thread');
    const thread = { findEventById: () => local } as unknown as Thread;

    expect(receiptReadTs(room, room, '$named', 5000, lookup)).toBe(1000);
    expect(receiptReadTs(room, thread, '$named', 5000, lookup)).toBe(2000);
    expect(receiptReadTs(room, room, '$named', 5000, lookup)).toBe(1000);
    expect(receiptReadTs(room, room, '$missing', 5000, lookup)).toBe(5000);
    expect(receiptReadTs(room, room, '$missing', 5500, lookup)).toBe(5500);
    expect(find.mock.calls).toEqual([['$named'], ['$missing']]);
    expect(stats).toMatchObject({ receipt_lookups: 2, receipt_cache_hits: 2 });
  });

  it.each(['receipt arrival', 'read state lookup'])('persists ownership proven on %s', (when) => {
    keepEveryReceiptInSavedSync();
    const syncAccumulator = new SyncAccumulator();
    Object.assign(mx.store, { backend: { syncAccumulator } });
    const target = message('$detached', 2000, '$root');
    const userId = room.myUserId;
    const receipt = {
      type: 'm.receipt',
      content: { $detached: { 'm.read': { [userId]: { ts: 5000, thread_id: '$root' } } } },
    };
    syncAccumulator.accumulate({
      next_batch: 's1',
      rooms: { join: { [room.roomId]: { ephemeral: { events: [receipt] } } } },
    } as unknown as Parameters<SyncAccumulator['accumulate']>[0]);
    const savedTargetTs = () => {
      const content: Record<string, Record<string, Record<string, unknown>>> | undefined =
        syncAccumulator.getJSON().roomsData.join[room.roomId]?.ephemeral.events[0]?.content;
      return readSavedReceiptEventTs(content?.$detached?.['m.read']?.[userId]);
    };
    expect(savedTargetTs()).toBeUndefined();

    if (when === 'receipt arrival') room.addKnownEvent(target);
    const stop = keepUnthreadedReceiptEvents(mx);
    try {
      mx.emit(RoomEvent.Receipt, new MatrixEvent(receipt), room);
      if (when === 'read state lookup') {
        expect(exactThreadReceiptState(room, userId, '$root').missingTargets).toEqual(
          new Set(['$detached'])
        );
        expect(
          exactThreadReceiptState(room, userId, '$root', { knownEvents: [target] }).readUpToTs
        ).toBe(2000);
      }
      expect(savedTargetTs()).toBe(2000);
    } finally {
      stop();
    }
  });
});

describe('poll receipt targets', () => {
  const poll = (rootId?: string) =>
    new MatrixEvent({
      ...message('$poll', 2000, rootId).event,
      type: M_POLL_START.name,
      content: {
        ...buildPollStartContent({
          question: 'Ready?',
          kind: 'disclosed',
          maxSelections: 1,
          answers: [
            { id: 'a', text: 'Yes' },
            { id: 'b', text: 'No' },
          ],
        }),
        ...(rootId && { 'm.relates_to': { rel_type: 'm.thread', event_id: rootId } }),
      },
    });
  const vote = () =>
    new MatrixEvent({
      ...message('$vote', 3000).event,
      type: M_POLL_RESPONSE.name,
      sender: room.myUserId,
      content: buildPollResponseContent('$poll', ['a']),
    });

  it('reads a threaded poll through the vote named by a real SDK receipt', async () => {
    vi.spyOn(mx, 'supportsThreads').mockReturnValue(true);
    mx.store.storeRoom(room);
    const root = message('$root', 1000);
    await room.addLiveEvents([root], { addToState: false });
    const thread = room.createThread('$root', root, [poll('$root')], false, true);
    await vi.waitFor(() => expect(thread.findEventById('$poll')).toBeDefined());
    const response = vote();
    await room.addLiveEvents([response], { addToState: false });
    await vi.waitFor(() => expect(thread.findEventById('$vote')).toBe(response));
    room.addLocalEchoReceipt(room.myUserId, response, ReceiptType.Read);
    expect(thread.getReadReceiptForUserId(room.myUserId)?.data.thread_id).toBe('$root');
    expect(exactThreadReceiptState(room, room.myUserId, '$root', { thread })).toMatchObject({
      readUpToTs: 3000,
      missingTargets: new Set(),
    });
  });

  it.each([false, true])(
    'keeps a vote on the main timeline (poll is a thread root: %s)',
    async (isRoot) => {
      vi.spyOn(mx, 'supportsThreads').mockReturnValue(true);
      const start = poll();
      await room.addLiveEvents([start], { addToState: false });
      if (isRoot)
        room.createThread('$poll', start, [message('$reply', 2500, '$poll')], false, true);
      const response = vote();
      expect(
        room.eventShouldLiveIn(response, undefined, isRoot ? new Set(['$poll']) : undefined)
      ).toMatchObject({
        shouldLiveInRoom: true,
        shouldLiveInThread: false,
      });
      expect(receiptTargetThreadId(response.event, (id) => room.findEventById(id)?.event)).toBe(
        'main'
      );
    }
  );

  it('does not assume ownership when a vote’s poll is missing', () => {
    expect(receiptTargetThreadId(vote().event, () => undefined)).toBeUndefined();
  });
});

it('keeps state and rich replies on main and rejects cyclic relations', () => {
  const relate = (id: string, target: string, type = 'm.reference') => ({
    ...message(id, 2000).event,
    content: { 'm.relates_to': { rel_type: type, event_id: target } },
  });
  const start = relate('$one', '$two');
  const stateEvent = { ...start, state_key: '' };
  const richReply = {
    ...start,
    content: { 'm.relates_to': { 'm.in_reply_to': { event_id: '$two' } } },
  };
  const find = vi.fn(() => relate('$two', '$one'));
  expect(receiptTargetThreadId(stateEvent, find)).toBe('main');
  expect(
    receiptTargetThreadId(relate('$one', '$two'), () => ({ ...stateEvent, event_id: '$two' }))
  ).toBe('main');
  expect(receiptTargetThreadId(richReply, find)).toBe('main');
  expect(receiptTargetThreadId(relate('$one', '$one'), find)).toBeUndefined();
  expect(find).not.toHaveBeenCalled();
  expect(receiptTargetThreadId(start, find)).toBeUndefined();
  expect(find).toHaveBeenCalledExactlyOnceWith('$two');
});

it('keeps replayed receipt targets separate from the speculative observation budget', () => {
  const reader = room.myUserId;
  mx.store.storeRoom(room);
  const stop = keepUnthreadedReceiptEvents(mx);
  try {
    const saved = {
      type: 'm.receipt',
      room_id: room.roomId,
      content: Object.fromEntries(
        Array.from({ length: 513 }, (_, i) => [
          `$saved-${i}`,
          {
            'm.read': {
              [reader]: {
                ts: 9000,
                thread_id: `$root-${i}`,
                [SAVED_RECEIPT_EVENT_TS_KEY]: 1000 + i,
              },
            },
          },
        ])
      ),
    };
    trustSavedReceiptEvents([saved]);
    mx.emit(RoomEvent.Receipt, new MatrixEvent(saved), room);
    for (let i = 0; i < 513; i++)
      mx.emit(ClientEvent.Event, message(`$observed-${i}`, 2000 + i, '$unrelated'));

    expect(exactThreadReceiptState(room, reader, '$root-0')).toEqual({
      readUpToTs: 1000,
      readEventIds: new Set(['$saved-0']),
      missingTargets: new Set(),
    });
    expect(receiptReadTs(room, room, '$observed-0', -1)).toBe(-1);
    expect(receiptReadTs(room, room, '$observed-1', -1)).toBe(2001);
  } finally {
    stop();
  }
});

it.each(['wire observation', 'receipt arrival', 'exact lookup'] as const)(
  'keeps ownership after a target loses its relation (%s)',
  (source) => {
    mx.store.storeRoom(room);
    const stop = keepUnthreadedReceiptEvents(mx);
    try {
      const userId = room.myUserId;
      const reply = new MatrixEvent({
        ...message('$reply', 300, '$root').event,
        type: 'm.room.encrypted',
        content: { 'm.relates_to': { rel_type: 'm.thread', event_id: '$root' } },
      });
      const find = vi.spyOn(room, 'findEventById').mockReturnValue(undefined);
      const read = () => exactThreadReceiptState(room, userId, '$root');
      if (source === 'wire observation') mx.emit(ClientEvent.Event, reply);
      if (source === 'receipt arrival') find.mockReturnValue(reply);
      mx.emit(
        RoomEvent.Receipt,
        new MatrixEvent({
          type: 'm.receipt',
          content: { $reply: { 'm.read': { [userId]: { thread_id: '$root', ts: 900 } } } },
        }),
        room
      );
      if (source === 'exact lookup') {
        find.mockReturnValue(reply);
        expect(read().readUpToTs).toBe(300);
      }
      reply.makeRedacted(
        new MatrixEvent({ type: 'm.room.redaction', redacts: '$reply', content: {} }),
        room
      );
      find.mockReturnValue(reply);
      expect(read()).toEqual({
        readUpToTs: 300,
        readEventIds: new Set(['$reply']),
        missingTargets: new Set(),
      });
    } finally {
      stop();
    }
  }
);

describe('receiptEventsVersion', () => {
  it('counts a change when a timeline takes an event a receipt was read for', async () => {
    expect(receiptReadTs(room, room, '$late', 5000)).toBe(5000);
    const before = receiptEventsVersion(room);

    await room.addLiveEvents([message('$late', 1000)], { addToState: false });

    expect(receiptReadTs(room, room, '$late', 5000)).toBe(1000);
    expect(receiptEventsVersion(room)).toBe(before + 1);
    // An event no receipt was read for is no change.
    await room.addLiveEvents([message('$next', 2000)], { addToState: false });
    expect(receiptEventsVersion(room)).toBe(before + 1);
  });

  it('counts a change when a local echo takes the ID a receipt was read for', () => {
    const echo = message('~local', 1000);
    echo.setStatus(EventStatus.SENDING);
    room.addPendingEvent(echo, 'txn');
    expect(receiptReadTs(room, room, '$sent', 5000)).toBe(5000);
    const before = receiptEventsVersion(room);

    room.updatePendingEvent(echo, EventStatus.SENT, '$sent');

    expect(receiptReadTs(room, room, '$sent', 5000)).toBe(1000);
    expect(receiptEventsVersion(room)).toBe(before + 1);
  });

  it('counts a change when the local echo of a named event moves on, and for its room only', () => {
    const echo = message('$sent', 1000);
    echo.setStatus(EventStatus.SENDING);
    room.addPendingEvent(echo, 'txn');
    const other = new Room('!other:server', mx, '@me:server');
    expect(receiptReadTs(room, room, '$sent', 5000)).toBe(1000);
    expect(receiptReadTs(other, other, '$sent', 5000)).toBe(5000);
    const before = [receiptEventsVersion(room), receiptEventsVersion(other)];

    // The remote echo brings the server's time.
    room.emit(RoomEvent.LocalEchoUpdated, echo, room, '$sent', EventStatus.SENT);
    room.emit(RoomEvent.LocalEchoUpdated, message('$unasked', 1000), room);

    expect(receiptEventsVersion(room)).toBe(before[0]! + 1);
    expect(receiptEventsVersion(other)).toBe(before[1]);
  });

  it('counts a change when the room loses events, from its first lookup on', async () => {
    const named = message('$named', 1000);
    await room.addLiveEvents([named], { addToState: false });
    const thread = { findEventById: () => named } as unknown as Thread;
    // Answered by the thread: the room is listened to all the same.
    expect(receiptReadTs(room, thread, '$other', 5000)).toBe(1000);
    const before = receiptEventsVersion(room);

    room.emit(RoomEvent.Timeline, message('$other', 1000), room, undefined, true, {
      timeline: room.getLiveTimeline(),
    });
    expect(receiptEventsVersion(room)).toBe(before + 1);
    // Only the thread stand-in holds `$other`: the room cannot find it after any reset.
    room.getUnfilteredTimelineSet().resetLiveTimeline();
    expect(receiptEventsVersion(room)).toBe(before + 2);
    room.emit(ThreadEvent.Delete, thread);
    expect(receiptEventsVersion(room)).toBe(before + 3);
  });

  it('counts no change when a timeline drops an event no receipt was read for', async () => {
    await room.addLiveEvents([message('$named', 1000)], { addToState: false });
    expect(receiptReadTs(room, room, '$named', 5000)).toBe(1000);
    const before = receiptEventsVersion(room);

    // A redacted reaction leaves its thread: no receipt reads up to it.
    room.emit(RoomEvent.Timeline, message('$reaction', 1000), room, undefined, true, {
      timeline: room.getLiveTimeline(),
    });

    expect(receiptEventsVersion(room)).toBe(before);
  });

  it('counts a change when a timeline drops an event a receipt was read for', async () => {
    const named = message('$named', 1000);
    await room.addLiveEvents([named], { addToState: false });
    expect(receiptReadTs(room, room, '$named', 5000)).toBe(1000);
    const before = receiptEventsVersion(room);

    room.removeEvent('$named');

    expect(receiptReadTs(room, room, '$named', 5000)).toBe(5000);
    expect(receiptEventsVersion(room)).toBe(before + 1);
  });

  it("counts no change for what the room's lists of threads take or drop", async () => {
    const named = message('$named', 1000);
    await room.addLiveEvents([named], { addToState: false });
    expect(receiptReadTs(room, room, '$named', 5000)).toBe(1000);
    const before = receiptEventsVersion(room);
    const threadList = new EventTimelineSet(room, {});
    Object.assign(room, { threadsTimelineSets: [threadList, threadList] });

    // A reply moves its thread's root there: dropped, then taken again.
    room.emit(RoomEvent.Timeline, named, room, undefined, true, {
      timeline: threadList.getLiveTimeline(),
    });
    room.emit(RoomEvent.Timeline, named, room, false, false, {
      timeline: threadList.getLiveTimeline(),
    });
    room.emit(RoomEvent.TimelineReset, room, threadList, true);

    expect(receiptEventsVersion(room)).toBe(before);
  });

  describe('a timeline that starts over', () => {
    let thread: Thread;

    const addReply = (to: Thread, event: MatrixEvent) =>
      to.timelineSet.addEventToTimeline(event, to.liveTimeline, {
        toStartOfTimeline: false,
        addToState: false,
      });
    const threadOf = (rootId: string, ...replies: MatrixEvent[]): Thread => {
      const made = room.createThread(rootId, undefined, [], false);
      replies.forEach((event) => addReply(made, event));
      return made;
    };

    // A room that keeps its timelines, as the app's client makes them: a main timeline with
    // `$main`, the thread `$root` with `$reply`, and a receipt read for each.
    beforeEach(async () => {
      mx.supportsThreads = () => true;
      // The pagination tokens of a gap are converted with a request, which fails here.
      mx.createMessagesRequest = () => Promise.reject(new Error('offline'));
      room = new Room('!room:server', mx, '@me:server', { timelineSupport: true });
      await room.addLiveEvents([message('$main', 1000)], { addToState: false });
      thread = threadOf('$root', message('$reply', 2000, '$root'));
      expect(receiptReadTs(room, room, '$main', 5000)).toBe(1000);
      expect(receiptReadTs(room, thread, '$reply', 5000)).toBe(2000);
    });

    it('counts no change after a sync gap, when every timeline keeps its events', () => {
      const before = receiptEventsVersion(room);

      room.resetLiveTimeline('back', 'forward');
      void thread.flushPendingTimelineReset()?.catch(() => undefined);

      // Both started over, and the receipts still read up to their events.
      expect(room.getLiveTimeline().getEvents()).toEqual([]);
      expect(thread.events).toEqual([]);
      expect(receiptReadTs(room, room, '$main', 5000)).toBe(1000);
      expect(receiptReadTs(room, thread, '$reply', 5000)).toBe(2000);
      expect(receiptEventsVersion(room)).toBe(before);
    });

    it('counts a change when a thread timeline drops the event a receipt was read for', () => {
      const before = receiptEventsVersion(room);

      thread.timelineSet.resetLiveTimeline();

      expect(receiptReadTs(room, thread, '$reply', 5000)).toBe(5000);
      expect(receiptEventsVersion(room)).toBe(before + 1);
    });

    it('counts once more only when a named event is lost again', () => {
      thread.timelineSet.resetLiveTimeline();
      const before = receiptEventsVersion(room);

      // Its first page loaded: the thread tells of one more start, which dropped nothing.
      thread.emit(RoomEvent.TimelineReset, room, thread.timelineSet, true);
      room.getUnfilteredTimelineSet().resetLiveTimeline();
      room.getUnfilteredTimelineSet().resetLiveTimeline();

      expect(receiptEventsVersion(room)).toBe(before + 1);
    });

    it('counts no change when a timeline drops only events no receipt was read for', () => {
      const other = threadOf('$other', message('$unnamed', 3000, '$other'));
      const before = receiptEventsVersion(room);

      // A thread's first page replaces what it showed.
      other.timelineSet.resetLiveTimeline();

      expect(other.findEventById('$unnamed')).toBeUndefined();
      expect(receiptEventsVersion(room)).toBe(before);
    });

    it('counts a change when a timeline drops a named event it took after the lookup', () => {
      const other = threadOf('$other');
      expect(receiptReadTs(room, other, '$late', 5000)).toBe(5000);
      addReply(other, message('$late', 3000, '$other'));
      const before = receiptEventsVersion(room);

      other.timelineSet.resetLiveTimeline();

      expect(receiptEventsVersion(room)).toBe(before + 1);
    });

    it('counts no change for a named event the room was last found not to hold', () => {
      room.removeEvent('$main');
      expect(receiptReadTs(room, room, '$main', 5000)).toBe(5000);
      const before = receiptEventsVersion(room);

      room.getUnfilteredTimelineSet().resetLiveTimeline();

      expect(receiptEventsVersion(room)).toBe(before);
    });

    it('counts a change when the room timeline drops the event a receipt was read for', () => {
      const before = receiptEventsVersion(room);

      room.getUnfilteredTimelineSet().resetLiveTimeline();

      expect(receiptReadTs(room, room, '$main', 5000)).toBe(5000);
      expect(receiptEventsVersion(room)).toBe(before + 1);
    });
  });

  it('counts nothing for a room stand-in that tells nothing of its events', () => {
    const standIn = { findEventById: () => message('$named', 1000) } as unknown as Room;

    expect(receiptReadTs(standIn, standIn, '$named', 5000)).toBe(1000);
    expect(receiptEventsVersion(standIn)).toBe(0);
  });

  it('resolves saved receipt event timestamps, prefers held events, and preserves them across unstamped repeats', async () => {
    mx.reEmitter.reEmit(room, [RoomEvent.Receipt]);
    const stop = keepUnthreadedReceiptEvents(mx);
    try {
      const savedReceipt = {
        type: 'm.receipt',
        room_id: room.roomId,
        content: {
          '$trimmed-main': {
            'm.read': {
              '@me:server': { ts: 5000, thread_id: 'main', [SAVED_RECEIPT_EVENT_TS_KEY]: 1300 },
            },
          },
          '$trimmed-unthreaded': {
            'm.read': {
              '@me:server': { ts: 4900, [SAVED_RECEIPT_EVENT_TS_KEY]: 1200 },
            },
          },
        },
      };
      trustSavedReceiptEvents([savedReceipt]);
      room.addReceipt(new MatrixEvent(savedReceipt));

      const lookup: RoomReceiptLookup = { room, targets: new Map() };
      expect(receiptReadTs(room, room, '$trimmed-main', 5000, lookup)).toBe(1300);
      expect(receiptReadTs(room, room, '$trimmed-main', 5100, lookup)).toBe(1300);
      expect(contextReceiptReadTs(room, '@me:server')).toBe(1300);
      expect(unthreadedReceiptReadTs(room, '@me:server', room)).toBe(1200);

      // A server repeat omits the local saved key; the preserved event timestamp stays intact.
      room.addReceipt(
        new MatrixEvent({
          type: 'm.receipt',
          room_id: room.roomId,
          content: {
            '$trimmed-main': {
              'm.read': { '@me:server': { ts: 5100, thread_id: 'main' } },
            },
            '$trimmed-unthreaded': {
              'm.read': { '@me:server': { ts: 5050 } },
            },
          },
        })
      );

      expect(receiptReadTs(room, room, '$trimmed-main', 5100)).toBe(1300);
      expect(contextReceiptReadTs(room, '@me:server')).toBe(1300);
      expect(unthreadedReceiptReadTs(room, '@me:server', room)).toBe(1200);

      // Once the named event is held in the room, its live timestamp takes precedence.
      await room.addLiveEvents([message('$trimmed-main', 1350)], { addToState: false });
      const freshLookup: RoomReceiptLookup = { room, targets: new Map() };
      expect(receiptReadTs(room, room, '$trimmed-main', 5100, freshLookup)).toBe(1350);
      expect(contextReceiptReadTs(room, '@me:server')).toBe(1350);
    } finally {
      stop();
    }
  });
});
