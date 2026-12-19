import { createClient, MatrixEvent, RelationType, Room } from 'matrix-js-sdk';
import { expect, it, vi } from 'vitest';
import {
  getThreadReadState,
  getUnreadThreadReply,
} from '../event-store/threads/roomThreadList';
import { findThreadUnreadBeforeLanding } from './threadJumpToUnread';

const roomId = '!garden:example.org';
const viewer = '@reader:example.org';
const rootId = '$root';
const message = (
  id: string,
  ts: number,
  content: Record<string, unknown> = {},
  sender = '@writer:example.org'
) =>
  new MatrixEvent({
    event_id: id,
    room_id: roomId,
    origin_server_ts: ts,
    sender,
    type: 'm.room.message',
    content: {
      msgtype: 'm.text',
      body: id,
      'm.relates_to': { rel_type: RelationType.Thread, event_id: rootId },
      ...content,
    },
  });

it('finds the first eligible reply above the landing, or nothing for just one unread', () => {
  const room = new Room(
    roomId,
    createClient({ baseUrl: 'https://example.org', userId: viewer }),
    viewer
  );
  const root = message(rootId, 1, { 'm.relates_to': undefined });
  const thread = room.createThread(rootId, root, [], false);
  const rows = [
    root,
    message('$own', 2, {}, viewer),
    message('$title', 3, { msgtype: 'm.notice', 'io.mindroom.thread_summary': true }),
    message('$edit', 4, { 'm.relates_to': { rel_type: RelationType.Replace, event_id: '$own' } }),
    message('$hidden', 5),
    message('$first', 6),
    message('$latest', 7),
  ];
  vi.spyOn(thread, 'events', 'get').mockReturnValue(rows);
  vi.spyOn(thread, 'findEventById').mockImplementation((id) =>
    rows.find((event) => event.getId() === id)
  );
  const find = (boundary = getThreadReadState(thread, viewer)!, loaded = rows) =>
    findThreadUnreadBeforeLanding(
      loaded,
      thread,
      viewer,
      boundary,
      '$latest',
      (event) => event.getId() === '$hidden'
    );
  const read = (id: string, ts: number) =>
    room.addReceipt(
      new MatrixEvent({
        type: 'm.receipt',
        room_id: roomId,
        content: { [id]: { 'm.read': { [viewer]: { ts, thread_id: rootId } } } },
      })
    );

  expect(find()?.getId()).toBe('$first');
  read(rootId, 8);
  expect(find()?.getId()).toBe('$first');
  read('$first', 9);
  expect(find()).toBeUndefined();
  expect(
    find({ readPositions: new Map([['$unloaded', 5]]), readUpToTs: 5 }, rows.slice(-1))
  ).toBeUndefined();
  const finish = (id: string, ts: number) =>
    message(`$finish-${id}`, ts, {
      'm.relates_to': { rel_type: RelationType.Replace, event_id: id },
      'm.new_content': {
        msgtype: 'm.text',
        body: 'Ready',
        'io.mindroom.stream_status': 'completed',
      },
    });
  rows.at(-2)!.makeReplaced(finish('$first', 11));
  rows.at(-1)!.makeReplaced(finish('$latest', 10));
  expect(find()?.getId()).toBe('$first');
  const snapshot = getThreadReadState(thread, viewer)!;
  read('$latest', 12);
  // Read through both finishes, still comparing the opening snapshot in row order.
  const lastFinish = finish('$first', 11);
  rows.push(lastFinish);
  read(lastFinish.getId()!, 13);
  expect(find()).toBeUndefined();
  expect(find(snapshot)?.getId()).toBe('$first');
});

it('includes the first row when it finishes last and is itself the unread badge reply', () => {
  const room = new Room(
    roomId,
    createClient({ baseUrl: 'https://example.org', userId: viewer }),
    viewer
  );
  const root = message(rootId, 1, { 'm.relates_to': undefined });
  const thread = room.createThread(rootId, root, [], false);
  const early = message('$early', 2);
  const later = message('$later', 3);
  const finish = (id: string, ts: number) =>
    message(`$finish-${id}`, ts, {
      'm.relates_to': { rel_type: RelationType.Replace, event_id: id },
      'm.new_content': {
        msgtype: 'm.text',
        body: 'Ready',
        'io.mindroom.stream_status': 'completed',
      },
    });
  later.makeReplaced(finish('$later', 4));
  early.makeReplaced(finish('$early', 5));
  const rows = [root, early, later];
  vi.spyOn(thread, 'events', 'get').mockReturnValue(rows);
  const badge = getUnreadThreadReply(thread, viewer)!;
  expect(badge).toBe(early);
  expect(
    findThreadUnreadBeforeLanding(
      rows,
      thread,
      viewer,
      getThreadReadState(thread, viewer)!,
      badge.getId()!,
      () => false
    )
  ).toBe(early);
});
