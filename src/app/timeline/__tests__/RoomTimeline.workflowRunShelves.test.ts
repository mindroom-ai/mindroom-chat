import { MatrixEvent } from 'matrix-js-sdk';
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
import { STREAM_STATUS_KEY } from '../../matrix/protocol/aiRun';
import { SILENT_SCHEDULE_RUN_EVENT_TYPE } from '../../matrix/protocol/silentScheduleRun';
import { MessageLayout } from '../../preferences/settings';
import { toggleReaction } from '../../messages/reactions/reactionToggle';
import { useFindTarget } from '../../shortcuts/findTarget';
import type { useTimelineFind } from '../find/useTimelineFind';
import type { RoomRowsPlace, ThreadReadingMemory } from '../roomTimelineScroll';
import { projectThreadSilentRuns } from '../useThreadSilentRuns';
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
const prReadingDay = START + 4 * 86_400_000;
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
  vi.restoreAllMocks();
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
  prDays = 0,
  quietPrReply = false,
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
  prDays?: number;
  quietPrReply?: boolean;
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
        content: workflowContent(index, withPr && index === 1 ? 'failed' : 'completed'),
        isThreadRoot: latestFirst,
        threadRootId: thread ? threadId : undefined,
      });
    }),
  ];
  const prWake = (id: string, ts: number) =>
    makeEvent(id, {
      sender: timelineAgent,
      ts,
      threadRootId: thread ? threadId : undefined,
      content: {
        msgtype: 'm.text',
        [SOURCE_KIND_KEY]: 'reactive_trigger',
        body: 'Sample update\n<untrusted_event_data>\n{"source_type":"github_pr","data":{"repo":"sample/widgets","number":7,"items":[{"type":"comment"}]}}\n</untrusted_event_data>',
      },
    });
  if (withPr) rows.push(prWake('$pr', START + 3000));
  for (let day = 1; day <= prDays; day += 1) {
    const ts = START + day * 86_400_000;
    rows.push(prWake(`$pr-${day}-1`, ts));
    if (quietPrReply && ts === prReadingDay) {
      rows.push(
        makeEvent('$quiet-pr-reply', {
          sender: timelineAgent,
          ts: ts + 500,
          threadRootId: threadId,
          content: {
            msgtype: 'm.text',
            body: 'NO_REPLY',
            [STREAM_STATUS_KEY]: 'completed',
            'm.relates_to': { 'io.mindroom.in_reply_to': { event_id: '$pr-4-1' } },
          },
        })
      );
    }
    rows.push(prWake(`$pr-${day}-2`, ts + 1000));
  }
  if (replyTo !== undefined) {
    const ts = prDays ? prReadingDay + 2000 : START + 3000;
    const before = rows.findIndex((row) => row.getTs() > ts);
    rows.splice(
      before === -1 ? rows.length : before,
      0,
      makeEvent('$reply', {
        ts,
        replyTo: replyTo ?? undefined,
        threadRootId: thread ? threadId : undefined,
      })
    );
  }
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

const activityButton = () =>
  renderer!.root.findByProps({ 'data-thread-activity-break': '' }).findByType('button');

it('gives a successful workflow one owner and leaves a failed one visible', async () => {
  await openTimeline({ thread: true, withPr: true });
  expect(shelves()).toHaveLength(0);
  expect(drawn()).toEqual([threadId, '$run1']);
  expect(activityButton().props['aria-expanded']).toBe(false);
  act(() => (activityButton().props.onClick as () => void)());
  expect(drawn()).toEqual([threadId, '$run1', '$run2', '$pr']);
  expect(shelves()).toHaveLength(0);
  act(() => (activityButton().props.onClick as () => void)());
  expect(drawn()).toEqual([threadId, '$run1']);
});

it('keeps an explicitly targeted workflow visible on a permalink', async () => {
  await openTimeline({ thread: true, withPr: true, target: '$run2' });
  expect(renderer!.root.findAllByProps({ 'data-thread-activity-break': '' })).toHaveLength(0);
  expect(drawn()).toContain('$run2');
});

const returnAudit = (saved: string, endedAt: number) =>
  new MatrixEvent({
    type: SILENT_SCHEDULE_RUN_EVENT_TYPE,
    room_id: '!room:example.org',
    sender: timelineAgent,
    event_id: `$audit-${endedAt}`,
    origin_server_ts: endedAt,
    content: {
      'm.relates_to': { rel_type: 'm.reference', event_id: threadId },
      [SOURCE_KIND_KEY]: 'reactive_trigger',
      'io.mindroom.scheduled_run': {
        version: 1,
        task_id: 'check-pr',
        agent_name: 'sample',
        trigger_event_id: saved,
        outcome: 'no_report',
        started_at_ms: endedAt - 1000,
        ended_at_ms: endedAt,
      },
    },
  });

const mockReturnAudit = async (
  saved: string,
  endedAt: number,
  onMount: boolean,
  peer?: MatrixEvent
) => {
  let deliverAudit: (() => void) | undefined;
  const audit = returnAudit(saved, endedAt);
  const renderState = await import('../useThreadRenderState');
  const read = renderState.useThreadRenderState;
  // Inject an audit into the real row projection, not a replacement scroll element.
  const useAuditedState: typeof read = (options) => {
    const state = read(options);
    const [hasAudit, setHasAudit] = React.useState(onMount);
    deliverAudit = () => setHasAudit(true);
    if (!hasAudit) return state;
    const { rows, foldedRows, view } = projectThreadSilentRuns(
      state.ownThreadRows,
      peer ? [audit, peer] : [audit],
      threadId,
      undefined,
      options.ignoredUsersSet ?? new Set(),
      options.room,
      options.showHiddenEvents,
      0,
      options.keepIds
    );
    const indexes = new Map(foldedRows);
    rows.forEach((event, index) => indexes.set(event.getId()!, index));
    return {
      ...state,
      threadEvents: rows,
      threadEventIndexMap: indexes,
      threadEventIndexMapRef: { current: indexes },
      silentRuns: view,
    };
  };
  vi.spyOn(renderState, 'useThreadRenderState').mockImplementation(useAuditedState);
  return () => deliverAudit!();
};

it.each([
  { saved: '$run2', auditTiming: 'none' },
  { saved: '$run2', auditTiming: 'initial' },
  { saved: '$pr', auditTiming: 'initial' },
  { saved: '$pr', auditTiming: 'late' },
])('restores $saved on guarded return (audit=$auditTiming)', async ({ saved, auditTiming }) => {
  let deliverAudit: (() => void) | undefined;
  if (auditTiming !== 'none') {
    deliverAudit = await mockReturnAudit('$pr', START + 4000, auditTiming === 'initial');
  }
  const place = { eventId: saved, offset: -30 };
  const scrollBy = vi.fn();
  const row = {
    dataset: { messageId: saved },
    getAttribute: (name: string) => (name === 'data-message-id' ? saved : null),
    getBoundingClientRect: () => ({ top: 100, bottom: 160, height: 60 }),
  };
  const checked = () => renderer!.root.findAllByProps({ 'data-silent-run-break': '' });
  const readingMemory: ThreadReadingMemory = {
    place,
    recalledTurnEventIds: new Set(['$run2', '$pr']),
  };
  await openTimeline({
    thread: true,
    withPr: true,
    replyTo: null,
    readingMemory,
    scroller: {
      getBoundingClientRect: () => ({ top: 0, bottom: 600, height: 600 }),
      scrollHeight: 1800,
      scrollTop: 600,
      clientHeight: 600,
      querySelectorAll: (selector: string) =>
        selector === '[data-message-id]' && renderer?.toJSON() && drawn().includes(saved)
          ? [row]
          : [],
      querySelector: () => null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      scrollTo: vi.fn(),
      scrollBy,
    },
  });
  expect(drawn()).toContain(saved);
  expect(scrollBy).toHaveBeenCalledWith({ top: 100 - place.offset, behavior: 'instant' });
  // Capture resumes only once the passive restore is no longer pending.
  expect(readingMemory.capture).toBeTypeOf('function');
  if (auditTiming === 'late') {
    expect(checked()).toHaveLength(0);
    scrollBy.mockClear();
    await act(async () => deliverAudit!());
    expect(scrollBy).not.toHaveBeenCalled();
  }
  if (saved === '$run2' && auditTiming === 'initial') {
    expect(drawn()).toEqual([threadId, '$run1', '$run2', '$reply']);
    expect(shelves()).toHaveLength(0);
    expect(checked()).toHaveLength(1);
    return;
  }
  expect(drawn()).toEqual([threadId, '$run1', '$run2', '$pr', '$reply']);
  expect(activityButton().props['aria-expanded']).toBe(true);
  if (auditTiming === 'none') return;

  expect(checked()).toHaveLength(1);
  expect(checked()[0]!.findByType('button').props['aria-expanded']).toBe(false);
  act(() => (activityButton().props.onClick as () => void)());
  expect(drawn()).not.toContain('$pr');
  expect(checked()).toHaveLength(1);
  act(() => (activityButton().props.onClick as () => void)());
  expect(drawn()).toContain('$pr');
});

it.each([
  'none',
  'after exit',
  'already projected',
  'quiet pair after exit',
  'projected pair splits',
])(
  'restores closed activity on guarded return from daily PR summaries (audit=%s)',
  async (auditTiming) => {
    const anchor = '$pr-4-1';
    const quietPair = auditTiming === 'quiet pair after exit';
    const projectedSplit = auditTiming === 'projected pair splits';
    const projected = auditTiming === 'already projected' || projectedSplit;
    const readingMemory: ThreadReadingMemory = {};
    const key = 'data-thread-activity-place';
    let anchorTop = -12;
    const scrollBy = vi.fn(({ top }: { top: number }) => {
      anchorTop -= top;
    });
    const activityBoxes = () => {
      if (!renderer?.toJSON()) return [];
      return renderer.root.findAllByType('div').flatMap((tile) => {
        const index: unknown = tile.props['data-virtual-index'];
        if (typeof index !== 'number') return [];
        const el = tile.findAll((row) => typeof row.props[key] === 'string')[0];
        const id: unknown = el?.props[key];
        if (typeof id !== 'string') return [];
        return [
          {
            index,
            getAttribute: (name: string) => {
              const value: unknown = el?.props[name];
              return typeof value === 'string' ? value : null;
            },
            getBoundingClientRect: () => {
              const top = id === anchor ? anchorTop : id === '$pr-5-1' ? 85 : 400;
              return { top, bottom: top + 95, height: 95 };
            },
          },
        ];
      });
    };
    const scroller = {
      getBoundingClientRect: () => ({ top: 0, bottom: 200, height: 200 }),
      scrollHeight: 1200,
      scrollTop: 400,
      clientHeight: 200,
      querySelectorAll: (selector: string) => (selector === `[${key}]` ? activityBoxes() : []),
      querySelector: (selector: string) => {
        const index = Number(/^\[data-index="(\d+)"\]/.exec(selector)?.[1]);
        if (!Number.isInteger(index)) return null;
        const activity = activityBoxes().find((box) => box.index === index);
        if (activity || !selector.includes('data-silent-run-break')) return activity ?? null;
        const tile =
          renderer?.toJSON() && renderer.root.findByProps({ 'data-virtual-index': index });
        const expectedKey = projectedSplit ? `$audit-${prReadingDay + 500}` : anchor;
        return tile &&
          roomTimelineVirtualizerState.lastOptions?.getItemKey?.(index) === expectedKey &&
          tile.findAllByProps({ 'data-silent-run-break': '' }).length
          ? {
              getBoundingClientRect: () => ({ top: anchorTop, bottom: anchorTop + 95, height: 95 }),
            }
          : null;
      },
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      scrollTo: vi.fn(),
      scrollBy,
    };
    const open = () =>
      openTimeline({
        thread: true,
        runCount: 0,
        prDays: 8,
        quietPrReply: quietPair,
        replyTo: null,
        readingMemory,
        scroller,
      });
    const summaries = () => renderer!.root.findAllByProps({ 'data-thread-activity-break': '' });
    if (projected) await mockReturnAudit(anchor, prReadingDay + 500, true);
    await open();
    expect(summaries()).toHaveLength(8);
    expect(drawn()).toEqual([threadId, '$reply']);
    readingMemory.place = { eventId: threadId, offset: 0 };
    readingMemory.capture?.();
    expect(readingMemory.place).toEqual({
      eventId: anchor,
      offset: -12,
      closedActivity: projected ? 'audit' : 'native',
    });

    act(() => renderer?.unmount());
    renderer = undefined;
    readingMemory.recalledTurnEventIds = readingMemory.openTurnEventIds;
    scrollBy.mockClear();
    anchorTop = 20;
    if (auditTiming === 'after exit' || quietPair)
      await mockReturnAudit(quietPair ? '$pr-4-2' : anchor, prReadingDay + 4000, true);
    if (projectedSplit) {
      const renderState = await import('../useThreadRenderState');
      vi.mocked(renderState.useThreadRenderState).mockRestore();
      await mockReturnAudit(
        anchor,
        prReadingDay + 500,
        true,
        returnAudit('$pr-4-2', prReadingDay + 4000)
      );
    }
    await open();
    expect(drawn()).toEqual([threadId, '$reply']);
    expect(summaries()).toHaveLength(quietPair || projectedSplit ? 7 : 8);
    expect(renderer!.root.findAllByProps({ 'data-silent-run-break': '' })).toHaveLength(
      quietPair || projectedSplit ? 2 : auditTiming === 'after exit' ? 1 : 0
    );
    expect(scrollBy).toHaveBeenCalledExactlyOnceWith({ top: 32, behavior: 'instant' });
    for (const summary of summaries())
      expect(summary.findByType('button').props['aria-expanded']).toBe(false);
  }
);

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
