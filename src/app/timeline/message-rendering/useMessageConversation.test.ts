// @vitest-environment jsdom
import { renderHook } from '@testing-library/react';
import { createClient, Direction, MatrixEvent, Room } from 'matrix-js-sdk';
import { FeatureSupport, Thread } from 'matrix-js-sdk/lib/models/thread';
import { expect, it, vi } from 'vitest';
import { keepHistoryReplies } from '../../event-store/timeline/classicHistoryReplies';
import { isRenderableEvent } from '../../event-store/timeline/roomTimelineEvents';
import { setKnownMindroomAgents } from '../../matrix/protocol/agentTrustStore';
import { SUPPRESS_PUSH_KEY } from '../../matrix/protocol/aiRun';
import { MODEL_RESULT, MODEL_SELECTION } from '../../models/modelProtocol';
import { indexMessageConversations, useMessageConversation } from './useMessageConversation';

vi.mock('../../plugins/pluginEntries', () => ({
  pluginEntries: [{ id: 'example', version: '1.0.0', plugin: { messageDecoration: [() => null] } }],
}));

const USER = '@reader:example.org';
const AGENT = '@mindroom_helper:example.org';

const message = (
  id: string,
  rel_type?: string,
  event_id = '$root',
  type = 'm.room.message',
  content: Record<string, unknown> = {},
  sender = USER
) =>
  new MatrixEvent({
    event_id: id,
    room_id: '!room:example.org',
    type,
    sender,
    origin_server_ts: 1,
    content: {
      msgtype: 'm.text',
      body: 'Example',
      ...(rel_type && { 'm.relates_to': { rel_type, event_id } }),
      ...content,
    },
  });

it('tracks a restored root through reply arrival and older linked thread history', async () => {
  const previousSupport = Thread.hasServerSideSupport;
  Thread.hasServerSideSupport = FeatureSupport.Stable;
  const userId = '@reader:example.org';
  const fetchFn = vi.fn<typeof fetch>();
  const mx = createClient({ baseUrl: 'https://example.org', userId, fetchFn });
  vi.spyOn(mx, 'supportsThreads').mockReturnValue(true);
  const room = new Room('!room:example.org', mx, userId, { timelineSupport: true });
  mx.store.storeRoom(room);
  const root = message('$root');
  const historyTimelines = [room.getLiveTimeline()];
  const latest = () =>
    indexMessageConversations(room.getLiveTimeline().getEvents(), room.getUnfilteredTimelineSet(), {
      room,
      historyTimelines,
    })(root, '$root');
  try {
    await room.addLiveEvents([root], { fromCache: true, addToState: false });
    expect(latest()).toEqual({
      threadId: undefined,
      latestEventId: '$root',
      isLatestInConversation: true,
    });

    const reply = message('$reply', 'm.thread', '$root', 'm.room.message', { msgtype: 'm.notice' });
    await room.addLiveEvents([reply], { fromCache: true, addToState: false });
    const thread = room.getThread('$root')!;
    expect(thread.events).toContain(reply);
    const continued = {
      threadId: '$root',
      latestEventId: '$reply',
      isLatestInConversation: false,
    };
    expect(latest()).toEqual(continued);
    const sdkOrder = vi.spyOn(thread, 'events', 'get');
    sdkOrder.mockReturnValue([message('$zulu', 'm.thread'), reply]);
    expect(latest()?.latestEventId).toBe('$zulu');
    sdkOrder.mockRestore();

    const threadSet = thread.getUnfilteredTimelineSet();
    const older = threadSet.addTimeline();
    older.setNeighbouringTimeline(thread.liveTimeline, Direction.Forward);
    thread.liveTimeline.setNeighbouringTimeline(older, Direction.Backward);
    threadSet.addEventsToTimeline([message('$older', 'm.thread')], true, false, older, null);
    expect(latest()).toEqual(continued);

    // An equal-time retained reply follows the SDK reply by ID, even after an older page joins.
    keepHistoryReplies(room, room.getLiveTimeline(), [
      message('$retained', 'm.thread'),
      message('$earlier', 'm.thread'),
      message('$reply', 'm.thread'),
    ]);
    expect(latest()?.latestEventId).toBe('$retained');
    const redacted = message('$zulu', 'm.thread');
    keepHistoryReplies(room, room.getLiveTimeline(), [redacted]);
    redacted.makeRedacted(new MatrixEvent({ type: 'm.room.redaction', redacts: '$zulu' }), room);
    redacted.setThreadId('$root');
    const copies = vi.spyOn(thread, 'events', 'get');
    copies.mockReturnValue([message('$zulu', 'm.thread'), reply]);
    expect(latest()?.latestEventId).toBe('$retained');
    copies.mockRestore();
    await room.addLiveEvents([message('$tail', 'm.thread')], {
      fromCache: true,
      addToState: false,
    });
    expect(latest()?.latestEventId).toBe('$tail');
    const ignored = '@ignored:example.org';
    const muted = message('$zulu-ignored', 'm.thread', '$root', undefined, {}, ignored);
    const tail = thread.events.find((event) => event.getId() === '$tail')!;
    keepHistoryReplies(room, room.getLiveTimeline(), [tail, muted]);
    await room.addLiveEvents([muted], { fromCache: true, addToState: false });
    for (const [source, events, options] of [
      ['SDK', [root], { room }],
      ['retained', [root], { room, historyTimelines, includeSdkThreads: false }],
      ['Classic', [root, ...thread.events], { room, includeSdkThreads: false }],
      [
        'open thread',
        [root, ...thread.events],
        { room, threadId: '$root', includeSdkThreads: false },
      ],
    ] as const) {
      const initialProps = new Set<string>();
      const { result, rerender, unmount } = renderHook(
        (ignoredUsersSet) =>
          useMessageConversation(events, threadSet, 0, {
            ...options,
            ignoredUsersSet,
          }),
        { initialProps }
      );
      const latestId = () => result.current?.(root, '$root')?.latestEventId;
      try {
        expect(latestId(), source).toBe('$zulu-ignored');
        rerender(new Set([ignored]));
        expect(latestId(), source).toBe('$tail');
        rerender(initialProps);
        expect(latestId(), source).toBe('$zulu-ignored');
      } finally {
        unmount();
      }
    }
    expect(fetchFn).not.toHaveBeenCalled();
  } finally {
    Thread.hasServerSideSupport = previousSupport;
  }
});

it('ignores a bundled replyToEvent until the reply is loaded in the timeline', async () => {
  const previousSupport = Thread.hasServerSideSupport;
  Thread.hasServerSideSupport = FeatureSupport.Stable;
  const fetchFn = vi.fn<typeof fetch>();
  const mx = createClient({ baseUrl: 'https://example.org', userId: USER, fetchFn });
  vi.spyOn(mx, 'supportsThreads').mockReturnValue(true);
  const room = new Room('!room:example.org', mx, USER, { timelineSupport: true });
  mx.store.storeRoom(room);
  const root = message('$root');
  const reply = message('$reply', 'm.thread');
  root.setUnsigned({
    'm.relations': {
      'm.thread': { count: 1, current_user_participated: false, latest_event: reply.event },
    },
  });
  const load = (event: MatrixEvent) =>
    room.addLiveEvents([event], { fromCache: true, addToState: false });
  const latest = () => indexMessageConversations([root], undefined, { room })(root, '$root');
  try {
    await load(root);
    const thread = room.createThread('$root', root, [], false, true);
    expect(thread.replyToEvent?.getId()).toBe('$reply');
    expect(thread.events.map((event) => event.getId())).not.toContain('$reply');
    expect(latest()).toEqual({
      threadId: '$root',
      latestEventId: '$root',
      isLatestInConversation: true,
    });
    await load(reply);
    expect(latest()).toEqual({
      threadId: '$root',
      latestEventId: '$reply',
      isLatestInConversation: false,
    });
    expect(fetchFn).not.toHaveBeenCalled();
  } finally {
    Thread.hasServerSideSupport = previousSupport;
  }
});

it('advances only for a later real message in the same loaded conversation', () => {
  const root = message('$root');
  const answer = message('$answer', 'm.thread');
  const noise = [
    message('$edited', 'm.replace', '$answer'),
    message('$reaction', 'm.annotation', '$answer', 'm.reaction'),
    message('$elsewhere', 'm.thread', '$other'),
    message('$room'),
    message('~pending', 'm.thread'),
  ];
  const older = message('$older', 'm.thread');
  older.event.origin_server_ts = 0;
  const rows = [older, root, answer, ...noise];
  expect(indexMessageConversations(rows)(answer, '$answer')).toEqual({
    threadId: '$root',
    latestEventId: '$answer',
    isLatestInConversation: true,
  });
  const continued = message('$continued', 'm.thread');
  const lookup = indexMessageConversations([...rows, continued]);
  expect(lookup(answer, '$answer')).toEqual({
    threadId: '$root',
    latestEventId: '$continued',
    isLatestInConversation: false,
  });
  expect(lookup(root, '$root')?.threadId).toBe('$root');
  expect(lookup(continued, '$continued')?.isLatestInConversation).toBe(true);
});

it('counts supplemental history only where that history is loaded', () => {
  const mx = createClient({ baseUrl: 'https://example.org' });
  const room = new Room('!room:example.org', mx, USER);
  const root = message('$root');
  const reply = message('$answer', 'm.thread');
  const thread = { threadId: '$root', includeSdkThreads: false, room };
  const roomView = { room, historyTimelines: [room.getLiveTimeline()] };
  expect(indexMessageConversations([root], undefined, roomView)(root, '$root')?.latestEventId).toBe(
    '$root'
  );
  const lookup = indexMessageConversations([reply, root], undefined, thread);
  expect(lookup(root, '$root')?.latestEventId).toBe('$answer');
  keepHistoryReplies(room, room.getLiveTimeline(), [reply]);
  for (const rows of [[root], [root, reply]]) {
    expect(indexMessageConversations(rows, undefined, roomView)(root, '$root')).toEqual(
      lookup(root, '$root')
    );
  }
});

it('gives a display-only thread permalink no decoration until its reply is loaded', () => {
  const options = { threadId: '$root', includeSdkThreads: false };
  const root = message('$root');
  const reply = message('$reply', 'm.thread');
  expect(indexMessageConversations([root], undefined, options)(reply, '$reply')).toBeUndefined();
  expect(indexMessageConversations([root, reply], undefined, options)(reply, '$reply')).toEqual({
    threadId: '$root',
    latestEventId: '$reply',
    isLatestInConversation: true,
  });
});

it('does not advance a chronological conversation for a link marker shown by Show hidden', () => {
  const userId = '@reader:example.org';
  const mx = createClient({ baseUrl: 'https://example.org', userId });
  const room = new Room('!room:example.org', mx, userId);
  const answer = message('$answer');
  const marker = new MatrixEvent({
    event_id: '$marker',
    room_id: room.roomId,
    type: 'm.room.encrypted',
    sender: '@reader:example.org',
    content: {
      algorithm: 'm.megolm.v1.aes-sha2',
      ciphertext: 'opaque',
      'm.relates_to': { rel_type: 'm.reference', event_id: '$root' },
      [SUPPRESS_PUSH_KEY]: true,
    },
  });
  const visible = (showHiddenEvents: boolean) =>
    [answer, marker].filter((event) =>
      isRenderableEvent(event, room, undefined, new Set(), showHiddenEvents, false, false, true)
    );
  expect(visible(false)).toEqual([answer]);
  expect(visible(true)).toEqual([answer, marker]);
  const lookup = indexMessageConversations(visible(true), undefined, {
    room,
    includeSdkThreads: false,
  });
  expect(lookup(answer, '$answer')).toEqual({
    threadId: undefined,
    latestEventId: '$answer',
    isLatestInConversation: true,
  });
});

it('counts visible notices and ignores protocol titles and trusted status rows', () => {
  const mx = createClient({ baseUrl: 'https://example.org', userId: USER });
  const room = new Room('!room:example.org', mx, USER);
  setKnownMindroomAgents(USER, new Set([AGENT]));
  try {
    const answer = message('$answer');
    const notice = (id: string, content: Record<string, unknown>, sender = AGENT) =>
      message(id, undefined, undefined, undefined, { msgtype: 'm.notice', ...content }, sender);
    const ordinary = notice('$notice', { body: 'Heads up' }, USER);
    const progress = { 'io.mindroom.stream_status': 'streaming' };
    const rows = [
      answer,
      ordinary,
      notice('$progress', progress),
      notice('$title', { 'io.mindroom.thread_summary': { summary: 'Title' } }),
    ];
    const latest = (events: MatrixEvent[]) =>
      indexMessageConversations(events, undefined, { room })(answer, '$answer')?.latestEventId;
    for (const msgtype of ['m.text', 'm.notice']) {
      const wake = {
        msgtype,
        'com.mindroom.source_kind': 'reactive_trigger',
        'io.mindroom.reactive_trigger.id': 'example',
      };
      expect(latest([...rows, notice('$wake', wake)])).toBe('$notice');
      expect(latest([...rows, notice('$lookalike', wake, USER)])).toBe('$lookalike');
    }
    expect(latest([...rows, notice('$legacy', { 'io.mindroom.ai_run': { version: 1 } })])).toBe(
      '$notice'
    );
    expect(latest(rows)).toBe('$notice');
    expect(latest([...rows, notice('$human', progress, USER)])).toBe('$human');
    expect(latest([...rows, notice('$agent-notice', { body: 'A visible note' })])).toBe(
      '$agent-notice'
    );
  } finally {
    setKnownMindroomAgents(USER, new Set());
  }
});

it('counts typed model commands but not picker traffic or matching router receipts', () => {
  const room = new Room(
    '!room:example.org',
    createClient({ baseUrl: 'https://example.org' }),
    USER
  );
  const router = '@mindroom_router:example.org';
  const selection = {
    version: 1,
    operation: 'set',
    model: 'example',
    runtime_user_id: router,
    runtime_device_id: 'DEVICE',
  };
  const result = {
    ...selection,
    status: 'applied',
    override: 'example',
    command_event_id: '$z-command',
    room_id: room.roomId,
    thread_id: '$root',
  };
  const inThread = (id: string, content: Record<string, unknown>, sender = USER) =>
    message(id, 'm.thread', '$root', undefined, content, sender);
  const answer = inThread('$answer', { body: 'Answer' }, AGENT);
  const receipt = inThread('$zz-receipt', { [MODEL_RESULT]: result }, router);
  const latest = (...events: MatrixEvent[]) =>
    indexMessageConversations([answer, ...events], undefined, { room, threadId: '$root' })(
      answer,
      '$answer'
    )?.latestEventId;
  expect(latest(inThread('$z-command', { [MODEL_SELECTION]: selection }), receipt)).toBe('$answer');
  for (const body of ['!model example', '/model example']) {
    expect(latest(inThread('$z-command', { body }), receipt)).toBe('$z-command');
  }
  for (const event of [
    inThread('$zz-receipt', { [MODEL_RESULT]: { ...result, runtime_user_id: USER } }, USER),
    inThread('$zz-receipt', { [MODEL_RESULT]: { ...result, runtime_user_id: AGENT } }, AGENT),
    inThread('$zz-receipt', { [MODEL_RESULT]: { ...result, thread_id: '$other' } }, router),
    inThread('$zz-receipt', { body: 'Model is set.' }, router),
  ]) {
    expect(latest(event)).toBe(event.getId());
  }
});

it('skips trusted thinking text until a finished edit counts at its original position', () => {
  const mx = createClient({ baseUrl: 'https://example.org', userId: USER });
  const room = new Room('!room:example.org', mx, USER);
  setKnownMindroomAgents(USER, new Set([AGENT]));
  const root = message('$root');
  const checkpoint = (id: string, body = 'Thinking...', sender = AGENT) =>
    message(
      id,
      'm.thread',
      '$root',
      'm.room.message',
      { body, 'io.mindroom.ai_run': { version: 1 } },
      sender
    );
  const answer = checkpoint('$answer');
  const waiting = checkpoint('$waiting');
  const edit = message(
    '$edit',
    'm.replace',
    '$answer',
    'm.room.message',
    {
      'm.new_content': {
        msgtype: 'm.text',
        body: 'Finished',
        'io.mindroom.ai_run': { version: 1, status: 'completed' },
      },
    },
    AGENT
  );
  const rows = [root, answer, waiting, edit];
  const lookup = (events: MatrixEvent[]) =>
    indexMessageConversations(events, undefined, { room, includeSdkThreads: false })(
      answer,
      '$answer'
    );
  try {
    expect(lookup(rows)?.latestEventId).toBe('$root');
    const partial = checkpoint('$partial', 'Some answer prose');
    expect(lookup([...rows, partial])?.latestEventId).toBe('$partial');
    const lookalike = checkpoint('$lookalike', 'Thinking...', USER);
    expect(lookup([...rows, lookalike])?.latestEventId).toBe('$lookalike');
    answer.makeReplaced(edit);
    expect(lookup(rows)).toEqual({
      threadId: '$root',
      latestEventId: '$answer',
      isLatestInConversation: true,
    });
    const reply = message('$reply', 'm.thread');
    expect(lookup([root, answer, waiting, reply, edit])?.latestEventId).toBe('$reply');
  } finally {
    setKnownMindroomAgents(USER, new Set());
  }
});

it.each(['m.poll.start', 'org.matrix.msc3381.poll.start'])(
  'counts a subsequent %s poll in the same conversation',
  (pollType) => {
    const root = message('$root');
    const answer = message('$answer', 'm.thread');
    const poll = message('$poll', 'm.thread', '$root', pollType, { msgtype: undefined });
    expect(indexMessageConversations([root, answer, poll])(answer, '$answer')).toEqual({
      threadId: '$root',
      latestEventId: '$poll',
      isLatestInConversation: false,
    });
  }
);
