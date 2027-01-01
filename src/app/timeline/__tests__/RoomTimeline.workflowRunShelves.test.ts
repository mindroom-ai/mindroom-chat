import React from 'react';
import { act } from 'react-test-renderer';
import { afterEach, expect, it, vi } from 'vitest';
import { STREAM_STATUS_KEY } from '../../matrix/protocol/aiRun';
import { SOURCE_KIND_KEY } from '../../matrix/protocol/triggerWake';
import { parseWorkflowRunGraph } from '../../matrix/protocol/workflowFrame';
import { parseWorkflowRunCard } from '../../matrix/protocol/workflowRunContent';
import {
  AGENT,
  START,
  workflowContent,
} from '../../messages/workflow-run/workflowRunEvents.test-utils';
import { SUBMISSION_CONTENT_KEY } from '../../matrix/protocol/submission';
import { MessageLayout } from '../../preferences/settings';
import { toggleReaction } from '../../messages/reactions/reactionToggle';
import { useFindTarget } from '../../shortcuts/findTarget';
import type { useTimelineFind } from '../find/useTimelineFind';
import type { RoomRowsPlace } from '../roomTimelineScroll';
import { importBeforeTests } from '../../../test/utils/importBeforeTests';
import {
  create,
  createControlledRoomTimelineHarness,
  DEFAULT_THREAD_FILTER_STATE,
  flushAsyncWork,
  getClickableByText,
  getRenderedEventIds,
  inSameDayMock,
  makeEvent,
  makeRoom,
  makeTimeline,
  matrixClientMock,
  roomTimelineVirtualizerState,
  roomUnreadState,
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
  inSameDayMock.mockImplementation(() => true);
  roomUnreadState.value = false;
  threadLastActivityTsMapMock.clear();
  vi.mocked(useFindTarget).mockClear();
  vi.mocked(toggleReaction).mockClear();
});

const sampleReactions = { getRelations: () => [makeEvent('$sample-reaction')] };

type ExtraRow = {
  id: string;
  content: Record<string, unknown>;
  sender?: string;
  day?: number;
};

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
  extraRows = [],
  readThrough,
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
  extraRows?: ExtraRow[];
  readThrough?: string;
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
        content: workflowContent(index),
        isThreadRoot: latestFirst,
        threadRootId: thread ? threadId : undefined,
      });
    }),
  ];
  if (replyTo !== undefined)
    rows.push(
      makeEvent('$reply', {
        ts: START + 3000,
        replyTo: replyTo ?? undefined,
        threadRootId: thread ? threadId : undefined,
      })
    );
  extraRows.forEach(({ id, content, sender, day = 0 }, index) => {
    rows.push(
      makeEvent(id, {
        sender: sender ?? timelineAgent,
        ts: START + (runCount + index + 1) * 1000 + day * 86_400_000,
        content,
        threadRootId: thread ? threadId : undefined,
      })
    );
  });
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
        id: threadId,
        rootEvent: root,
        events: rows.slice(1),
        ...(readThrough && {
          serverThreadSummary: { count: rows.length - 1, latest_event: rows.at(-1)!.event },
        }),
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
  if (readThrough) {
    const ts = rows.find((row) => row.getId() === readThrough)!.getTs();
    Object.assign(room, { getLastUnthreadedReceiptFor: () => ({ ts }) });
  }
  if (differentDay || extraRows.some(({ day }) => day))
    inSameDayMock.mockImplementation((a, b) => Math.abs(a - b) < 86_400_000);
  await act(async () => {
    renderer = create(
      React.createElement(Harness, {
        room,
        threadId: thread ? threadId : undefined,
        eventId: target,
        initialViewMode: find && !thread ? 'classic' : 'threaded',
        initialThreadFilterState: latestFirst ? DEFAULT_THREAD_FILTER_STATE : undefined,
        extraProps: { findEnabled: find },
      })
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

const pullRequest = (
  id: string,
  items: object[] = [{ type: 'comment' }],
  truncated = false
): ExtraRow => {
  const payload = JSON.stringify({
    source_type: 'github_pr',
    data: { items },
  });
  return {
    id,
    content: {
      msgtype: 'm.text',
      [SOURCE_KIND_KEY]: 'reactive_trigger',
      body: `Check this PR update.\n<untrusted_event_data>\n${truncated ? payload.slice(0, -8) : payload}\n</untrusted_event_data>`,
    },
  };
};
const workflow = (index: number, status?: Parameters<typeof workflowContent>[1]): ExtraRow => ({
  id: `$run${index}`,
  content: workflowContent(index, status),
});
const quietReply = (target: string): ExtraRow => ({
  id: '$quiet',
  content: {
    msgtype: 'm.text',
    body: 'NO_REPLY',
    [STREAM_STATUS_KEY]: 'completed',
    'm.relates_to': { 'io.mindroom.in_reply_to': { event_id: target } },
  },
});
const disclose = (label: string) => getClickableByText(renderer!, label);
const labels = async () => {
  const { TimelineDisclosure } = await import('../TimelineDisclosure');
  return renderer!.root
    .findAllByType(TimelineDisclosure)
    .flatMap(({ props }) =>
      typeof props.label === 'string' && props.label.includes('PR update') ? [props.label] : []
    );
};

it('opens mixed activity to the original rows and keeps the workflow shelf intact', async () => {
  const summary = '3 PR updates · 3 workflows';
  await openTimeline({
    thread: true,
    extraRows: [
      pullRequest('$first'),
      quietReply('$first'),
      pullRequest('$ci', [{ type: 'comment' }, { type: 'ci_failure' }]),
      workflow(3),
      pullRequest('$last'),
    ],
  });
  expect(await labels()).toEqual([summary]);
  expect(drawn()).toEqual([threadId]);
  expect(shelves()).toHaveLength(0);

  act(() => (disclose(summary).props.onClick as () => void)());
  expect(drawn()).toEqual([threadId, '$run1', '$first', '$quiet', '$ci', '$run3', '$last']);
  expect(shelves()).toHaveLength(1);
  act(() => (shelves()[0]!.findByType('button').props.onClick as () => void)());
  expect(drawn()).toEqual([
    threadId,
    '$run1',
    '$run2',
    '$first',
    '$quiet',
    '$ci',
    '$run3',
    '$last',
  ]);

  act(() => (disclose(summary).props.onClick as () => void)());
  expect(drawn()).toEqual([threadId]);
});

it.each([
  ['changes requested', pullRequest('$boundary', [{ type: 'review', state: 'changes_requested' }])],
  ['truncated payload', pullRequest('$boundary', undefined, true)],
  ['failed workflow', { ...workflow(3, 'failed'), id: '$boundary' }],
  ['running workflow', { ...workflow(3, 'running'), id: '$boundary' }],
  [
    'human message',
    {
      id: '$boundary',
      sender: '@reader:example.org',
      content: { msgtype: 'm.text', body: 'Can we wait for the result?' },
    },
  ],
])('keeps a %s visible between two activity disclosures', async (_name, boundary) => {
  await openTimeline({
    thread: true,
    runCount: 0,
    extraRows: [workflow(1), pullRequest('$before'), boundary, pullRequest('$after'), workflow(2)],
  });
  expect(await labels()).toEqual(['1 PR update · 1 workflow', '1 PR update · 1 workflow']);
  expect(drawn()).toEqual([threadId, '$boundary']);
});

it.each([
  { boundary: 'none', readThrough: undefined, day: 0 },
  { boundary: 'opening receipt', readThrough: '$pr', day: 0 },
  { boundary: 'day divider', readThrough: undefined, day: 1 },
])(
  'keeps a single routine PR wake and its NO_REPLY together ($boundary)',
  async ({ readThrough, day }) => {
    await openTimeline({
      thread: true,
      runCount: 0,
      extraRows: [pullRequest('$pr'), { ...quietReply('$pr'), day }],
      readThrough,
    });
    expect(await labels()).toEqual([]);
    expect(drawn()).toEqual([threadId]);
    expect(disclose('nothing to report')).toBeDefined();
  }
);

it('does not fold adjacent PR wakes across the day divider', async () => {
  await openTimeline({
    thread: true,
    runCount: 0,
    extraRows: [pullRequest('$first'), { ...pullRequest('$tomorrow'), day: 1 }],
  });
  expect(await labels()).toEqual([]);
  expect(drawn()).toEqual([threadId, '$first', '$tomorrow']);
});

it.each([
  { readThrough: threadId, folded: true },
  { readThrough: '$pr', folded: false },
])(
  'only folds rows on the same side of the opening receipt (read through $readThrough)',
  async ({ readThrough, folded }) => {
    await openTimeline({
      thread: true,
      runCount: 0,
      extraRows: [pullRequest('$pr'), workflow(1)],
      readThrough,
    });
    expect(await labels()).toEqual(folded ? ['1 PR update · 1 workflow'] : []);
    expect(drawn()).toEqual(folded ? [threadId] : [threadId, '$pr', '$run1']);
    expect(
      renderer!.root.findAllByProps({ role: 'separator', 'aria-label': 'New Messages' })
    ).toHaveLength(1);
  }
);

it('does not take successful workflows out of a shelf that also contains a failed one', async () => {
  await openTimeline({
    thread: true,
    runCount: 0,
    extraRows: [pullRequest('$before'), workflow(1), workflow(2, 'failed'), pullRequest('$after')],
  });
  expect(await labels()).toEqual([]);
  expect(shelves()).toHaveLength(1);
  expect(drawn()).toEqual([threadId, '$before', '$run1', '$after']);
});

it('does not add an activity disclosure to room timelines', async () => {
  await openTimeline({ extraRows: [pullRequest('$first'), pullRequest('$last'), workflow(3)] });
  expect(await labels()).toEqual([]);
  expect(shelves()).toHaveLength(1);
  expect(drawn()).toEqual([threadId, '$run1', '$first', '$last', '$run3']);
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
