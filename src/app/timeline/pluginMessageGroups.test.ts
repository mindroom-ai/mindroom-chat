// @vitest-environment jsdom
import { EventEmitter } from 'node:events';
import type { Virtualizer } from '@tanstack/react-virtual';
import { act, renderHook } from '@testing-library/react';
import {
  createClient,
  EventStatus,
  MatrixEvent,
  type EventTimeline,
  type EventTimelineSet,
  type IEvent,
  Room,
  type Thread,
} from 'matrix-js-sdk';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ClientConfig } from '../config/useClientConfig';
import {
  getShownHistoryReplies,
  keepHistoryReplies,
} from '../event-store/timeline/classicHistoryReplies';
import { getRenderableEventEntries } from '../event-store/timeline/roomTimelineEvents';
import { getEventElementById } from '../event-store/timeline/timelineScrollUtils';
import { registerTrustClient } from '../matrix/protocol/agentTrustStore';
import { SILENT_SCHEDULE_TRIGGER_EVENT_TYPE } from '../matrix/protocol/silentScheduleRun';
import { SOURCE_KIND_KEY } from '../matrix/protocol/triggerWake';
import { LIVE_ACTIVITY_KEY } from '../messages/live/useLiveReplyContent';
import type { MessageRenderer, PluginEvent } from '../plugins/messageRenderers';
import {
  collectRoomSilentWakeBreaks,
  collectThreadSilentWakeBreaks,
  createGroupedReplyAboveVirtualizer,
  planPluginMessageGroups,
  type PluginMessageGroupPlan,
} from './pluginMessageGroups';
import { buildClassicRoomRowEntries } from './roomTimelineClassicRows';
import { EMPTY_TURN_FOLD_VIEW } from './threadTurnFolds';
import { useTimelineRowMeasurementResets } from './timelineRowMeasurements';
import type { TimelineListLedger } from './TimelineViewport';
import { useThreadReplyAbove } from './useThreadReplyAbove';
import { useThreadRenderState } from './useThreadRenderState';

const registry = vi.hoisted(() => [
  { id: 'sample', tag: 'sample@1', messageRenderers: [] as MessageRenderer[] },
]);
vi.mock('../plugins/registry', () => ({ registeredPlugins: registry }));

const ROOM = '!room:example.org';
const AGENT = '@mindroom_sample:example.org';
const VIEWER = '@reader:example.org';
const START = new Date(2026, 0, 1, 12).getTime();
const content = { msgtype: 'm.text', body: 'Row', batch: 'a' };
const event = (id: string, patch: Partial<IEvent> = {}) =>
  new MatrixEvent({
    event_id: id,
    room_id: ROOM,
    sender: AGENT,
    type: 'm.room.message',
    origin_server_ts: START,
    content,
    ...patch,
  });
const withRelation = (rel_type: string) => ({
  ...content,
  'm.relates_to': { rel_type, event_id: '$root' },
});
const set = (
  children: (
    id: string,
    relation: string
  ) => { getRelations: () => MatrixEvent[] } | undefined = () => undefined
) => ({ relations: { getChildEventsForEvent: children } }) as unknown as EventTimelineSet;
const emptySet = set();
const key = vi.fn(({ content: current }: PluginEvent) =>
  typeof current.batch === 'string' ? current.batch : undefined
);
const render = {
  match: (row: PluginEvent) => row.content.batch !== undefined,
  Component: () => null,
  group: { Component: () => null, key },
} satisfies MessageRenderer;
type Rows = Parameters<typeof planPluginMessageGroups>[0];
const rows = (events: MatrixEvent[]): Rows => ({
  events,
  roomId: ROOM,
  viewerId: VIEWER,
  timelineSetFor: () => emptySet,
  isHidden: () => false,
  voiceTranscripts: { hiddenEventIds: new Set(), byVoiceId: new Map(), pendingVoiceIds: new Set() },
  approvalTimeline: {
    hiddenEventIds: new Set(),
    historyByResponseId: new Map(),
    fallbackGroupsByEventId: new Map(),
  },
});
const blocked = (id: string) => new Set([id]);
const edit = (status?: EventStatus) => {
  const patch = event('$edit', {
    origin_server_ts: START + 1,
    content: {
      'm.relates_to': { rel_type: 'm.replace', event_id: '$barrier' },
      'm.new_content': { ...content, body: 'Edited' },
    },
  });
  if (status) patch.setStatus(status);
  return patch;
};

beforeEach(() => {
  registry[0]!.messageRenderers = [render];
  key.mockClear();
});

it('does not visit events when grouping is disabled or there are no enabled group renderers', () => {
  const read = vi.spyOn(event('$head'), 'getId');
  const input = rows([]);
  Object.defineProperty(input, 'events', { get: read });
  const disabled = planPluginMessageGroups(input, undefined, false);
  const config = { plugins: { sample: { enabled: false } } } as unknown as ClientConfig;
  expect(planPluginMessageGroups(input, config)).toBe(disabled);
  registry[0]!.messageRenderers = [{ ...render, group: undefined }];
  expect(planPluginMessageGroups(input, undefined)).toBe(disabled);
  expect(read).not.toHaveBeenCalled();
});

it('uses the trimmed key of the winning renderer and latest edit, skipping hidden or rowless events', () => {
  const patch = edit();
  patch.event.content![SOURCE_KIND_KEY] = 'scheduled'; // An edit does not start a turn.
  const input = rows([
    event('$head', { content: { ...content, batch: ' a ' } }),
    event('$hidden'),
    patch,
    event('$barrier'),
    event('$single', { content: { ...content, batch: 'b' } }),
  ]);
  input.isHidden = (e) => e.getId() === '$hidden';
  input.timelineSetFor = (e) =>
    e.getId() === '$barrier'
      ? set((_, relation) =>
          relation === 'm.replace' ? { getRelations: () => [patch] } : undefined
        )
      : emptySet;
  const plan = planPluginMessageGroups(input, undefined);
  expect([...plan.byAnchor.keys()]).toEqual(['$head']);
  expect([...plan.hiddenEventIds]).toEqual(['$barrier']);
  expect([...plan.anchorByTail]).toEqual([['$barrier', '$head']]);
  expect(
    plan.byAnchor.get('$head')?.members.map(({ pluginEvent }) => pluginEvent.content.body)
  ).toEqual(['Row', 'Edited']);
  expect(key.mock.calls.map(([row]) => row.eventId)).toEqual(['$head', '$barrier', '$single']);
});

it('does not group when the winning renderer has no group but a later renderer does', () => {
  registry[0]!.messageRenderers = [{ ...render, group: undefined }, render];
  const input = rows([event('$head'), event('$tail')]);
  expect(planPluginMessageGroups(input, undefined).byAnchor.size).toBe(0);
  expect(key).not.toHaveBeenCalled();
});

it.each(['scheduled', 'external_trigger', 'reactive_trigger', 'hook_dispatch', 'hook'])(
  'keeps adjacent %s prompts separate',
  (kind) => {
    const prompt = {
      ...content,
      [SOURCE_KIND_KEY]: kind,
      ...(kind === 'hook' && { 'com.mindroom.original_sender': '@person:example.org' }),
    };
    const input = rows([
      event('$before'),
      event('$prompt1', { content: prompt }),
      event('$prompt2', { content: prompt }),
      event('$head'),
      event('$tail'),
    ]);
    const plan = planPluginMessageGroups(input, undefined);
    expect([...plan.anchorByTail]).toEqual([['$tail', '$head']]);
    expect(key.mock.calls.map(([row]) => row.eventId)).toEqual(['$before', '$head', '$tail']);
  }
);

it.each(['rowless', 'hidden'])('splits a group at a %s silent schedule wake-up', (visibility) => {
  const wake = event('$wake', {
    type: visibility === 'rowless' ? SILENT_SCHEDULE_TRIGGER_EVENT_TYPE : 'm.room.message',
    content: { ...content, [SOURCE_KIND_KEY]: 'silent_scheduled' },
  });
  const input = rows([event('$a'), event('$b'), wake, event('$c'), event('$d')]);
  if (visibility === 'hidden') input.isHidden = (e) => e === wake;
  const plan = planPluginMessageGroups(input, undefined);
  expect([...plan.anchorByTail]).toEqual([
    ['$b', '$a'],
    ['$d', '$c'],
  ]);
});

const silentWake = (patch: Partial<IEvent> = {}) =>
  event('$wake', {
    type: SILENT_SCHEDULE_TRIGGER_EVENT_TYPE,
    origin_server_ts: START + 1,
    content: { 'io.mindroom.silent_scheduled': true },
    ...patch,
  });

it.each([
  { threadReply: false, showThreadRepliesInRoom: false, splits: true },
  { threadReply: true, showThreadRepliesInRoom: false, splits: false },
  { threadReply: true, showThreadRepliesInRoom: true, splits: true },
])(
  'preserves room wake boundaries after row filtering: %o',
  ({ threadReply, showThreadRepliesInRoom, splits }) => {
    const room = { roomId: ROOM, myUserId: VIEWER } as Room;
    const head = event('$head');
    const tail = event('$tail', { origin_server_ts: START + 2 });
    const wake = threadReply
      ? silentWake({
          content: { ...withRelation('m.thread'), 'io.mindroom.silent_scheduled': true },
        })
      : silentWake();
    const linkedTimelines = [
      { getEvents: () => [head, wake] } as EventTimeline,
      { getEvents: () => [tail] } as EventTimeline,
    ];
    const visible = getRenderableEventEntries(
      linkedTimelines,
      room,
      undefined,
      new Set(),
      true,
      false,
      false,
      showThreadRepliesInRoom
    ).map(({ event }) => event);
    expect(visible).toEqual([head, tail]);
    const breakBeforeEventIds = collectRoomSilentWakeBreaks(
      linkedTimelines,
      room,
      visible,
      showThreadRepliesInRoom
    );
    expect(breakBeforeEventIds).toEqual(splits ? new Set(['$tail']) : undefined);
    expect(
      planPluginMessageGroups({ ...rows(visible), breakBeforeEventIds }, undefined).anchorByTail
    ).toEqual(splits ? new Map() : new Map([['$tail', '$head']]));
  }
);

const classicTimeline = (...events: MatrixEvent[]) =>
  ({ getEvents: () => events, getNeighbouringTimeline: () => null }) as unknown as EventTimeline;

const projectClassicRows = (room: Room, linkedTimelines: EventTimeline[]) => {
  const filters = {
    ignoredUsersSet: new Set<string>(),
    showHiddenEvents: false,
    hideMembershipEvents: false,
    hideNickAvatarEvents: false,
  };
  const roomEntries = getRenderableEventEntries(
    linkedTimelines,
    room,
    undefined,
    filters.ignoredUsersSet,
    filters.showHiddenEvents,
    filters.hideMembershipEvents,
    filters.hideNickAvatarEvents,
    true
  );
  return buildClassicRoomRowEntries(
    room,
    roomEntries,
    getShownHistoryReplies(room, linkedTimelines, filters),
    filters,
    linkedTimelines.find((part) => part.getEvents().length > 0)?.getEvents()[0]
  ).map(({ event }) => event);
};

it.each([
  { source: 'SDK thread timeline', threadWake: true },
  { source: 'room timeline', threadWake: true },
  { source: 'room timeline', threadWake: false },
])(
  'splits Classic SDK thread replies at a wake in the $source (thread relation: $threadWake)',
  ({ source, threadWake }) => {
    const root = event('$root', { sender: VIEWER, origin_server_ts: START - 1 });
    const relation = withRelation('m.thread');
    const head = event('$a', { content: relation });
    const wake = threadWake
      ? silentWake({ content: { ...relation, 'io.mindroom.silent_scheduled': true } })
      : silentWake();
    const tail = event('$b', { content: relation, origin_server_ts: START + 2 });
    const sdkWake = source === 'SDK thread timeline';
    const linkedTimelines = [sdkWake ? classicTimeline(root) : classicTimeline(root, wake)];
    const room = {
      roomId: ROOM,
      myUserId: VIEWER,
      getThreads: () => [
        {
          id: '$root',
          liveTimeline: sdkWake
            ? classicTimeline(root, head, wake, tail)
            : classicTimeline(root, head, tail),
        },
      ],
    } as unknown as Room;

    const visible = projectClassicRows(room, linkedTimelines);
    expect(visible).toEqual([root, head, tail]);
    const input = rows(visible);
    expect(planPluginMessageGroups(input, undefined).anchorByTail.get('$b')).toBe('$a');
    const breakBeforeEventIds = collectRoomSilentWakeBreaks(linkedTimelines, room, visible, true);
    expect(breakBeforeEventIds).toEqual(new Set(['$b']));
    expect(
      planPluginMessageGroups({ ...input, breakBeforeEventIds }, undefined).byAnchor.size
    ).toBe(0);
  }
);

it.each(['retained history', 'room timeline'])(
  'splits Classic retained replies at a wake in the %s',
  (source) => {
    const room = {
      roomId: ROOM,
      myUserId: VIEWER,
      getThreads: () => [],
      relations: { aggregateParentEvent: vi.fn() },
    } as unknown as Room;
    const root = event('$root', { sender: VIEWER, origin_server_ts: START - 1 });
    const later = event('$later', { sender: VIEWER, origin_server_ts: START + 3 });
    const relation = withRelation('m.thread');
    const head = event('$h1', { content: relation });
    const tail = event('$h2', { content: relation, origin_server_ts: START + 2 });
    const historyWake = source === 'retained history';
    const wake = historyWake
      ? silentWake({
          event_id: '$silentWake',
          // At equal timestamps the wake's ID puts it after $h1.
          origin_server_ts: START,
          content: { ...relation, 'io.mindroom.silent_scheduled': true },
        })
      : silentWake();
    const timeline = historyWake
      ? classicTimeline(root, later)
      : classicTimeline(root, wake, later);
    keepHistoryReplies(room, timeline, historyWake ? [head, wake, tail] : [head, tail]);

    const linkedTimelines = [timeline];
    const visible = projectClassicRows(room, linkedTimelines);
    expect(visible).toEqual([root, head, tail, later]);
    const input = rows(visible);
    expect(planPluginMessageGroups(input, undefined).anchorByTail.get('$h2')).toBe('$h1');
    const breakBeforeEventIds = collectRoomSilentWakeBreaks(linkedTimelines, room, visible, true);
    expect(breakBeforeEventIds).toEqual(new Set(['$h2']));
    expect(
      planPluginMessageGroups({ ...input, breakBeforeEventIds }, undefined).byAnchor.size
    ).toBe(0);
  }
);

it.each(['thread', 'cross-room fork prefix'])(
  'preserves wake boundaries in a %s projection',
  (where) => {
    const fork = where !== 'thread';
    const parentRoomId = '!parent:example.org';
    const parentRoom = { roomId: parentRoomId, myUserId: VIEWER } as Room;
    const room = Object.assign(new EventEmitter(), {
      roomId: ROOM,
      myUserId: VIEWER,
      client: Object.assign(new EventEmitter(), {
        getRoom: (id: string) => (id === parentRoomId ? parentRoom : null),
      }),
    }) as unknown as Room;
    const root = event('$root', { sender: VIEWER, origin_server_ts: START - 1 });
    const relation = withRelation('m.thread');
    if (fork) relation['m.relates_to'].event_id = '$parent';
    const rowRoomId = fork ? parentRoomId : ROOM;
    const head = event('$head', { room_id: rowRoomId, content: relation });
    const tail = event('$tail', { room_id: rowRoomId, content: relation });
    const wake = silentWake({
      room_id: rowRoomId,
      // At equal timestamps, the event ID puts this wake between $head and $tail.
      event_id: '$middle',
      origin_server_ts: START,
      content: { ...relation, 'io.mindroom.silent_scheduled': true },
    });
    const raw = [head, wake, tail];
    const prefixEvents = fork ? raw : [];
    const thread = Object.assign(new EventEmitter(), {
      id: '$root',
      rootEvent: root,
      events: fork ? [] : raw,
      getUnfilteredTimelineSet: () => ({
        getLiveTimeline: () => ({ getNeighbouringTimeline: () => null }),
      }),
    }) as unknown as Thread;
    // buildThreadEvents is private; run the real render-state hook that calls it.
    const { result } = renderHook(() =>
      useThreadRenderState({
        room,
        roomTimelineSet: emptySet,
        threadId: '$root',
        thread,
        threadInitialCacheHydrated: true,
        prefixEvents,
      })
    );
    const { threadEvents, ownThreadEvents } = result.current;
    expect(threadEvents).toEqual(fork ? [head, tail, root] : [root, head, tail]);
    const input = {
      ...rows(threadEvents),
      threadId: '$root',
      forkPrefixEventIds: fork ? new Set(['$head', '$tail']) : undefined,
    };
    expect(planPluginMessageGroups(input, undefined).anchorByTail.get('$tail')).toBe('$head');
    const breakBeforeEventIds = collectThreadSilentWakeBreaks(
      ownThreadEvents,
      prefixEvents,
      threadEvents,
      thread.events,
      room,
      (event) => (event.getRoomId() === parentRoomId ? parentRoom : room)
    );
    expect(breakBeforeEventIds).toEqual(new Set(['$tail']));
    expect(
      planPluginMessageGroups({ ...input, breakBeforeEventIds }, undefined).byAnchor.size
    ).toBe(0);
  }
);

it('carries a fork prefix wake past an event without a projected row', () => {
  const room = { roomId: ROOM, myUserId: VIEWER } as Room;
  const head = event('$head');
  const tail = event('$tail');
  const reaction = event('$reaction', { type: 'm.reaction' });
  expect(
    collectThreadSilentWakeBreaks(
      [],
      [head, silentWake(), reaction, tail],
      [head, tail],
      [],
      room,
      () => room
    )
  ).toEqual(new Set(['$tail']));
});

it('keeps a break even when the marked row is hidden', () => {
  const input = rows([event('$head'), event('$hidden'), event('$tail')]);
  input.breakBeforeEventIds = new Set(['$hidden']);
  input.isHidden = (event) => event.getId() === '$hidden';
  expect(planPluginMessageGroups(input, undefined).byAnchor.size).toBe(0);
});

it('groups ordinary same-person messages and a plain hook with a server-trusted renderer', () => {
  registry[0]!.messageRenderers = [{ ...render, trust: 'server' }];
  const sender = '@person:example.org';
  const input = rows([
    event('$head', { sender }),
    event('$tail', { sender }),
    event('$hook', { sender, content: { ...content, [SOURCE_KIND_KEY]: 'hook' } }),
  ]);
  const plan = planPluginMessageGroups(input, undefined);
  expect([...plan.anchorByTail]).toEqual([
    ['$tail', '$head'],
    ['$hook', '$head'],
  ]);
});

it('changes the group boundary reset key only when member IDs or content change', () => {
  const contentKey = (tail: MatrixEvent) =>
    planPluginMessageGroups(rows([event('$head'), tail]), undefined).byAnchor.get('$head')
      ?.contentKey;
  const original = contentKey(event('$tail'));
  expect(original).toBeDefined();
  expect(contentKey(event('$tail'))).toBe(original);
  expect(contentKey(event('$new-tail'))).not.toBe(original);
  expect(contentKey(event('$tail', { content: { ...content, body: 'Edited' } }))).not.toBe(
    original
  );
});

it('normalizes warmup activity only for same-homeserver agents with a server-trusted renderer', () => {
  registry[0]!.messageRenderers = [{ ...render, trust: 'server' }];
  const suffix = 'Checking files';
  const warmup = {
    ...content,
    body: `Row\n\n${suffix}`,
    format: 'org.matrix.custom.html',
    formatted_body: `<p>Row</p><p>${suffix}</p>`,
    'io.mindroom.warmup_suffix': suffix,
  };
  const input = rows([
    event('$person1', { sender: '@person:example.org', content: warmup }),
    event('$person2', { sender: '@person:example.org', content: warmup }),
    event('$agent1', { content: warmup }),
    event('$agent2', { content: warmup }),
  ]);
  const { byAnchor } = planPluginMessageGroups(input, undefined);
  expect(byAnchor.get('$person1')?.members.map(({ pluginEvent }) => pluginEvent.content)).toEqual([
    warmup,
    warmup,
  ]);
  expect(byAnchor.get('$agent1')?.members.map(({ pluginEvent }) => pluginEvent.content)).toEqual([
    { ...warmup, body: 'Row', formatted_body: '<p>Row</p>', [LIVE_ACTIVITY_KEY]: suffix },
    { ...warmup, body: 'Row', formatted_body: '<p>Row</p>', [LIVE_ACTIVITY_KEY]: suffix },
  ]);
});

it('groups a custom agent and normalizes warmup only in the owning room of a fork prefix', () => {
  const mx = createClient({ baseUrl: 'https://example.org', userId: VIEWER });
  const parent = new Room('!parent:example.org', mx, VIEWER);
  const child = new Room(ROOM, mx, VIEWER);
  mx.store.storeRoom(parent);
  mx.store.storeRoom(child);
  const sender = '@helper:example.org';
  const state = (type: string, value: object, state_key = '') =>
    new MatrixEvent({ type, content: value, state_key, sender: AGENT, room_id: parent.roomId });
  parent.currentState.setStateEvents([
    state('m.room.create', { room_version: '12' }),
    state('m.room.power_levels', {}),
    state('io.mindroom.router', { user_id: AGENT }),
    state('io.mindroom.accounts', { accounts: [sender] }, AGENT),
  ]);
  const dispose = registerTrustClient(mx);
  try {
    const suffix = 'Checking files';
    const warmup = {
      ...content,
      body: `Row\n\n${suffix}`,
      format: 'org.matrix.custom.html',
      formatted_body: `<p>Row</p><p>${suffix}</p>`,
      'io.mindroom.warmup_suffix': suffix,
    };
    const prefix = { ...warmup, 'm.relates_to': { rel_type: 'm.thread', event_id: '$parent' } };
    const input = rows([
      event('$parent1', { sender, room_id: parent.roomId, content: prefix }),
      event('$parent2', { sender, room_id: parent.roomId, content: prefix }),
      event('$child1', { sender, content: warmup }),
      event('$child2', { sender, content: warmup }),
    ]);
    input.forkPrefixEventIds = new Set(['$parent1', '$parent2']);
    const plan = planPluginMessageGroups(input, undefined);
    expect([...plan.anchorByTail]).toEqual([['$parent2', '$parent1']]);
    const normalized = {
      ...prefix,
      body: 'Row',
      formatted_body: '<p>Row</p>',
      [LIVE_ACTIVITY_KEY]: suffix,
    };
    expect(key.mock.calls.map(([row]) => row.content)).toEqual([normalized, normalized]);
  } finally {
    dispose();
  }
});

it('keeps a finishing reply standalone in its thread, even after an ordinary correction', () => {
  const threadContent = withRelation('m.thread');
  const head = event('$head', { content: threadContent });
  const tail = event('$barrier', {
    content: { ...threadContent, 'io.mindroom.stream_status': 'streaming' },
  });
  const next = event('$next', { origin_server_ts: START + 100 });
  const input = { ...rows([head, tail, next]), threadId: '$root' };
  expect(planPluginMessageGroups(input, undefined).byAnchor.size).toBe(0);

  const finish = edit();
  finish.event.origin_server_ts = START + 200;
  finish.event.content!['m.new_content'] = { ...content, 'io.mindroom.stream_status': 'completed' };
  const correction = edit();
  correction.event.event_id = '$correction';
  correction.event.origin_server_ts = START + 300;
  input.timelineSetFor = (e) =>
    e === tail
      ? set((_, relation) =>
          relation === 'm.replace' ? { getRelations: () => [finish, correction] } : undefined
        )
      : emptySet;
  const plan = planPluginMessageGroups(input, undefined);
  expect(plan.byAnchor.size).toBe(0);
  expect(plan.hiddenEventIds.has('$barrier')).toBe(false);
});

const sendState = (status: EventStatus) => (e: MatrixEvent) => {
  e.setStatus(status);
};
const barrierRows = (timelineSet: EventTimelineSet) => ({
  timelineSetFor: (e: MatrixEvent) => (e.getId() === '$barrier' ? timelineSet : emptySet),
});
const editState = (status?: EventStatus) => () => {
  const patch = edit(status);
  if (!status) vi.spyOn(patch, 'isDecryptionFailure').mockReturnValue(true);
  return barrierRows(
    set((_, relation) => (relation === 'm.replace' ? { getRelations: () => [patch] } : undefined))
  );
};
const isBarrierId = (id: string | undefined) => id === '$barrier';
const isBarrier = (event: MatrixEvent) => isBarrierId(event.getId());
type Barrier = [
  string,
  Partial<IEvent>,
  (Partial<Rows> | ((e: MatrixEvent) => Partial<Rows> | void))?,
];
const barriers: Barrier[] = [
  ['state', { type: 'm.room.name', state_key: '' }],
  ['sticker', { type: 'm.sticker' }],
  ['encrypted', { type: 'm.room.encrypted' }],
  [
    'failed decryption',
    {},
    (e) => {
      vi.spyOn(e, 'isDecryptionFailure').mockReturnValue(true);
    },
  ],
  ['bad encrypted placeholder', { content: { ...content, msgtype: 'm.bad.encrypted' } }],
  [
    'redacted',
    {},
    (e) => {
      vi.spyOn(e, 'isRedacted').mockReturnValue(true);
    },
  ],
  ['pending send', {}, sendState(EventStatus.SENDING)],
  ['failed send', {}, sendState(EventStatus.NOT_SENT)],
  ['failed edit send', {}, editState(EventStatus.NOT_SENT)],
  ['undecryptable newer edit', {}, editState()],
  ['live stream', { content: { ...content, 'io.mindroom.stream_status': 'streaming' } }],
  ['open thread root', {}, { threadId: '$barrier' }],
  [
    'thread root',
    {},
    (e) => {
      vi.spyOn(e, 'threadRootId', 'get').mockReturnValue('$barrier');
    },
  ],
  ['thread replies', {}, { hasThreadReplies: (id) => id === '$barrier' }],
  [
    'quoted reply',
    { content: { ...content, 'm.relates_to': { 'm.in_reply_to': { event_id: '$head' } } } },
  ],
  ['missing relation index', {}, barrierRows({} as EventTimelineSet)],
  [
    'reaction',
    {},
    barrierRows(set(() => ({ getRelations: () => [event('$reaction', { type: 'm.reaction' })] }))),
  ],
  ['pinned', {}, { pinnedIds: blocked('$barrier') }],
  ['forks', {}, { forksByPoint: blocked('$barrier') }],
  ['Find result', {}, { findResultId: '$barrier' }],
  ['editor', {}, { editingEventId: '$barrier' }],
  ['quiet marker', {}, { isQuietMarker: isBarrier }],
  ['closed fold', {}, { isFoldBreak: isBarrierId, isHidden: isBarrier }],
  ['untrusted sender', { sender: '@mindroom_sample:elsewhere.org' }],
  ['no key', { content: { ...content, batch: ' ' } }],
];

it.each(barriers)('never uses a %s as a head, tail or bridge', (_, patch, options) => {
  const barrier = event('$barrier', patch);
  const input = rows([event('$head'), barrier, event('$tail')]);
  const overrides = typeof options === 'function' ? options(barrier) : options;
  expect(planPluginMessageGroups({ ...input, ...overrides }, undefined).byAnchor.size).toBe(0);
});

const overlay = () => new Map([['$barrier', undefined as never]]);
const overlays: [string, (input: Rows) => Partial<Rows>][] = [
  [
    'voice transcript',
    (input) => ({ voiceTranscripts: { ...input.voiceTranscripts, byVoiceId: overlay() } }),
  ],
  [
    'pending voice transcript',
    (input) => ({
      voiceTranscripts: { ...input.voiceTranscripts, pendingVoiceIds: blocked('$barrier') },
    }),
  ],
  ['paste', () => ({ pasteAttachments: { byCaption: overlay(), hiddenEventIds: new Set() } })],
  ['reply card', () => ({ replyCards: { byReply: overlay(), hiddenEventIds: new Set() } })],
  [
    'approval history',
    (input) => ({
      approvalTimeline: { ...input.approvalTimeline, historyByResponseId: overlay() },
    }),
  ],
  [
    'approval fallback',
    (input) => ({
      approvalTimeline: { ...input.approvalTimeline, fallbackGroupsByEventId: overlay() },
    }),
  ],
  ['secret request', () => ({ secretRequestPlan: { byReply: overlay() } })],
  [
    'workflow shelf',
    () => ({
      workflowRunShelves: {
        byAnchor: overlay(),
        hiddenEventIds: new Set(),
        completedSingleIds: new Set(),
      },
    }),
  ],
];
it.each(overlays)('preserves a host %s overlay', (_, add) => {
  const input = rows([event('$head'), event('$barrier'), event('$tail')]);
  expect(planPluginMessageGroups({ ...input, ...add(input) }, undefined).byAnchor.size).toBe(0);
});

type Split = [string, Partial<IEvent>, ((input: Rows) => void)?];
const midnight = new Date(2026, 0, 2).getTime();
it('keeps the unread members together without hiding them under a read member', () => {
  const input = rows([event('$read'), event('$unread'), event('$later')]);
  input.splitGroupBefore = (previousId) => previousId === '$read';
  const plan = planPluginMessageGroups(input, undefined);
  expect([...plan.byAnchor.keys()]).toEqual(['$unread']);
  expect([...plan.anchorByTail]).toEqual([['$later', '$unread']]);
});

it.each<Split>([
  ['sender', { sender: '@mindroom_other:example.org' }],
  ['room', { room_id: '!other:example.org' }],
  ['thread', { content: withRelation('m.thread') }],
  ['key', { content: { ...content, batch: 'b' } }],
  [
    'day',
    { origin_server_ts: midnight },
    (input) => {
      input.events[0]!.event.origin_server_ts = midnight - 1000;
    },
  ],
  ['time gap', { origin_server_ts: START + 120_000 }],
  [
    'fork prefix',
    { content: withRelation('m.thread') },
    (input) => {
      input.events[0]!.event.content = withRelation('m.thread');
      input.forkPrefixEventIds = blocked('$head');
    },
  ],
  [
    'unread divider',
    {},
    (input) => {
      input.getAbsoluteIndex = (i) => i;
      input.readUptoAbsoluteIndex = 0;
    },
  ],
  [
    'renderer instance',
    { content: { ...content, body: 'Other renderer' } },
    () => {
      registry[0]!.messageRenderers = [
        { ...render, match: (row) => row.content.body === 'Other renderer' },
        render,
      ];
    },
  ],
])('splits otherwise eligible rows at a different %s', (_, patch, apply) => {
  const input = rows([event('$head'), event('$tail', patch)]);
  apply?.(input);
  expect(planPluginMessageGroups(input, undefined).byAnchor.size).toBe(0);
  expect(key).toHaveBeenCalledTimes(2);
});

describe('useTimelineRowMeasurementResets (plugin group anchors)', () => {
  const setup = (anchor?: HTMLElement) => {
    const input = {
      ...rows([event('$before'), event('$head'), event('$tail'), event('$last')]),
      pinnedIds: blocked('$before'),
    };
    const plan = planPluginMessageGroups(input, undefined);
    const resizeItem = vi.fn();
    const virtualizer = {
      elementsCache: new Map(anchor ? [['$head', anchor]] : []),
      resizeItem,
    } as unknown as Virtualizer<HTMLDivElement, Element>;
    type Props = {
      plan: PluginMessageGroupPlan | undefined;
      hiddenIds: ReadonlySet<string>;
      estimate: (index: number) => number;
    };
    const { rerender } = renderHook<void, Props>(
      ({ plan: next, hiddenIds, estimate }: Props) =>
        useTimelineRowMeasurementResets({
          virtualizer,
          events: input.events,
          estimate: (index) =>
            hiddenIds.has(input.events[index - 1]?.getId() ?? '') ? 0 : estimate(index),
          indexOffset: 1,
          hiddenIds,
          pluginAnchors: next?.byAnchor,
        }),
      { initialProps: { plan, hiddenIds: plan.hiddenEventIds, estimate: () => 24 } }
    );
    resizeItem.mockClear();
    const update = (next: PluginMessageGroupPlan | undefined, hiddenIds = next?.hiddenEventIds) =>
      rerender({ plan: next, hiddenIds: hiddenIds ?? new Set(), estimate: (index) => 40 + index });
    return { input, plan, resizeItem, update };
  };

  it('resets an unmounted anchor to its fresh estimate when its group dissolves', () => {
    const { resizeItem, update } = setup();
    update(undefined);
    expect(resizeItem.mock.calls).toEqual([
      [3, 43],
      [4, 44],
      [2, 42],
    ]);
  });

  it('resets a detached anchor to its fresh estimate when its membership changes', () => {
    const { input, resizeItem, update } = setup(document.createElement('div'));
    update(
      planPluginMessageGroups({ ...input, pinnedIds: new Set(['$before', '$last']) }, undefined)
    );
    expect(resizeItem.mock.calls).toEqual([
      [3, 0],
      [4, 44],
      [2, 42],
    ]);
  });

  it('lets a connected anchor measure itself when its group dissolves', () => {
    const anchor = document.body.appendChild(document.createElement('div'));
    try {
      const { resizeItem, update } = setup(anchor);
      update(undefined);
      expect(resizeItem.mock.calls).toEqual([
        [3, 43],
        [4, 44],
      ]);
    } finally {
      anchor.remove();
    }
  });

  it('resets an offscreen anchor when the winning component changes but its content does not', () => {
    const { input, plan, resizeItem, update } = setup();
    const Component = () => null;
    registry[0]!.messageRenderers = [{ ...render, group: { ...render.group, Component } }, render];
    const next = planPluginMessageGroups(input, undefined);
    expect(next.byAnchor.get('$head')).toMatchObject({
      Component,
      contentKey: plan.byAnchor.get('$head')!.contentKey,
    });
    update(next);
    expect(resizeItem.mock.calls).toEqual([
      [3, 0],
      [4, 0],
      [2, 42],
    ]);
  });

  it('does not reset an anchor with the same content key and component', () => {
    const { input, resizeItem, update } = setup();
    update(planPluginMessageGroups(input, undefined));
    expect(resizeItem.mock.calls).toEqual([
      [3, 0],
      [4, 0],
    ]);
  });

  it('sizes a former anchor to 0 instead of an estimate when it is now hidden', () => {
    const { resizeItem, update } = setup();
    update(undefined, blocked('$head'));
    expect(resizeItem.mock.calls).toEqual([
      [2, 0],
      [3, 43],
      [4, 44],
    ]);
  });
});

const appendTile = (inner: HTMLElement, id: string) => {
  const tile = inner.appendChild(document.createElement('div'));
  const append = (eventId: string) => {
    const row = tile.appendChild(document.createElement('div'));
    row.dataset.messageId = eventId;
    return row;
  };
  return { tile, head: append(id), append };
};

const groupTailIds = ['$tail1', '$tail2', '$tail3', '$tail4'];
const multiMemberPlan = () =>
  planPluginMessageGroups(
    rows([event('$head'), ...groupTailIds.map((id) => event(id))]),
    undefined
  );

it.each([
  { label: 'only the day divider is readable', top: 280, bottom: 350, exposed: false },
  { label: 'only the top sliver is readable', top: 260, bottom: 290, exposed: false },
  { label: 'the short group ends inside', top: 200, bottom: 270.5, exposed: true },
  { label: 'the tall group ends inside', top: -140, bottom: 260, exposed: true },
  { label: 'the group ends at the header', top: -30, bottom: 40, exposed: false },
  { label: 'the group has no height', top: 200, bottom: 200, exposed: false },
])('exposes a healthy group tail only at its readable edge: $label', ({ top, bottom, exposed }) => {
  const scroller = document.body.appendChild(document.createElement('div'));
  try {
    scroller.style.scrollPaddingTop = '40px';
    scroller.style.scrollPaddingBottom = '30px';
    scroller.getBoundingClientRect = () => new DOMRect(0, 0, 200, 300);
    const { tile, head } = appendTile(scroller, '$head');
    const divider = document.createElement('div');
    divider.role = 'separator';
    tile.prepend(divider);
    tile.getBoundingClientRect = () => new DOMRect(0, top - 30, 200, bottom - top + 30);
    head.getBoundingClientRect = () => new DOMRect(0, top, 200, bottom - top);
    const scan = vi.spyOn(tile, 'querySelectorAll');
    const plan = multiMemberPlan();
    const virtualizer = { elementsCache: new Map([['$head', tile]]) };

    const grouped = createGroupedReplyAboveVirtualizer(virtualizer, plan, scroller);
    const targets = grouped.elementsCache;
    expect(scan).toHaveBeenCalledExactlyOnceWith('[data-message-id]');
    const withoutScroller = createGroupedReplyAboveVirtualizer(virtualizer, plan, null);
    const withoutBounds = withoutScroller.elementsCache;
    expect(scan).toHaveBeenCalledTimes(2);
    for (const id of groupTailIds) {
      expect(targets.get(id)).toBe(exposed ? head : undefined);
      expect(virtualizer.elementsCache.has(id)).toBe(false);
      expect(withoutBounds.has(id)).toBe(false);
    }
  } finally {
    scroller.remove();
  }
});

it('uses the exact member bounds for mounted fallback rows, even without scroll bounds', () => {
  const inner = document.createElement('div');
  const { tile, head, append } = appendTile(inner, '$head');
  head.getBoundingClientRect = () => new DOMRect(0, 280, 200, 70);
  const tails = groupTailIds.map((id, index) => {
    const tail = append(id);
    tail.getBoundingClientRect = () => new DOMRect(0, 350 + index * 20, 200, 20);
    return { id, tail };
  });
  const scan = vi.spyOn(tile, 'querySelectorAll');
  const plan = multiMemberPlan();
  const virtualizer = { elementsCache: new Map([['$head', tile]]) };
  const grouped = createGroupedReplyAboveVirtualizer(virtualizer, plan, null);
  const targets = grouped.elementsCache;

  for (const { id, tail } of tails) {
    const target = targets.get(id);
    expect(target).toBe(tail);
    expect(getEventElementById(target, id) ?? target).toBe(tail);
    expect(virtualizer.elementsCache.has(id)).toBe(false);
  }
  expect(scan).toHaveBeenCalledExactlyOnceWith('[data-message-id]');
});

it('withholds a finish receipt until the unread group trailing edge is readable', async () => {
  const threadContent = withRelation('m.thread');
  const reply = event('$reply', {
    origin_server_ts: new Date(2025, 11, 31, 12).getTime(),
    content: threadContent,
  });
  const head = event('$head', { content: threadContent });
  const tail = event('$tail', { content: threadContent, origin_server_ts: START + 1 });
  const finish = event('$finish', {
    origin_server_ts: START + 2,
    content: {
      'm.relates_to': { rel_type: 'm.replace', event_id: '$reply' },
      'm.new_content': { ...content, 'io.mindroom.stream_status': 'completed' },
    },
  });
  reply.makeReplaced(finish);
  const events = [reply, head, tail];
  const input = rows(events);
  const plan = planPluginMessageGroups({ ...input, threadId: '$root' }, undefined);
  const thread = {
    id: '$root',
    events,
    timelineSet: emptySet,
    getEventReadUpTo: () => '$head',
    getReadReceiptForUserId: () => undefined,
  } as unknown as Thread;

  const scroller = document.body.appendChild(document.createElement('div'));
  const inner = scroller.appendChild(document.createElement('div'));
  Object.defineProperty(scroller, 'clientHeight', { value: 300 });
  scroller.style.scrollPaddingBottom = '30px';
  scroller.getBoundingClientRect = () => new DOMRect(0, 0, 200, 300);
  const replyTile = appendTile(inner, '$reply');
  replyTile.head.getBoundingClientRect = () => new DOMRect(0, 100, 200, 50);
  const groupTile = appendTile(inner, '$head');
  const divider = document.createElement('div');
  divider.role = 'separator';
  groupTile.tile.prepend(divider);
  // The divider spans y=250..280 and the readable area ends at y=270.
  groupTile.tile.getBoundingClientRect = () => new DOMRect(0, 250, 200, 100);
  groupTile.head.getBoundingClientRect = () => new DOMRect(0, 280, 200, 70);
  const virtualizer = createGroupedReplyAboveVirtualizer(
    {
      elementsCache: new Map([
        ['$reply', replyTile.tile],
        ['$head', groupTile.tile],
      ]),
      measurementsCache: [],
    },
    plan,
    scroller
  );
  const list = {
    virtualizer,
    ledger: { virtualInnerRef: { current: inner } },
  } as unknown as TimelineListLedger;
  const focus = vi.spyOn(document, 'hasFocus').mockReturnValue(true);
  const onVisibleFinish = vi.fn();
  try {
    const { unmount } = renderHook(() =>
      useThreadReplyAbove({
        viewKey: '$root',
        enabled: true,
        viewerId: input.viewerId,
        runningAgents: new Set(),
        scrollElement: scroller,
        list,
        events,
        threadId: '$root',
        thread,
        timelineSet: emptySet,
        indexOffset: 0,
        isHidden: input.isHidden,
        folds: EMPTY_TURN_FOLD_VIEW,
        onVisibleFinish,
      })
    );
    try {
      expect(onVisibleFinish).not.toHaveBeenCalled();
      groupTile.tile.getBoundingClientRect = () => new DOMRect(0, 230, 200, 100);
      groupTile.head.getBoundingClientRect = () => new DOMRect(0, 260, 200, 70);
      await act(async () => {
        scroller.dispatchEvent(new Event('scroll'));
      });
      expect(onVisibleFinish).not.toHaveBeenCalled();
      groupTile.tile.getBoundingClientRect = () => new DOMRect(0, 160, 200, 100);
      groupTile.head.getBoundingClientRect = () => new DOMRect(0, 190, 200, 70);
      await act(async () => {
        scroller.dispatchEvent(new Event('scroll'));
      });
      expect(onVisibleFinish).toHaveBeenCalledExactlyOnceWith(finish);
    } finally {
      unmount();
    }
  } finally {
    focus.mockRestore();
    scroller.remove();
  }
});
