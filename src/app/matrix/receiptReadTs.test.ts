import {
  createClient,
  EventStatus,
  EventTimelineSet,
  MatrixEvent,
  Room,
  RoomEvent,
  ThreadEvent,
  type MatrixClient,
  type Thread,
} from 'matrix-js-sdk';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { selectThreadOpening } from '../timeline/threadOpeningUnread';
import { SAVED_RECEIPT_EVENT_TS_KEY } from './client/savedSyncReceipts';
import { clearThreadReceiptTargets, getRoomReceiptTargetTs } from './threadReceiptTargets';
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

afterEach(() => clearThreadReceiptTargets(room.myUserId));

describe('receiptReadTs', () => {
  it.each([
    ['main', 1000, '$freshRoot'],
    ['main', 3000, null],
    [undefined, 1000, '$freshRoot'],
    [undefined, 3000, null],
  ] as const)(
    'waits for a named %s receipt target at %s before landing',
    async (threadId, ts, row) => {
      mx.reEmitter.reEmit(room, [RoomEvent.Receipt]);
      onTestFinished(keepUnthreadedReceiptEvents(mx));
      const root = message('$freshRoot', 2000);
      await room.addLiveEvents([root], { addToState: false });
      room.addReceipt(
        new MatrixEvent({
          type: 'm.receipt',
          room_id: room.roomId,
          content: { $named: { 'm.read': { [room.myUserId]: { ts: 5000, thread_id: threadId } } } },
        })
      );
      const select = () =>
        selectThreadOpening({
          room,
          thread: null,
          threadId: '$freshRoot',
          viewerId: room.myUserId,
          events: [root],
          historyStartsAtRoot: true,
          visibleRow: (event) => event.getId(),
        });

      expect(select()).toBeUndefined();
      await room.addLiveEvents([message('$named', ts)], { addToState: false });
      expect(select()?.eventId ?? null).toBe(row);
    }
  );

  it('lands on a readable reply without acknowledging an offscreen pending decryption', () => {
    const root = new MatrixEvent({ ...message('$root', 2000).event, sender: room.myUserId });
    const first = message('$first', 2100, '$root');
    const tail = message('$tail', 4000, '$root');
    const encrypted = new MatrixEvent({ ...tail.event, type: 'm.room.encrypted' });
    const choose = (last: MatrixEvent) =>
      selectThreadOpening({
        room,
        thread: null,
        threadId: '$root',
        viewerId: room.myUserId,
        events: [
          root,
          first,
          ...Array.from({ length: 30 }, (_, index) =>
            message(`$mid${index}`, 2200 + index, '$root')
          ),
          last,
        ],
        historyStartsAtRoot: true,
        visibleRow: (event) => (event === first ? '$first' : undefined),
      });
    expect(choose(encrypted)).toEqual({ eventId: '$first' });
    expect(choose(tail)).toMatchObject({ eventId: '$first', receipt: { target: tail } });
  });

  it('uses a replayed threaded receipt timestamp only when a later room receipt names its target', () => {
    mx.reEmitter.reEmit(room, [RoomEvent.Receipt]);
    onTestFinished(keepUnthreadedReceiptEvents(mx));
    const userId = room.myUserId;
    const receipt = (data: Record<string, unknown>) =>
      new MatrixEvent({
        type: 'm.receipt',
        room_id: room.roomId,
        content: { $trimmed: { 'm.read': { [userId]: data } } },
      });

    room.addEphemeralEvents([
      receipt({ ts: 5000, thread_id: '$root', [SAVED_RECEIPT_EVENT_TS_KEY]: 1200 }),
    ]);
    expect(getRoomReceiptTargetTs(userId, room.roomId, '$trimmed')).toBeUndefined();
    expect(exactThreadReceiptState(room, userId, '$root').readUpToTs).toBeUndefined();

    room.addReceipt(receipt({ ts: 5100 }));
    expect(unthreadedReceiptReadTs(room, userId)).toBe(1200);
    expect(exactThreadReceiptState(room, userId, '$other-thread').readUpToTs).toBe(1200);
  });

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
});

describe('receiptEventsVersion', () => {
  beforeEach(() => {
    onTestFinished(keepUnthreadedReceiptEvents(mx));
  });
  const receive = (id: string, thread_id?: string) =>
    mx.emit(
      RoomEvent.Receipt,
      new MatrixEvent({
        type: 'm.receipt',
        content: { [id]: { 'm.read': { '@me:server': { ts: 5000, thread_id } } } },
      }),
      room
    );
  it('counts a change when a timeline takes an event a receipt was read for', async () => {
    receive('$late');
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
    receive('$sent');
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
    receive('$sent');
    expect(receiptReadTs(room, room, '$sent', 5000)).toBe(1000);
    expect(receiptReadTs(other, other, '$sent', 5000)).toBe(5000);
    const before = [receiptEventsVersion(room), receiptEventsVersion(other)];

    // The remote echo brings the server's time.
    room.emit(RoomEvent.LocalEchoUpdated, echo, room, '$sent', EventStatus.SENT);
    room.emit(RoomEvent.LocalEchoUpdated, message('$unasked', 1000), room);

    expect(receiptEventsVersion(room)).toBe(before[0]! + 1);
    expect(receiptEventsVersion(other)).toBe(before[1]);
  });

  it('counts receipt-relevant timeline and thread changes', async () => {
    const named = message('$named', 1000);
    await room.addLiveEvents([named], { addToState: false });
    const thread = { findEventById: () => named } as unknown as Thread;
    receive('$other');
    expect(receiptReadTs(room, thread, '$other', 5000)).toBe(1000);
    const before = receiptEventsVersion(room);

    room.emit(RoomEvent.Timeline, message('$other', 1000), room, undefined, true, {
      timeline: room.getLiveTimeline(),
    });
    expect(receiptEventsVersion(room)).toBe(before + 1);
    room.getUnfilteredTimelineSet().resetLiveTimeline();
    expect(receiptEventsVersion(room)).toBe(before + 1);
    room.emit(ThreadEvent.Delete, thread);
    expect(receiptEventsVersion(room)).toBe(before + 2);
  });

  it('counts no change when a timeline drops an event no receipt was read for', async () => {
    await room.addLiveEvents([message('$named', 1000)], { addToState: false });
    receive('$named');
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
    receive('$named');
    expect(receiptReadTs(room, room, '$named', 5000)).toBe(1000);
    const before = receiptEventsVersion(room);

    room.removeEvent('$named');

    expect(receiptReadTs(room, room, '$named', 5000)).toBe(5000);
    expect(receiptEventsVersion(room)).toBe(before + 1);
  });

  it("counts no change for what the room's lists of threads take or drop", async () => {
    const named = message('$named', 1000);
    await room.addLiveEvents([named], { addToState: false });
    receive('$named');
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
      receive('$main');
      receive('$reply', '$root');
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
      receive('$main');
      receive('$reply', '$root');
      expect(receiptReadTs(room, room, '$main', 5000)).toBe(1000);
      expect(receiptReadTs(room, thread, '$reply', 5000)).toBe(2000);
      expect(receiptEventsVersion(room)).toBe(before);
    });

    it('counts a change when a thread timeline drops the event a receipt was read for', () => {
      const before = receiptEventsVersion(room);

      thread.timelineSet.resetLiveTimeline();

      expect(thread.findEventById('$reply')).toBeUndefined();
      expect(exactThreadReceiptState(room, room.myUserId, thread.id).readUpToTs).toBe(2000);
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
      receive('$late', '$other');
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
      const saved = {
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
      room.addReceipt(new MatrixEvent(saved));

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
