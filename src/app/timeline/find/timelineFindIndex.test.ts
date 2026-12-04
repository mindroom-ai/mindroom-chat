import {
  createClient,
  MatrixEvent,
  MsgType,
  type EventTimelineSet,
  type Room,
} from 'matrix-js-sdk';
import { expect, it, vi } from 'vitest';
import { getLongTextSource, hydrateLongTextSource } from '../../matrix/protocol/longText';
import { timelineFindEntries } from './timelineFindEntries';
import {
  buildTimelineFindIndex,
  extractSearchableFields,
  resolveActiveMatchIndex,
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

it('indexes a grouped sender only for a layout that actually shows that sender', () => {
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
