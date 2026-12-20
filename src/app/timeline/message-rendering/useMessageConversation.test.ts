// @vitest-environment jsdom
import { renderHook } from '@testing-library/react';
import { createClient, Direction, EventStatus, MatrixEvent, Room } from 'matrix-js-sdk';
import { FeatureSupport, Thread } from 'matrix-js-sdk/lib/models/thread';
import { expect, it, vi } from 'vitest';
import { keepHistoryReplies } from '../../event-store/timeline/classicHistoryReplies';
import { isRenderableEvent } from '../../event-store/timeline/roomTimelineEvents';
import { registerTrustClient, setKnownMindroomAgents } from '../../matrix/protocol/agentTrustStore';
import { SUPPRESS_PUSH_KEY } from '../../matrix/protocol/aiRun';
import {
  MINDROOM_ACCOUNTS_STATE_EVENT,
  MINDROOM_ROUTER_STATE_EVENT,
} from '../../matrix/protocol/routerBinding';
import { MINDROOM_SECRET_REQUEST_KEY } from '../../matrix/protocol/secretRequest';
import {
  WORKFLOW_QUESTION_CONTENT_KEY,
  WORKFLOW_RUN_CONTENT_KEY,
} from '../../matrix/protocol/workflowRunContent';
import { MINDROOM_TOOL_TRACE_KEY } from '../../matrix/protocol/toolTrace';
import { installEventContentGuard } from '../../matrix/protocol/untrustedContent';
import { MINDROOM_TRANSCRIBING_PLACEHOLDER_BODY } from '../../matrix/protocol/transcribingPlaceholder';
import { MODEL_RESULT, MODEL_SELECTION } from '../../models/modelProtocol';
import { indexMessageConversations, useMessageConversation } from './useMessageConversation';

vi.mock('../../plugins/pluginEntries', () => ({
  pluginEntries: [{ id: 'example', version: '1.0.0', plugin: { messageDecoration: [() => null] } }],
}));

const USER = '@reader:example.org';
const AGENT = '@mindroom_helper:example.org';

const makeRoom = () =>
  new Room('!room:example.org', createClient({ baseUrl: 'https://example.org' }), USER);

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

const withThreadRoom = async (run: (room: Room) => Promise<void>) => {
  const previousSupport = Thread.hasServerSideSupport;
  Thread.hasServerSideSupport = FeatureSupport.Stable;
  try {
    const fetchFn = vi.fn<typeof fetch>();
    const mx = createClient({ baseUrl: 'https://example.org', userId: USER, fetchFn });
    vi.spyOn(mx, 'supportsThreads').mockReturnValue(true);
    const room = new Room('!room:example.org', mx, USER, { timelineSupport: true });
    mx.store.storeRoom(room);
    await run(room);
    expect(fetchFn).not.toHaveBeenCalled();
  } finally {
    Thread.hasServerSideSupport = previousSupport;
  }
};

it('tracks a restored root through reply arrival and older linked thread history', () =>
  withThreadRoom(async (room) => {
    const root = message('$root');
    const historyTimelines = [room.getLiveTimeline()];
    const latest = () =>
      indexMessageConversations(
        room.getLiveTimeline().getEvents(),
        room.getUnfilteredTimelineSet(),
        {
          room,
          historyTimelines,
        }
      )(root, '$root');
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
    const unredacted = message('$zulu', 'm.thread');
    const copies = vi.spyOn(thread, 'events', 'get');
    copies.mockReturnValue([unredacted, reply]);
    expect(latest()?.latestEventId).toBe('$retained');
    expect(
      indexMessageConversations([root], undefined, { room, historyTimelines })(unredacted, '$zulu')
    ).toBeUndefined();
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
  }));

it('ignores a bundled replyToEvent until the reply is loaded in the timeline', () =>
  withThreadRoom(async (room) => {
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
  }));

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
    const progress = { body: 'Thinking...', 'io.mindroom.stream_status': 'streaming' };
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
    const longText = {
      msgtype: 'm.file',
      url: 'mxc://example.org/status',
      info: { mimetype: 'application/json' },
      'io.mindroom.long_text': { version: 2, encoding: 'matrix_event_content_json' },
    };
    for (const status of [
      { 'io.mindroom.trigger_health': { status: 'failed', trigger_id: 'example' } },
      {
        msgtype: 'm.text',
        body: MINDROOM_TRANSCRIBING_PLACEHOLDER_BODY,
        'com.mindroom.visible_router_voice_echo': true,
      },
      {
        ...longText,
        'com.mindroom.source_kind': 'reactive_trigger',
        'io.mindroom.reactive_trigger.id': 'example',
      },
      {
        ...longText,
        'io.mindroom.todo_poke': {
          version: 1,
          items: [{ id: 'task', title: 'Example', priority: 'high' }],
        },
      },
    ]) {
      const event = notice('$status', status);
      const index = indexMessageConversations([...rows, event], undefined, { room });
      expect(index(answer, '$answer')?.latestEventId).toBe('$notice');
      expect(index(event, '$status')).toBeUndefined();
      expect(latest([...rows, notice('$lookalike', status, USER)])).toBe('$lookalike');
    }
    expect(
      latest([
        ...rows,
        notice('$legacy', { body: 'Thinking...', 'io.mindroom.ai_run': { version: 1 } }),
      ])
    ).toBe('$notice');
    expect(latest(rows)).toBe('$notice');
    expect(latest([...rows, notice('$human', progress, USER)])).toBe('$human');
    expect(latest([...rows, notice('$agent-notice', { body: 'A visible note' })])).toBe(
      '$agent-notice'
    );
  } finally {
    setKnownMindroomAgents(USER, new Set());
  }
});

it('uses confirmed notice prose but not streaming placeholders as conversation rows', async () => {
  const room = makeRoom();
  const root = message('$root');
  const warmup = 'Starting the worker';
  for (const [body, status, canonical, counts] of [
    ['The first result is ready.', 'streaming', undefined, true],
    ['The first result is ready.', 'approval_pending', undefined, true],
    ['Thinking...', 'streaming', undefined, false],
    ['🤝 Team Response: Thinking...', 'streaming', undefined, false],
    [
      `🤝 Team Response: Thinking...\n\n${warmup}`,
      'streaming',
      '🤝 Team Response: Thinking...',
      false,
    ],
    ['Thinking...\n\nAn older warm-up line', 'streaming', 'Thinking...', false],
    [`Thinking...\n\n${warmup}`, 'streaming', undefined, false],
    ['Thinking...', 'approval_pending', undefined, false],
    ['Thinking...', 'completed', undefined, true],
    ['Thinking... about the data, here is a first result.', 'streaming', undefined, true],
  ] as const) {
    const event = message(
      '$notice',
      'm.thread',
      '$root',
      undefined,
      {
        msgtype: 'm.notice',
        body,
        'io.mindroom.stream_status': status,
        'io.mindroom.visible_body': canonical,
        'io.mindroom.warmup_suffix': warmup,
      },
      AGENT
    );
    const lookup = indexMessageConversations([root, event], undefined, { room });
    expect(lookup(root, '$root')?.latestEventId, body).toBe(counts ? '$notice' : '$root');
    expect(!!lookup(event, '$notice'), body).toBe(counts);
  }

  const initial = {
    msgtype: 'm.notice',
    body: 'Thinking...',
    'io.mindroom.stream_status': 'streaming',
  };
  const reply = message('$reply', 'm.thread', '$root', undefined, initial, AGENT);
  const timelineSet = room.getUnfilteredTimelineSet();
  const replacement = (id: string, ts: number, content: Record<string, unknown>) => {
    const edit = message(id, 'm.replace', '$reply', undefined, { 'm.new_content': content }, AGENT);
    edit.event.origin_server_ts = ts;
    return edit;
  };
  const replace = (id: string, ts: number, content: Record<string, unknown>) =>
    timelineSet.relations.aggregateChildEvent(replacement(id, ts, content), timelineSet, reply);
  const latest = () =>
    indexMessageConversations([root, reply], timelineSet, { room })(root, '$root')?.latestEventId;
  await replace('$warming', 2, {
    ...initial,
    body: `Thinking...\n\n${warmup}`,
    'io.mindroom.visible_body': initial.body,
    'io.mindroom.warmup_suffix': warmup,
  });
  expect(latest()).toBe('$root');
  const partial = { ...initial, body: 'The first result is ready.' };
  const local = replacement('~local', 3, partial);
  local.setStatus(EventStatus.SENDING);
  reply.makeReplaced(local);
  expect(reply.getContent().body).toBe(partial.body);
  expect(latest()).toBe('$root');

  await replace('$partial', 3, partial);
  const pending = replacement('$pending', 4, initial);
  pending.setStatus(EventStatus.SENT);
  reply.makeReplaced(pending);
  expect(reply.getContent().body).toBe(initial.body);
  expect(latest()).toBe('$reply');
  pending.setStatus(null);
  expect(latest()).toBe('$root');
});

it('distinguishes ancillary trusted cards from independent questions and ordinary notices', () => {
  const room = makeRoom();
  const root = message('$root');
  const request = {
    request_id: 'example',
    requester_id: USER,
    service: 'example',
    display_name: 'Example',
    hosts: ['example.org'],
    reason: 'To connect',
    expires_at: 1000,
  };
  const run = 'wf-0123456789abcdef0123456789abcdef';
  const runCounts = {
    queued: 0,
    running: 1,
    waiting: 0,
    completed: 0,
    failed: 0,
    indeterminate: 0,
    cached: 0,
  };
  const usage = { input_tokens: 0, output_tokens: 0, tool_calls: 0 };
  for (const [fields, sender, counts] of [
    [{ [MINDROOM_SECRET_REQUEST_KEY]: { ...request, status: 'pending' } }, AGENT, false],
    [
      {
        [MINDROOM_SECRET_REQUEST_KEY]: {
          ...request,
          status: 'saved',
          response_event_id: '$unloaded',
          tool_call_id: 'tool',
        },
      },
      AGENT,
      false,
    ],
    [{ [MINDROOM_SECRET_REQUEST_KEY]: { ...request, status: 'pending' } }, USER, true],
    [{ [MINDROOM_SECRET_REQUEST_KEY]: { ...request, status: 'unknown' } }, AGENT, true],
    [
      {
        [WORKFLOW_RUN_CONTENT_KEY]: {
          run,
          status: 'running',
          attempt: 1,
          counts: runCounts,
          usage,
        },
      },
      AGENT,
      false,
    ],
    [
      {
        [WORKFLOW_QUESTION_CONTENT_KEY]: {
          run,
          node: 'step',
          question_id: 'ask',
          text: 'Which date?',
          status: 'open',
        },
      },
      AGENT,
      true,
    ],
    [{ 'io.mindroom.unknown': { status: 'pending' } }, AGENT, true],
  ] as const) {
    const event = message(
      '$card',
      'm.thread',
      '$root',
      undefined,
      { msgtype: 'm.notice', body: 'Notice', ...fields },
      sender
    );
    const lookup = indexMessageConversations([root, event], undefined, { room });
    const entry = `${Object.keys(fields).join()} ${sender}`;
    expect(lookup(root, '$root')?.latestEventId, entry).toBe(counts ? '$card' : '$root');
    expect(!!lookup(event, '$card'), entry).toBe(counts);
  }
});

it('counts typed commands and unpaired model receipts, but not proven picker traffic', () => {
  const room = makeRoom();
  const router = '@mindroom_router:example.org';
  const helper = '@helper:example.org';
  const state = (type: string, state_key: string, content: Record<string, unknown>) =>
    new MatrixEvent({ type, room_id: room.roomId, sender: router, state_key, content });
  room.currentState.setStateEvents([
    state('m.room.create', '', { room_version: '11' }),
    state('m.room.power_levels', '', { users: { [router]: 100 } }),
    state(MINDROOM_ROUTER_STATE_EVENT, '', { user_id: router }),
    state(MINDROOM_ACCOUNTS_STATE_EVENT, router, {
      accounts: [router, helper],
      owner_user_id: router,
    }),
  ]);
  const selection = {
    version: 1,
    operation: 'set',
    model: 'example',
    runtime_user_id: helper,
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
  const answer = inThread('$answer', { body: 'Answer' }, helper);
  const receipt = inThread('$zz-receipt', { [MODEL_RESULT]: result }, helper);
  const picker = inThread('$z-command', { body: '!model example', [MODEL_SELECTION]: selection });
  const latest = (...events: MatrixEvent[]) =>
    indexMessageConversations([answer, ...events], undefined, { room, threadId: '$root' })(
      answer,
      '$answer'
    )?.latestEventId;
  expect(latest(picker, receipt)).toBe('$answer');
  const classic = indexMessageConversations([answer, picker, receipt], undefined, {
    room,
    includeSdkThreads: false,
  });
  expect(classic(answer, '$answer')?.latestEventId).toBe('$answer');
  expect(classic(receipt, '$zz-receipt')).toBeUndefined();
  expect(classic(picker, '$z-command')).toBeUndefined();
  picker.setStatus(EventStatus.SENDING);
  expect(latest(picker, receipt)).toBe('$zz-receipt');
  picker.setStatus(null);
  const ignored = indexMessageConversations([answer, picker, receipt], undefined, {
    room,
    ignoredUsersSet: new Set([USER]),
  });
  expect(ignored(answer, '$answer')?.latestEventId).toBe('$zz-receipt');
  const rejected = { ...result, status: 'rejected', override: undefined };
  expect(latest(picker, inThread('$zz-receipt', { [MODEL_RESULT]: rejected }, helper))).toBe(
    '$zz-receipt'
  );
  expect(latest(receipt)).toBe('$zz-receipt');
  expect(
    latest(
      picker,
      inThread(
        '$zz-receipt',
        {
          [MODEL_RESULT]: { ...result, runtime_device_id: 'OTHER' },
        },
        helper
      )
    )
  ).toBe('$zz-receipt');
  for (const body of ['!model example', '/model example']) {
    expect(latest(inThread('$z-command', { body }), receipt)).toBe('$z-command');
  }
  for (const event of [
    inThread('$zz-receipt', { [MODEL_RESULT]: { ...result, runtime_user_id: USER } }, USER),
    inThread('$zz-receipt', { [MODEL_RESULT]: { ...result, runtime_user_id: router } }, router),
    inThread('$zz-receipt', { [MODEL_RESULT]: { ...result, thread_id: '$other' } }, router),
    inThread('$zz-receipt', { body: 'Model is set.' }, router),
  ]) {
    expect(latest(picker, event)).toBe(event.getId());
  }
  picker.makeReplaced(
    message('$edit', 'm.replace', '$z-command', undefined, {
      'm.new_content': { msgtype: 'm.text', body: 'An ordinary edit' },
    })
  );
  expect(latest(picker)).toBe('$z-command');
  expect(latest(picker, receipt)).toBe('$zz-receipt');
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
  const lookup = (events: MatrixEvent[], target = answer) =>
    indexMessageConversations(events, undefined, { room, includeSdkThreads: false })(
      target,
      target.getId()!
    );
  try {
    expect(lookup(rows)).toBeUndefined();
    expect(lookup(rows, root)?.latestEventId).toBe('$root');
    const partial = checkpoint('$partial', 'Some answer prose');
    expect(lookup([...rows, partial], root)?.latestEventId).toBe('$partial');
    const lookalike = checkpoint('$lookalike', 'Thinking...', USER);
    expect(lookup([...rows, lookalike], root)?.latestEventId).toBe('$lookalike');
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

it.each(['v2 warmup', 'v3 restored'] as const)(
  'skips guarded %s tool-only replacements until the original row has prose',
  (mode) => {
    installEventContentGuard();
    const mx = createClient({ baseUrl: 'https://example.org', userId: USER });
    const room = new Room('!room:example.org', mx, USER);
    mx.store.storeRoom(room);
    const dispose = registerTrustClient(mx);
    const nextAgent = '@mindroom_worker:example.org';
    const root = message('$root');
    const row = (id: string, ts: number, content: Record<string, unknown>, sender: string) => {
      const event = message(id, 'm.thread', '$root', undefined, content, sender);
      event.event.origin_server_ts = ts;
      return event;
    };
    const previous = row(
      '$previous',
      2,
      { body: 'I found the source; please follow up.', 'm.mentions': { user_ids: [nextAgent] } },
      AGENT
    );
    const status = { msgtype: 'm.notice', 'io.mindroom.stream_status': 'streaming' };
    const reply = row('$reply', 3, { ...status, body: 'Thinking...' }, nextAgent);
    const marker = '🔧 `shell` [2] ⏳';
    const skipped = { type: 'tool_call_completed', tool_name: 'lookup' };
    const running = { type: 'tool_call_started', tool_name: 'shell' };
    const trace = { version: 2, events: [skipped, running] };
    const warmup = 'Loading the workspace';
    const progress =
      mode === 'v2 warmup'
        ? {
            ...status,
            body: `${marker}\n\n${warmup}`,
            'io.mindroom.warmup_suffix': warmup,
            [MINDROOM_TOOL_TRACE_KEY]: trace,
          }
        : {
            ...status,
            body: 'Thinking...',
            formatted_body: '<p>Thinking...</p>',
            [MINDROOM_TOOL_TRACE_KEY]: {
              version: 3,
              placeholder_body: true,
              events: [skipped, { ...running, body_line: 0, at: 0 }],
            },
          };
    const apply = (id: string, ts: number, content: Record<string, unknown>) => {
      const edit = message(
        id,
        'm.replace',
        '$reply',
        undefined,
        { 'm.new_content': content },
        nextAgent
      );
      edit.event.origin_server_ts = ts;
      reply.makeReplaced(edit);
      return edit;
    };
    const read = (extra: MatrixEvent[] = []) =>
      indexMessageConversations([root, previous, reply, ...extra], undefined, { room });
    try {
      expect(read()(previous, '$previous')?.latestEventId).toBe('$previous');
      const pending = apply('$tool-progress', 4, progress);
      expect(reply.getContent().body).toBe(mode === 'v2 warmup' ? progress.body : marker);
      expect(reply.getContent()[MINDROOM_TOOL_TRACE_KEY]).toMatchObject({ version: 2 });
      expect(reply.getContent()[MINDROOM_TOOL_TRACE_KEY]).not.toHaveProperty('placeholder_body');
      expect(read([pending])(previous, '$previous')?.latestEventId).toBe('$previous');
      expect(read([pending])(reply, '$reply')).toBeUndefined();

      const partial = apply('$partial', 6, {
        ...status,
        body: `${marker}\n\nThe first result is ready.`,
        [MINDROOM_TOOL_TRACE_KEY]: trace,
      });
      expect(read([partial])(reply, '$reply')).toMatchObject({
        latestEventId: '$reply',
        isLatestInConversation: true,
      });
      const later = row('$later', 5, { body: 'A follow-up' }, USER);
      expect(read([later, partial])(reply, '$reply')?.latestEventId).toBe('$later');

      const completed = apply('$finished', 7, {
        ...status,
        body: marker,
        'io.mindroom.stream_status': 'completed',
        [MINDROOM_TOOL_TRACE_KEY]: trace,
      });
      expect(read([completed])(previous, '$previous')?.latestEventId).toBe('$reply');
      const human = row(
        '$human',
        8,
        { ...status, body: marker, [MINDROOM_TOOL_TRACE_KEY]: trace },
        USER
      );
      expect(human.getContent()).not.toHaveProperty(MINDROOM_TOOL_TRACE_KEY);
      expect(read([completed, human])(previous, '$previous')?.latestEventId).toBe('$human');
    } finally {
      dispose();
    }
  }
);
