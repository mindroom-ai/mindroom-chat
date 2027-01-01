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
import { SUBMISSION_CONTENT_KEY } from '../../matrix/protocol/submission';
import { SOURCE_KIND_KEY } from '../../matrix/protocol/triggerWake';
import { MessageLayout } from '../../preferences/settings';
import { toggleReaction } from '../../messages/reactions/reactionToggle';
import { useFindTarget } from '../../shortcuts/findTarget';
import type { useTimelineFind } from '../find/useTimelineFind';
import type { RoomRowsPlace, ThreadReadingMemory } from '../roomTimelineScroll';
import { importBeforeTests } from '../../../test/utils/importBeforeTests';
import {
  create,
  createControlledRoomTimelineHarness,
  DEFAULT_THREAD_FILTER_STATE,
  flushAsyncWork,
  getRenderedEventIds,
  inSameDayMock,
  makeEvent,
  makeRoom,
  makeTimeline,
  matrixClientMock,
  roomTimelineVirtualizerState,
  roomUnreadState,
  scrollType,
  settingsState,
  threadLastActivityTsMapMock,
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

importBeforeTests(async () => {
  vi.doUnmock('../../messages/content/MsgTypeRenderers');
  vi.doUnmock('../../rich-text/CustomHtml.css');
  await import('../RoomTimeline');
});

const threadId = '$root';
const timelineAgent = AGENT.replace('example.test', 'example.org');
const store = getWorkflowRunStore(matrixClientMock as never);
let renderer: ReturnType<typeof create> | undefined;
afterEach(() => {
  if (renderer) act(() => renderer?.unmount());
  renderer = undefined;
  store.clear();
  roomUnreadState.value = false;
  threadLastActivityTsMapMock.clear();
  vi.mocked(useFindTarget).mockClear();
  vi.mocked(toggleReaction).mockClear();
});

const sampleReactions = { getRelations: () => [makeEvent('$sample-reaction')] };

const openTimeline = async ({
  thread = false,
  target,
  unread = false,
  latestFirst = false,
  differentDay = false,
  withReaction = false,
  replyTo,
  attachments = false,
  find = false,
  runCount = 2,
  withPr = false,
  firstRunSucceeded = false,
  readingMemory,
  scroller,
}: {
  thread?: boolean;
  target?: string;
  unread?: boolean;
  latestFirst?: boolean;
  differentDay?: boolean;
  withReaction?: boolean;
  replyTo?: string | null;
  attachments?: boolean;
  find?: boolean;
  runCount?: number;
  withPr?: boolean;
  firstRunSucceeded?: boolean;
  readingMemory?: ThreadReadingMemory;
  scroller?: object;
} = {}) => {
  const { RoomTimeline } = await import('../RoomTimeline');
  const Harness = createControlledRoomTimelineHarness(RoomTimeline as never);
  const root = makeEvent(threadId, { ts: START, isThreadRoot: thread });
  const makePhoto = (index: number) => ({
    ...makeEvent(`$photo${index}`, {
      ts: START + (index + 1) * 1000,
      threadRootId: thread ? threadId : undefined,
      content: {
        msgtype: 'm.image',
        body: `photo${index}.png`,
        url: `mxc://example.org/photo${index}`,
        [SUBMISSION_CONTENT_KEY]: {
          id: 'send',
          version: 2,
          index,
          total: 2,
          role: 'attachment',
          more: index === 0,
        },
        ...(thread && { 'm.relates_to': { rel_type: 'm.thread', event_id: threadId } }),
      },
    }),
    isState: () => false,
  });
  const rows = [
    root,
    ...Array.from({ length: attachments ? 2 : runCount }, (_, i) => {
      if (attachments) return makePhoto(i);
      const index = i + 1;
      return makeEvent(`$run${index}`, {
        sender: timelineAgent,
        ts: START + index * 1000 + (index === 2 && differentDay ? 86_400_000 : 0),
        content: workflowContent(
          index,
          withPr && !firstRunSucceeded && index === 1 ? 'failed' : 'completed'
        ),
        isThreadRoot: latestFirst,
        threadRootId: thread ? threadId : undefined,
      });
    }),
  ];
  if (withPr)
    rows.push(
      makeEvent('$pr', {
        sender: timelineAgent,
        ts: START + 3000,
        threadRootId: thread ? threadId : undefined,
        content: {
          msgtype: 'm.text',
          [SOURCE_KIND_KEY]: 'reactive_trigger',
          body: 'Sample update\n<untrusted_event_data>\n{"source_type":"github_pr","data":{"repo":"sample/widgets","number":7,"items":[{"type":"comment"}]}}\n</untrusted_event_data>',
        },
      })
    );
  if (replyTo !== undefined)
    rows.push(
      makeEvent('$reply', {
        ts: START + 3000,
        replyTo: replyTo ?? undefined,
        threadRootId: thread ? threadId : undefined,
      })
    );
  const timeline = makeTimeline(rows, { backwardToken: null });
  const room = makeRoom({
    liveEvents: thread ? [root] : rows,
    threads: latestFirst
      ? rows.slice(1).map((event) => ({ id: event.getId(), rootEvent: event }))
      : [],
  });
  if (latestFirst) {
    // Sort the older run ahead of the newer one, with the unread boundary still between them.
    threadLastActivityTsMapMock.set('$run1', START + 4000);
    threadLastActivityTsMapMock.set('$run2', START + 3000);
  }
  const relations = withReaction
    ? {
        getChildEventsForEvent: (id: string, relationType: string) =>
          id === '$run2' && relationType === 'm.annotation' ? sampleReactions : undefined,
      }
    : undefined;
  Object.assign(room.getUnfilteredTimelineSet(), { relations });
  if (thread) {
    Object.assign(room, { myUserId: room.client.getUserId() });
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
  await act(async () => {
    renderer = create(
      React.createElement(Harness, {
        room,
        threadId: thread ? threadId : undefined,
        eventId: target,
        initialViewMode: find && !thread ? 'classic' : 'threaded',
        initialThreadFilterState: latestFirst ? DEFAULT_THREAD_FILTER_STATE : undefined,
        extraProps: { findEnabled: find, threadReadingMemory: readingMemory },
      }),
      { createNodeMock: (element) => (element.type === scrollType ? scroller : null) }
    );
    await flushAsyncWork();
  });
  return room;
};

const replyEstimate = () => {
  const { count, getItemKey, estimateSize } = roomTimelineVirtualizerState.lastOptions!;
  const index = Array.from({ length: count }, (_, i) => i).find(
    (i) => getItemKey?.(i) === '$reply'
  );
  expect(index).toBeDefined();
  return estimateSize!(index);
};

const drawn = () => getRenderedEventIds(renderer!);
const shelves = () => renderer!.root.findAllByProps({ 'data-workflow-run-shelf': '' });

it('claims a completed receipt next to a PR but leaves the failed receipt out of both folds', async () => {
  await openTimeline({ thread: true, withPr: true });
  expect(shelves()).toHaveLength(0);
  expect(drawn()).toEqual([threadId, '$run1', '$run2']);
  const activity = renderer!.root
    .findByProps({ 'data-message-id': '$run2' })
    .findByProps({ 'data-thread-activity-break': '' });
  const button = activity.findByType('button');
  expect(button.props['aria-expanded']).toBe(false);
  act(() => (button.props.onClick as () => void)());
  expect(button.props['aria-expanded']).toBe(true);
  expect(drawn()).toEqual([threadId, '$run1', '$run2']);
});

it.each([
  { action: 'restores an open activity panel', open: true, target: undefined },
  { action: 'restores a moved activity anchor', open: true, target: undefined, moved: true },
  { action: 'restores a closed activity panel', open: false, target: undefined },
  { action: 'reveals the activity source for a permalink', open: true, target: '$run2' },
])('$action with a saved activity anchor', async ({ open, target, moved }) => {
  const anchor = moved ? '$run1' : '$run2';
  const place = { eventId: '$run2', offset: open ? -250 : -30, activityAnchor: '$run2' } as const;
  const readingMemory = {
    place,
    recalledTurnEventIds: open ? new Set([place.eventId]) : undefined,
    recalledManualExpansion: open
      ? new Map([
          ['disclosure:thread-activity:source:sample/widgets#7:$pr', true],
          ['disclosure:thread-activity:workflows:$run2', true],
          ['disclosure:workflow-receipt:$run2', true],
        ])
      : undefined,
  };
  const scrollBy = vi.fn();
  const height = open ? 400 : 45;
  const row = {
    dataset: { messageId: anchor },
    getAttribute: (name: string) => (name === 'data-message-id' ? anchor : null),
    getBoundingClientRect: () => ({ top: 100, bottom: 100 + height, height }),
  };
  await openTimeline({
    thread: true,
    target,
    withPr: true,
    firstRunSucceeded: moved,
    readingMemory,
    scroller: {
      getBoundingClientRect: () => ({ top: 0, bottom: 600, height: 600 }),
      scrollHeight: 1800,
      scrollTop: 600,
      clientHeight: 600,
      querySelectorAll: (selector: string) => (selector === '[data-message-id]' ? [row] : []),
      querySelector: () => null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      scrollTo: vi.fn(),
      scrollBy,
    },
  });
  const folds = renderer!.root.findAllByProps({ 'data-thread-activity-break': '' });
  if (target) {
    expect(folds).toHaveLength(0);
    expect(drawn()).toContain(anchor);
  } else {
    expect(folds).toHaveLength(1);
    const wrapper = renderer!.root.findByProps({ 'data-thread-activity-anchor': anchor });
    expect(wrapper.props['data-message-id']).toBe(anchor);
    const button = wrapper.findByProps({ 'data-thread-activity-break': '' }).findByType('button');
    expect(button.props['aria-expanded']).toBe(open);
    expect(
      wrapper.findAllByProps({ 'aria-expanded': true }).filter((node) => node.type === 'button')
    ).toHaveLength(open ? 4 : 0);
    expect(scrollBy).toHaveBeenCalledWith({ top: 100 - place.offset, behavior: 'instant' });
  }
});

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

it('groups across the unread boundary when the room shows the latest activity first', async () => {
  const { TimelineViewport } = await import('../TimelineViewport');
  await openTimeline({ unread: true, latestFirst: true });
  expect(renderer!.root.findByType(TimelineViewport).props.latestAtTop).toBe(true);
  expect(shelves()).toHaveLength(1);
  expect(drawn()).toEqual(['$run1', threadId]);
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
    settingsState.messageLayout = MessageLayout.Modern;
    await openTimeline({ thread, replyTo: '$run1' });
    expect(drawn()).toEqual([threadId, '$run1', '$reply']);
    const row = renderer!.root
      .findAllByType(Message)
      .find(({ props }) => props['data-message-id'] === '$reply');
    expect(row?.props.reply).toMatchObject({ props: { replyEventId: '$run1' } });
    const quoted = replyEstimate();
    act(() => renderer?.unmount());
    await openTimeline({ thread, replyTo: null });
    expect(quoted).toBeGreaterThan(replyEstimate());
  }
);

it.each([false, true])(
  'prices a reply to an adjacent attachment member like a reply to its anchor (thread=%s)',
  async (thread) => {
    const { Message } = await import('../../messages/Message');
    settingsState.messageLayout = MessageLayout.Modern;
    await openTimeline({ thread, attachments: true, replyTo: '$photo0' });
    const anchor = replyEstimate();
    act(() => renderer?.unmount());
    await openTimeline({ thread, attachments: true, replyTo: '$photo1' });
    expect(drawn()).toEqual([threadId, '$photo0', '$reply']);
    const row = renderer!.root
      .findAllByType(Message)
      .find(({ props }) => props['data-message-id'] === '$reply');
    expect(row).toBeDefined();
    expect(row?.props.reply).toBeUndefined();
    expect(replyEstimate()).toBe(anchor);
  }
);

it('returns from a thread to the later receipt at the top of an expanded shelf', async () => {
  const { Message } = await import('../../messages/Message');
  const { MessageAside } = await import('../../messages/layout/MessageAside');
  const { useThreadReturnPlace } = await import('../roomTimelineScroll');
  const room = await openTimeline();
  const toggle = shelves()[0]!.findByType('button');
  expect(toggle.props['data-message-id']).toBe('$run1');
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
  } finally {
    act(() => transition.unmount());
  }
});
