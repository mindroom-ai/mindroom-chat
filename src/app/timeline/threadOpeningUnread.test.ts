import { createClient, MatrixEvent, RelationType, Room, RoomEvent } from 'matrix-js-sdk';
import { expect, it, onTestFinished, vi } from 'vitest';
import { keepUnthreadedReceiptEvents } from '../matrix/receiptReadTs';
import { findThreadOpeningUnread } from './threadOpeningUnread';

const roomId = '!thread:example.org';
const viewerId = '@reader:example.org';
const threadId = '$root';
const reply = (eventId: string, ts: number) =>
  new MatrixEvent({
    event_id: eventId,
    room_id: roomId,
    sender: '@writer:example.org',
    origin_server_ts: ts,
    type: 'm.room.message',
    content: {
      msgtype: 'm.text',
      body: eventId,
      'm.relates_to': { rel_type: RelationType.Thread, event_id: threadId },
    },
  });

const setup = () => {
  const mx = createClient({ baseUrl: 'https://example.org', userId: viewerId });
  const room = new Room(roomId, mx, viewerId);
  mx.store.storeRoom(room);
  mx.reEmitter.reEmit(room, [RoomEvent.Receipt]);
  onTestFinished(keepUnthreadedReceiptEvents(mx));
  const events = [reply('$read', 1000), reply('$first-unread', 2000), reply('$newest', 3000)];
  const addReceipt = (eventId: string) =>
    room.addReceipt(
      new MatrixEvent({
        type: 'm.receipt',
        room_id: roomId,
        content: { [eventId]: { 'm.read': { [viewerId]: { ts: 5000, thread_id: threadId } } } },
      })
    );
  const find = () =>
    findThreadOpeningUnread({
      room,
      thread: null,
      threadId,
      viewerId,
      events,
      historyStartsAtRoot: true,
      hasRow: () => true,
    });
  return { room, addReceipt, find };
};

it('finds the first unread even when the receipt was posted after newer replies', () => {
  const { addReceipt, find } = setup();
  addReceipt('$read');
  expect(find()).toEqual({ kind: 'unread', eventId: '$first-unread' });
});

it('does not infer a boundary when the receipt names an unloaded event', () => {
  const { addReceipt, find } = setup();
  addReceipt('$not-loaded');
  expect(find()).toEqual({ kind: 'unclear' });
});

it('does not treat a posting time without a named event as the read position', () => {
  const { room, addReceipt, find } = setup();
  addReceipt('$read');
  const missingName = vi.spyOn(room, 'getLastUnthreadedReceiptFor').mockReturnValue({ ts: 5000 });
  onTestFinished(() => {
    missingName.mockRestore();
  });
  expect(find()).toEqual({ kind: 'unclear' });
});

it('has no unread reply if the loaded receipt names the newest reply', () => {
  const { addReceipt, find } = setup();
  addReceipt('$newest');
  expect(find()).toEqual({ kind: 'none' });
});

it('treats a five-reply thread with an SDK hole as unclear without the session proof', () => {
  const { room, addReceipt } = setup();
  const root = new MatrixEvent({
    event_id: threadId,
    room_id: roomId,
    sender: '@writer:example.org',
    origin_server_ts: 0,
    type: 'm.room.message',
    content: { msgtype: 'm.text', body: 'Thread root' },
  });
  const thread = room.createThread(threadId, root, [], false);
  thread.initialEventsFetched = true;
  const one = reply('$reply-1', 1000);
  const two = reply('$reply-2', 2000);
  const three = reply('$reply-3', 3000);
  const four = reply('$reply-4', 4000);
  const five = reply('$reply-5', 5000);
  const sdkEvents = vi.spyOn(thread, 'events', 'get').mockReturnValue([root, one, four, five]);
  const sdkLength = vi.spyOn(thread, 'length', 'get').mockReturnValue(5);
  onTestFinished(() => {
    sdkEvents.mockRestore();
    sdkLength.mockRestore();
  });
  addReceipt('$reply-1');
  const find = (historyStartsAtRoot: boolean) =>
    findThreadOpeningUnread({
      room,
      thread,
      threadId,
      viewerId,
      events: [root, one, two, three, four, five],
      historyStartsAtRoot,
      hasRow: () => true,
    });
  expect(find(false)).toEqual({ kind: 'unclear' });
  expect(find(true)).toEqual({ kind: 'unread', eventId: '$reply-2' });
});
