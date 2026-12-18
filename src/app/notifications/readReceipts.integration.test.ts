import {
  createClient,
  EventStatus,
  EventType,
  MatrixEvent,
  Method,
  PendingEventOrdering,
  ReceiptType,
  RelationType,
  Room,
  RoomEvent,
} from 'matrix-js-sdk';
import { FeatureSupport, Thread } from 'matrix-js-sdk/lib/models/thread';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { getThreadReadState, getThreadUnread } from '../event-store/threads/roomThreadList';
import { markClientDeactivated } from '../matrix/client/closeClient';
import { getMainTimelineReadTs, isMainTimelineMessageUnread } from '../matrix/mainTimelineRead';
import {
  acceptedMainReceiptState,
  exactThreadReceiptState,
  isAfterThreadReceipt,
} from '../matrix/receiptReadTs';
import { keepUnopenedThreadEditsShown } from '../matrix/client/unopenedThreadEdits';
import { SUPPRESS_PUSH_KEY } from '../matrix/protocol/aiRun';
import { linkRecordContent, MINDROOM_THREAD_LINK } from '../matrix/protocol/threadLinks';
import * as roomUnread from '../matrix/state/roomToUnread';
import { clearScopedReceiptAcks } from '../matrix/scopedReceiptAcks';
import { clearThreadReceiptTargets } from '../matrix/threadReceiptTargets';
import { deferred } from '../threads/open/test-utils/deferred';
import { selectThreadOpening } from '../timeline/threadOpeningUnread';
import { markMainTimelineAsRead, markRoomAndThreadsAsRead, markThreadAsRead } from './readReceipts';

const ROOM_ID = '!receipts:example.org';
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

const editReply = (id: string, ts: number, target: string, status?: string) =>
  new MatrixEvent({
    ...message(id, ts).event,
    content: {
      'm.relates_to': { rel_type: RelationType.Replace, event_id: target },
      'm.new_content': {
        msgtype: 'm.text',
        body: 'Updated reply',
        'io.mindroom.stream_status': status,
      },
    },
  });

const openingRow = (room: Room, threadId: string, ...events: MatrixEvent[]) => {
  const opening = selectThreadOpening({
    room,
    thread: room.getThread(threadId),
    threadId,
    viewerId: USER_ID,
    events,
    historyStartsAtRoot: true,
    visibleRow: (event) => event.getId(),
  });
  return opening && (opening.eventId ?? null);
};

const setupRoom = async (pendingEventOrdering = PendingEventOrdering.Chronological) => {
  const mx = createClient({ baseUrl: 'https://example.org', userId: USER_ID });
  vi.spyOn(mx, 'supportsThreads').mockReturnValue(true);
  const room = new Room(ROOM_ID, mx, USER_ID, { pendingEventOrdering });
  mx.store.storeRoom(room);
  const requests = vi.spyOn(mx.http, 'authedRequest').mockResolvedValue({});
  const root = message('$root', 1000);
  const reply = message('$reply', 3000, '$root');
  root.setUnsigned({
    'm.relations': {
      [RelationType.Thread]: {
        count: 2,
        current_user_participated: true,
        latest_event: reply.event,
      },
    },
  });
  room.getUnfilteredTimelineSet().addLiveEvent(root, { addToState: false });
  const thread = room.createThread('$root', root, [], false);
  // An unopened thread keeps the real summary-only SDK state: its history loads when opened.
  await vi.waitFor(() => expect(thread.replyToEvent?.getId()).toBe('$reply'));
  expect(thread.initialEventsFetched).toBe(false);
  // Establish prior threaded-receipt use so the SDK's legacy-client migration
  // heuristic does not treat every subsequently loaded reply as already read.
  room.addReceipt(
    new MatrixEvent({
      type: 'm.receipt',
      room_id: ROOM_ID,
      content: {
        $earlier: { [ReceiptType.Read]: { [USER_ID]: { thread_id: '$root', ts: 2000 } } },
      },
    })
  );
  return { mx, room, thread, requests };
};

describe('thread receipt unread state with SDK models', () => {
  let previousThreadSupport: FeatureSupport;

  beforeEach(() => {
    previousThreadSupport = Thread.hasServerSideSupport;
    Thread.hasServerSideSupport = FeatureSupport.Stable;
  });

  afterEach(() => {
    clearThreadReceiptTargets(USER_ID);
    clearScopedReceiptAcks(USER_ID);
    Thread.hasServerSideSupport = previousThreadSupport;
    vi.restoreAllMocks();
  });

  it('keeps accepted scoped positions and tied finish identity across replay', async () => {
    const { mx, thread, requests } = await setupRoom();
    thread.rootEvent!.event.sender = USER_ID;
    const reply = message('$reply', 3000, '$root');
    const finish = editReply('$finish', 3000, '$reply', 'completed');
    reply.makeReplaced(finish);
    const replay = new Room(ROOM_ID, mx, USER_ID);
    const read = () => exactThreadReceiptState(replay, USER_ID, '$root', { evidence: 'accepted' });
    const dispatch = () =>
      markThreadAsRead(mx, ROOM_ID, '$root', true, undefined, [reply], { target: finish });
    const pending = deferred<Record<string, never>>();
    requests.mockReturnValueOnce(pending.promise);
    const rejected = dispatch();
    await vi.waitFor(() => expect(requests).toHaveBeenCalled());
    expect(read().readUpToTs).toBeUndefined();
    pending.reject(new Error('receipt not accepted'));
    await rejected;
    expect(read().readUpToTs).toBeUndefined();
    expect(openingRow(replay, '$root', reply)).toBe('$reply');

    const older = message('$older', 2500, '$root');
    const delayed = deferred<Record<string, never>>();
    requests.mockReturnValueOnce(delayed.promise);
    const olderRead = markThreadAsRead(mx, ROOM_ID, '$root', false, undefined, [older]);
    await vi.waitFor(() => expect(requests).toHaveBeenCalledTimes(2));
    const accepted = deferred<Record<string, never>>();
    requests.mockReturnValueOnce(accepted.promise);
    // A same-page Jump reads the same scoped finish as the failed opening.
    const jump = () => markThreadAsRead(mx, ROOM_ID, '$root', true, undefined, [reply]);
    const first = jump();
    await vi.waitFor(() => expect(requests).toHaveBeenCalledTimes(3));
    const concurrent = jump();
    await Promise.resolve();
    accepted.resolve({});
    await Promise.all([first, concurrent]);
    expect(requests).toHaveBeenCalledTimes(3);
    delayed.resolve({});
    await olderRead;
    expect(requests).toHaveBeenLastCalledWith(
      'POST',
      expect.stringMatching(/m\.read\.private\/%24finish$/),
      undefined,
      { thread_id: '$root' }
    );
    expect(read().readPositions.get('$finish')).toBe(3000);
    expect(isAfterThreadReceipt(read(), reply, finish)).toBe(false);
    expect(openingRow(replay, '$root', reply)).toBeNull();
    expect(exactThreadReceiptState(replay, USER_ID, '$root').readUpToTs).toBeUndefined();
    expect(openingRow(replay, '$other', message('$other-reply', 2500, '$other'))).toBe(
      '$other-reply'
    );
    vi.spyOn(mx, 'getRoom').mockReturnValue(replay);
    await jump();
    expect(requests).toHaveBeenCalledTimes(3);
    const main = message('$main', 4000);
    replay.getUnfilteredTimelineSet().addLiveEvent(main, { addToState: false });
    await markMainTimelineAsRead(mx, ROOM_ID, false);
    expect(requests).toHaveBeenCalledTimes(4);
    const nextReplay = new Room(ROOM_ID, mx, USER_ID);
    nextReplay.getUnfilteredTimelineSet().addLiveEvent(main, { addToState: false });
    expect(getMainTimelineReadTs(nextReplay, USER_ID)).toBe(-Infinity);
    expect(isMainTimelineMessageUnread(nextReplay, main, USER_ID)).toBe(true);
    expect(openingRow(nextReplay, '$main', main)).toBeNull();
    expect(openingRow(nextReplay, '$other', message('$other-reply', 2500, '$other'))).toBe(
      '$other-reply'
    );
    expect(read().readUpToTs).toBe(3000);
    vi.mocked(mx.getRoom).mockReturnValue(nextReplay);
    await markThreadAsRead(mx, ROOM_ID, '$main', false, undefined, [], { target: undefined });
    expect(requests).toHaveBeenCalledTimes(4);
  });

  it.each([true, false])(
    'opens from an explicit room read only if accepted (%s)',
    async (accepted) => {
      const { mx, room, thread, requests } = await setupRoom();
      const card = message('$card', 4000);
      room.getUnfilteredTimelineSet().addLiveEvent(card, { addToState: false });
      if (!accepted) requests.mockRejectedValueOnce(new Error('Receipt failed'));
      await markRoomAndThreadsAsRead(mx, ROOM_ID, true);
      expect(requests).toHaveBeenCalledExactlyOnceWith(
        'POST',
        expect.stringMatching(/m\.read\.private\/%24card$/),
        undefined,
        {}
      );

      const replay = new Room(ROOM_ID, mx, USER_ID);
      const reply = message('$reply', 3000, '$root');
      const later = message('$later', 5000, '$root');
      expect(openingRow(replay, '$root', thread.rootEvent!)).toBe(accepted ? null : '$root');
      expect(openingRow(replay, '$root', reply, later)).toBe(accepted ? '$later' : '$reply');
      expect(exactThreadReceiptState(replay, USER_ID, '$root').readUpToTs).toBeUndefined();
      const otherRoom = new Room('!other:example.org', mx, USER_ID);
      expect(acceptedMainReceiptState(otherRoom, USER_ID, []).readUpToTs).toBeUndefined();
    }
  );

  it('does not carry a guest echo or a late signout response into a reload', async () => {
    const { mx, room, requests } = await setupRoom();
    const root = room.findEventById('$root')!;
    const replay = () => openingRow(new Room(ROOM_ID, mx, USER_ID), '$root', root);
    vi.spyOn(mx, 'isGuest').mockReturnValue(true);
    await markMainTimelineAsRead(mx, ROOM_ID, false);
    expect(requests).not.toHaveBeenCalled();
    expect(replay()).toBe('$root');
    vi.mocked(mx.isGuest).mockReturnValue(false);
    const pending = deferred<Record<string, never>>();
    requests.mockReturnValueOnce(pending.promise);
    const sent = markMainTimelineAsRead(mx, ROOM_ID, false);
    await vi.waitFor(() => expect(requests).toHaveBeenCalled());
    expect(openingRow(room, '$root', root)).toBe('$root');
    markClientDeactivated(mx);
    pending.resolve({});
    await sent;
    expect(replay()).toBe('$root');
  });

  it('never posts a main receipt on live link metadata with its referenced root loaded', async () => {
    const { mx, room, requests } = await setupRoom();
    const append = (event: MatrixEvent) => {
      room.getUnfilteredTimelineSet().addLiveEvent(event, { addToState: false });
    };
    const reference = { rel_type: RelationType.Reference, event_id: '$root' };
    append(
      new MatrixEvent({
        ...message('$link', 4000).event,
        type: 'io.mindroom.thread.link',
        content: { v: 1, op: 'link', id: 'a'.repeat(64), 'm.relates_to': reference },
      })
    );
    await markMainTimelineAsRead(mx, ROOM_ID, false);
    expect(requests).toHaveBeenCalledExactlyOnceWith(
      'POST',
      `/rooms/${encodeURIComponent(ROOM_ID)}/receipt/${ReceiptType.Read}/%24root`,
      undefined,
      { thread_id: 'main' }
    );
    requests.mockClear();

    append(
      new MatrixEvent({
        ...message('$unlink', 5000).event,
        type: 'io.mindroom.thread.link',
        content: { v: 1, op: 'unlink', id: 'a'.repeat(64), 'm.relates_to': reference },
      })
    );
    append(
      new MatrixEvent({
        ...message('$opaque', 6000).event,
        type: 'm.room.encrypted',
        content: { ciphertext: 'opaque', [SUPPRESS_PUSH_KEY]: true, 'm.relates_to': reference },
      })
    );
    await markMainTimelineAsRead(mx, ROOM_ID, false);
    expect(requests).not.toHaveBeenCalled();
    expect(room.getLastActiveTimestamp()).toBe(1000);

    const visible = message('$visible', 7000);
    visible.getContent()['m.relates_to'] = reference;
    append(visible);
    await markMainTimelineAsRead(mx, ROOM_ID, false);
    expect(requests).toHaveBeenCalledExactlyOnceWith(
      'POST',
      `/rooms/${encodeURIComponent(ROOM_ID)}/receipt/${ReceiptType.Read}/%24visible`,
      undefined,
      { thread_id: 'main' }
    );
  });

  it('skips link markers by other members when finding the latest message', async () => {
    const { room } = await setupRoom();
    const append = (event: MatrixEvent) =>
      room.getUnfilteredTimelineSet().addLiveEvent(event, { addToState: false });
    append(new MatrixEvent({ ...message('$mine', 2000).event, sender: USER_ID }));
    expect(room.hasUserReadEvent(USER_ID, '$root')).toBe(true);

    const reference = { rel_type: RelationType.Reference, event_id: '$root' };
    const content = { v: 1, op: 'link', id: 'a'.repeat(64), 'm.relates_to': reference };
    append(
      new MatrixEvent({ ...message('$link', 4000).event, type: MINDROOM_THREAD_LINK, content })
    );
    append(
      new MatrixEvent({
        ...message('$sealed', 5000).event,
        type: EventType.RoomMessageEncrypted,
        content: {
          ciphertext: 'opaque',
          [SUPPRESS_PUSH_KEY]: true,
          'm.relates_to': reference,
        },
      })
    );
    expect(room.hasUserReadEvent(USER_ID, '$root')).toBe(true);
    append(message('$later', 6000));
    expect(room.hasUserReadEvent(USER_ID, '$root')).toBe(false);
  });

  it.each([false, true])(
    'keeps an unopened destination unread on a link echo (encrypted: %s)',
    async (encrypted) => {
      const { room, thread } = await setupRoom(PendingEventOrdering.Detached);
      const unread = message('$unread', 3500);
      room.getUnfilteredTimelineSet().addLiveEvent(unread, { addToState: false });
      expect(getThreadUnread(thread, USER_ID)).toBe(true);
      expect(room.hasUserReadEvent(USER_ID, '$unread')).toBe(false);
      const receipt = vi.fn();
      room.on(RoomEvent.Receipt, receipt);
      const threadEcho = vi.spyOn(thread.timelineSet, 'handleRemoteEcho');

      const content = linkRecordContent({ op: 'link', id: 'a'.repeat(64), threadId: thread.id });
      const local = new MatrixEvent({
        ...message('~link', 4000).event,
        sender: USER_ID,
        type: encrypted ? EventType.RoomMessageEncrypted : MINDROOM_THREAD_LINK,
        content: encrypted
          ? {
              ciphertext: 'opaque',
              [SUPPRESS_PUSH_KEY]: true,
              'm.relates_to': content['m.relates_to'],
            }
          : content,
      });
      local.setStatus(EventStatus.SENDING);
      room.addPendingEvent(local, 'link');
      const remote = new MatrixEvent({
        ...local.event,
        event_id: '$linked',
        unsigned: { transaction_id: 'link' },
      });

      await room.addLiveEvents([remote], { addToState: false });

      expect(threadEcho).toHaveBeenCalledWith(local, '~link', '$linked');
      expect(local.status).toBeNull();
      expect(receipt).not.toHaveBeenCalled();
      // SDK placement rejects this reference from the thread after attaching thread metadata.
      // The synthetic-receipt path shared by the thread and pagination must also skip it.
      room.addLocalEchoReceipt(USER_ID, local, ReceiptType.Read);
      expect(receipt).not.toHaveBeenCalled();
      expect(getThreadUnread(thread, USER_ID)).toBe(true);
      expect(room.hasUserReadEvent(USER_ID, '$unread')).toBe(false);
    }
  );

  it.each([false, true])(
    'clears a summary-only thread when marked read (private: %s)',
    async (privateReceipt) => {
      const { mx, thread, requests } = await setupRoom();
      expect(thread.events.some((event) => event.getId() === '$reply')).toBe(false);
      expect(getThreadUnread(thread, USER_ID)).toBe(true);

      await markThreadAsRead(mx, ROOM_ID, '$root', privateReceipt);

      expect(getThreadUnread(thread, USER_ID)).toBe(false);
      expect(requests).toHaveBeenCalledWith(
        'POST',
        `/rooms/${encodeURIComponent(ROOM_ID)}/receipt/${
          privateReceipt ? ReceiptType.ReadPrivate : ReceiptType.Read
        }/%24reply`,
        undefined,
        { thread_id: '$root' }
      );
    }
  );

  it.each([false, true])(
    'clears a summary-only thread when the whole room is marked read (private: %s)',
    async (privateReceipt) => {
      const { mx, thread } = await setupRoom();
      expect(getThreadUnread(thread, USER_ID)).toBe(true);

      await markRoomAndThreadsAsRead(mx, ROOM_ID, privateReceipt);

      expect(getThreadUnread(thread, USER_ID)).toBe(false);
    }
  );

  it('keeps a thread read after the server acknowledges a bundled finish on an earlier reply', async () => {
    const { mx, room, thread, requests } = await setupRoom();
    const answer = message('$answer', 2500, '$root');
    const later = message('$reply', 3000, '$root');
    const finish = new MatrixEvent({
      ...message('$finish', 4000).event,
      content: {
        'm.relates_to': { rel_type: RelationType.Replace, event_id: '$answer' },
        'm.new_content': {
          msgtype: 'm.text',
          body: 'Done',
          'io.mindroom.stream_status': 'completed',
        },
      },
    });
    const acknowledge = (id: string, ts: number) =>
      room.addReceipt(
        new MatrixEvent({
          type: 'm.receipt',
          room_id: ROOM_ID,
          content: { [id]: { [ReceiptType.Read]: { [USER_ID]: { thread_id: '$root', ts } } } },
        })
      );
    thread.addEvents([answer, later], false);
    await vi.waitFor(() => expect(thread.findEventById('$reply')).toBe(later));
    acknowledge('$reply', 3500);
    expect(getThreadUnread(thread, USER_ID)).toBe(false);

    answer.setUnsigned({ 'm.relations': { [RelationType.Replace]: finish.event } });
    expect(thread.findEventById('$finish')).toBeUndefined();
    expect(getThreadUnread(thread, USER_ID)).toBe(true);

    await markThreadAsRead(mx, ROOM_ID, '$root', false);

    expect(requests).toHaveBeenCalledWith(
      'POST',
      `/rooms/${encodeURIComponent(ROOM_ID)}/receipt/${ReceiptType.Read}/%24finish`,
      undefined,
      { thread_id: '$root' }
    );
    expect(getThreadUnread(thread, USER_ID)).toBe(false);
    acknowledge('$finish', 4200);
    expect(thread.getReadReceiptForUserId(USER_ID, true)?.eventId).toBe('$finish');
    expect(getThreadReadState(thread, USER_ID)?.readUpToTs).toBe(4000);
    expect(getThreadUnread(thread, USER_ID)).toBe(false);
  });

  it.each(['none', 'reply', 'finish'])(
    'keeps the click target during a newer %s',
    async (arrival) => {
      const { mx, thread, requests } = await setupRoom();
      thread.replyToEvent!.makeReplaced(editReply('$finish', 4000, '$reply', 'completed'));
      const ownReceipt = vi.spyOn(roomUnread, 'sendOwnReceipt');
      const mainReceipt = deferred<object>();
      requests.mockClear().mockReturnValueOnce(mainReceipt.promise);

      const marking = markThreadAsRead(mx, ROOM_ID, '$root', false);
      await vi.waitFor(() => expect(requests).toHaveBeenCalledOnce());
      if (arrival === 'reply') {
        const reply = message('$new-reply', 4001, '$root');
        thread.addEvents([reply], false);
        await vi.waitFor(() => expect(thread.events.at(-1)).toBe(reply));
      } else if (arrival === 'finish') {
        onTestFinished(keepUnopenedThreadEditsShown(mx));
        const finish = editReply('$new-finish', 4001, '$reply', 'completed');
        thread.addEvents([finish], false);
        await vi.waitFor(() => expect(thread.replyToEvent?.replacingEvent()).toBe(finish));
      }
      mainReceipt.resolve({});
      await marking;

      expect(requests).toHaveBeenNthCalledWith(
        2,
        'POST',
        `/rooms/${encodeURIComponent(ROOM_ID)}/receipt/${ReceiptType.Read}/%24finish`,
        undefined,
        { thread_id: '$root' }
      );
      expect(ownReceipt).toHaveBeenCalledTimes(arrival === 'none' ? 2 : 1);
    }
  );

  it('does not send a detached tail behind a receipt on a newer edit', async () => {
    const { mx, room, thread, requests } = await setupRoom();
    const summary = thread.replyToEvent!;
    summary.makeReplaced(editReply('$correction', 4000, '$reply'));
    thread.rootEvent!.setUnsigned({
      'm.relations': {
        [RelationType.Thread]: {
          count: 2,
          latest_event: summary.event,
          'io.mindroom.latest_reply': message('$detached', 3500, '$root').event,
        },
      },
    });
    room.addReceipt(
      new MatrixEvent({
        type: 'm.receipt',
        room_id: ROOM_ID,
        content: {
          $correction: { [ReceiptType.Read]: { [USER_ID]: { thread_id: '$root', ts: 4500 } } },
        },
      })
    );
    expect(getThreadReadState(thread, USER_ID)?.readUpToTs).toBe(4000);
    await markMainTimelineAsRead(mx, ROOM_ID, false);
    requests.mockClear();

    await markThreadAsRead(mx, ROOM_ID, '$root', false);

    expect(requests).not.toHaveBeenCalled();
  });

  it('reads no reply of a thread whose view shows only its root yet', async () => {
    const { mx, room, thread, requests } = await setupRoom();
    const root = room.findEventById('$root');

    await markThreadAsRead(mx, ROOM_ID, '$root', false, undefined, root ? [root] : []);

    const threadReceipts = requests.mock.calls.filter(
      ([method, path, , body]) =>
        method === Method.Post &&
        String(path).includes('/receipt/') &&
        (body as { thread_id?: string } | undefined)?.thread_id === '$root'
    );
    expect(threadReceipts).toEqual([]);
    expect(getThreadUnread(thread, USER_ID)).toBe(true);
  });

  it('reads a thread up to the reply its view shows, not the newer one it knows', async () => {
    const { mx, room, thread, requests } = await setupRoom();
    const shown = [room.findEventById('$root'), message('$first', 2500, '$root')].filter(
      (event): event is MatrixEvent => !!event
    );

    await markThreadAsRead(mx, ROOM_ID, '$root', false, undefined, shown);

    expect(requests).toHaveBeenCalledWith(
      'POST',
      `/rooms/${encodeURIComponent(ROOM_ID)}/receipt/${ReceiptType.Read}/%24first`,
      undefined,
      { thread_id: '$root' }
    );
    expect(requests).not.toHaveBeenCalledWith(
      'POST',
      expect.stringContaining('%24reply'),
      undefined,
      expect.anything()
    );
    expect(getThreadUnread(thread, USER_ID)).toBe(true);
  });

  it.each([
    { order: 'inverse', inverse: true, unshown: false },
    { order: 'aligned', inverse: false, unshown: false },
    { order: 'inverse with a later unshown reply', inverse: true, unshown: true },
  ])('posts the receipt on the latest tied shown reply ($order)', async ({ inverse, unshown }) => {
    const { mx, thread, requests } = await setupRoom();
    const earlier = message(inverse ? '$z-before' : '$a-before', 3000, '$root');
    const later = message('$reply', 3000, '$root');
    const events = [earlier, later];
    if (unshown) events.push(message('$unshown', 3000, '$root'));
    thread.addEvents(events, false);
    await vi.waitFor(() => expect(thread.events.slice(-events.length)).toEqual(events));
    const shown = inverse ? [later, earlier] : [earlier, later];

    await markThreadAsRead(mx, ROOM_ID, '$root', false, undefined, shown);

    expect(requests).toHaveBeenCalledTimes(2);
    expect(requests).toHaveBeenNthCalledWith(
      2,
      'POST',
      `/rooms/${encodeURIComponent(ROOM_ID)}/receipt/${ReceiptType.Read}/%24reply`,
      undefined,
      { thread_id: '$root' }
    );
  });

  it('posts the receipt on a newer bundled finish of the last rendered tied reply', async () => {
    const { mx, thread, requests } = await setupRoom();
    const earlier = message('$z-before', 3000, '$root');
    const later = message('$reply', 3000, '$root');
    thread.addEvents([earlier, later], false);
    await vi.waitFor(() => expect(thread.events.slice(-2)).toEqual([earlier, later]));
    const finish = editReply('$finish', 4000, '$z-before', 'completed');
    earlier.setUnsigned({ 'm.relations': { [RelationType.Replace]: finish.event } });
    expect(thread.findEventById('$finish')).toBeUndefined();
    expect(getThreadUnread(thread, USER_ID)).toBe(true);

    await markThreadAsRead(mx, ROOM_ID, '$root', false, undefined, [later, earlier]);

    expect(requests).toHaveBeenCalledTimes(2);
    expect(requests).toHaveBeenNthCalledWith(
      2,
      'POST',
      `/rooms/${encodeURIComponent(ROOM_ID)}/receipt/${ReceiptType.Read}/%24finish`,
      undefined,
      { thread_id: '$root' }
    );
    expect(getThreadUnread(thread, USER_ID)).toBe(false);
  });

  it('does not resend a receipt for an already-read summary-only reply', async () => {
    const { mx, requests } = await setupRoom();
    await markThreadAsRead(mx, ROOM_ID, '$root', false);
    requests.mockClear();

    await markThreadAsRead(mx, ROOM_ID, '$root', false);

    expect(requests).not.toHaveBeenCalled();
  });

  it('preserves unread thread replies when only the main timeline is read', async () => {
    const { mx, thread } = await setupRoom();

    await markMainTimelineAsRead(mx, ROOM_ID, false);

    expect(getThreadUnread(thread, USER_ID)).toBe(true);
  });

  it('reads thread replies with an unthreaded receipt, not a main one on a newer event', async () => {
    const { mx, room, thread } = await setupRoom();
    room.getUnfilteredTimelineSet().addLiveEvent(message('$card', 4000), { addToState: false });

    await markMainTimelineAsRead(mx, ROOM_ID, false);
    expect(room.getEventReadUpTo(USER_ID)).toBe('$card');
    expect(getThreadUnread(thread, USER_ID)).toBe(true);

    await markRoomAndThreadsAsRead(mx, ROOM_ID, false);
    expect(getThreadUnread(thread, USER_ID)).toBe(false);
  });

  it('keeps a later reply unread after whole-room marking and history hydration', async () => {
    const { mx, thread } = await setupRoom();
    await markRoomAndThreadsAsRead(mx, ROOM_ID, false);
    expect(getThreadUnread(thread, USER_ID)).toBe(false);

    thread.addEvent(message('$reply', 3000, '$root'), false, false);
    expect(getThreadUnread(thread, USER_ID)).toBe(false);
    thread.addEvent(message('$later', 4000, '$root'), false, false);

    expect(getThreadUnread(thread, USER_ID)).toBe(true);
  });

  it.each([ReceiptType.Read, ReceiptType.ReadPrivate])(
    'honors a synchronized %s receipt on a summary-only reply',
    async (receiptType) => {
      const { room, thread } = await setupRoom();
      room.addReceipt(
        new MatrixEvent({
          type: 'm.receipt',
          room_id: ROOM_ID,
          content: { $reply: { [receiptType]: { [USER_ID]: { thread_id: '$root', ts: 3500 } } } },
        })
      );

      expect(getThreadUnread(thread, USER_ID)).toBe(false);
    }
  );

  it.each([ReceiptType.Read, ReceiptType.ReadPrivate])(
    'uses a newer synchronized %s receipt when an older local receipt is retained',
    async (receiptType) => {
      const { mx, room, thread, requests } = await setupRoom();
      room.addLocalEchoReceipt(USER_ID, message('$previous', 2500, '$root'), receiptType);
      room.addReceipt(
        new MatrixEvent({
          type: 'm.receipt',
          room_id: ROOM_ID,
          content: { $reply: { [receiptType]: { [USER_ID]: { thread_id: '$root', ts: 3500 } } } },
        })
      );

      expect(getThreadUnread(thread, USER_ID)).toBe(false);
      requests.mockClear();
      await markThreadAsRead(mx, ROOM_ID, '$root', receiptType === ReceiptType.ReadPrivate);
      // No thread receipt again. The root, which the server keeps counting in the main timeline
      // after the reader's reply in its thread (mindroom-tuwunel #139), gets its main receipt.
      expect(requests).toHaveBeenCalledOnce();
      expect(requests).toHaveBeenCalledWith(
        'POST',
        `/rooms/${encodeURIComponent(ROOM_ID)}/receipt/${receiptType}/%24root`,
        undefined,
        { thread_id: 'main' }
      );
    }
  );

  it('rejects a receipt for a bundled reply that belongs to another thread', async () => {
    const { room, thread } = await setupRoom();
    thread.addEvent(message('$reply', 3000, '$root'), false, false);
    vi.spyOn(thread, 'replyToEvent', 'get').mockReturnValue(
      message('$foreign', 5000, '$other-root')
    );
    room.addReceipt(
      new MatrixEvent({
        type: 'm.receipt',
        room_id: ROOM_ID,
        content: {
          $foreign: { [ReceiptType.Read]: { [USER_ID]: { thread_id: '$root', ts: 5500 } } },
        },
      })
    );

    expect(getThreadUnread(thread, USER_ID)).toBe(true);
  });
});
