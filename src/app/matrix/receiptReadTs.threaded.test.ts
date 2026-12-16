import {
  ClientEvent,
  createClient,
  MatrixEvent,
  ReceiptType,
  RelationType,
  Room,
  RoomEvent,
} from 'matrix-js-sdk';
import { FeatureSupport, Thread } from 'matrix-js-sdk/lib/models/thread';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { keepSyncedEdits } from './client/syncedEdits';
import { exactThreadReceiptState, keepUnthreadedReceiptEvents } from './receiptReadTs';
import { clearThreadReceiptTargets, getThreadReceiptTargetTs } from './threadReceiptTargets';
import { getThreadUnread } from '../event-store/threads/roomThreadList';

const ROOM_ID = '!read-up-to:example.org';
const USER_ID = '@alice:example.org';
const OTHER_ID = '@carol:example.org';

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

/** A read receipt; `threadId` undefined makes it unthreaded. */
const receipt = (
  userId: string,
  eventId: string,
  ts: number,
  threadId: string | undefined,
  type = ReceiptType.Read
) =>
  new MatrixEvent({
    type: 'm.receipt',
    room_id: ROOM_ID,
    content: {
      [eventId]: {
        [type]: { [userId]: { ts, ...(threadId && { thread_id: threadId }) } },
      },
    },
  });

/** An agent's title notice in the thread under `threadId`, as MindRoom sends one. */
const titleNotice = (id: string, ts: number, threadId: string) =>
  new MatrixEvent({
    event_id: id,
    room_id: ROOM_ID,
    sender: '@mindroom_helper:example.org',
    type: 'm.room.message',
    origin_server_ts: ts,
    content: {
      msgtype: 'm.notice',
      body: 'Release checklist',
      'io.mindroom.thread_summary': { version: 1, summary: 'Release checklist' },
      'm.relates_to': { rel_type: RelationType.Thread, event_id: threadId },
    },
  });

/** A thread by Bob with its reply loaded; nobody has sent a receipt in the room. */
const setupThread = async (replies = [message('$reply', 2000, '$root')]) => {
  const mx = createClient({ baseUrl: 'https://example.org', userId: USER_ID });
  vi.spyOn(mx, 'supportsThreads').mockReturnValue(true);
  onTestFinished(keepUnthreadedReceiptEvents(mx));
  const room = new Room(ROOM_ID, mx, USER_ID);
  mx.store.storeRoom(room);
  mx.reEmitter.reEmit(room, [RoomEvent.Receipt]);
  const root = message('$root', 1000);
  room.getUnfilteredTimelineSet().addLiveEvent(root, { addToState: false });
  const thread = room.createThread('$root', root, replies, false);
  await vi.waitFor(() => expect(thread.events.at(-1)?.getId()).toBe(replies.at(-1)?.getId()));
  return { room, thread };
};

const boundary = (thread: Thread, userId = USER_ID) =>
  exactThreadReceiptState(thread.room, userId, thread.id);

describe('exactThreadReceiptState', () => {
  let previousThreadSupport: FeatureSupport;

  beforeEach(() => {
    previousThreadSupport = Thread.hasServerSideSupport;
    Thread.hasServerSideSupport = FeatureSupport.Stable;
  });

  afterEach(() => {
    Thread.hasServerSideSupport = previousThreadSupport;
    clearThreadReceiptTargets(USER_ID);
    vi.restoreAllMocks();
  });

  it("answers no event where only the SDK's rule for older accounts reads the thread", async () => {
    const { room, thread } = await setupThread();
    // A thread receipt of the user's elsewhere in the room, newer than this thread's reply.
    room.addReceipt(receipt(USER_ID, '$other', 5000, '$x'));

    expect(thread.getEventReadUpTo(USER_ID)).toBe('$reply');
    expect(boundary(thread).readUpToTs).toBeUndefined();
  });

  it("answers the thread's own receipt when it is the room's oldest thread receipt", async () => {
    const { room, thread } = await setupThread();
    // Sent after the reply it names: the case of the first thread opened, after a reload.
    room.addReceipt(receipt(USER_ID, '$reply', 3000, '$root'));

    expect(boundary(thread).readPositions.get('$reply')).toBe(2000);
    expect(getThreadUnread(thread, USER_ID)).toBe(false);

    // A reply the receipt does not name stays unread, though it is older than the receipt.
    thread.addEvent(message('$later', 2500, '$root'), false);
    expect(thread.getEventReadUpTo(USER_ID)).toBe('$later');
    expect(boundary(thread).readPositions.get('$reply')).toBe(2000);
    expect(getThreadUnread(thread, USER_ID)).toBe(true);
  });

  it('answers the last event before a newer unthreaded receipt', async () => {
    const { room, thread } = await setupThread();
    room.addReceipt(receipt(USER_ID, '$other', 5000, '$x'));
    // Another device read the whole room.
    room.addReceipt(receipt(USER_ID, '$other', 6000, undefined));

    expect(boundary(thread).readUpToTs).toBe(6000);
  });

  it("keeps the SDK's answer for another member, and once the thread has newer activity", async () => {
    const { room, thread } = await setupThread();
    room.addReceipt(receipt(USER_ID, '$reply', 3000, '$root'));
    // The rule applies only to the signed-in user.
    room.addReceipt(receipt(OTHER_ID, '$reply', 3000, '$root'));

    expect(boundary(thread, OTHER_ID).readPositions.get('$reply')).toBe(2000);
    thread.addEvent(message('$newer', 4000, '$root'), false);
    expect(boundary(thread).readPositions.get('$reply')).toBe(2000);
  });

  it.each(['$root', undefined])(
    'distinguishes a detached finish at the same timestamp (scope: %s)',
    async (scope) => {
      const { room, thread } = await setupThread();
      const reply = thread.events.at(-1)!;
      // After a reload, or on another device: the server bundles the reply's newest edit with it.
      reply.setUnsigned({
        'm.relations': {
          [RelationType.Replace]: {
            event_id: '$finish',
            sender: reply.getSender(),
            origin_server_ts: reply.getTs(),
            type: 'm.room.message',
            content: {
              msgtype: 'm.text',
              body: 'Finished',
              'm.relates_to': { rel_type: 'm.replace', event_id: '$reply' },
              'm.new_content': {
                msgtype: 'm.text',
                body: 'Finished',
                'io.mindroom.stream_status': 'completed',
              },
            },
          },
        },
      });
      room.addReceipt(receipt(USER_ID, '$reply', 3000, scope));
      expect(getThreadUnread(thread, USER_ID)).toBe(true);
      room.addReceipt(receipt(USER_ID, '$finish', 3100, scope));

      expect(boundary(thread).readPositions.get('$finish')).toBe(scope ? 2000 : 3100);
      expect(getThreadUnread(thread, USER_ID)).toBe(false);
    }
  );

  // Tuwunel v1.9.4-mindroom.31 on: a receipt reads up to the event it names, not to when the
  // server took it. Another device read up to the thread's first reply after later ones arrived.
  const readFirstReplyLater = async (threadReceiptElsewhere: boolean) => {
    const { room, thread } = await setupThread();
    thread.addEvent(message('$second', 3000, '$root'), false);
    thread.addEvent(message('$third', 4000, '$root'), false);
    // An older thread receipt elsewhere in the room keeps the SDK's rule for older accounts out.
    if (threadReceiptElsewhere) room.addReceipt(receipt(USER_ID, '$other', 1500, '$x'));
    room.addReceipt(receipt(USER_ID, '$reply', 5000, undefined));
    return thread;
  };

  it.each([true, false])(
    'answers the event an older unthreaded receipt names (thread receipt elsewhere: %s)',
    async (threadReceiptElsewhere) => {
      const thread = await readFirstReplyLater(threadReceiptElsewhere);

      expect(boundary(thread).readPositions.get('$reply')).toBe(2000);
    }
  );

  it('leaves the replies after the event an older unthreaded receipt names unread', async () => {
    const thread = await readFirstReplyLater(true);

    expect(boundary(thread).readUpToTs).toBe(2000);
    expect(getThreadUnread(thread, USER_ID)).toBe(true);
  });

  it('reads nothing through a receipt on an event that edits no loaded reply', async () => {
    const { room, thread } = await setupThread();
    room.addReceipt(receipt(USER_ID, '$unknown-edit', 3000, '$root'));

    expect(boundary(thread).readUpToTs).toBeUndefined();
    expect(getThreadUnread(thread, USER_ID)).toBe(true);
  });

  it('keeps the newer of a public and a private unthreaded receipt', async () => {
    const { room, thread } = await setupThread();
    room.addReceipt(receipt(USER_ID, '$other', 1500, '$x'));
    room.addReceipt(receipt(USER_ID, '$reply', 3000, undefined));
    // Another device's private receipt on an older event, taken later.
    room.addReceipt(receipt(USER_ID, '$root', 4000, undefined, ReceiptType.ReadPrivate));

    expect(boundary(thread).readUpToTs).toBe(2000);
    expect(getThreadUnread(thread, USER_ID)).toBe(false);
  });

  // Design decision #17: an agent's title notice never counts, as the server never counts one in
  // a room it can read (Tuwunel #149).
  it('leaves a thread whose only reply is a title notice read', async () => {
    const { thread } = await setupThread([titleNotice('$title', 2000, '$root')]);

    expect(getThreadUnread(thread, USER_ID)).toBe(false);
  });

  it('keeps a read thread read when its title notice arrives later', async () => {
    const { room, thread } = await setupThread();
    room.addReceipt(receipt(USER_ID, '$reply', 2500, '$root'));
    expect(getThreadUnread(thread, USER_ID)).toBe(false);

    thread.addEvent(titleNotice('$title', 3000, '$root'), false);
    expect(getThreadUnread(thread, USER_ID)).toBe(false);
    // A real reply after the title still makes the thread unread.
    thread.addEvent(message('$later', 4000, '$root'), false);
    expect(getThreadUnread(thread, USER_ID)).toBe(true);
  });

  it('resolves and caches a synced finish of a bundled reply behind a later title notice', async () => {
    const title = titleNotice('$title', 3000, '$root');
    const { room, thread } = await setupThread([title]);
    const reply = message('$preview', 2000, thread.id);
    thread.rootEvent!.setUnsigned({
      'm.relations': {
        'm.thread': { count: 2, latest_event: title.event, 'io.mindroom.latest_reply': reply.event },
      },
    });
    onTestFinished(keepSyncedEdits(room.client));
    room.client.emit(
      ClientEvent.Event,
      new MatrixEvent({
        ...message('$preview-finish', 2500).event,
        content: {
          'm.relates_to': { rel_type: RelationType.Replace, event_id: '$preview' },
          'm.new_content': {
            msgtype: 'm.text',
            body: 'Done',
            'io.mindroom.stream_status': 'completed',
          },
        },
      })
    );
    expect(room.findEventById('$preview')).toBeUndefined();
    expect(room.findEventById('$preview-finish')).toBeUndefined();
    expect(thread.replyToEvent?.getId()).toBe('$title');
    expect(getThreadUnread(thread, USER_ID)).toBe(true);

    room.addReceipt(receipt(USER_ID, '$preview-finish', 4000, thread.id));

    expect(getThreadReceiptTargetTs(USER_ID, ROOM_ID, thread.id, '$preview-finish')).toBe(2500);
    expect(boundary(thread).readPositions.get('$preview-finish')).toBe(2500);
    expect(getThreadUnread(thread, USER_ID)).toBe(false);
  });

  it('skips computing full thread read state when the user sent the latest reply', async () => {
    const ownReply = new MatrixEvent({
      type: 'm.room.message',
      room_id: ROOM_ID,
      event_id: '$own_reply',
      sender: USER_ID,
      origin_server_ts: 2000,
      content: {
        msgtype: 'm.text',
        body: 'My reply',
        'm.relates_to': { rel_type: 'm.thread', event_id: '$root' },
      },
    });
    const { thread } = await setupThread([ownReply]);
    const readUpToSpy = vi.spyOn(thread, 'getEventReadUpTo');
    const receiptSpy = vi.spyOn(thread, 'getReadReceiptForUserId');

    expect(getThreadUnread(thread, USER_ID)).toBe(false);
    expect(readUpToSpy).not.toHaveBeenCalled();
    expect(receiptSpy).not.toHaveBeenCalled();
  });
});
