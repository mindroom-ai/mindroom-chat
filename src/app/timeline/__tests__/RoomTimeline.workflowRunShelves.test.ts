import React from 'react';
import { act } from 'react-test-renderer';
import { afterEach, expect, it } from 'vitest';
import { parseWorkflowRunGraph } from '../../matrix/protocol/workflowFrame';
import { parseWorkflowRunCard } from '../../matrix/protocol/workflowRunContent';
import { getWorkflowRunStore } from '../../messages/live/workflowRunStore';
import {
  AGENT,
  START,
  workflowContent,
} from '../../messages/workflow-run/workflowRunEvents.test-utils';
import { importBeforeTests } from '../../../test/utils/importBeforeTests';
import {
  create,
  createControlledRoomTimelineHarness,
  flushAsyncWork,
  getRenderedEventIds,
  inSameDayMock,
  makeEvent,
  makeRoom,
  makeTimeline,
  matrixClientMock,
  roomTimelineVirtualizerState,
  roomUnreadState,
  threadRenderStateMock,
} from '../test-utils/RoomTimeline.test.shared';

importBeforeTests(() => import('../RoomTimeline'));

const threadId = '$root';
const timelineAgent = AGENT.replace('example.test', 'example.org');
const store = getWorkflowRunStore(matrixClientMock as never);
let renderer: ReturnType<typeof create> | undefined;
afterEach(() => {
  if (renderer) act(() => renderer?.unmount());
  renderer = undefined;
  store.clear();
});

const openTimeline = async ({
  thread = false,
  target,
  unread = false,
  differentDay = false,
}: {
  thread?: boolean;
  target?: string;
  unread?: boolean;
  differentDay?: boolean;
} = {}) => {
  const { RoomTimeline } = await import('../RoomTimeline');
  const Harness = createControlledRoomTimelineHarness(RoomTimeline as never);
  const root = makeEvent(threadId, { ts: START, isThreadRoot: thread });
  const rows = [
    root,
    ...[1, 2].map((index) =>
      makeEvent(`$run${index}`, {
        sender: timelineAgent,
        ts: START + index * 1000 + (index === 2 && differentDay ? 86_400_000 : 0),
        content: workflowContent(index),
        threadRootId: thread ? threadId : undefined,
      })
    ),
  ];
  const timeline = makeTimeline(rows, { backwardToken: null });
  const room = makeRoom({ liveEvents: thread ? [root] : rows });
  if (thread) {
    room.getThread = () =>
      ({
        rootEvent: root,
        events: rows.slice(1),
        getUnfilteredTimelineSet: () => ({
          getLiveTimeline: () => timeline,
          getTimelineForEvent: () => undefined,
        }),
      }) as never;
    threadRenderStateMock.threadEvents = rows;
    threadRenderStateMock.threadEventIndexMapRef.current = new Map(
      rows.map((event, index) => [event.getId(), index])
    );
  }
  if (unread) {
    roomUnreadState.value = true;
    room.getEventReadUpTo = () => '$run1';
  }
  if (differentDay) inSameDayMock.mockImplementation((a, b) => Math.abs(a - b) < 86_400_000);
  roomTimelineVirtualizerState.virtualIndexes = Array.from(
    { length: rows.length + (thread ? 0 : 1) },
    (_, index) => index
  );
  await act(async () => {
    renderer = create(
      React.createElement(Harness, {
        room,
        threadId: thread ? threadId : undefined,
        eventId: target,
      })
    );
    await flushAsyncWork();
  });
  return room;
};

const drawn = () => getRenderedEventIds(renderer!);
const shelves = () => renderer!.root.findAllByProps({ 'data-workflow-run-shelf': '' });

it.each([false, true])(
  'projects one shelf at the first row and reacts to a resumed run (thread=%s)',
  async (thread) => {
    const room = await openTimeline({ thread });
    expect(drawn()).toEqual([threadId, '$run1']);
    expect(shelves()).toHaveLength(1);

    const card = parseWorkflowRunCard(workflowContent(2))!;
    const now = Date.now();
    const meta = {
      ...card,
      status: 'running' as const,
      agent: 'sample',
      threadId: thread ? threadId : null,
      attempt: 2,
      startedAt: now / 1000,
    };
    const snapshot = parseWorkflowRunGraph({})!;
    const sid = `${now}-aaaaaaaa`;
    act(() =>
      store.ingest(room.roomId, timelineAgent, { run: card.run, sid, seq: 1, meta, snapshot }, now)
    );
    expect(drawn()).toEqual([threadId, '$run1', '$run2']);
    expect(shelves()).toHaveLength(0);
    act(() =>
      store.ingest(
        room.roomId,
        timelineAgent,
        {
          run: card.run,
          sid,
          seq: 2,
          meta: { ...meta, status: 'completed', endedAt: now / 1000 + 1 },
          snapshot,
        },
        now + 1000
      )
    );
    expect(drawn()).toEqual([threadId, '$run1']);
    expect(shelves()).toHaveLength(1);
  }
);

it.each([
  { target: '$run2' },
  { thread: true, target: '$run2' },
  { differentDay: true },
  { unread: true },
])('keeps linked or divided workflow rows standalone (%j)', async (options) => {
  await openTimeline(options);
  expect(drawn()).toEqual([threadId, '$run1', '$run2']);
  expect(shelves()).toHaveLength(0);
});
