import { Provider, createStore } from 'jotai';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import {
  ClientEvent,
  ConnectionError,
  createClient,
  MatrixError,
  MatrixEvent,
  ReceiptType,
  RelationType,
  Room,
  RoomEvent,
  type IEvent,
} from 'matrix-js-sdk';
import { Feature, ServerSupport } from 'matrix-js-sdk/lib/feature';
import { FeatureSupport, Thread } from 'matrix-js-sdk/lib/models/thread';
import { expect, it, onTestFinished, vi } from 'vitest';
import { createInitializedThreadForRoot } from '../event-store/sdk/threadBootstrapSdk';
import { markClientClosed } from '../matrix/client/closeClient';
import { MatrixClientProvider } from '../matrix/hooks/useMatrixClient';
import { MINDROOM_TOOL_APPROVAL_EVENT } from '../matrix/protocol/toolApproval';
import { keepUnthreadedReceiptEvents } from '../matrix/receiptReadTs';
import { allRoomsAtom } from '../matrix/state/roomList';
import { clearThreadReceiptTargets } from '../matrix/threadReceiptTargets';
import { markThreadAsRead } from '../notifications/readReceipts';
import {
  buildCrossRoomThreadIndexEntry,
  crossRoomThreadIndexAtom,
} from '../threads/cross-room/crossRoomThreadIndex';
import { useCrossRoomThreadIndex } from '../threads/cross-room/useCrossRoomThreadIndex';
import { deferred } from '../threads/open/test-utils/deferred';
import { markActivityRowsRead } from './activityActions';
import { ActivityRowsFeature } from './ActivityRowsFeature';
import { activityNeedsYouAtom, activityRowsAtom } from './activityState';

function ActivityWithIndex() {
  useCrossRoomThreadIndex();
  return <ActivityRowsFeature />;
}

it('clears the Activity approval on an already-read thread when history restores the answer', async () => {
  vi.useFakeTimers();
  const previousThreadSupport = Thread.hasServerSideSupport;
  Thread.hasServerSideSupport = FeatureSupport.Stable;
  const me = '@alice:example.org';
  const mx = createClient({ baseUrl: 'https://example.org', userId: me });
  let renderer: ReactTestRenderer | undefined;
  try {
    const now = Date.now();
    const agent = '@mindroom_code:example.org';
    const roomId = '!approval:example.org';
    vi.spyOn(mx, 'supportsThreads').mockReturnValue(true);
    vi.spyOn(mx.http, 'authedRequest').mockResolvedValue({ chunk: [] });
    mx.canSupport.set(Feature.RelationsRecursion, ServerSupport.Stable);
    const room = new Room(roomId, mx, me, { timelineSupport: true });
    room.updateMyMembership('join');
    mx.store.storeRoom(room);
    mx.reEmitter.reEmit(room, [RoomEvent.Timeline, RoomEvent.Receipt]);
    const mapper = mx.getEventMapper();
    const event = (event_id: string, offset: number, fields: Partial<IEvent>) =>
      mapper({
        event_id,
        room_id: roomId,
        sender: agent,
        type: 'm.room.message',
        origin_server_ts: now + offset,
        ...fields,
      });
    const root = event('$root', -5_000, {
      sender: me,
      content: { msgtype: 'm.text', body: 'Prepare the brief' },
    });
    room.getUnfilteredTimelineSet().addLiveEvent(root, { addToState: false });
    const thread = createInitializedThreadForRoot(room, root);
    const approval = {
      tool_name: 'save_draft',
      arguments: {},
      agent_name: 'code',
      requester_id: me,
      approver_user_id: me,
      approvable: true,
      status: 'pending',
      approval_id: 'approval-1',
      requested_at: new Date(now - 4_000).toISOString(),
      expires_at: new Date(now + 120_000).toISOString(),
      thread_id: '$root',
    };
    const relation = { 'm.relates_to': { rel_type: RelationType.Thread, event_id: '$root' } };
    thread.addEvents(
      [
        event('$ask', -4_000, {
          type: MINDROOM_TOOL_APPROVAL_EVENT,
          content: { ...approval, ...relation },
        }),
        event('$latest', -1_000, {
          content: { msgtype: 'm.text', body: 'The brief is ready', ...relation },
        }),
      ],
      false
    );
    room.addReceipt(
      new MatrixEvent({
        type: 'm.receipt',
        room_id: roomId,
        content: {
          $latest: { [ReceiptType.Read]: { [me]: { thread_id: '$root', ts: now - 500 } } },
        },
      })
    );

    const store = createStore();
    store.set(allRoomsAtom, { type: 'INITIALIZE', rooms: [roomId] });
    const row = () => store.get(activityRowsAtom).rows[0];
    await act(async () => {
      renderer = create(
        <Provider store={store}>
          <MatrixClientProvider value={mx}>
            <ActivityWithIndex />
          </MatrixClientProvider>
        </Provider>
      );
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(250);
    });
    expect(row()).toMatchObject({ kind: 'approval', unread: true, signals: { newCount: 0 } });
    expect(store.get(activityNeedsYouAtom)).toBe(true);

    await act(async () => {
      // This is the SDK path the reconciler uses for a missed event inside the loaded window.
      thread.addEventsAsHistory([
        event('$approved', -2_000, {
          type: MINDROOM_TOOL_APPROVAL_EVENT,
          content: {
            'm.new_content': { ...approval, status: 'approved' },
            'm.relates_to': { rel_type: RelationType.Replace, event_id: '$ask' },
          },
        }),
      ]);
      await vi.advanceTimersByTimeAsync(250); // The index's batch, not Activity's minute refresh.
    });
    expect.soft(row()).toMatchObject({ kind: 'reply', unread: false });
    expect.soft(store.get(activityNeedsYouAtom)).toBe(false);
  } finally {
    await act(async () => renderer?.unmount());
    markClientClosed(mx);
    Thread.hasServerSideSupport = previousThreadSupport;
    vi.restoreAllMocks();
    vi.useRealTimers();
  }
});

it('refreshes unread replies and actors as soon as a receipt target is proven', async () => {
  vi.useFakeTimers();
  const previousThreadSupport = Thread.hasServerSideSupport;
  Thread.hasServerSideSupport = FeatureSupport.Stable;
  const me = '@receipt-reader:example.org';
  const mx = createClient({ baseUrl: 'https://example.org', userId: me });
  onTestFinished(keepUnthreadedReceiptEvents(mx));
  let renderer: ReactTestRenderer | undefined;
  try {
    const now = Date.now();
    const roomId = '!receipts:example.org';
    const earlierSender = '@bob:example.org';
    const laterSender = '@charlie:example.org';
    vi.spyOn(mx, 'supportsThreads').mockReturnValue(true);
    vi.spyOn(mx.http, 'authedRequest').mockResolvedValue({ chunk: [] });
    const room = new Room(roomId, mx, me, { timelineSupport: true });
    room.updateMyMembership('join');
    mx.store.storeRoom(room);
    mx.reEmitter.reEmit(room, [RoomEvent.Receipt]);
    const message = (
      event_id: string,
      sender: string,
      offset: number,
      content: Record<string, unknown> = {}
    ) =>
      new MatrixEvent({
        event_id,
        room_id: roomId,
        sender,
        type: 'm.room.message',
        origin_server_ts: now + offset,
        content: { msgtype: 'm.text', body: event_id, ...content },
      });
    const root = message('$root', me, -5_000);
    room.getUnfilteredTimelineSet().addLiveEvent(root, { addToState: false });
    const thread = createInitializedThreadForRoot(room, root);
    const relation = { 'm.relates_to': { rel_type: RelationType.Thread, event_id: '$root' } };
    thread.addEvents(
      [
        message('$earlier', earlierSender, -3_000, relation),
        message('$later', laterSender, -1_000, relation),
      ],
      false
    );
    const onReceipt = vi.fn();
    mx.on(RoomEvent.Receipt, onReceipt);
    room.addReceipt(
      new MatrixEvent({
        type: 'm.receipt',
        room_id: roomId,
        content: {
          $target: { [ReceiptType.Read]: { [me]: { thread_id: '$root', ts: now - 500 } } },
        },
      })
    );

    // Hold the index fixed so its batched refresh cannot hide a stale Activity row.
    const entry = buildCrossRoomThreadIndexEntry({
      room,
      threadRootId: '$root',
      currentUserId: me,
    });
    if (!entry) throw new Error('Expected the thread to be indexed');
    const store = createStore();
    store.set(crossRoomThreadIndexAtom, (index) => ({
      ...index,
      entries: new Map([[entry.key, entry]]),
      bootstrapped: true,
    }));
    const row = () => store.get(activityRowsAtom).rows[0];
    await act(async () => {
      renderer = create(
        <Provider store={store}>
          <MatrixClientProvider value={mx}>
            <ActivityRowsFeature />
          </MatrixClientProvider>
        </Provider>
      );
    });
    expect(row()).toMatchObject({
      kind: 'reply',
      actorIds: [laterSender, earlierSender],
      signals: { newCount: 2, newSenderIds: [laterSender, earlierSender] },
    });

    await act(async () => {
      mx.emit(
        ClientEvent.Event,
        message('$target', earlierSender, -2_000, {
          'm.new_content': { msgtype: 'm.text', body: 'Corrected earlier reply' },
          'm.relates_to': { rel_type: RelationType.Replace, event_id: '$earlier' },
        })
      );
    });
    expect(onReceipt).toHaveBeenCalledTimes(1);
    expect(Date.now()).toBe(now);
    expect(row()).toMatchObject({
      kind: 'reply',
      actorIds: [laterSender],
      signals: { newCount: 1, newSenderIds: [laterSender] },
    });
  } finally {
    await act(async () => renderer?.unmount());
    markClientClosed(mx);
    clearThreadReceiptTargets(me);
    Thread.hasServerSideSupport = previousThreadSupport;
    vi.restoreAllMocks();
    vi.useRealTimers();
  }
});

it.each([
  ['a lost connection', new ConnectionError('Load failed')],
  ['a server error', new MatrixError({ errcode: 'M_UNKNOWN' }, 502)],
  ['a rate limit', new MatrixError({ errcode: 'M_LIMIT_EXCEEDED' }, 429)],
])(
  'brings a reply back after %s fails its receipt, so marking it again sends it',
  async (_, error) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const previousThreadSupport = Thread.hasServerSideSupport;
    Thread.hasServerSideSupport = FeatureSupport.Stable;
    const me = '@offline-reader:example.org';
    const mx = createClient({ baseUrl: 'https://example.org', userId: me });
    onTestFinished(keepUnthreadedReceiptEvents(mx));
    let renderer: ReactTestRenderer | undefined;
    try {
      const now = Date.now();
      const roomId = '!offline:example.org';
      vi.spyOn(mx, 'supportsThreads').mockReturnValue(true);
      const requests = vi.spyOn(mx.http, 'authedRequest').mockResolvedValue({ chunk: [] });
      const room = new Room(roomId, mx, me, { timelineSupport: true });
      room.updateMyMembership('join');
      mx.store.storeRoom(room);
      mx.reEmitter.reEmit(room, [RoomEvent.Receipt]);
      const message = (event_id: string, sender: string, offset: number, relation = {}) =>
        new MatrixEvent({
          event_id,
          room_id: roomId,
          sender,
          type: 'm.room.message',
          origin_server_ts: now + offset,
          content: { msgtype: 'm.text', body: event_id, ...relation },
        });
      const root = message('$root', me, -5_000);
      room.getUnfilteredTimelineSet().addLiveEvent(root, { addToState: false });
      createInitializedThreadForRoot(room, root).addEvents(
        [
          message('$reply', '@bob:example.org', -1_000, {
            'm.relates_to': { rel_type: RelationType.Thread, event_id: '$root' },
          }),
        ],
        false
      );
      const entry = buildCrossRoomThreadIndexEntry({
        room,
        threadRootId: '$root',
        currentUserId: me,
      });
      if (!entry) throw new Error('Expected the thread to be indexed');
      const store = createStore();
      store.set(crossRoomThreadIndexAtom, (index) => ({
        ...index,
        entries: new Map([[entry.key, entry]]),
        bootstrapped: true,
      }));
      const rows = () => store.get(activityRowsAtom).rows;
      await act(async () => {
        renderer = create(
          <Provider store={store}>
            <MatrixClientProvider value={mx}>
              <ActivityRowsFeature />
            </MatrixClientProvider>
          </Provider>
        );
      });
      expect(rows()[0]).toMatchObject({ kind: 'reply', unread: true });
      requests.mockClear();
      const markAll = async (settle: (response: ReturnType<typeof deferred<object>>) => void) => {
        const response = deferred<object>();
        requests.mockReturnValueOnce(response.promise);
        let read: Promise<void> | undefined;
        await act(async () => {
          read = markActivityRowsRead(mx, rows(), false);
        });
        // Own roots need no queued main read. The reply echoes without advancing the timers.
        expect(rows()[0]).toMatchObject({ unread: false });
        await act(async () => {
          settle(response);
          await read;
        });
      };

      await markAll(({ reject }) => reject(error));
      expect(requests).toHaveBeenCalledTimes(1);
      expect(rows()[0]).toMatchObject({ unread: true, signals: { newCount: 1 } });

      await markAll(({ resolve }) => resolve({}));
      expect(requests).toHaveBeenCalledTimes(2);
      expect(requests.mock.calls[1]).toEqual(requests.mock.calls[0]);
      expect(rows()[0]).toMatchObject({ unread: false, signals: { newCount: 0 } });

      // Nothing is left to send once it reached the server.
      await markThreadAsRead(mx, roomId, '$root', false);
      expect(requests).toHaveBeenCalledTimes(2);
    } finally {
      await act(async () => renderer?.unmount());
      markClientClosed(mx);
      clearThreadReceiptTargets(me);
      Thread.hasServerSideSupport = previousThreadSupport;
      vi.restoreAllMocks();
      vi.useRealTimers();
    }
  }
);
