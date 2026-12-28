// @vitest-environment jsdom
import { act, renderHook } from '@testing-library/react';
import {
  ClientEvent,
  createClient,
  MatrixEvent,
  RelationType,
  Room,
  RoomEvent,
  SyncState,
} from 'matrix-js-sdk';
import { assert, expect, it, onTestFinished, vi } from 'vitest';
import { getThreadReadState, getUnreadThreadReply } from '../event-store/threads/roomThreadList';
import { keepUnthreadedReceiptEvents } from '../matrix/receiptReadTs';
import { findFirstThreadUnread, snapshotUnreadBoundary } from './threadJumpToUnread';
import { useThreadUnreadDivider } from './threadUnreadDivider';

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
  message(`$finish-${id}-${ts}`, ts, {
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
  expect(snapshot()).toMatchObject({ readUpToTs: undefined });
  read(foreign.getId()!, 50);
  expect(snapshot()).toMatchObject({ readUpToTs: 21 });
  read('$not-loaded', 60);
  expect(snapshot()).toMatchObject({ readUpToTs: 60 });
  read('$unproven-thread-position', 70, rootId);
  expect(snapshot()).toBeUndefined();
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
    const boundary = boundaryAtOpen();
    assert(boundary, 'expected an admitted receipt snapshot');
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
  expect(boundaryAtOpen()).toBeUndefined();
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

const visible = () => false;

const fixture = (withThread = true) => {
  const client = createClient({ baseUrl: 'https://example.org', userId: viewer });
  const room = new Room(roomId, client, viewer);
  client.reEmitter.reEmit(room, [RoomEvent.Receipt]);
  onTestFinished(keepUnthreadedReceiptEvents(client));
  const thread = withThread
    ? room.createThread(rootId, message(rootId, 1, { 'm.relates_to': undefined }), [], false)
    : null;
  const read = (eventId: string, ts: number, threaded = true) =>
    room.addReceipt(
      new MatrixEvent({
        type: 'm.receipt',
        room_id: roomId,
        content: {
          [eventId]: { 'm.read': { [viewer]: { ts, thread_id: threaded ? rootId : undefined } } },
        },
      })
    );
  const render = (rows: MatrixEvent[], hasOlder = true) =>
    renderHook(
      ({ rows, hasOlder, revision }) =>
        useThreadUnreadDivider({
          room,
          threadId: rootId,
          thread,
          viewerId: viewer,
          viewKey: rootId,
          hasTail: true,
          ownEvents: rows,
          replies: rows.filter((row) => row.getId() !== rootId),
          hasOlder,
          revision,
          isHidden: visible,
        }),
      { initialProps: { rows, hasOlder, revision: '0' } }
    );
  return { client, room, thread, read, render };
};

it.each(['threaded', 'unthreaded'] as const)(
  'resolves the opening %s receipt from cache-only history after it advances',
  (scope) => {
    const { thread, read, render } = fixture();
    const cached = message('$read-at-open', 2);
    const first = message('$first-unread', 3);
    const latest = message('$latest', 4);
    read(cached.getId()!, 50, scope === 'threaded');
    const { result, rerender } = render([latest]);
    expect(result.current).toBeUndefined();

    read(latest.getId()!, 60, scope === 'threaded');
    rerender({ rows: [first, latest], hasOlder: true, revision: '1' });
    expect(result.current).toBeUndefined();
    expect(thread?.findEventById(cached.getId()!)).toBeUndefined();
    rerender({ rows: [cached, first, latest], hasOlder: false, revision: '2' });
    expect(result.current).toBe(first.getId());
  }
);

it('resolves a captured receipt on the finish bundled in a cache-only older reply', () => {
  const { read, render } = fixture(false);
  const cached = message('$cache-parent', 10);
  const edit = finish('$cache-parent', 20);
  cached.setUnsigned({ 'm.relations': { 'm.replace': edit.event } });
  const first = message('$first-unread', 21);
  const latest = message('$latest', 30);
  read(edit.getId()!, 40);
  const { result, rerender } = render([first, latest]);
  expect(result.current).toBeUndefined();
  read('$latest', 41);
  rerender({ rows: [cached, first, latest], hasOlder: true, revision: '1' });
  expect(result.current).toBe('$first-unread');
});

it.each([
  { entry: SyncState.Prepared, syncData: { fromCache: true }, firstUnread: '$first-unread' },
  {
    entry: SyncState.Reconnecting,
    syncData: { error: new Error('First sync failed') },
    firstUnread: '$first-unread',
  },
  { entry: SyncState.Syncing, syncData: null, firstUnread: '$before-open' },
])(
  'reconciles pre-entry receipts only at startup when opened in $entry',
  ({ entry, syncData, firstUnread }) => {
    const { client, room, read, render } = fixture();
    const state = vi.spyOn(client, 'getSyncState').mockReturnValue(entry);
    const data = vi.spyOn(client, 'getSyncStateData').mockReturnValue(syncData);
    const now = vi.spyOn(Date, 'now').mockReturnValue(50);
    onTestFinished(() => {
      vi.restoreAllMocks();
    });
    const rows = [
      message('$saved', 10),
      message('$before-open', 20),
      message('$first-unread', 30),
      message('$latest', 80),
    ];
    read('$saved', 15);
    const receiptListeners = room.listenerCount(RoomEvent.Receipt);
    const { result } = render(rows, false);
    expect(result.current).toBe('$before-open');

    act(() => {
      read('$before-open', 45);
      now.mockReturnValue(60);
      read('$latest', 59);
      const live = entry === SyncState.Syncing ? SyncState.Syncing : SyncState.Prepared;
      state.mockReturnValue(live);
      data.mockReturnValue({ fromCache: false });
      client.emit(ClientEvent.Sync, live, entry, { fromCache: false });
    });
    expect(result.current).toBe(firstUnread);
    expect(room.listenerCount(RoomEvent.Receipt)).toBe(receiptListeners);
  }
);

it('uses the receipt-time fallback when an older room target is missing from the thread', () => {
  const { read, render } = fixture();
  read('$older-room-event', 25, false);
  read('$thread-read', 30);
  const { result } = render([
    message('$thread-read', 20),
    message('$provisionally-read', 24),
    message('$first-unread', 31),
    message('$latest', 32),
  ]);
  expect(result.current).toBe('$first-unread');
});

for (const alreadyRead of [true, false]) {
  it(`ignores live finishes in a visit opened ${alreadyRead ? 'read' : 'unread'}`, () => {
    const { read, render } = fixture();
    const readReply = message('$opened-read', 10);
    const unreadReply = message('$opened-unread', 20);
    const rows = alreadyRead ? [readReply] : [readReply, unreadReply];
    const expected = alreadyRead ? undefined : unreadReply.getId();
    read(readReply.getId()!, 30);
    const now = vi.spyOn(Date, 'now').mockReturnValue(40);
    onTestFinished(() => {
      now.mockRestore();
    });
    const { result, rerender } = render(rows, false);
    expect(result.current).toBe(expected);

    readReply.makeReplaced(finish(readReply.getId()!, 41));
    unreadReply.makeReplaced(finish(unreadReply.getId()!, 42));
    rerender({ rows: [...rows, message('$live-reply', 43)], hasOlder: false, revision: '1' });
    expect(result.current).toBe(expected);
  });
}

it.each([false, true])(
  'keeps a finish through a live resume and refinish (root-only opening: %s)',
  (rootOnly) => {
    const { thread, read, render } = fixture();
    const earlier = message('$earlier', 10);
    const checkpoint = message('$checkpoint', 15);
    const later = message('$later', 20);
    earlier.makeReplaced(finish('$earlier', 25));
    read('$checkpoint', 30);
    const now = vi.spyOn(Date, 'now').mockReturnValue(40);
    onTestFinished(() => {
      now.mockRestore();
    });
    const rows = [earlier, checkpoint, later];
    assert(thread?.rootEvent);
    vi.spyOn(thread, 'events', 'get').mockReturnValue([thread.rootEvent, ...rows]);
    const { result, rerender } = render(rootOnly ? [thread.rootEvent] : rows, false);
    expect(result.current).toBe(rootOnly ? undefined : '$earlier');

    const resume = message('$resume', 41, {
      'm.relates_to': { rel_type: RelationType.Replace, event_id: '$earlier' },
      'm.new_content': {
        msgtype: 'm.text',
        body: 'Working',
        'io.mindroom.stream_status': 'streaming',
      },
    });
    earlier.makeReplaced(resume);
    expect(earlier.replacingEvent()).toBe(resume);
    rerender({ rows, hasOlder: false, revision: '1' });
    expect(result.current).toBe('$earlier');
    earlier.makeReplaced(finish('$earlier', 42));
    rerender({ rows, hasOlder: false, revision: '2' });
    expect(result.current).toBe('$earlier');
  }
);
