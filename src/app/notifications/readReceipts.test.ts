import {
  Direction,
  EventStatus,
  EventType,
  MatrixEvent,
  RelationType,
  ReceiptType,
} from 'matrix-js-sdk';
import { MAIN_ROOM_TIMELINE } from 'matrix-js-sdk/lib/@types/read_receipts';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import {
  clearSeenThreadRoots,
  isSeenThreadRoot,
  rememberSeenThreadRoot,
} from '../matrix/seenThreadRoots';
import * as roomUnread from '../matrix/state/roomToUnread';
import {
  markMainTimelineAsRead,
  markRoomAndThreadsAsRead,
  markThreadAsRead,
  markThreadFinishAsRead,
} from './readReceipts';

const ROOM_ID = '!room:example.org';
const USER_ID = '@alice:example.org';
const THREAD_ID = '$thread-root';

const makeMessageEvent = (eventId: string, ts = 1) =>
  new MatrixEvent({
    content: {
      body: eventId,
      msgtype: 'm.text',
    },
    event_id: eventId,
    origin_server_ts: ts,
    room_id: ROOM_ID,
    sender: '@bob:example.org',
    type: 'm.room.message',
  });

const makeThreadReplyEvent = (eventId: string, ts = 1) =>
  new MatrixEvent({
    content: {
      'm.relates_to': {
        event_id: THREAD_ID,
        'm.in_reply_to': {
          event_id: THREAD_ID,
        },
        is_falling_back: true,
        rel_type: RelationType.Thread,
      },
      body: eventId,
      msgtype: 'm.text',
    },
    event_id: eventId,
    origin_server_ts: ts,
    room_id: ROOM_ID,
    sender: '@bob:example.org',
    type: 'm.room.message',
  });

const makeRoom = (events: MatrixEvent[]) => ({
  roomId: ROOM_ID,
  findEventById: vi.fn(),
  getEventReadUpTo: vi.fn((): string | null | undefined => null),
  getLiveTimeline: vi.fn(() => ({
    getEvents: () => events,
  })),
  getThread: vi.fn(() => null),
  getThreads: vi.fn(() => []),
});

const makeClient = (room: unknown) => ({
  fetchRelations: vi.fn(),
  getEventMapper: vi.fn(
    () => (rawEvent: ConstructorParameters<typeof MatrixEvent>[0]) => new MatrixEvent(rawEvent)
  ),
  getRoom: vi.fn(() => room),
  getUserId: vi.fn(() => USER_ID),
  sendReadReceipt: vi.fn(),
  sendReceipt: vi.fn(),
});

describe('markMainTimelineAsRead', () => {
  it('filters hidden thread replies and sends a main-timeline receipt', async () => {
    const visibleMainEvent = makeMessageEvent('$main', 1);
    const hiddenThreadReply = makeThreadReplyEvent('$thread-reply', 2);
    const room = makeRoom([visibleMainEvent, hiddenThreadReply]);
    const mx = makeClient(room);

    await markMainTimelineAsRead(mx as never, ROOM_ID, false);

    expect(mx.sendReceipt).toHaveBeenCalledWith(visibleMainEvent, ReceiptType.Read, {
      thread_id: MAIN_ROOM_TIMELINE,
    });
    expect(mx.sendReadReceipt).not.toHaveBeenCalled();
  });

  it('reads the events a sync adds one by one with one receipt on the newest', async () => {
    // A limited sync adds its events one at a time, and each arrival asks for a read.
    const events: MatrixEvent[] = [];
    const room = makeRoom(events);
    const mx = makeClient(room);
    const reads = ['$gap-1', '$gap-2', '$gap-3'].map((id, index) => {
      events.push(makeMessageEvent(id, index + 1));
      return markMainTimelineAsRead(mx as never, ROOM_ID, false);
    });
    await Promise.all(reads);

    expect(mx.sendReceipt).toHaveBeenCalledTimes(1);
    expect(mx.sendReceipt).toHaveBeenCalledWith(events[2], ReceiptType.Read, {
      thread_id: MAIN_ROOM_TIMELINE,
    });
  });

  it('sends no receipt on an event before the reader’s receipt', async () => {
    // The newest event outside threads comes before the event the reader's receipt is on.
    const room = makeRoom([makeMessageEvent('$main', 1), makeThreadReplyEvent('$reply', 2)]);
    room.getEventReadUpTo.mockReturnValue('$reply');
    const mx = makeClient(room);
    await markMainTimelineAsRead(mx as never, ROOM_ID, false);

    expect(mx.sendReceipt).not.toHaveBeenCalled();
  });

  it('sends no receipt on an event older than a receipt whose event is not loaded', async () => {
    // A reload restores the room in steps: the receipt names an event that is not back yet.
    const room = {
      ...makeRoom([makeMessageEvent('$older', 5)]),
      getEventReadUpTo: vi.fn(() => '$newest'),
      getReadReceiptForUserId: vi.fn(() => ({ eventId: '$newest', data: { ts: 9 } })),
    };
    const mx = makeClient(room);
    await markMainTimelineAsRead(mx as never, ROOM_ID, false);
    expect(mx.sendReceipt).not.toHaveBeenCalled();

    // A message sent after that receipt is read.
    const later = makeMessageEvent('$later', 12);
    room.getLiveTimeline.mockReturnValue({ getEvents: () => [later] });
    await markMainTimelineAsRead(mx as never, ROOM_ID, false);
    expect(mx.sendReceipt).toHaveBeenCalledWith(later, ReceiptType.Read, {
      thread_id: MAIN_ROOM_TIMELINE,
    });
  });
});

describe('markThreadFinishAsRead', () => {
  it('reads exactly the finish in its thread, respecting private receipts and later reads', async () => {
    const finish = new MatrixEvent({
      ...makeMessageEvent('$finish', 3).event,
      content: {
        'm.relates_to': { rel_type: RelationType.Replace, event_id: '$reply' },
        'm.new_content': {
          msgtype: 'm.text',
          body: 'Done',
          'io.mindroom.stream_status': 'completed',
        },
      },
    });
    const reply = makeThreadReplyEvent('$reply', 2);
    const later = makeThreadReplyEvent('$later', 4);
    const thread = {
      roomId: ROOM_ID,
      id: THREAD_ID,
      events: [reply, later],
      getEventReadUpTo: vi.fn(() => reply.getId()),
      getReadReceiptForUserId: vi.fn(() => null),
    };
    const mx = makeClient(makeRoom([]));
    await markThreadFinishAsRead(mx as never, thread as never, finish, true);
    expect(mx.sendReceipt).toHaveBeenCalledExactlyOnceWith(
      expect.any(MatrixEvent),
      ReceiptType.ReadPrivate,
      { thread_id: THREAD_ID }
    );
    const sent = vi.mocked(mx.sendReceipt as (event: MatrixEvent) => void).mock.calls[0]![0];
    expect(sent.getId()).toBe('$finish');
    expect(sent.threadRootId).toBe(THREAD_ID);

    thread.getEventReadUpTo.mockReturnValue(later.getId());
    await markThreadFinishAsRead(mx as never, thread as never, finish, true);
    expect(mx.sendReceipt).toHaveBeenCalledTimes(1);
  });
});

describe('markThreadAsRead', () => {
  it.each([false, true])(
    'acknowledges a distinct latest reply with an equal timestamp (older reply read: %s)',
    async (olderReplyRead) => {
      const previous = makeThreadReplyEvent('$previous', 3);
      const latest = makeThreadReplyEvent('$latest', 3);
      const room = {
        ...makeRoom([]),
        getThread: vi.fn(() => ({
          id: THREAD_ID,
          events: olderReplyRead ? [previous, latest] : [previous],
          replyToEvent: latest,
          getEventReadUpTo: vi.fn(() => (olderReplyRead ? previous.getId() : null)),
          getReadReceiptForUserId: vi.fn(() => null),
          getLastUnthreadedReceiptFor: vi.fn(() => undefined),
        })),
      };
      const mx = makeClient(room);

      await markThreadAsRead(mx as never, ROOM_ID, THREAD_ID, false);

      expect(mx.sendReceipt).toHaveBeenCalledWith(latest, ReceiptType.Read, {
        thread_id: THREAD_ID,
      });
    }
  );

  it('targets the original reply when a streamed edit follows it', async () => {
    const reply = makeThreadReplyEvent('$reply', 2);
    const edit = new MatrixEvent({
      ...makeMessageEvent('$edit', 3).event,
      content: {
        'm.relates_to': { rel_type: RelationType.Replace, event_id: '$reply' },
        'm.new_content': { msgtype: 'm.text', body: 'Updated reply' },
      },
    });
    reply.makeReplaced(edit);
    const room = {
      ...makeRoom([]),
      getThread: vi.fn(() => ({
        id: THREAD_ID,
        events: [reply, edit],
        replyToEvent: reply,
        getEventReadUpTo: vi.fn(() => null),
        getReadReceiptForUserId: vi.fn(() => null),
        getLastUnthreadedReceiptFor: vi.fn(() => undefined),
      })),
    };
    const mx = makeClient(room);

    await markThreadAsRead(mx as never, ROOM_ID, THREAD_ID, false);

    expect(mx.sendReceipt).toHaveBeenCalledWith(reply, ReceiptType.Read, { thread_id: THREAD_ID });
  });

  it('does not fetch relations or send a receipt for a local thread id', async () => {
    const room = makeRoom([]);
    const mx = makeClient(room);

    await markThreadAsRead(mx as never, ROOM_ID, `~${ROOM_ID}:txn-local`, false);

    expect(mx.fetchRelations).not.toHaveBeenCalled();
    expect(mx.sendReceipt).not.toHaveBeenCalled();
  });

  it('sends a thread-scoped receipt for the latest loaded thread reply', async () => {
    const latestReply = makeThreadReplyEvent('$reply-2', 2);
    const room = {
      ...makeRoom([]),
      getThread: vi.fn(() => ({
        id: THREAD_ID,
        events: [makeThreadReplyEvent('$reply-1', 1), latestReply],
        getEventReadUpTo: vi.fn(() => null),
        getReadReceiptForUserId: vi.fn(() => null),
        getLastUnthreadedReceiptFor: vi.fn(() => undefined),
      })),
    };
    const mx = makeClient(room);

    await markThreadAsRead(mx as never, ROOM_ID, THREAD_ID, false);

    expect(mx.sendReceipt).toHaveBeenCalledWith(latestReply, ReceiptType.Read, {
      thread_id: THREAD_ID,
    });
  });

  it('fetches the authoritative thread tail when the SDK thread model is unavailable', async () => {
    const staleLoadedReply = makeThreadReplyEvent('$reply-1', 1);
    const latestRemoteReply = makeThreadReplyEvent('$reply-2', 2);
    const room = makeRoom([staleLoadedReply]);
    const mx = makeClient(room);
    mx.fetchRelations.mockResolvedValue({
      chunk: [latestRemoteReply.event],
    });

    await markThreadAsRead(mx as never, ROOM_ID, THREAD_ID, false);

    expect(mx.fetchRelations).toHaveBeenCalledWith(
      ROOM_ID,
      THREAD_ID,
      RelationType.Thread,
      null,
      expect.objectContaining({ dir: Direction.Backward, limit: 1 })
    );
    expect((mx.sendReceipt.mock.calls[0]?.[0] as MatrixEvent | undefined)?.getId()).toBe(
      latestRemoteReply.getId()
    );
    expect(mx.sendReceipt.mock.calls[0]?.[2]).toEqual({
      thread_id: THREAD_ID,
    });
  });
});

describe('markRoomAndThreadsAsRead', () => {
  it.each(['unloaded', 'thread counts', 'stale aggregate'])(
    'asks for one server event when the local room state is %s',
    async (state) => {
      const local = makeMessageEvent('$main', 2);
      const room = {
        ...makeRoom(state === 'unloaded' ? [] : [local]),
        hasThreadUnreadNotification: () => state === 'thread counts',
        getUnreadNotificationCount: () => (state === 'stale aggregate' ? 2 : 0),
        getReadReceiptForUserId: () => ({ eventId: '$main', data: { ts: 2 } }),
      };
      const server = makeThreadReplyEvent('$remote-reply', 2);
      const mx = {
        ...makeClient(room),
        createMessagesRequest: vi.fn().mockResolvedValue({ chunk: [server.event] }),
      };

      await markRoomAndThreadsAsRead(mx as never, ROOM_ID, false);

      expect(mx.createMessagesRequest).toHaveBeenCalledExactlyOnceWith(
        ROOM_ID,
        null,
        1,
        Direction.Backward
      );
      expect(mx.sendReadReceipt).toHaveBeenCalledExactlyOnceWith(
        expect.any(MatrixEvent),
        ReceiptType.Read,
        true
      );
      expect((mx.sendReadReceipt.mock.calls[0]?.[0] as MatrixEvent).getId()).toBe(server.getId());
    }
  );

  it.each([
    ['live', false],
    ['live', true],
    ['server', false],
    ['server', true],
  ] as const)(
    'covers the actual %s head with an unthreaded receipt (private: %s)',
    async (head, privateReceipt) => {
      const local = makeMessageEvent('$main', 1);
      const marker = new MatrixEvent({
        ...makeMessageEvent('$marker', 3).event,
        type: head === 'live' ? 'io.mindroom.thread.link' : EventType.RoomMessageEncrypted,
        content: {
          'm.relates_to': { rel_type: RelationType.Reference, event_id: '$main' },
          ...(head === 'server' ? { ciphertext: 'opaque', 'io.mindroom.suppress_push': true } : {}),
        },
      });
      const mx = {
        ...makeClient(makeRoom(head === 'live' ? [local, marker] : [])),
        createMessagesRequest: vi.fn().mockResolvedValue({ chunk: [marker.event], end: 'older' }),
      };

      await markRoomAndThreadsAsRead(mx as never, ROOM_ID, privateReceipt);

      if (head === 'live') expect(mx.createMessagesRequest).not.toHaveBeenCalled();
      else
        expect(mx.createMessagesRequest).toHaveBeenCalledExactlyOnceWith(
          ROOM_ID,
          null,
          1,
          Direction.Backward
        );
      expect(mx.sendReadReceipt).toHaveBeenCalledExactlyOnceWith(
        marker,
        privateReceipt ? ReceiptType.ReadPrivate : ReceiptType.Read,
        true
      );
    }
  );

  it.each(['live', 'server'] as const)(
    'reads a notifying RTC reference at the %s head',
    async (head) => {
      const latest = makeMessageEvent('$main', 1);
      const ring = new MatrixEvent({
        ...makeMessageEvent('$ring', 2).event,
        type: head === 'live' ? EventType.RTCNotification : EventType.RoomMessageEncrypted,
        content: {
          'm.relates_to': { rel_type: RelationType.Reference, event_id: latest.getId() },
          ...(head === 'live'
            ? { notification_type: 'ring' }
            : {
                ciphertext: 'opaque',
                'io.mindroom.rtc.notification': { notification_type: 'ring' },
              }),
        },
      });
      const room = makeRoom(head === 'live' ? [latest, ring] : []);
      const mx = {
        ...makeClient(room),
        createMessagesRequest: vi.fn().mockResolvedValue({ chunk: [ring.event] }),
      };

      await markRoomAndThreadsAsRead(mx as never, ROOM_ID, false);

      expect(mx.createMessagesRequest).toHaveBeenCalledTimes(head === 'live' ? 0 : 1);
      expect(mx.sendReadReceipt).toHaveBeenCalledExactlyOnceWith(ring, ReceiptType.Read, true);
    }
  );

  it.each([0, 1])('makes no lookup in a loaded main-only room (total: %i)', async (total) => {
    const latest = makeMessageEvent('$main', 3);
    const room = {
      ...makeRoom([latest]),
      getUnreadNotificationCount: () => total,
      getReadReceiptForUserId: () => ({ eventId: '$previous', data: { ts: total ? 1 : 3 } }),
    };
    const mx = { ...makeClient(room), createMessagesRequest: vi.fn() };

    await markRoomAndThreadsAsRead(mx as never, ROOM_ID, false);

    expect(mx.createMessagesRequest).not.toHaveBeenCalled();
    expect(mx.sendReadReceipt).toHaveBeenCalledExactlyOnceWith(latest, ReceiptType.Read, true);
  });

  it('prefers a live event that arrived during the server lookup and is newer', async () => {
    const events = [makeMessageEvent('$main', 1)];
    const room = { ...makeRoom(events), hasThreadUnreadNotification: () => true };
    const mx = {
      ...makeClient(room),
      createMessagesRequest: vi.fn().mockResolvedValue({
        chunk: [makeThreadReplyEvent('$remote-reply', 2).event],
      }),
    };

    const marking = markRoomAndThreadsAsRead(mx as never, ROOM_ID, true);
    expect(mx.sendReadReceipt).not.toHaveBeenCalled();
    const live = makeMessageEvent('$live', 3);
    events.push(live);
    await marking;

    expect(mx.sendReadReceipt).toHaveBeenCalledExactlyOnceWith(live, ReceiptType.ReadPrivate, true);
  });

  it('falls back to a local unthreaded receipt without optimistic clearing', async () => {
    const latest = makeMessageEvent('$main', 2);
    const room = { ...makeRoom([latest]), hasThreadUnreadNotification: () => true };
    const mx = {
      ...makeClient(room),
      createMessagesRequest: vi.fn().mockRejectedValue(new Error('Lookup failed')),
    };
    const sendOwnReceipt = vi.spyOn(roomUnread, 'sendOwnReceipt');
    onTestFinished(() => {
      sendOwnReceipt.mockRestore();
    });

    await markRoomAndThreadsAsRead(mx as never, ROOM_ID, false);

    expect(mx.sendReadReceipt).toHaveBeenCalledExactlyOnceWith(latest, ReceiptType.Read, true);
    expect(sendOwnReceipt).not.toHaveBeenCalled();
  });

  it.each([true, false])(
    'prunes seen roots only after the receipt succeeds (success: %s)',
    async (success) => {
      const latest = makeMessageEvent('$main', 2);
      const roots = [makeMessageEvent('$older', 1), latest, makeMessageEvent('$newer', 3)];
      roots.forEach((root) => rememberSeenThreadRoot(USER_ID, ROOM_ID, root, 0));
      onTestFinished(() => clearSeenThreadRoots(USER_ID));
      const seen = () => roots.map((root) => isSeenThreadRoot(USER_ID, ROOM_ID, root.getId()));
      const room = { ...makeRoom([latest]), getReadReceiptForUserId: vi.fn() };
      const mx = makeClient(room);
      mx.sendReadReceipt.mockImplementation(() => {
        // The SDK updates the local read position before the request settles, even on failure.
        room.getReadReceiptForUserId.mockReturnValue({ eventId: latest.getId(), data: { ts: 2 } });
        return success ? Promise.resolve() : Promise.reject(new Error('Receipt failed'));
      });

      const marking = markRoomAndThreadsAsRead(mx as never, ROOM_ID, false);
      expect(seen()).toEqual([true, true, true]);
      await marking;

      expect(seen()).toEqual([!success, !success, true]);
    }
  );

  it('prunes seen roots to the fetched target, not the newer receipt echo', async () => {
    const target = makeMessageEvent('$fetched', 2);
    const newerRoot = makeMessageEvent('$newer', 3);
    rememberSeenThreadRoot(USER_ID, ROOM_ID, target, 0);
    rememberSeenThreadRoot(USER_ID, ROOM_ID, newerRoot, 0);
    onTestFinished(() => clearSeenThreadRoots(USER_ID));
    // The server target isn't loaded into the live timeline or findEventById.
    const room = { ...makeRoom([]), getReadReceiptForUserId: vi.fn() };
    const mx = {
      ...makeClient(room),
      createMessagesRequest: vi.fn().mockResolvedValue({ chunk: [target.event] }),
    };
    mx.sendReadReceipt.mockImplementation(() => {
      room.getReadReceiptForUserId.mockReturnValue({ eventId: target.getId(), data: { ts: 4 } });
      return Promise.resolve();
    });

    await markRoomAndThreadsAsRead(mx as never, ROOM_ID, false);

    expect(mx.sendReadReceipt).toHaveBeenCalledExactlyOnceWith(target, ReceiptType.Read, true);
    expect(isSeenThreadRoot(USER_ID, ROOM_ID, target.getId())).toBe(false);
    expect(isSeenThreadRoot(USER_ID, ROOM_ID, newerRoot.getId())).toBe(true);
  });

  it('prefers the known thread tail over an equal-timestamp main event', async () => {
    const reply = makeThreadReplyEvent('$reply', 3);
    const room = {
      ...makeRoom([makeMessageEvent('$main', 3)]),
      getThreads: vi.fn(() => [{ id: THREAD_ID, events: [], replyToEvent: reply }]),
    };
    const mx = makeClient(room);

    await markRoomAndThreadsAsRead(mx as never, ROOM_ID, false);

    expect(mx.sendReadReceipt).toHaveBeenCalledWith(reply, ReceiptType.Read, true);
  });

  it('marks known threads even when the main timeline is empty', async () => {
    const reply = makeThreadReplyEvent('$reply', 2);
    const room = {
      ...makeRoom([]),
      getThreads: vi.fn(() => [{ id: THREAD_ID, events: [reply] }]),
    };
    const mx = makeClient(room);

    await markRoomAndThreadsAsRead(mx as never, ROOM_ID, false);

    expect(mx.sendReadReceipt).toHaveBeenCalledWith(reply, ReceiptType.Read, true);
  });

  it('skips a pending summary reply and marks the latest confirmed reply', async () => {
    const confirmed = makeThreadReplyEvent('$confirmed', 3);
    const pending = makeThreadReplyEvent('~pending', 4);
    pending.setStatus(EventStatus.SENDING);
    const room = {
      ...makeRoom([makeMessageEvent('$main', 1)]),
      getThreads: vi.fn(() => [
        {
          id: THREAD_ID,
          events: [confirmed, pending],
          replyToEvent: pending,
        },
      ]),
    };
    const mx = makeClient(room);

    await markRoomAndThreadsAsRead(mx as never, ROOM_ID, false);

    expect(mx.sendReadReceipt).toHaveBeenCalledWith(confirmed, ReceiptType.Read, true);
  });

  it.each([false, true])(
    'includes newer summary-only thread replies (private: %s)',
    async (privateReceipt) => {
      const latestReply = makeThreadReplyEvent('$summary-reply', 3);
      const room = {
        ...makeRoom([makeMessageEvent('$main', 2)]),
        getThreads: vi.fn(() => [
          {
            id: THREAD_ID,
            events: [makeMessageEvent(THREAD_ID)],
            replyToEvent: latestReply,
          },
        ]),
      };
      const mx = makeClient(room);

      await markRoomAndThreadsAsRead(mx as never, ROOM_ID, privateReceipt);

      expect(mx.sendReadReceipt).toHaveBeenCalledWith(
        latestReply,
        privateReceipt ? ReceiptType.ReadPrivate : ReceiptType.Read,
        true
      );
    }
  );

  it('still sends an explicit unthreaded receipt when only older thread unread remains', async () => {
    const olderThreadReply = makeThreadReplyEvent('$thread-reply', 1);
    const newestMainEvent = makeMessageEvent('$main', 2);
    const room = makeRoom([olderThreadReply, newestMainEvent]);
    room.getEventReadUpTo.mockReturnValue(newestMainEvent.getId());
    const mx = makeClient(room);

    await markRoomAndThreadsAsRead(mx as never, ROOM_ID, true);

    expect(mx.sendReadReceipt).toHaveBeenCalledWith(newestMainEvent, ReceiptType.ReadPrivate, true);
    expect(mx.sendReceipt).not.toHaveBeenCalled();
  });
});
