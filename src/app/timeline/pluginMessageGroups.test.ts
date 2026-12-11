import { EventStatus, MatrixEvent, type EventTimelineSet, type IEvent } from 'matrix-js-sdk';
import { beforeEach, expect, it, vi } from 'vitest';
import type { ClientConfig } from '../config/useClientConfig';
import type { MessageRenderer, PluginEvent } from '../plugins/messageRenderers';
import { planPluginMessageGroups } from './pluginMessageGroups';

const registry = vi.hoisted(() => [
  { id: 'sample', tag: 'sample@1', messageRenderers: [] as MessageRenderer[] },
]);
vi.mock('../plugins/registry', () => ({ registeredPlugins: registry }));

const ROOM = '!room:example.org';
const AGENT = '@mindroom_sample:example.org';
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
  viewerId: '@reader:example.org',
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

it('does not visit events when grouping is disabled or the registry has no groups', () => {
  const read = vi.spyOn(event('$head'), 'getId');
  const input = rows([]);
  Object.defineProperty(input, 'events', { get: read });
  const disabled = planPluginMessageGroups(input, undefined, false);
  registry[0]!.messageRenderers = [{ ...render, group: undefined }];
  expect(planPluginMessageGroups(input, undefined)).toBe(disabled);
  expect(read).not.toHaveBeenCalled();
});

it('uses the trimmed key of the winning renderer and latest edit, skipping hidden or rowless events', () => {
  const patch = edit();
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
  expect(
    plan.byAnchor.get('$head')?.members.map(({ pluginEvent }) => pluginEvent.content.body)
  ).toEqual(['Row', 'Edited']);
  expect(key.mock.calls.map(([row]) => row.eventId)).toEqual(['$head', '$barrier', '$single']);
  const off = { plugins: { sample: { enabled: false } } } as unknown as ClientConfig;
  expect(planPluginMessageGroups(input, off).byAnchor.size).toBe(0);
  registry[0]!.messageRenderers = [{ ...render, group: undefined }, render];
  expect(planPluginMessageGroups(input, undefined).byAnchor.size).toBe(0);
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
const isBarrier = (e: MatrixEvent) => e.getId() === '$barrier';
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
  ['closed fold', {}, { isFoldBreak: isBarrier, isHidden: isBarrier }],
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
    () => ({ workflowRunShelves: { byAnchor: overlay(), hiddenEventIds: new Set() } }),
  ],
];
it.each(overlays)('preserves a host %s overlay', (_, add) => {
  const input = rows([event('$head'), event('$barrier'), event('$tail')]);
  expect(planPluginMessageGroups({ ...input, ...add(input) }, undefined).byAnchor.size).toBe(0);
});

type Split = [string, Partial<IEvent>, ((input: Rows) => void)?];
const midnight = new Date(2026, 0, 2).getTime();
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
