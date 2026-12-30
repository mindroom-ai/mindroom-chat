import {
  createClient,
  Direction,
  EventStatus,
  MatrixEvent,
  RelationType,
  ReceiptType,
  RoomEvent,
} from 'matrix-js-sdk';
import { MAIN_ROOM_TIMELINE } from 'matrix-js-sdk/lib/@types/read_receipts';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { markClientDeactivated } from '../matrix/client/closeClient';
import { linkRecordContent, MINDROOM_THREAD_LINK } from '../matrix/protocol/threadLinks';
import { exactThreadReceiptState, keepUnthreadedReceiptEvents } from '../matrix/receiptReadTs';
import { clearThreadReceiptTargets } from '../matrix/threadReceiptTargets';
import {
  clearSeenThreadRoots,
  isSeenThreadRoot,
  rememberSeenThreadRoot,
} from '../matrix/seenThreadRoots';
import * as roomUnread from '../matrix/state/roomToUnread';
import { deferred } from '../threads/open/test-utils/deferred';
import {
  markMainTimelineAsRead,
  markRoomAndThreadsAsRead,
  markThreadAsRead,
  markThreadFinishAsRead,
} from './readReceipts';

const ROOM_ID = '!room:example.org';
const USER_ID = '@alice:example.org';

const THREAD_ID = '$thread-root';

afterEach(() => clearThreadReceiptTargets(USER_ID));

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
  addLocalEchoReceipt: vi.fn(),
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
  getUserId: vi.fn((): string | null => USER_ID),
  isGuest: vi.fn(() => false),
  http: { authedRequest: vi.fn().mockResolvedValue({}) },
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

    expect(mx.http.authedRequest).toHaveBeenCalledExactlyOnceWith(
      'POST',
      `/rooms/${encodeURIComponent(ROOM_ID)}/receipt/m.read/%24main`,
      undefined,
      { thread_id: MAIN_ROOM_TIMELINE }
    );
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

    expect(mx.http.authedRequest).toHaveBeenCalledExactlyOnceWith(
      'POST',
      `/rooms/${encodeURIComponent(ROOM_ID)}/receipt/m.read/%24gap-3`,
      undefined,
      { thread_id: MAIN_ROOM_TIMELINE }
    );
  });

  it('shares a main receipt still in flight for the same target', async () => {
    const room = makeRoom([makeMessageEvent('$main')]);
    const mx = makeClient(room);
    const post = deferred<object>();
    mx.http.authedRequest.mockReturnValueOnce(post.promise);
    const first = markMainTimelineAsRead(mx as never, ROOM_ID, false);
    await vi.waitFor(() => expect(mx.http.authedRequest).toHaveBeenCalledTimes(1));
    const second = markMainTimelineAsRead(mx as never, ROOM_ID, false);
    // Wait for the second batch to choose the target while the first POST is still pending.
    await vi.waitFor(() => expect(room.getLiveTimeline).toHaveBeenCalledTimes(2));
    post.resolve({});
    await Promise.all([first, second]);

    expect(mx.http.authedRequest).toHaveBeenCalledTimes(1);
    expect(room.addLocalEchoReceipt).toHaveBeenCalledTimes(1);
  });

  it('sends no receipt on an event before the reader’s receipt', async () => {
    // The newest event outside threads comes before the event the reader's receipt is on.
    const room = makeRoom([makeMessageEvent('$main', 1), makeThreadReplyEvent('$reply', 2)]);
    room.getEventReadUpTo.mockReturnValue('$reply');
    const mx = makeClient(room);
    await markMainTimelineAsRead(mx as never, ROOM_ID, false);

    expect(mx.http.authedRequest).not.toHaveBeenCalled();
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
    expect(mx.http.authedRequest).not.toHaveBeenCalled();

    // A message sent after that receipt is read.
    const later = makeMessageEvent('$later', 12);
    room.getLiveTimeline.mockReturnValue({ getEvents: () => [later] });
    await markMainTimelineAsRead(mx as never, ROOM_ID, false);
    expect(mx.http.authedRequest).toHaveBeenCalledExactlyOnceWith(
      'POST',
      `/rooms/${encodeURIComponent(ROOM_ID)}/receipt/m.read/%24later`,
      undefined,
      { thread_id: MAIN_ROOM_TIMELINE }
    );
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
      room: makeRoom([]),
      roomId: ROOM_ID,
      id: THREAD_ID,
      events: [reply, later],
      getReadReceiptForUserId: vi.fn<() => { eventId: string; data: { thread_id: string } }>(
        () => ({ eventId: '$reply', data: { thread_id: THREAD_ID } })
      ),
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

    thread.getReadReceiptForUserId.mockReturnValue({
      eventId: '$later',
      data: { thread_id: THREAD_ID },
    });
    await markThreadFinishAsRead(mx as never, thread as never, finish, true);
    expect(mx.sendReceipt).toHaveBeenCalledTimes(1);
  });
});

describe('markThreadAsRead', () => {
  it('does not look up a thread to read without a user', async () => {
    const mx = makeClient(makeRoom([]));
    mx.getUserId.mockReturnValue(null);

    await markThreadAsRead(mx as never, ROOM_ID, THREAD_ID, false);

    expect(mx.getRoom).not.toHaveBeenCalled();
    expect(mx.fetchRelations).not.toHaveBeenCalled();
    expect(mx.sendReceipt).not.toHaveBeenCalled();
  });

  it('sends a receipt on a loaded reply despite a later unresolved room receipt time', async () => {
    const reply = makeThreadReplyEvent('$reply', 2000);
    const room = makeRoom([]);
    const thread = { room, id: THREAD_ID, events: [reply], replyToEvent: reply };
    room.getThread.mockReturnValue(thread as never);
    const mx = createClient({ baseUrl: 'https://example.org', userId: USER_ID });
    vi.spyOn(mx, 'getRoom').mockReturnValue(room as never);
    const sendReceipt = vi.spyOn(mx, 'sendReceipt').mockResolvedValue({});
    onTestFinished(keepUnthreadedReceiptEvents(mx));
    mx.emit(
      RoomEvent.Receipt,
      new MatrixEvent({
        type: 'm.receipt',
        content: { $unloaded: { [ReceiptType.Read]: { [USER_ID]: { ts: 3000 } } } },
      }),
      room as never
    );
    expect(exactThreadReceiptState(room as never, USER_ID, THREAD_ID).readUpToTs).toBe(3000);

    await markThreadAsRead(mx, ROOM_ID, THREAD_ID, false);

    expect(sendReceipt).toHaveBeenCalledExactlyOnceWith(reply, ReceiptType.Read, {
      thread_id: THREAD_ID,
    });
  });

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

  it.each([false, true])(
    'uses timeline order for skewed reply timestamps (tail read: %s)',
    async (tailRead) => {
      const previous = makeThreadReplyEvent('$previous', 10);
      const latest = makeThreadReplyEvent('$latest', 5);
      const room = makeRoom([]);
      const thread = {
        room,
        id: THREAD_ID,
        events: [previous, latest],
        getReadReceiptForUserId: () => ({
          eventId: (tailRead ? latest : previous).getId(),
          data: { thread_id: THREAD_ID },
        }),
      };
      const mx = makeClient({ ...room, getThread: () => thread });

      await markThreadAsRead(mx as never, ROOM_ID, THREAD_ID, false, undefined, [
        tailRead ? previous : latest,
      ]);

      if (tailRead) expect(mx.sendReceipt).not.toHaveBeenCalled();
      else
        expect(mx.sendReceipt).toHaveBeenCalledExactlyOnceWith(latest, ReceiptType.Read, {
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

  it('keeps the SDK tail over a detached reply with the same timestamp', async () => {
    const bundled = makeThreadReplyEvent('$preview', 3);
    const sdkTail = makeThreadReplyEvent('$loaded', 3);
    const root = makeMessageEvent(THREAD_ID);
    root.event.sender = USER_ID;
    root.setUnsigned({
      'm.relations': { 'm.thread': { 'io.mindroom.latest_reply': bundled.event } },
    });
    const room = makeRoom([]);
    room.findEventById.mockImplementation((id) => (id === THREAD_ID ? root : undefined));
    room.getThread.mockReturnValue({
      room,
      id: THREAD_ID,
      events: [sdkTail],
      findEventById: vi.fn(),
    } as never);
    const mx = makeClient(room);

    await markThreadAsRead(mx as never, ROOM_ID, THREAD_ID, false);

    expect(mx.sendReceipt).toHaveBeenCalledExactlyOnceWith(sdkTail, ReceiptType.Read, {
      thread_id: THREAD_ID,
    });
  });

  it('proves the selected bundled finish on sync acknowledgement when its reply is not loaded', async () => {
    const bundled = makeThreadReplyEvent('$preview', 2);
    const finish = new MatrixEvent({
      ...makeMessageEvent('$finish-preview', 4).event,
      content: {
        'm.relates_to': { rel_type: RelationType.Replace, event_id: '$preview' },
        'm.new_content': {
          msgtype: 'm.text',
          body: 'Done',
          'io.mindroom.stream_status': 'completed',
        },
      },
    });
    bundled.setUnsigned({ 'm.relations': { 'm.replace': finish.event } });
    const root = makeMessageEvent(THREAD_ID);
    root.event.sender = USER_ID;
    root.setUnsigned({
      'm.relations': { 'm.thread': { 'io.mindroom.latest_reply': bundled.event } },
    });
    const room = { ...makeRoom([]), myUserId: USER_ID };
    const sdkTail = makeThreadReplyEvent('$loaded', 3);
    const thread = { room, id: THREAD_ID, events: [sdkTail], findEventById: vi.fn() };
    room.findEventById.mockImplementation((id) => (id === THREAD_ID ? root : undefined));
    room.getThread.mockReturnValue(thread as never);
    const mx = createClient({ baseUrl: 'https://example.org', userId: USER_ID });
    vi.spyOn(mx, 'getRoom').mockReturnValue(room as never);
    const sendReceipt = vi.spyOn(mx, 'sendReceipt').mockResolvedValue({});
    onTestFinished(keepUnthreadedReceiptEvents(mx));

    await markThreadAsRead(mx, ROOM_ID, THREAD_ID, false);

    expect(sendReceipt).toHaveBeenCalledExactlyOnceWith(expect.any(MatrixEvent), ReceiptType.Read, {
      thread_id: THREAD_ID,
    });
    expect(sendReceipt.mock.calls[0]?.[0].getId()).toBe('$finish-preview');
    const content = {
      '$finish-preview': { [ReceiptType.Read]: { [USER_ID]: { thread_id: THREAD_ID, ts: 50 } } },
    };
    mx.emit(RoomEvent.Receipt, new MatrixEvent({ type: 'm.receipt', content }), room as never);
    expect(exactThreadReceiptState(room as never, USER_ID, THREAD_ID).readUpToTs).toBe(4);
  });

  it.each(['account', 'room'])('drops a pending thread tail after %s replacement', async (kind) => {
    const reply = makeThreadReplyEvent('$remote-reply');
    const mx = makeClient(makeRoom([]));
    const tail = deferred<{ chunk: (typeof reply.event)[] }>();
    mx.fetchRelations.mockReturnValueOnce(tail.promise).mockResolvedValue({ chunk: [] });
    const read = markThreadAsRead(mx as never, ROOM_ID, THREAD_ID, false);
    await vi.waitFor(() => expect(mx.fetchRelations).toHaveBeenCalledTimes(1));

    if (kind === 'account') markClientDeactivated(mx as never);
    else mx.getRoom.mockReturnValue(makeRoom([]));
    tail.resolve({ chunk: [reply.event] });
    await read;

    expect(mx.fetchRelations).toHaveBeenCalledTimes(1);
    expect(mx.sendReceipt).not.toHaveBeenCalled();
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
  it.each([true, false])(
    'looks behind multiple pages of link metadata (cursor advances: %s)',
    async (found) => {
      const local = makeMessageEvent('$main', 1);
      const remote = makeThreadReplyEvent('$remote-reply', 2);
      const marker = new MatrixEvent({
        ...makeMessageEvent('$link', 3).event,
        type: MINDROOM_THREAD_LINK,
        content: linkRecordContent({
          op: 'link',
          id: 'a'.repeat(64),
          threadId: THREAD_ID,
          peerRoomId: '!peer:example.org',
          peerThreadId: '$peer',
        }),
      });
      const quietPage = Array.from({ length: 30 }, (_, i) => ({
        ...marker.event,
        event_id: `$older-marker-${i}`,
      }));
      const room = { ...makeRoom([local]), hasThreadUnreadNotification: () => true };
      const mx = {
        ...makeClient(room),
        createMessagesRequest: vi
          .fn()
          .mockResolvedValueOnce({ chunk: [marker.event], end: 'older' })
          .mockResolvedValueOnce({ chunk: quietPage, end: 'more' })
          .mockResolvedValue({ chunk: found ? [remote.event] : quietPage, end: 'more' }),
      };
      const sendOwnReceipt = vi.spyOn(roomUnread, 'sendOwnReceipt');
      onTestFinished(() => sendOwnReceipt.mockRestore());

      await markRoomAndThreadsAsRead(mx as never, ROOM_ID, false);

      expect(mx.createMessagesRequest.mock.calls).toEqual([
        [ROOM_ID, null, 1, Direction.Backward],
        [ROOM_ID, 'older', 30, Direction.Backward],
        [ROOM_ID, 'more', 30, Direction.Backward],
      ]);
      expect(mx.sendReadReceipt).toHaveBeenCalledExactlyOnceWith(
        found ? remote : local,
        ReceiptType.Read,
        true
      );
      expect(sendOwnReceipt).toHaveBeenCalledTimes(found ? 1 : 0);
    }
  );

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
