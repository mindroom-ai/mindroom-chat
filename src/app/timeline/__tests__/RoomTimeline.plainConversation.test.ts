import React from 'react';
import { MatrixEvent, RoomEvent } from 'matrix-js-sdk';
import { act } from 'react-test-renderer';
import { describe, expect, it, vi } from 'vitest';
import {
  createDefaultThreadFilterState,
  type ThreadFilterState,
} from '../../event-store/threads/roomThreadOverviewModel';
import { createPasteMarker } from '../../matrix/protocol/pasteAttachmentMarker';
import { SILENT_SCHEDULE_RUN_EVENT_TYPE } from '../../matrix/protocol/silentScheduleRun';
import { useFindTarget } from '../../shortcuts/findTarget';
import type { useTimelineFind } from '../find/useTimelineFind';
import { workflowContent } from '../../messages/workflow-run/workflowRunEvents.test-utils';
import {
  create,
  flushAsyncWork,
  getRenderedEventIds,
  groupRendererMock,
  ignoredUsersMock,
  makeEvent,
  makeRoom,
  reactionOrEditEventMock,
  roomThreadOverviewType,
  stateEventsByTypeMock,
  threadLastActivityTsMapMock,
  wrapWithSyncEngine,
} from '../test-utils/RoomTimeline.test.shared';
import { importBeforeTests } from '../../../test/utils/importBeforeTests';
import type { RoomViewMode } from '../../navigation/roomViewMode';

vi.mock('../../shortcuts/findTarget', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../shortcuts/findTarget')>()),
  useFindTarget: vi.fn(),
}));

vi.mock('../../plugins/pluginEntries', () => ({
  pluginEntries: [
    {
      id: 'example-archive',
      version: '1.0.0',
      plugin: {
        matchHistoricalActivity: ({ eventId }: { eventId: string }) =>
          eventId === '$join' ? { kind: 'join', handle: 'river' } : eventId === '$activity',
      },
    },
  ],
}));

const ignoredGardenThreads = vi.hoisted(() => ({
  $lavender: { ignored_at: 3, watermark_ts: 1 },
}));
vi.mock('../../preferences/roamingIgnoredThreads', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../preferences/roamingIgnoredThreads')>()),
  useRoomIgnoredThreads: () => ignoredGardenThreads,
}));

vi.mock('../../messages/pins/PinHistoryCard', () => ({
  PinHistoryCard: ({ target, at }: { target: string; at?: number }) =>
    React.createElement('span', { 'data-pin-target': target, 'data-pin-time': at }),
  PinHistoryTime: ({ at }: { at: number }) =>
    React.createElement('time', { dateTime: new Date(at).toISOString() }),
}));

const AGENT = '@mindroom_fixture:example.org';
const quietReply = (ts: number, targetId: string, id = '$quiet', threadRootId?: string) =>
  makeEvent(id, {
    ts,
    sender: AGENT,
    threadRootId,
    content: {
      msgtype: 'm.text',
      body: 'NO_REPLY',
      'io.mindroom.stream_status': 'completed',
      'm.relates_to': {
        ...(threadRootId && { rel_type: 'm.thread', event_id: threadRootId }),
        'm.in_reply_to': { event_id: targetId },
      },
    },
  });
const viewerRoom = (liveEvents: ReturnType<typeof makeEvent>[]) =>
  Object.assign(makeRoom({ liveEvents }), { myUserId: '@alice:example.org' });

/** Three threads sent in order, the oldest with the latest reply. */
const makeThreadRoom = () => {
  const first = makeEvent('$first', { isThreadRoot: true, ts: 1 });
  const second = makeEvent('$second', { isThreadRoot: true, ts: 2 });
  const third = makeEvent('$third', { isThreadRoot: true, ts: 3 });
  threadLastActivityTsMapMock.set(first.getId(), 300);
  threadLastActivityTsMapMock.set(second.getId(), 100);
  threadLastActivityTsMapMock.set(third.getId(), 200);
  return makeRoom({ liveEvents: [first, second, third] });
};

const renderThreadedView = async (
  hasMindroomAgents: boolean,
  threadFilterState: ThreadFilterState = createDefaultThreadFilterState(),
  target: {
    room?: ReturnType<typeof makeRoom>;
    eventId?: string;
    viewMode?: RoomViewMode;
    focusEventInRoom?: boolean;
  } = {}
) => {
  const { RoomTimeline } = await import('../RoomTimeline');
  let renderer: ReturnType<typeof create> | undefined;
  await act(async () => {
    renderer = create(
      wrapWithSyncEngine(
        React.createElement(RoomTimeline as never, {
          room: target.room ?? makeThreadRoom(),
          hasMindroomAgents,
          summaryMap: new Map(),
          onStoreThreadSummary: vi.fn(),
          threadFilterState,
          threadSortFreezeState: null,
          viewMode: target.viewMode ?? 'threaded',
          ...(target.eventId ? { eventId: target.eventId } : {}),
          focusEventInRoom: target.focusEventInRoom,
          editor: {} as never,
        })
      )
    );
    await flushAsyncWork(2);
  });
  return renderer!;
};

importBeforeTests(() => import('../RoomTimeline'));

const markImportedRoom = () => {
  stateEventsByTypeMock.set('m.room.create', [
    new MatrixEvent({
      event_id: '$create',
      room_id: '!room:example.org',
      sender: '@alice:example.org',
      origin_server_ts: 10,
      type: 'm.room.create',
      state_key: '',
      content: { 'org.example.archive': true },
    }),
  ]);
};

describe('RoomTimeline threaded view and the filter bar', () => {
  it('sorts the threads by their latest reply under the bar in a room with agents', async () => {
    const renderer = await renderThreadedView(true);

    expect(renderer.root.findAllByType(roomThreadOverviewType as never)).toHaveLength(1);
    expect(getRenderedEventIds(renderer)).toEqual(['$first', '$third', '$second']);
  });

  it.each([
    ['threaded', 'lastReply', '', undefined, 0],
    ['threaded', 'lastReply', '', '$third', 0],
    ['threaded', 'natural', '', undefined, 1],
    ['threaded', 'natural', 'third', undefined, 1],
    ['classic', 'lastReply', '', '$third', 1],
  ] as const)(
    'dates the first row according to %s order (%s, query %j, focus %s)',
    async (viewMode, sortBy, freeText, eventId, count) => {
      const renderer = await renderThreadedView(
        true,
        { ...createDefaultThreadFilterState(), sortBy, freeText },
        { viewMode, eventId, focusEventInRoom: !!eventId }
      );
      const ids = getRenderedEventIds(renderer);
      if (freeText) expect(ids).toEqual(['$third']);
      else expect(ids).toContain('$third');
      expect(
        renderer.root.findAllByProps({ role: 'separator', className: 'RoomDayDivider' })
      ).toHaveLength(count);
      act(() => renderer.unmount());
    }
  );

  it('keeps a room without agents in the order it was sent, without the toolbar', async () => {
    const renderer = await renderThreadedView(false);

    expect(renderer.root.findAllByType(roomThreadOverviewType as never)).toHaveLength(0);
    expect(getRenderedEventIds(renderer)).toEqual(['$first', '$second', '$third']);
  });

  it('folds a quiet reply in place without absorbing its automated native thread root', async () => {
    const root = makeEvent('$native-root', {
      ts: 1,
      sender: AGENT,
      isThreadRoot: true,
      content: {
        msgtype: 'm.text',
        body: 'Check the sample',
        'com.mindroom.source_kind': 'scheduled',
      },
    });
    const room = viewerRoom([root, quietReply(2, '$native-root'), makeEvent('$after', { ts: 3 })]);
    const renderer = await renderThreadedView(false, undefined, { room, viewMode: 'classic' });
    try {
      expect(getRenderedEventIds(renderer)).toEqual(['$native-root', '$after']);
      const fold = renderer.root.findByProps({ 'data-message-disclosure-toggle': '' });
      act(() => (fold.props.onClick as () => void)());
      expect(getRenderedEventIds(renderer)).toEqual(['$native-root', '$quiet', '$after']);
    } finally {
      act(() => renderer.unmount());
    }
  });

  it.each([true, false])(
    'groups adjacent Classic updates only within the same context (%s)',
    async (sameRoot) => {
      const roots = ['$root-a', '$root-b'].map((id, i) =>
        makeEvent(id, { ts: i + 1, isThreadRoot: true })
      );
      const wake = makeEvent('$wake', {
        ts: 3,
        sender: AGENT,
        threadRootId: '$root-a',
        content: {
          msgtype: 'm.text',
          body: 'Check the sample',
          'com.mindroom.source_kind': 'scheduled',
          'm.relates_to': { rel_type: 'm.thread', event_id: '$root-a' },
        },
      });
      const room = viewerRoom([
        ...roots,
        wake,
        quietReply(4, '$wake', '$quiet', sameRoot ? '$root-a' : '$root-b'),
        quietReply(5, '$wake', '$quiet2', '$root-a'),
      ]);
      const renderer = await renderThreadedView(false, undefined, { room, viewMode: 'classic' });
      try {
        const disclosures = renderer.root.findAllByProps({ 'data-message-disclosure-toggle': '' });
        expect(getRenderedEventIds(renderer)).toEqual([
          '$root-a',
          '$root-b',
          ...(sameRoot ? [] : ['$wake']),
        ]);
        expect(disclosures).toHaveLength(sameRoot ? 1 : 2);
        act(() => (disclosures[0]!.props.onClick as () => void)());
        expect(getRenderedEventIds(renderer)).toEqual([
          '$root-a',
          '$root-b',
          '$wake',
          '$quiet',
          ...(sameRoot ? ['$quiet2'] : []),
        ]);
      } finally {
        act(() => renderer.unmount());
      }
    }
  );

  it.each([
    ['compact', 'natural', 'desc', '', -4, ['$wake']],
    ['threaded', 'lastReply', 'desc', '', Date.now() - 100, ['$interrupt', '$wake']],
    ['threaded', 'natural', 'desc', 'sample', Date.now() - 100, ['$wake']],
  ] as const)(
    'only folds individual quiet answers in %s (%s, %s, %j)',
    async (viewMode, sortBy, sortDirection, freeText, ts, visible) => {
      const wake = makeEvent('$wake', {
        ts,
        sender: AGENT,
        content: {
          msgtype: 'm.text',
          body: 'Check sample',
          'com.mindroom.source_kind': 'scheduled',
        },
      });
      const interrupt = makeEvent('$interrupt', { ts: ts + 1 });
      // In overview sorted by last reply, the interruption moves above the candidate pair.
      threadLastActivityTsMapMock.set('$interrupt', ts + 10);
      threadLastActivityTsMapMock.set('$wake', ts + 9);
      const rows = [
        wake,
        interrupt,
        quietReply(ts + 2, '$wake'),
        quietReply(ts + 3, '$wake', '$quiet2'),
      ];
      const room = viewerRoom(
        viewMode === 'compact' ? rows.filter((event) => event !== interrupt) : rows
      );
      const renderer = await renderThreadedView(
        viewMode === 'threaded',
        { ...createDefaultThreadFilterState(), sortBy, sortDirection, freeText },
        { room, viewMode }
      );
      try {
        expect(getRenderedEventIds(renderer)).toEqual([...visible]);
        expect(renderer.root.findAllByProps({ 'data-message-disclosure-toggle': '' })).toHaveLength(
          freeText ? 0 : 2
        );
      } finally {
        act(() => renderer.unmount());
      }
    }
  );

  it('finds and reveals a quiet reply whose room fold starts on an audit', async () => {
    const { TimelineViewport } = await import('../TimelineViewport');
    const audit = makeEvent('$audit', {
      ts: 1,
      sender: AGENT,
      type: SILENT_SCHEDULE_RUN_EVENT_TYPE,
      content: {
        'io.mindroom.scheduled_run': {
          version: 1,
          task_id: 'sample-check',
          trigger_event_id: '$trigger',
          agent_name: 'fixture',
          outcome: 'no_report',
          started_at_ms: 0,
          ended_at_ms: 1,
          prompt_preview: 'Audit-only text',
        },
      },
    });
    const prompt = makeEvent('$wake', {
      ts: 2,
      sender: AGENT,
      content: { msgtype: 'm.text', body: 'Check sample', 'com.mindroom.source_kind': 'scheduled' },
    });
    const room = viewerRoom([audit, prompt, quietReply(3, '$wake')]);
    const renderer = await renderThreadedView(false, undefined, { room, viewMode: 'classic' });
    const previousHTMLElement = globalThis.HTMLElement;
    const { addEventListener, removeEventListener } = document;
    Object.assign(globalThis, { HTMLElement: class {} });
    Object.assign(document, { addEventListener: vi.fn(), removeEventListener: vi.fn() });
    try {
      expect(getRenderedEventIds(renderer)).toEqual([]);
      expect(renderer.root.findAllByProps({ 'data-message-disclosure-toggle': '' })).toHaveLength(
        1
      );
      const find = () =>
        renderer.root.findByType(TimelineViewport).props.find as ReturnType<typeof useTimelineFind>;
      act(() => {
        expect(vi.mocked(useFindTarget).mock.lastCall?.[0].handlers.open()).toBe(true);
      });
      act(() => find().bar.onQueryChange('Audit-only text'));
      expect(find().bar.matchCount).toBe(0);
      act(() => find().bar.onQueryChange('NO_REPLY'));
      expect(find().bar.matchCount).toBe(1);
      expect(find().revealRequest?.eventId).toBe('$quiet');
      expect(getRenderedEventIds(renderer)).toContain('$quiet');
    } finally {
      act(() => renderer.unmount());
      Object.assign(globalThis, { HTMLElement: previousHTMLElement });
      Object.assign(document, { addEventListener, removeEventListener });
    }
  });

  it.each(['threaded', 'classic', 'compact'] as const)(
    'renders historical notices and ends the sender group in %s',
    async (viewMode) => {
      const stored = (id: string, ts: number, body: string) =>
        new MatrixEvent({
          event_id: id,
          room_id: '!room:example.org',
          sender: '@alice:example.org',
          origin_server_ts: ts,
          type: 'm.room.message',
          content: { msgtype: 'm.text', body },
        }) as unknown as ReturnType<typeof makeEvent>;
      const { RoomRowsTimeline } = await import('../RoomRowsTimeline');
      markImportedRoom();
      // Pre-epoch timestamps keep these plain messages out of Compact's standalone cards.
      const room = makeRoom({
        liveEvents: [
          stored('$before', -4, 'Before'),
          stored('$activity', -3, 'Archive opened'),
          stored('$join', -2, 'A historical record'),
          stored('$after', -1, 'After'),
        ],
      });
      // Natural order keeps the fallback's ordinary messages in the row list.
      const filterState: ThreadFilterState = {
        ...createDefaultThreadFilterState(),
        sortBy: 'natural',
      };
      const renderer = await renderThreadedView(false, filterState, { room, viewMode });
      try {
        expect(renderer.root.findAllByType(RoomRowsTimeline)).toHaveLength(1);
        const activity = renderer.root.findAllByProps({ 'data-message-id': '$activity' })[0];
        const after = renderer.root.findAllByProps({ 'data-message-id': '$after' })[0];
        expect(activity?.props.historicalActivity).toBe('Archive opened');
        const join = renderer.root.findAllByProps({ 'data-message-id': '$join' })[0];
        expect(join?.props.historicalActivity).toEqual({
          kind: 'join',
          sentence: ['', 'river', ' joined the room'],
        });
        expect(after?.props.collapse).toBe(false);
      } finally {
        act(() => renderer.unmount());
      }
    }
  );

  it.each(['renderer group', 'workflow shelf'] as const)(
    'keeps a historical notice out of a %s until a late edit arrives',
    async (kind) => {
      markImportedRoom();
      if (kind === 'renderer group') {
        groupRendererMock.renderer = {
          match: ({ content }) => content.batch === 'archive',
          Component: () => null,
          group: { key: () => 'archive', Component: () => null },
        };
      }
      const sender = '@mindroom_sample:example.org';
      const row = (id: string, ts: number) => {
        const content =
          kind === 'renderer group'
            ? { msgtype: 'm.text', body: `Archive note ${ts}`, batch: 'archive' }
            : workflowContent(ts);
        return makeEvent(id, {
          ts,
          sender,
          content:
            id === '$activity'
              ? { ...content, msgtype: 'm.text', body: 'Archive opened' }
              : content,
        });
      };
      const target = row('$activity', 2);
      const room = makeRoom({ liveEvents: [row('$before', 1), target, row('$after', 3)] });
      const edit = makeEvent('$edit', {
        ts: 11,
        sender,
        relation: { rel_type: 'm.replace', event_id: '$activity' },
        content: { 'm.new_content': target.getContent() },
      });
      let arrived = false;
      reactionOrEditEventMock.mockImplementation((event) => event.getId() === '$edit');
      Object.assign(room.getUnfilteredTimelineSet(), {
        relations: {
          getChildEventsForEvent: (id: string, relation: string) =>
            arrived && id === '$activity' && relation === 'm.replace'
              ? { getRelations: () => [edit] }
              : undefined,
        },
      });
      const renderer = await renderThreadedView(false, undefined, { room });
      try {
        expect(getRenderedEventIds(renderer)).toEqual(['$before', '$activity', '$after']);
        const activity = renderer.root.findAllByProps({ 'data-message-id': '$activity' })[0];
        const after = renderer.root.findAllByProps({ 'data-message-id': '$after' })[0];
        expect(activity?.props.historicalActivity).toBe('Archive opened');
        expect(after?.props.collapse).toBe(false);

        // The relation reaches sync without adding a visible row or replacing the target object.
        await act(async () => {
          arrived = true;
          room.__listeners.get(RoomEvent.Timeline)?.(edit, room, false, false, { liveEvent: true });
          await flushAsyncWork(2);
        });
        expect(getRenderedEventIds(renderer)).toEqual(['$before']);
      } finally {
        act(() => renderer.unmount());
      }
    }
  );

  it.each([
    ['$activity', ['$upload', '$activity']],
    ['$caption', ['$caption']],
  ] as const)('preserves paste visibility for %s', async (captionId, expectedRows) => {
    markImportedRoom();
    const fileName = 'mindroom-paste-a3f19c.txt';
    const body = createPasteMarker({ id: 'paste-a3f19c', chars: 24000, fileName });
    const room = makeRoom({
      liveEvents: [
        makeEvent('$upload', {
          ts: 1,
          content: { msgtype: 'm.file', body: fileName, url: 'mxc://example.org/paste' },
        }),
        makeEvent(captionId, { ts: 2, content: { msgtype: 'm.text', body } }),
      ],
    });
    Object.assign(room.getUnfilteredTimelineSet(), {
      relations: { getChildEventsForEvent: () => undefined },
    });
    const renderer = await renderThreadedView(false, undefined, { room });
    try {
      const caption = renderer.root.findAllByProps({ 'data-message-id': captionId })[0];
      const historicalBody = captionId === '$activity' ? body : undefined;
      expect(caption?.props.historicalActivity).toBe(historicalBody);
      expect(getRenderedEventIds(renderer)).toEqual(expectedRows);
    } finally {
      act(() => renderer.unmount());
    }
  });

  it('hides ignored roots in plain Threads, but keeps a linked root and Classic visible', async () => {
    const lavender = Object.assign(makeEvent('$lavender', { isThreadRoot: true, ts: 1 }), {
      isState: () => false,
      isDecryptionFailure: () => false,
      isRelation: () => false,
    });
    const sage = makeEvent('$sage', { isThreadRoot: true, ts: 2 });
    const room = makeRoom({ liveEvents: [lavender, sage] });

    const natural = await renderThreadedView(false, undefined, { room });
    expect(getRenderedEventIds(natural)).toEqual(['$sage']);
    act(() => natural.unmount());
    const linked = await renderThreadedView(false, undefined, { room, eventId: '$lavender' });
    expect(getRenderedEventIds(linked)).toEqual(['$lavender', '$sage']);
    act(() => linked.unmount());
    const classic = await renderThreadedView(false, undefined, { room, viewMode: 'classic' });
    expect(getRenderedEventIds(classic)).toEqual(['$lavender', '$sage']);
    act(() => classic.unmount());
  });

  it('keeps the author and genuine reply quote after a visible imported pin', async () => {
    const creator = '@alice:example.org';
    stateEventsByTypeMock.set('m.room.create', [
      makeEvent('$create', { type: 'm.room.create', stateKey: '', sender: creator }),
    ]);
    stateEventsByTypeMock.set('io.mindroom.import_history', [
      makeEvent('$history', {
        type: 'io.mindroom.import_history',
        stateKey: '',
        sender: creator,
        content: {
          version: 1,
          pins: [{ id: 'pin', after: '$anchor', target: '$elsewhere', at: 3, actor: creator }],
          pin_batches: [],
          setup: [],
        },
      }),
    ]);
    const room = makeRoom({
      liveEvents: [
        makeEvent('$elsewhere', { ts: 1 }),
        makeEvent('$anchor', { ts: 2 }),
        makeEvent('$reply', { ts: 4, replyTo: '$anchor' }),
      ],
    });
    const renderer = await renderThreadedView(false, undefined, { room });
    try {
      expect(renderer.root.findByProps({ 'data-pin-target': '$elsewhere' })).toBeDefined();
      const reply = renderer.root.findAllByProps({ 'data-message-id': '$reply' })[0]!;
      expect([reply.props.collapse, reply.props.reply?.props.replyEventId]).toEqual([
        false,
        '$anchor',
      ]);
    } finally {
      act(() => renderer.unmount());
    }
  });

  it('keeps an ignored thread’s imported pin hidden in Natural after its root is deleted', async () => {
    const pinner = '@alice:example.org';
    const ignoredAuthor = '@beau:example.org';
    ignoredUsersMock.push(ignoredAuthor);
    stateEventsByTypeMock.set('m.room.create', [
      makeEvent('$create', { type: 'm.room.create', stateKey: '', sender: pinner }),
    ]);
    stateEventsByTypeMock.set('io.mindroom.import_history', [
      makeEvent('$history', {
        type: 'io.mindroom.import_history',
        stateKey: '',
        sender: pinner,
        content: {
          version: 1,
          pins: ['$lavender', '$basil'].map((after) => ({
            id: after,
            after,
            target: after,
            at: 2,
            actor: pinner,
          })),
          pin_batches: [],
          setup: [],
        },
      }),
    ]);
    const roomWithRoot = (deleted: boolean) =>
      makeRoom({
        liveEvents: [
          Object.assign(
            makeEvent('$lavender', { ts: 1, isThreadRoot: !deleted, isRedacted: deleted }),
            { isState: () => false, isDecryptionFailure: () => false }
          ),
          makeEvent('$basil', { ts: 2, sender: ignoredAuthor }),
          makeEvent('$sage', { ts: 3 }),
        ],
      });
    const visiblePins = async (
      room: ReturnType<typeof makeRoom>,
      viewMode: RoomViewMode,
      eventId?: string
    ) => {
      const rendered = await renderThreadedView(false, undefined, {
        room,
        viewMode,
        ...(eventId ? { eventId } : {}),
      });
      try {
        return rendered.root
          .findAll((node) => typeof node.props['data-pin-target'] === 'string')
          .map((node) => node.props['data-pin-target']);
      } finally {
        act(() => rendered.unmount());
      }
    };
    expect(await visiblePins(roomWithRoot(false), 'threaded')).toEqual(['$basil']);
    expect(await visiblePins(roomWithRoot(true), 'threaded')).toEqual(['$basil']);
    expect(await visiblePins(roomWithRoot(true), 'threaded', '$lavender')).toEqual([
      '$lavender',
      '$basil',
    ]);
    expect(await visiblePins(roomWithRoot(true), 'classic')).toEqual(['$lavender', '$basil']);
  });

  it('filters pin targets in ignored threads in Natural without changing batch attribution', async () => {
    const creator = '@alice:example.org';
    const reply = makeEvent('$lavender-reply', { threadRootId: '$lavender', ts: 1 });
    const root = Object.assign(makeEvent('$lavender', { isThreadRoot: true, ts: 1 }), {
      isState: () => false,
      isDecryptionFailure: () => false,
      isRelation: () => false,
    });
    const sage = makeEvent('$sage', { ts: 2 });
    stateEventsByTypeMock.set('m.room.create', [
      makeEvent('$create', { type: 'm.room.create', stateKey: '', sender: creator }),
    ]);
    stateEventsByTypeMock.set('io.mindroom.import_history', [
      makeEvent('$history', {
        type: 'io.mindroom.import_history',
        stateKey: '',
        sender: creator,
        content: {
          version: 1,
          pins: ['$sage', '$lavender-reply'].map((target) => ({
            id: target,
            after: '$sage',
            target,
            at: 3,
            actor: null,
          })),
          pin_batches: [],
          setup: [],
        },
      }),
    ]);
    const pin = (id: string, sender: string, ts: number, pinned: string[]) =>
      makeEvent(id, {
        type: 'm.room.pinned_events',
        stateKey: '',
        sender,
        content: { pinned },
        ts,
      });
    const liveEvents = [
      root,
      sage,
      pin('$native', creator, 4, ['$lavender', '$sage']),
      pin('$neutral', '@pinner:elsewhere.example.org', 5, ['$lavender-reply', '$sage']),
    ];
    const room = makeRoom({
      liveEvents,
      findEventById: (id) => [reply, ...liveEvents].find((event) => event.getId() === id),
    });
    for (const viewMode of ['threaded', 'classic'] as const) {
      // eslint-disable-next-line no-await-in-loop
      const rendered = await renderThreadedView(false, undefined, { room, viewMode });
      const classic = viewMode === 'classic';
      try {
        const row = (id: string) => rendered.root.findAllByProps({ 'data-message-id': id }).at(-1)!;
        const targets = (scope: typeof rendered.root) =>
          scope.findAll((node) => typeof node.props['data-pin-target'] === 'string');
        const pinIds = (nodes: ReturnType<typeof targets>) =>
          nodes.map((node) => node.props['data-pin-target']);
        const imported = targets(rendered.root).filter((node) => node.props['data-pin-time'] === 3);
        const replyTargets = classic ? ['$lavender-reply', '$sage'] : ['$sage'];
        expect(pinIds(imported)).toEqual(replyTargets);
        expect(pinIds(targets(row('$native')))).toEqual(
          classic ? ['$lavender', '$sage'] : ['$sage']
        );
        const neutral = row('$neutral');
        const disclosure = neutral.find(
          (node) => node.type === 'button' && node.props['aria-expanded'] === false
        );
        act(() => (disclosure.props.onClick as () => void)());
        expect(pinIds(targets(neutral))).toEqual(replyTargets);
        expect(targets(neutral).every((node) => node.props['data-pin-time'] === undefined)).toBe(
          true
        );
      } finally {
        act(() => rendered.unmount());
      }
    }
  });

  it('excludes an all-ignored pin update before folding without import history', async () => {
    const { hiddenRoomHistoryIds } = await import('../usePinHistoryRows');
    const roomId = '!room:example.org';
    const pin = new MatrixEvent({
      event_id: '$pin-state',
      room_id: roomId,
      type: 'm.room.pinned_events',
      state_key: '',
      content: { pinned: ['$lavender'] },
    });
    expect(
      hiddenRoomHistoryIds(roomId, [pin], undefined, false, true, (id) => id === '$lavender')
    ).toEqual(new Set(['$pin-state']));
  });

  it('hides import notices by an ignored pinner but keeps anonymous notices', async () => {
    const creator = '@alice:example.org';
    const ignoredPinner = '@beau:example.org';
    ignoredUsersMock.push(ignoredPinner);
    stateEventsByTypeMock.set('m.room.create', [
      makeEvent('$create', { type: 'm.room.create', stateKey: '', sender: creator }),
    ]);
    stateEventsByTypeMock.set('io.mindroom.import_history', [
      makeEvent('$history', {
        type: 'io.mindroom.import_history',
        stateKey: '',
        sender: creator,
        content: {
          version: 1,
          pins: [
            { id: 'ignored', actor: ignoredPinner, at: 1, after: '$sage', target: '$sage' },
            { id: 'anonymous', actor: null, at: 2, after: '$thyme', target: '$thyme' },
          ],
          pin_batches: [],
          setup: [],
        },
      }),
    ]);
    const room = makeRoom({
      liveEvents: [makeEvent('$sage', { ts: 1 }), makeEvent('$thyme', { ts: 2 })],
    });
    const rendered = await renderThreadedView(false, undefined, { room });
    try {
      expect(getRenderedEventIds(rendered)).toEqual(['$sage', '$thyme']);
      expect(
        rendered.root
          .findAll((node) => typeof node.props['data-pin-target'] === 'string')
          .map((node) => node.props['data-pin-target'])
      ).toEqual(['$thyme']);
    } finally {
      act(() => rendered.unmount());
    }
  });

  it.each([
    'legacy',
    'v12',
    'mixed',
    'empty predecessor',
    'later',
    'noncreator',
    'no history',
    'remote singleton',
    'remote list',
    'remote with predecessor',
  ])(
    'uses a neutral disclosure for legacy imports and ambiguous federated pin updates (%s)',
    async (scenario) => {
      const creator = '@alice:example.org';
      const additionalCreator = '@iris:example.org';
      const remote = scenario.startsWith('remote');
      const remoteWithPredecessor = scenario === 'remote with predecessor';
      const neutral =
        scenario === 'legacy' || scenario === 'v12' || (remote && !remoteWithPredecessor);
      const ignoredPinner = '@beau:example.org';
      ignoredUsersMock.push(ignoredPinner);
      const targets = Array.from(
        { length: scenario === 'remote singleton' ? 1 : 6 },
        (_, i) => `$seed-${i}`
      );
      const pinState = makeEvent('$pin-state', {
        type: 'm.room.pinned_events',
        stateKey: '',
        sender: remote
          ? '@pinner:elsewhere.example.org'
          : scenario === 'v12' || scenario === 'noncreator'
            ? additionalCreator
            : creator,
        content: { pinned: [...targets, targets[0], ...(scenario === 'mixed' ? ['$other'] : [])] },
        unsigned:
          scenario === 'empty predecessor'
            ? { prev_content: { pinned: [] } }
            : scenario === 'later'
              ? { prev_content: { pinned: [] }, replaces_state: '$older' }
              : remoteWithPredecessor
                ? { prev_content: { pinned: targets.slice(0, -1) } }
                : {},
        ts: 10,
      });
      stateEventsByTypeMock.set('m.room.create', [
        makeEvent('$create', {
          type: 'm.room.create',
          stateKey: '',
          sender: creator,
          content: {
            room_version: scenario === 'v12' ? '12' : '11',
            additional_creators: [additionalCreator],
          },
        }),
      ]);
      if (scenario !== 'no history' && !remote) {
        stateEventsByTypeMock.set('io.mindroom.import_history', [
          makeEvent('$history', {
            type: 'io.mindroom.import_history',
            stateKey: '',
            sender: creator,
            content: {
              version: 1,
              pins: targets.map((target, i) => ({
                id: target,
                target,
                after: target,
                actor: i === 0 ? ignoredPinner : null,
                at: i + 1,
              })),
              pin_batches: [],
              setup: [],
            },
          }),
        ]);
      }
      const room = makeRoom({
        liveEvents: [...targets.map((id, i) => makeEvent(id, { ts: i + 1 })), pinState],
      });
      const rendered = await renderThreadedView(false, undefined, { room });
      try {
        const row = rendered.root.findAllByProps({ 'data-message-id': '$pin-state' }).at(-1)!;
        expect(row).toBeDefined();
        const disclosures = row.findAll(
          (node) => node.type === 'button' && typeof node.props['aria-expanded'] === 'boolean'
        );
        expect(disclosures).toHaveLength(neutral ? 1 : 0);
        const previews = () =>
          row.findAll((node) => typeof node.props['data-pin-target'] === 'string');
        if (neutral) {
          const disclosure = disclosures[0]!;
          expect(disclosure.props['aria-expanded']).toBe(false);
          expect(disclosure.findByType('time').props.dateTime).toBe(new Date(10).toISOString());
          expect(previews()).toEqual([]);
          act(() => (disclosure.props.onClick as () => void)());
          expect(disclosure.props['aria-expanded']).toBe(true);
          expect(previews().map((node) => node.props['data-pin-target'])).toEqual(targets);
          expect(previews().every((node) => node.props['data-pin-time'] === undefined)).toBe(true);
          act(() => (disclosure.props.onClick as () => void)());
          expect(disclosure.props['aria-expanded']).toBe(false);
          expect(previews()).toEqual([]);
        } else {
          const expected = remoteWithPredecessor
            ? targets.slice(-1)
            : scenario === 'mixed'
              ? [...targets, '$other']
              : targets;
          expect(previews().map((node) => node.props['data-pin-target'])).toEqual(expected);
          expect(previews().every((node) => node.props['data-pin-time'] === 10)).toBe(true);
        }
      } finally {
        act(() => rendered.unmount());
      }
    }
  );

  it('shows fresh import pin marks neutrally, but not carried marks', async () => {
    const mark = 'io.mindroom.import_pin_batch';
    const first = { pinned: ['$a'], [mark]: '7d1fac72954644498d22858037a883fe' };
    const second = { pinned: ['$a', '$b'], [mark]: 'bacf5198eed442c8b87f94dd31bb9271' };
    const writes = [first, second, { ...second, pinned: [...second.pinned, '$c'] }];
    const room = makeRoom({
      liveEvents: [
        ...['$a', '$b', '$c'].map((id, ts) => makeEvent(id, { ts })),
        ...writes.map((content, index) =>
          makeEvent(`$pin-${index}`, {
            type: 'm.room.pinned_events',
            stateKey: '',
            content,
            unsigned: index
              ? { prev_content: writes[index - 1], replaces_state: `$pin-${index - 1}` }
              : {},
            ts: 10 + index,
          })
        ),
      ],
    });
    const rendered = await renderThreadedView(false, undefined, { room });
    try {
      const row = (index: number) =>
        rendered.root.findAllByProps({ 'data-message-id': `$pin-${index}` }).at(-1)!;
      for (const [index, target] of ['$a', '$b'].entries()) {
        const disclosure = row(index).find(
          (node) => node.type === 'button' && node.props['aria-expanded'] === false
        );
        act(() => (disclosure.props.onClick as () => void)());
        const cards = row(index).findAll(
          (node) => typeof node.props['data-pin-target'] === 'string'
        );
        expect(cards.map((node) => node.props['data-pin-target'])).toEqual([target]);
        expect(cards[0]!.props['data-pin-time']).toBeUndefined();
      }
      expect(row(2).findByProps({ 'data-pin-target': '$c' }).props['data-pin-time']).toBe(12);
    } finally {
      act(() => rendered.unmount());
    }
  });

  it('ignores a stored pre-upgrade Compact filter in a plain threaded room', async () => {
    const renderer = await renderThreadedView(false, {
      ...createDefaultThreadFilterState(),
      sortBy: 'lastReply',
      resolved: 'exclude',
      forMe: true,
    });

    expect(renderer.root.findAllByType(roomThreadOverviewType as never)).toHaveLength(0);
    expect(getRenderedEventIds(renderer)).toEqual(['$first', '$second', '$third']);
    expect(
      renderer.root.findAllByProps({ role: 'separator', className: 'RoomDayDivider' })
    ).toHaveLength(1);
  });
});
