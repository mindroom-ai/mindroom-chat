import { EventType, MatrixEvent, RelationType } from 'matrix-js-sdk';
import { MAIN_ROOM_TIMELINE } from 'matrix-js-sdk/lib/@types/read_receipts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SUPPRESS_PUSH_KEY } from '../protocol/aiRun';
import { SILENT_SCHEDULE_RUN_EVENT_TYPE } from '../protocol/silentScheduleRun';
import { linkRecordContent, MINDROOM_THREAD_LINK } from '../protocol/threadLinks';
import { clearSeenThreadRoots, rememberSeenThreadRoot } from '../seenThreadRoots';
import { computeUnreadInfo, getRoomUnreadAction } from './roomToUnread';

const ROOM_ID = '!room:example.org';
const THREAD_ID = '$thread-root';
const USER_ID = '@alice:example.org';

afterEach(() => clearSeenThreadRoots(USER_ID));

const makeMessageEvent = (eventId: string, sender = '@bob:example.org', ts = 1) =>
  new MatrixEvent({
    content: {
      body: eventId,
      msgtype: 'm.text',
    },
    event_id: eventId,
    origin_server_ts: ts,
    room_id: ROOM_ID,
    sender,
    type: 'm.room.message',
  });

const makeThreadReplyEvent = (eventId: string) =>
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
    origin_server_ts: 1,
    room_id: ROOM_ID,
    sender: '@bob:example.org',
    type: 'm.room.message',
  });

const makeRoom = ({
  answeredRoots = [],
  events,
  highlight = 0,
  knownEvents = [],
  membership = 'join',
  roomHighlight = highlight,
  readUpToEventId = null,
  threadHighlight = 0,
  threadRoots = [],
  total = 0,
  roomTotal = total,
  threadTotal = 0,
}: {
  /** Roots the user replied to in their threads. */
  answeredRoots?: string[];
  events: MatrixEvent[];
  highlight?: number;
  knownEvents?: MatrixEvent[];
  membership?: string;
  roomHighlight?: number;
  readUpToEventId?: string | null;
  threadHighlight?: number;
  threadRoots?: MatrixEvent[];
  total?: number;
  roomTotal?: number;
  threadTotal?: number;
}) =>
  ({
    findEventById: vi.fn((id: string) => knownEvents.find((event) => event.getId() === id)),
    roomId: ROOM_ID,
    getEventReadUpTo: vi.fn(() => readUpToEventId),
    getLiveTimeline: vi.fn(() => ({
      getEvents: () => events,
    })),
    getMyMembership: vi.fn(() => membership),
    getThread: vi.fn((rootId: string) =>
      answeredRoots.includes(rootId) ? { hasCurrentUserParticipated: true } : null
    ),
    getThreads: () => threadRoots.map((rootEvent) => ({ rootEvent })),
    getUnreadNotificationCount: vi.fn((type: string) => {
      if (type === 'highlight') return highlight;
      return total;
    }),
    getRoomUnreadNotificationCount: vi.fn((type: string) => {
      if (type === 'highlight') return roomHighlight;
      return roomTotal;
    }),
    getThreadUnreadNotificationCount: vi.fn((threadId: string, type: string) => {
      if (threadId !== THREAD_ID) return 0;
      if (type === 'highlight') return threadHighlight;
      return threadTotal;
    }),
    isSpaceRoom: vi.fn(() => false),
  }) as const;

const makeClient = () =>
  ({
    getAccountData: vi.fn(() => undefined),
    getPushActionsForEvent: vi.fn(() => ({ notify: true, tweaks: { highlight: false } })),
    getRoomPushRule: vi.fn(() => undefined),
    getUserId: vi.fn(() => USER_ID),
  }) as const;

describe('getRoomUnreadAction', () => {
  it('keeps a room unread entry when aggregate unread counts remain', () => {
    const room = makeRoom({
      events: [makeMessageEvent('$main')],
      readUpToEventId: '$main',
      total: 2,
    });

    expect(getRoomUnreadAction(makeClient() as never, room as never)).toEqual({
      type: 'PUT',
      unreadInfo: {
        roomId: ROOM_ID,
        highlight: 0,
        total: 2,
      },
    });
  });

  it('preserves a highlight-only thread notification when the main timeline is read', () => {
    const room = makeRoom({
      events: [makeMessageEvent('$main')],
      readUpToEventId: '$main',
      highlight: 1,
      roomHighlight: 0,
      threadHighlight: 1,
    });
    expect(getRoomUnreadAction(makeClient() as never, room as never)).toEqual({
      type: 'PUT',
      unreadInfo: { roomId: ROOM_ID, total: 0, highlight: 1 },
    });
  });

  it('deletes a room unread entry once the room is fully read', () => {
    const latestEvent = makeMessageEvent('$main');
    const room = makeRoom({
      events: [latestEvent],
      readUpToEventId: latestEvent.getId(),
    });

    expect(getRoomUnreadAction(makeClient() as never, room as never)).toEqual({
      type: 'DELETE',
      roomId: ROOM_ID,
    });
  });

  it('preserves non-notifying unread markers when counts are still zero', () => {
    const room = makeRoom({
      events: [makeMessageEvent('$main')],
    });

    expect(getRoomUnreadAction(makeClient() as never, room as never)).toEqual({
      type: 'PUT',
      unreadInfo: {
        roomId: ROOM_ID,
        highlight: 0,
        total: 0,
      },
    });
  });

  it('drops zero-count thread-only activity after a thread receipt clears that thread', () => {
    const room = makeRoom({
      events: [makeThreadReplyEvent('$thread-reply')],
    });

    expect(getRoomUnreadAction(makeClient() as never, room as never)).toEqual({
      type: 'DELETE',
      roomId: ROOM_ID,
    });
  });

  it.each([0, 1])(
    'drops an ignored root and its thread with %i main notifications',
    (roomTotal) => {
      const room = makeRoom({
        events: [makeMessageEvent(THREAD_ID)],
        total: roomTotal + 2,
        roomTotal,
        threadTotal: 2,
        threadHighlight: 1,
        highlight: 1,
        roomHighlight: 0,
      });
      expect(
        getRoomUnreadAction(makeClient() as never, room as never, new Set([THREAD_ID]))
      ).toEqual({
        type: 'DELETE',
        roomId: ROOM_ID,
      });
    }
  );

  it.each([
    { source: 'unloaded', keepsCount: true },
    { source: 'thread list', keepsCount: false },
    { source: 'event lookup', keepsCount: false },
  ])('reconciles an off-window ignored root ($source)', ({ source, keepsCount }) => {
    const root = makeMessageEvent(THREAD_ID);
    const room = makeRoom({
      events: [],
      threadRoots: source === 'thread list' ? [root] : [],
      knownEvents: source === 'event lookup' ? [root] : [],
      total: 1,
    });

    const ignored = new Set([THREAD_ID]);
    expect(getRoomUnreadAction(makeClient() as never, room as never, ignored)).toEqual(
      keepsCount
        ? { type: 'PUT', unreadInfo: { roomId: ROOM_ID, total: 1, highlight: 0 } }
        : { type: 'DELETE', roomId: ROOM_ID }
    );
  });

  it.each([1, 2])('preserves an off-window unread root alongside an ignored root (%i)', (total) => {
    const room = makeRoom({
      events: [],
      threadRoots: [makeMessageEvent(THREAD_ID), makeMessageEvent('$unread')],
      total,
      highlight: 1,
    });
    const mx = makeClient();
    mx.getPushActionsForEvent.mockReturnValue({ notify: true, tweaks: { highlight: true } });

    const ignored = new Set([THREAD_ID]);
    expect(getRoomUnreadAction(mx as never, room as never, ignored)).toEqual({
      type: 'PUT',
      unreadInfo: { roomId: ROOM_ID, total: 1, highlight: 1 },
    });
  });

  it('only counts a root once across the live timeline and thread list', () => {
    const root = makeMessageEvent(THREAD_ID);
    const room = makeRoom({ events: [root], threadRoots: [root], knownEvents: [root], total: 2 });

    const ignored = new Set([THREAD_ID]);
    expect(getRoomUnreadAction(makeClient() as never, room as never, ignored)).toEqual({
      type: 'PUT',
      unreadInfo: { roomId: ROOM_ID, total: 1, highlight: 0 },
    });
  });

  it('does not let an own redaction hide an older ignored notification from the recount', () => {
    const redaction = new MatrixEvent({
      ...makeMessageEvent('$redaction', USER_ID, 2).event,
      type: EventType.RoomRedaction,
      redacts: '$other',
      content: {},
    });
    const room = makeRoom({ events: [makeMessageEvent(THREAD_ID), redaction], total: 1 });
    const ignored = new Set([THREAD_ID]);

    expect(getRoomUnreadAction(makeClient() as never, room as never, ignored)).toEqual({
      type: 'DELETE',
      roomId: ROOM_ID,
    });
  });

  it('preserves an unloaded notification when the ignored root predates an own cached root', () => {
    const room = makeRoom({
      events: [],
      threadRoots: [makeMessageEvent(THREAD_ID), makeMessageEvent('$own', USER_ID, 2)],
      total: 1,
    });
    const ignored = new Set([THREAD_ID]);

    expect(getRoomUnreadAction(makeClient() as never, room as never, ignored)).toEqual({
      type: 'PUT',
      unreadInfo: { roomId: ROOM_ID, total: 1, highlight: 0 },
    });
  });

  it('does not look outside the live timeline after reaching the read marker', () => {
    const room = makeRoom({
      events: [makeMessageEvent('$read')],
      readUpToEventId: '$read',
      threadRoots: [makeMessageEvent(THREAD_ID)],
      total: 1,
    });

    const ignored = new Set([THREAD_ID]);
    expect(getRoomUnreadAction(makeClient() as never, room as never, ignored)).toEqual({
      type: 'PUT',
      unreadInfo: { roomId: ROOM_ID, total: 1, highlight: 0 },
    });
  });

  it.each([
    { type: SILENT_SCHEDULE_RUN_EVENT_TYPE, keepsCount: false },
    { type: 'm.room.encrypted', keepsCount: true },
  ])(
    'reconciles a notifying reference of type $type (keeps count: $keepsCount)',
    ({ type, keepsCount }) => {
      const event = new MatrixEvent({
        ...makeMessageEvent('$hidden').event,
        type,
        content: { 'm.relates_to': { rel_type: RelationType.Reference, event_id: '$target' } },
      });
      const room = makeRoom({ events: [event], total: 1 });
      expect(getRoomUnreadAction(makeClient() as never, room as never)).toEqual(
        keepsCount
          ? { type: 'PUT', unreadInfo: { roomId: ROOM_ID, total: 1, highlight: 0 } }
          : { type: 'DELETE', roomId: ROOM_ID }
      );
    }
  );
});

// A thread receipt reads only its thread on the server, so a root opened on this device stays in
// the main-timeline count, though the client counts it as read (seen thread roots).
describe('getRoomUnreadAction for roots opened on this device', () => {
  const seen = (...ids: string[]) =>
    ids.forEach((id) => rememberSeenThreadRoot(USER_ID, ROOM_ID, makeMessageEvent(id), 0));

  it('leaves the room read when the main count is a root opened on this device', () => {
    seen('$root');
    const room = makeRoom({ events: [makeMessageEvent('$root')], total: 1 });

    expect(getRoomUnreadAction(makeClient() as never, room as never)).toEqual({
      type: 'DELETE',
      roomId: ROOM_ID,
    });
  });

  it('suppresses a seen root loaded only in the thread list', () => {
    seen(THREAD_ID);
    const room = makeRoom({ events: [], threadRoots: [makeMessageEvent(THREAD_ID)], total: 1 });

    expect(getRoomUnreadAction(makeClient() as never, room as never)).toEqual({
      type: 'DELETE',
      roomId: ROOM_ID,
    });
  });

  it.each([true, false])('reconciles an off-window seen standalone root (loaded: %s)', (loaded) => {
    seen(THREAD_ID);
    const room = makeRoom({
      events: [],
      knownEvents: loaded ? [makeMessageEvent(THREAD_ID)] : [],
      total: 1,
    });

    expect(getRoomUnreadAction(makeClient() as never, room as never)).toEqual(
      loaded
        ? { type: 'DELETE', roomId: ROOM_ID }
        : { type: 'PUT', unreadInfo: { roomId: ROOM_ID, total: 1, highlight: 0 } }
    );
  });

  it('keeps the thread counts when the main count is a root opened on this device', () => {
    seen('$root');
    const room = makeRoom({
      events: [makeMessageEvent('$root')],
      highlight: 1,
      roomHighlight: 1,
      roomTotal: 1,
      total: 3,
      threadTotal: 2,
    });

    const mx = makeClient();
    mx.getPushActionsForEvent.mockReturnValue({ notify: true, tweaks: { highlight: true } });
    expect(getRoomUnreadAction(mx as never, room as never)).toEqual({
      type: 'PUT',
      unreadInfo: { roomId: ROOM_ID, highlight: 0, total: 2 },
    });
  });

  it('subtracts only the loaded opened roots from a larger main count', () => {
    seen('$root', '$not-loaded');
    const room = makeRoom({ events: [makeMessageEvent('$root')], total: 2 });

    const ignored = new Set(['$ignored-not-loaded']);
    expect(getRoomUnreadAction(makeClient() as never, room as never, ignored)).toEqual({
      type: 'PUT',
      unreadInfo: { roomId: ROOM_ID, highlight: 0, total: 1 },
    });
  });

  it.each([1, 2])('protects an older unread notification and highlight (total: %i)', (total) => {
    seen('$opened');
    const room = makeRoom({
      events: [makeMessageEvent('$unread'), makeMessageEvent('$opened')],
      total,
      highlight: 1,
    });
    const mx = makeClient();
    mx.getPushActionsForEvent.mockReturnValue({ notify: true, tweaks: { highlight: true } });
    expect(getRoomUnreadAction(mx as never, room as never)).toEqual({
      type: 'PUT',
      unreadInfo: { roomId: ROOM_ID, highlight: 1, total: 1 },
    });
  });

  it('preserves the badge and highlight for an RTC ring with a membership reference', () => {
    const callRing = new MatrixEvent({
      event_id: '$ring',
      type: 'org.matrix.msc4075.rtc.notification',
      sender: '@bob:example.org',
      origin_server_ts: 1,
      room_id: ROOM_ID,
      content: {
        'm.relates_to': { rel_type: RelationType.Reference, event_id: '$call-membership' },
        notification_type: 'ring',
        lifetime: 30_000,
        'm.call.intent': 'audio',
      },
    });
    const room = makeRoom({ events: [callRing], total: 1, highlight: 1 });
    const mx = makeClient();
    mx.getPushActionsForEvent.mockReturnValue({ notify: true, tweaks: { highlight: true } });

    expect(getRoomUnreadAction(mx as never, room as never)).toEqual({
      type: 'PUT',
      unreadInfo: { roomId: ROOM_ID, highlight: 1, total: 1 },
    });
  });

  it('still suppresses a seen root when a newer hidden reference does not notify', () => {
    seen('$root');
    const sharedState = new MatrixEvent({
      event_id: '$canvas-state',
      type: 'io.mindroom.canvas_state',
      sender: '@bob:example.org',
      origin_server_ts: 2,
      room_id: ROOM_ID,
      content: {
        version: 1,
        'm.relates_to': { rel_type: RelationType.Reference, event_id: '$canvas' },
      },
    });
    const room = makeRoom({ events: [makeMessageEvent('$root'), sharedState], total: 1 });
    const mx = makeClient();
    mx.getPushActionsForEvent.mockReturnValueOnce({ notify: false, tweaks: { highlight: false } });

    expect(getRoomUnreadAction(mx as never, room as never)).toEqual({
      type: 'DELETE',
      roomId: ROOM_ID,
    });
  });

  it.each([
    { sender: USER_ID, op: 'link', encrypted: false },
    { sender: USER_ID, op: 'unlink', encrypted: true },
    { sender: '@bob:example.org', op: 'link', encrypted: false },
    { sender: '@bob:example.org', op: 'unlink', encrypted: true },
  ] as const)(
    'keeps a seen root read after a $op from $sender (encrypted: $encrypted)',
    ({ sender, op, encrypted }) => {
      seen('$root');
      const content = linkRecordContent({ id: 'a'.repeat(64), threadId: '$root', op });
      const marker = new MatrixEvent({
        ...makeMessageEvent('$marker', sender, 2).event,
        type: encrypted ? EventType.RoomMessageEncrypted : MINDROOM_THREAD_LINK,
        content: encrypted
          ? {
              ciphertext: 'cipher',
              'm.relates_to': content['m.relates_to'],
              [SUPPRESS_PUSH_KEY]: true,
            }
          : content,
      });
      // The count is from the seen root, not the silent marker, even with All Messages enabled.
      const room = makeRoom({ events: [makeMessageEvent('$root'), marker], total: 1 });
      expect(getRoomUnreadAction(makeClient() as never, room as never)).toEqual({
        type: 'DELETE',
        roomId: ROOM_ID,
      });
    }
  );

  it('stops looking for suppressed events once loaded unread covers both counts', () => {
    const room = makeRoom({
      events: [makeMessageEvent('$opened'), makeMessageEvent('$mention'), makeMessageEvent('$new')],
      total: 1,
      highlight: 1,
    });
    seen('$opened');
    const mx = makeClient();
    mx.getPushActionsForEvent
      .mockReturnValueOnce({ notify: true, tweaks: { highlight: false } })
      .mockReturnValueOnce({ notify: true, tweaks: { highlight: true } });

    expect(getRoomUnreadAction(mx as never, room as never)).toEqual({
      type: 'PUT',
      unreadInfo: { roomId: ROOM_ID, total: 1, highlight: 1 },
    });
    expect(mx.getPushActionsForEvent).toHaveBeenCalledTimes(2);
  });

  // A reply of the user's reads only its thread on the server (mindroom-tuwunel #139), which keeps
  // counting the root, and so does the room list.
  it('keeps the main count for a root the user answered in its thread', () => {
    const room = makeRoom({
      answeredRoots: ['$root'],
      events: [makeMessageEvent('$root')],
      total: 1,
    });

    expect(getRoomUnreadAction(makeClient() as never, room as never)).toEqual({
      type: 'PUT',
      unreadInfo: { roomId: ROOM_ID, highlight: 0, total: 1 },
    });
  });
});

describe('computeUnreadInfo', () => {
  it('clears all unread counts for an explicit unthreaded receipt', () => {
    const room = makeRoom({
      events: [makeMessageEvent('$main')],
      total: 5,
      highlight: 1,
    });

    expect(
      computeUnreadInfo(room as never, [
        {
          unthreaded: true,
        },
      ])
    ).toEqual({
      roomId: ROOM_ID,
      highlight: 0,
      total: 0,
    });
  });

  it('subtracts only the main-timeline counts for a threaded main receipt', () => {
    const room = makeRoom({
      events: [makeMessageEvent('$main')],
      highlight: 1,
      roomHighlight: 1,
      roomTotal: 3,
      total: 5,
      threadTotal: 2,
    });

    expect(
      computeUnreadInfo(room as never, [
        {
          threadId: MAIN_ROOM_TIMELINE,
          unthreaded: false,
        },
      ])
    ).toEqual({
      roomId: ROOM_ID,
      highlight: 0,
      total: 2,
    });
  });

  it('subtracts only the acknowledged thread counts for a thread receipt', () => {
    const room = makeRoom({
      events: [makeThreadReplyEvent('$thread-reply')],
      threadHighlight: 1,
      threadTotal: 4,
      total: 6,
    });

    expect(
      computeUnreadInfo(room as never, [
        {
          threadId: THREAD_ID,
          unthreaded: false,
        },
      ])
    ).toEqual({
      roomId: ROOM_ID,
      highlight: 0,
      total: 2,
    });
  });
});
