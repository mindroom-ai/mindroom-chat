import React from 'react';
import { Direction, MatrixEvent, RoomEvent, type EventTimeline, type Room } from 'matrix-js-sdk';
import { act } from 'react-test-renderer';
import { describe, expect, it, vi } from 'vitest';
import {
  createDefaultThreadFilterState,
  type ThreadFilterState,
} from '../../event-store/threads/roomThreadOverviewModel';
import { setKnownMindroomAgents } from '../../matrix/protocol/agentTrustStore';
import { isSilentScheduledEvent } from '../../matrix/protocol/silentScheduleRun';
import { createPasteMarker } from '../../matrix/protocol/pasteAttachmentMarker';
import { workflowContent } from '../../messages/workflow-run/workflowRunEvents.test-utils';
import { keepHistoryReplies } from '../../event-store/timeline/classicHistoryReplies';
import * as roomHistory from '../../event-store/sdk/roomHistoryPageSdk';
import {
  create,
  flushAsyncWork,
  getRenderedEventIds,
  groupRendererMock,
  ignoredUsersMock,
  makeEvent,
  makeRoom,
  makeTimeline,
  messageContentMock,
  reactionOrEditEventMock,
  roomThreadListThreadsMock,
  roomThreadOverviewType,
  settingsState,
  stateEventsByTypeMock,
  threadLastActivityTsMapMock,
  virtualPaginatorState,
  wrapWithSyncEngine,
} from '../test-utils/RoomTimeline.test.shared';
import { importBeforeTests } from '../../../test/utils/importBeforeTests';
import type { RoomViewMode } from '../../navigation/roomViewMode';

vi.mock('../../plugins/pluginEntries', () => ({
  pluginEntries: [
    {
      id: 'example-archive',
      version: '1.0.0',
      plugin: {
        messageDecoration: [() => null],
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

  it.each(['descending activity order', 'a people filter', 'an older focused window'])(
    'keeps the latest loaded room message when using %s',
    async (presentation) => {
      const sender = '@mindroom_sample:example.org';
      const filtered = presentation === 'a people filter';
      const earlier = makeEvent('$earlier', {
        sender,
        ts: 1,
        content: { msgtype: 'm.text', body: 'The first answer' },
      });
      const later = makeEvent('$later', {
        sender: filtered ? '@bob:example.org' : sender,
        ts: 300,
        content: { msgtype: 'm.text', body: 'Following answer' },
      });
      const focused = presentation === 'an older focused window';
      if (focused) settingsState.prefetchDepth = 5;
      const between = focused
        ? Array.from({ length: 60 }, (_, index) => makeEvent(`$between${index}`, { ts: index + 2 }))
        : [];
      const room = makeRoom({ liveEvents: [earlier, ...between, later] });
      messageContentMock.render = (_id, { mEvent, messageConversation }) =>
        mEvent?.getId() === '$earlier' &&
        React.createElement('span', {
          'data-latest-room-event': messageConversation?.latestEventId,
        });
      const renderer = await renderThreadedView(
        !focused,
        {
          ...createDefaultThreadFilterState(),
          sortBy: focused ? 'natural' : 'lastReply',
          ...(focused ? {} : { sortDirection: 'desc' }),
          ...(filtered ? { people: [sender] } : {}),
        },
        {
          room,
          eventId: focused ? '$earlier' : undefined,
          focusEventInRoom: focused,
          viewMode: focused ? 'classic' : 'threaded',
        }
      );
      try {
        if (focused) {
          await act(async () => {
            virtualPaginatorState.lastOptions!.onRangeChange({ start: 0, end: 1 });
            await flushAsyncWork();
          });
        }
        const ids = getRenderedEventIds(renderer);
        if (presentation === 'descending activity order')
          expect(ids).toEqual(['$later', '$earlier']);
        else if (filtered) expect(ids).toEqual(['$earlier']);
        else expect(ids).not.toContain('$later');
        expect(renderer.root.findByProps({ 'data-latest-room-event': '$later' })).toBeTruthy();
      } finally {
        act(() => renderer.unmount());
      }
    }
  );

  it('ignores a loaded silent wake but advances a visible thread root for a real reply', async () => {
    const viewer = '@alice:example.org';
    const agent = '@mindroom_sample:example.org';
    const root = makeEvent('$root', { sender: agent, isThreadRoot: true, ts: 1 });
    const room = Object.assign(makeRoom({ liveEvents: [root] }), { myUserId: viewer });
    const thread = room.createThread('$root', root) as { events: ReturnType<typeof makeEvent>[] };
    Object.assign(thread, { room });
    const inThread = {
      threadRootId: '$root',
      relation: { rel_type: 'm.thread', event_id: '$root' },
    };
    const wake = makeEvent('$wake', {
      ...inThread,
      sender: agent,
      ts: 2,
      content: { msgtype: 'm.text', body: 'Scheduled wake', 'io.mindroom.silent_scheduled': true },
    });
    const reply = makeEvent('$reply', { ...inThread, ts: 3 });
    thread.events.push(wake);
    messageContentMock.render = (_id, { messageConversation }) =>
      React.createElement('span', {
        'data-latest-thread-event': messageConversation?.latestEventId,
      });
    setKnownMindroomAgents(viewer, new Set([agent]));
    let renderer: Awaited<ReturnType<typeof renderThreadedView>> | undefined;
    try {
      expect(isSilentScheduledEvent(wake, room as unknown as Room)).toBe(true);
      renderer = await renderThreadedView(true, undefined, { room });
      expect(renderer.root.findByProps({ 'data-latest-thread-event': '$root' })).toBeTruthy();
      await act(async () => {
        thread.events.push(reply);
        room.__listeners.get(RoomEvent.Timeline)?.(reply, room, false, false, { liveEvent: true });
        await flushAsyncWork(2);
      });
      expect(getRenderedEventIds(renderer)).toEqual(['$root']);
      expect(renderer.root.findByProps({ 'data-latest-thread-event': '$reply' })).toBeTruthy();
    } finally {
      act(() => renderer?.unmount());
      setKnownMindroomAgents(viewer, new Set());
    }
  });

  it('uses a listed-only root’s loaded reply in the sorted Threads view', async () => {
    const sender = '@mindroom_sample:example.org';
    const root = makeEvent('$listed-root', {
      sender,
      isThreadRoot: true,
      content: { msgtype: 'm.text', body: 'Field guide' },
    });
    const reply = makeEvent('$listed-reply', {
      threadRootId: '$listed-root',
      relation: { rel_type: 'm.thread', event_id: '$listed-root' },
      ts: 2,
    });
    const room = makeRoom({ liveEvents: [makeEvent('$unrelated', { ts: 3 })] });
    const thread = room.createThread('$listed-root', root, [reply]);
    Object.assign(thread, {
      findEventById: (id: string) => (id === root.getId() ? root : undefined),
    });
    roomThreadListThreadsMock.push(thread);
    messageContentMock.render = (id, { messageConversation }) =>
      React.createElement('span', {
        'data-conversation-row': id,
        'data-latest-thread-event': messageConversation?.latestEventId,
      });
    const renderer = await renderThreadedView(
      true,
      { ...createDefaultThreadFilterState(), sortBy: 'lastReply', people: [sender] },
      { room }
    );
    try {
      expect(
        room
          .getLiveTimeline()
          .getEvents()
          .map((event) => event.getId())
      ).toEqual(['$unrelated']);
      expect(getRenderedEventIds(renderer)).toEqual(['$listed-root']);
      const shown = renderer.root.findByProps({ 'data-conversation-row': '$listed-root' });
      expect(shown.props['data-latest-thread-event']).toBe('$listed-reply');
    } finally {
      act(() => renderer.unmount());
    }
  });

  it('keeps a Classic history-only reply latest across pagination and a switch to Threads', async () => {
    const sender = '@mindroom_sample:example.org';
    const root = makeEvent('$root', {
      sender,
      ts: 2,
      content: { msgtype: 'm.text', body: 'Reading notes' },
    });
    const preceding = makeEvent('$preceding', {
      sender,
      ts: 1,
      content: { msgtype: 'm.text', body: 'Previous answer' },
    });
    const roomRows = [preceding, root];
    const live = makeTimeline(roomRows, { backwardToken: 'before-root' });
    const room = makeRoom({ liveTimeline: live });
    Object.assign(room.relations, { aggregateParentEvent: vi.fn() });
    const reply = (id: string, ts: number) =>
      makeEvent(id, {
        ts,
        threadRootId: '$root',
        relation: { rel_type: 'm.thread', event_id: '$root' },
      }) as unknown as MatrixEvent;
    const sdkRoom = room as unknown as Room;
    const timeline = live as unknown as EventTimeline;
    const newest = reply('$loaded-reply', 3);
    keepHistoryReplies(sdkRoom, timeline, [newest]);
    const paginate = vi.spyOn(roomHistory, 'paginateRoomHistory').mockImplementation(async () => {
      roomRows.unshift(makeEvent('$older-room-message', { ts: 0 }));
      keepHistoryReplies(sdkRoom, timeline, [reply('$older-reply', 1)]);
      live.setPaginationToken(null, Direction.Backward);
      return false;
    });
    messageContentMock.render = (id, { messageConversation }) =>
      React.createElement('span', {
        'data-conversation-row': id,
        'data-latest-thread-event': messageConversation?.latestEventId,
      });
    const renderer = await renderThreadedView(true, undefined, { room, viewMode: 'classic' });
    try {
      const showLoadedWindow = async (end: number) => {
        await act(async () => {
          virtualPaginatorState.lastOptions?.onRangeChange({ start: 0, end });
          await flushAsyncWork();
        });
      };
      const expectRoomLatest = () => {
        const shown = renderer.root.findByProps({ 'data-conversation-row': '$preceding' });
        expect(shown.props['data-latest-thread-event']).toBe('$preceding');
      };
      const expectContinued = () => {
        expect(room.getThread('$root')).toBeNull();
        expect(getRenderedEventIds(renderer)).toEqual(
          expect.arrayContaining(['$root', '$loaded-reply'])
        );
        const shown = renderer.root.findByProps({ 'data-conversation-row': '$root' });
        expect(shown.props['data-latest-thread-event']).toBe('$loaded-reply');
      };
      await showLoadedWindow(3);
      expectRoomLatest();
      expectContinued();
      await act(async () => {
        await virtualPaginatorState.lastOptions?.onEnd?.(true);
        await flushAsyncWork();
      });
      expect(paginate).toHaveBeenCalled();
      await showLoadedWindow(5);
      expect(getRenderedEventIds(renderer)).toContain('$older-reply');
      expectContinued();

      const { RoomTimeline } = await import('../RoomTimeline');
      const timeline = renderer.root.findByType(RoomTimeline);
      const props = timeline.props as React.ComponentProps<typeof RoomTimeline>;
      await act(async () => {
        renderer.update(
          wrapWithSyncEngine(React.createElement(RoomTimeline, { ...props, viewMode: 'threaded' }))
        );
        await flushAsyncWork();
      });
      expect(getRenderedEventIds(renderer)).not.toContain('$loaded-reply');
      expectRoomLatest();
      const shown = renderer.root.findByProps({ 'data-conversation-row': '$root' });
      expect(shown.props['data-latest-thread-event']).toBe('$loaded-reply');
    } finally {
      paginate.mockRestore();
      act(() => renderer.unmount());
    }
  });

  it('keeps a room without agents in the order it was sent, without the toolbar', async () => {
    const renderer = await renderThreadedView(false);

    expect(renderer.root.findAllByType(roomThreadOverviewType as never)).toHaveLength(0);
    expect(getRenderedEventIds(renderer)).toEqual(['$first', '$second', '$third']);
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
