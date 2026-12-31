import { trustAgentsOfViewer } from '../matrix/protocol/untrustedContent';
import { MINDROOM_SECRET_REQUEST_KEY } from '../matrix/protocol/secretRequest';
import { secretRequestPayload } from '../matrix/protocol/secretRequest.test.shared';
import React from 'react';
import { MatrixEvent, type EventTimelineSet, type Room } from 'matrix-js-sdk';
import { act, create } from 'react-test-renderer';
import { describe, expect, it, vi } from 'vitest';
import type { ThreadReadingMemory } from './roomTimelineScroll';
import { isTurnCard } from './threadTurnFolds';
import {
  isTurnAnswer,
  startsTurn,
  turnAnswerRank,
  turnRowWaits,
  useThreadTurnFolds,
} from './useThreadTurnFolds';

// A plugin that draws a card for each message with its key, as an artifact's card.
trustAgentsOfViewer('@viewer:example.org');

const CARD_KEY = 'io.example.card';
// One that draws only in its own room, from the row's IDs.
const PLAN_KEY = 'io.example.plan';
vi.mock('../plugins/registry', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  registeredPlugins: [
    {
      id: 'cards',
      tag: 'cards@1.0.0',
      defaultEnabled: true,
      messageRenderers: [
        { match: ({ content }: { content: object }) => CARD_KEY in content, Component: () => null },
        {
          match: ({
            roomId,
            eventId,
            content,
          }: {
            roomId?: string;
            eventId?: string;
            content: object;
          }) => roomId === '!room:example.org' && !!eventId && PLAN_KEY in content,
          Component: () => null,
        },
      ],
    },
  ],
}));

// Whether a thread row keeps its turn unfolded, read from the row as the timeline holds it.

const ROOM = '!room:example.org';
const AGENT = '@mindroom_ops:example.org';
const PERSON = '@sam:example.org';
const QUESTION = {
  question_text: 'Which table should I index?',
  options: { '✅': 'archive', '📄': 'events', '1': 'archive', '2': 'events' },
  option_labels: { '✅': 'archive', '📄': 'events', '1': 'archive', '2': 'events' },
};

const message = (id: string, content: Record<string, unknown>, sender = AGENT) =>
  new MatrixEvent({
    event_id: id,
    room_id: ROOM,
    sender,
    type: 'm.room.message',
    origin_server_ts: 1,
    content: { msgtype: 'm.text', body: id, ...content },
  });

const reaction = (targetId: string, key: string, sender = PERSON) =>
  new MatrixEvent({
    event_id: `$react-${key}`,
    room_id: ROOM,
    sender,
    type: 'm.reaction',
    origin_server_ts: 2,
    content: { 'm.relates_to': { rel_type: 'm.annotation', event_id: targetId, key } },
  });

const waits = (event: MatrixEvent, reactions: MatrixEvent[] = [], pending?: Set<string>) => {
  const relations = { getChildEventsForEvent: vi.fn(() => undefined) };
  const roomRelations = {
    getChildEventsForEvent: () => ({ getRelations: () => reactions }),
  };
  const room = {
    roomId: ROOM,
    getUnfilteredTimelineSet: () => ({ relations: roomRelations }),
  } as unknown as Room;
  return turnRowWaits(event, {
    room,
    timelineSet: { relations } as unknown as EventTimelineSet,
    getContent: (row) => row.getContent(),
    pendingApprovalIds: pending,
    viewerId: PERSON,
    now: Date.now(),
  });
};

describe('turnRowWaits', () => {
  it('lets a finished reply fold', () => {
    expect(waits(message('$done', { 'io.mindroom.stream_status': 'completed' }))).toBe(false);
  });

  it.each(['pending', 'streaming'])('holds a reply that says it is %s', (status) => {
    expect(waits(message('$live', { 'io.mindroom.stream_status': status }))).toBe(true);
  });

  it('holds a question until a reaction answers it, whatever came after it', () => {
    const question = message('$ask', { 'io.mindroom.interactive': QUESTION });
    expect(waits(question)).toBe(true);
    // An agent's own option reactions answer nothing.
    expect(waits(question, [reaction('$ask', '✅', AGENT)])).toBe(true);
    expect(waits(question, [reaction('$ask', '✅')])).toBe(false);
  });

  it("asks nothing of a person's message", () => {
    expect(waits(message('$p', { 'io.mindroom.interactive': QUESTION }, PERSON))).toBe(false);
  });

  it('holds an approval that waits for a decision', () => {
    expect(waits(message('$card', {}), [], new Set(['$card']))).toBe(true);
  });

  it.each([PERSON, AGENT])('holds a row from %s that did not decrypt', (sender) => {
    const undecrypted = new MatrixEvent({
      event_id: '$enc',
      room_id: ROOM,
      sender,
      type: 'm.room.encrypted',
      origin_server_ts: 1,
      content: { algorithm: 'm.megolm.v1.aes-sha2', ciphertext: 'x' },
    });
    expect(waits(undecrypted)).toBe(true);
  });
});

describe('isTurnAnswer', () => {
  const redacted = message('$gone', {});
  redacted.setUnsigned({ redacted_because: { type: 'm.room.redaction' } } as never);
  it.each<[string, MatrixEvent, boolean, boolean]>([
    ["an agent's message", message('$a', {}), false, true],
    ["a person's message", message('$p', {}, PERSON), false, false],
    ["an agent's notice", message('$n', { msgtype: 'm.notice' }), false, false],
    ['a quiet marker', message('$m', {}), true, false],
    ["an agent's redacted message", redacted, false, false],
    [
      "an agent's message not decrypted",
      new MatrixEvent({
        event_id: '$enc',
        room_id: ROOM,
        sender: AGENT,
        type: 'm.room.encrypted',
        origin_server_ts: 1,
        content: { algorithm: 'm.megolm.v1.aes-sha2', ciphertext: 'x' },
      }),
      false,
      false,
    ],
  ])('reads %s', (_name, row, quiet, answers) => {
    expect(
      isTurnAnswer(
        row,
        (event) => event.getContent(),
        () => quiet
      )
    ).toBe(answers);
  });
});

describe('turnAnswerRank', () => {
  it('reads the run metadata and the msgtype of the row as it shows now', () => {
    const reply = message('$reply', {});
    const shown = (content: Record<string, unknown>) => () => ({ msgtype: 'm.text', ...content });
    // The run's metadata arrives with the reply's latest edit.
    expect(
      turnAnswerRank(reply, shown({ 'io.mindroom.ai_run': { version: 1, status: 'completed' } }))
    ).toBe(0);
    expect(turnAnswerRank(reply, shown({}))).toBe(1);
    expect(turnAnswerRank(message('$img', {}), shown({ msgtype: 'm.image' }))).toBe(2);
    // A reply too long for one event arrives as a file that keeps its run's metadata.
    expect(
      turnAnswerRank(
        message('$long', {}),
        shown({ msgtype: 'm.file', 'io.mindroom.ai_run': { version: 1, status: 'completed' } })
      )
    ).toBe(0);
  });
});

describe('startsTurn', () => {
  const ROUTER = '@mindroom_router:example.org';
  const woke = (content: Record<string, unknown>, sender = ROUTER, type = 'm.room.message') =>
    new MatrixEvent({ event_id: '$w', room_id: ROOM, sender, type, origin_server_ts: 1, content });
  const kind = (sourceKind: string, extra: Record<string, unknown> = {}) =>
    woke({ msgtype: 'm.text', body: 'Wake', 'com.mindroom.source_kind': sourceKind, ...extra });
  const edit = new MatrixEvent({
    event_id: '$edit',
    room_id: ROOM,
    sender: PERSON,
    type: 'm.room.message',
    origin_server_ts: 2,
    content: {
      body: '* Fixed',
      'm.new_content': { body: 'Fixed' },
      'm.relates_to': { rel_type: 'm.replace', event_id: '$p' },
    },
  });
  it.each<[string, MatrixEvent, boolean]>([
    ["a person's message", message('$p', {}, PERSON), true],
    ["a person's edit", edit, false],
    ["an agent's reply", message('$a', { 'com.mindroom.original_sender': PERSON }), false],
    ["a schedule's message", kind('scheduled'), true],
    [
      'a silent schedule, which has no row',
      woke(
        { 'com.mindroom.source_kind': 'silent_scheduled' },
        ROUTER,
        'io.mindroom.scheduled.trigger'
      ),
      true,
    ],
    ["an external trigger's message", kind('external_trigger'), true],
    ["a reactive trigger's message", kind('reactive_trigger'), true],
    ["a hook's dispatch", kind('hook_dispatch'), true],
    [
      "a plugin's relay for a person, such as a comment on a document",
      kind('hook', { 'com.mindroom.original_sender': PERSON }),
      true,
    ],
    ["a hook's progress notice", kind('hook'), false],
    ["an agent's message to another agent", kind('trusted_internal_relay'), false],
    [
      'a kind that is not a string',
      woke({ msgtype: 'm.text', body: 'Wake', 'com.mindroom.source_kind': ['scheduled'] }),
      false,
    ],
    [
      'a kind that cannot become a string',
      woke({ msgtype: 'm.text', body: 'Wake', 'com.mindroom.source_kind': { toString: null } }),
      false,
    ],
  ])('reads %s', (_name, event, expected) => {
    expect(startsTurn(event)).toBe(expected);
  });

  it('reads the kind a row was sent with, not an edit of it', () => {
    const sent = kind('external_trigger');
    sent.makeReplaced(
      new MatrixEvent({
        event_id: '$e',
        room_id: ROOM,
        sender: '@mindroom_router:example.org',
        type: 'm.room.message',
        origin_server_ts: 2,
        content: {
          body: '* Wake',
          'm.new_content': { body: 'Wake', 'com.mindroom.source_kind': 'hook' },
          'm.relates_to': { rel_type: 'm.replace', event_id: '$w' },
        },
      })
    );
    expect(startsTurn(sent)).toBe(true);
  });

  it('starts no turn from an edit that carries a wake-up kind', () => {
    const edit = new MatrixEvent({
      event_id: '$e2',
      room_id: ROOM,
      sender: ROUTER,
      type: 'm.room.message',
      origin_server_ts: 2,
      content: {
        body: '* Wake',
        'com.mindroom.source_kind': 'scheduled',
        'm.new_content': { body: 'Wake', 'com.mindroom.source_kind': 'scheduled' },
        'm.relates_to': { rel_type: 'm.replace', event_id: '$w' },
      },
    });
    expect(startsTurn(edit)).toBe(false);
  });
});

describe('isTurnCard', () => {
  const card = (content: Record<string, unknown>) =>
    isTurnCard(message('$c', content), { msgtype: 'm.text', ...content }, undefined, PERSON);
  it('keeps a card a plugin draws, such as an artifact with its Open button', () => {
    expect(card({ [CARD_KEY]: { title: 'Quarterly plan' } })).toBe(true);
  });
  it("keeps an agent's notice with a button, such as a canvas", () => {
    const canvas = { action: 'show_canvas', version: 1, canvas: { title: 'Budget sheet' } };
    expect(card({ msgtype: 'm.notice', 'io.mindroom.ui_action': canvas })).toBe(true);
  });
  it("keeps a card a plugin draws from the row's room and event IDs", () => {
    expect(card({ [PLAN_KEY]: true })).toBe(true);
  });
  it.each([
    [AGENT, 'failed', true],
    [AGENT, 'recovered', true],
    [PERSON, 'failed', false],
  ])('keeps %s trigger health %s in a folded turn only for agents', (sender, status, kept) => {
    const content = {
      msgtype: 'm.notice',
      'io.mindroom.trigger_health': { status, trigger_id: 'daily-check' },
    };
    expect(isTurnCard(message('$health', content, sender), content, undefined, PERSON)).toBe(kept);
  });
  it("folds an agent's message, also one with an action that is not a notice", () => {
    expect(card({})).toBe(false);
    expect(card({ 'io.mindroom.ui_action': { action: 'show_canvas' } })).toBe(false);
    expect(card({ msgtype: 'm.notice', 'io.mindroom.ui_action': '' })).toBe(false);
  });
});

describe('useThreadTurnFolds', () => {
  const RUN = { 'io.mindroom.ai_run': { version: 1, status: 'completed' } };
  const folded = (
    events: MatrixEvent[],
    {
      skipped = new Set(),
      readingMemory,
      isQuietMarker = () => false,
    }: {
      skipped?: ReadonlySet<string>;
      readingMemory?: ThreadReadingMemory;
      isQuietMarker?: (event: MatrixEvent) => boolean;
    } = {}
  ) => {
    const relations = { getChildEventsForEvent: () => undefined };
    const room = {
      roomId: ROOM,
      getUnfilteredTimelineSet: () => ({ relations }),
    } as unknown as Room;
    let result: ReturnType<typeof useThreadTurnFolds> | undefined;
    function Probe() {
      const current = useThreadTurnFolds({
        room,
        threadId: '$q',
        events,
        viewerId: PERSON,
        getContent: (row: MatrixEvent) => row.getContent(),
        timelineSet: { relations } as unknown as EventTimelineSet,
        isSkipped: (row) => skipped.has(row.getId() ?? ''),
        isQuietMarker,
        pinnedIds: new Set<string>(),
        backgroundState: undefined,
        readingMemory,
      });
      result ??= current;
      return null;
    }
    act(() => {
      create(React.createElement(Probe));
    });
    return [[...result!.view.hiddenIds], [...result!.view.breaks.keys()]];
  };

  const threadReply = (targetId: string, isFallingBack = false) => ({
    'm.relates_to': {
      rel_type: 'm.thread',
      event_id: '$q',
      is_falling_back: isFallingBack,
      'm.in_reply_to': { event_id: targetId },
    },
  });

  it.each([2, 10])(
    'keeps an edited direct reply visible after %i fallback run updates',
    (count) => {
      const reply = message('$reply', threadReply('$q'));
      const completion = message('$completion', {
        'm.relates_to': { rel_type: 'm.replace', event_id: '$reply' },
        'm.new_content': { msgtype: 'm.text', body: 'Finished answer', ...RUN },
      });
      reply.makeReplaced(completion);
      const updates = Array.from({ length: count }, (_, index) =>
        message(`$update${index}`, { ...RUN, ...threadReply('$q', true) })
      );
      const events = [message('$q', {}, PERSON), reply, completion, ...updates];
      expect(folded(events)).toEqual(
        count === 2
          ? [[], []]
          : [updates.slice(1, -1).map((update) => update.getId()), ['$update0']]
      );
    }
  );

  it('keeps replies to earlier people, but not genuine replies to agents', () => {
    const events = [
      message('$q', {}, PERSON),
      message('$newer', {}, PERSON),
      message('$note', {}),
      message('$direct1', threadReply('$q')),
      message('$direct2', threadReply('$newer')),
      message('$update', {}),
      message('$agentReply', threadReply('$direct2')),
      message('$latest', RUN),
    ];
    expect(folded(events)).toEqual([['$agentReply'], ['$update']]);
  });

  it.each(['off-page', 'undecrypted'])('keeps a direct reply to an %s target', (target) => {
    const events = [message('$q', {}, PERSON)];
    if (target === 'undecrypted') {
      events.push(
        new MatrixEvent({
          event_id: '$older',
          room_id: ROOM,
          sender: AGENT,
          type: 'm.room.encrypted',
          origin_server_ts: 1,
          content: { algorithm: 'm.megolm.v1.aes-sha2', ciphertext: 'x' },
        })
      );
    }
    events.push(
      message('$newer', {}, PERSON),
      message('$direct', threadReply('$older')),
      message('$progress', threadReply('$q', true)),
      message('$latest', RUN)
    );
    expect(folded(events)).toEqual([[], []]);
  });

  it.each(['quiet marker', 'completed secret request'])('folds across a direct %s', (kind) => {
    const quiet = kind === 'quiet marker';
    const row = message('$machine', {
      ...threadReply('$q'),
      ...(quiet
        ? {}
        : {
            msgtype: 'm.notice',
            [MINDROOM_SECRET_REQUEST_KEY]: secretRequestPayload({
              requester_id: PERSON,
              status: 'saved',
              response_event_id: '$latest',
            }),
          }),
    });
    const events = [
      message('$q', {}, PERSON),
      message('$before', {}),
      row,
      message('$after', {}),
      message('$latest', RUN),
    ];
    expect(folded(events, { isQuietMarker: (event) => quiet && event === row })).toEqual([
      ['$machine', '$after'],
      ['$before'],
    ]);
  });

  it('keeps a reply and its cards when an outside wake-up starts the next turn', () => {
    const events = [
      message('$q', {}, PERSON),
      message('$reply', RUN),
      message('$card1', { [CARD_KEY]: { title: 'Quarterly plan' } }),
      message('$card2', { [CARD_KEY]: { title: 'Budget sheet' } }),
      message('$card3', { [CARD_KEY]: { title: 'Team roster' } }),
      // A plugin's relay of a comment on a document, which the plugin hides in the thread.
      message(
        '$relay',
        { 'com.mindroom.source_kind': 'hook', 'com.mindroom.original_sender': PERSON },
        '@mindroom_router:example.org'
      ),
      message('$woken', RUN),
    ];
    expect(folded(events, { skipped: new Set(['$relay']) })).toEqual([[], []]);
  });

  it("folds a job's follow-up reply with its turn", () => {
    const events = [
      message('$q', {}, PERSON),
      message('$reply', RUN),
      message('$tool', {}),
      message('$note', {}),
      message('$follow-up', RUN),
    ];
    expect(folded(events)).toEqual([['$tool', '$note'], ['$reply']]);
  });

  it('opens recalled groups on the first render, but not on a subsequent mount', () => {
    const events = [
      message('$q', {}, PERSON),
      message('$earlier', {}),
      message('$link', {}),
      message('$answer', {}),
    ];
    const memory: ThreadReadingMemory = { recalledTurnEventIds: new Set(['$link']) };
    expect(folded(events, { readingMemory: memory })).toEqual([[], ['$earlier']]);
    expect(memory.openTurnEventIds).toEqual(new Set(['$link']));
    expect(folded(events, { readingMemory: memory })).toEqual([['$link'], ['$earlier']]);
  });

  it('keeps groups independently open when an older page extends one of them', () => {
    const events = [
      message('$q', {}, PERSON),
      message('$a1', {}),
      message('$a2', {}),
      message('$direct', threadReply('$q')),
      message('$b1', {}),
      message('$b2', {}),
      message('$ans', {}),
    ];
    const relations = { getChildEventsForEvent: () => undefined };
    const room = {
      roomId: ROOM,
      getUnfilteredTimelineSet: () => ({ relations }),
    } as unknown as Room;
    const options = {
      room,
      threadId: '$q',
      viewerId: PERSON,
      getContent: (row: MatrixEvent) => row.getContent(),
      timelineSet: { relations } as unknown as EventTimelineSet,
      isSkipped: () => false,
      isQuietMarker: () => false,
      pinnedIds: new Set<string>(),
      backgroundState: undefined,
    };
    let result: ReturnType<typeof useThreadTurnFolds> | undefined;
    function Probe({ rows }: { rows: MatrixEvent[] }) {
      result = useThreadTurnFolds({ ...options, events: rows });
      return null;
    }
    let renderer: ReturnType<typeof create>;
    const render = (rows: MatrixEvent[]) => React.createElement(Probe, { rows });
    act(() => {
      renderer = create(render(events));
    });
    const hidden = () => [...result!.view.hiddenIds];
    expect(hidden()).toEqual(['$a2', '$b2']);
    act(() => result!.openForEvent('$a1'));
    act(() => result!.openForEvent('$a2'));
    expect(hidden()).toEqual(['$b2']);
    act(() => result!.toggle(result!.view.breaks.get('$b1')!.fold));
    expect(hidden()).toEqual([]);
    act(() => result!.toggle(result!.view.breaks.get('$a1')!.fold));
    expect(hidden()).toEqual(['$a2']);
    act(() => result!.openForEvent('$a2'));
    expect(hidden()).toEqual([]);
    act(() => result!.toggle(result!.view.breaks.get('$b1')!.fold));

    const foldIntent = result!.foldIntent;
    // The root stays loaded while an older page adds a row before the first update.
    act(() => renderer.update(render([events[0]!, message('$a0', {}), ...events.slice(1)])));
    expect([...result!.view.breaks.keys()]).toEqual(['$a0', '$b1']);
    expect(result!.foldIntent).toBe(foldIntent);
    expect(hidden()).toEqual(['$b2']);
    act(() => result!.toggle(result!.view.breaks.get('$a0')!.fold));
    expect(hidden()).toEqual(['$a1', '$a2', '$b2']);
    expect(result!.view.closedAnchorById.get('$a2')).toBe('$a0');
    act(() => result!.openForEvent('$a2'));
    expect(result!.view.closedAnchorById.has('$a2')).toBe(false);
    expect(hidden()).toEqual(['$b2']);
  });
});
