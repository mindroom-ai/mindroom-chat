// @vitest-environment jsdom
import { MatrixEvent } from 'matrix-js-sdk';
import { act, create } from 'react-test-renderer';
import { expect, it } from 'vitest';
import { applyCachedReplaceRelations } from '../event-store/cache/eventCacheEditUtils';
import { mergeThreadRenderEvents } from '../event-store/threads/threadRenderUtils';
import { AI_RUN_METADATA_KEY, STREAM_STATUS_KEY } from '../matrix/protocol/aiRun';
import { CHAT_UI_ACTION_KEY, readChatUiAction } from '../matrix/protocol/chatUiProtocol';
import { getEditedEvent, getLatestMessageContent } from '../matrix/room';
import { shouldShowSteeredSeam } from '../messages/agent-run/steeredSeamVisibility';
import { NO_MODEL_CHANGES } from '../messages/modelChanges';
import { NO_VOICE_TRANSCRIPTS } from '../messages/voiceTranscripts';
import { agentId, makeUiRoom, roomId, viewerId } from '../ui-actions/testUtils';
import { timelineFindEntries } from './find/timelineFindEntries';
import { buildTimelineFindIndex } from './find/timelineFindIndex';
import type { TimelineMessageData, TimelineMessageRow } from './message-rendering/types';
import { renderTimelineTiles, threadTimelineRowSizing } from './roomTimelineRows';
import { genuineReplyEventId } from './timelineRowFold';
import { threadInlineCanvasGroup } from './threadInlineCanvasGroup';

const ROOT = '$thread';
const START = new Date(2026, 10, 3, 12).getTime();
const inThread = { rel_type: 'm.thread', event_id: ROOT };
type ReplyRelation = typeof inThread & {
  'm.in_reply_to': { event_id: string };
  is_falling_back?: boolean;
};
const answers: ReplyRelation = { ...inThread, 'm.in_reply_to': { event_id: '$prompt' } };
const text = (body: string) => ({ msgtype: 'm.text', body });
const noticeText = (body: string) => ({ msgtype: 'm.notice', body });
const file = { msgtype: 'm.file', body: 'Forecast excerpt', url: 'mxc://example.org/forecast' };
const sidecar = {
  ...file,
  'io.mindroom.long_text': { version: 2, encoding: 'matrix_event_content_json' },
};
// Large terminal text edits carry a file replacement inside a text fallback.
const sidecarFallback = text(sidecar.body);
const event = (
  id: string,
  second: number,
  content: Record<string, unknown>,
  sender = agentId,
  type = 'm.room.message'
) =>
  new MatrixEvent({
    event_id: id,
    type,
    room_id: roomId,
    sender,
    origin_server_ts: START + second * 1000,
    content,
  });
type ReplyContent = ReturnType<typeof text>;
const edit = (
  id: string,
  second: number,
  target: string,
  reply: string | ReplyContent,
  status?: string,
  fallback?: ReplyContent
) => {
  const content = typeof reply === 'string' ? text(reply) : reply;
  const stream = status ? { [STREAM_STATUS_KEY]: status } : {};
  return event(id, second, {
    ...(fallback ?? content),
    ...stream,
    body: `* ${content.body}`,
    'm.relates_to': { rel_type: 'm.replace', event_id: target },
    'm.new_content': { ...content, ...stream },
  });
};
const canvas = (
  request: Record<string, unknown> = {},
  relation = answers,
  second = 23,
  sender = agentId
) =>
  event(
    '$canvas',
    second,
    {
      msgtype: 'm.notice',
      body: 'Open the forecast.',
      'm.relates_to': relation,
      [CHAT_UI_ACTION_KEY]: {
        version: 1,
        action: 'show_canvas',
        inline: true,
        requester_id: viewerId,
        agent_user_id: agentId,
        room_id: roomId,
        thread_id: ROOT,
        canvas: { title: 'Forecast', html: '<p>Mostly sunny</p>' },
        ...request,
      },
    },
    sender
  );

const streamedThread = (
  finished: ReplyContent,
  initial = text('Checking…'),
  finishedFallback?: ReplyContent
) => [
  event(ROOT, -10, text('Weather'), viewerId),
  event('$older', -6, { ...text('Earlier answer'), 'm.relates_to': inThread }),
  event('$prompt', -1, { ...text('How is tomorrow?'), 'm.relates_to': inThread }, viewerId),
  event('$prose', 0, {
    ...initial,
    'm.relates_to': answers,
    [STREAM_STATUS_KEY]: 'pending',
  }),
  event(
    '$reaction',
    1,
    { 'm.relates_to': { rel_type: 'm.annotation', event_id: '$prose', key: '👍' } },
    viewerId,
    'm.reaction'
  ),
  edit('$working', 4, '$prose', noticeText('Looking up the forecast.'), 'streaming'),
  edit('$correction', 7, '$older', 'Earlier answer, corrected.'),
  edit('$partial', 13, '$prose', noticeText('Mostly sunny tomorrow.'), 'streaming'),
  canvas(),
  edit('$finished', 27, '$prose', finished, 'completed', finishedFallback),
];

const messageData = {
  approvalTimeline: { hiddenEventIds: new Set() },
  threadSummaryTimeline: { hiddenEventIds: new Set() },
  secretRequestTimeline: { hiddenEventIds: new Set() },
  voiceTranscripts: NO_VOICE_TRANSCRIPTS,
  modelChanges: NO_MODEL_CHANGES,
} as unknown as TimelineMessageData;

const effectiveContent = (row: MatrixEvent) =>
  getLatestMessageContent(row, getEditedEvent(row.getId() ?? '', row, undefined));

const project = (
  threadEvents: MatrixEvent[],
  indexes = threadEvents.map((_, i) => i),
  options: Partial<Parameters<typeof threadInlineCanvasGroup>[0]> = {}
) => {
  const { room } = makeUiRoom();
  const { hiddenCanvasIds } = options;
  const continuesAfterMetadata = threadInlineCanvasGroup({
    events: threadEvents,
    room,
    threadId: ROOT,
    viewerId,
    getContent: effectiveContent,
    isSeparate: () => false,
    ...options,
  });
  const sizing = threadTimelineRowSizing({
    replyPolicy: {},
    threadEvents,
    compactLayout: false,
    continuesAfterMetadata,
    hiddenIds: hiddenCanvasIds,
  });
  const shown: TimelineMessageRow[] = [];
  const tiles = renderTimelineTiles({
    threadId: ROOT,
    threadEvents,
    continuesAfterMetadata,
    hiddenCanvasIds,
    virtualItems: indexes.map((index) => ({
      index,
      key: sizing.getItemKey(index),
      start: 0,
      size: sizing.estimateSize(index),
      end: 0,
      lane: 0,
    })),
    ignoredUsersSet: new Set(),
    showHiddenEvents: false,
    timelineSet: room.getUnfilteredTimelineSet(),
    focusItem: undefined,
    messageData,
    renderEvent: (row) => {
      shown.push(row);
      return <p>{row.eventId}</p>;
    },
    isQuietMarkerRow: () => false,
    measureElement: () => undefined,
  });
  let renderer: ReturnType<typeof create> | undefined;
  act(() => {
    renderer = create(<>{tiles}</>);
  });
  act(() => renderer?.unmount());
  const matchingIds = (query: string, alwaysShowSender = false) =>
    buildTimelineFindIndex(
      timelineFindEntries({
        events: threadEvents,
        isSkipped: (row) => hiddenCanvasIds?.has(row.getId() ?? '') ?? false,
        roomFor: () => room,
        timelineSetFor: () => undefined,
        voiceEchoes: NO_VOICE_TRANSCRIPTS.byVoiceId,
        continuesAfterMetadata,
        alwaysShowSender,
      }),
      query
    ).map(({ eventId }) => eventId);
  return { shown, ...sizing, matchingIds };
};

it.for([
  { label: 'plain text edit', finished: text('Mostly sunny with a light breeze.') },
  {
    label: 'progress notice anchor',
    initial: noticeText('Checking…'),
    finished: text('Mostly sunny with a light breeze.'),
  },
  { label: 'long-text sidecar edit', finished: sidecar, fallback: sidecarFallback },
  {
    label: 'progress notice anchor with a long-text sidecar edit',
    initial: noticeText('Checking…'),
    finished: sidecar,
    fallback: sidecarFallback,
  },
])('keeps one author line throughout ($label)', ({ finished, initial, fallback }) => {
  const wire = streamedThread(finished, initial, fallback);
  const live = mergeThreadRenderEvents([], wire.slice(0, -2), undefined, ROOT);
  const prose = live.find((row) => row.getId() === '$prose')!;
  applyCachedReplaceRelations(live);
  expect(prose.replacingEventId()).toBe('$partial');
  expect(effectiveContent(prose)).toMatchObject({
    msgtype: 'm.notice',
    [STREAM_STATUS_KEY]: 'streaming',
  });
  const before = project(live);
  expect(before.shown.map(({ eventId }) => eventId)).toEqual([ROOT, '$older', '$prompt', '$prose']);

  const arrival = mergeThreadRenderEvents(live, wire.slice(-2, -1), undefined, ROOT);
  const expectOneAuthorLine = (threadEvents: MatrixEvent[]) => {
    const noticeIndex = threadEvents.findIndex((row) => row.getId() === '$canvas');
    const notice = threadEvents[noticeIndex]!;
    expect(genuineReplyEventId(notice)).toBe(genuineReplyEventId(prose));
    expect(genuineReplyEventId(notice)).toBe('$prompt');
    expect(readChatUiAction(notice, viewerId, makeUiRoom().room)).toMatchObject({
      action: 'show_canvas',
      inline: true,
      requesterId: viewerId,
    });
    expect(threadEvents[noticeIndex - 1]?.getId()).toBe('$partial');
    const all = project(threadEvents);
    expect(all.shown.map(({ eventId }) => eventId)).toEqual([
      ROOT,
      '$older',
      '$prompt',
      '$prose',
      '$canvas',
    ]);
    expect(all.shown.slice(-2).map(({ collapse }) => collapse)).toEqual([false, true]);
    expect(project(threadEvents, [noticeIndex]).shown[0]?.collapse).toBe(true);
    expect(all.estimateSize(noticeIndex)).toBe(project([prose, notice]).estimateSize(1));
  };
  expectOneAuthorLine(arrival);

  // The final edit changes the prose at its original position, on arrival and on reopen.
  const updated = mergeThreadRenderEvents(arrival, wire.slice(-1), undefined, ROOT);
  const reopened = mergeThreadRenderEvents(
    [],
    wire.map(({ event: raw }) => new MatrixEvent(raw)),
    undefined,
    ROOT
  );
  for (const events of [updated, reopened]) {
    applyCachedReplaceRelations(events);
    const finalProse = events.find((row) => row.getId() === '$prose')!;
    expect(finalProse.replacingEventId()).toBe('$finished');
    expect(effectiveContent(finalProse)).toMatchObject(finished);
    expectOneAuthorLine(events);
  }
});

it.for([
  { kind: 'an ordinary attachment', finished: file },
  {
    kind: 'an unusable sidecar',
    finished: { ...sidecar, url: 'https://example.org/forecast' },
    fallback: sidecarFallback,
  },
])('keeps a separate canvas author when prose is replaced by $kind', ({ finished, fallback }) => {
  const wire = streamedThread(finished, undefined, fallback);
  const events = mergeThreadRenderEvents([], wire, undefined, ROOT);
  applyCachedReplaceRelations(events);
  const index = events.findIndex((row) => row.getId() === '$canvas');
  expect(project(events, [index]).shown[0]).toMatchObject({ eventId: '$canvas', collapse: false });
});

it('restores the canvas author line when a later steered replacement adds a divider', () => {
  const wire = streamedThread(text('Mostly sunny with a light breeze.'));
  const arrival = mergeThreadRenderEvents([], wire.slice(0, -1), undefined, ROOT);
  applyCachedReplaceRelations(arrival);
  const noticeIndex = arrival.findIndex((row) => row.getId() === '$canvas');
  const projectCanvas = (rows: MatrixEvent[]) => project(rows, [noticeIndex]);
  expect(projectCanvas(arrival).shown[0]).toMatchObject({ eventId: '$canvas', collapse: true });

  // This edit arrives after the canvas but changes the prose at its original position.
  const finalEdit = wire.at(-1)!;
  const steered = new MatrixEvent({
    ...finalEdit.event,
    content: {
      ...finalEdit.getOriginalContent(),
      [AI_RUN_METADATA_KEY]: { version: 1, status: 'completed', ended_for: 'steer' },
    },
  });
  const updated = mergeThreadRenderEvents(arrival, [steered], undefined, ROOT);
  applyCachedReplaceRelations(updated);
  const updatedProse = updated.find((row) => row.getId() === '$prose')!;
  expect(updatedProse.replacingEventId()).toBe('$finished');
  expect(shouldShowSteeredSeam(effectiveContent(updatedProse))).toBe(true);
  const after = projectCanvas(updated);
  expect(after.shown[0]).toMatchObject({ eventId: '$canvas', collapse: false });
  const baseline = threadTimelineRowSizing({
    replyPolicy: {},
    threadEvents: updated,
    compactLayout: false,
  });
  expect(after.estimateSize(noticeIndex)).toBe(baseline.estimateSize(noticeIndex));
});

const prose = (relation = answers, second = 0, sender = agentId) =>
  event('$prose', second, { ...text('Forecast'), 'm.relates_to': relation }, sender);
const metadata = () => edit('$update', 5, '$prose', 'Updated forecast');
const framedPage = { title: 'Forecast', html: '<p>Mostly sunny</p>' };

it('finds the continued canvas by body, but only indexes its sender in Compact', () => {
  const { matchingIds } = project([prose(), metadata(), canvas()]);
  expect(matchingIds('mindroom_helper')).toEqual(['$prose']);
  expect(matchingIds('mindroom_helper', true)).toEqual(['$prose', '$canvas']);
  expect(matchingIds('Open the forecast')).toEqual(['$canvas']);
});

it.each([false, true])(
  'keeps one author after placed Canvas notices (with extra metadata: %s)',
  (extra) => {
    const reply = prose();
    const placed = canvas({ reply_id: 'forecast-reply' });
    const between = extra
      ? [
          edit('$progress', 24, '$prose', noticeText('More details'), 'streaming'),
          event('$another-placed', 25, placed.getOriginalContent()),
        ]
      : [];
    const standalone = event('$standalone', 26, canvas().getOriginalContent());
    const prompt = event(
      '$prompt',
      -1,
      { ...text('How is tomorrow?'), 'm.relates_to': inThread },
      viewerId
    );
    const finish = edit('$finished', 27, '$prose', 'Mostly sunny.', 'completed');
    const working = edit(
      '$working',
      5,
      '$prose',
      noticeText('Looking up the forecast.'),
      'streaming'
    );
    const rows = [prompt, reply, working, placed, ...between, standalone, finish];
    applyCachedReplaceRelations(rows);
    const hiddenCanvasIds = new Set(extra ? ['$canvas', '$another-placed'] : ['$canvas']);
    const index = rows.indexOf(standalone);
    const { shown, estimateSize, matchingIds } = project(rows, undefined, { hiddenCanvasIds });
    expect(shown.map(({ eventId }) => eventId)).toEqual(['$prompt', '$prose', '$standalone']);
    expect.soft(shown.at(-1)?.collapse).toBe(true);
    expect.soft(project(rows, [index], { hiddenCanvasIds }).shown[0]?.collapse).toBe(true);
    expect.soft(estimateSize(index)).toBe(project([reply, standalone]).estimateSize(1));
    expect.soft(matchingIds('mindroom_helper')).toEqual(['$prose']);
    expect(matchingIds('Open the forecast')).toEqual(['$standalone']);
    const loadOlderAt = rows.indexOf(placed);
    expect(project(rows, [index], { hiddenCanvasIds, loadOlderAt }).shown[0]?.collapse).toBe(false);
  }
);

const expectSeparate = (rows: MatrixEvent[]) => {
  const last = rows.length - 1;
  const { shown } = project(rows, [last]);
  expect(shown[0]?.collapse).toBe(false);
};

it.for([
  { label: 'a notice replacing text', original: text('Forecast') },
  {
    label: 'an active edit to an ordinary notice',
    original: noticeText('Note'),
    status: 'streaming',
  },
  {
    label: 'another canvas',
    original: { ...canvas().getOriginalContent(), [STREAM_STATUS_KEY]: 'pending' },
    status: 'streaming',
  },
])('does not treat $label as live prose', ({ original, status }) => {
  const rows = [
    event('$prose', 0, { ...original, 'm.relates_to': answers }),
    edit('$update', 5, '$prose', noticeText('Updated'), status),
    canvas(),
  ];
  applyCachedReplaceRelations(rows);
  expectSeparate(rows);
});

it('does not bridge from a sidecar that was originally a file message', () => {
  expectSeparate([
    event('$prose', 0, { ...sidecar, 'm.relates_to': answers }),
    metadata(),
    canvas(),
  ]);
});

it.each([
  ['another member’s request', { requester_id: '@other:example.org' }],
  ['a malformed canvas', { canvas: { title: 'Forecast' } }],
  ['a card for the panel', { inline: false }],
  ['a raw canvas', { canvas: { ...framedPage, raw: true } }],
  ['a fixed-width canvas', { canvas: { ...framedPage, width: 390 } }],
])('does not bridge to %s', (_label, options) => {
  expectSeparate([prose(), metadata(), canvas(options)]);
});

it.each([
  ['a different answer', { ...answers, 'm.in_reply_to': { event_id: '$else' } }],
  ['an empty answer', { ...answers, 'm.in_reply_to': { event_id: '' } }],
  ['an MSC fallback', { ...answers, is_falling_back: true }],
  ['another thread', { ...answers, event_id: '$other' }],
] as const)('does not bridge from prose with %s', (_label, relation) => {
  expectSeparate([prose(relation), metadata(), canvas()]);
});

it('requires the same trusted sender', () => {
  const guest = '@guest:example.org';
  expectSeparate([prose(answers, 0, viewerId), metadata(), canvas()]);
  expectSeparate([
    prose(answers, 0, guest),
    metadata(),
    canvas({ agent_user_id: guest }, answers, 23, guest),
  ]);
});

it('keeps the usual author group time and date limits', () => {
  expectSeparate([prose(), metadata(), canvas({}, answers, 120)]);
  const midnight = (new Date(2026, 10, 4).getTime() - START) / 1000;
  expectSeparate([
    prose(answers, midnight - 20),
    edit('$update', midnight - 10, '$prose', 'Forecast'),
    canvas({}, answers, midnight),
  ]);
});

it('does not look past another message or assume an unloaded predecessor', () => {
  const marker = event('$marker', 3, { msgtype: 'm.notice', body: 'Note' });
  expectSeparate([prose(), marker, metadata(), canvas()]);
  expectSeparate([metadata(), canvas()]);
  const hiddenState = new MatrixEvent({ ...prose().event, state_key: '' });
  expectSeparate([hiddenState, metadata(), canvas()]);
  expectSeparate([canvas(), edit('$later', 24, '$older', 'Updated'), prose(answers, 25)]);
});

it.each([
  { openCanvasId: '$canvas' },
  { loadOlderAt: 0 },
  { isSeparate: (row: MatrixEvent) => row.getId() === '$prose' },
  { isSeparate: (row: MatrixEvent) => row.getId() === '$canvas' },
])('keeps a separate author at a presentation boundary %#', (options) => {
  const rows = [prose(), metadata(), canvas()];
  const baseline = threadTimelineRowSizing({
    replyPolicy: {},
    threadEvents: rows,
    compactLayout: false,
  });
  const { shown, estimateSize } = project(rows, [2], options);
  expect(shown[0]?.collapse).toBe(false);
  expect(estimateSize(2)).toBe(baseline.estimateSize(2));
});
