import { createClient, MatrixEvent, RelationType, Room, RoomEvent } from 'matrix-js-sdk';
import { assert, expect, it, onTestFinished, vi } from 'vitest';
import { getThreadReadState, getUnreadThreadReply } from '../event-store/threads/roomThreadList';
import { keepUnthreadedReceiptEvents } from '../matrix/receiptReadTs';
import { findFirstThreadUnread, snapshotUnreadBoundary } from './threadJumpToUnread';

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
const finish = (id: string, ts: number) =>
  message(`$finish-${id}`, ts, {
    'm.relates_to': { rel_type: RelationType.Replace, event_id: id },
    'm.new_content': {
      msgtype: 'm.text',
      body: 'Ready',
      'io.mindroom.stream_status': 'completed',
    },
  });

it('admits main and unthreaded receipts but not an unresolved threaded target', async () => {
  const client = createClient({ baseUrl: 'https://example.org', userId: viewer });
  const room = new Room(roomId, client, viewer);
  client.reEmitter.reEmit(room, [RoomEvent.Receipt]);
  onTestFinished(keepUnthreadedReceiptEvents(client));
  const root = message(rootId, 1, { 'm.relates_to': undefined });
  const thread = room.createThread(rootId, root, [], false);
  const foreign = message('$garden-shed', 21, { 'm.relates_to': undefined });
  await room.addLiveEvents([foreign], { addToState: false });
  const snapshot = () => snapshotUnreadBoundary({ room, threadId: rootId, thread }, viewer);
  const read = (id: string, ts: number, threadId?: string) =>
    room.addReceipt(
      new MatrixEvent({
        type: 'm.receipt',
        room_id: roomId,
        content: { [id]: { 'm.read': { [viewer]: { ts, thread_id: threadId } } } },
      })
    );

  read(foreign.getId()!, 40, 'main');
  expect(snapshot().boundary).toMatchObject({ readUpToTs: undefined });
  read(foreign.getId()!, 50);
  expect(snapshot().boundary).toMatchObject({ readUpToTs: 21 });
  read('$not-loaded', 60);
  expect(snapshot().boundary).toMatchObject({ readUpToTs: 60 });
  read('$unproven-thread-position', 70, rootId);
  expect(snapshot().unresolved).toEqual(['$unproven-thread-position']);
});

it('finds the first eligible reply after the receipt snapshot', () => {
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
  const boundaryAtOpen = () => snapshotUnreadBoundary({ room, threadId: rootId, thread }, viewer);
  const admittedBoundary = () => {
    const { boundary, unresolved } = boundaryAtOpen();
    assert(unresolved.length === 0, 'expected an admitted receipt snapshot');
    return boundary;
  };
  const find = (boundary = admittedBoundary(), loaded = rows) =>
    findFirstThreadUnread(loaded, thread, viewer, boundary, (event) => event.getId() === '$hidden');
  const read = (id: string, ts: number) =>
    room.addReceipt(
      new MatrixEvent({
        type: 'm.receipt',
        room_id: roomId,
        content: { [id]: { 'm.read': { [viewer]: { ts, thread_id: rootId } } } },
      })
    );

  expect(find()?.getId()).toBe('$first');
  // Root receipts from this client are main-scoped, not threaded.
  read(rootId, 8);
  expect(boundaryAtOpen().unresolved).toEqual([rootId]);
  read('$first', 9);
  expect(find()?.getId()).toBe('$latest');
  expect(
    find({ readPositions: new Map([['$unloaded', 5]]), readUpToTs: 5 }, rows.slice(0, 5))
  ).toBeUndefined();
  rows.at(-2)!.makeReplaced(finish('$first', 11));
  rows.at(-1)!.makeReplaced(finish('$latest', 10));
  expect(find()?.getId()).toBe('$first');
  const snapshot = admittedBoundary();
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
  later.makeReplaced(finish('$later', 4));
  early.makeReplaced(finish('$early', 5));
  const rows = [root, early, later];
  vi.spyOn(thread, 'events', 'get').mockReturnValue(rows);
  const badge = getUnreadThreadReply(thread, viewer)!;
  expect(badge).toBe(early);
  expect(
    findFirstThreadUnread(rows, thread, viewer, getThreadReadState(thread, viewer)!, () => false)
  ).toBe(early);
});
