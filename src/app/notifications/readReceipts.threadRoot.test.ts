import {
  createClient,
  Direction,
  EventStatus,
  MatrixEvent,
  NotificationCountType,
  ReceiptType,
  RelationType,
  Room,
} from 'matrix-js-sdk';
import { FeatureSupport, Thread } from 'matrix-js-sdk/lib/models/thread';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getMainTimelineReadTs, isMainTimelineMessageUnread } from '../matrix/mainTimelineRead';
import { markClientDeactivated } from '../matrix/client/closeClient';
import { getThreadRootReadAction, roomHaveUnread } from '../matrix/room';
import {
  clearSeenThreadRoots,
  isSeenThreadRoot,
  rememberSeenThreadRoot,
} from '../matrix/seenThreadRoots';
import { clearThreadReceiptTargets } from '../matrix/threadReceiptTargets';
import { deferred } from '../threads/open/test-utils/deferred';
import { markThreadAsRead } from './readReceipts';

// Reading a thread reads its root, which belongs to the main timeline. A main receipt reads all of
// the main timeline on the server, so it goes out only once nothing else there is unread.
const ROOM_ID = '!thread-root:example.org';
const USER_ID = '@alice:example.org';

const message = (id: string, ts: number, threadId?: string) =>
  new MatrixEvent({
    event_id: id,
    room_id: ROOM_ID,
    sender: '@bob:example.org',
    type: 'm.room.message',
    origin_server_ts: ts,
    content: {
      msgtype: 'm.text',
      body: id,
      ...(threadId
        ? { 'm.relates_to': { rel_type: RelationType.Thread, event_id: threadId } }
        : {}),
    },
  });

/**
 * A room the reader read up to `$older`; then Bob started two threads, each with a reply the
 * thread knows from its root's summary.
 */
const setupRoom = async ({ offWindow = false, unresolvedReceipt = false } = {}) => {
  const mx = createClient({ baseUrl: 'https://example.org', userId: USER_ID });
  vi.spyOn(mx, 'supportsThreads').mockReturnValue(true);
  const room = new Room(ROOM_ID, mx, USER_ID);
  mx.store.storeRoom(room);
  const requests = vi.spyOn(mx.http, 'authedRequest').mockResolvedValue({});
  const timelineSet = room.getUnfilteredTimelineSet();
  const older = message('$older', 1000);
  if (!unresolvedReceipt) timelineSet.addLiveEvent(older, { addToState: false });
  room.addReceipt(
    new MatrixEvent({
      type: 'm.receipt',
      room_id: ROOM_ID,
      content: {
        $older: { [ReceiptType.Read]: { [USER_ID]: { thread_id: 'main', ts: 1500 } } },
        // A thread receipt from before, so the SDK counts later replies as unread.
        $earlier: { [ReceiptType.Read]: { [USER_ID]: { thread_id: '$first', ts: 1500 } } },
      },
    })
  );
  const threads = (offWindow || unresolvedReceipt ? ['$first'] : ['$first', '$second']).map(
    (rootId, index) => {
      const root = message(rootId, 2000 + index * 1000);
      const reply = message(`${rootId}-reply`, 2500 + index * 1000, rootId);
      root.setUnsigned({
        'm.relations': {
          [RelationType.Thread]: {
            count: 1,
            current_user_participated: false,
            latest_event: reply.event,
          },
        },
      });
      if (!offWindow) timelineSet.addLiveEvent(root, { addToState: false });
      return { root, thread: room.createThread(rootId, root, [], false) };
    }
  );
  await vi.waitFor(() => threads.forEach(({ thread }) => expect(thread.replyToEvent).toBeTruthy()));
  if (offWindow) {
    timelineSet.resetLiveTimeline('earlier');
    room.getLiveTimeline().setPaginationToken('earlier', Direction.Backward);
    room.setUnreadNotificationCount(NotificationCountType.Total, 1);
    vi.spyOn(mx, 'getPushActionsForEvent').mockReturnValue({ notify: true, tweaks: {} });
  }
  return { mx, room, requests, roots: threads.map(({ root }) => root) };
};

const receipts = (requests: { mock: { calls: unknown[][] } }) =>
  requests.mock.calls
    .filter(([, path]) => String(path).includes('/receipt/'))
    .map(([, path, , body]) => {
      const [, type, eventId] = /\/receipt\/([^/]+)\/(.+)$/.exec(String(path)) ?? [];
      return { type, eventId: decodeURIComponent(eventId ?? ''), body };
    });

describe('reading the root of an opened thread', () => {
  let previousThreadSupport: FeatureSupport;

  beforeEach(() => {
    previousThreadSupport = Thread.hasServerSideSupport;
    Thread.hasServerSideSupport = FeatureSupport.Stable;
  });

  afterEach(() => {
    Thread.hasServerSideSupport = previousThreadSupport;
    clearSeenThreadRoots(USER_ID);
    clearThreadReceiptTargets(USER_ID);
    vi.restoreAllMocks();
  });

  it.each([false, true])(
    'reads the newest root on this device first, and on the server once the rest is read (private: %s)',
    async (privateReceipt) => {
      const { mx, room, requests, roots } = await setupRoom();
      const [first, second] = roots as [MatrixEvent, MatrixEvent];
      const type = privateReceipt ? ReceiptType.ReadPrivate : ReceiptType.Read;

      // The newest thread first: a main receipt would read the older root too.
      await markThreadAsRead(mx, ROOM_ID, '$second', privateReceipt);
      expect(receipts(requests)).toEqual([
        { type, eventId: '$second-reply', body: { thread_id: '$second' } },
      ]);
      expect(isMainTimelineMessageUnread(room, second, USER_ID)).toBe(false);
      expect(isMainTimelineMessageUnread(room, first, USER_ID)).toBe(true);
      expect(roomHaveUnread(mx, room)).toBe(true);

      // The last unread root: the main receipt goes on the newest main-timeline event.
      requests.mockClear();
      await markThreadAsRead(mx, ROOM_ID, '$first', privateReceipt);
      expect(receipts(requests)).toEqual([
        { type, eventId: '$second', body: { thread_id: 'main' } },
        { type, eventId: '$first-reply', body: { thread_id: '$first' } },
      ]);
      expect(isMainTimelineMessageUnread(room, first, USER_ID)).toBe(false);
      expect(roomHaveUnread(mx, room)).toBe(false);
      expect(isSeenThreadRoot(USER_ID, ROOM_ID, '$second')).toBe(false);

      // Nothing is left to read, so reading again sends nothing.
      requests.mockClear();
      await markThreadAsRead(mx, ROOM_ID, '$second', privateReceipt);
      expect(receipts(requests)).toEqual([]);
    }
  );

  it.each(['only unread root', 'unrelated loaded message', 'seen root below estimate'])(
    'checks main receipt safety while its prior target stays unresolved (%s)',
    async (scenario) => {
      const { mx, room, requests } = await setupRoom({ unresolvedReceipt: true });
      const timeline = room.getLiveTimeline();
      timeline.setPaginationToken('prior-page', Direction.Backward);
      vi.spyOn(mx, 'getPushActionsForEvent').mockReturnValue({ notify: true, tweaks: {} });
      room.setUnreadNotificationCount(
        NotificationCountType.Total,
        scenario === 'seen root below estimate' ? 2 : 1
      );
      if (scenario === 'unrelated loaded message') {
        room
          .getUnfilteredTimelineSet()
          .addEventsToTimeline([message('$unrelated', 1200)], true, false, timeline);
      }
      if (scenario === 'seen root below estimate') {
        rememberSeenThreadRoot(USER_ID, ROOM_ID, message('$seen', 1300), -Infinity);
      }
      expect(room.findEventById('$older')).toBeUndefined();
      expect(getMainTimelineReadTs(room, USER_ID)).toBe(1500);

      await markThreadAsRead(mx, ROOM_ID, '$first', false, undefined, []);

      expect(room.findEventById('$older')).toBeUndefined();
      const canReadMain = scenario === 'only unread root';
      expect(receipts(requests)).toEqual(
        canReadMain
          ? [{ type: ReceiptType.Read, eventId: '$first', body: { thread_id: 'main' } }]
          : []
      );
      expect(isSeenThreadRoot(USER_ID, ROOM_ID, '$first')).toBe(!canReadMain);
      if (scenario === 'seen root below estimate')
        expect(isSeenThreadRoot(USER_ID, ROOM_ID, '$seen')).toBe(true);
    }
  );

  it.each(['matching', 'wrong room', 'wrong id', 'unconfirmed'])(
    'records only a confirmed matching root from the rendered cached thread (%s)',
    async (kind) => {
      const { mx, room, requests, roots } = await setupRoom();
      const cachedRoot = new MatrixEvent({
        ...message(kind === 'wrong id' ? '$another' : '$cached', 4000).event,
        ...(kind === 'wrong room' && { room_id: '!other:example.org' }),
      });
      if (kind === 'unconfirmed') cachedRoot.setStatus(EventStatus.SENDING);
      expect(room.findEventById('$cached')).toBeUndefined();
      expect(room.getThread('$cached')).toBeFalsy();

      // The landed reader passes its complete cached rows before returning to the list.
      await markThreadAsRead(mx, ROOM_ID, '$cached', false, undefined, [cachedRoot]);

      expect(isSeenThreadRoot(USER_ID, ROOM_ID, '$cached')).toBe(kind === 'matching');
      expect(isMainTimelineMessageUnread(room, roots[0]!, USER_ID)).toBe(true);
      expect(room.findEventById('$cached')).toBeUndefined();
      expect(receipts(requests)).toEqual([]);
    }
  );

  it.each([false, true])(
    'reads the off-window root locally when no main target reaches it (older target: %s)',
    async (olderTarget) => {
      const { mx, room, requests, roots } = await setupRoom({ offWindow: true });
      const root = roots[0]!;
      if (olderTarget) {
        const older = new MatrixEvent({
          ...message('$older-state', 1750).event,
          type: 'm.room.topic',
          state_key: '',
          content: { topic: 'Reading group' },
        });
        room.getUnfilteredTimelineSet().addLiveEvent(older, { addToState: false });
      } else {
        expect(room.getLiveTimeline().getEvents()).toEqual([]);
      }
      expect(room.getThread('$first')?.rootEvent).toBe(root);
      expect(getThreadRootReadAction(mx, room, root)).toBe('receipt');

      await markThreadAsRead(mx, ROOM_ID, '$first', false);

      expect(receipts(requests)).toEqual([
        { type: ReceiptType.Read, eventId: '$first-reply', body: { thread_id: '$first' } },
      ]);
      expect(isSeenThreadRoot(USER_ID, ROOM_ID, '$first')).toBe(true);
      expect(isMainTimelineMessageUnread(room, root, USER_ID)).toBe(false);
    }
  );

  it('keeps prior read proof and retries a failed main receipt in the same room', async () => {
    const { mx, room, requests, roots } = await setupRoom();
    const [first] = roots as [MatrixEvent, MatrixEvent];
    await markThreadAsRead(mx, ROOM_ID, '$second', false);
    expect(isSeenThreadRoot(USER_ID, ROOM_ID, '$second')).toBe(true);
    requests.mockClear();
    requests.mockRejectedValueOnce(new Error('Main receipt failed'));

    await markThreadAsRead(mx, ROOM_ID, '$first', false);

    expect(receipts(requests)).toEqual([
      { type: ReceiptType.Read, eventId: '$second', body: { thread_id: 'main' } },
      { type: ReceiptType.Read, eventId: '$first-reply', body: { thread_id: '$first' } },
    ]);
    expect(isSeenThreadRoot(USER_ID, ROOM_ID, '$first')).toBe(false);
    expect(isSeenThreadRoot(USER_ID, ROOM_ID, '$second')).toBe(true);
    expect(room.getEventReadUpTo(USER_ID)).toBe('$older');
    expect(isMainTimelineMessageUnread(room, first, USER_ID)).toBe(true);

    requests.mockClear();
    await markThreadAsRead(mx, ROOM_ID, '$first', false);
    expect(receipts(requests)).toEqual([
      { type: ReceiptType.Read, eventId: '$second', body: { thread_id: 'main' } },
    ]);
    expect(isMainTimelineMessageUnread(room, first, USER_ID)).toBe(false);
    expect(isSeenThreadRoot(USER_ID, ROOM_ID, '$second')).toBe(false);
  });

  it.each(['account', 'room'])(
    'drops an old queued root read after %s replacement',
    async (kind) => {
      const { mx, requests } = await setupRoom();
      await markThreadAsRead(mx, ROOM_ID, '$second', false);
      requests.mockClear();
      const read = markThreadAsRead(mx, ROOM_ID, '$first', false, undefined, []);
      if (kind === 'account') markClientDeactivated(mx);
      else {
        const replacement = new Room(ROOM_ID, mx, USER_ID);
        replacement.getUnfilteredTimelineSet().addLiveEvent(message('$replacement', 4000), {
          addToState: false,
        });
        mx.store.storeRoom(replacement);
      }
      await read;

      expect(receipts(requests)).toEqual([]);
      expect(isSeenThreadRoot(USER_ID, ROOM_ID, '$first')).toBe(false);
      expect(isSeenThreadRoot(USER_ID, ROOM_ID, '$second')).toBe(true);
    }
  );

  it.each(['account', 'room'])(
    'does not publish an acknowledged main receipt after %s replacement',
    async (kind) => {
      const { mx, room, requests } = await setupRoom();
      await markThreadAsRead(mx, ROOM_ID, '$second', false);
      requests.mockClear();
      const post = deferred<object>();
      requests.mockReturnValueOnce(post.promise);
      const read = markThreadAsRead(mx, ROOM_ID, '$first', false);
      await vi.waitFor(() => expect(receipts(requests)).toHaveLength(1));
      if (kind === 'account') markClientDeactivated(mx);
      else mx.store.storeRoom(new Room(ROOM_ID, mx, USER_ID));

      post.resolve({});
      await read;

      expect(receipts(requests)).toEqual([
        { type: ReceiptType.Read, eventId: '$second', body: { thread_id: 'main' } },
      ]);
      expect(room.getEventReadUpTo(USER_ID)).toBe('$older');
      expect(isSeenThreadRoot(USER_ID, ROOM_ID, '$second')).toBe(true);
    }
  );

  it('does not read an unrelated main message that arrives while the root read is queued', async () => {
    const { mx, room, requests } = await setupRoom();
    await markThreadAsRead(mx, ROOM_ID, '$second', false);
    requests.mockClear();

    const read = markThreadAsRead(mx, ROOM_ID, '$first', false);
    const newMessage = message('$unrelated', 4000);
    room.getUnfilteredTimelineSet().addLiveEvent(newMessage, { addToState: false });
    await read;

    expect(receipts(requests)).toEqual([
      { type: ReceiptType.Read, eventId: '$first-reply', body: { thread_id: '$first' } },
    ]);
    expect(isSeenThreadRoot(USER_ID, ROOM_ID, '$first')).toBe(true);
    expect(isMainTimelineMessageUnread(room, newMessage, USER_ID)).toBe(true);
  });

  it('never sends an unthreaded receipt, which would read every thread', async () => {
    const { mx, requests } = await setupRoom();
    await markThreadAsRead(mx, ROOM_ID, '$first', false);
    await markThreadAsRead(mx, ROOM_ID, '$second', false);
    expect(receipts(requests).length).toBeGreaterThan(0);
    receipts(requests).forEach(({ body }) => expect(body).toHaveProperty('thread_id'));
  });
});
