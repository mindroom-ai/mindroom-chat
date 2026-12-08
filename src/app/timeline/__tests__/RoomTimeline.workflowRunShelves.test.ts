import React from 'react';
import { act } from 'react-test-renderer';
import { afterEach, expect, it, vi } from 'vitest';
import { parseWorkflowRunGraph } from '../../matrix/protocol/workflowFrame';
import { parseWorkflowRunCard } from '../../matrix/protocol/workflowRunContent';
import {
  AGENT,
  START,
  workflowContent,
} from '../../messages/workflow-run/workflowRunEvents.test-utils';
import { toggleReaction } from '../../messages/reactions/reactionToggle';
import { useFindTarget } from '../../shortcuts/findTarget';
import type { useTimelineFind } from '../find/useTimelineFind';
import type { RoomRowsPlace } from '../roomTimelineScroll';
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
import { getWorkflowRunStore } from '../../messages/live/workflowRunStore';

vi.mock('../../shortcuts/findTarget', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../shortcuts/findTarget')>()),
  useFindTarget: vi.fn(),
}));
vi.mock('../../messages/reactions/reactionToggle', () => ({
  toggleReaction: vi.fn(async () => undefined),
}));

importBeforeTests(() => import('../RoomTimeline'));

const threadId = '$root';
const timelineAgent = AGENT.replace('example.test', 'example.org');
const store = getWorkflowRunStore(matrixClientMock as never);
let renderer: ReturnType<typeof create> | undefined;
afterEach(() => {
  if (renderer) act(() => renderer?.unmount());
  renderer = undefined;
  store.clear();
  vi.mocked(useFindTarget).mockClear();
  vi.mocked(toggleReaction).mockClear();
});

const openTimeline = async ({
  thread = false,
  target,
  unread = false,
  differentDay = false,
  withReaction = false,
  withReply = false,
  find = false,
  runCount = 2,
}: {
  thread?: boolean;
  target?: string;
  unread?: boolean;
  differentDay?: boolean;
  withReaction?: boolean;
  withReply?: boolean;
  find?: boolean;
  runCount?: number;
} = {}) => {
  const { RoomTimeline } = await import('../RoomTimeline');
  const Harness = createControlledRoomTimelineHarness(RoomTimeline as never);
  const root = makeEvent(threadId, { ts: START, isThreadRoot: thread });
  const rows = [
    root,
    ...Array.from({ length: runCount }, (_, i) => {
      const index = i + 1;
      return makeEvent(`$run${index}`, {
        sender: timelineAgent,
        ts: START + index * 1000 + (index === 2 && differentDay ? 86_400_000 : 0),
        content: workflowContent(index),
        threadRootId: thread ? threadId : undefined,
      });
    }),
  ];
  if (withReply)
    rows.push(
      makeEvent('$reply', {
        ts: START + 3000,
        replyTo: '$run1',
        threadRootId: thread ? threadId : undefined,
      })
    );
  const timeline = makeTimeline(rows, { backwardToken: null });
  const room = makeRoom({ liveEvents: thread ? [root] : rows });
  const relations = withReaction
    ? {
        getChildEventsForEvent: (id: string, relationType: string) =>
          id === '$run2' && relationType === 'm.annotation' ? sampleReactions : undefined,
      }
    : undefined;
  Object.assign(room.getUnfilteredTimelineSet(), { relations });
  if (thread) {
    room.getThread = () =>
      ({
        rootEvent: root,
        events: rows.slice(1),
        getUnfilteredTimelineSet: () => ({
          getLiveTimeline: () => timeline,
          getTimelineForEvent: () => undefined,
          relations,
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
        initialViewMode: find && !thread ? 'classic' : 'threaded',
        extraProps: { findEnabled: find },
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

it.each([
  { thread: false, stop: 'close' },
  { thread: false, stop: 'clear' },
  { thread: true, stop: 'close' },
  { thread: true, stop: 'clear' },
])(
  'keeps the last workflow result visible after $stop (thread=$thread)',
  async ({ thread, stop }) => {
    // This timeline renderer has no DOM; open Find through its registered shortcut handler.
    vi.stubGlobal('HTMLElement', class {});
    Object.assign(document, { addEventListener: vi.fn(), removeEventListener: vi.fn() });
    const { TimelineViewport } = await import('../TimelineViewport');
    await openTimeline({ thread, find: true, runCount: 4 });
    expect(drawn()).toEqual([threadId, '$run1']);
    const find = () =>
      renderer!.root.findByType(TimelineViewport).props.find as ReturnType<typeof useTimelineFind>;
    const target = vi.mocked(useFindTarget).mock.lastCall?.[0];
    act(() => {
      expect(target?.handlers.open()).toBe(true);
    });
    act(() => find().bar.onQueryChange('Example workflow 4'));
    expect(find().revealRequest?.eventId).toBe('$run4');
    act(() => find().bar.onQueryChange('Example workflow 2'));
    expect(find().bar.matchCount).toBe(1);
    expect(find().revealRequest?.eventId).toBe('$run2');
    expect(drawn()).toEqual([threadId, '$run1', '$run2', '$run3', '$run4']);
    expect(shelves()).toHaveLength(0);

    act(() => {
      if (stop === 'close') find().bar.onClose();
      else find().bar.onQueryChange('');
    });
    expect(find().revealRequest).toBeUndefined();
    // The last result stays standalone; the other consecutive runs can group again.
    expect(drawn()).toEqual([threadId, '$run1', '$run2', '$run3']);
    expect(shelves()).toHaveLength(1);
  }
);

const sampleReactions = { getRelations: () => [makeEvent('$sample-reaction')] };

it.each([false, true])(
  'restores the later member’s message actions and reactions (thread=%s)',
  async (thread) => {
    const { Message } = await import('../../messages/Message');
    await openTimeline({ thread, withReaction: true });
    expect(drawn()).toEqual([threadId, '$run1']);
    const toggle = shelves()[0]!.findByType('button');
    act(() => (toggle.props.onClick as () => void)());
    expect(drawn()).toEqual([threadId, '$run1', '$run2']);
    const message = renderer!.root
      .findAllByType(Message)
      .find((node) => node.props['data-message-id'] === '$run2');
    expect(message?.props).toMatchObject({
      embedded: true,
      canDelete: true,
      canSendReaction: true,
      relations: sampleReactions,
    });
    expect(message?.props.reactions).toMatchObject({
      props: {
        children: expect.arrayContaining([
          expect.objectContaining({
            props: expect.objectContaining({
              event: message?.props.mEvent,
              relations: sampleReactions,
            }),
          }),
        ]),
      },
    });
    const react = message?.props.onReactionToggle as NonNullable<
      React.ComponentProps<typeof Message>['onReactionToggle']
    >;
    await act(async () => react('👍'));
    expect(toggleReaction).toHaveBeenCalledWith(
      matrixClientMock,
      expect.objectContaining({
        targetEventId: '$run2',
        key: '👍',
        threadId: thread ? threadId : undefined,
      })
    );
  }
);

it.each([false, true])(
  'quotes the specific run instead of its shelf summary (thread=%s)',
  async (thread) => {
    const { Message } = await import('../../messages/Message');
    await openTimeline({ thread, withReply: true });
    expect(drawn()).toEqual([threadId, '$run1', '$reply']);
    const row = renderer!.root
      .findAllByType(Message)
      .find(({ props }) => props['data-message-id'] === '$reply');
    expect(row?.props.reply).toMatchObject({ props: { replyEventId: '$run1' } });
  }
);

it('returns from a thread to the later receipt at the top of an expanded shelf', async () => {
  const { Message } = await import('../../messages/Message');
  const { MessageAside } = await import('../../messages/layout/MessageAside');
  const { useThreadReturnPlace } = await import('../roomTimelineScroll');
  const room = await openTimeline();
  const toggle = shelves()[0]!.findByType('button');
  const collapsedAnchor = toggle.props['data-message-id'];
  act(() => (toggle.props.onClick as () => void)());

  // Give the actual message-ID owners room-row rectangles, with the shelf header above the pane.
  const scroller = {
    scrollTop: 800,
    scrollHeight: 2000,
    clientHeight: 500,
    getBoundingClientRect: () => ({ top: 100 }),
    querySelectorAll: () =>
      renderer!.root
        .findAll(
          (node) => node.type === Message || node.type === MessageAside || node.type === 'button'
        )
        .flatMap((node) => {
          const id = node.props['data-message-id'] as string | undefined;
          if (id !== '$run1' && id !== '$run2') return [];
          const top = id === '$run2' ? 95 : -300;
          const bottom = node.type === MessageAside || id === '$run2' ? 260 : 80;
          return [{ getAttribute: () => id, getBoundingClientRect: () => ({ top, bottom }) }];
        }),
  } as unknown as HTMLElement;
  const scrollRef = { current: scroller };
  const memoryRef: { current: RoomRowsPlace | undefined } = { current: undefined };
  const places: (RoomRowsPlace | undefined)[] = [];
  function View({ thread }: { thread?: string }) {
    places.push(
      useThreadReturnPlace({
        memoryRef,
        roomId: room.roomId,
        threadId: thread,
        eventId: undefined,
        roomRowsShown: !thread,
        latestAtTop: true,
        scrollRef,
      })
    );
    return null;
  }
  let transition!: ReturnType<typeof create>;
  act(() => {
    transition = create(React.createElement(View, { key: 'room' }));
  });
  try {
    act(() => transition.update(React.createElement(View, { key: 'thread', thread: '$run2' })));
    const expectedPlace = { roomId: room.roomId, eventId: '$run2', offset: -5 };
    expect(memoryRef.current).toEqual(expectedPlace);
    act(() => transition.update(React.createElement(View, { key: 'back' })));
    expect(places.at(-1)).toEqual(expectedPlace);
    expect(collapsedAnchor).toBe('$run1');
  } finally {
    act(() => transition.unmount());
  }
});
