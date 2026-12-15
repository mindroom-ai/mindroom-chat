import { Provider, createStore } from 'jotai';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import {
  createClient,
  MatrixEvent,
  ReceiptType,
  RelationType,
  Room,
  RoomEvent,
  type IEvent,
} from 'matrix-js-sdk';
import { Feature, ServerSupport } from 'matrix-js-sdk/lib/feature';
import { FeatureSupport, Thread } from 'matrix-js-sdk/lib/models/thread';
import { expect, it, vi } from 'vitest';
import { createInitializedThreadForRoot } from '../event-store/sdk/threadBootstrapSdk';
import { markClientClosed } from '../matrix/client/closeClient';
import { MatrixClientProvider } from '../matrix/hooks/useMatrixClient';
import { MINDROOM_TOOL_APPROVAL_EVENT } from '../matrix/protocol/toolApproval';
import { allRoomsAtom } from '../matrix/state/roomList';
import { useCrossRoomThreadIndex } from '../threads/cross-room/useCrossRoomThreadIndex';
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
