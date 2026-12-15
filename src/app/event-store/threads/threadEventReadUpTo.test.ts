import {
  createClient,
  MatrixEvent,
  ReceiptType,
  RelationType,
  Room,
  RoomEvent,
} from 'matrix-js-sdk';
import { FeatureSupport, Thread } from 'matrix-js-sdk/lib/models/thread';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  keepUnthreadedReceiptEvents,
  receiptEventsVersion,
  rememberReceiptTargetTs,
} from '../../matrix/receiptReadTs';
import {
  SAVED_RECEIPT_EVENT_TS_KEY,
  trustSavedReceiptEvents,
} from '../../matrix/client/savedSyncReceipts';
import { listenThreadOverview } from '../../threads/overview/threadOverviewRefreshCounter';
import { buildCompactThreadSections } from '../../threads/overview/compactThreadSections';
import type { ThreadSignals } from '../../threads/cross-room/threadSignals';
import { QUIET_AFTER_MS } from './threadWorkflow';
import { buildThreadRecordMap, createThreadRecordChanges } from './threadRecord';
import {
  getThreadReadState,
  getThreadUnread,
  isReplyUnread,
  isThreadFinishRead,
} from './roomThreadList';
import { getThreadEventReadUpTo } from './threadEventReadUpTo';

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
  keepUnthreadedReceiptEvents(mx);
  const room = new Room(ROOM_ID, mx, USER_ID);
  mx.store.storeRoom(room);
  mx.reEmitter.reEmit(room, [RoomEvent.Receipt]);
  const root = message('$root', 1000);
  room.getUnfilteredTimelineSet().addLiveEvent(root, { addToState: false });
  const thread = room.createThread('$root', root, replies, false);
  await vi.waitFor(() => expect(thread.events.at(-1)?.getId()).toBe(replies.at(-1)?.getId()));
  return { room, thread };
};

describe('getThreadEventReadUpTo', () => {
  let previousThreadSupport: FeatureSupport;

  beforeEach(() => {
    previousThreadSupport = Thread.hasServerSideSupport;
    Thread.hasServerSideSupport = FeatureSupport.Stable;
  });

  afterEach(() => {
    Thread.hasServerSideSupport = previousThreadSupport;
    vi.restoreAllMocks();
  });

  it("answers no event where only the SDK's rule for older accounts reads the thread", async () => {
    const { room, thread } = await setupThread();
    // A thread receipt of the user's elsewhere in the room, newer than this thread's reply.
    room.addReceipt(receipt(USER_ID, '$other', 5000, '$x'));

    expect(thread.getEventReadUpTo(USER_ID)).toBe('$reply');
    expect(getThreadEventReadUpTo(thread, USER_ID)).toBeNull();
  });

  it("answers the thread's own receipt when it is the room's oldest thread receipt", async () => {
    const { room, thread } = await setupThread();
    // Sent after the reply it names: the case of the first thread opened, after a reload.
    room.addReceipt(receipt(USER_ID, '$reply', 3000, '$root'));

    expect(getThreadEventReadUpTo(thread, USER_ID)).toBe('$reply');
    expect(getThreadUnread(thread, USER_ID)).toBe(false);

    // A reply the receipt does not name stays unread, though it is older than the receipt.
    thread.addEvent(message('$later', 2500, '$root'), false);
    expect(thread.getEventReadUpTo(USER_ID)).toBe('$later');
    expect(getThreadEventReadUpTo(thread, USER_ID)).toBe('$reply');
    expect(getThreadUnread(thread, USER_ID)).toBe(true);
  });

  it('answers the last event before a newer unthreaded receipt', async () => {
    const { room, thread } = await setupThread();
    room.addReceipt(receipt(USER_ID, '$other', 5000, '$x'));
    // Another device read the whole room.
    room.addReceipt(receipt(USER_ID, '$other', 6000, undefined));

    expect(getThreadEventReadUpTo(thread, USER_ID)).toBe('$reply');
  });

  it("keeps the SDK's answer for another member, and once the thread has newer activity", async () => {
    const { room, thread } = await setupThread();
    room.addReceipt(receipt(USER_ID, '$reply', 3000, '$root'));
    // The rule applies only to the signed-in user.
    room.addReceipt(receipt(OTHER_ID, '$reply', 3000, '$root'));

    expect(getThreadEventReadUpTo(thread, OTHER_ID)).toBe('$reply');
    thread.addEvent(message('$newer', 4000, '$root'), false);
    expect(getThreadEventReadUpTo(thread, USER_ID)).toBe('$reply');
  });

  it('reads a reply through a receipt on the edit that finished it, which the thread lacks', async () => {
    const { room, thread } = await setupThread();
    const reply = thread.events.at(-1)!;
    // After a reload, or on another device: the server bundles the reply's newest edit with it.
    reply.setUnsigned({
      'm.relations': {
        [RelationType.Replace]: {
          event_id: '$finish',
          sender: reply.getSender(),
          origin_server_ts: 2500,
        },
      },
    });
    room.addReceipt(receipt(USER_ID, '$finish', 3000, '$root'));

    expect(getThreadEventReadUpTo(thread, USER_ID)).toBe('$reply');
    expect(getThreadUnread(thread, USER_ID)).toBe(false);
  });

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

      expect(getThreadEventReadUpTo(thread, USER_ID)).toBe('$reply');
    }
  );

  it('leaves the replies after the event an older unthreaded receipt names unread', async () => {
    const thread = await readFirstReplyLater(true);

    expect(getThreadReadState(thread, USER_ID)?.readUpToTs).toBe(2000);
    expect(getThreadUnread(thread, USER_ID)).toBe(true);
  });

  it('reads nothing through a receipt on an event that edits no loaded reply', async () => {
    const { room, thread } = await setupThread();
    room.addReceipt(receipt(USER_ID, '$unknown-edit', 3000, '$root'));

    expect(getThreadEventReadUpTo(thread, USER_ID)).toBeNull();
    expect(getThreadUnread(thread, USER_ID)).toBe(true);
  });

  it.each([undefined, 1900, 2200])(
    'classifies an unopened thread using only exact receipt evidence (%s)',
    async (targetTs) => {
      const later = message('$next', 2000, '$root');
      const { room, thread } = await setupThread([later]);
      thread.rootEvent!.setUnsigned({
        'm.relations': {
          'm.thread': {
            count: 2,
            latest_event: later.event,
            'io.mindroom.latest_reply': later.event,
          },
        },
      });
      room.addReceipt(receipt(USER_ID, '$root', 1800, 'main'));
      // The prior reply's terminal replacement is newer than the latest original reply, but
      // neither the original nor the edit was synced or included in the root's thread summary.
      const lateReceipt = {
        type: 'm.receipt',
        content: {
          $terminal: {
            'm.read.private': {
              [USER_ID]: {
                thread_id: '$root',
                ts: 9000,
                [SAVED_RECEIPT_EVENT_TS_KEY]: targetTs ?? 9999, // A forged network key is ignored.
              },
            },
          },
        },
      };
      if (targetTs !== undefined) trustSavedReceiptEvents([lateReceipt]);
      room.addReceipt(new MatrixEvent(lateReceipt));
      vi.spyOn(thread, 'getReadReceiptForUserId').mockReturnValue(null);
      expect(thread.initialEventsFetched).toBe(false);
      expect(room.findEventById('$terminal')).toBeUndefined();
      expect(getThreadEventReadUpTo(thread, USER_ID)).toBeNull();
      const state = getThreadReadState(thread, USER_ID);
      expect(state?.readUpToTs).toBe(targetTs);
      const unread = targetTs !== 2200;
      expect(isReplyUnread(thread, USER_ID, later, state)).toBe(unread);
      const threadRootIds = ['$root'];
      const recordMap = buildThreadRecordMap({ room, threadRootIds, currentUserId: USER_ID });
      expect(recordMap.get('$root')?.status.isUnread).toBe(unread);
      expect(
        buildCompactThreadSections({
          threadRootIds,
          recordMap,
          entryOf: () => undefined,
          pinnedRootIds: [],
          signalsOf: (_, record) => ({ newCount: Number(record.status.isUnread) }) as ThreadSignals,
          now: QUIET_AFTER_MS + 10000,
        }).sections
      ).toEqual([{ id: unread ? 'needsYou' : 'quiet', rootIds: ['$root'] }]);
    }
  );

  it('rejects exact timestamp evidence that contradicts a locally held thread', async () => {
    const { room, thread } = await setupThread();
    const otherRoot = message('$other-root', 3000);
    room.getUnfilteredTimelineSet().addLiveEvent(otherRoot, { addToState: false });
    room.createThread(
      '$other-root',
      otherRoot,
      [message('$foreign-target', 8500, '$other-root')],
      false
    );
    await vi.waitFor(() =>
      expect(room.findEventById('$foreign-target')?.threadRootId).toBe('$other-root')
    );
    rememberReceiptTargetTs(room, '$foreign-target', 8500, '$other-root');
    room.addReceipt(receipt(USER_ID, '$foreign-target', 9000, '$root'));
    expect(getThreadReadState(thread, USER_ID)?.readUpToTs).toBeUndefined();
    expect(getThreadUnread(thread, USER_ID)).toBe(true);
  });

  it('does not use a detached timestamp proven to belong to another thread', async () => {
    const { room, thread } = await setupThread();
    rememberReceiptTargetTs(room, '$foreign-detached', 8500, '$other-root');
    room.addReceipt(receipt(USER_ID, '$foreign-detached', 9000, '$root'));
    expect(getThreadReadState(thread, USER_ID)?.missingTargets.size).toBe(0);
    expect(getThreadUnread(thread, USER_ID)).toBe(true);
  });

  it('marks only the affected card when a detached receipt target arrives', async () => {
    const { room, thread } = await setupThread();
    const changes = createThreadRecordChanges();
    const refresh = vi.fn();
    const stop = listenThreadOverview(room, changes, refresh, false);
    room.addReceipt(receipt(USER_ID, '$detached', 5000, '$root'));
    expect(getThreadUnread(thread, USER_ID)).toBe(true);
    const roomMark = changes.room;
    const version = receiptEventsVersion(room);
    refresh.mockClear();
    rememberReceiptTargetTs(room, '$detached', 2500, '$root');
    rememberReceiptTargetTs(room, '$detached', 2500, '$root');
    expect(getThreadUnread(thread, USER_ID)).toBe(false);
    expect(receiptEventsVersion(room)).toBe(version + 1);
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(changes.room).toBe(roomMark);
    expect(changes.threads.get(thread.id)).toBe(changes.count);
    stop();
  });

  it('does not mistake a same-ms receipt on a streamed original for a receipt on its finish', async () => {
    const { room, thread } = await setupThread();
    const original = thread.events.at(-1)!;
    const finish = new MatrixEvent({
      ...original.event,
      event_id: '$same-ms',
      content: {
        'm.relates_to': { rel_type: RelationType.Replace, event_id: original.getId() },
        'm.new_content': {
          msgtype: 'm.text',
          body: 'Done',
          'io.mindroom.stream_status': 'completed',
        },
        'io.mindroom.stream_status': 'completed',
      },
    });
    original.makeReplaced(finish);
    room.addReceipt(receipt(USER_ID, '$reply', 4000, '$root'));
    expect(isThreadFinishRead(thread, USER_ID, finish)).toBe(false);
    expect(isReplyUnread(thread, USER_ID, original)).toBe(true);
    room.addReceipt(receipt(USER_ID, '$same-ms', 5000, '$root'));
    expect(isThreadFinishRead(thread, USER_ID, finish)).toBe(true);
    expect(isReplyUnread(thread, USER_ID, original)).toBe(false);
  });

  it('keeps the newer of a public and a private unthreaded receipt', async () => {
    const { room, thread } = await setupThread();
    room.addReceipt(receipt(USER_ID, '$other', 1500, '$x'));
    room.addReceipt(receipt(USER_ID, '$reply', 3000, undefined));
    // Another device's private receipt on an older event, taken later.
    room.addReceipt(receipt(USER_ID, '$root', 4000, undefined, ReceiptType.ReadPrivate));

    expect(getThreadReadState(thread, USER_ID)?.readUpToTs).toBe(2000);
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
