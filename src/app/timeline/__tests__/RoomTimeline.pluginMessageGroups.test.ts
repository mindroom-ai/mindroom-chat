import { EventEmitter } from 'node:events';
import React from 'react';
import { MatrixEventEvent } from 'matrix-js-sdk';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { setKnownMindroomAgents } from '../../matrix/protocol/agentTrustStore';
import { AI_RUN_METADATA_KEY } from '../../matrix/protocol/aiRun';
import { SILENT_SCHEDULE_TRIGGER_EVENT_TYPE } from '../../matrix/protocol/silentScheduleRun';
import type { MessageProps } from '../../messages/Message';
import type { PluginEvent } from '../../plugins/messageRenderers';
import { importBeforeTests } from '../../../test/utils/importBeforeTests';
import {
  act,
  create,
  createControlledRoomTimelineHarness,
  DEFAULT_THREAD_FILTER_STATE,
  flushAsyncWork,
  getRenderedEventIds,
  groupRendererMock,
  inSameDayMock,
  makeEvent,
  makeRoom,
  makeTimeline,
  matrixClientMock,
  navigateRoomThreadMock,
  roomTimelineVirtualizerState,
  threadLastActivityTsMapMock,
  threadRenderStateMock,
  timeDayMonthYearMock,
} from '../test-utils/RoomTimeline.test.shared';

const getMessage = async () => (await import('../../messages/Message')).Message;
const importRealMessage = () =>
  vi.importActual<typeof import('../../messages/Message')>('../../messages/Message');

// The Node harness has no DOM focus or hover, and react-aria installs focus listeners on import.
vi.mock('react-aria', () => ({
  useFocusWithin: () => ({ focusWithinProps: {} }),
  useHover: () => ({ hoverProps: {}, isHovered: false }),
}));
// The reaction viewer imports the sheet's separate react-aria overlay hooks.
vi.mock('../../ui/BottomSheet', () => ({ BottomSheet: () => null }));
// The portal module looks up its host at load time, but the Node document has no elements.
vi.mock('../../lib/portalOverlay', () => ({
  portalContainer: undefined,
  holdModalSheet: () => () => undefined,
  modalSheetOpen: () => false,
  hasBlockingPortalOverlay: () => false,
}));
vi.mock('../../messages/viewers/TextViewer', () => ({ TextViewer: () => null }));
vi.mock('../../messages/viewers/EventSourceViewer', () => ({ EventSourceViewer: () => null }));
vi.mock('../../messages/edit/MessageEditor', () => ({ MessageEditor: () => null }));
vi.mock('../../bug-reports/MessageBugReportItem', () => ({
  MessageBugReportItem: () => null,
  useCanReportMessageBug: () => false,
}));

importBeforeTests(async () => {
  // Keep the timeline harness's Message double and fill in what the real row needs.
  const roomHelpers = await import('../../matrix/room');
  vi.doMock('../../matrix/room', () => ({ ...roomHelpers, getMemberAvatarMxc: () => undefined }));
  vi.doUnmock('../../messages/layout/layout');
  await import('../RoomTimeline');
  await importRealMessage();
});

const rootId = '$root';
const agent = '@mindroom_sample:example.org';
const viewer = '@alice:example.org';
const row = (id: string, options: Parameters<typeof makeEvent>[1] = {}) =>
  makeEvent(id, {
    sender: agent,
    content: { msgtype: 'm.text', body: id, batch: 'sample' },
    ...options,
  });
const group = ({ events }: { events: readonly PluginEvent[] }) =>
  React.createElement('div', { 'data-group': events.map(({ content }) => content.body).join(' ') });

let view: ReturnType<typeof create>;
beforeEach(() => {
  groupRendererMock.renderer = {
    match: (event) => event.content.batch === 'sample',
    Component: () => null,
    group: { key: () => 'sample', Component: group },
  };
});
afterEach(() => {
  if (view) act(() => view.unmount());
  setKnownMindroomAgents(viewer, new Set());
  vi.restoreAllMocks();
  threadLastActivityTsMapMock.clear();
});

const mount = async (
  events: ReturnType<typeof row>[],
  options: { thread?: boolean; latestAtTop?: boolean; forkAt?: string } = {}
) => {
  const { thread = false, latestAtTop = false, forkAt } = options;
  const { RoomTimeline } = await import('../RoomTimeline');
  const Harness = createControlledRoomTimelineHarness(RoomTimeline as never);
  const root = makeEvent(rootId, { isThreadRoot: thread });
  const liveEvents = [root, ...events];
  const timeline = makeTimeline(liveEvents, { backwardToken: null });
  const room = Object.assign(
    makeRoom({
      liveEvents: thread ? [root] : liveEvents,
      threads: latestAtTop ? events.map((event) => ({ id: event.getId(), rootEvent: event })) : [],
    }),
    { myUserId: viewer }
  );
  const relations = { getChildEventsForEvent: () => undefined };
  Object.assign(room.getUnfilteredTimelineSet(), { relations });
  if (thread) {
    room.getThread = (id) =>
      id === rootId
        ? ({
            rootEvent: root,
            events,
            getUnfilteredTimelineSet: () => ({
              getLiveTimeline: () => timeline,
              getTimelineForEvent: () => undefined,
              relations,
            }),
          } as never)
        : null;
    threadRenderStateMock.threadEvents = liveEvents;
    threadRenderStateMock.threadEventIndexMapRef.current = new Map(
      liveEvents.map((event, index) => [event.getId(), index])
    );
    if (forkAt)
      threadRenderStateMock.forkPointIndex =
        threadRenderStateMock.threadEventIndexMapRef.current.get(forkAt);
  }
  if (latestAtTop) threadLastActivityTsMapMock.set(events[0]!.getId(), 1000);
  const element = (eventId?: string) =>
    React.createElement(Harness, {
      room,
      eventId,
      threadId: thread ? rootId : undefined,
      forkAt,
      initialThreadFilterState: latestAtTop ? DEFAULT_THREAD_FILTER_STATE : undefined,
      initialViewMode: latestAtTop ? 'threaded' : 'classic',
    });
  await act(async () => {
    view = create(element());
    await flushAsyncWork();
  });
  return async (eventId?: string) =>
    act(async () => {
      view.update(element(eventId));
      await flushAsyncWork();
    });
};
const drawn = () => getRenderedEventIds(view);
const groups = () =>
  view.root
    .findAll((node) => node.type === 'div' && typeof node.props['data-group'] === 'string')
    .map((node) => node.props['data-group'] as string);

it('keeps room messages separate across a silent scheduled wake without rendering it', async () => {
  await mount([
    row('$head'),
    row('$wake', {
      type: SILENT_SCHEDULE_TRIGGER_EVENT_TYPE,
      content: { 'io.mindroom.silent_scheduled': true },
    }),
    row('$tail'),
  ]);
  expect(drawn()).toEqual([rootId, '$head', '$tail']);
  expect(groups()).toEqual([]);
});

it('reprojects a room wake and its group boundary on trust changes without a timeline event', async () => {
  const sender = '@helper:example.org';
  await mount([
    row('$head', { ts: 1 }),
    row('$wake', {
      sender,
      ts: 2,
      type: SILENT_SCHEDULE_TRIGGER_EVENT_TYPE,
      content: { 'io.mindroom.silent_scheduled': true },
    }),
    row('$tail', { ts: 3 }),
  ]);
  expect(groups()).toEqual(['$head $tail']);

  act(() => setKnownMindroomAgents(viewer, new Set([sender])));
  expect(groups()).toEqual([]);
  expect(drawn()).toEqual([rootId, '$head', '$tail']);

  act(() => setKnownMindroomAgents(viewer, new Set()));
  expect(groups()).toEqual(['$head $tail']);
});

it.each(['clear', 'encrypted'] as const)(
  'preserves a cached %s thread wake as a group boundary when discovery grants trust',
  async (kind) => {
    const { loadLatestCachedThreadEvents } = await import('../../event-store/cache/db');
    const renderState = await import('../useThreadRenderState');
    const actual = await vi.importActual<typeof renderState>('../useThreadRenderState');
    vi.spyOn(renderState, 'useThreadRenderState').mockImplementation(actual.useThreadRenderState);

    const sender = '@helper:example.org';
    const root = Object.assign(new EventEmitter(), makeEvent(rootId, { isThreadRoot: true }));
    const room = Object.assign(makeRoom({ liveEvents: [root] }), { myUserId: viewer });
    Object.assign(room, { client: Object.assign(new EventEmitter(), room.client) });
    Object.assign(room.getUnfilteredTimelineSet(), {
      relations: { getChildEventsForEvent: () => undefined },
    });
    const clearContent = { msgtype: 'm.text', body: '$wake', 'io.mindroom.silent_scheduled': true };
    const wake = Object.assign(
      new EventEmitter(),
      row('$wake', {
        sender,
        threadRootId: rootId,
        ts: 2,
        type: kind === 'encrypted' ? 'm.room.encrypted' : 'm.room.message',
        content: kind === 'encrypted' ? { ciphertext: 'sample' } : clearContent,
      })
    );
    const replies = [
      Object.assign(new EventEmitter(), row('$head', { threadRootId: rootId, ts: 1 })),
      wake,
      Object.assign(new EventEmitter(), row('$tail', { threadRootId: rootId, ts: 3 })),
    ];
    const cachedEvents = [root, ...replies];
    matrixClientMock.getEventMapper.mockReturnValue((raw: { event_id: string }) =>
      cachedEvents.find((event) => event.getId() === raw.event_id)
    );
    vi.mocked(loadLatestCachedThreadEvents).mockResolvedValueOnce({
      events: replies.map((event) => event.event),
      rootEvent: root.event,
      hasMoreBefore: false,
      snapshotComplete: true,
      tailLoaded: true,
    });
    const { RoomTimeline } = await import('../RoomTimeline');
    const Harness = createControlledRoomTimelineHarness(RoomTimeline as never);
    await act(async () => {
      view = create(React.createElement(Harness, { room, threadId: rootId }));
      await flushAsyncWork(20);
    });
    expect(drawn()).toEqual([rootId, '$head', '$wake', '$tail']);
    expect(groups()).toEqual([]);

    if (kind === 'encrypted') {
      await act(async () => {
        wake.getType = () => 'm.room.message';
        wake.getContent = wake.getOriginalContent = () => clearContent;
        wake.emit(MatrixEventEvent.Decrypted, wake);
        for (const [name, listener] of matrixClientMock.on.mock.calls) {
          if (name === MatrixEventEvent.Decrypted) (listener as (event: typeof wake) => void)(wake);
        }
        await flushAsyncWork();
      });
    }
    act(() => setKnownMindroomAgents(viewer, new Set([sender])));
    expect(drawn()).not.toContain('$wake');
    expect(groups()).toEqual([]);
    expect(drawn()).toEqual([rootId, '$head', '$tail']);

    act(() => setKnownMindroomAgents(viewer, new Set()));
    expect(drawn()).toEqual([rootId, '$head', '$wake', '$tail']);
    expect(groups()).toEqual([]);
  }
);

it.each([false, true])(
  'replans custom-agent groups around a steered seam when trust changes (thread: %s)',
  async (thread) => {
    const sender = '@helper:example.org';
    const options = { sender, threadRootId: thread ? rootId : undefined };
    groupRendererMock.renderer!.trust = 'server';
    await mount(
      [
        row('$head', {
          ...options,
          content: {
            msgtype: 'm.text',
            body: '$head',
            batch: 'sample',
            'io.mindroom.stream_status': 'completed',
            [AI_RUN_METADATA_KEY]: { version: 1, status: 'completed', ended_for: 'steer' },
          },
        }),
        row('$tail', options),
      ],
      { thread }
    );
    expect(groups()).toEqual(['$head $tail']);

    act(() => setKnownMindroomAgents(viewer, new Set([sender])));
    expect(groups()).toEqual([]);
    expect(drawn()).toContain('$tail');

    act(() => setKnownMindroomAgents(viewer, new Set()));
    expect(groups()).toEqual(['$head $tail']);
  }
);

it('keeps a wake that decrypted while grouping was disabled as a break when grouping resumes', async () => {
  const renderer = groupRendererMock.renderer;
  groupRendererMock.renderer = undefined;
  const wake = Object.assign(
    new EventEmitter(),
    row('$wake', { type: 'm.room.encrypted', content: { ciphertext: 'sample' } })
  );
  const update = await mount([row('$before'), row('$head'), wake, row('$tail')]);
  expect(drawn()).toEqual([rootId, '$before', '$head', '$wake', '$tail']);
  expect(groups()).toEqual([]);

  const decryptedListeners = matrixClientMock.on.mock.calls
    .filter(([name]) => name === MatrixEventEvent.Decrypted)
    .map(([, listener]) => listener as (event: typeof wake) => void);
  // The wake decrypts in place without a timeline event to refresh the room rows.
  act(() => {
    wake.getType = () => SILENT_SCHEDULE_TRIGGER_EVENT_TYPE;
    wake.getContent = wake.getOriginalContent = () => ({ 'io.mindroom.silent_scheduled': true });
    wake.emit(MatrixEventEvent.Decrypted, wake);
    decryptedListeners.forEach((listener) => listener(wake));
  });

  groupRendererMock.renderer = renderer;
  await update();
  expect(groups()).toEqual(['$before $head']);
  expect(drawn()).toEqual([rootId, '$before', '$tail']);
});

it('keeps the anchor chrome and reveals a previously absorbed tail on a permalink jump', async () => {
  const Message = await getMessage();
  const jump = await mount([row('$head'), row('$tail')]);
  expect(groups()).toEqual(['$head $tail']);
  expect(drawn()).toEqual([rootId, '$head']);
  expect(
    view.root.findAllByType(Message).find(({ props }) => props.groupedEventIds)?.props
  ).toMatchObject({
    'data-message-id': '$head',
    'data-message-item': 1,
    collapse: false,
    groupedEventIds: ['$head', '$tail'],
  });
  await jump('$tail');
  expect(groups()).toEqual([]);
  expect(drawn()).toContain('$tail');
});

it.each([
  { variant: 'human replies', sender: '@person:example.org', liveGroups: [['$head', '$tail']] },
  { variant: 'agent replies', sender: agent, liveGroups: [] },
  {
    variant: 'human replies in a fork prefix',
    sender: '@person:example.org',
    forkAt: '$fork-point',
    liveGroups: [],
  },
])('checks controls for grouped $variant', async ({ sender, forkAt, liveGroups }) => {
  const Message = await getMessage();
  const { Message: RealMessage } = await importRealMessage();
  const { MidTurnLiveChip } = await import('../../messages/agent-run/MidTurnLiveChip');
  groupRendererMock.renderer!.trust = 'server';
  await mount(
    [
      row('$head', { sender, threadRootId: rootId }),
      row('$tail', { sender, threadRootId: rootId }),
      makeEvent('$fork-point', { threadRootId: rootId }),
    ],
    { thread: true, forkAt }
  );
  expect(groups()).toEqual(['$head $tail']);

  const anchor = view.root
    .findAllByType(Message)
    .find(({ props }) => props['data-message-id'] === '$head');

  let rowView!: ReturnType<typeof create>;
  await act(async () => {
    rowView = create(React.createElement(RealMessage, anchor!.props as MessageProps));
  });
  try {
    expect(
      rowView.root.findAllByType(MidTurnLiveChip).map(({ props }) => props.eventIds as string[])
    ).toEqual(liveGroups);
    const anchorRow = rowView.root.find(
      (node) => node.type === 'div' && node.props['data-message-id'] === '$head'
    );
    // Focus the row so the toolbar would show if it were treated as a single message.
    const focus = anchorRow.props.onFocusCapture as React.FocusEventHandler<HTMLDivElement>;
    const target = { contains: () => true };
    act(() =>
      focus({ target, currentTarget: target } as unknown as React.FocusEvent<HTMLDivElement>)
    );
    expect(rowView.root.findAllByProps({ 'data-message-toolbar': '' })).toHaveLength(0);
    expect(anchorRow.props.onContextMenu).toBeUndefined();
    expect(anchor?.props.groupedEventIds).toEqual(['$head', '$tail']);
  } finally {
    act(() => rowView.unmount());
  }
});

it('renders the day divider above the grouped message inside its anchor tile', async () => {
  const Message = await getMessage();
  const yesterday = new Date(2026, 0, 1, 12).getTime();
  const today = new Date(2026, 0, 2, 12).getTime();
  inSameDayMock.mockImplementation(
    (a, b) => new Date(a).toDateString() === new Date(b).toDateString()
  );
  timeDayMonthYearMock.mockImplementation((ts) => `divider-${ts}`);
  try {
    await mount(
      [
        makeEvent('$previous', { ts: yesterday, threadRootId: rootId }),
        row('$head', { ts: today, threadRootId: rootId }),
        row('$tail', { ts: today + 1000, threadRootId: rootId }),
      ],
      { thread: true }
    );
    expect(groups()).toEqual(['$head $tail']);
    const tile = view.root
      .findAll((node) => node.type === 'div' && node.props['data-virtual-index'] !== undefined)
      .find((node) => node.findAllByProps({ 'data-message-id': '$head' }).length > 0);
    const label = `divider-${today}`;
    expect(
      tile
        ?.findAll((node) => node.children.includes(label) || node.type === Message)
        .map((node) => (node.type === Message ? node.props['data-message-id'] : label))
    ).toEqual([label, '$head']);
  } finally {
    inSameDayMock.mockImplementation(() => true);
    timeDayMonthYearMock.mockImplementation(() => 'time');
  }
});

it('quotes the shared thread root once in Classic view and opens the thread from it', async () => {
  const Message = await getMessage();
  const { Reply } = await import('../../messages/reply/Reply');
  await mount([row('$head', { threadRootId: rootId }), row('$tail', { threadRootId: rootId })]);
  expect(groups()).toEqual(['$head $tail']);
  const quotes = view.root.findAllByType(Message).flatMap(({ props }) => {
    const quote: unknown = props.reply;
    return React.isValidElement<React.ComponentProps<typeof Reply>>(quote) ? [quote] : [];
  });
  expect(quotes).toHaveLength(1);
  const quote = quotes[0]!;
  expect(quote.type).toBe(Reply);
  expect(quote.props.replyEventId).toBe(rootId);
  act(() => quote.props.onClick?.({} as React.MouseEvent));
  expect(navigateRoomThreadMock).toHaveBeenCalledWith('!room:example.org', rootId);
});

it('keeps a completed steered reply and its seam visible in Classic view', async () => {
  await mount([
    row('$partial', {
      threadRootId: rootId,
      content: {
        msgtype: 'm.text',
        body: 'Partial answer',
        batch: 'sample',
        'io.mindroom.stream_status': 'completed',
        [AI_RUN_METADATA_KEY]: { version: 1, status: 'completed', ended_for: 'steer' },
      },
    }),
    row('$continued', { threadRootId: rootId }),
  ]);
  expect(groups()).toEqual([]);
  expect(drawn()).toEqual([rootId, '$partial', '$continued']);
  expect(view.root.findAllByProps({ 'data-steered-seam': '' })).toHaveLength(1);
});

it('falls back to every member independently after a group crashes', async () => {
  const Message = await getMessage();
  groupRendererMock.renderer!.group!.Component = () => {
    throw new Error('Sample group failure');
  };
  const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  await mount([row('$head'), row('$middle'), row('$tail')]);
  expect(drawn()).toEqual([rootId, '$head', '$middle', '$tail']);
  const members = view.root
    .findAllByType(Message)
    .slice(1)
    .map(({ props }) => [props['data-message-id'], props['data-message-item'], props.collapse]);
  expect(members).toEqual([
    ['$head', 1, false],
    ['$middle', undefined, true],
    ['$tail', undefined, true],
  ]);
  expect(
    logged.mock.calls.filter(
      ([line]) => typeof line === 'string' && line.startsWith('[plugin sample@1]')
    )
  ).toHaveLength(1);
});

it('replans when the hidden member or its pending edit emits a repaint event', async () => {
  const tail = Object.assign(new EventEmitter(), row('$tail', { encrypted: true }));
  const edit = Object.assign(new EventEmitter(), row('$edit', { encrypted: true }));
  const pending = Object.assign(tail, {
    __pendingEdits: [edit],
    __editedEvent: undefined as typeof edit | undefined,
  });
  await mount([row('$head'), tail]);
  expect(groups()).toEqual(['$head $tail']);
  act(() => {
    pending.__editedEvent = edit;
    edit.emit(MatrixEventEvent.Decrypted);
  });
  expect(groups()).toEqual(['$head $edit']);
  act(() => {
    pending.__editedEvent = undefined;
    tail.emit(MatrixEventEvent.Replaced);
  });
  expect(groups()).toEqual(['$head $tail']);
});

it('does not group in latest-first room order', async () => {
  const { TimelineViewport } = await import('../TimelineViewport');
  await mount([row('$head'), row('$tail')], { latestAtTop: true });
  expect(view.root.findByType(TimelineViewport).props.latestAtTop).toBe(true);
  expect(groups()).toEqual([]);
  expect(drawn()).toEqual(expect.arrayContaining(['$head', '$tail']));
});

it('does not hide a window-edge row under an anchor outside the room window', async () => {
  const filler = (length: number, prefix: string) =>
    Array.from({ length }, (_, index) => makeEvent(`$${prefix}-${index}`));
  // The classic view keeps the newest 200 loaded rows, without a leading tile mid-history.
  roomTimelineVirtualizerState.virtualIndexes = [0, 1];
  await mount([...filler(98, 'before'), row('$outside'), row('$edge'), ...filler(199, 'after')]);
  expect(groups()).toEqual([]);
  expect(drawn()).toEqual(['$edge', '$after-0']);
});

it('keeps the groups and the closed turn break in their own rows', async () => {
  const work = (id: string) =>
    row(id, { content: { msgtype: 'm.text', body: id }, threadRootId: rootId });
  const member = (id: string) => row(id, { threadRootId: rootId });
  await mount(
    [member('$a'), member('$b'), work('$work1'), work('$work2'), member('$c'), member('$d')],
    { thread: true }
  );
  const { TurnBreak } = await import('../TurnBreak');
  const fold = view.root.findByType(TurnBreak);
  expect(fold.props).toMatchObject({ count: 2, open: false });
  expect(groups()).toEqual(['$a $b', '$c $d']);
  expect(drawn()).toEqual([rootId, '$a', '$c']);
  act(() => (fold.props.onToggle as () => void)());
  expect(drawn()).toEqual([rootId, '$a', '$work1', '$work2', '$c']);
});

it("keeps rows after a group's run reply visible in the turn", async () => {
  const reply = (id: string, extra: Record<string, unknown> = {}) =>
    row(id, { threadRootId: rootId, content: { msgtype: 'm.text', body: id, ...extra } });
  await mount(
    [
      reply('$head', { batch: 'sample' }),
      reply('$run', {
        batch: 'sample',
        [AI_RUN_METADATA_KEY]: { version: 1, status: 'completed' },
      }),
      reply('$after1'),
      reply('$after2'),
      reply('$after3'),
    ],
    { thread: true }
  );
  expect(groups()).toEqual(['$head $run']);
  expect(drawn()).toEqual([rootId, '$head', '$after1', '$after2', '$after3']);
});
