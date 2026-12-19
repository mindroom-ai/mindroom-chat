import { MatrixEvent } from 'matrix-js-sdk';
import { createElement, useContext, useLayoutEffect, type ComponentProps } from 'react';
import { act } from 'react-test-renderer';
import { afterEach, expect, it, vi } from 'vitest';
import { ClientConfigProvider } from '../../config/useClientConfig';
import { agentId, roomId, viewerId } from '../../ui-actions/testUtils';
import { importBeforeTests } from '../../../test/utils/importBeforeTests';
import {
  create,
  createControlledRoomTimelineHarness,
  flushAsyncWork,
  getRenderedEventIds,
  makeEvent,
  makeRoom,
  messageContentMock,
  roomTimelineVirtualizerState,
  stateEventsByTypeMock,
  threadRenderStateMock,
} from '../test-utils/RoomTimeline.test.shared';

vi.mock('../../messages/pins/PinHistoryCard', () => ({
  PinHistoryCard: ({ target }: { target: string }) => createElement('span', { 'data-pin': target }),
}));

importBeforeTests(() => import('../RoomTimeline'));
afterEach(() => vi.restoreAllMocks());

const activeRun = async (threadId: string | null) => {
  const activeRuns = await import('../../matrix/hooks/useRoomActiveRuns');
  vi.spyOn(activeRuns, 'useRoomActiveRuns').mockReturnValue({
    runs: [{ agentId, threadId }],
    threads: new Set(threadId ? [threadId] : []),
  });
};

const replyId = '0123456789abcdef0123456789abcdef';
const canvasAndReply = (threadId?: string) => {
  const relation = threadId ? { rel_type: 'm.thread', event_id: threadId } : undefined;
  const event = (id: string, ts: number, content: Record<string, unknown>) =>
    new MatrixEvent({
      event_id: id,
      room_id: roomId,
      type: 'm.room.message',
      sender: agentId,
      origin_server_ts: ts,
      content: { 'm.relates_to': relation, ...content },
    }) as unknown as ReturnType<typeof makeEvent>;
  return [
    event('$answer', 2, {
      msgtype: 'm.text',
      body: 'Answer',
      'io.mindroom.reply_id': replyId,
      'io.mindroom.stream_status': 'streaming',
    }),
    event('$canvas', 180_000, {
      msgtype: 'm.notice',
      body: 'Canvas',
      'io.mindroom.ui_action': {
        version: 1,
        action: 'show_canvas',
        requester_id: viewerId,
        agent_user_id: agentId,
        room_id: roomId,
        thread_id: threadId ?? null,
        reply_id: replyId,
        inline: true,
        canvas: { title: 'Choice', html: '<p>Choice</p>' },
      },
    }),
  ] as const;
};

const joinedRoom = (room: ReturnType<typeof makeRoom>) =>
  Object.assign(room, { myUserId: viewerId, getMember: () => ({ membership: 'join' }) });

const openTimeline = async (props: {
  room: ReturnType<typeof makeRoom>;
  threadId?: string;
  forkAt?: string;
}) => {
  const { RoomTimeline } = await import('../RoomTimeline');
  const Harness = createControlledRoomTimelineHarness(RoomTimeline as never);
  const tree = createElement(ClientConfigProvider, { value: {} }, createElement(Harness, props));
  let renderer!: ReturnType<typeof create>;
  await act(async () => {
    renderer = create(tree);
    await flushAsyncWork();
  });
  return renderer;
};

const threadThroughCanvas = () => {
  const threadId = '$thread';
  const root = makeEvent(threadId, { isThreadRoot: true, ts: 1 });
  const rows = [root, ...canvasAndReply(threadId)];
  const next = makeEvent('$next', { threadRootId: threadId, sender: agentId, ts: 180_001 });
  const room = joinedRoom(makeRoom({ liveEvents: [root] }));
  room.createThread(threadId, root, [...rows.slice(1), next]);
  return { room, threadId, rows, next };
};

const showThreadRows = (rows: ReturnType<typeof makeEvent>[]) => {
  threadRenderStateMock.threadEvents = rows;
  threadRenderStateMock.threadEventIndexMapRef.current = new Map(
    rows.map((row, index) => [row.getId(), index])
  );
};

it('keeps a live bound notice visible in a read-only fork draft through that notice', async () => {
  const { room, threadId, rows, next } = threadThroughCanvas();
  await activeRun(threadId);
  threadRenderStateMock.ownThreadEvents = [...rows, next];
  threadRenderStateMock.forkPointIndex = 2;
  showThreadRows(rows);
  const renderer = await openTimeline({ room, threadId, forkAt: '$canvas' });
  expect(getRenderedEventIds(renderer)).toEqual(['$thread', '$answer', '$canvas']);
});

it('keeps an imported pin and its tile height while its Canvas notice parks', async () => {
  await activeRun(null);
  for (const [type, content] of [
    ['m.room.create', {}],
    [
      'io.mindroom.import_history',
      {
        version: 1,
        pins: [{ id: 'pin', after: '$canvas', target: '$root', at: 180_001, actor: viewerId }],
        pin_batches: [],
        setup: [],
      },
    ],
  ] as const) {
    stateEventsByTypeMock.set(type, [makeEvent('$state', { type, stateKey: '', content })]);
  }
  const root = makeEvent('$root', { ts: 1 });
  const room = joinedRoom(makeRoom({ liveEvents: [root, ...canvasAndReply()] }));
  const renderer = await openTimeline({ room });
  expect(getRenderedEventIds(renderer)).toEqual(['$root', '$answer']);
  const options = roomTimelineVirtualizerState.lastOptions!;
  const index = Array.from({ length: options.count }, (_, i) => i).find(
    (i) => options.getItemKey?.(i) === '$canvas'
  );
  expect(index).toBeDefined();
  expect(
    renderer.root.findByProps({ 'data-virtual-index': index }).findByProps({ 'data-pin': '$root' })
  ).toBeDefined();
  expect(options.estimateSize?.(index)).toBeGreaterThan(0);
});

it('invalidates the old header measurement below a Canvas notice moved into its thread answer', async () => {
  const { TimelineViewport } = await import('../TimelineViewport');
  const { InlineCanvasPlacementContext } =
    await import('../../messages/canvas/inlineCanvasPlacement');
  const { room, threadId, rows, next } = threadThroughCanvas();
  showThreadRows([...rows, next]);
  let draw: (() => void) | undefined;
  function Answer() {
    const placement = useContext(InlineCanvasPlacementContext);
    useLayoutEffect(() => {
      if (placement?.byReply.get('$answer')?.has('$canvas')) {
        draw = () => {
          placement.slots.register(
            '$canvas',
            { kind: 'answer', node: {} as HTMLDivElement },
            () => false
          );
        };
      }
    }, [placement]);
    return null;
  }
  messageContentMock.render = (id) => (id === '$answer' ? createElement(Answer) : null);
  const renderer = await openTimeline({ room, threadId });
  expect(getRenderedEventIds(renderer)).toContain('$canvas');
  const { scroll } = renderer.root.findByType(TimelineViewport).props as ComponentProps<
    typeof TimelineViewport
  >;
  scroll.bottomFollow.disarm();
  const virtualizer = roomTimelineVirtualizerState.lastInstance!;
  const cached = virtualizer.itemSizeCache as Map<string, number>;
  cached.clear();
  const keys = [...rows, next].map((row) => row.getId());
  virtualizer.measurementsCache = keys.map((key, index) => {
    cached.set(key, 40);
    return { key, index, size: 40, start: index * 40, end: (index + 1) * 40, lane: 0 };
  });
  roomTimelineVirtualizerState.firstVisibleKey = '$next';
  // Keep the ledger's post-paint anchor cleanup out of the synchronous fixture frame.
  vi.spyOn(globalThis, 'requestAnimationFrame').mockReturnValue(0);
  expect(draw).toBeDefined();
  act(() => draw?.());
  expect(getRenderedEventIds(renderer)).not.toContain('$canvas');
  expect(cached.has('$next')).toBe(false);
});
