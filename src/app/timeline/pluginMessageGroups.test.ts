// @vitest-environment jsdom
import { act, renderHook } from '@testing-library/react';
import {
  EventStatus,
  MatrixEvent,
  type EventTimelineSet,
  type IEvent,
  type Thread,
} from 'matrix-js-sdk';
import { beforeEach, expect, it, vi } from 'vitest';
import type { ClientConfig } from '../config/useClientConfig';
import { getEventElementById } from '../event-store/timeline/timelineScrollUtils';
import { LIVE_ACTIVITY_KEY } from '../messages/live/useLiveReplyContent';
import type { MessageRenderer, PluginEvent } from '../plugins/messageRenderers';
import { createGroupedReplyAboveVirtualizer, planPluginMessageGroups } from './pluginMessageGroups';
import { EMPTY_TURN_FOLD_VIEW } from './threadTurnFolds';
import type { TimelineListLedger } from './TimelineViewport';
import { useThreadReplyAbove } from './useThreadReplyAbove';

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

const appendTile = (inner: HTMLElement, id: string) => {
  const tile = inner.appendChild(document.createElement('div'));
  const append = (eventId: string) => {
    const row = tile.appendChild(document.createElement('div'));
    row.dataset.messageId = eventId;
    return row;
  };
  return { tile, head: append(id), append };
};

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
    const plan = planPluginMessageGroups(rows([event('$head'), event('$tail')]), undefined);
    const virtualizer = { elementsCache: new Map([['$head', tile]]) };

    const grouped = createGroupedReplyAboveVirtualizer(virtualizer, plan, scroller);
    expect(grouped.elementsCache.get('$tail')).toBe(exposed ? head : undefined);
    expect(virtualizer.elementsCache.has('$tail')).toBe(false);
    const withoutScroller = createGroupedReplyAboveVirtualizer(virtualizer, plan, null);
    expect(withoutScroller.elementsCache.has('$tail')).toBe(false);
  } finally {
    scroller.remove();
  }
});

it('uses the exact member bounds for mounted fallback rows, even without scroll bounds', () => {
  const inner = document.createElement('div');
  const { tile, head, append } = appendTile(inner, '$head');
  const tail = append('$tail');
  head.getBoundingClientRect = () => new DOMRect(0, 280, 200, 70);
  tail.getBoundingClientRect = () => new DOMRect(0, 350, 200, 20);
  const plan = planPluginMessageGroups(rows([event('$head'), event('$tail')]), undefined);
  const virtualizer = { elementsCache: new Map([['$head', tile]]) };
  const grouped = createGroupedReplyAboveVirtualizer(virtualizer, plan, null);
  const target = grouped.elementsCache.get('$tail');

  expect(target).toBe(tile);
  expect(getEventElementById(target, '$tail')).toBe(tail);
  expect(virtualizer.elementsCache.has('$tail')).toBe(false);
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
