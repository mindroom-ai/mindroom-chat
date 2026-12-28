import { createClient, MatrixEvent, ReceiptType, Room, type IEvent } from 'matrix-js-sdk';
import { Direction } from 'matrix-js-sdk/lib/models/event-timeline';
import { FeatureSupport, Thread } from 'matrix-js-sdk/lib/models/thread';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { getThreadUnread, getUnreadThreadReply } from './roomThreadList';
import { getFinishingEdit } from './streamFinish';
import { createCheckpointRoomReader } from '../../threads/all/allThreadsCheckpointModel';
import { buildCrossRoomThreadIndexEntry } from '../../threads/cross-room/crossRoomThreadIndex';
import { buildThreadRecord } from './threadRecord';

const roomId = '!room:example.org';
const reader = '@reader:example.org';
const writer = '@writer:example.org';
const rootId = '$root';
const message = (id: string, ts: number, sender = writer): IEvent => ({
  event_id: id,
  room_id: roomId,
  sender,
  type: 'm.room.message',
  origin_server_ts: ts,
  unsigned: {},
  content: {
    msgtype: 'm.text',
    body: 'A reply',
    'm.relates_to': { rel_type: 'm.thread', event_id: rootId },
  },
});
const reply = message('$conversation', 200);
const notice = message('$title', 300, '@mindroom_helper:example.org');
const title: IEvent = {
  ...notice,
  content: {
    ...notice.content,
    msgtype: 'm.notice',
    'io.mindroom.thread_summary': { summary: 'A title' },
  },
};
const bundle = { count: 2, latest_event: title, 'io.mindroom.latest_reply': reply };

const fixture = (page = [title, reply], wire = bundle) => {
  const root: IEvent = {
    ...message(rootId, 100, reader),
    content: { msgtype: 'm.text', body: 'A root' },
    unsigned: { 'm.relations': { 'm.thread': wire } },
  };
  const fetchFn = vi.fn(async (input: RequestInfo | URL) =>
    Response.json(
      String(input).includes('/relations/') ? { chunk: page, next_batch: 'older' } : root
    )
  );
  const mx = createClient({
    baseUrl: 'https://example.org',
    userId: reader,
    accessToken: 'token',
    timelineSupport: true,
    fetchFn,
  });
  vi.spyOn(mx, 'supportsThreads').mockReturnValue(true);
  const room = new Room(roomId, mx, reader, { timelineSupport: true });
  mx.store.storeRoom(room);
  room.processListedThreadRoots([mx.getEventMapper()(structuredClone(root))], true, [root]);
  const thread = room.getThread(rootId)!;
  const cardUnread = () =>
    buildThreadRecord({ room, threadRootId: rootId, currentUserId: reader }).status.isUnread;
  return { room, thread, cardUnread, fetchFn };
};

let support: FeatureSupport;
beforeEach(() => {
  support = Thread.hasServerSideSupport;
  Thread.hasServerSideSupport = FeatureSupport.Stable;
});
afterEach(() => {
  Thread.hasServerSideSupport = support;
  vi.restoreAllMocks();
});

const readReply = (room: Room, eventId = reply.event_id) =>
  room.addReceipt(
    new MatrixEvent({
      type: 'm.receipt',
      room_id: roomId,
      content: {
        [eventId]: { [ReceiptType.Read]: { [reader]: { thread_id: rootId, ts: 400 } } },
      },
    })
  );

it.each([false, true])(
  'marks the conversational reply before and after hydration (receipted: %s)',
  async (receipted) => {
    const { room, thread, cardUnread, fetchFn } = fixture();
    if (receipted) {
      // Only the current wire summary proves this detached target, not the merged root.
      thread.rootEvent!.setUnsigned({});
      readReply(room);
    }
    expect(thread.initialEventsFetched).toBe(false);
    expect(thread.replyToEvent?.getId()).toBe(title.event_id);
    expect(thread.findEventById(reply.event_id)).toBeUndefined();
    expect(cardUnread()).toBe(!receipted);
    expect(fetchFn).not.toHaveBeenCalled();

    await thread.initialize();
    expect(thread.initialEventsFetched).toBe(true);
    expect(thread.findEventById(reply.event_id)).toBeDefined();
    expect(cardUnread()).toBe(!receipted);
  }
);

it('does not use the detached reply after the first page takes over', async () => {
  const { thread } = fixture([title]);
  expect(getUnreadThreadReply(thread, reader)?.getId()).toBe(reply.event_id);
  await thread.initialize();
  expect(thread.initialEventsFetched).toBe(true);
  expect(getThreadUnread(thread, reader)).toBe(false);
});

it.each([undefined, 0])('does not use a merged root when the wire count is %s', (count) => {
  const { thread } = fixture();
  thread.setServerThreadSummary(
    count === undefined
      ? {}
      : {
          unsigned: { 'm.relations': { 'm.thread': { ...bundle, count } } },
        }
  );
  expect(getThreadUnread(thread, reader)).toBe(false);
});

it.each([200, 250])('keeps the viewer’s SDK reply at %s ahead of the bundle', (ts) => {
  const { thread } = fixture();
  const own = new MatrixEvent(message('$own', ts, reader));
  thread.addEvent(own, false);
  expect(thread.findEventById('$own')).toBe(own);
  expect(getThreadUnread(thread, reader)).toBe(false);
});

const streamEdit = (id: string, ts: number, status: string) => ({
  ...message(id, ts),
  content: {
    'm.relates_to': { rel_type: 'm.replace', event_id: reply.event_id },
    'm.new_content': { msgtype: 'm.text', body: 'A reply', 'io.mindroom.stream_status': status },
  },
});

it('uses a fresh finish for an SDK reply, but not after a newer revision resumes it', () => {
  const finished = {
    ...reply,
    unsigned: { 'm.relations': { 'm.replace': streamEdit('$finish', 250, 'completed') } },
  };
  const { room, thread } = fixture(undefined, { ...bundle, 'io.mindroom.latest_reply': finished });
  const held = new MatrixEvent(reply);
  thread.addEvent(held, false);
  readReply(room);
  const unread = getUnreadThreadReply(thread, reader)!;
  expect(unread.getId()).toBe(reply.event_id);
  const finish = getFinishingEdit(unread, thread);
  expect(finish?.getId()).toBe('$finish');
  const live = buildCrossRoomThreadIndexEntry({
    room,
    threadRootId: rootId,
    currentUserId: reader,
  });
  expect(createCheckpointRoomReader(room, reader)(undefined, live).next?.fact.unreadReply).toEqual({
    eventId: reply.event_id,
    ts: 250,
  });

  held.makeReplaced(new MatrixEvent(streamEdit('$resumed', 270, 'streaming')));
  expect(getThreadUnread(thread, reader)).toBe(false);
});

it.each(['listed', 'held', 'detached'])('uses a finish from history (%s reply)', async (source) => {
  const listed = source === 'listed' ? reply : message('$older', 150);
  const { room, thread, cardUnread, fetchFn } = fixture(undefined, {
    ...bundle,
    'io.mindroom.latest_reply': listed,
  });
  if (source === 'held') thread.addEvent(new MatrixEvent(reply), false);
  const root = thread.rootEvent!;
  const wire = thread.serverThreadSummary;
  await room.addLiveEvents([root], { addToState: false });
  readReply(room, source === 'detached' ? listed.event_id : reply.event_id);
  expect(cardUnread()).toBe(false);

  const timeline = room.getLiveTimeline();
  timeline.setPaginationToken('before-root', Direction.Backward);
  const pageWithEdit = (edit: IEvent) => {
    const edited = { ...reply, unsigned: { 'm.relations': { 'm.replace': edit } } };
    fetchFn.mockResolvedValueOnce(
      Response.json({
        chunk: [
          {
            ...root.event,
            unsigned: {
              'm.relations': { 'm.thread': { ...bundle, 'io.mindroom.latest_reply': edited } },
            },
          },
        ],
        end: edit.event_id,
      })
    );
    return room.client.paginateEventTimeline(timeline, { backwards: true });
  };
  await pageWithEdit(streamEdit('$finish', 250, 'completed'));
  expect(thread.serverThreadSummary).toBe(wire);
  expect(thread.initialEventsFetched).toBe(false);
  expect(!!thread.findEventById(reply.event_id)).toBe(source === 'held');
  expect(cardUnread()).toBe(true);

  // If the list still names the older reply, room history must not supply an ordinary reply.
  if (source !== 'detached') room.processListedThreadRoots([root], true, [root.event]);
  await pageWithEdit(streamEdit('$resumed', 270, 'streaming'));
  expect(cardUnread()).toBe(false);
});
