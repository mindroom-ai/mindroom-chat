import {
  createClient,
  MatrixEvent,
  MsgType,
  type EventTimelineSet,
  type Room,
} from 'matrix-js-sdk';
import { expect, it, vi } from 'vitest';
import { AI_RUN_METADATA_KEY } from '../../matrix/protocol/aiRun';
import { INTERACTIVE_INSTRUCTION_TEXT } from '../../matrix/protocol/interactiveQuestion';
import { INTERACTIVE_QUESTION_KEY } from '../../matrix/protocol/metadata';
import { getLongTextSource, hydrateLongTextSource } from '../../matrix/protocol/longText';
import { planSilentRunFolds, viewMembershipFolds } from '../membershipFolds';
import { SILENT_SCHEDULE_RUN_EVENT_TYPE } from '../../matrix/protocol/silentScheduleRun';
import { timelineFindEntries } from './timelineFindEntries';
import {
  buildTimelineFindIndex,
  extractSearchableFields,
  resolveActiveMatchIndex,
  timelineFindTermsPattern,
} from './timelineFindIndex';

const message = (
  eventId: string,
  content: Record<string, unknown>,
  overrides: ConstructorParameters<typeof MatrixEvent>[0] = {}
) =>
  new MatrixEvent({
    event_id: eventId,
    room_id: '!room:example.org',
    sender: '@alice:example.org',
    origin_server_ts: 1,
    type: 'm.room.message',
    content: { msgtype: 'm.text', ...content },
    ...overrides,
  });

it('indexes the notice’s literal body, and the sender again on the following row', () => {
  const body = 'Archive opened <b>for review</b>';
  const notice = message('$activity', { body });
  const entries = timelineFindEntries({
    events: [message('$before', { body: 'Before' }), notice, message('$after', { body: 'After' })],
    roomFor: () => ({ getMember: () => null }) as unknown as Room,
    timelineSetFor: () => undefined,
    voiceEchoes: new Map(),
    isSkipped: () => false,
    readHistoricalActivity: (event) => (event === notice ? body : undefined),
  });
  expect(extractSearchableFields(entries[1]!)).toEqual([{ field: 'body', text: body }]);
  expect(buildTimelineFindIndex(entries, 'alice').map(({ eventId }) => eventId)).toEqual([
    '$before',
    '$after',
  ]);
});

it('does not find approval fallback text or its sender, but still finds ordinary notices', () => {
  const content = { msgtype: MsgType.Notice, body: 'Approval requested' };
  const entries = [
    message('$legacy', content, { type: 'io.mindroom.tool_approval' }),
    message('$card', { ...content, 'io.mindroom.tool_approval': true }),
    message('$notice', content),
  ].map((event) => ({ event, senderName: 'Alice' }));
  for (const query of ['Approval', 'Alice']) {
    expect(buildTimelineFindIndex(entries, query).map(({ eventId }) => eventId)).toEqual([
      '$notice',
    ]);
  }
});

it('resolves the latest relation edit, trimming the quote and never indexing the edit row', () => {
  const event = message('$source', { body: 'original' });
  const edit = message(
    '$edit',
    {
      body: '* edit fallback',
      'm.new_content': { msgtype: 'm.text', body: '> <@bob:example.org> quote\n\nEdited reply' },
      'm.relates_to': { rel_type: 'm.replace', event_id: '$source' },
    },
    { origin_server_ts: 2 }
  );
  const timelineSet = {
    relations: { getChildEventsForEvent: () => ({ getRelations: () => [edit] }) },
  } as unknown as EventTimelineSet;
  expect(extractSearchableFields({ event, timelineSet })).toEqual([
    { field: 'body', text: 'Edited reply' },
  ]);
  expect(extractSearchableFields({ event: edit, senderName: 'Alice' })).toEqual([]);
});

it('indexes sanitized HTML instead of the plain fallback, preserving inline words and block spacing', () => {
  const event = message('$html', {
    body: 'plain fallback',
    format: 'org.matrix.custom.html',
    formatted_body:
      '<mx-reply>old quote</mx-reply><p>Hel<strong>lo</strong> &amp; world</p>\n<p>Again</p>' +
      '<script>script text</script><details><summary>More</summary>hidden text</details>',
  });
  expect(extractSearchableFields({ event })).toEqual([
    { field: 'body', text: 'Hello & world Again More hidden text' },
  ]);
});

it.each([MsgType.Text, MsgType.Notice, MsgType.Emote])(
  'matches the Markdown-rendered %s body of a local agent, not its markup',
  (msgtype) => {
    const mx = createClient({ baseUrl: 'https://example.org', userId: '@viewer:example.org' });
    const event = message(
      '$markdown',
      { msgtype, body: '**Deploy** today' },
      { sender: '@mindroom_deployer:example.org' }
    );
    expect(buildTimelineFindIndex([{ event }], 'Deploy today', mx)).toHaveLength(1);
    expect(buildTimelineFindIndex([{ event }], '**', mx)).toHaveLength(0);
  }
);

const agent = { sender: '@mindroom_helper:example.org' };
const viewer = createClient({ baseUrl: 'https://example.org', userId: '@viewer:example.org' });
const formatted = (html: string) => ({ format: 'org.matrix.custom.html', formatted_body: html });

it('projects placed Canvas titles in order without replacing repeat links or caching old titles', () => {
  const link = (id: string, label: string) =>
    `<p><a href="https://matrix.to/#/%21room%3Aexample.org/%24${id}">${label}</a></p>`;
  const first = link('framed', 'Authored label');
  const html = `<p>Before</p>${first}<p>Between</p>${link('plain', 'Plain label')}${first}`;
  const event = message('$answer', { ...formatted(html), body: 'Before' }, agent);
  const text = (title: string) =>
    extractSearchableFields(
      {
        event,
        canvasTitles: new Map([
          ['$framed', [title, true]],
          ['$plain', ['label', false]],
        ]),
      },
      viewer
    );
  expect(text('Basin [east]')).toEqual([
    { field: 'body', text: 'Before Basin [east] Between Plain label Authored label' },
  ]);
  expect(text('New title')).toEqual([
    { field: 'body', text: 'Before New title Between Plain label Authored label' },
  ]);
});

it.each([undefined, agent])(
  'indexes the chronological mention label, not the raw HTML label',
  (sender) => {
    const html = formatted('<p>@room, a calendar note.</p>');
    const here = message(
      '$here',
      { ...html, body: '@here, a calendar note.', 'm.mentions': { room: true } },
      sender
    );
    const all = message(
      '$all',
      { ...html, body: '@all, a calendar note.', 'm.mentions': { room: true } },
      sender
    );
    const literal = message('$literal', { ...html, body: '@here, a calendar note.' }, sender);
    const entries = [here, all, literal].map((event) => ({ event, chronologicalRoom: true }));
    const matches = (query: string) =>
      buildTimelineFindIndex(entries, query, viewer).map((m) => m.eventId);
    expect(matches('@here')).toEqual(['$here']);
    expect(matches('@all')).toEqual(['$all']);
    expect(matches('@room')).toEqual(['$literal']);
    expect(buildTimelineFindIndex([{ event: here }], '@room', viewer)).toHaveLength(1);
  }
);

it('indexes a displayed alias after inline math in the same text node', () => {
  const event = message('$math', {
    ...formatted('<p>Check $x+1$, then tell @room.</p>'),
    body: 'Check $x+1$, then tell @here.',
    'm.mentions': { room: true },
  });
  expect(buildTimelineFindIndex([{ event, chronologicalRoom: true }], '@here')).toHaveLength(1);
  expect(buildTimelineFindIndex([{ event, chronologicalRoom: true }], '@room')).toHaveLength(0);
});

it.each([
  ['Bring a pencil', 'Bring a pencil'],
  ['Bring a pencil\n> Bring a ruler', 'Bring a pencil<br>Bring a ruler'],
])('finds the displayed mention and quote of %s, not fallback markers', (body, quote) => {
  const event = message('$quoted', {
    ...formatted(`<p>@room</p><blockquote><p>${quote}</p></blockquote>`),
    body: `@here\n> ${body}`,
    'm.mentions': { room: true },
  });
  const entries = [{ event, chronologicalRoom: true }];
  expect(buildTimelineFindIndex(entries, '@here', viewer)).toHaveLength(1);
  expect(buildTimelineFindIndex(entries, '@room', viewer)).toHaveLength(0);
  expect(extractSearchableFields(entries[0]!)).toEqual([
    { field: 'body', text: `@here ${body.replaceAll('\n> ', ' ')}` },
  ]);
});

it('indexes imported bullets as list text only in chronological rooms', () => {
  const event = message('$links', {
    body: 'References\n- Venue notes',
    ...formatted('<p>References</p><p>- <a href="https://example.org">Venue notes</a></p>'),
  });
  expect(extractSearchableFields({ event, chronologicalRoom: true })).toEqual([
    { field: 'body', text: 'References Venue notes' },
  ]);
  expect(extractSearchableFields({ event })).toEqual([
    { field: 'body', text: 'References - Venue notes' },
  ]);
});

it('matches only rendered dashes for imported bullets, even after a scheme change', () => {
  const event = message('$links', {
    body: '- Vault\n- Map\nCheck-in',
    ...formatted(
      '<p>- <a href="obsidian://open?vault=Notes">Vault</a></p>' +
        '<p>- <a href="https://example.org/map">Map</a></p><p>Check-in</p>'
    ),
  });
  const entry = { event, chronologicalRoom: true };
  const allowed = { ...entry, sanitizeOptions: { additionalAllowedUriSchemes: ['obsidian'] } };
  expect(extractSearchableFields(entry)).toEqual([{ field: 'body', text: '- Vault Map Check-in' }]);
  expect(extractSearchableFields(allowed)).toEqual([{ field: 'body', text: 'Vault Map Check-in' }]);
  expect(buildTimelineFindIndex([allowed], '-')).toHaveLength(1);
  expect(buildTimelineFindIndex([entry], '-')).toHaveLength(2);
});

it('indexes the inline question once and omits text from the appended controls-only card', () => {
  const html = `<p>Choose one.</p><p>Which color?</p><ol><li>🔴 Red</li></ol><p>${INTERACTIVE_INSTRUCTION_TEXT}</p>`;
  const question = {
    question_text: 'Which color?',
    options: { '🔴': 'red' },
    option_labels: { '🔴': 'Red' },
  };
  const content = {
    body: 'Which color?',
    [INTERACTIVE_QUESTION_KEY]: question,
  };
  const placed = message('$placed', { ...content, ...formatted(html) }, agent);
  const appended = message('$appended', { ...content, ...formatted('<p>Choose one.</p>') }, agent);
  expect(extractSearchableFields({ event: placed }, viewer)).toEqual([
    { field: 'body', text: 'Choose one. Which color?' },
  ]);
  expect(extractSearchableFields({ event: appended }, viewer)).toEqual([
    { field: 'body', text: 'Choose one.' },
  ]);
  const differentQuestion = message(
    '$different-question',
    {
      ...content,
      ...formatted(html),
      [INTERACTIVE_QUESTION_KEY]: { ...question, option_labels: { '🔴': 'Ruby' } },
    },
    agent
  );
  expect(buildTimelineFindIndex([{ event: differentQuestion }], '🔴 Red', viewer)).toHaveLength(1);
});

it('omits the agent run error fallback and the decorative restart seam', () => {
  const fallback = 'Model stopped responding.';
  const run = {
    version: 1,
    status: 'error',
    error: { kind: 'stream_stalled', title: 'Stopped', summary: fallback, fallback },
  };
  const html = formatted(
    `<p>Before.</p><p>[Response interrupted by service restart]</p><p>After.</p><p>${fallback}</p>`
  );
  const event = message('$restart', { ...html, body: fallback, [AI_RUN_METADATA_KEY]: run }, agent);
  expect(extractSearchableFields({ event }, viewer)).toEqual([
    { field: 'body', text: 'Before. After.' },
  ]);
  const differentError = message(
    '$different-error',
    {
      ...html,
      body: fallback,
      [AI_RUN_METADATA_KEY]: { ...run, error: { ...run.error, fallback: 'A different error.' } },
    },
    agent
  );
  expect(buildTimelineFindIndex([{ event: differentError }], fallback, viewer)).toHaveLength(1);
  const errorOnly = message('$error', { body: fallback, [AI_RUN_METADATA_KEY]: run }, agent);
  expect(extractSearchableFields({ event: errorOnly }, viewer)).toEqual([]);
});

it('omits leading and chained tool blocks, not markers written as prose or sent by a human', () => {
  const content = {
    body: 'Result.',
    ...formatted(
      '<p>🔧 <code>read_file</code> [1]<br>🔧 <code>run_task</code> [2]<br>Result.</p>' +
        '<div>Example: 🔧 <code>write_file</code> [3]</div><ul><li>🔧 <code>list_example</code> [4]</li></ul>'
    ),
  };
  const event = message('$tools', content, agent);
  expect(extractSearchableFields({ event }, viewer)).toEqual([
    { field: 'body', text: 'Result. Example: 🔧 write_file [3] 🔧 list_example [4]' },
  ]);
  const human = message('$human', content);
  expect(buildTimelineFindIndex([{ event: human }], 'read_file', viewer)).toHaveLength(1);
});

it('matches the longest literal overview term first and ignores duplicates and blanks', () => {
  const pattern = timelineFindTermsPattern(['Release', 'Release?', 'Release?', '', 'a+b', ' ']);
  expect(pattern?.flags).toBe('giu');
  expect(pattern?.source).toBe('Release\\?|Release|a\\+b');
  expect('release? release A+B ab'.match(pattern!)).toEqual(['release?', 'release', 'A+B']);
  expect(timelineFindTermsPattern(['', ' '])).toBeUndefined();
});

it('indexes the shown sender, media body, distinct filename and voice transcript once', () => {
  const event = message('$media', {
    msgtype: 'm.audio',
    body: 'Recording',
    filename: 'voice.ogg',
    url: 'mxc://example.org/a',
    info: { mimetype: 'audio/ogg' },
  });
  const entry = { event, senderName: 'Alice', voiceTranscript: 'Hello there' };
  expect(extractSearchableFields(entry)).toEqual([
    { field: 'sender', text: 'Alice' },
    { field: 'body', text: 'voice.ogg' },
    { field: 'caption', text: 'Recording' },
    { field: 'transcript', text: 'Hello there' },
  ]);
  expect(
    extractSearchableFields({ ...entry, senderName: undefined }).map(({ field }) => field)
  ).toEqual(['body', 'caption', 'transcript']);
  expect(
    extractSearchableFields({
      event: message('$file', {
        msgtype: 'm.file',
        body: 'file',
        filename: 'file',
        url: 'mxc://example.org/a',
      }),
    })
  ).toEqual([{ field: 'body', text: 'file' }]);
});

it('skips redacted events, state events and reactions even when a body is present', () => {
  const redaction = {
    event_id: '$redaction',
    room_id: '!room:example.org',
    origin_server_ts: 2,
    sender: '@alice:example.org',
    type: 'm.room.redaction',
    content: {},
    unsigned: {},
  };
  const redacted = message(
    '$redacted',
    { body: 'redacted' },
    { unsigned: { redacted_because: redaction } }
  );
  const reaction = message('$reaction', { body: 'reaction' }, { type: 'm.reaction' });
  const state = message('$name', { body: 'name' }, { type: 'm.room.name', state_key: '' });
  for (const event of [redacted, reaction, state]) {
    expect(extractSearchableFields({ event, senderName: 'Alice' })).toEqual([]);
  }
});

it('indexes the visible marker for a direction control in a filename', () => {
  const event = message('$file', {
    msgtype: MsgType.File,
    body: 'invoice\u202efdp.exe',
    url: 'mxc://example.org/a',
  });
  expect(extractSearchableFields({ event })).toEqual([
    { field: 'body', text: 'invoice<U+202E>fdp.exe' },
  ]);
});

it('indexes the sender but not the hidden body of an unsupported msgtype', () => {
  const event = message('$unsupported', { msgtype: 'example.unsupported', body: 'needle' });
  expect(extractSearchableFields({ event, senderName: 'Alice' })).toEqual([
    { field: 'sender', text: 'Alice' },
  ]);
});

it('gives literal non-overlapping matches stable field and event ordinals in timeline order', () => {
  const first = {
    event: message('$one', { body: 'a.a.a.a' }),
    senderName: 'A.A',
  };
  const second = { event: message('$two', { body: 'ends with A.a' }) };
  expect(buildTimelineFindIndex([first, second], 'a.a')).toEqual([
    {
      eventId: '$one',
      field: 'sender',
      occurrenceInField: 0,
      occurrenceInEvent: 0,
    },
    { eventId: '$one', field: 'body', occurrenceInField: 0, occurrenceInEvent: 1 },
    { eventId: '$one', field: 'body', occurrenceInField: 1, occurrenceInEvent: 2 },
    { eventId: '$two', field: 'body', occurrenceInField: 0, occurrenceInEvent: 0 },
  ]);
  expect(buildTimelineFindIndex([first, second], ' a.a').map(({ eventId }) => eventId)).toEqual([
    '$two',
  ]);
  expect(buildTimelineFindIndex([first, second], '  ')).toEqual([]);
});

it('keeps the selected occurrence over older prepends and falls back deterministically', () => {
  const older = { event: message('$older', { body: 'yes' }) };
  const first = { event: message('$first', { body: 'yes yes' }) };
  const last = { event: message('$last', { body: 'yes' }) };
  const previous = buildTimelineFindIndex([first, last], 'yes')[1];
  const matches = buildTimelineFindIndex([older, first, last], 'yes');
  expect(resolveActiveMatchIndex(matches, previous, new Set(['$last']))).toBe(2);
  expect(resolveActiveMatchIndex(matches, undefined, new Set(['$first', '$last']))).toBe(1);
  expect(resolveActiveMatchIndex(matches, undefined, new Set(['$not-found']))).toBe(3);
  expect(resolveActiveMatchIndex(matches, undefined)).toBe(3);
  const edited = buildTimelineFindIndex(
    [older, { event: message('$first', { body: 'yes' }) }, last],
    'yes'
  );
  expect(resolveActiveMatchIndex(edited, previous, new Set(['$last']))).toBe(1);
  expect(resolveActiveMatchIndex([], previous)).toBe(-1);
});

it('indexes sender names visible in the layout or after an inserted notice', () => {
  const room = { getMember: () => null } as unknown as Room;
  const options = {
    events: [message('$a', { body: 'One' }), message('$b', { body: 'Two' })],
    isSkipped: () => false,
    roomFor: () => room,
    timelineSetFor: () => undefined,
    voiceEchoes: new Map(),
  };
  expect(
    buildTimelineFindIndex(timelineFindEntries(options), 'alice').map((m) => m.eventId)
  ).toEqual(['$a']);
  expect(
    buildTimelineFindIndex(
      timelineFindEntries({ ...options, alwaysShowSender: true }),
      'alice'
    ).map((m) => m.eventId)
  ).toEqual(['$a', '$b']);
  const withNotice = {
    ...options,
    hasContentAfter: (event: MatrixEvent) => event.getId() === '$a',
  };
  expect(
    buildTimelineFindIndex(timelineFindEntries(withNotice), 'alice').map((m) => m.eventId)
  ).toEqual(['$a', '$b']);
});

it('keeps the sender searchable after a silent audit break without indexing the audit', () => {
  const room = { getMember: () => null } as unknown as Room;
  const audit = message(
    '$audit',
    {
      body: 'Audit detail',
      'io.mindroom.scheduled_run': {
        version: 1,
        outcome: 'no_report',
        started_at_ms: 1,
        ended_at_ms: 2,
        task_id: 'check',
        agent_name: 'helper',
        trigger_event_id: '$trigger',
      },
    },
    { type: SILENT_SCHEDULE_RUN_EVENT_TYPE }
  );
  const entries = timelineFindEntries({
    events: [message('$a', { body: 'One' }), audit, message('$b', { body: 'Two' })],
    isSkipped: (event) => event === audit,
    membershipFolds: viewMembershipFolds(
      [],
      () => false,
      planSilentRunFolds([audit], () => false)
    ),
    roomFor: () => room,
    timelineSetFor: () => undefined,
    voiceEchoes: new Map(),
  });
  expect(entries.map(({ event }) => event.getId())).toEqual(['$a', '$b']);
  expect(buildTimelineFindIndex(entries, 'alice').map(({ eventId }) => eventId)).toEqual([
    '$a',
    '$b',
  ]);
});

it('searches the preview until the sidecar is hydrated, then the cached full body without downloading', async () => {
  const file = (id: string) =>
    message(id, {
      msgtype: 'm.file',
      body: 'Sample **preview**',
      filename: 'transport.json',
      url: `mxc://example.org/${id.slice(1)}`,
      'io.mindroom.long_text': { version: 2, encoding: 'matrix_event_content_json' },
    });
  const opened = file('$opened');
  const unopened = file('$unopened');
  const mx = createClient({ baseUrl: 'https://example.org' });
  const entries = [opened, unopened].map((event) => ({ event }));
  const find = (query: string) =>
    buildTimelineFindIndex(entries, query, mx).map(({ eventId }) => eventId);
  const load = vi.fn(async () =>
    JSON.stringify({ msgtype: 'm.text', body: 'Sample preview and details' })
  );
  expect(find('Sample preview')).toEqual(['$opened', '$unopened']);
  expect(find('transport.json')).toEqual([]);
  expect(find('details')).toEqual([]);
  expect(load).not.toHaveBeenCalled();
  await hydrateLongTextSource(getLongTextSource(opened.getContent())!, load, mx);
  expect(find('details')).toEqual(['$opened']);
  expect(find('Sample preview')).toEqual(['$opened', '$unopened']);
  expect(load).toHaveBeenCalledOnce();
});
